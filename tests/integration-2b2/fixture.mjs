import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { hashPassword } from '../../dist/server/packages/identity/src/secrets.js';
import { makeFixture } from '../integration-2a/fixture.mjs';

export const DAY = '2027-04-10', NIGHT2 = '2027-04-11', DEPARTURE = '2027-04-12', NEXT = '2027-04-13';
export const NS = '/api/saas/v1';
export const PASS = 'synthetic-2a-employee';

export function ok(reply) {
  assert.ok([200,201].includes(reply.status), JSON.stringify(reply));
  return reply.data;
}
export async function artifact(name, contents) {
  const folder = process.env.PMS_2B2_EVIDENCE_DIR;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, name), typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2) + '\n');
}
export async function screenshot(page, name) {
  const folder = process.env.PMS_2B2_EVIDENCE_DIR;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await page.screenshot({path: join(folder, name + '.png'), animations: 'disabled'});
}
export async function seed(t) {
  const f = await makeFixture(t);
  await f.upgrade('0014');
  const stores = [
    { scope: f.S, label: '合成甲一店', first: 12050, second: 12050, cash: 10000, alipay: 14100 },
    { scope: f.T, label: '合成甲二店', first: 11000, second: 13001, cash: 8000, alipay: 16001 },
    { scope: f.U, label: '合成乙一店', first: 15030, second: 15100, cash: 11000, alipay: 19130 },
  ];
  for (const s of stores) await f.root.query('UPDATE pms_app.properties SET display_name=$2 WHERE id=$1', [s.scope.propertyId,s.label]);
  const pwd = await hashPassword(PASS);
  async function employee(account, memberships) {
    const id=randomUUID();
    await f.root.query('INSERT INTO pms_app.users(id,account_name) VALUES ($1,$2)',[id,account]);
    await f.root.query('INSERT INTO pms_identity.credentials(user_id,password_digest) VALUES ($1,$2)',[id,pwd]);
    for(const [store, role] of memberships) {
      const { tenantId, propertyId } = store.scope;
      await f.root.query('INSERT INTO pms_app.tenant_memberships (tenant_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[tenantId,id]);
      await f.root.query('INSERT INTO pms_app.property_roles VALUES($1,$2,$3,$4)',[tenantId,propertyId,id,role]);
      await f.root.query('INSERT INTO pms_identity.property_access(tenant_id,property_id,user_id) VALUES($1,$2,$3)',[tenantId,propertyId,id]);
    }
    return id;
  }
  // A clean test-only owner and three independent legitimate desk accounts.
  await employee('qa-owner-a', [[stores[0], 'admin'],[stores[1], 'admin']]);
  await employee('qa-owner-b', [[stores[2], 'admin']]);
  for (const [i,s] of stores.entries()) {
    s.desk = 'qa-desk-' + i;
    await employee(s.desk, [[s,'frontdesk']]);
  }
  const firstApi = await f.open(), secondApi = await f.open();
  assert.notEqual(firstApi, secondApi);
  const browser = await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  t.after(() => browser.close());
  t.diagnostic('C09: PostgreSQL '+(await f.root.query('SHOW server_version')).rows[0].server_version+'; Chromium '+browser.version()+'; two isolated API processes');
  for (const [i,s] of stores.entries()) {
    s.api = i % 2 ? secondApi : firstApi;
    s.admin = await f.client(s.api,s.scope, i===2?'qa-owner-b':'qa-owner-a');
    ok(await s.admin.post('business-day/initialize',{businessDay:DAY}));
    s.floor = ok(await s.admin.catalog('floor.create',{code:'F1',displayName:'一楼'})).id;
    s.type = ok(await s.admin.catalog('room_type.create',{code:'STD',displayName:'标准房'})).id;
    for (const [d,cents] of [[DAY,s.first],[NIGHT2,s.second],[DEPARTURE,s.second]]) {
      ok(await s.admin.post('daily-rates',{roomTypeId:s.type,date:d,cents,revision:null}));
    }
    s.makeRoom = async roomNo => ok(await s.admin.catalog('room.create',{roomNo,floorId:s.floor,roomTypeId:s.type})).id;
    s.room = await s.makeRoom('101');
    s.book = async (roomId=s.room, begin=DAY, end=DEPARTURE, marker) => ok(await s.admin.post('reservations',{
      kind:'overnight',begin,end,channel:'FIXTURE',roomId,roomTypeId:s.type,
      ...(marker?{channelOrderNo:marker}:{}),
    })).id;
  }
  return {...f, browser, firstApi, secondApi, stores, employee};
}
export async function signIn(page, origin, account) {
  await page.goto(origin);
  const form = page.getByRole('form',{name:'员工登录'});
  await form.getByLabel('账号',{exact:true}).fill(account);
  await form.getByLabel('密码',{exact:true}).fill(PASS);
  await form.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByText('当前账号：'+account,{exact:true}).waitFor();
}
export async function choose(page, store, role='前台') {
  await page.getByRole('button',{name:store.label,exact:true}).click();
  await page.getByText(store.label+' · '+role,{exact:true}).waitFor();
  await page.getByTestId('c09-workbench').waitFor();
}
export async function browserDesk(f, store, viewport={width:1440,height:900}) {
  const context=await f.browser.newContext({viewport});
  const page=await context.newPage();page.setDefaultTimeout(8000);
  await signIn(page,store.api,store.desk);await choose(page,store);
  return {context,page};
}
export function matches(response, method, path) {
  return response.request().method()===method && new URL(response.url()).pathname.endsWith(path);
}
export async function action(page, selector, path, expected=200) {
  const [r] = await Promise.all([
    page.waitForResponse(response=>matches(response,'POST',path)),
    page.getByTestId(selector).click(),
  ]);
  assert.equal(r.status(), expected, await r.text());
  return r.json();
}
export async function eventual(fn, message, timeout=10000) {
  const end=Date.now()+timeout;
  let last;
  do {
    try {if(await fn())return;} catch(e){last=e;}
    await new Promise(resolve=>setTimeout(resolve,50));
  } while (Date.now()<end);
  assert.fail(message + (last ? ': '+last.message : ''));
}
