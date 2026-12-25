#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const REPO = 'datongcfl/pms-saas';
const args = process.argv.slice(2);
const waitMode = args.includes('--wait');
const jsonMode = args.includes('--json');
const prIdx = args.indexOf('--pr');
const targetPr = prIdx >= 0 ? Number(args[prIdx + 1]) : null;
const intervalIdx = args.indexOf('--interval');
const intervalSec = intervalIdx >= 0 ? Math.max(15, Number(args[intervalIdx + 1]) || 30) : 30;

function gh(ghArgs) {
  const out = execFileSync('gh', ghArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out);
}

function getSnapshot() {
  const openPrs = gh([
    'pr', 'list', '--repo', REPO, '--state', 'open', '--limit', '30',
    '--json', 'number,title,headRefName,headRefOid,isDraft,labels,updatedAt,url',
  ]);
  const mergedPrs = gh([
    'pr', 'list', '--repo', REPO, '--state', 'merged', '--limit', '5',
    '--json', 'number,title,headRefName,mergeCommit,mergedAt,url',
  ]);

  const labelNames = (pr) => (pr.labels || []).map((l) => l.name);
  const changesRequested = [];
  const waitingReview = [];

  for (const pr of openPrs) {
    if (targetPr && pr.number !== targetPr) continue;
    const labels = labelNames(pr);
    if (labels.includes('agent:changes-requested')) {
      const detail = gh([
        'pr', 'view', String(pr.number), '--repo', REPO,
        '--json', 'number,title,headRefName,headRefOid,comments,url',
      ]);
      const lastComment = (detail.comments || []).slice(-1)[0] || null;
      changesRequested.push({
        number: pr.number,
        title: pr.title,
        branch: pr.headRefName,
        headSha: pr.headRefOid,
        url: pr.url,
        latestComment: lastComment ? {
          id: lastComment.id,
          createdAt: lastComment.createdAt,
          body: lastComment.body,
        } : null,
      });
    } else if (labels.includes('agent:ready-for-review') || labels.includes('agent:reviewing') || labels.includes('agent:approved')) {
      waitingReview.push({
        number: pr.number,
        title: pr.title,
        branch: pr.headRefName,
        headSha: pr.headRefOid,
        labels: labels.filter((l) => l.startsWith('agent:')),
        url: pr.url,
      });
    }
  }

  let targetPrStatus = null;
  if (targetPr) {
    const view = gh([
      'pr', 'view', String(targetPr), '--repo', REPO,
      '--json', 'number,title,state,isDraft,headRefName,headRefOid,mergeCommit,mergedAt,labels,comments,url',
    ]);
    targetPrStatus = {
      number: view.number,
      title: view.title,
      state: view.state,
      isDraft: view.isDraft,
      branch: view.headRefName,
      headSha: view.headRefOid,
      mergeSha: view.mergeCommit?.oid || null,
      mergedAt: view.mergedAt || null,
      labels: labelNames(view).filter((l) => l.startsWith('agent:')),
      latestComment: (view.comments || []).slice(-1)[0] || null,
      url: view.url,
    };
  }

  return {
    checkedAt: new Date().toISOString(),
    changesRequested,
    waitingReview,
    recentMerged: mergedPrs.map((p) => ({
      number: p.number,
      title: p.title,
      branch: p.headRefName,
      mergeSha: p.mergeCommit?.oid || null,
      mergedAt: p.mergedAt,
      url: p.url,
    })),
    ...(targetPrStatus ? { targetPr: targetPrStatus } : {}),
  };
}

function printHuman(snap) {
  console.log(`[agent-watch] ${snap.checkedAt}`);
  if (snap.targetPr) {
    const p = snap.targetPr;
    console.log(`Target PR #${p.number} (${p.state}): ${p.title}`);
    console.log(`  labels: ${p.labels.join(', ') || '(none)'} | head: ${p.headSha.slice(0, 8)}${p.mergeSha ? ' | merged: ' + p.mergeSha.slice(0, 8) : ''}`);
    if (p.state === 'MERGED') {
      console.log(`  => MERGED! Run: git checkout main && git pull --ff-only origin main`);
    } else if (p.labels.includes('agent:changes-requested') && p.latestComment) {
      console.log(`  => CHANGES REQUESTED (${p.latestComment.createdAt}):\n${p.latestComment.body}`);
    }
    return;
  }
  console.log(`Changes requested: ${snap.changesRequested.length}`);
  for (const pr of snap.changesRequested) {
    console.log(`- PR #${pr.number} [${pr.branch} @ ${pr.headSha.slice(0, 8)}]: ${pr.title}`);
    if (pr.latestComment) {
      console.log(`  Latest review (${pr.latestComment.createdAt}):\n${pr.latestComment.body}\n`);
    }
  }
  console.log(`In review / ready: ${snap.waitingReview.length}`);
  for (const pr of snap.waitingReview) {
    console.log(`- PR #${pr.number} [${pr.labels.join(', ')}] ${pr.title} (${pr.headSha.slice(0, 8)})`);
  }
  if (snap.recentMerged.length > 0) {
    const top = snap.recentMerged[0];
    console.log(`Latest merged on main: PR #${top.number} (${top.mergeSha?.slice(0, 8) || 'unknown'}) at ${top.mergedAt} — ${top.title}`);
  }
}

function shouldStopWaiting(snap) {
  if (snap.targetPr) {
    return snap.targetPr.state === 'MERGED'
      || snap.targetPr.state === 'CLOSED'
      || snap.targetPr.labels.includes('agent:changes-requested');
  }
  return snap.changesRequested.length > 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  for (;;) {
    const snap = getSnapshot();
    if (!waitMode || shouldStopWaiting(snap)) {
      if (jsonMode) console.log(JSON.stringify(snap, null, 2));
      else printHuman(snap);
      return;
    }
    process.stderr.write(`[agent-watch] ${snap.checkedAt} waiting (${intervalSec}s)...\n`);
    await sleep(intervalSec * 1000);
  }
}

main().catch((err) => {
  console.error('[agent-watch] failed:', err.message);
  process.exit(1);
});
