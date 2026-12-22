let Pool;
const fs = require('node:fs'), path = require('node:path');

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
const parsedUrl = DATABASE_URL ? new URL(DATABASE_URL) : null;
const sslMode = process.env.DATABASE_SSL || process.env.PGSSLMODE || parsedUrl?.searchParams.get('sslmode') || '';
const DATABASE_SSL = /^(true|1|require|verify-ca|verify-full)$/i.test(sslMode) || (!sslMode && /\.rds\.amazonaws\.com$/.test(parsedUrl?.hostname || ''));
function connectionOptions() {
  const url = DATABASE_URL ? new URL(DATABASE_URL) : null;
  if (DATABASE_SSL) for (const key of ['ssl','sslmode','sslcert','sslkey','sslrootcert']) url.searchParams.delete(key);
  const caFile = process.env.DATABASE_SSL_CA_FILE || process.env.PGSSLROOTCERT ||
    (/\.rds\.amazonaws\.com$/.test(url?.hostname || '') ? path.join(__dirname,'rds-global-bundle.pem') : '');
  return {connectionString: url ? url.toString() : DATABASE_URL,
    connectionTimeoutMillis: 5000, query_timeout: 15000,
    ...(DATABASE_SSL ? {ssl:{rejectUnauthorized:true,...(caFile ? {ca:fs.readFileSync(caFile,'utf8')} : {})}} : {})};
}

let pool = null, writer = null, writerPromise = null, writerLost = false;
const cache = new Map();
function cacheRows(name, records = []) {
  const key = collections[name].keyField;
  return new Map(records.map(r => [String(r[key]),JSON.stringify(r)]));
}
function seedCache(snapshot) {
  for (const name of Object.keys(collections)) cache.set(name, cacheRows(name,snapshot[name]));
  for (const name of ['kioskAdmins','projects','releases','pricing','config']) cache.set(name, JSON.stringify(snapshot[name] || {}));
}
async function ensureWriter() {
  if (writerLost) throw new Error('Database writer lease lost; restart backend after checking database connectivity.');
  if (writer) return;
  if (writerPromise) return writerPromise;
  writerPromise = (async()=>{
    const candidate = await getPool().connect();
    try {
      const result = await candidate.query('SELECT pg_try_advisory_lock(hashtext(current_database()), 704303) AS acquired');
      if (!result.rows[0]?.acquired) throw new Error('Another Printing Kiosk backend owns this database. Use one writer process.');
      candidate.on('error',()=>{if(writer===candidate)writerLost=true;});
      candidate.on('end',()=>{if(writer===candidate)writerLost=true;});
      writer=candidate;
    } catch(error) {candidate.release();throw error;}
  })();
  try {await writerPromise;} finally {writerPromise=null;}
}
function healthy() {return !enabled() || Boolean(writer && !writerLost);}

const collections = {
  jobs: { table: "kiosk_jobs", keyColumn: "job_id", keyField: "jobId" },
  payments: { table: "kiosk_payments", keyColumn: "payment_id", keyField: "paymentId" },
  services: { table: "kiosk_services", keyColumn: "service_id", keyField: "id" },
  kiosks: { table: "kiosks", keyColumn: "kiosk_id", keyField: "kioskId" },
  alertLogs: { table: "kiosk_alerts", keyColumn: "alert_id", keyField: "id" }
};

function enabled() {
  return Boolean(DATABASE_URL);
}

function getPool() {
  if (!enabled()) return null;

  if (!Pool) {
    ({ Pool } = require("pg"));
  }

  if (!pool) {
    pool = new Pool(connectionOptions());
  }

  return pool;
}

async function initDatabase() {
  const client = getPool();
  if (!client) return false;

  await ensureWriter();
  await client.query(`
    CREATE TABLE IF NOT EXISTS kiosk_jobs (
      job_id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS kiosk_payments (
      payment_id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS kiosk_services (
      service_id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS kiosks (
      kiosk_id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS kiosk_alerts (
      alert_id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  return true;
}

async function loadCollection(client, collection) {
  const meta = collections[collection];
  const result = await client.query(`SELECT data FROM ${meta.table} ORDER BY updated_at ASC`);
  return result.rows.map((row) => row.data);
}

async function loadSetting(client, key, fallback) {
  const result = await client.query("SELECT data FROM app_settings WHERE key = $1", [key]);
  return result.rows[0]?.data ?? fallback;
}

async function loadSnapshot() {
  const client = getPool();
  if (!client) return null;

  await initDatabase();

  const snapshot = {
    jobs: await loadCollection(client, "jobs"),
    payments: await loadCollection(client, "payments"),
    services: await loadCollection(client, "services"),
    kiosks: await loadCollection(client, "kiosks"),
    alertLogs: await loadCollection(client, "alertLogs"),
    kioskAdmins: await loadSetting(client, "kioskAdmins", []),
    projects: await loadSetting(client, "projects", []),
    releases: await loadSetting(client, "releases", []),
    pricing: await loadSetting(client, "pricing", {}),
    config: await loadSetting(client, "config", {})
  };
  seedCache(snapshot);
  return snapshot;
}

async function writeDelta(client, collection, records = [], {remove = false} = {}) {
  const previous = cache.get(collection) || new Map();
  const next = cacheRows(collection, records);
  if (next.size !== records.length || records.some(r => !String(r?.[collections[collection].keyField] || '').trim())) throw new Error('Duplicate or invalid record IDs in '+collection);
  const changed = records.filter(r => previous.get(String(r[collections[collection].keyField])) !== JSON.stringify(r));
  await upsertCollection(client, collection, changed);
  if (remove) {
    const deleted = [...previous.keys()].filter(id => !next.has(id));
    const meta = collections[collection];
    if (deleted.length) await client.query(`DELETE FROM ${meta.table} WHERE ${meta.keyColumn} = ANY($1::text[])`,[deleted]);
  }
  return () => cache.set(collection, remove ? next : new Map([...previous,...next]));
}

async function upsertCollection(client, collection, records = []) {
  const meta = collections[collection];
  const byId = new Map();
  for (const record of records) {
    const id = String(record?.[meta.keyField] || "").trim();
    if (id) byId.set(id, record);
  }
  if (!byId.size) return;
  await client.query(
    `INSERT INTO ${meta.table} (${meta.keyColumn}, data, updated_at)
     SELECT key, value, NOW() FROM jsonb_each($1::jsonb)
     ON CONFLICT (${meta.keyColumn}) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()
     WHERE ${meta.table}.data IS DISTINCT FROM EXCLUDED.data`,
    [JSON.stringify(Object.fromEntries(byId))]
  );
}

async function saveSetting(client, key, data) {
  await client.query(
    `INSERT INTO app_settings (key, data, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key)
     DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
    [key, JSON.stringify(data || {})]
  );
}

async function saveSnapshot(snapshot, {services = false} = {}) {
  await ensureWriter();
  const client = await getPool().connect(), commits = [];
  try {
    await client.query('BEGIN');
    for (const name of ['jobs','payments','kiosks','alertLogs',...(services ? ['services'] : [])]) {
      commits.push(await writeDelta(client,name,snapshot[name] || [],{remove:name !== 'alertLogs'}));
    }
    for (const name of ['kioskAdmins','projects','releases','pricing','config']) {
      const encoded=JSON.stringify(snapshot[name] || {});
      if (cache.get(name) !== encoded) {await saveSetting(client,name,snapshot[name]);commits.push(()=>cache.set(name,encoded));}
    }
    await client.query('COMMIT');
    commits.forEach(fn=>fn());
  } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally {client.release();}
}
async function saveKioskHeartbeat(kiosks, alertLogs) {
  await ensureWriter();
  const client=await getPool().connect(), commits=[];
  try {
    await client.query('BEGIN');
    commits.push(await writeDelta(client,'kiosks',kiosks));
    commits.push(await writeDelta(client,'alertLogs',alertLogs));
    await client.query('COMMIT');commits.forEach(fn=>fn());
  } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally {client.release();}
}
async function close() {
  if (writer) {await writer.query('SELECT pg_advisory_unlock(hashtext(current_database()), 704303)').catch(()=>{});writer.release();writer=null;}
  if (pool) {await pool.end();pool=null;}
  writerLost=false;cache.clear();
}
module.exports={enabled,initDatabase,loadSnapshot,saveSnapshot,saveKioskHeartbeat,close,healthy,connectionOptions};
