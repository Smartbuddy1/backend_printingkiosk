'use strict';
// Exported-backend acceptance test. Runs exact server bytes in a disposable sandbox.
// Never starts a server from the checkout or reads its .env/settings/customer state.
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');

test('payment API regression: exported release server, mocked provider, no network or hardware', { timeout: 90000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiosk-deploy-test-'));
  fs.mkdirSync(path.join(dir, 'managed-update'));
  for (const name of ['server.js', 'rds-store.js', 'scanner.cjs', 'job-integrity.cjs']) fs.copyFileSync(path.join(root, name), path.join(dir, name));
  for (const name of ['backend.cjs', 'protocol.cjs', 'artifacts.cjs', 'transaction.cjs', 'key-policy.cjs']) fs.copyFileSync(path.join(root, 'managed-update', name), path.join(dir, 'managed-update', name));
  // .env loading is disabled only in the disposable fixture, never in shipped source.
  fs.writeFileSync(path.join(dir, 'load-env.js'), 'exports.loadEnv = () => ({});');
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ primary: pair.publicKey.export({ type: 'spki', format: 'pem' }) }));
  fs.writeFileSync(path.join(dir, 'start.cjs'), `
    const net=require('node:net');
    net.Socket.prototype.connect=function(){throw Error('Test blocks all outbound network');};
    const cp=require('node:child_process');
    for(const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])cp[name]=()=>{throw Error('Test blocks hardware/subprocesses');};
    const listen=net.Server.prototype.listen;
    net.Server.prototype.listen=function(...args){this.once('listening',()=>process.send({port:this.address().port}));return listen.apply(this,args);};
    process.on('message',m=>{if(m==='stop')process.exit(0);});

    const fs=require('node:fs');
    const rename=fs.renameSync;fs.renameSync=function(a,b){if(String(b).endsWith('data.json') && fs.existsSync('fail-save'))throw Error('Injected disk write failure');return rename(a,b);};
    const {EventEmitter}=require('node:events');
    require('node:https').request=(options,callback)=>{
      if(options.hostname!=='api.razorpay.com')throw Error('Unexpected provider host');
      const request=new EventEmitter();let raw='';request.write=b=>raw+=b;
      request.destroy=error=>request.emit('error',error);
      request.end=()=>queueMicrotask(()=>{
        const body=raw?JSON.parse(raw):{};let status=200,payload;
        const state=fs.existsSync('provider.json')?JSON.parse(fs.readFileSync('provider.json','utf8')):{};
        fs.appendFileSync('provider-calls.jsonl',JSON.stringify({method:options.method,path:options.path})+String.fromCharCode(10));
        if(options.method==='GET' && state.timeout){request.emit('timeout');return;}
        if(options.method==='POST'&&options.path==='/v1/payments/qr_codes'){
          if(body.notes.jobId.startsWith('CHECKOUT')){status=400;payload={error:{description:'Fixture QR product unavailable'}};}
          else payload={id:'qr_'+body.notes.jobId,image_url:'https://fixture.invalid/qr.png',close_by:Math.floor(Date.now()/1000)+900};
        }else if(options.method==='POST'&&options.path.endsWith('/close'))payload={status:'closed'};
        else if(options.method==='POST'&&options.path==='/v1/orders')payload={id:'order_'+body.notes.jobId+'_'+body.amount,amount:body.amount,currency:'INR',status:'created'};
        else if(options.method==='GET' && options.path.startsWith('/v1/payments/qr_codes?payment_id=')){
          if(state.unavailable){status=503;payload={error:{description:'Fixture unavailable'}};}
          else {const id=decodeURIComponent(options.path.split('payment_id=')[1]);payload={items:(state.mappings?.[id]||[]).map(id=>({id,entity:'qr_code'}))};}
        }else if(options.method==='GET' && options.path.startsWith('/v1/payments/qr_codes/')){
          if(state.unavailable){status=503;payload={error:{description:'Fixture unavailable'}};}
          else {const qr=decodeURIComponent(options.path.split('/')[4]);payload={items:state.payments?.[qr]||[]};}
        }else throw Error('Unexpected provider API: '+options.method+' '+options.path);
        const reply=()=>{const response=new EventEmitter();response.statusCode=status;callback(response);response.emit('data',Buffer.from(JSON.stringify(payload)));response.emit('end');};if(options.method==='POST'&&state.createDelay)setTimeout(reply,state.createDelay);else reply();
      });return request;
    };
    require('./server.js');
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|OS)$/i.test(name)));
  Object.assign(env, {
    RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture-api-secret',RAZORPAY_WEBHOOK_SECRET:'fixture-webhook-secret',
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
    if (method !== 'GET' && /^\/api\/super-admin\/(services|kiosk-services|kiosks|projects|kioskAdmins|kiosk-pricing)(\/|$)/.test(route)) {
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

  const state = value => fs.writeFileSync(path.join(dir, 'provider.json'), JSON.stringify(value));
  const calls = () => fs.readFileSync(path.join(dir,'provider-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(c=>c.method==='GET');
  const create=async jobId=>{const r=await req('/api/payment/create',{jobId,kioskId:ids[0],service:'print',fileName:'fixture.pdf',pageCount:1,copies:1,colorMode:'bw'});assert.equal(r.status,201,JSON.stringify(r.data)+output.slice(-4000));assert.ok(r.data.payment?.amountInPaise>0);return r.data;};
  const poll=async jobId=>(await req('/api/print/status/'+encodeURIComponent(jobId))).data;
  const eventFor=(c,event,paymentId='pay_'+c.job.jobId)=>{
    const amount=c.payment.amountInPaise,order=c.payment.razorpayOrderId||null;
    const payload={payment:{entity:{id:paymentId,entity:'payment',amount,currency:'INR',status:event==='payment.failed'?'failed':'captured',order_id:order,method:'upi',notes:{jobId:c.job.jobId}}}};
    if(event==='order.paid')payload.order={entity:{id:order,entity:'order',status:'paid',amount,amount_paid:amount,currency:'INR'}};
    if(event==='qr_code.credited')payload.qr_code={entity:{id:c.payment.razorpayQrCodeId,entity:'qr_code',notes:{jobId:c.job.jobId}}};
    return {entity:'event',event,contains:Object.keys(payload),payload};
  };
  const deliver=async(body,id,secret='fixture-webhook-secret')=>{
    const raw=JSON.stringify(body),signature=crypto.createHmac('sha256',secret).update(raw).digest('hex');
    const response=await fetch(origin+'/api/payment/webhook',{method:'POST',headers:{'Content-Type':'application/json','x-razorpay-signature':signature,'x-razorpay-event-id':id},body:raw});
    return {status:response.status,data:await response.json()};
  };
  const snapshotPayment=async c=>(await req('/api/super-admin/snapshot',undefined,admin)).data.data.payments.find(p=>p.paymentId===c.payment.paymentId);
  await t.test('legacy activation, updater token, service settings and paid jobs survive restart without re-enrollment',async()=>{
    const kioskId=ids[0], identity={kioskId,deviceId,channel:'production',policy:'application-v2'};
    const enrollment=await req('/api/kiosk/managed-update/enroll',{...identity,setupCode,signingKeyIds:['primary']});
    assert.equal(enrollment.status,200);
    const updater={'x-kiosk-update-token':enrollment.data.token};
    const check='/api/kiosk/managed-update/check?'+new URLSearchParams({...identity,currentVersion:'1.2.20-rc.23'});
    const heartbeat=()=>req('/api/kiosk/health',{kioskId,online:true,appVersion:'1.2.20-rc.23'});
    const readConfig=async()=>{
      const {data}=await req('/api/kiosk/config?kioskId='+kioskId);
      return {services:data.services,pricing:data.pricing,settings:data.kiosk.customerSettings,project:data.kiosk.projectId};
    };
    const binding=async()=> (await req('/api/kiosk/setup/check',{kioskId,setupCode,deviceId})).data.kiosk;
    assert.equal((await heartbeat()).status,200);
    assert.equal((await req(check,undefined,updater)).status,200);
    const config=await readConfig(), previous=await binding();
    assert.ok(previous.activatedAt && previous.deviceLocked);
    const paid=await create('CHECKOUT-PRIOR-PAID'), pending=await create('PRIOR-QR');
    const event=eventFor(paid,'payment.captured');
    assert.equal((await deliver(event,'prior-paid')).status,200);
    assert.equal((await poll(paid.job.jobId)).paymentStatus,'Payment Success');
    await stop();
    await start();
    assert.equal((await heartbeat()).status,200);
    assert.equal((await req(check,undefined,updater)).status,200);
    assert.deepEqual(await readConfig(),config);
    const current=await binding();
    assert.equal(current.activatedAt,previous.activatedAt);
    assert.equal(current.deviceLocked,true);
    assert.equal(current.reusableIdentity,false);
    assert.equal((await req('/api/kiosk/setup/check',{kioskId,setupCode,deviceId:'f'.repeat(64)})).status,409);
    assert.equal((await poll(paid.job.jobId)).paymentStatus,'Payment Success');
    assert.equal((await req('/api/print/start',{jobId:paid.job.jobId})).status,200);
    const done=await req('/api/print/status',{jobId:paid.job.jobId,kioskId,service:'print',fileName:'fixture.pdf',
      pageCount:1,copies:1,colorMode:'bw',printStatus:'Completed',completionConfirmed:true});
    assert.equal(done.status,200);
    assert.equal((await deliver(event,'prior-paid')).status,200);
    assert.equal((await poll(paid.job.jobId)).printStatus,'Completed');
    assert.equal((await poll(pending.job.jobId)).paymentStatus,'Payment Pending');
    assert.equal((await req('/api/print/start',{jobId:pending.job.jobId})).status,409);
    assert.equal((await deliver(eventFor(pending,'qr_code.credited'),'prior-qr')).status,200);
    assert.equal((await req('/api/print/start',{jobId:pending.job.jobId})).status,200);
  });
  for(const event of ['payment.captured','order.paid','payment.failed']) await t.test('Checkout '+event, async()=>{
    const c=await create('CHECKOUT-'+event);assert.ok(c.checkout?.orderId);assert.equal(c.qr,null);
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,409);
    assert.equal((await deliver(eventFor(c,event),'bad-'+event,'wrong-secret')).status,400);
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Pending');
    const r=await deliver(eventFor(c,event),'valid-'+event);assert.equal(r.status,200,JSON.stringify(r.data));
    assert.equal((await poll(c.job.jobId)).paymentStatus,event==='payment.failed'?'Payment Failed':'Payment Success');
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,event==='payment.failed'?409:200);
    assert.equal((await deliver(eventFor(c,event),'valid-'+event)).data.duplicate,true);
  });
  await t.test('direct QR payment.captured resolves through authenticated payment-to-QR lookup',async()=>{
    const c=await create('QR-DIRECT');assert.ok(c.qr?.id);assert.equal(c.checkout,null);
    const e=eventFor(c,'payment.captured'),pid=e.payload.payment.entity.id;
    state({mappings:{[pid]:[c.qr.id]}});
    const before=calls().length;
    assert.equal((await deliver(e,'qr-bad','wrong-secret')).status,400);
    assert.equal(calls().length,before,'invalid signature must never call provider');
    const response=await deliver(e,'qr-valid');assert.equal(response.status,200,JSON.stringify(response.data));
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Success');
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,200);
    assert.equal(calls().length,before+1,'paid poll skips provider');
    assert.equal((await deliver(e,'qr-repeat')).status,200);
    assert.equal((await poll(c.job.jobId)).printStatus,'Printing');
  });
  await t.test('existing qr_code.credited remains supported without provider lookup',async()=>{
    const c=await create('QR-LEGACY'),before=calls().length;
    assert.equal((await deliver(eventFor(c,'qr_code.credited'),'legacy')).status,200);
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Success');
    assert.equal(calls().length,before);
  });
  await t.test('direct QR failed event matches and a later captured attempt can recover',async()=>{
    const c=await create('QR-FAILED'),failure=eventFor(c,'payment.failed'),success=eventFor(c,'payment.captured','pay_recovered');
    state({mappings:{[failure.payload.payment.entity.id]:[c.qr.id],pay_recovered:[c.qr.id]}});
    assert.equal((await deliver(failure,'qr-fail')).status,200);
    assert.equal((await snapshotPayment(c)).status,'Failed');
    assert.equal((await deliver(success,'qr-recover')).status,200);
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Success');
  });
  await t.test('provider failure responds retryable 503 and same event succeeds on retry',async()=>{
    const c=await create('QR-RETRY'),e=eventFor(c,'payment.captured');state({unavailable:true});
    assert.equal((await deliver(e,'retry-same')).status,503);
    assert.equal((await snapshotPayment(c)).status,'Pending');
    state({mappings:{[e.payload.payment.entity.id]:[c.qr.id]}});
    assert.equal((await deliver(e,'retry-same')).status,200);
  });
  await t.test('notes alone and ambiguous/unrelated QR cannot grant payment',async()=>{
    const c=await create('QR-UNMATCHED'),e=eventFor(c,'payment.captured');
    for(const mapping of [[],['qr_other'],[c.qr.id,'qr_other']]) {
      state({mappings:{[e.payload.payment.entity.id]:mapping}});
      const r=await deliver(e,'unmatched-'+mapping.length);assert.equal(r.status,202);assert.equal(r.data.matched,false);
    }
    assert.equal((await snapshotPayment(c)).status,'Pending');
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,409);
  });
  await t.test('signed wrong amount/currency rejected, invoice preserved, corrected retry accepted',async()=>{
    const c=await create('CHECKOUT-MISMATCH');
    for(const change of [{amount:c.payment.amountInPaise+1},{currency:'USD'}]){
      const e=eventFor(c,'payment.captured');Object.assign(e.payload.payment.entity,change);
      assert.equal((await deliver(e,'mismatch')).status,409);
      const p=await snapshotPayment(c);assert.equal(p.amountInPaise,c.payment.amountInPaise);assert.equal(p.currency,'INR');assert.equal(p.status,'Pending');
    }
    assert.equal((await deliver(eventFor(c,'payment.captured'),'mismatch')).status,200);
  });
  await t.test('success is terminal across late failure, duplicate and invalid callback',async()=>{
    const c=await create('CHECKOUT-TERMINAL'),pid='pay_terminal';
    assert.equal((await deliver(eventFor(c,'payment.captured',pid),'terminal-paid')).status,200);
    await req('/api/print/start',{jobId:c.job.jobId});
    assert.equal((await deliver(eventFor(c,'payment.failed','pay_old_failure'),'terminal-failed')).status,200);
    const body={razorpay_order_id:c.checkout.orderId,razorpay_payment_id:pid,razorpay_signature:'wrong'};
    assert.equal((await req('/api/payment/verify',body)).status,400);
    body.razorpay_signature=crypto.createHmac('sha256','fixture-api-secret').update(c.checkout.orderId+'|'+pid).digest('hex');
    assert.equal((await req('/api/payment/verify',body)).status,200);
    assert.equal((await poll(c.job.jobId)).printStatus,'Printing');
    assert.equal((await req('/api/print/status',{jobId:c.job.jobId,printStatus:'Completed',completionConfirmed:true})).status,200);
    assert.equal((await req('/api/payment/verify',body)).status,200);
    assert.equal((await deliver(eventFor(c,'payment.captured',pid),'terminal-repeat')).status,200);
    assert.equal((await poll(c.job.jobId)).printStatus,'Completed');
    const p=await snapshotPayment(c);assert.equal(p.status,'Success');assert.equal(p.razorpayPaymentId,pid);
  });
  await t.test('existing signed Checkout callback works without webhook',async()=>{
    const c=await create('CHECKOUT-CALLBACK'),pid='pay_callback';
    const signature=crypto.createHmac('sha256','fixture-api-secret').update(c.checkout.orderId+'|'+pid).digest('hex');
    assert.equal((await req('/api/payment/verify',{razorpay_order_id:c.checkout.orderId,razorpay_payment_id:pid,razorpay_signature:signature})).status,200);
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Success');
  });
  await t.test('QR polling verifies capture without any webhook and opens print gate',async()=>{
    const c=await create('QR-POLL-PAID'),entity=eventFor(c,'payment.captured').payload.payment.entity;
    state({payments:{[c.qr.id]:[entity]}});const before=calls().length;
    const results=await Promise.all(Array.from({length:8},()=>poll(c.job.jobId)));
    assert.ok(results.every(r=>r.paymentStatus==='Payment Success'));
    assert.equal(calls().length,before+1);
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,200);
  });
  for(const [name,change] of Object.entries({empty:null,authorized:{status:'authorized'},failed:{status:'failed'},wrongAmount:{amount:1},wrongCurrency:{currency:'USD'},refunded:{amount_refunded:1},notCaptured:{captured:false},wrongOrder:{order_id:'order_other'},reusedPayment:{id:'pay_terminal'}})) await t.test('QR poll refuses '+name,async()=>{
    const c=await create('QR-POLL-'+name),entity={...eventFor(c,'payment.captured').payload.payment.entity,...change};
    state({payments:{[c.qr.id]:change?[entity]:[]}});const before=calls().length;
    const values=await Promise.all(Array.from({length:6},()=>poll(c.job.jobId)));
    assert.ok(values.every(v=>v.paymentStatus==='Payment Pending'));
    await poll(c.job.jobId);assert.equal(calls().length,before+1,'pending polls are throttled');
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,409);
  });
  for(const name of ['unavailable','timeout']) await t.test('QR provider '+name+' leaves payment pending',async()=>{
    const c=await create('QR-POLL-'+name);state({[name]:true});
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Pending');
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,409);
  });
  await t.test('polling retries after cooldown and confirms later capture',async()=>{
    const c=await create('QR-DELAYED'),entity=eventFor(c,'payment.captured').payload.payment.entity;
    state({});assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Pending');
    state({payments:{[c.qr.id]:[entity]}});
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Pending');
    await new Promise(resolve=>setTimeout(resolve,4100));
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Success');
  });
  await t.test('100 concurrent invoices have unique IDs; kiosk collisions cannot steal a job',async()=>{
    const invoices=await Promise.all(Array.from({length:100},(_,i)=>create('FLEET-'+i)));
    assert.equal(new Set(invoices.map(c=>c.payment.paymentId)).size,100);
    const c=invoices[0];
    assert.equal((await req('/api/payment/create',{jobId:c.job.jobId,kioskId:ids[1],service:'print',pageCount:1})).status,409);
    const saved=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.jobs.find(j=>j.jobId===c.job.jobId);
    assert.equal(saved.kioskId,ids[0]);
  });
  await t.test('invoice fields cannot be raised after order; completed replay cannot restart',async()=>{
    const c=await create('CHECKOUT-IMMUTABLE');
    for(const route of ['/api/files/upload','/api/jobs/settings']) {
      assert.equal((await req(route,{jobId:c.job.jobId,kioskId:ids[0],copies:99,pageCount:99})).status,409,route);
    }
    assert.equal((await deliver(eventFor(c,'payment.captured'),'immutable-paid')).status,200);
    assert.equal((await req('/api/print/status',{jobId:c.job.jobId,printStatus:'Completed',completionConfirmed:true})).status,200);
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).data.alreadyStarted,true);
    assert.equal((await create(c.job.jobId)).alreadyPaid,true);
    assert.equal((await poll(c.job.jobId)).printStatus,'Completed');
  });
  await t.test('legacy Back/edit creates a fresh invoice; paying the old amount never releases changed documents',async()=>{
    const c=await create('CHECKOUT-LEGACY-EDIT');
    const newer=await req('/api/payment/create',{jobId:c.job.jobId,kioskId:ids[0],service:'print',pageCount:1,copies:2,colorMode:'bw'});
    assert.equal(newer.status,201);assert.notEqual(newer.data.payment.paymentId,c.payment.paymentId);
    assert.equal(newer.data.payment.amountInPaise,c.payment.amountInPaise*2);
    assert.equal((await deliver(eventFor(c,'payment.captured'),'old-invoice-paid')).status,200);
    assert.equal((await poll(c.job.jobId)).paymentRecoveryRequired,true);
    assert.notEqual((await poll(c.job.jobId)).paymentStatus,'Payment Success');
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,409);
  });
  await t.test('late capture during replacement-order creation cannot be overwritten by pending',async()=>{
    const c=await create('CHECKOUT-REVISION-RACE');state({createDelay:150});
    const replacement=req('/api/payment/create',{jobId:c.job.jobId,kioskId:ids[0],service:'print',pageCount:1,copies:2,colorMode:'bw'});
    await new Promise(resolve=>setTimeout(resolve,35));
    assert.equal((await deliver(eventFor(c,'payment.captured'),'revision-race-paid')).status,200);
    assert.equal((await replacement).status,409);state({});
    const job=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.jobs.find(j=>j.jobId===c.job.jobId);
    assert.equal(job.paymentStatus,'Payment Success');assert.equal(job.paymentRecoveryRequired,true);
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,409);
  });
  await t.test('failed durable save returns 503 for webhook, polling and print gate; retry recovers',async()=>{
    const c=await create('CHECKOUT-DURABLE');const body=eventFor(c,'payment.captured');
    fs.writeFileSync(path.join(dir,'fail-save'),'fixture');
    try {
      assert.equal((await deliver(body,'durable-retry')).status,503);
      assert.equal((await req('/api/print/status/'+c.job.jobId)).status,503);
      assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,503);
    } finally {fs.unlinkSync(path.join(dir,'fail-save'));}
    assert.equal((await deliver(body,'durable-retry')).status,200);
    const disk=JSON.parse(fs.readFileSync(path.join(dir,'data.json'),'utf8'));
    assert.equal(disk.payments.find(p=>p.paymentId===c.payment.paymentId).status,'Success');
    assert.equal((await req('/api/print/start',{jobId:c.job.jobId})).status,200);
  });
  await t.test('enrolled runtime authenticates writes and heartbeat; expiry closes QR and records late money',async()=>{
    const enrolled=await req('/api/kiosk/managed-update/enroll',{kioskId:ids[1],setupCode,deviceId,channel:'production',runtimeAuthVersion:1});
    assert.equal(enrolled.status,200,JSON.stringify(enrolled.data));assert.equal(enrolled.data.runtimeAuthVersion,1);
    const headers={'x-kiosk-runtime-id':ids[1],'x-kiosk-runtime-token':enrolled.data.token};
    const body={jobId:'STRICT-SESSION',kioskId:ids[1],service:'print',fileName:'fixture.pdf',pageCount:1,copies:1,colorMode:'bw',customerSessionExpiresAt:Date.now()+180000};
    assert.equal((await req('/api/payment/create',body)).status,403);
    assert.equal((await req('/api/kiosk/health',{kioskId:ids[1],online:true})).status,403);
    const result=await req('/api/payment/create',body,headers);assert.equal(result.status,201,JSON.stringify(result.data));const c=result.data;
    assert.equal((await req('/api/print/status',{jobId:body.jobId,printStatus:'Completed'})).status,403);
    assert.equal((await req('/api/payment/end-session',{jobId:body.jobId},headers)).status,200);
    assert.equal((await req('/api/payment/'+c.payment.paymentId)).status,410);
    assert.equal((await snapshotPayment(c)).qrClosePending,false);
    assert.equal((await deliver(eventFor(c,'qr_code.credited'),'late-session')).status,200);
    const job=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.jobs.find(j=>j.jobId===body.jobId);
    assert.equal(job.paymentRecoveryRequired,true);assert.equal(job.printStatus,'Payment Success Print Failed');
    assert.equal((await req('/api/print/start',{jobId:body.jobId},headers)).status,409);
    assert.equal((await req('/api/payment/create',{jobId:'LEGACY-STILL-WORKS',kioskId:ids[0],service:'print',pageCount:1})).status,201);
  });
  await t.test('server-priced free printing retains approval and durable completion without a gateway charge',async()=>{
    const priced=await req('/api/super-admin/kiosk-pricing/'+ids[0],{rates:{print:{bw:0,color:0}}},admin,'PUT');
    assert.equal(priced.status,200,JSON.stringify(priced.data));
    const c=await req('/api/payment/create',{jobId:'FREE-PRINT',kioskId:ids[0],service:'print',pageCount:3,copies:2,colorMode:'bw'});
    assert.equal(c.status,201);assert.equal(c.data.freePrint,true);assert.equal(c.data.payment,null);
    const result=await req('/api/print/status',{jobId:'FREE-PRINT',printStatus:'Completed',completionConfirmed:true});
    assert.equal(result.status,200);assert.equal(result.data.job.paymentStatus,'Payment Success');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'data.json'),'utf8')).jobs.find(j=>j.jobId==='FREE-PRINT').printStatus,'Completed');
    assert.equal((await req('/api/super-admin/kiosk-pricing/'+ids[0],{},admin,'DELETE')).status,200);
  });
  for (const kioskId of ['KIOSK-01','REUSED-02']) await t.test('delete and recreate '+kioskId+': new install works; old token/device cannot take over',async()=>{
    const initial=(await req('/api/super-admin/snapshot',undefined,admin)).data.data.kiosks;
    if(initial.some(k=>k.kioskId===kioskId))assert.equal((await req('/api/super-admin/kiosks/'+kioskId,{},admin,'DELETE')).status,200);
    assert.equal((await req('/api/super-admin/kiosks',{kioskId,name:'Old fixture',projectId,setupCode:'OLD-CODE'},admin)).status,201);
    assert.equal((await req('/api/kiosk/setup/activate',{kioskId,setupCode:'OLD-CODE',deviceId})).status,200);
    const old=await req('/api/kiosk/managed-update/enroll',{kioskId,setupCode:'OLD-CODE',deviceId,channel:'production',runtimeAuthVersion:1});assert.equal(old.status,200);
    if(kioskId==='KIOSK-01') {
      assert.equal((await req('/api/kiosk/setup/activate',{kioskId,setupCode:'OLD-CODE',deviceId,setupIdentityVersion:1})).status,409);
      assert.equal((await req('/api/kiosk/managed-update/enroll',{kioskId,setupCode:'OLD-CODE',deviceId,channel:'production',signingKeyIds:['primary']})).status,400);
    }
    const historyId='HISTORY-'+kioskId;
    const oldHeaders={'x-kiosk-runtime-id':kioskId,'x-kiosk-runtime-token':old.data.token};
    assert.equal((await req('/api/payment/create',{jobId:historyId,kioskId,service:'print',pageCount:1},oldHeaders)).status,201);
    assert.equal((await req('/api/super-admin/kiosks/'+kioskId,{},admin,'DELETE')).status,200);
    assert.equal((await req('/api/super-admin/kiosks',{kioskId,name:'Recreated fixture',projectId,setupCode:'NEW-CODE'},admin)).status,201);
    const identity={kioskId,setupCode:'NEW-CODE',deviceId:'b'.repeat(64),setupIdentityVersion:1};
    assert.equal((await req('/api/kiosk/setup/check',{...identity,setupCode:'OLD-CODE'})).status,403);
    const check=await req('/api/kiosk/setup/check',identity);assert.equal(check.status,200);assert.equal(check.data.kiosk.reusableIdentity,true);assert.equal(check.data.kiosk.alreadyActivated,false);
    assert.equal((await req('/api/kiosk/setup/activate',identity)).status,200);
    const fresh=await req('/api/kiosk/managed-update/enroll',{...identity,channel:'production',policy:'application-v2',runtimeAuthVersion:1,signingKeyIds:['primary']});
    assert.equal(fresh.status,200,JSON.stringify(fresh.data));assert.equal(fresh.data.setupIdentityVersion,1);assert.notEqual(fresh.data.token,old.data.token);
    assert.equal((await req('/api/kiosk/setup/check',{...identity,deviceId})).status,409);
    assert.equal((await req('/api/kiosk/health',{kioskId,online:true},oldHeaders)).status,403);
    assert.equal((await req('/api/payment/create',{jobId:'STALE-'+kioskId,kioskId,service:'print',pageCount:1},oldHeaders)).status,403);
    const qs=new URLSearchParams({kioskId,deviceId:identity.deviceId,channel:'production',policy:'application-v2',currentVersion:'1.2.20-rc.57'});
    assert.equal((await req('/api/kiosk/managed-update/check?'+qs,undefined,{'x-kiosk-update-token':old.data.token})).status,403);
    assert.equal((await req('/api/kiosk/managed-update/check?'+qs,undefined,{'x-kiosk-update-token':fresh.data.token})).status,200);
    assert.ok((await req('/api/super-admin/snapshot',undefined,admin)).data.data.jobs.some(j=>j.jobId===historyId),'Historical jobs are retained');
    assert.equal((await req('/api/kiosk/setup/check',identity)).data.kiosk.reusableIdentity,true);
  });
  await t.test('success survives restart and replay does not requeue',async()=>{
    state({});await stop();await start();
    assert.equal((await poll('QR-DIRECT')).paymentStatus,'Payment Success');
    assert.equal((await poll('QR-DIRECT')).printStatus,'Printing');
    for(const kioskId of ['KIOSK-01','REUSED-02']) assert.equal((await req('/api/kiosk/setup/check',{kioskId,setupCode:'NEW-CODE',deviceId:'b'.repeat(64)})).data.kiosk.reusableIdentity,true);
  });
  await t.test('without webhook secret webhook rejects; independent QR verification still works',async()=>{
    await stop();delete env.RAZORPAY_WEBHOOK_SECRET;await start();
    const c=await create('QR-NO-WEBHOOK'),entity=eventFor(c,'payment.captured').payload.payment.entity;
    assert.equal((await deliver(eventFor(c,'payment.captured'),'no-secret')).status,503);
    state({payments:{[c.qr.id]:[entity]}});
    assert.equal((await poll(c.job.jobId)).paymentStatus,'Payment Success');
  });
});
