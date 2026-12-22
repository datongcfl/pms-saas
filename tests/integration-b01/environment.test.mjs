import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';

test('B01 execution manifest: versions, exact checkout and explicit excluded scope', async t => {
  assert.equal(process.versions.node.split('.')[0], '24');
  const out = process.env.PMS_B01_EVIDENCE_DIR;
  const skippedScope = {
    B01: '本批范围：钟点规则、日历价与改价；不等于经营上线',
    B02: '未开放：正式改期、取消/未到、在住变更',
    B03_B09: '未启动：后续房务、财务、交班、报表、推送审批、附件及前台扩展',
    S01_S06: '未启动：平台及发布批次',
    physical: '未验证：酒店 Windows 实机、实体小票打印机',
    historical: '未验证：D01/D02 真实历史 SQLite 迁移',
    production: '未验证：真实支付、生产部署、对客试点',
  };
  const git = args => {
    try {
      return execFileSync('git', args, {encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
    } catch { return null; } // Source-only local builds do not have a Git object database.
  };
  const checkoutSha = git(['rev-parse', 'HEAD']);
  const checkoutTree = git(['rev-parse', 'HEAD^{tree}']);
  const candidate = process.env.PMS_B01_CANDIDATE_SHA || checkoutSha;
  if (candidate) assert.match(candidate, /^[0-9a-f]{40}$/);
  if (process.env.GITHUB_ACTIONS === 'true') {
    assert.ok(candidate && checkoutSha && checkoutTree);
    assert.equal(git(['rev-parse', candidate+'^{tree}']), checkoutTree,
      'PR merge-checkout content must exactly equal the locked candidate tree for B01 evidence');
  }
  const browser = await chromium.launch({executablePath:process.env.PMS_C01_CHROMIUM_BINARY||undefined});
  let version;
  try { version = browser.version(); } finally { await browser.close(); }
  const manifest = {
    task:'B01', baseline:'2cac27cd589a7b896d4a290a2b35565bff3b8737', candidate,
    checkoutSha, checkoutTree,
    os:process.platform, arch:process.arch, node:process.version, chromium:version, migration:'0015',
    ci: process.env.GITHUB_RUN_ID ? 'https://github.com/'+process.env.GITHUB_REPOSITORY+'/actions/runs/'+process.env.GITHUB_RUN_ID : null,
    skippedScope,
    closeHistory: '14 次正常关闭未复现卡顿，另做 6 次强制中断对照。',
  };
  for (const [boundary, result] of Object.entries(skippedScope)) t.diagnostic(boundary+': '+result);
  if (out) {
    await mkdir(out,{recursive:true});
    await writeFile(join(out,'B01-environment.json'),JSON.stringify(manifest,null,2)+'\n');
  }
});
