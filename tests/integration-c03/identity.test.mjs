import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { chromium } from 'playwright';
import { withEmployeeScope } from '../../dist/server/packages/storage/src/scope.js';
import { api, freePort, migrations, nodeProcess, repo, sandbox, assertNoLocalFiles } from '../helpers/process.mjs';

const operator = join(repo, 'dist/server/packages/identity/src/operator.js');
const namespace = '/api/saas/v1';
const password = 'synthetic-only-password';
const newPassword = 'synthetic-only-recovered-password';

async function syntheticFixture(t) {
  const local = new URL(process.env.PMS_C02_TEST_ADMIN_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(local.protocol) && local.hostname === '127.0.0.1');
  assert.match(local.pathname, /^\/pms_c0[123]_[a-z0-9_]+$/);
  assert.equal(local.search + local.hash, '');
  const admin = new pg.Client({ connectionString: local.toString() });
  await admin.connect();
  const suffix = process.pid + '_' + Date.now();
  const database = 'pms_c03_' + suffix;
  const accounts = Object.fromEntries(['owner', 'web', 'auth', 'operator'].map(k => [k, 'c03_' + k + '_' + suffix]));
  const memberships = { web: 'pms_web_runtime', auth: 'pms_identity_runtime', operator: 'pms_identity_operator' };
  const createdRoles = [];
  const createdGroups = [];
  const pools = [];
  const cleanup = {release:()=>{}, close:null, stop:null};
  let seeded;
  let created = false;
  t.after(async () => {
    // Release the intercepted request before Playwright waits for its routes.
    // If one resource stalls, still close the API, database and synthetic roles.
    const errors=[];
    async function bounded(label,run,ms=10000) {
      if(!run)return;
      let timer;
      try {await Promise.race([Promise.resolve().then(run),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('C03 teardown timed out: '+label)),ms);
      })]);} catch(error){errors.push(error);} finally{clearTimeout(timer);}
    }
    cleanup.release();
    await bounded('browser',cleanup.close);
    await bounded('server',cleanup.stop);
    for (const pool of pools) await bounded('pool',()=>pool.end());
    if (seeded) await bounded('fixture connection',()=>seeded.end());
    if (created) await bounded('drop database',()=>admin.query('DROP DATABASE ' + database));
    for (const role of createdRoles.reverse()) await bounded(role,()=>admin.query('DROP ROLE ' + role));
    for (const group of createdGroups.reverse()) await bounded(group,()=>admin.query('DROP ROLE ' + group));
    await bounded('admin',()=>admin.end());
    if(errors.length)throw new AggregateError(errors,'C03 resource teardown failed: '+errors.map(x=>x.message).join('; '));
  });

  for (const [file, pair] of [
    ['c02', ['pms_web_runtime', 'pms_worker_runtime']],
    ['c03', ['pms_identity_runtime', 'pms_identity_operator']],
  ]) {
    const present = await admin.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])', [pair]);
    assert.ok(present.rowCount === 0 || present.rowCount === 2);
    if (present.rowCount === 0) {
      await admin.query(await readFile(new URL('../../ops/' + file + '-roles.example.sql', import.meta.url), 'utf8'));
      createdGroups.push(...pair);
    }
  }
  for (const [key, role] of Object.entries(accounts)) {
    await admin.query("CREATE ROLE " + role
      + " LOGIN NOSUPERUSER INHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'fixture_role_password_only'");
    createdRoles.push(role);
    if (memberships[key]) await admin.query('GRANT ' + memberships[key] + ' TO ' + role);
  }
  await admin.query('CREATE DATABASE ' + database + ' OWNER ' + accounts.owner);
  created = true;
  const urls = Object.fromEntries(Object.entries(accounts).map(([key, role]) => {
    const url = new URL(local); url.pathname = '/' + database;
    url.username = role; url.password = 'fixture_role_password_only'; return [key, url.toString()];
  }));
  const seed = new URL(local); seed.pathname = '/' + database;
  seeded = new pg.Client({ connectionString: seed.toString() });
  await seeded.connect();
  const webPool = new pg.Pool({ connectionString: urls.web, max: 1 });
  const authPool = new pg.Pool({ connectionString: urls.auth, max: 1 });
  pools.push(webPool, authPool);
  return { ...urls, root: seeded, webPool, authPool, cleanup };
}

async function runOperator(cwd, operatorUrl, command, input) {
  const p = spawn(process.execPath, [operator, command], {
    cwd, env: { ...process.env, PMS_IDENTITY_OPERATOR_URL: operatorUrl }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let data = '';
  p.stdout.setEncoding('utf8').on('data', d => { data += d; });
  let error = '';
  p.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
  p.stdin.end(JSON.stringify(input));
  const [code] = await once(p, 'close');
  return { code, data, error };
}

async function operatorCommand(cwd, operatorUrl, command, input) {
  const result = await runOperator(cwd, operatorUrl, command, input);
  assert.equal(result.code, 0, 'authorized synthetic operator command failed');
  return JSON.parse(result.data);
}

async function signIn(page, base, account, secret = password) {
  await page.goto(base);
  const form = page.getByRole('form', { name: '员工登录' });
  await form.getByLabel('账号', { exact: true }).fill(account);
  await form.getByLabel('密码', { exact: true }).fill(secret);
  await form.getByRole('button', { name: '登录' }).click();
  await page.getByText('当前账号：' + account, { exact: true }).waitFor();
}
async function select(page, property, role) {
  await page.getByRole('button', { name: property, exact: true }).click();
  await page.getByText(property + ' · ' + role, { exact: true }).waitFor();
}
async function invite(page, account, role) {
  await page.getByLabel('邀请账号').fill(account);
  await page.getByLabel('邀请岗位').selectOption(role);
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST'
      && new URL(r.url()).pathname === namespace + '/me/staff/invite'),
    page.getByRole('button', { name: '生成邀请码' }).click(),
  ]);
  assert.equal(response.status(), 201, 'invite submission did not return HTTP 201');
  const { code } = await response.json();
  const issued = page.getByLabel('本次邀请码');
  await issued.waitFor();
  const displayed = (await issued.textContent()).trim();
  assert.ok(typeof code === 'string' && code.length > 0 && displayed === code,
    'browser did not display the issued invitation');
  return displayed;
}
async function claim(page, code, secret, expected) {
  const form = page.getByRole('form', { name: '领取员工邀请' });
  if (!await form.isVisible()) await page.getByText('领取员工邀请', { exact: true }).click();
  await form.getByLabel('邀请码').fill(code);
  if (secret !== undefined) await form.getByLabel('新账号密码').fill(secret);
  await form.getByRole('button', { name: '领取邀请' }).click();
  await page.getByRole('alert').getByText(expected, { exact: true }).waitFor();
}

test('C03 real PostgreSQL and Chromium: controlled setup, scoped accounts, invitation states, locked logout and recovery', {
  timeout: 130000,
}, async t => {
  const cwd = await sandbox(t);
  const db = await syntheticFixture(t);
  const archive = await nodeProcess(migrations, { cwd, args: ['up', '0002'], env: { DATABASE_URL: db.owner } }).exited;
  assert.equal(archive.code, 0);
  // C02 had identities but had not assigned credentials. Keep the synthetic
  // account and role byte-for-byte through 0003, without opening another store.
  const retainedActor = '00000000-0000-0000-0000-000000000100';
  const retainedTenant = '00000000-0000-0000-0000-000000000101';
  const retainedStore = '00000000-0000-0000-0000-000000000102';
  await db.root.query("INSERT INTO pms_app.users(id,account_name) VALUES($1,'legacy-fixture')", [retainedActor]);
  await db.root.query("INSERT INTO pms_app.tenants VALUES($1,'合成旧客户')", [retainedTenant]);
  await db.root.query("INSERT INTO pms_app.properties VALUES($1,$2,'合成旧门店')", [retainedTenant,retainedStore]);
  await db.root.query("INSERT INTO pms_app.tenant_memberships(tenant_id,user_id) VALUES($1,$2)", [retainedTenant,retainedActor]);
  await db.root.query("INSERT INTO pms_app.property_roles VALUES($1,$2,$3,'admin')", [retainedTenant,retainedStore,retainedActor]);
  const migration = await nodeProcess(migrations, { cwd, args: ['up','0003'], env: { DATABASE_URL: db.owner } }).exited;
  assert.equal(migration.code, 0, 'real C03 migration');
  assert.deepEqual((await db.root.query('SELECT version FROM pms_meta.schema_migrations ORDER BY version')).rows.map(r=>r.version),
    ['0001','0002','0003']);
  const catalog = () => db.root.query(
    'SELECT (SELECT count(*)::int FROM pms_app.tenants) AS tenants, (SELECT count(*)::int FROM pms_app.properties) AS properties,'
    + ' (SELECT count(*)::int FROM pms_app.property_roles) AS roles, (SELECT count(*)::int FROM pms_identity.property_access) AS grants,'
    + ' (SELECT count(*)::int FROM pms_identity.credentials) AS credentials',
  ).then(q => q.rows[0]);
  const retained = { tenants: 1, properties: 1, roles: 1, grants: 1, credentials: 0 };
  assert.deepEqual(await catalog(), retained);
  const blockedOperator = await runOperator(cwd, db.operator, 'provision', {
    tenantId: retainedTenant, propertyName: '不可开通', account: 'legacy-fixture',
  });
  assert.equal(blockedOperator.code, 1);
  assert.match(blockedOperator.error, /PMS_C03_EXISTING_ACCOUNT_WITHOUT_CREDENTIALS/);
  assert.equal(blockedOperator.data, '');
  assert.deepEqual(await catalog(), retained);
  assert.equal((await db.root.query("SELECT user_id FROM pms_app.property_roles WHERE role='admin'")).rows[0].user_id, retainedActor);
  assert.equal((await db.authPool.query("SELECT has_table_privilege(current_user,'pms_app.rooms','SELECT') AS allowed")).rows[0].allowed, false);

  const a = await operatorCommand(cwd, db.operator, 'provision', { tenantName: '甲客户', propertyName: '甲一店', account: 'alice', password });
  const a2 = await operatorCommand(cwd, db.operator, 'provision', { tenantId: a.tenantId, propertyName: '甲二店', account: 'bob', password });
  await operatorCommand(cwd, db.operator, 'provision', { tenantName: '乙客户', propertyName: '乙一店', account: 'carol', password });
  const denied = await nodeProcess(api, { cwd, env: { DATABASE_URL: db.web } }).exited;
  assert.equal(denied.code, 1, 'missing identity configuration must block startup');

  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const server = nodeProcess(api, {
    cwd, env: { DATABASE_URL: db.web, PMS_IDENTITY_DATABASE_URL: db.auth, PMS_ORIGIN: base, PMS_PORT: String(port) },
  });
  db.cleanup.stop = async () => {
    const timer=setTimeout(()=>{if(server.child.exitCode===null&&server.child.signalCode===null)server.child.kill('SIGKILL');},4000);
    try {await server.stop();} finally {clearTimeout(timer);}
  };
  await server.waitForPage(base, '栖云智宿 PMS · 工程底座');

  const missingPublicSetup = await fetch(base + namespace + '/auth/register', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(missingPublicSetup.status, 404);

  const browser = await chromium.launch({ executablePath: process.env.PMS_C01_CHROMIUM_BINARY || undefined });
  db.cleanup.close = () => browser.close();
  const page = async width => (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
  const alice = await page(1440);
  const aliceMirror = await alice.context().newPage();
  await aliceMirror.goto(base);
  await aliceMirror.getByRole('form', { name: '员工登录' }).waitFor();
  const bob = await page(390);
  const dana = await page(1000);
  const pending = await page(390);
  const stale = await page(1024);
  const reset = await page(390);

  await signIn(alice, base, 'alice');
  await aliceMirror.getByText('当前账号：alice', { exact: true }).waitFor();
  await select(alice, '甲一店', '店长');
  await aliceMirror.getByText('甲一店 · 店长', { exact: true }).waitFor();
  const danaCode = await invite(alice, 'dana', 'admin');
  const staleCode = await invite(alice, 'expiry-fixture', 'housekeeping');
  await db.root.query("UPDATE pms_identity.invitations SET expires_at=now()-interval '1 second' WHERE account_name='expiry-fixture'");
  await pending.goto(base);
  await claim(pending, staleCode, password, '邀请码已过期、已使用或已撤销。');
  await dana.goto(base);
  await claim(dana, danaCode, password, '邀请已领取，可登录或重新选店。');
  await signIn(dana, base, 'dana');
  await select(dana, '甲一店', '店长');

  await signIn(bob, base, 'bob');
  await select(bob, '甲二店', '店长');
  const secondCode = await invite(bob, 'alice', 'frontdesk');
  await claim(alice, secondCode, undefined, '邀请已领取，可登录或重新选店。');
  await claim(alice, secondCode, undefined, '邀请码已过期、已使用或已撤销。');
  await select(alice, '甲二店', '前台');
  await aliceMirror.getByText('甲二店 · 前台', { exact: true }).waitFor();
  assert.equal(await aliceMirror.getByRole('region', { name: '本店员工' }).count(), 0);
  assert.equal(await alice.getByRole('region', { name: '本店员工' }).count(), 0);
  assert.equal(await alice.getByRole('button', { name: '乙一店' }).count(), 0);
  assert.equal(await bob.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

  await signIn(stale, base, 'alice');
  await select(stale, '甲一店', '店长');
  await dana.getByRole('button', { name: '停用 alice' }).click();
  await dana.getByRole('button', { name: '启用 alice' }).waitFor();
  await alice.reload();
  await alice.getByText('甲二店 · 前台', { exact: true }).waitFor();
  assert.equal(await alice.getByRole('button', { name: '甲一店' }).count(), 0);
  const grant = (await db.root.query('SELECT version FROM pms_identity.property_access WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3',
    [a.tenantId, a2.propertyId, a.userId])).rows[0].version;
  await withEmployeeScope(db.webPool, {
    tenantId: a.tenantId, propertyId: a2.propertyId, actorId: a.userId, authorizationVersion: 1, propertyVersion: grant,
  }, async (_conn, roles) => assert.deepEqual(roles, ['frontdesk']));
  await dana.getByRole('button', { name: '启用 alice' }).click();
  await dana.getByRole('button', { name: '停用 alice' }).waitFor();
  await stale.reload();
  await stale.getByRole('button', { name: '甲一店' }).waitFor();
  assert.equal(await stale.getByLabel('当前门店和岗位').count(), 0, 'the expired selection may not revive after reactivation');
  await select(stale, '甲一店', '店长');

  await alice.route('**/api/saas/v1/auth/logout', route => route.abort());
  await alice.getByRole('button', { name: '退出登录' }).click();
  await alice.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  await alice.reload();
  await alice.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  assert.equal(await alice.getByText('当前账号：alice', { exact: true }).count(), 0);
  const otherTab = await alice.context().newPage();
  await otherTab.goto(base);
  await otherTab.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  await alice.getByRole('button', { name: '重新认证' }).click();
  const lockedLogin = alice.getByRole('form', { name: '员工登录' });
  await lockedLogin.getByLabel('账号', { exact: true }).fill('alice');
  await lockedLogin.getByLabel('密码', { exact: true }).fill(password);
  await lockedLogin.getByRole('button', { name: '登录' }).click();
  await alice.getByText('当前账号：alice', { exact: true }).waitFor();
  await otherTab.getByText('当前账号：alice', { exact: true }).waitFor();
  assert.equal(await otherTab.getByLabel('当前门店和岗位').count(), 0, 'confirmed sign-in replaces the old selected scope across tabs');
  await alice.unroute('**/api/saas/v1/auth/logout');
  await alice.getByRole('button', { name: '退出登录' }).click();
  await alice.getByRole('form', { name: '员工登录' }).waitFor();
  await otherTab.getByRole('form', { name: '员工登录' }).waitFor();
  await signIn(otherTab, base, 'bob');
  await alice.getByText('当前账号：bob', { exact: true }).waitFor();
  assert.equal(await alice.getByRole('button', { name: '甲一店', exact: true }).count(), 0);
  assert.equal(await alice.getByLabel('当前门店和岗位').count(), 0);

  const blockedStorage = await browser.newContext({ viewport: { width: 390, height: 850 } });
  await blockedStorage.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, v) {
      if (this === localStorage && key.startsWith('pms.c03.boundary.v2')) throw new DOMException('fixture rejects writes', 'QuotaExceededError');
      return set.call(this, key, v);
    };
  });
  const locked = await blockedStorage.newPage();
  await signIn(locked, base, 'bob');
  const peer = await blockedStorage.newPage();
  await peer.goto(base);
  await peer.getByText('当前账号：bob', { exact: true }).waitFor();
  let releaseOld;
  const heldOld = new Promise(resolve => { releaseOld = resolve; });
  db.cleanup.release = releaseOld;
  await locked.route('**/api/saas/v1/auth/logout', async route => {
    await heldOld;
    await route.fulfill({ status: 204 }).catch(() => undefined);
  });
  await locked.getByRole('button', { name: '退出登录' }).click();
  await locked.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  await peer.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  const lateTab = await blockedStorage.newPage();
  await lateTab.goto(base);
  await lateTab.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  await lateTab.reload();
  await lateTab.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  await peer.getByRole('button', { name: '重新认证' }).click();
  const peerForm = peer.getByRole('form', { name: '员工登录' });
  await peerForm.getByLabel('账号', { exact: true }).fill('bob');
  await peerForm.getByLabel('密码', { exact: true }).fill(password);
  await peerForm.getByRole('button', { name: '登录' }).click();
  await peer.getByText('当前账号：bob', { exact: true }).waitFor();
  await peer.route('**/api/saas/v1/auth/logout', route => route.abort());
  await peer.getByRole('button', { name: '退出登录' }).click();
  await lateTab.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  releaseOld(); // Late success for the first lock is not proof for this second lock.
  await locked.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  await lateTab.reload();
  await lateTab.getByRole('heading', { name: '退出未确认，已锁屏' }).waitFor();
  assert.equal(await lateTab.getByText('当前账号：bob', { exact: true }).count(), 0);
  await peer.unroute('**/api/saas/v1/auth/logout');
  await peer.getByRole('button', { name: '重试退出' }).click();
  await lateTab.getByRole('form', { name: '员工登录' }).waitFor();

  const recovery = await operatorCommand(cwd, db.operator, 'recover', { account: 'alice' });
  await reset.goto(base);
  const form = reset.getByRole('form', { name: '找回密码' });
  await reset.getByText('使用找回码重设密码', { exact: true }).click();
  await form.getByLabel('找回码').fill(recovery.code);
  await form.getByLabel('新密码').fill(newPassword);
  await form.getByRole('button', { name: '重设密码' }).click();
  await reset.getByText('密码已重设，请重新登录。', { exact: true }).waitFor();
  await stale.reload();
  await stale.getByRole('form', { name: '员工登录' }).waitFor();
  await signIn(reset, base, 'alice', newPassword);
  await select(reset, '甲二店', '前台');

  await assertNoLocalFiles(cwd);
});
