'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {classify,mode,failure,inspect} = require('./rc58-ec2-check.cjs');

test('report only generic endpoint details and allowlisted errors', () => {
  for (const [name,category] of [
    ['localhost','loopback'],['[::1]','loopback'],['10.11.12.13','private-IP'],
    ['172.20.1.2','private-IP'],['192.168.2.1','private-IP'],['db.example.invalid','other DNS'],
    ['db.sample.ap-south-1.rds.amazonaws.com','AWS RDS'],['opaque.pooler.supabase.com','Supabase']
  ]) assert.equal(classify(name),category);
  assert.equal(mode('false'),'false');
  assert.equal(mode('private-data'),'other');
  assert.equal(failure({message:'private-data',code:'private-data'}),'UNKNOWN');
  assert.equal(failure(Error('The server does not support SSL connections')),'NO_SERVER_TLS');
  assert.equal(failure({code:'CERT_HAS_EXPIRED'}),'CERT_HAS_EXPIRED');
});
function fixture(authorized, readOnly) {
  const calls=[];
  return {calls, connection:{stream:{authorized}},
    async connect(){calls.push('connect');}, async end(){calls.push('end');},
    async query(sql){
      calls.push(sql);
      if(sql.includes('pg_database'))return {rows:[{read_only:readOnly}]};
      if(sql.includes('kiosk_jobs'))return {rows:[{printing:2,recent_pending:1}]};
    }};
}
test('untrusted TLS and unexpected transaction mode stop before job queries', async () => {
  const failed=fixture(false,'on');
  await assert.rejects(inspect(failed),/unverified/);
  assert.deepEqual(failed.calls,['connect','end']);
  const writable=fixture(true,'off');
  await assert.rejects(inspect(writable),/transaction/);
  assert.equal(writable.calls.some(sql=>sql.includes('kiosk_jobs')),false);
  assert.equal(writable.calls.at(-1),'end');
});
test('successful inspection reads aggregate counts in one read-only transaction', async () => {
  const db=fixture(true,'on');
  const result=await inspect(db);
  assert.equal(result.printing,2);
  assert.deepEqual(db.calls.slice(0,2),['connect','BEGIN READ ONLY']);
  assert.deepEqual(db.calls.slice(-2),['ROLLBACK','end']);
  assert.equal(db.calls.length,6);
  for (const sql of db.calls.slice(2,-2)) {
    assert.match(sql,/^(SELECT|WITH)/);
    assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|LOCK)\b/i);
  }
});
