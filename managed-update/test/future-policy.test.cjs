'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const p=require('../protocol.cjs'),tx=require('../transaction.cjs'),{build}=require('../release.cjs'),backend=require('../backend.cjs');
const key=crypto.generateKeyPairSync('rsa',{modulusLength:3072});
const keys={primary:key.publicKey.export({type:'spki',format:'pem'})};
const spec={version:'1.2.20-rc.23',channel:'staging',backend:'https://updates.example.test',privateKey:key.privateKey,targetKioskIds:['NEW-01'],policy:p.POLICY};
const files=[
  'resources/app/frontend/assets/vendor/orientation/osd.traineddata.gz',
  'resources/app/frontend/assets/vendor/orientation/core.wasm',
  'resources/app/frontend/assets/vendor/orientation/LICENSE.txt',
  'resources/app/desktop-production/scanner-runtime.cjs',
  'resources/app/backend/scanner.cjs',
  'resources/app/electron/update-hook.cjs'
].map(file=>({file,from:[null],bytes:Buffer.from('fixture '+file)}));
test('new policy signs models and application modules; legacy cannot silently accept them',()=>{
  const r=build({...spec,files});assert.equal(p.verifyBundle(r.bytes,r.manifest,keys).files.length,files.length);
  assert.throws(()=>build({...spec,policy:undefined,files}),/Unsafe/);
  const unsigned={...r.manifest};delete unsigned.policy;assert.throws(()=>p.verifyManifest(unsigned,keys),/signature/);
  assert.throws(()=>p.verifyManifest({...r.manifest,policy:'anything'},keys),/policy/);
});
test('new policy still refuses updater/settings/secrets/drivers/runtime and unsafe Windows paths',()=>{
  for(const file of ['managed-update/app-hook.cjs','managed-update/protocol.cjs','managed-update/settings.json','resources/app/scanner-bin/scanner.exe','SmartPrintingKiosk.exe','resources/app/.env','resources/app/frontend/config.js','resources/app/frontend/assets/settings.json','resources/app/frontend/assets/access-token.json','resources/app/electron/config.json','resources/app/frontend/assets/../a.js','resources/app/frontend/assets/a.js:secret','resources/app/frontend/assets/NUL.txt'])assert.equal(p.allowedFile(file,p.POLICY),false,file);
  assert.throws(()=>build({...spec,files:[{file:'resources/app/package.json',from:[null],bytes:Buffer.from(JSON.stringify({version:spec.version,main:'evil.js'}))}]}),/identity/);
  assert.throws(()=>build({...spec,files:[{file:'resources/app/electron/main.js',from:[null],bytes:Buffer.from(p.HOOK)}]}),/integration/);
});
test('new-install releases cannot target old enrolled kiosks; channel and version remain enforced',()=>{
  const release={...build({...spec,files}).manifest,active:true,targetKioskIds:['OLD-01','NEW-01']};
  assert.equal(backend.choose([release],{kioskId:'OLD-01'},'1.2.20-rc.8','staging'),null);
  const kiosk={kioskId:'NEW-01',managedUpdatePolicy:p.POLICY};
  assert.equal(backend.choose([release],kiosk,'1.2.20-rc.22','staging'),release);
  assert.equal(backend.choose([release],kiosk,'1.2.20-rc.22','production'),null);
  assert.equal(backend.choose([release],kiosk,'1.2.20-rc.23','staging'),null);
});
test('model/module transaction and interrupted apply recover while preserving activation',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'future-update-')),root=path.join(dir,'app'),state=path.join(dir,'state');
  fs.mkdirSync(root);fs.mkdirSync(state);fs.writeFileSync(path.join(root,'kiosk-config.json'),'activation fixture');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const r=build({...spec,files}),bundle=p.verifyBundle(r.bytes,r.manifest,keys);
  let journal=tx.prepare(root,state,bundle,r.manifest);
  assert.throws(()=>tx.apply(root,state,journal,i=>{if(i===2)throw Error('power loss');}));tx.recover(root,state);
  for(const f of files)assert.equal(fs.existsSync(path.join(root,f.file)),false);
  journal=tx.prepare(root,state,bundle,r.manifest);tx.apply(root,state,journal);tx.commit(root,state,journal);
  for(const f of files)assert.deepEqual(fs.readFileSync(path.join(root,f.file)),f.bytes);
  assert.equal(fs.readFileSync(path.join(root,'kiosk-config.json'),'utf8'),'activation fixture');
  assert.equal(tx.readJSON(path.join(state,'installed.json')).version,spec.version);
});
