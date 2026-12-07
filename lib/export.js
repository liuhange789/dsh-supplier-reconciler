import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, safeFileStem, toCsv } from './util.js';

const TYPE_LABELS = {
  missing_invoice: '漏发票',
  missing_delivery: '漏送货单',
  missing_po: '无采购订单',
  amount_mismatch: '金额差异',
  quantity_mismatch: '数量差异',
  date_delay: '日期延迟',
  supplier_mismatch: '供应商不一致',
  duplicate_doc: '单号重复',
};

const DECISION_LABELS = { accepted: '接受', rejected: '退回' };

function matchLabel(group) {
  const parts = [];
  if (group.match.poDelivery === 'exact') parts.push('单号精确');
  if (group.match.poDelivery === 'fuzzy') parts.push('模糊匹配');
  if (group.match.invoice === 'exact') parts.push('发票单号');
  if (group.match.invoice === 'fuzzy') parts.push('发票模糊');
  return parts.join(' + ') || '待补单';
}

function supplierOf(group) {
  return group.po?.supplier || group.delivery?.supplier || group.invoice?.supplier || '';
}

function mdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, '<br>').trim();
}

export function buildExceptionRows(run) {
  const rows = [];
  for (const group of run.groups) {
    for (const exception of group.exceptions) {
      rows.push({
        差异ID: exception.id,
        供应商: supplierOf(group),
        采购单号: group.po?.docNo || '',
        送货单号: group.delivery?.docNo || '',
        发票号: group.invoice?.docNo || '',
        差异类型: TYPE_LABELS[exception.type] || exception.type,
        字段: exception.field || '',
        采购值: exception.leftLabel === '采购单' ? exception.leftValue ?? '' : exception.type === 'amount_mismatch' && exception.field?.includes('采购单') ? exception.leftValue ?? '' : '',
        送货值: exception.leftLabel === '送货单' ? exception.leftValue ?? '' : exception.rightLabel === '送货单' ? exception.rightValue ?? '' : '',
        发票值: exception.rightLabel === '发票' ? exception.rightValue ?? '' : exception.leftLabel === '发票' ? exception.leftValue ?? '' : '',
        差异说明: exception.message,
        匹配方式: matchLabel(group),
        置信度: group.confidence,
        人工结论: DECISION_LABELS[exception.decision] || '待确认',
        备注: exception.note || '',
      });
    }
  }
  return rows;
}

export function buildMatchedRows(run) {
  return run.groups
    .filter((group) => group.status === 'matched')
    .map((group) => ({
      供应商: supplierOf(group),
      采购单号: group.po?.docNo || '',
      送货单号: group.delivery?.docNo || '',
      发票号: group.invoice?.docNo || '',
      采购金额: group.po?.amount ?? '',
      送货金额: group.delivery?.amount ?? '',
      发票金额: group.invoice?.amount ?? '',
      匹配方式: matchLabel(group),
      置信度: group.confidence,
      核对状态: group.checked ? '已核对' : '待核对',
      核对时间: group.checkedAt || '',
    }));
}

export function runMarkdown(run) {
  const exceptionRows = buildExceptionRows(run);
  const matchedRows = buildMatchedRows(run);
  const lines = [];
  lines.push(`# 供应商对账报告 ${run.id}`);
  lines.push('');
  lines.push(`生成时间：${run.createdAt}`);
  lines.push('');
  lines.push('## 概览');
  lines.push('');
  lines.push('| 指标 | 数值 |');
  lines.push('| --- | ---: |');
  lines.push(`| 采购订单行 | ${run.stats.poRows} |`);
  lines.push(`| 送货单行 | ${run.stats.deliveryRows} |`);
  lines.push(`| 发票行 | ${run.stats.invoiceRows} |`);
  lines.push(`| 对账单元 | ${run.stats.groups} |`);
  lines.push(`| 自动匹配通过 | ${run.stats.matchedGroups} |`);
  lines.push(`| 需人工确认 | ${run.stats.exceptionGroups} |`);
  lines.push(`| 差异条目 | ${run.stats.exceptionItems} |`);
  lines.push(`| 已核对单元 | ${run.stats.checkedGroups} / ${run.stats.groups} |`);
  lines.push('');

  lines.push('## 差异清单（需人工确认）');
  lines.push('');
  if (exceptionRows.length === 0) {
    lines.push('_本次没有差异，所有对账单元均自动通过。_');
  } else {
    lines.push('| 差异ID | 供应商 | 采购单号 | 送货单号 | 发票号 | 类型 | 说明 | 结论 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const row of exceptionRows) {
      lines.push(
        `| ${mdCell(row.差异ID)} | ${mdCell(row.供应商)} | ${mdCell(row.采购单号)} | ${mdCell(row.送货单号)} | ${mdCell(row.发票号)} | ${mdCell(row.差异类型)} | ${mdCell(row.差异说明)} | ${mdCell(row.人工结论)} |`,
      );
    }
  }
  lines.push('');

  lines.push('## 已匹配清单');
  lines.push('');
  if (matchedRows.length === 0) {
    lines.push('_没有自动通过的对账单元。_');
  } else {
    lines.push('| 供应商 | 采购单号 | 送货单号 | 发票号 | 发票金额 | 匹配方式 | 核对状态 |');
    lines.push('| --- | --- | --- | --- | ---: | --- | --- |');
    for (const row of matchedRows) {
      lines.push(
        `| ${mdCell(row.供应商)} | ${mdCell(row.采购单号)} | ${mdCell(row.送货单号)} | ${mdCell(row.发票号)} | ${row.发票金额} | ${mdCell(row.匹配方式)} | ${row.核对状态} |`,
      );
    }
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('由 `dsh-supplier-reconciler` 在本机生成。差异结论需由企业财务/采购人员复核后确认。');
  lines.push('');
  return lines.join('\n');
}

export function exportRun(dataDir, run, outDir) {
  const target = ensureDir(outDir ? path.resolve(outDir) : path.join(dataDir || '.', 'exports', run.id));
  const base = safeFileStem(`供应商对账-${run.id}`, 'recon');
  const exceptionRows = buildExceptionRows(run);
  const matchedRows = buildMatchedRows(run);

  const exceptionCsv = path.join(target, `差异清单-${base}.csv`);
  const matchedCsv = path.join(target, `已匹配清单-${base}.csv`);
  const reportFile = path.join(target, `对账报告-${base}.md`);

  const exceptionHeaders = ['差异ID', '供应商', '采购单号', '送货单号', '发票号', '差异类型', '字段', '采购值', '送货值', '发票值', '差异说明', '匹配方式', '置信度', '人工结论', '备注'];
  const matchedHeaders = ['供应商', '采购单号', '送货单号', '发票号', '采购金额', '送货金额', '发票金额', '匹配方式', '置信度', '核对状态', '核对时间'];

  fs.writeFileSync(exceptionCsv, toCsv(exceptionHeaders, exceptionRows), 'utf8');
  fs.writeFileSync(matchedCsv, toCsv(matchedHeaders, matchedRows), 'utf8');
  const markdown = runMarkdown(run);
  fs.writeFileSync(reportFile, markdown, 'utf8');

  return {
    runId: run.id,
    files: { exceptionCsv, matchedCsv, report: reportFile },
    counts: { exceptions: exceptionRows.length, matched: matchedRows.length },
    bytes: {
      exceptionCsv: Buffer.byteLength(toCsv(exceptionHeaders, exceptionRows)),
      matchedCsv: Buffer.byteLength(toCsv(matchedHeaders, matchedRows)),
      report: Buffer.byteLength(markdown),
    },
  };
}
