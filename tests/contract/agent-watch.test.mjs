import assert from 'node:assert/strict';
import test from 'node:test';
import { getSnapshot, options, shouldStopWaiting } from '../../scripts/agent-watch.mjs';

const sha = '1'.repeat(40);
const repo = { full_name: 'datongcfl/pms-saas' };
const pr = {
  number: 12, state: 'open', draft: false, user: { id: 1 },
  base: { repo, ref: 'main', sha: '2'.repeat(40) }, head: { repo, sha },
  title: 'unverified-title', body: 'unverified-description',
  labels: [{ name: 'agent:changes-requested' }], comments: [{ body: 'unverified-last-comment' }],
};
const vote = {
  id: 120, user: { id: 2, type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: sha,
  body: 'unverified-review-body', html_url: 'unverified-link',
};
const approval = { ...vote, id: 121, state: 'APPROVED' };
const approved = { ...pr, labels: [{ name: 'agent:approved' }] };

function snapshot({ pull = pr, votes = [vote], ids = '2,3', after = pull, list = false } = {}) {
  let reads = 0;
  const opts = options(list ? ['--json', '--once'] : ['--pr', '12', '--wait'], ids);
  const value = getSnapshot(opts, args => {
    if (args[0] === 'pr') {
      assert.deepEqual(args.slice(0, 8), ['pr', 'list', '--repo', 'github.com/' + repo.full_name, '--base', 'main', '--state', 'merged']);
      return [];
    }
    assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET']);
    const path = args[5];
    const base = 'repos/' + repo.full_name + '/pulls';
    if (path === base + '?state=open&base=main&per_page=100&page=1') return [pull];
    if (path === base + '/12') return reads++ === 0 && !list ? pull : after;
    if (path === base + '/12/reviews?per_page=100&page=1') return votes.slice(0, 100);
    if (path === base + '/12/reviews?per_page=100&page=2') return votes.slice(100);
    assert.fail('unexpected request');
  });
  assert.doesNotMatch(JSON.stringify(value), /unverified/);
  return value;
}

function assertManual(input) {
  const value = snapshot(input);
  assert.equal(value.manualCheck.length, 1);
  assert.deepEqual(value.manualCheck[0].labels, []);
  assert.equal(value.changesRequested.length + value.waitingReview.length, 0);
  assert.equal(shouldStopWaiting(value), true);
}

test('handoff returns native review evidence for this head, never a trailing comment or review body', () => {
  for (const list of [true, false]) {
    const data = snapshot({ list, votes: [vote, { ...vote, state: 'COMMENTED' }] });
    assert.equal(data.changesRequested[0].headSha, sha);
    assert.deepEqual(data.changesRequested[0].evidence, [{
      reviewerId: 2, url: 'https://github.com/datongcfl/pms-saas/pull/12#pullrequestreview-120',
    }]);
    assert.equal(shouldStopWaiting(data), true);
  }
});

test('handoff refuses unauthenticated, self, bot and stale verdicts, even when a final label exists', () => {
  assertManual({ ids: '' });
  assertManual({ ids: '3' });
  assertManual({ ids: '1', votes: [{ ...vote, user: { id: 1, type: 'User' } }] });
  assertManual({ votes: [{ ...vote, user: { id: 2, type: 'Bot' } }] });
  assertManual({ votes: [] });
  assertManual({ votes: [{ ...vote, commit_id: sha.slice(0, 8) }] });
  assertManual({ votes: [{ ...vote, commit_id: '3'.repeat(40) }] });
  assertManual({ votes: [vote, { ...vote, state: 'DISMISSED' }] });
  assertManual({ pull: approved, list: true });
  assertManual({ pull: { ...pr, labels: [...pr.labels, ...approved.labels] } });
  assertManual({ votes: [vote, { ...approval, user: { id: 3, type: 'User' } }] });
});

test('handoff checks all pages, rechecks the head and keeps approval separate from merge', () => {
  const votes = [...Array(100).fill(vote), approval];
  assertManual({ votes });
  assertManual({ after: { ...pr, head: { repo, sha: '3'.repeat(40) } } });
  assertManual({ after: approved });
  assertManual({ after: { ...pr, draft: true } });
  const data = snapshot({ pull: approved, votes });
  assert.equal(data.targetPr.handoff, 'approved');
  assert.equal(shouldStopWaiting(data), false);
  const merged = snapshot({ pull: { ...pr, state: 'closed', merged_at: '2027-01-01', merge_commit_sha: sha } });
  assert.equal(merged.targetPr.state, 'MERGED');
  assert.equal(shouldStopWaiting(merged), true);
});

test('handoff ignores drafts, external repositories and other base branches', () => {
  for (const pull of [{ ...pr, draft: true }, { ...pr, head: { repo: null, sha } },
    { ...pr, head: { repo: { full_name: 'other/repo' }, sha } },
    { ...pr, base: { ...pr.base, ref: 'other' } }]) {
    const data = snapshot({ pull });
    assert.equal(data.targetPr.handoff, 'skipped');
    assert.equal(data.changesRequested.length, 0);
    assert.equal(shouldStopWaiting(data), true);
  }
});

test('invalid watch inputs are rejected before accessing GitHub', () => {
  for (const arg of ['-1', '0', 'foo', '1/2']) assert.throws(() => options(['--pr', arg]));
  assert.throws(() => options(['--once', '--wait']));
  assert.throws(() => options([], '2,bad'));
  assert.equal(options(['--interval', '1']).interval, 15);
});
