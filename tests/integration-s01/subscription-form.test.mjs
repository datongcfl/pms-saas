import test from 'node:test';
import assert from 'node:assert/strict';
import {buildChange, dateText} from '../../apps/web/src/s01-form.ts';
const base={reference:'synthetic-001',validUntil:'',graceUntil:'',maxRooms:'',maxProperties:'',noEnd:false,noRoomLimit:false,noPropertyLimit:false};
const customer={version:4,roomCount:3,propertyCount:2};
test('manual renewal and trial use the explicit Beijing date; the request does not invent a price or duration',()=>{
  const action=buildChange('renew',{...base,validUntil:'2031-01-01T08:30'},customer);
  assert.deepEqual(action,{action:'renew',expectedVersion:4,reference:'synthetic-001',validUntil:'2031-01-01T00:30:00.000Z'});
  assert.throws(()=>buildChange('trial',base,customer));
  assert.throws(()=>buildChange('renew',{...base,validUntil:'2031-02-31T08:30'},customer));
  assert.match(dateText(action.validUntil),/08:30/);
});
test('no limits and no expiry require explicit choices; the form cannot silently drop an existing quota',()=>{
  assert.throws(()=>buildChange('activate',base,customer));
  assert.deepEqual(buildChange('restore',{...base,noEnd:true},customer),{action:'restore',expectedVersion:4,reference:'synthetic-001',validUntil:null});
  assert.throws(()=>buildChange('limits',base,customer));
  assert.throws(()=>buildChange('limits',{...base,noRoomLimit:true,maxProperties:'1'},customer));
  assert.throws(()=>buildChange('limits',{...base,maxRooms:'1e4',noPropertyLimit:true},customer));
  assert.deepEqual(buildChange('limits',{...base,maxRooms:'3',noPropertyLimit:true},customer),{action:'limits',expectedVersion:4,reference:'synthetic-001',maxProperties:null,maxRooms:3});
});
test('changing lifecycle alone sends no quota or duration fields and requires a reference',()=>{
  assert.throws(()=>buildChange('close',{...base,reference:'   '},customer));
  assert.deepEqual(buildChange('restrict',base,customer),{action:'restrict',expectedVersion:4,reference:'synthetic-001'});
});
