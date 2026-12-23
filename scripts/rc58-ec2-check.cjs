'use strict';
// Run manually from the backend working directory. No service operations,
// schema initialization, writer lease, application startup or credential output.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const tls = require('node:tls');
const {execFileSync} = require('node:child_process');

const run = (cmd, args, cwd) => execFileSync(cmd, args, {
  cwd, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore']
}).trim();
const candidate = 'f410cfce97ea1bccbf4dd3651a0b317e8e1fbbe0';
const deployed = 'a246d02c50ce1de5992f8f57a61a2fb2790555e9';

function testFolder(home) {
  for (const name of fs.readdirSync(home)) {
    if (!/^pk-rc58-test\.[a-zA-Z0-9]{6}$/.test(name)) continue;
    const dir = path.join(home,name);
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) continue;
      if (run('git',['rev-parse','HEAD'],dir) !== candidate) continue;
      run('git',['--no-optional-locks','diff','--quiet','HEAD','--'],dir);
      const log = fs.readFileSync(path.join(dir,'tests.log'),'utf8');
      if (/^# pass 56$/m.test(log) && /^# fail 0$/m.test(log)) return dir;
    } catch { /* Ignore unfinished test directories. */ }
  }
  throw Error('test folder');
}

function classify(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g,'');
  if (!h || h.startsWith('/')) return 'socket-or-unspecified';
  if (h==='localhost' || h==='::1' || /^127\./.test(h)) return 'loopback';
  if (net.isIP(h)) return /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|f[cd]|fe80:)/.test(h) ? 'private-IP' : 'IP';
  for (const [suffix, provider] of [
    ['.rds.amazonaws.com','AWS RDS'], ['.supabase.co','Supabase'], ['.supabase.com','Supabase'],
    ['.neon.tech','Neon'], ['.render.com','Render'], ['.postgres.database.azure.com','Azure PostgreSQL'],
    ['.railway.app','Railway'], ['.railway.internal','Railway'], ['.internal','internal DNS']
  ]) if (h.endsWith(suffix)) return provider;
  return h.includes('.') ? 'other DNS' : 'local name';
}
function mode(value) {
  if (!value) return 'unset';
  return /^(0|1|true|false|prefer|allow|require|disable|verify-full|verify-ca|no-verify)$/i.test(value) ? value : 'other';
}
function failure(error) {
  if (/does not support SSL/i.test(error.message || '')) return 'NO_SERVER_TLS';
  const safe = ['ECONNREFUSED','ENOTFOUND','ETIMEDOUT','ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY','UNABLE_TO_VERIFY_LEAF_SIGNATURE','SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT','ENOENT','EACCES','28P01','28000','42501','42P01','57014','3D000'];
  return safe.includes(error.code) ? error.code : 'UNKNOWN';
}

// Test strict TLS in this diagnostic process only, even when the existing
// application setting is off. Do not retry a failed connection in plaintext.
async function inspect(db) {
  try {
    await db.connect();
    if (!db.connection.stream.authorized) throw Error('unverified');
    await db.query('BEGIN READ ONLY');
    const one = async text => (await db.query(text)).rows[0];
    const meta = await one(`SELECT current_setting('transaction_read_only') AS read_only,
      current_setting('server_version_num') AS pg_version,
      count(*) FILTER (WHERE datallowconn AND NOT datistemplate AND datname<>current_database()
        AND datname ~* '(stag(e|ing)|sandbox|rollout_fixture|(^|[_-])test([_-]|$))') AS staging_hints
      FROM pg_database`);
    if (meta.read_only !== 'on') throw Error('transaction');
    const activity = await one(`WITH cutoff AS (SELECT
      to_char((now()-interval '30 minutes') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') AS recent,
      to_char((now()-interval '60 seconds') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') AS beat)
      SELECT (SELECT count(*) FROM kiosks) AS registered,
      (SELECT count(*) FROM kiosks WHERE data->>'lastOnline'>=cutoff.beat) AS heartbeat_60s,
      (SELECT count(*) FROM kiosk_jobs WHERE data->>'printStatus'='Printing') AS printing,
      (SELECT count(*) FROM kiosk_jobs WHERE data->>'paymentStatus'='Payment Success'
        AND coalesce(data->>'printStatus','') NOT IN ('Completed','Cancelled','Refunded')) AS unresolved_paid_or_free,
      (SELECT count(*) FROM kiosk_payments WHERE data->>'status' IN ('Pending','Authorized')
        AND coalesce(data->>'createdAt','9999')>=cutoff.recent) AS pending_or_authorized_30m,
      (SELECT count(*) FROM kiosk_payments WHERE data->>'status'='Authorized') AS authorized_all
      FROM cutoff`);
    await db.query('ROLLBACK');
    return {tls:'verified', ...meta, ...activity};
  } finally { await db.end().catch(()=>{}); }
}

async function main() {
  let step = 'working directory';
  try {
    const live = process.cwd();
    if (run('git',['rev-parse','HEAD'],live)!==deployed) throw Error('unexpected version');
    run('git',['--no-optional-locks','diff','--quiet','HEAD','--'],live);
    step = 'verified test folder';
    const dir = testFolder(os.homedir());
    step = 'configuration';
    require(path.join(live,'load-env.js')).loadEnv();
    const e = process.env;
    const url = new URL(e.DATABASE_URL || e.POSTGRES_URL);
    const host = url.hostname.replace(/^\[|\]$/g,'');
    const port = url.port || e.PGPORT || '5432';
    console.log(JSON.stringify({endpoint:classify(host),port: ['5432','6432','6543'].includes(port)?port:'custom',
      envSSL:mode(e.DATABASE_SSL), pgSSL:mode(e.PGSSLMODE), urlMode:mode(url.searchParams.get('sslmode')),
      urlSSL:mode(url.searchParams.get('ssl')),caConfigured:Boolean(e.DATABASE_SSL_CA_FILE || e.PGSSLROOTCERT || url.searchParams.get('sslrootcert')),
      stagingSetting:Boolean(e.STAGING_DATABASE_URL || e.KIOSK_RDS_TEST_URL || e.KIOSK_STAGING_DATABASE_URL || e.TEST_DATABASE_URL)}));
    if (!host || !['postgres:','postgresql:'].includes(url.protocol) || url.searchParams.has('host') ||
      url.searchParams.has('port') || url.searchParams.has('sslcert') || url.searchParams.has('sslkey')) throw Error('review custom endpoint');
    step = 'strict TLS configuration';
    const {Client} = require(path.join(dir,'node_modules/pg'));
    const storePath = path.join(dir,'rds-store.js');
    const current = new Client(require(storePath).connectionOptions());
    console.log('Candidate driver TLS setting', !current.ssl ? 'off' :
      current.ssl.rejectUnauthorized===false ? 'unverified' : 'enabled');
    delete require.cache[require.resolve(storePath)];
    e.DATABASE_SSL = 'verify-full';
    const opts = require(storePath).connectionOptions();
    if (opts.ssl?.rejectUnauthorized !== true) throw Error('TLS required');
    opts.ssl.checkServerIdentity = (_,cert) => tls.checkServerIdentity(host,cert);
    const db = new Client({...opts,statement_timeout:4000,lock_timeout:750,application_name:'kiosk_read_only'});
    if (db.connectionParameters.host!==host || db.ssl!==opts.ssl || db.ssl.rejectUnauthorized!==true) throw Error('unexpected target');
    step = 'verified connection and read-only counts';
    console.log(JSON.stringify(await inspect(db)));
    console.log('No service changes. Backup, staging and actual job status still require confirmation.');
  } catch(error) { console.log('STOP',step,failure(error)); process.exitCode=1; }
}
if(require.main===module) main();
module.exports={classify,mode,failure,inspect};
