import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {makeFixture,ok} from '../integration-2b1/helpers.mjs';
import {session} from '../integration-s01/platform-fixture.mjs';
export {ok};
export const supportPassword='synthetic-s02-pass-9201';
export const action='read_service_diagnostics',purpose='catalog_diagnosis';
export const grants='support/grants',history='support/audit',platform='/platform/support';
export const options={role:'admin'};
export async function setup(t,version='0027'){
  const f=await makeFixture(t,{transport:'http'});await f.upgrade(version);
  const [first,second]=await Promise.all([f.open(),f.open()]);
  const [a,b,sibling,foreign,desk]=await Promise.all([
    f.client(first,f.S),f.client(second,f.S),f.client(second,f.T),f.client(first,f.U),f.client(first,f.S,'linked-clerk')]);
  return {...f,first,second,a,b,sibling,foreign,desk};
}
export async function newSupport(op,first,second,label='甲'){
  const account='cs-'+randomUUID().slice(0,12),displayName='合成客服'+label;
  const res=await op('support-provision',{account,password:supportPassword,displayName});
  assert.equal(res.code,0,res.stderr);
  const [one,two]=await Promise.all([session(first,account,supportPassword),session(second,account,supportPassword)]);
  return {id:res.data.userId,name:displayName,account,one,two};
}
export function allow(operatorId,cutoff=Date.now()+600000){return {...options,operatorId,purpose,actions:[action],expiresAt:new Date(cutoff).toISOString()};}
export const read=(client,id,scope,key=randomUUID())=>client.post(platform+'/grants/'+id+'/read',{action,...scope},key);
export const list=async client=>ok(await client.get(platform+'/grants')).items;
export const audit=async client=>ok(await client.get(history,options)).items;
export const revoke=(client,id,key=randomUUID())=>client.post(grants+'/'+id+'/revoke',options,key);
export function denied(r,code='SUPPORT_ACCESS_DENIED'){assert.equal(r.status,403,JSON.stringify(r));assert.equal(r.data.code,code,JSON.stringify(r));}
export async function dbClock(root){return Number((await root.query('SELECT EXTRACT(EPOCH FROM clock_timestamp())*1000 AS ms')).rows[0].ms);}
export async function waitPast(root,end){
  for(let i=0;i<40;i++){const remaining=Date.parse(end)-await dbClock(root);if(remaining<0)return;await pause(Math.min(remaining+20,250));}
  assert.fail('database clock did not cross expiry within the test window');
}
