import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

export const repo = fileURLToPath(new URL('../../', import.meta.url));
export const api = join(repo, 'dist/server/apps/api/src/main.js');
export const worker = join(repo, 'dist/server/apps/worker/src/main.js');
export const migrations = join(repo, 'dist/server/db/migrate.js');

export async function sandbox(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pms-c01-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

export function databaseFixture() {
  const url = new URL(process.env.PMS_C01_TEST_DATABASE_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'only isolated loopback PostgreSQL fixtures allowed');
  assert.equal(url.search, '', 'fixture URLs cannot override the loopback target');
  assert.match(url.pathname, /^\/pms_c01_[a-z0-9_]+$/, 'a dedicated synthetic database is required');
  return url.toString();
}

export async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function assertNoLocalFiles(cwd) {
  assert.deepEqual(await readdir(cwd, { recursive: true }), [], 'app must not write any files to its launch directory');
}

export function nodeProcess(script, { args = [], cwd, env = {} }) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd,
    env: { ...process.env, DATABASE_URL: '', PMS_C01_LOCAL_ROLLBACK: '', PMS_HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', s => { stdout += s; });
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
  const exited = once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
  return {
    child, exited,
    async waitFor(token) {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && child.exitCode === null) {
        if (stdout.includes(token)) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(stdout.includes(token), `expected process marker ${token}; exit=${child.exitCode}; stderr=${stderr}`);
    },
    async waitForPage(url, title) {
      const deadline = Date.now() + 10000;
      let last = 'no HTTP response';
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
          const result = await exited;
          throw new Error(`Preview exited before HTTP readiness (code=${result.code}, signal=${result.signal}): ${result.stderr.slice(-1200)}`);
        }
        try {
          const response = await fetch(url, {
            redirect: 'error',
            signal: AbortSignal.timeout(Math.min(700, Math.max(1, deadline - Date.now()))),
          });
          if (response.status === 200 && response.headers.get('content-type')?.includes('text/html')) {
            if ((await response.text()).includes(`<title>${title}</title>`)) return;
            last = 'HTTP 200, but not the expected app document';
          } else {
            last = `HTTP ${response.status}, unexpected document`;
            await response.body?.cancel();
          }
        } catch (error) {
          last = error?.cause?.code ?? error?.name ?? 'HTTP request failed';
        }
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      throw new Error(`Preview HTTP readiness timed out: ${last}; recent output=${stdout.slice(-400)}; errors=${stderr.slice(-400)}`);
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      return exited;
    },
  };
}
