import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
function revision() {
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
  }).trim();
  try {
    // Never attribute an unpacked archive to its parent repository.
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(root)) return 'local';
    const head = git('rev-parse', '--verify', 'HEAD');
    if (!/^[0-9a-f]{40}$/.test(head)) return 'local';
    return head.slice(0, 12) + (git('status', '--porcelain', '--untracked-files=normal') ? '~' : '');
  } catch { return 'local'; }
}

export function defineBuild(entry) {
  const label = entry + '@' + version + '+' + revision();
  if (label.length > 30) throw Error('Build identifier exceeds the feedback API limit');
  return { __PMS_BUILD__: JSON.stringify(label) };
}
