import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, nowIso, readJson, resolveDataDir, writeJsonAtomic } from './util.js';

function datasetsPath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'datasets.json');
}

function runsDir(dataDir) {
  return path.join(resolveDataDir(dataDir), 'runs');
}

export function makeRunId(date = new Date()) {
  const stamp = date.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `REC-${stamp}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

export function loadDatasets(dataDir) {
  const raw = readJson(datasetsPath(dataDir), null);
  return {
    po: raw?.po || [],
    delivery: raw?.delivery || [],
    invoice: raw?.invoice || [],
    meta: raw?.meta || {},
  };
}

export function saveDataset(dataDir, kind, dataset, mode = 'replace') {
  if (!['po', 'delivery', 'invoice'].includes(kind)) throw new Error(`未知数据类型: ${kind}`);
  const datasets = loadDatasets(dataDir);
  const existing = datasets[kind] || [];
  const rows = mode === 'append' ? [...existing, ...(dataset.records || [])] : [...(dataset.records || [])];
  const deduped = new Map();
  for (const row of rows) deduped.set(row.id, row);
  datasets[kind] = [...deduped.values()];
  datasets.meta[kind] = {
    file: dataset.file,
    fileName: dataset.fileName,
    sheetName: dataset.sheetName || '',
    importedAt: dataset.importedAt || nowIso(),
    rowCount: dataset.rowCount,
    skipped: dataset.skipped || 0,
    totalAfterImport: datasets[kind].length,
    mode,
  };
  ensureDir(resolveDataDir(dataDir));
  writeJsonAtomic(datasetsPath(dataDir), datasets);
  return { kind, imported: dataset.records?.length || 0, total: datasets[kind].length, meta: datasets.meta[kind] };
}

export function runPath(dataDir, runId) {
  return path.join(runsDir(dataDir), `${runId}.json`);
}

export function saveRun(dataDir, run) {
  ensureDir(runsDir(dataDir));
  writeJsonAtomic(runPath(dataDir, run.id), run);
  return run;
}

export function getRun(dataDir, runId) {
  const run = readJson(runPath(dataDir, runId), null);
  if (!run) {
    const err = new Error(`对账运行不存在: ${runId}`);
    err.code = 'E_RUN_NOT_FOUND';
    throw err;
  }
  return run;
}

export function listRuns(dataDir, limit = 20) {
  const dir = runsDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(dir, name), null))
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, limit);
}

export function markChecked(dataDir, runId, options = {}) {
  const run = getRun(dataDir, runId);
  const targets = new Set(options.groupIds || []);
  let checked = 0;
  let skipped = 0;
  for (const group of run.groups) {
    const eligible = group.status === 'matched' || (group.status === 'exception' && group.exceptions.every((exception) => exception.decision));
    const wanted = options.all || targets.has(group.id);
    if (!wanted) continue;
    if (!eligible) {
      skipped += 1;
      continue;
    }
    if (!group.checked) {
      group.checked = true;
      group.checkedAt = nowIso();
      checked += 1;
    }
  }
  run.stats.checkedGroups = run.groups.filter((group) => group.checked).length;
  run.updatedAt = nowIso();
  saveRun(dataDir, run);
  return { runId, checked, skipped, checkedGroups: run.stats.checkedGroups, totalGroups: run.groups.length };
}

export function decideException(dataDir, runId, exceptionId, decision, note = '') {
  if (!['accepted', 'rejected'].includes(decision)) throw new Error('decision 只支持 accepted / rejected');
  const run = getRun(dataDir, runId);
  let found = null;
  for (const group of run.groups) {
    const exception = group.exceptions.find((item) => item.id === exceptionId);
    if (!exception) continue;
    found = { group, exception };
    break;
  }
  if (!found) {
    const err = new Error(`差异不存在: ${exceptionId}`);
    err.code = 'E_EXCEPTION_NOT_FOUND';
    throw err;
  }
  found.exception.decision = decision;
  found.exception.note = String(note || '');
  found.exception.decidedAt = nowIso();
  found.group.decisions = found.group.decisions || [];
  found.group.decisions.push({ exceptionId, decision, note: String(note || ''), decidedAt: found.exception.decidedAt });
  found.group.handled = found.group.exceptions.every((exception) => exception.decision);
  run.updatedAt = nowIso();
  saveRun(dataDir, run);
  return {
    runId,
    exceptionId,
    groupId: found.group.id,
    decision,
    handled: found.group.handled,
    remaining: found.group.exceptions.filter((exception) => !exception.decision).length,
  };
}
