import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(here, 'fixtures', name);

function createContext() {
  const tools = [];
  return { tools, ctx: { tools: { register(tool) { tools.push(tool); } } } };
}

test('插件注册 7 个工具', () => {
  const { ctx, tools } = createContext();
  apply(ctx, {});
  assert.deepEqual(tools.map((tool) => tool.name), [
    'recon_import',
    'recon_run',
    'recon_get',
    'recon_mark_checked',
    'recon_decide_exception',
    'recon_export',
    'recon_config',
  ]);
});

test('导入 → 对账 → 处理差异 → 标记核对 → 导出 全链路', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-e2e-'));
  const { ctx, tools } = createContext();
  apply(ctx, { dataDir });
  const call = (name, args) => tools.find((tool) => tool.name === name).execute(args);

  for (const [kind, file] of [['po', 'po.csv'], ['delivery', 'delivery.csv'], ['invoice', 'invoice.csv']]) {
    const imported = await call('recon_import', { kind, file: fixture(file) });
    assert.equal(imported.ok, true, `${kind} 导入失败: ${JSON.stringify(imported.error)}`);
    assert.ok(imported.imported.imported > 0);
  }

  const run = await call('recon_run', { note: 'E2E 账期' });
  assert.equal(run.ok, true);
  assert.ok(run.runId);
  assert.equal(run.stats.groups, 7);
  assert.equal(run.stats.matchedGroups, 1);
  assert.ok(run.exceptions.length >= 6);

  const got = await call('recon_get', { runId: run.runId });
  assert.equal(got.ok, true);
  assert.equal(got.run.groups.length, 7);

  const target = run.exceptions.find((exception) => exception.type === 'amount_mismatch');
  const decided = await call('recon_decide_exception', {
    runId: run.runId,
    exceptionId: target.exceptionId,
    decision: 'accepted',
    note: '与供应商确认折让 200 元',
  });
  assert.equal(decided.ok, true);
  assert.equal(decided.result.decision, 'accepted');

  const checked = await call('recon_mark_checked', { runId: run.runId, all: true });
  assert.equal(checked.ok, true);
  assert.equal(checked.result.checked, 1);

  const exported = await call('recon_export', { runId: run.runId, outDir: path.join(dataDir, 'out') });
  assert.equal(exported.ok, true);
  assert.ok(fs.existsSync(exported.files.exceptionCsv));
  assert.ok(fs.existsSync(exported.files.matchedCsv));
  assert.ok(fs.existsSync(exported.files.report));

  const config = await call('recon_config', { action: 'set', patch: { rules: { invoiceDelayDays: 30 } } });
  assert.equal(config.ok, true);
  assert.equal(config.config.rules.invoiceDelayDays, 30);
});

test('没有导入数据时对账返回结构化错误', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-empty-'));
  const { ctx, tools } = createContext();
  apply(ctx, { dataDir });
  const run = await tools.find((tool) => tool.name === 'recon_run').execute({});
  assert.equal(run.ok, false);
  assert.equal(run.error.code, 'NO_DATA');
});

test('缺少 all/groupIds 时拒绝标记', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-mark-'));
  const { ctx, tools } = createContext();
  apply(ctx, { dataDir });
  const checked = await tools.find((tool) => tool.name === 'recon_mark_checked').execute({ runId: 'R1' });
  assert.equal(checked.ok, false);
  assert.equal(checked.error.code, 'TARGET_REQUIRED');
});
