import path from 'node:path';
import { loadConfig, saveConfig, DEFAULT_CONFIG } from './config.js';
import { KINDS, readDatasetFile } from './import.js';
import { reconcile } from './matcher.js';
import { decideException, getRun, listRuns, loadDatasets, makeRunId, markChecked, saveDataset, saveRun } from './store.js';
import { exportRun } from './export.js';
import { nowIso, resolveDataDir } from './util.js';

export const name = 'dsh-supplier-reconciler';
export const inject = ['tools'];

function groupSummary(group) {
  return {
    groupId: group.id,
    supplier: group.po?.supplier || group.delivery?.supplier || group.invoice?.supplier || '',
    poNo: group.po?.docNo || '',
    deliveryNo: group.delivery?.docNo || '',
    invoiceNo: group.invoice?.docNo || '',
    poAmount: group.po?.amount ?? null,
    deliveryAmount: group.delivery?.amount ?? null,
    invoiceAmount: group.invoice?.amount ?? null,
    match: group.match,
    confidence: group.confidence,
    status: group.status,
    checked: group.checked,
    exceptionCount: group.exceptions.length,
  };
}

function exceptionSummary(exception) {
  return {
    exceptionId: exception.id,
    groupId: exception.groupId,
    type: exception.type,
    severity: exception.severity,
    field: exception.field || '',
    message: exception.message,
    leftLabel: exception.leftLabel || '',
    leftValue: exception.leftValue ?? null,
    rightLabel: exception.rightLabel || '',
    rightValue: exception.rightValue ?? null,
    diff: exception.diff ?? null,
    days: exception.days ?? null,
    decision: exception.decision || '',
    note: exception.note || '',
  };
}

export function apply(ctx, config = {}) {
  const baseConfig = { ...config };
  const dataDirOf = (args = {}) => resolveDataDir(args.dataDir || baseConfig.dataDir);
  const configOf = (args = {}) => loadConfig(dataDirOf(args));

  ctx.tools.register({
    name: 'recon_import',
    description:
      '导入供应商对账的一组数据：po（采购订单）、delivery（送货单）或 invoice（发票）。支持 CSV/TSV/JSON/XLSX，自动识别常见中文列名（单号、供应商、金额、数量、日期）。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: KINDS, description: '数据类型' },
        file: { type: 'string', description: '文件绝对路径' },
        mode: { type: 'string', enum: ['replace', 'append'], description: 'replace 覆盖该组；append 追加并去重。默认 replace' },
        dataDir: { type: 'string' },
      },
      required: ['kind', 'file'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, imported: { type: 'object' }, sample: { type: 'array' }, error: { type: 'object' } } },
      render: (_args, value) => [
        {
          type: 'text',
          text: value?.ok
            ? `已导入 ${value.imported.kind}：本组 ${value.imported.imported} 行，累计 ${value.imported.total} 行（${value.imported.meta.fileName}）`
            : `导入失败：${value?.error?.message || '未知错误'}`,
        },
      ],
    },
    async execute(args = {}) {
      try {
        if (!KINDS.includes(args.kind)) return { ok: false, error: { code: 'INVALID_KIND', message: `kind 只支持 ${KINDS.join(' / ')}` } };
        const dataDir = dataDirOf(args);
        const conf = configOf(args);
        const dataset = await readDatasetFile(args.file, args.kind, conf);
        const imported = saveDataset(dataDir, args.kind, dataset, args.mode || 'replace');
        return {
          ok: true,
          imported,
          sample: dataset.records.slice(0, 5).map((record) => ({
            rowIndex: record.rowIndex,
            docNo: record.docNo,
            poRef: record.poRef,
            supplier: record.supplier,
            amount: record.amount,
            quantity: record.quantity,
            date: record.date,
            item: record.item,
          })),
        };
      } catch (error) {
        return { ok: false, error: { code: error.code || 'IMPORT_FAILED', message: error.message } };
      }
    },
  });

  ctx.tools.register({
    name: 'recon_run',
    description:
      '执行三方对账：按单号精确匹配，单号缺失时按供应商+金额±容差+日期±窗口模糊匹配，输出已匹配清单和差异清单（漏发票、漏送货、金额差异、数量差异、日期延迟等）。',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: '本次对账备注，例如“2026年11月账期”' },
        dataDir: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, runId: { type: 'string' }, stats: { type: 'object' }, exceptions: { type: 'array' }, matched: { type: 'array' }, error: { type: 'object' } } },
      render: (_args, value) => [
        {
          type: 'text',
          text: value?.ok
            ? `对账完成 ${value.runId}：${value.stats.groups} 个单元，自动通过 ${value.stats.matchedGroups}，需确认 ${value.stats.exceptionGroups}（${value.stats.exceptionItems} 条差异）`
            : `对账失败：${value?.error?.message || '未知错误'}`,
        },
      ],
    },
    async execute(args = {}) {
      try {
        const dataDir = dataDirOf(args);
        const datasets = loadDatasets(dataDir);
        const total = datasets.po.length + datasets.delivery.length + datasets.invoice.length;
        if (total === 0) return { ok: false, error: { code: 'NO_DATA', message: '还没有导入任何数据，请先调用 recon_import' } };
        const conf = configOf(args);
        const result = reconcile(datasets, conf);
        const run = {
          id: makeRunId(),
          createdAt: nowIso(),
          updatedAt: nowIso(),
          note: String(args.note || ''),
          config: conf,
          datasets: datasets.meta,
          groups: result.groups,
          matchedGroups: result.matchedGroups,
          exceptionGroups: result.exceptionGroups,
          exceptions: result.exceptions,
          stats: result.stats,
        };
        saveRun(dataDir, run);
        return {
          ok: true,
          runId: run.id,
          stats: run.stats,
          exceptions: run.exceptions.slice(0, 100).map(exceptionSummary),
          matched: run.matchedGroups.slice(0, 50).map(groupSummary),
          instruction: `用 recon_get 查看完整结果，recon_decide_exception 处理差异，recon_mark_checked 标记已匹配清单，recon_export 导出。`,
        };
      } catch (error) {
        return { ok: false, error: { code: error.code || 'RUN_FAILED', message: error.message } };
      }
    },
  });

  ctx.tools.register({
    name: 'recon_get',
    description: '查看某次对账结果；不传 runId 时列出最近的对账运行。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        includeGroups: { type: 'boolean', description: '是否返回完整对账单元（含原始行）' },
        dataDir: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, runs: { type: 'array' }, run: { type: 'object' }, error: { type: 'object' } } },
      render: (_args, value) => [
        {
          type: 'text',
          text: value?.ok
            ? value.run
              ? `对账 ${value.run.id}：自动通过 ${value.run.stats.matchedGroups}，需确认 ${value.run.stats.exceptionGroups}，已核对 ${value.run.stats.checkedGroups}`
              : `最近有 ${value.runs.length} 次对账运行`
            : `读取失败：${value?.error?.message || '未知错误'}`,
        },
      ],
    },
    async execute(args = {}) {
      try {
        const dataDir = dataDirOf(args);
        if (!args.runId) {
          const runs = listRuns(dataDir, 20).map((run) => ({
            runId: run.id,
            createdAt: run.createdAt,
            note: run.note,
            stats: run.stats,
          }));
          return { ok: true, runs };
        }
        const run = getRun(dataDir, args.runId);
        const response = {
          ok: true,
          run: {
            ...run,
            groups: args.includeGroups ? run.groups : run.groups.slice(0, 20).map(groupSummary),
          },
        };
        return response;
      } catch (error) {
        return { ok: false, error: { code: error.code || 'GET_FAILED', message: error.message } };
      }
    },
  });

  ctx.tools.register({
    name: 'recon_mark_checked',
    description: '把已匹配清单（无差异单元）一键标记为核对完成；也可标记所有差异已处理完的单元。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        all: { type: 'boolean', description: 'true 时处理全部符合条件的单元' },
        groupIds: { type: 'array', items: { type: 'string' }, description: '指定对账单元 id' },
        dataDir: { type: 'string' },
      },
      required: ['runId'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, result: { type: 'object' }, error: { type: 'object' } } },
      render: (_args, value) => [
        {
          type: 'text',
          text: value?.ok
            ? `已标记核对完成 ${value.result.checked} 个单元，跳过 ${value.result.skipped} 个；累计 ${value.result.checkedGroups}/${value.result.totalGroups}`
            : `标记失败：${value?.error?.message || '未知错误'}`,
        },
      ],
    },
    async execute(args = {}) {
      try {
        if (!args.runId) return { ok: false, error: { code: 'RUN_ID_REQUIRED', message: 'runId 不能为空' } };
        if (!args.all && (!Array.isArray(args.groupIds) || args.groupIds.length === 0)) {
          return { ok: false, error: { code: 'TARGET_REQUIRED', message: '请传 all=true 或 groupIds' } };
        }
        const result = markChecked(dataDirOf(args), args.runId, { all: Boolean(args.all), groupIds: args.groupIds });
        return { ok: true, result };
      } catch (error) {
        return { ok: false, error: { code: error.code || 'CHECK_FAILED', message: error.message } };
      }
    },
  });

  ctx.tools.register({
    name: 'recon_decide_exception',
    description: '逐条处理对账差异：accepted 表示接受差异/视同处理，rejected 表示退回供应商；可写备注，供导出报告留痕。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        exceptionId: { type: 'string' },
        decision: { type: 'string', enum: ['accepted', 'rejected'] },
        note: { type: 'string' },
        dataDir: { type: 'string' },
      },
      required: ['runId', 'exceptionId', 'decision'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, result: { type: 'object' }, error: { type: 'object' } } },
      render: (_args, value) => [
        {
          type: 'text',
          text: value?.ok
            ? `差异 ${value.result.exceptionId} 已标记为 ${value.result.decision}；该单元剩余 ${value.result.remaining} 条待确认${value.result.handled ? '（已全部处理）' : ''}`
            : `处理失败：${value?.error?.message || '未知错误'}`,
        },
      ],
    },
    async execute(args = {}) {
      try {
        if (!args.runId || !args.exceptionId) {
          return { ok: false, error: { code: 'IDS_REQUIRED', message: 'runId 与 exceptionId 不能为空' } };
        }
        const result = decideException(dataDirOf(args), args.runId, args.exceptionId, args.decision, args.note);
        return { ok: true, result };
      } catch (error) {
        return { ok: false, error: { code: error.code || 'DECISION_FAILED', message: error.message } };
      }
    },
  });

  ctx.tools.register({
    name: 'recon_export',
    description: '导出差异清单 CSV、已匹配清单 CSV 和 Markdown 对账报告，返回文件路径。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        outDir: { type: 'string', description: '导出目录；缺省为数据目录/exports/runId' },
        dataDir: { type: 'string' },
      },
      required: ['runId'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, files: { type: 'object' }, counts: { type: 'object' }, error: { type: 'object' } } },
      render: (_args, value) => [
        {
          type: 'text',
          text: value?.ok
            ? `已导出 ${value.counts.exceptions} 条差异、${value.counts.matched} 个已匹配单元：\n- ${value.files.exceptionCsv}\n- ${value.files.matchedCsv}\n- ${value.files.report}`
            : `导出失败：${value?.error?.message || '未知错误'}`,
        },
      ],
    },
    async execute(args = {}) {
      try {
        if (!args.runId) return { ok: false, error: { code: 'RUN_ID_REQUIRED', message: 'runId 不能为空' } };
        const dataDir = dataDirOf(args);
        const run = getRun(dataDir, args.runId);
        const exported = exportRun(dataDir, run, args.outDir);
        return { ok: true, files: exported.files, counts: exported.counts, bytes: exported.bytes };
      } catch (error) {
        return { ok: false, error: { code: error.code || 'EXPORT_FAILED', message: error.message } };
      }
    },
  });

  ctx.tools.register({
    name: 'recon_config',
    description: '读取或更新对账配置：模糊匹配容差、差异容差、发票/送货延迟阈值、列名别名。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'] },
        patch: { type: 'object' },
        dataDir: { type: 'string' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, config: { type: 'object' }, configFile: { type: 'string' }, error: { type: 'object' } } },
      render: (_args, value) => [
        { type: 'text', text: value?.ok ? `配置${value.action === 'set' ? '已更新' : '如下'}：${value.configFile}` : `配置失败：${value?.error?.message || '未知错误'}` },
      ],
    },
    async execute(args = {}) {
      try {
        const dataDir = dataDirOf(args);
        if (args.action === 'get') return { ok: true, action: 'get', config: loadConfig(dataDir), configFile: path.join(dataDir, 'config.json') };
        if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
          return { ok: false, error: { code: 'INVALID_PATCH', message: 'patch 必须是对象' } };
        }
        const updated = saveConfig(dataDir, args.patch);
        return { ok: true, action: 'set', config: updated, configFile: path.join(dataDir, 'config.json') };
      } catch (error) {
        return { ok: false, error: { code: error.code || 'CONFIG_FAILED', message: error.message } };
      }
    },
  });
}

export { DEFAULT_CONFIG };
