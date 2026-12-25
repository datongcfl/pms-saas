// Run before uploading B08 CI artifacts: the TAP log must not contain
// connection strings, bearer/session tokens, or synthetic PII markers.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, extname, relative } from 'node:path';
import { createHash } from 'node:crypto';
const dir = process.env.PMS_B08_EVIDENCE_DIR;
if (!dir) throw new Error('B08 evidence path required');
const files = [];
async function walk(folder) {
  for (const ent of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, ent.name);
    if (ent.isDirectory()) await walk(path);
    else if (ent.isFile()) files.push(path);
    else throw new Error('unexpected artifact entry');
  }
}
await walk(dir);
let textFiles = 0;
const sha256 = {};
const patterns = [
  /postgres(?:ql)?:\/\/[^\s"']+/i,
  /Bearer\s+[A-Za-z0-9._~+\/-]{16,}/i,
  /(?:pms_session|pms_saas_session|session_token|access_token|refresh_token)\s*[=:]\s*["']?[A-Za-z0-9._~+\/-]{16,}/i,
  /"(?:password|ticket|rawToken|sessionToken|refreshToken|accessToken)"\s*:\s*"[^"\s]{4,}"/i,
  /synthetic[-_]b0[2345678][-_](?:employee|[a-f0-9]{20,})/i,
  /(?<![a-f0-9])1[3-9][0-9]{9}(?![a-f0-9])/i,
  /(?<![a-f0-9])[1-9][0-9]{16}[0-9X](?![a-f0-9])/i,
];
for (const path of files.sort()) {
  if (path === join(dir, 'B08-evidence-scan.json')) continue;
  const bytes = await readFile(path);
  sha256[relative(dir, path).split('\\').join('/')] = createHash('sha256').update(bytes).digest('hex');
  if (!['.tap', '.txt', '.log', '.json'].includes(extname(path))) throw new Error('unexpected artifact format');
  textFiles++;
  const text = bytes.toString('utf8');
  if (patterns.some(pattern => pattern.test(text))) throw new Error('Possible private data; upload blocked (content suppressed)');
}
await writeFile(join(dir, 'B08-evidence-scan.json'), JSON.stringify({ textFiles, sha256, credentialOrPiiMatches: 0 }, null, 2) + '\n');
