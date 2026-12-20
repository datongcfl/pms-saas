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
  const beforeCleanup = [];
  let seeded;
  let created = false;
  t.after(async () => {
    for (const stop of beforeCleanup.reverse()) await stop();
    for (const pool of pools) await pool.end();
    if (seeded) await seeded.end();
    if (created) await admin.query('DROP DATABASE ' + database);
    for (const role of createdRoles.reverse()) await admin.query('DROP ROLE ' + role);
    for (const group of createdGroups.reverse()) await admin.query('DROP ROLE ' + group);
    await admin.end();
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
  return { ...urls, root: seeded, webPool, authPool, beforeCleanup };
}

async function operatorCommand(cwd, operatorUrl, command, input) {
  const p = spawn(process.execPath, [operator, command], {
    cwd, env: { ...process.env, PMS_IDENTITY_OPERATOR_URL: operatorUrl }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let data = '';
  p.stdout.setEncoding('utf8').on('data', d => { data += d; });
  p.stderr.resume();
  p.stdin.end(JSON.stringify(input));
  const [code] = await once(p, 'close');
  assert.equal(code, 0, 'authorized synthetic operator command failed');
  return JSON.parse(data);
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
  await page.getByRole('button', { name: '生成邀请码' }).click();
  const issued = page.getByLabel('本次邀请码');
  await issued.waitFor();
  return (await issued.textContent()).trim();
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
  timeout: 110000,
}, async t => {
  const cwd = await sandbox(t);
  const db = await syntheticFixture(t);
  const migration = await nodeProcess(migrations, { cwd, args: ['up'], env: { DATABASE_URL: db.owner } }).exited;
  assert.equal(migration.code, 0, 'real C03 migration');
  assert.deepEqual((await db.root.query('SELECT version FROM pms_meta.schema_migrations ORDER BY version')).rows.map(r=>r.version),
    ['0001','0002','0003']);
  assert.equal((await db.root.query('SELECT count(*)::int AS n FROM pms_app.tenants')).rows[0].n, 0);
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
  db.beforeCleanup.push(() => server.stop());
  await server.waitForPage(base, '栖云智宿 PMS · 工程底座');

  const missingPublicSetup = await fetch(base + namespace + '/auth/register', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(missingPublicSetup.status, 404);

  const browser = await chromium.launch({ executablePath: process.env.PMS_C01_CHROMIUM_BINARY || undefined });
  db.beforeCleanup.push(() => browser.close());
  const page = async width => (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
  const alice = await page(1440);
  const bob = await page(390);
  const dana = await page(1000);
  const pending = await page(390);
  const stale = await page(1024);
  const reset = await page(390);

  await signIn(alice, base, 'alice');
  await select(alice, '甲一店', '店长');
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
  await otherTab.getByRole('form', { name: '员工登录' }).waitFor();
  await alice.unroute('**/api/saas/v1/auth/logout');
  await alice.getByRole('button', { name: '退出登录' }).click();
  await alice.getByRole('form', { name: '员工登录' }).waitFor();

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
