'use strict';
// Exported-backend acceptance test. Runs exact server bytes in a disposable sandbox.
// Never starts a server from the checkout or reads its .env/settings/customer state.
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { build } = require('../release.cjs'), cli = require('../cli.cjs');
const root = path.resolve(__dirname, '../..');

test('deployment backend: auth, enrollment, signed upload, CLI target/pause, persistence and legacy isolation', { timeout: 45000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiosk-deploy-test-'));
  fs.mkdirSync(path.join(dir, 'managed-update'));
  for (const name of ['server.js', 'rds-store.js', 'scanner.cjs', 'job-integrity.cjs']) fs.copyFileSync(path.join(root, name), path.join(dir, name));
  for (const name of ['backend.cjs', 'protocol.cjs', 'artifacts.cjs', 'transaction.cjs', 'key-policy.cjs']) fs.copyFileSync(path.join(root, 'managed-update', name), path.join(dir, 'managed-update', name));
  // .env loading is disabled only in the disposable fixture, never in shipped source.
  fs.writeFileSync(path.join(dir, 'load-env.js'), 'exports.loadEnv = () => ({});');
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ primary: pair.publicKey.export({ type: 'spki', format: 'pem' }) }));
  const newPair=crypto.generateKeyPairSync('rsa',{modulusLength:3072});
  fs.writeFileSync(path.join(dir,'managed-update/new-install-keys.json'),JSON.stringify({newpc:newPair.publicKey.export({type:'spki',format:'pem'}),'recovery-20261202-rc26':newPair.publicKey.export({type:'spki',format:'pem'})}));
  fs.writeFileSync(path.join(dir, 'start.cjs'), `
    const net=require('node:net');
    net.Socket.prototype.connect=function(){throw Error('Test blocks all outbound network');};
    const cp=require('node:child_process');
    for(const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])cp[name]=()=>{throw Error('Test blocks hardware/subprocesses');};
    const listen=net.Server.prototype.listen;
    net.Server.prototype.listen=function(...args){this.once('listening',()=>process.send({port:this.address().port}));return listen.apply(this,args);};
    process.on('message',m=>{if(m==='stop')process.exit(0);});
    require('./server.js');
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|OS)$/i.test(name)));
  Object.assign(env, {
    NODE_PATH: path.join(root, 'node_modules'), NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
    ADMIN_EMAIL: 'fixture-admin@example.test', ADMIN_PASSWORD: 'fixture-password-123',
    SUPER_ADMIN_EMAIL: 'fixture-super@example.test', SUPER_ADMIN_PASSWORD: 'fixture-super-password-123',
    DATA_PATH: path.join(dir, 'data.json'), SETTINGS_PATH: path.join(dir, 'settings.json'),
    ADMIN_SESSIONS_PATH: path.join(dir, 'sessions.json'), MOBILE_UPLOAD_SESSIONS_PATH: path.join(dir, 'mobile.json'),
    MANAGED_UPDATE_PUBLIC_KEYS_FILE: path.join(dir, 'keys.json'), MANAGED_UPDATE_ARTIFACT_DIR: path.join(dir, 'artifacts'),
    MANAGED_UPDATE_PUBLIC_BASE: 'https://updates.example.test'
  });
  let child, origin, ended, output = '';
  const stop = async () => { if (child?.connected) child.send('stop'); if (ended) await ended; };
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const start = async () => {
    child = spawn(process.execPath, ['start.cjs'], { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    ended = new Promise(resolve => child.once('exit', resolve));
    child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
    origin = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(Error('Fixture startup timeout: ' + output)); }, 10000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(Error(output)); });
      child.once('message', ({ port }) => { clearTimeout(timer); resolve('http://127.0.0.1:' + port); });
    });
  };
  await start();
  const req = async (route, body, headers = {}, method = body === undefined ? 'GET' : 'POST') => {
    if (method !== 'GET' && /^\/api\/super-admin\/(services|kiosk-services|kiosks|projects|kioskAdmins)(\/|$)/.test(route)) {
      const snapshot = await (await fetch(origin + '/api/super-admin/snapshot', {headers})).json();
      headers = {...headers, 'X-Kiosk-Config-Version': String(snapshot.data.config.version)};
    }
    const r = await fetch(origin + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const health = await req('/api/health'); assert.equal(health.data.persistence, 'local-json');
  const login = await req('/api/auth/login', { email: env.SUPER_ADMIN_EMAIL, password: env.SUPER_ADMIN_PASSWORD });
  assert.equal(login.status, 200); const token = login.data.token, admin = { Authorization: 'Bearer ' + token };
  const snapshot = (await req('/api/super-admin/snapshot', undefined, admin)).data.data;
  let projectId = snapshot.projects[0]?.projectId;
  if (!projectId) {
    const adminId = snapshot.kioskAdmins[0]?.adminId;
    assert.ok(adminId, 'Fixture must have a default kiosk admin');
    const project = await req('/api/super-admin/projects', { projectId: 'CLI-PROJECT', name: 'Fixture project', adminId }, admin);
    assert.equal(project.status, 201, JSON.stringify(project.data)); projectId = project.data.record.projectId;
  }
  const ids = ['CLI-KIOSK-03', 'CLI-KIOSK-04'], deviceId = 'a'.repeat(64), setupCode = 'FIXTURE-123';
  for (const kioskId of ids) {
    assert.equal((await req('/api/super-admin/kiosks', { kioskId, name: 'Test fixture', projectId, setupCode }, admin)).status, 201);
    assert.equal((await req('/api/kiosk/setup/activate', { kioskId, setupCode, deviceId })).status, 200);
  }
  const scanId='fixture-scanner';
  assert.equal((await req('/api/super-admin/services', {id:scanId,title:'Scan & Print',mode:'scan',enabled:true,kioskIds:[ids[0]],projectIds:[projectId]},admin)).status,201);
  const scanConfig=(await req('/api/kiosk/config?kioskId='+ids[0])).data;
  assert.equal(scanConfig.services.find(s=>s.id===scanId)?.mode,'scan');
  assert.equal((await req('/api/scanner/capture',{})).status,503,'EC2 cannot access scanner hardware');
  assert.equal((await req('/api/super-admin/services/'+scanId,{enabled:false},admin,'PUT')).status,200);
  const privateId='scope-private';
  assert.equal((await req('/api/super-admin/services',{id:privateId,title:'Private',mode:'upload',enabled:true,kioskIds:[ids[0]],projectIds:[projectId]},admin)).status,201);
  const other=(await req('/api/kiosk/config?kioskId='+ids[1])).data;
  assert.ok(!other.services.some(s=>s.id===privateId));
  assert.equal((await req('/api/super-admin/services/'+privateId,{kioskIds:[]},admin,'PUT')).status,400);
  assert.equal((await req('/api/super-admin/services',{id:'scope-shared',title:'Shared',mode:'digilocker',enabled:true,kioskIds:[],projectIds:[projectId]},admin)).status,201);
  const edited=await req('/api/super-admin/kiosk-services/'+ids[0]+'/scope-shared',{title:'Only first kiosk'},admin,'PUT');
  assert.equal(edited.status,200);assert.deepEqual(edited.data.record.kioskIds,[ids[0]]);
  const after=(await req('/api/super-admin/snapshot',undefined,admin)).data.data;
  assert.equal(after.services.find(s=>s.id==='scope-shared').title,'Shared');
  assert.ok(!after.services.find(s=>s.id==='scope-shared').excludedKioskIds.includes(ids[1]));
  const identity = { kioskId: ids[0], deviceId, channel: 'staging' };
  assert.equal((await req('/api/kiosk/managed-update/enroll', { ...identity, setupCode: 'WRONG' })).status, 403);
  const enrolled = await req('/api/kiosk/managed-update/enroll', { ...identity, setupCode }); assert.equal(enrolled.status, 200);
  const auth = { 'x-kiosk-update-token': enrolled.data.token };
  const built = build({ version: '1.2.20-rc.1', channel: 'staging', backend: 'https://updates.example.test', privateKey: pair.privateKey,
    files: [{ file: 'resources/app/frontend/responsive.css', from: [null], bytes: Buffer.from('body{}') }], targetKioskIds: [ids[1]] });
  const payload = { manifest: built.manifest, artifact: built.bytes.toString('base64') };
  const file = path.join(dir, 'release.pkrelease'); fs.writeFileSync(file, JSON.stringify(payload));
  assert.equal((await req('/api/super-admin/managed-update/artifacts', payload)).status, 401);
  assert.equal((await req('/api/super-admin/releases', { ...built.manifest, active: true }, admin)).status, 400);
  assert.equal((await req('/api/super-admin/managed-update/artifacts', { ...payload, artifact: Buffer.from('bad').toString('base64') }, admin)).status, 400);
  const opts = { server: origin, kiosk: ids[0], local: true, release: file, command: 'push', dryRun: true };
  await cli.execute(opts, { token, log: () => {} });
  assert.equal((await req('/api/super-admin/snapshot', undefined, admin)).data.data.releases.length, 0);
  opts.dryRun = false;
  await cli.execute(opts, { token, log: () => {} }); await cli.execute(opts, { token, log: () => {} });
  const records = (await req('/api/super-admin/snapshot', undefined, admin)).data.data.releases;
  assert.equal(records.length, 1); assert.deepEqual(records[0].targetKioskIds, [ids[0]]);
  const downloaded = await fetch(origin + new URL(built.manifest.downloadUrl).pathname);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), built.bytes);
  const route = '/api/kiosk/managed-update/check?' + new URLSearchParams({ ...identity, currentVersion: '1.2.19-rc.5' });
  assert.equal((await req(route)).status, 403);
  assert.equal((await req(route, undefined, auth)).data.manifest.version, built.manifest.version);
  assert.equal((await req('/api/kiosk/update/manifest?' + new URLSearchParams({ ...identity, currentVersion: '1.2.19-rc.5' }))).data.updateAvailable, false);
  assert.equal((await req('/api/kiosk/managed-update/status', { ...identity, currentVersion: '1.2.19-rc.5', status: 'deferred' }, auth)).status, 200);
  assert.equal((await req('/api/kiosk/managed-update/status', { ...identity, kioskId: ids[1], currentVersion: '1.2.19-rc.5', status: 'updated' }, auth)).status, 403);
  await stop(); await start();
  assert.equal((await req(route, undefined, auth)).data.manifest.version, built.manifest.version);
  opts.server = origin;
  await cli.execute({ ...opts, command: 'pause' }, { token, log: () => {} });
  assert.equal((await req(route, undefined, auth)).data.manifest, null);
  assert.equal((await req('/api/super-admin/releases/' + records[0].releaseId, { version: '9.0.0' }, admin, 'PATCH')).status, 400);
  const policy='application-v2';
  assert.equal((await req('/api/super-admin/managed-update/capabilities')).status,401);
  assert.ok((await req('/api/super-admin/managed-update/capabilities',undefined,admin)).data.policies.includes(policy));
  assert.ok((await req('/api/kiosk/managed-update/capabilities')).data.policies.includes(policy));
  const futureIdentity={kioskId:ids[1],deviceId,channel:'staging',policy};
  const futureEnrollment=await req('/api/kiosk/managed-update/enroll',{...futureIdentity,setupCode});
  assert.equal(futureEnrollment.status,200);assert.equal(futureEnrollment.data.policy,policy);
  const futureAuth={'x-kiosk-update-token':futureEnrollment.data.token};
  const future=build({version:'1.2.20-rc.23',channel:'staging',policy,backend:'https://updates.example.test',privateKey:pair.privateKey,targetKioskIds:[ids[1]],files:[{file:'resources/app/frontend/assets/model.gz',from:[null],bytes:Buffer.from('model fixture')}]});
  const futurePayload={manifest:future.manifest,artifact:future.bytes.toString('base64')};
  assert.equal((await req('/api/super-admin/managed-update/artifacts',futurePayload,admin)).status,201);
  assert.equal((await req('/api/super-admin/releases',{...future.manifest,targetKioskIds:[ids[0]],active:true},admin)).status,400,'New policy cannot target a legacy kiosk');
  const published=await req('/api/super-admin/releases',{...future.manifest,releaseId:'FUTURE-FIXTURE',active:true},admin);
  assert.equal(published.status,201,JSON.stringify(published.data));
  const futureRoute='/api/kiosk/managed-update/check?'+new URLSearchParams({...futureIdentity,currentVersion:'1.2.20-rc.22'});
  assert.equal((await req(futureRoute,undefined,futureAuth)).data.manifest.policy,policy);
  assert.equal((await req(futureRoute.replace('&policy='+policy,''),undefined,futureAuth)).status,403);
  assert.equal((await req('/api/kiosk/managed-update/status',{...futureIdentity,currentVersion:'1.2.20-rc.23',status:'updated'},futureAuth)).status,200);
  await stop();await start();
  assert.equal((await req(futureRoute,undefined,futureAuth)).data.manifest.version,future.manifest.version);
  const persisted=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.kiosks.find(k=>k.kioskId===ids[1]);
  assert.equal(persisted.managedUpdatePolicy,policy);
  assert.equal((await req('/api/super-admin/releases/FUTURE-FIXTURE',{active:false},admin,'PATCH')).status,200);
  assert.equal((await req(futureRoute,undefined,futureAuth)).data.manifest,null);
  const original=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.kiosks.find(k=>k.kioskId===ids[0]);
  assert.equal((await req('/api/kiosk/managed-update/enroll',{...identity,setupCode,policy:'application-v2',signingKeyIds:['newpc']})).status,400,'Existing trust must not migrate');
  assert.deepEqual((await req('/api/super-admin/snapshot',undefined,admin)).data.data.kiosks.find(k=>k.kioskId===ids[0]),original);
  const freshId='NEWPC-KEY-FIXTURE';
  assert.equal((await req('/api/super-admin/kiosks',{kioskId:freshId,name:'New PC fixture',projectId,setupCode},admin)).status,201);
  const setup={kioskId:freshId,setupCode,deviceId,setupIdentityVersion:1};
  const preflight=await req('/api/kiosk/setup/check',setup);
  assert.equal(preflight.status,200);
  assert.equal(preflight.data.kiosk.reusableIdentity,true);
  assert.equal(preflight.data.kiosk.deviceLocked,false);
  assert.equal((await req('/api/kiosk/setup/activate',setup)).status,200);
  const freshIdentity={kioskId:freshId,deviceId,channel:'staging',policy:'application-v2'};
  const capabilities=await req('/api/kiosk/managed-update/capabilities');
  for(const feature of ['runtime-auth-v1','payment-integrity-v1','reusable-kiosk-id-v1','signing-key-registration-v1']){
    assert.ok(capabilities.data.features.includes(feature),feature);
  }
  assert.ok(capabilities.data.signingKeyIds.includes('primary'));assert.ok(capabilities.data.signingKeyIds.includes('newpc'));
  assert.equal(capabilities.data.signingKeyFingerprints.newpc,crypto.createHash('sha256').update(newPair.publicKey.export({type:'spki',format:'der'})).digest('hex'));
  assert.equal((await req('/api/super-admin/managed-update/capabilities')).status,401);
  const freshEnroll=await req('/api/kiosk/managed-update/enroll',{...freshIdentity,setupCode,runtimeAuthVersion:1,signingKeyIds:['newpc']});
  assert.equal(freshEnroll.status,200);assert.deepEqual(freshEnroll.data.signingKeyIds,['newpc']);
  assert.equal(freshEnroll.data.runtimeAuthVersion,1);
  assert.equal(freshEnroll.data.setupIdentityVersion,1);
  const retry=await req('/api/kiosk/setup/check',setup);
  assert.equal(retry.data.kiosk.alreadyActivated,true);
  assert.equal(retry.data.kiosk.deviceLocked,true);
  assert.equal(retry.data.kiosk.reusableIdentity,true);
  const freshAuth={'x-kiosk-update-token':freshEnroll.data.token};
  const next=build({version:'1.2.20-rc.24.1',channel:'staging',backend:'https://updates.example.test',privateKey:newPair.privateKey,keyId:'newpc',policy:'application-v2',files:[{file:'resources/app/package.json',from:[null],bytes:Buffer.from(JSON.stringify({version:'1.2.20-rc.24.1',main:'electron/main.js'}))}],targetKioskIds:[freshId]});
  assert.equal((await req('/api/super-admin/managed-update/artifacts',{manifest:next.manifest,artifact:next.bytes.toString('base64')},admin)).status,201);
  assert.equal((await req('/api/super-admin/releases',{...next.manifest,releaseId:'NEW-WRONG-TARGET',active:true,targetKioskIds:[ids[0]]},admin)).status,400);
  assert.equal((await req('/api/super-admin/releases',{...next.manifest,releaseId:'NEW-TEST-RELEASE',active:true},admin)).status,201);
  const freshRoute='/api/kiosk/managed-update/check?'+new URLSearchParams({...freshIdentity,currentVersion:'1.2.20-rc.24'});
  assert.equal((await req(freshRoute,undefined,freshAuth)).data.manifest.version,'1.2.20-rc.24.1');
  await stop();await start();
  assert.equal((await req(freshRoute,undefined,freshAuth)).data.manifest.signingKeyId,'newpc','Registration survives restart');
  assert.equal((await req(route,undefined,auth)).data.manifest,null,'Old kiosk remains on its paused original release');
  // Actual exported API: restore only the user's named old-key kiosk on its original device.
  const recoveryId='KIOSK-03';
  assert.equal((await req('/api/super-admin/kiosks',{kioskId:recoveryId,name:'Recovery fixture',projectId,setupCode},admin)).status,201);
  assert.equal((await req('/api/kiosk/setup/activate',{kioskId:recoveryId,setupCode,deviceId})).status,200);
  const recoveryIdentity={kioskId:recoveryId,deviceId,channel:'production',policy:'application-v2'};
  const legacyEnroll=await req('/api/kiosk/managed-update/enroll',{...recoveryIdentity,setupCode});assert.equal(legacyEnroll.status,200);
  const legacyAuth={'x-kiosk-update-token':legacyEnroll.data.token};
  assert.equal((await req('/api/kiosk/managed-update/status',{...recoveryIdentity,currentVersion:'1.2.20-rc.23',status:'current'},legacyAuth)).status,200);
  const recoveryBody={...recoveryIdentity,setupCode,signingKeyIds:['recovery-20261202-rc26'],trustRecovery:'kiosk03-rc23-to-rc26'};
  assert.equal((await req('/api/kiosk/managed-update/enroll',{...recoveryBody,deviceId:'b'.repeat(64)})).status,409);
  assert.equal((await req('/api/kiosk/managed-update/enroll',{...recoveryBody,setupCode:'WRONG'})).status,403);
  const beforeRecovery=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.kiosks.find(k=>k.kioskId===recoveryId);
  const recoveryResult=await req('/api/kiosk/managed-update/enroll',recoveryBody);
  assert.equal(recoveryResult.status,200,JSON.stringify(recoveryResult.data));
  const recovered=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.kiosks.find(k=>k.kioskId===recoveryId);
  for(const field of ['activationDeviceId','activatedAt','projectId','setupCode'])assert.deepEqual(recovered[field],beforeRecovery[field]);
  assert.deepEqual(recovered.managedUpdateSigningKeyIds,['recovery-20261202-rc26']);assert.ok(recovered.managedUpdateTrustRecovery.at);
  const recoveryRoute='/api/kiosk/managed-update/check?'+new URLSearchParams({...recoveryIdentity,currentVersion:'1.2.20-rc.27'});
  assert.equal((await req(recoveryRoute,undefined,legacyAuth)).status,403,'Old updater token is revoked for this device only');
  const recoveryAuth={'x-kiosk-update-token':recoveryResult.data.token};
  assert.equal((await req(recoveryRoute,undefined,recoveryAuth)).status,200);
  await stop();await start();
  assert.equal((await req(recoveryRoute,undefined,recoveryAuth)).status,200,'Recovery persists across restart');

});
