import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { readDatasetFile } from '../lib/import.js';
import { reconcile } from '../lib/matcher.js';
import { normalizeDocNo, supplierKey } from '../lib/util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(here, 'fixtures', name);

let recSeq = 0;
function rec(kind, { docNo = '', poRef = '', supplier = '宁波恒力机械有限公司', amount = 1000, quantity = 10, date = '2026-11-01', dueDate = '' } = {}) {
  recSeq += 1;
  return {
    id: `${kind}-${docNo}-${poRef}-${amount}-${recSeq}`,
    kind,
    docNo,
    docNoKey: normalizeDocNo(docNo),
    poRef,
    poRefKey: normalizeDocNo(poRef),
    supplier,
    supplierNorm: supplierKey(supplier),
    amount,
    quantity,
    date,
    dueDate,
    item: '',
    raw: {},
  };
}

function findGroup(result, poNo) {
  return result.groups.find((group) => group.po?.docNo === poNo);
}

test('三方单号一致时精确匹配并自动通过', () => {
  const result = reconcile(
    {
      po: [rec('po', { docNo: 'PO-1' })],
      delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1', date: '2026-11-03' })],
      invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1', date: '2026-11-10' })],
    },
    DEFAULT_CONFIG,
  );
  assert.equal(result.stats.groups, 1);
  assert.equal(result.stats.matchedGroups, 1);
  assert.equal(result.stats.exceptionGroups, 0);
  assert.equal(result.groups[0].match.poDelivery, 'exact');
  assert.equal(result.groups[0].match.invoice, 'exact');
});

test('单号缺失时按供应商+金额+日期+数量模糊匹配', () => {
  const result = reconcile(
    {
      po: [rec('po', { docNo: 'PO-1', date: '2026-11-01' })],
      delivery: [rec('delivery', { docNo: 'DN-1', date: '2026-11-05' })],
      invoice: [rec('invoice', { docNo: 'INV-1', date: '2026-11-12' })],
    },
    DEFAULT_CONFIG,
  );
  assert.equal(result.stats.matchedGroups, 1);
  assert.equal(result.groups[0].match.poDelivery, 'fuzzy');
  assert.equal(result.groups[0].match.invoice, 'fuzzy');
  assert.ok(result.groups[0].confidence >= DEFAULT_CONFIG.match.threshold);
});

test('漏发票、漏送货单、无采购订单分别归类', () => {
  const missingInvoice = reconcile(
    {
      po: [rec('po', { docNo: 'PO-1' })],
      delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1' })],
      invoice: [],
    },
    DEFAULT_CONFIG,
  );
  assert.ok(missingInvoice.groups[0].exceptions.some((item) => item.type === 'missing_invoice'));

  const missingDelivery = reconcile(
    {
      po: [rec('po', { docNo: 'PO-1' })],
      delivery: [],
      invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1' })],
    },
    DEFAULT_CONFIG,
  );
  assert.ok(missingDelivery.groups[0].exceptions.some((item) => item.type === 'missing_delivery'));

  const missingPo = reconcile(
    { po: [], delivery: [rec('delivery', { docNo: 'DN-1' })], invoice: [] },
    DEFAULT_CONFIG,
  );
  assert.ok(missingPo.groups[0].exceptions.some((item) => item.type === 'missing_po'));
  assert.ok(missingPo.groups[0].exceptions.some((item) => item.type === 'missing_invoice'));
});

test('金额差异按分容差判断', () => {
  const base = {
    po: [rec('po', { docNo: 'PO-1', amount: 1000 })],
    delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1', amount: 1000 })],
  };
  const ok = reconcile({ ...base, invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1', amount: 1000.01 })] }, DEFAULT_CONFIG);
  assert.equal(ok.stats.exceptionGroups, 0);
  const bad = reconcile({ ...base, invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1', amount: 1000.02 })] }, DEFAULT_CONFIG);
  assert.ok(bad.groups[0].exceptions.some((item) => item.type === 'amount_mismatch' && item.diff === 0.02));
});

test('数量差异按 0.001 容差判断', () => {
  const base = {
    po: [rec('po', { docNo: 'PO-1', quantity: 100 })],
    delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1', quantity: 100 })],
    invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1', quantity: 100 })],
  };
  const ok = reconcile({ ...base, delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1', quantity: 100.001 })] }, DEFAULT_CONFIG);
  assert.equal(ok.stats.exceptionGroups, 0);
  const bad = reconcile({ ...base, delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1', quantity: 100.002 })] }, DEFAULT_CONFIG);
  assert.ok(bad.groups[0].exceptions.some((item) => item.type === 'quantity_mismatch'));
});

test('日期延迟阈值边界：15 天放行，16 天标记', () => {
  const base = {
    po: [rec('po', { docNo: 'PO-1', date: '2026-11-01' })],
    delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1', date: '2026-11-01' })],
  };
  const ok = reconcile({ ...base, invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1', date: '2026-11-16' })] }, DEFAULT_CONFIG);
  assert.equal(ok.stats.exceptionGroups, 0);
  const bad = reconcile({ ...base, invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1', date: '2026-11-17' })] }, DEFAULT_CONFIG);
  assert.ok(bad.groups[0].exceptions.some((item) => item.type === 'date_delay' && item.days === 16));
});

test('模糊匹配保持一对一，不会把一张送货单分给两个订单', () => {
  const result = reconcile(
    {
      po: [
        rec('po', { docNo: 'PO-1', amount: 1000, date: '2026-11-01' }),
        rec('po', { docNo: 'PO-2', amount: 1010, date: '2026-11-01' }),
      ],
      delivery: [rec('delivery', { docNo: 'DN-1', amount: 1000, date: '2026-11-03' })],
      invoice: [],
    },
    DEFAULT_CONFIG,
  );
  const withDelivery = result.groups.filter((group) => group.delivery);
  assert.equal(withDelivery.length, 1);
  assert.equal(result.groups.filter((group) => group.po && !group.delivery).length, 1);
});

test('单号匹配后供应商不一致会标记 supplier_mismatch', () => {
  const result = reconcile(
    {
      po: [rec('po', { docNo: 'PO-1', supplier: '宁波恒力机械有限公司' })],
      delivery: [rec('delivery', { docNo: 'DN-1', poRef: 'PO-1', supplier: '苏州精工五金厂' })],
      invoice: [rec('invoice', { docNo: 'INV-1', poRef: 'PO-1', supplier: '宁波恒力机械有限公司' })],
    },
    DEFAULT_CONFIG,
  );
  assert.ok(result.groups[0].exceptions.some((item) => item.type === 'supplier_mismatch'));
});

test('重复单号会标记 duplicate_doc', () => {
  const result = reconcile(
    {
      po: [rec('po', { docNo: 'PO-1' })],
      delivery: [
        rec('delivery', { docNo: 'DN-1', poRef: 'PO-1' }),
        rec('delivery', { docNo: 'DN-1', poRef: '' }),
      ],
      invoice: [],
    },
    DEFAULT_CONFIG,
  );
  assert.ok(result.exceptions.some((item) => item.type === 'duplicate_doc'));
});

test('完整三方样例：自动通过、金额、数量、日期与漏单都被识别', async () => {
  const po = await readDatasetFile(fixture('po.csv'), 'po', DEFAULT_CONFIG);
  const delivery = await readDatasetFile(fixture('delivery.csv'), 'delivery', DEFAULT_CONFIG);
  const invoice = await readDatasetFile(fixture('invoice.csv'), 'invoice', DEFAULT_CONFIG);
  const result = reconcile({ po: po.records, delivery: delivery.records, invoice: invoice.records }, DEFAULT_CONFIG);

  assert.equal(result.stats.poRows, 5);
  assert.equal(result.stats.deliveryRows, 5);
  assert.equal(result.stats.invoiceRows, 6);
  assert.equal(result.stats.groups, 7);
  assert.equal(result.stats.matchedGroups, 1);

  const po1 = findGroup(result, 'PO-2026-001');
  assert.ok(po1.exceptions.some((item) => item.type === 'date_delay' && item.days === 30));

  const po2 = findGroup(result, 'PO-2026-002');
  assert.equal(po2.status, 'matched');
  assert.equal(po2.invoice.docNo, 'INV-002');
  assert.equal(po2.match.invoice, 'fuzzy');

  const po3 = findGroup(result, 'PO-2026-003');
  assert.equal(po3.match.poDelivery, 'fuzzy');
  assert.ok(po3.exceptions.some((item) => item.type === 'amount_mismatch'));

  const po4 = findGroup(result, 'PO-2026-004');
  assert.ok(po4.exceptions.some((item) => item.type === 'quantity_mismatch'));

  const po5 = findGroup(result, 'PO-2026-005');
  assert.ok(po5.exceptions.some((item) => item.type === 'missing_delivery'));

  const unplanned = result.groups.filter((group) => !group.po);
  assert.equal(unplanned.length, 2);
  assert.ok(unplanned.some((group) => group.delivery?.docNo === 'DN-005'));
  assert.ok(unplanned.some((group) => group.invoice?.docNo === 'INV-005'));
  assert.ok(result.stats.exceptionItems >= 8);
});
