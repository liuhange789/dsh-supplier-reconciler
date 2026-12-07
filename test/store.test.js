import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { readDatasetFile } from '../lib/import.js';
import { reconcile } from '../lib/matcher.js';
import { decideException, getRun, loadDatasets, markChecked, saveDataset, saveRun, makeRunId } from '../lib/store.js';
import { exportRun } from '../lib/export.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(here, 'fixtures', name);

async function seedRun(dataDir) {
  const [po, delivery, invoice] = await Promise.all([
    readDatasetFile(fixture('po.csv'), 'po', DEFAULT_CONFIG),
    readDatasetFile(fixture('delivery.csv'), 'delivery', DEFAULT_CONFIG),
    readDatasetFile(fixture('invoice.csv'), 'invoice', DEFAULT_CONFIG),
  ]);
  saveDataset(dataDir, 'po', po);
  saveDataset(dataDir, 'delivery', delivery);
  saveDataset(dataDir, 'invoice', invoice);
  const datasets = loadDatasets(dataDir);
  const result = reconcile(datasets, DEFAULT_CONFIG);
  const run = {
    id: makeRunId(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    note: '测试账期',
    config: DEFAULT_CONFIG,
    groups: result.groups,
    matchedGroups: result.matchedGroups,
    exceptionGroups: result.exceptionGroups,
    exceptions: result.exceptions,
    stats: result.stats,
  };
  saveRun(dataDir, run);
  return run;
}

test('数据集导入持久化并支持追加去重', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-store-'));
  const po = await readDatasetFile(fixture('po.csv'), 'po', DEFAULT_CONFIG);
  saveDataset(dataDir, 'po', po);
  saveDataset(dataDir, 'po', po, 'append');
  const loaded = loadDatasets(dataDir);
  assert.equal(loaded.po.length, 5);
  assert.equal(loaded.meta.po.fileName, 'po.csv');
});

test('已匹配单元可一键标记核对完成', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-check-'));
  const run = await seedRun(dataDir);
  const result = markChecked(dataDir, run.id, { all: true });
  assert.equal(result.checked, 1);
  assert.equal(result.skipped, 6);
  assert.equal(getRun(dataDir, run.id).stats.checkedGroups, 1);
});

test('差异可逐条接受/退回并留痕', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-decide-'));
  const run = await seedRun(dataDir);
  const target = run.exceptions.find((exception) => exception.type === 'date_delay');
  const decided = decideException(dataDir, run.id, target.id, 'accepted', '客户同意月底开票');
  assert.equal(decided.decision, 'accepted');
  assert.equal(decided.handled, true);
  const loaded = getRun(dataDir, run.id);
  const exception = loaded.groups.flatMap((group) => group.exceptions).find((item) => item.id === target.id);
  assert.equal(exception.decision, 'accepted');
  assert.equal(exception.note, '客户同意月底开票');
  assert.ok(exception.decidedAt);
});

test('导出差异清单、已匹配清单与 Markdown 报告', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-export-'));
  const run = await seedRun(dataDir);
  const target = run.exceptions.find((exception) => exception.type === 'missing_invoice');
  decideException(dataDir, run.id, target.id, 'rejected', '供应商补票');
  const loaded = getRun(dataDir, run.id);
  const exported = exportRun(dataDir, loaded, path.join(dataDir, 'out'));
  assert.ok(fs.existsSync(exported.files.exceptionCsv));
  assert.ok(fs.existsSync(exported.files.matchedCsv));
  assert.ok(fs.existsSync(exported.files.report));
  const csv = fs.readFileSync(exported.files.exceptionCsv, 'utf8');
  assert.match(csv, /漏发票/);
  assert.match(csv, /退回/);
  const report = fs.readFileSync(exported.files.report, 'utf8');
  assert.match(report, /供应商对账报告/);
  assert.match(report, /差异清单（需人工确认）/);
});

test('不存在的运行/差异返回明确错误', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-err-'));
  assert.throws(() => getRun(dataDir, 'REC-NOPE'), /不存在/);
  assert.throws(() => decideException(dataDir, 'REC-NOPE', 'E1', 'accepted'), /不存在/);
});
