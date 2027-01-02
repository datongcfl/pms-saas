// Use the normal operator CLI, employee authentication and reservation commands.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export async function createStores(runOperator, secret) {
  const credentials=['preview-a','preview-b'].map(account=>({account,password:secret()}));
  const first=await runOperator({tenantName:'合成甲',propertyName:'甲一演示店',...credentials[0]});
  const second=await runOperator({tenantId:first.tenantId,propertyName:'甲二演示店',account:credentials[0].account});
  const third=await runOperator({tenantName:'合成乙',propertyName:'乙一演示店',...credentials[1]});
  return {stores:[first,second,third],credentials};
}

async function session(origin,employee,store) {
  let cookie='';
  async function call(path,body,op) {
    const res=await fetch(origin+'/api/saas/v1'+path,{method:body===undefined?'GET':'POST',
      headers:{origin,cookie,...(body===undefined?{}:{'content-type':'application/json'}),...(op?{'idempotency-key':op}:{})},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(15000)});
    if(res.headers.has('set-cookie'))cookie=res.headers.getSetCookie()[0].split(';',1)[0];
    const result=res.status===204?{}:await res.json();
    if(!res.ok) throw new Error(path.split('?')[0]+' HTTP '+res.status+' '+(result?.code??''));
    return result;
  }
  await call('/auth/login',employee);
  const {selectionVersion}=await call('/me/properties/select',{tenantId:store.tenantId,propertyId:store.propertyId});
  const prefix='/properties/'+store.propertyId+'/';
  return {
    catalog:(action,fields)=>call('/me/catalog',{...fields,action,operationId:randomUUID(),selectionVersion}),
    post:(endpoint,fields)=>call(prefix+endpoint,{...fields,selectionVersion},randomUUID()),
    board:()=>call(prefix+'workbench?'+new URLSearchParams({selectionVersion,role:'admin',days:'7'})),
    logout:()=>call('/auth/logout',{}),
  };
}

export async function seedAndReadBack(origins,stores,credentials) {
  const counts=[];
  const day=new Date().toISOString().slice(0,10);
  const plus=n=>new Date(Date.parse(day+'T00:00:00Z')+86400000*n).toISOString().slice(0,10);
  for(const [i,store] of stores.entries()){
    const employee=credentials[i===2?1:0], client=await session(origins[0],employee,store);
    await client.post('business-day/initialize',{businessDay:day});
    const floor=await client.catalog('floor.create',{code:'F1',displayName:'合成一楼'});
    const type=await client.catalog('room_type.create',{code:'DEMO',displayName:'演示标准房'});
    for(let n=0;n<3;n++)await client.post('daily-rates',{roomTypeId:type.id,date:plus(n),cents:12050+i*100,revision:null});
    const a=await client.catalog('room.create',{floorId:floor.id,roomTypeId:type.id,roomNo:'101'});
    await client.catalog('room.create',{floorId:floor.id,roomTypeId:type.id,roomNo:'102'});
    const b=await client.post('reservations',{kind:'overnight',begin:day,end:plus(2),channel:'DIRECT',roomId:a.id,roomTypeId:type.id,expectedPriceCents:2*(12050+i*100)});
    await client.logout();
    const peer=await session(origins[1],employee,store);
    const board=await peer.board();
    assert.equal(board.rooms.length,2);assert.equal(board.reservations.length,1);assert.equal(board.reservations[0].id,b.id);
    await peer.logout();counts.push({rooms:board.rooms.length,reservations:board.reservations.length});
  }
  return {businessDay:day,stores:counts};
}

export async function platformReadBack(origin,account,stores) {
  const root=origin+'/api/saas/v1';
  const request=(url,options)=>fetch(url,{...options,signal:AbortSignal.timeout(15000)});
  const login=await request(root+'/auth/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(account)});
  assert.equal(login.status,204);const cookie=login.headers.getSetCookie()[0].split(';',1)[0];
  const list=await request(root+'/platform/subscriptions',{headers:{origin,cookie}});assert.equal(list.status,200);
  const {items}=await list.json();assert.equal(items.length,2);
  assert.deepEqual(items.map(t=>t.tenantId).sort(),[...new Set(stores.map(s=>s.tenantId))].sort());
  assert.equal((await request(root+'/auth/logout',{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:'{}'})).status,204);
}
