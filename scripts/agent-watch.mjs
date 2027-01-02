#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const REPO = 'datongcfl/pms-saas';
const ROOT = 'https://github.com/' + REPO + '/pull/';
const validSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const validId = n => Number.isSafeInteger(n) && n > 0;
const queue = new Map([
  ['agent:ready-for-review', 'ready'],
  ['agent:reviewing', 'reviewing'],
  ['agent:changes-requested', 'changes-requested'],
  ['agent:approved', 'approved'],
]);

export function options(args, reviewerIds = '') {
  const { values } = parseArgs({ args, options: {
    once: { type: 'boolean' }, wait: { type: 'boolean' }, json: { type: 'boolean' },
    pr: { type: 'string' }, interval: { type: 'string', default: '30' },
  } });
  function number(s) {
    if (!/^[1-9]\d*$/.test(s) || !validId(Number(s))) throw Error('Expected a positive integer');
    return Number(s);
  }
  if (values.wait && values.once) throw Error('Choose one mode');
  const reviewers = new Set(reviewerIds.trim() ? reviewerIds.split(',').map(s => number(s.trim())) : []);
  return { ...values, reviewers, pr: values.pr === undefined ? null : number(values.pr),
    interval: Math.min(86400, Math.max(15, number(values.interval))) };
}

function gh(args) {
  return JSON.parse(execFileSync('gh', args, {
    encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

// Only accept native reviews. Neither the label nor any issue comment authenticates a reviewer.
function decision(pr, reviews, reviewers, expected) {
  if (!validId(pr.user?.id)) return null;
  const latest = new Map();
  // GitHub lists native reviews chronologically. A dismissed decision invalidates the earlier vote.
  for (const r of reviews) {
    const id = r.user?.id;
    if (r.user?.type !== 'User' || !reviewers.has(id) || id === pr.user.id ||
        r.commit_id !== pr.head.sha || r.state === 'COMMENTED' || r.state === 'PENDING') continue;
    latest.set(id, r);
  }
  if (!latest.size || [...latest.values()].some(r => !validId(r.id) || r.state !== expected)) return null;
  return [...latest.values()].map(r => ({
    reviewerId: r.user.id, url: ROOT + pr.number + '#pullrequestreview-' + r.id,
  }));
}

function summarize(pr) {
  if (!validId(pr.number)) throw Error('Missing pull request number');
  const item = { number: pr.number, url: ROOT + pr.number, labels: [] };
  if (pr.base?.repo?.full_name !== REPO || pr.base.ref !== 'main' || pr.head?.repo?.full_name !== REPO)
    return { ...item, state: 'OUT_OF_SCOPE', handoff: 'skipped' };
  if (pr.state === 'closed') {
    if (pr.merged_at && validSha(pr.merge_commit_sha))
      return { ...item, state: 'MERGED', mergeSha: pr.merge_commit_sha, handoff: 'closed' };
    return { ...item, state: 'CLOSED', handoff: 'closed' };
  }
  if (pr.state !== 'open' || pr.draft !== false)
    return { ...item, state: 'DRAFT', handoff: 'skipped' };
  const labels = pr.labels.filter(l => queue.has(l.name)).map(l => l.name);
  if (!validSha(pr.head.sha) || labels.length > 1)
    return { ...item, state: 'OPEN', handoff: 'manual-check' };
  return { ...item, state: 'OPEN', headSha: pr.head.sha, labels, handoff: queue.get(labels[0]) ?? 'unlabelled' };
}

export function getSnapshot({ pr: target, reviewers }, run = gh) {
  const api = path => run(['api', '--hostname', 'github.com', '--method', 'GET', 'repos/' + REPO + '/' + path]);
  function pages(path) {
    const records = [];
    for (let page = 1; ; page++) {
      const batch = api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
      if (!Array.isArray(batch)) throw Error('Invalid GitHub response');
      records.push(...batch);
      if (batch.length < 100) return records;
    }
  }
  function inspect(pr) {
    const item = summarize(pr);
    if (!['changes-requested', 'approved'].includes(item.handoff)) return item;
    const manual = { ...item, labels: [], handoff: 'manual-check' };
    if (!reviewers.size) return manual;
    const path = 'pulls/' + item.number;
    const evidence = decision(pr, pages(path + '/reviews'), reviewers,
      item.handoff === 'approved' ? 'APPROVED' : 'CHANGES_REQUESTED');
    if (!evidence) return manual;
    // Re-read the PR after paging reviews. Never report a verdict for a superseded head.
    const now = api(path);
    const check = summarize(now);
    if (check.number !== item.number || check.headSha !== item.headSha || check.handoff !== item.handoff ||
        now.user?.id !== pr.user.id || now.base.sha !== pr.base.sha)
      return { ...check, labels: [], handoff: 'manual-check' };
    return { ...item, evidence };
  }

  const pulls = target ? [api('pulls/' + target)] : pages('pulls?state=open&base=main');
  if (target && pulls[0].number !== target) throw Error('Wrong pull request');
  const items = pulls.map(inspect);
  const merged = run(['pr', 'list', '--repo', 'github.com/' + REPO, '--base', 'main', '--state', 'merged',
    '--limit', '5', '--json', 'number,mergeCommit,isCrossRepository']);
  return {
    checkedAt: new Date().toISOString(),
    changesRequested: items.filter(p => p.handoff === 'changes-requested'),
    waitingReview: items.filter(p => ['ready', 'reviewing', 'approved'].includes(p.handoff)),
    manualCheck: items.filter(p => p.handoff === 'manual-check'),
    recentMerged: merged.filter(p => p.isCrossRepository === false && validId(p.number) && validSha(p.mergeCommit?.oid))
      .map(p => ({ number: p.number, mergeSha: p.mergeCommit.oid, url: ROOT + p.number })),
    ...(target ? { targetPr: items[0] } : {}),
  };
}

export function shouldStopWaiting(snap) {
  if (snap.targetPr) return ['closed', 'skipped', 'changes-requested', 'manual-check'].includes(snap.targetPr.handoff);
  return snap.changesRequested.length > 0 || snap.manualCheck.length > 0;
}

function printHuman(snap) {
  console.log('[agent-watch]', snap.checkedAt);
  const items = snap.targetPr ? [snap.targetPr] : [...snap.manualCheck, ...snap.changesRequested, ...snap.waitingReview];
  for (const p of items) {
    console.log(p.url, p.state, p.handoff, p.headSha ?? p.mergeSha ?? '');
    for (const review of p.evidence ?? []) console.log('  Review', review.url);
  }
  if (!snap.targetPr) for (const p of snap.recentMerged) console.log('Merged', p.url, p.mergeSha);
}

async function main() {
  const opts = options(process.argv.slice(2), process.env.PMS_HANDOFF_REVIEWER_IDS);
  for (;;) {
    const snap = getSnapshot(opts);
    if (!opts.wait || shouldStopWaiting(snap)) {
      if (opts.json) console.log(JSON.stringify(snap, null, 2));
      else printHuman(snap);
      return;
    }
    process.stderr.write('[agent-watch] waiting (' + opts.interval + 's)...\n');
    await new Promise(resolve => setTimeout(resolve, opts.interval * 1000));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(() => {
  // Errors from gh may contain arbitrary remote response text.
  console.error('[agent-watch] 查询失败。请核对参数、复审账号 ID、gh 登录状态和仓库读取权限。');
  process.exitCode = 1;
});
