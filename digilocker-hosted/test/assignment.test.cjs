'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {requireKioskEnabled}=require('../../digilocker-local/kiosk-policy.cjs');
const config={backend:'http://127.0.0.1:5080'};
test('assigned enabled service is sufficient even with the old checkbox false',async()=>{
  const data={kiosk:{kioskId:'TEST-A',customerSettings:{digilocker:false}},services:[{id:'locker',mode:'digilocker',enabled:true}]};
  const request=async()=>new Response(JSON.stringify(data));
  assert.equal(await requireKioskEnabled(config,'TEST-A',request),'TEST-A');
  data.kiosk.kioskId='TEST-B';await assert.rejects(requireKioskEnabled(config,'TEST-A',request),{code:'DIGILOCKER_KIOSK_DISABLED'});
});
test('removed, disabled or malformed assignments cannot be enabled by an old checkbox',async()=>{
  for(const services of [[],null,{},[{mode:'digilocker',enabled:false}],[{mode:'upload',enabled:true}]]){
    const data={kiosk:{kioskId:'TEST-A',customerSettings:{digilocker:true}},services};
    await assert.rejects(requireKioskEnabled(config,'TEST-A',async()=>new Response(JSON.stringify(data))),{code:'DIGILOCKER_KIOSK_DISABLED'});
  }
});
test('older backend responses without services keep existing boolean compatibility',async()=>{
  assert.equal(await requireKioskEnabled(config,'TEST-A',async()=>new Response(JSON.stringify({kiosk:{kioskId:'TEST-A',customerSettings:{digilocker:true}}}))),'TEST-A');
});
