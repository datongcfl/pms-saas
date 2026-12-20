import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { join } from 'node:path';
import {
  repo, api, migrations, sandbox, databaseFixture, freePort, nodeProcess, assertNoLocalFiles,
} from '../helpers/process.mjs';

test('real Chromium opens both desktop and mobile cloud landing', { timeout: 35000 }, async t => {
  const previewOnly = process.env.PMS_C01_BROWSER_MODE === 'web-only';
  const cwd = await sandbox(t);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { PMS_PORT: String(port), ...(previewOnly ? {} : { DATABASE_URL: databaseFixture(), PMS_C01_VERIFY_BOOTSTRAP: '1' }) };
  const run = (path, args, opts = env) => nodeProcess(path, { cwd, args, env: opts });
  if (!previewOnly) {
    const migration = await run(migrations, ['up', '0001']).exited;
    assert.equal(migration.code, 0, migration.stderr);
  }
  const web = previewOnly
    ? nodeProcess(join(repo, 'node_modules/vite/bin/vite.js'), {
      cwd: repo, args: ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    })
    : run(api, []);
  try {
    await web.waitForPage(base, '栖云智宿 PMS · 工程底座');
    const browser = await chromium.launch({ executablePath: process.env.PMS_C01_CHROMIUM_BINARY || undefined });
    try {
      for (const width of [1440, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        try {
          const errors = [];
          page.on('pageerror', error => errors.push(error.message));
          await page.goto(base);
          await page.getByRole('heading', { name: '栖云智宿 PMS' }).waitFor();
          await page.getByText(previewOnly ? '暂未连接到可用服务' : '服务已就绪').waitFor();
          assert.ok(await page.getByText('云版工程底座，暂未开放营业功能。').isVisible());
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          assert.deepEqual(errors, []);
        } finally { await page.close(); }
      }
    } finally { await browser.close(); }
  } finally {
    await web.stop();
    if (!previewOnly) {
      const rollback = await run(migrations, ['down'], { ...env, PMS_C01_LOCAL_ROLLBACK: '1' }).exited;
      assert.equal(rollback.code, 0, rollback.stderr);
    }
  }
  await assertNoLocalFiles(cwd);
});
