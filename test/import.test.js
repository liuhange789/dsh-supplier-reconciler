import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { readDatasetFile, rowsToRecords } from '../lib/import.js';
import { parseAmount, parseDelimited, parseQuantity, supplierKey, normalizeDocNo, normalizeDate } from '../lib/util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(here, 'fixtures', name);

test('CSV 解析支持引号、逗号金额与 BOM', () => {
  const text = `\uFEFF单号,供应商,金额\nD1,"宁波, 恒力",\"12,000.00\"\n`;
  const rows = parseDelimited(text, ',');
  assert.deepEqual(rows[0], ['单号', '供应商', '金额']);
  assert.equal(rows[1][1], '宁波, 恒力');
  assert.equal(rows[1][2], '12,000.00');
});

test('金额/数量/日期/单号/供应商归一化', () => {
  assert.equal(parseAmount('¥12,000.50 元'), 12000.5);
  assert.equal(parseAmount('(300.00)'), -300);
  assert.equal(parseQuantity('1,200 件'), 1200);
  assert.equal(normalizeDate('2026/11/5'), '2026-11-05');
  assert.equal(normalizeDate('2026年11月5日'), '2026-11-05');
  assert.equal(normalizeDocNo('po-2026-001'), 'PO2026001');
  assert.equal(supplierKey('宁波恒力机械有限公司'), '宁波恒力机械');
  assert.equal(supplierKey('宁波恒力机械'), '宁波恒力机械');
});

test('送货单导入识别采购单号列为 poRef 而不是 docNo', async () => {
  const dataset = await readDatasetFile(fixture('delivery.csv'), 'delivery', DEFAULT_CONFIG);
  assert.equal(dataset.rowCount, 5);
  assert.equal(dataset.records[0].docNo, 'DN-001');
  assert.equal(dataset.records[0].poRef, 'PO-2026-001');
  assert.equal(dataset.records[2].docNo, 'DN-003');
  assert.equal(dataset.records[2].poRef, '');
  assert.equal(dataset.records[0].amount, 12000);
  assert.equal(dataset.records[0].date, '2026-11-05');
});

test('采购订单与发票导入列名识别正确', async () => {
  const po = await readDatasetFile(fixture('po.csv'), 'po', DEFAULT_CONFIG);
  assert.equal(po.rowCount, 5);
  assert.equal(po.records[0].docNo, 'PO-2026-001');
  assert.equal(po.records[0].supplierNorm, '宁波恒力机械');
  const invoice = await readDatasetFile(fixture('invoice.csv'), 'invoice', DEFAULT_CONFIG);
  assert.equal(invoice.rowCount, 6);
  assert.equal(invoice.records[0].docNo, 'INV-001');
  assert.equal(invoice.records[0].poRef, 'PO-2026-001');
});

test('JSON 二维数组导入', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-json-'));
  const file = path.join(dir, 'po.json');
  fs.writeFileSync(
    file,
    JSON.stringify([
      ['采购单号', '供应商', '金额', '日期'],
      ['PO-1', '甲公司', 100, '2026-11-01'],
    ]),
  );
  const dataset = await readDatasetFile(file, 'po', DEFAULT_CONFIG);
  assert.equal(dataset.rowCount, 1);
  assert.equal(dataset.records[0].amount, 100);
});

test('文本中没有可识别表头时给出明确错误', () => {
  assert.throws(() => rowsToRecords([['随便', '写点'], ['a', 'b']], 'po', DEFAULT_CONFIG), /未找到表头/);
});

test('XLSX 导入真实读取第一个工作表', async () => {
  const XLSX = (await import('xlsx')).default || (await import('xlsx'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-xlsx-'));
  const file = path.join(dir, 'po.xlsx');
  const sheet = XLSX.utils.aoa_to_sheet([
    ['采购单号', '供应商', '金额', '数量', '日期'],
    ['PO-X-1', '丙公司', 1234.56, 12, '2026-11-02'],
  ]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, '订单');
  XLSX.writeFile(book, file);
  const dataset = await readDatasetFile(file, 'po', DEFAULT_CONFIG);
  assert.equal(dataset.rowCount, 1);
  assert.equal(dataset.sheetName, '订单');
  assert.equal(dataset.records[0].docNo, 'PO-X-1');
  assert.equal(dataset.records[0].amount, 1234.56);
  assert.equal(dataset.records[0].date, '2026-11-02');
});

test('TSV 自动识别分隔符', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recon-tsv-'));
  const file = path.join(dir, 'po.tsv');
  fs.writeFileSync(file, '采购单号\t供应商\t金额\nPO-9\t乙公司\t99\n');
  const dataset = await readDatasetFile(file, 'po', DEFAULT_CONFIG);
  assert.equal(dataset.records[0].docNo, 'PO-9');
  assert.equal(dataset.records[0].amount, 99);
});
