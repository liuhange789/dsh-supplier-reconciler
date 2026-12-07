import { dateDiffDays, normalizeDocNo, round, sameSupplier } from './util.js';

function absDiff(a, b) {
  return Math.abs(Number(a) - Number(b));
}

export function withinTolerance(a, b, tolerance = {}) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const diff = absDiff(a, b);
  const absLimit = Number(tolerance.amountAbs ?? tolerance.abs ?? 0);
  const percentLimit = (Number(tolerance.amountPercent ?? tolerance.percent ?? 0) / 100) * Math.max(Math.abs(a), Math.abs(b));
  return diff <= Math.max(absLimit, percentLimit) + 1e-9;
}

function quantityWithin(a, b, tolerance) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const diff = absDiff(a, b);
  const absLimit = Number(tolerance.quantityAbs ?? tolerance.abs ?? 0);
  const percentLimit = (Number(tolerance.quantityPercent ?? tolerance.percent ?? 0) / 100) * Math.max(Math.abs(a), Math.abs(b));
  return diff <= Math.max(absLimit, percentLimit) + 1e-9;
}

function dateWithin(a, b, days) {
  const diff = dateDiffDays(a, b);
  return diff !== null && Math.abs(diff) <= days;
}

function amountDiffInfo(a, b) {
  const diff = round(absDiff(a, b), 2);
  const base = Math.max(Math.abs(Number(a)), Math.abs(Number(b)), 1);
  return { diff, percent: round((diff / base) * 100, 2) };
}

function markDuplicates(records) {
  const groups = new Map();
  for (const record of records) {
    if (!record.docNoKey) continue;
    if (!groups.has(record.docNoKey)) groups.set(record.docNoKey, []);
    groups.get(record.docNoKey).push(record);
  }
  for (const record of records) {
    const peers = groups.get(record.docNoKey) || [];
    if (peers.length > 1) {
      record.duplicate = true;
      record.duplicateCount = peers.length;
    }
  }
}

function sortByCloseness(po, records) {
  return [...records].sort((a, b) => {
    const scoreA = (sameSupplier(po.supplier, a.supplier) ? 100 : 0) + (withinTolerance(po.amount, a.amount, { amountAbs: 0.01, amountPercent: 5 }) ? 10 : 0);
    const scoreB = (sameSupplier(po.supplier, b.supplier) ? 100 : 0) + (withinTolerance(po.amount, b.amount, { amountAbs: 0.01, amountPercent: 5 }) ? 10 : 0);
    return scoreB - scoreA;
  });
}

export function scorePair(reference, candidate, config, kind = 'delivery') {
  const weights = config.match.weights;
  let score = 0;
  let supplierMatched = false;
  if (reference.supplier && candidate.supplier) {
    if (!sameSupplier(reference.supplier, candidate.supplier)) return null;
    supplierMatched = true;
    score += weights.supplier;
  } else if (reference.supplier || candidate.supplier) {
    score += weights.supplier * 0.3;
  }
  if (reference.amount !== null && candidate.amount !== null) {
    if (withinTolerance(reference.amount, candidate.amount, config.match)) score += weights.amount;
    else {
      const diff = amountDiffInfo(reference.amount, candidate.amount);
      if (diff.percent <= 5) score += weights.amount * 0.5;
    }
  }
  const refDate = reference.deliveryDate || reference.date;
  if (refDate && candidate.date) {
    if (dateWithin(refDate, candidate.date, config.match.dateWindowDays)) score += weights.date;
  }
  if (kind === 'delivery' && reference.quantity !== null && candidate.quantity !== null) {
    if (quantityWithin(reference.quantity, candidate.quantity, config.match)) score += weights.quantity;
  }
  return {
    score: round(score, 1),
    supplierMatched,
    accepted: score >= config.match.threshold && (supplierMatched || !reference.supplier || !candidate.supplier),
  };
}

function makeGroup(po, delivery, invoice, meta) {
  return {
    id: `G-${po?.id || delivery?.id || invoice?.id || 'X'}`,
    po: po || null,
    delivery: delivery || null,
    invoice: invoice || null,
    match: { poDelivery: null, invoice: null, ...meta.match },
    confidence: meta.confidence ?? 100,
    exceptions: [],
    status: 'matched',
    checked: false,
    checkedAt: null,
    decisions: [],
  };
}

function addException(group, payload) {
  const id = `${group.id}-E${group.exceptions.length + 1}`;
  group.exceptions.push({ id, groupId: group.id, ...payload });
}

function classifyGroup(group, config) {
  const { po, delivery, invoice } = group;
  if (!po) addException(group, { type: 'missing_po', severity: 'warn', message: '找不到对应的采购订单' });
  if (!delivery) addException(group, { type: 'missing_delivery', severity: 'warn', message: '有订单/发票但没有对应的送货单' });
  if (!invoice) addException(group, { type: 'missing_invoice', severity: 'error', message: '已送货/已下单但没有对应发票' });

  const suppliers = [po?.supplier, delivery?.supplier, invoice?.supplier].filter(Boolean);
  if (suppliers.length >= 2 && !suppliers.every((name) => sameSupplier(name, suppliers[0]))) {
    addException(group, {
      type: 'supplier_mismatch',
      severity: 'error',
      message: '供应商名称不一致',
      values: { po: po?.supplier || '', delivery: delivery?.supplier || '', invoice: invoice?.supplier || '' },
    });
  }

  const amountPairs = [];
  if (invoice?.amount !== null && invoice?.amount !== undefined && delivery?.amount !== null && delivery?.amount !== undefined) {
    amountPairs.push(['发票 vs 送货单', '送货单', delivery.amount, '发票', invoice.amount]);
  }
  if (invoice?.amount !== null && invoice?.amount !== undefined && po?.amount !== null && po?.amount !== undefined) {
    amountPairs.push(['发票 vs 采购单', '采购单', po.amount, '发票', invoice.amount]);
  }
  if (!invoice && delivery?.amount !== null && delivery?.amount !== undefined && po?.amount !== null && po?.amount !== undefined) {
    amountPairs.push(['送货单 vs 采购单', '采购单', po.amount, '送货单', delivery.amount]);
  }
  for (const [field, leftLabel, leftValue, rightLabel, rightValue] of amountPairs) {
    if (withinTolerance(leftValue, rightValue, config.exception)) continue;
    const diff = amountDiffInfo(leftValue, rightValue);
    addException(group, {
      type: 'amount_mismatch',
      severity: 'error',
      field,
      message: `${field}金额差异 ${diff.diff}（${diff.percent}%）`,
      leftLabel,
      leftValue: round(leftValue, 2),
      rightLabel,
      rightValue: round(rightValue, 2),
      diff: diff.diff,
      diffPercent: diff.percent,
    });
  }

  if (delivery?.quantity !== null && delivery?.quantity !== undefined && po?.quantity !== null && po?.quantity !== undefined && !quantityWithin(delivery.quantity, po.quantity, config.exception)) {
    addException(group, {
      type: 'quantity_mismatch',
      severity: 'error',
      field: '送货单 vs 采购单',
      message: `送货数量 ${delivery.quantity} 与采购数量 ${po.quantity} 不一致`,
      leftLabel: '采购单',
      leftValue: po.quantity,
      rightLabel: '送货单',
      rightValue: delivery.quantity,
      diff: round(absDiff(po.quantity, delivery.quantity), 3),
    });
  }

  if (invoice?.date && delivery?.date) {
    const days = dateDiffDays(invoice.date, delivery.date);
    if (days !== null && days > config.rules.invoiceDelayDays) {
      addException(group, {
        type: 'date_delay',
        severity: 'warn',
        field: '开票 vs 送货',
        message: `发票晚于送货 ${days} 天（阈值 ${config.rules.invoiceDelayDays} 天）`,
        days,
      });
    }
  }
  if (delivery?.date) {
    const referenceDate = po?.dueDate || po?.date;
    if (referenceDate) {
      const days = dateDiffDays(delivery.date, referenceDate);
      if (days !== null && days > config.rules.deliveryDelayDays) {
        addException(group, {
          type: 'date_delay',
          severity: 'warn',
          field: '送货 vs 订单',
          message: `送货晚于订单日期/交期 ${days} 天（阈值 ${config.rules.deliveryDelayDays} 天）`,
          days,
        });
      }
    }
  }

  const duplicateRecords = [po, delivery, invoice].filter((record) => record?.duplicate);
  if (duplicateRecords.length) {
    addException(group, {
      type: 'duplicate_doc',
      severity: 'warn',
      message: `单号重复：${duplicateRecords.map((record) => record.docNo).filter(Boolean).join('、')}`,
      duplicateCount: Math.max(...duplicateRecords.map((record) => record.duplicateCount || 2)),
    });
  }

  group.status = group.exceptions.length ? 'exception' : 'matched';
  if (group.status === 'exception') group.confidence = Math.min(group.confidence, 80);
  return group;
}

export function reconcile(datasets, config) {
  const pos = (datasets.po || []).map((row) => ({ ...row }));
  const deliveries = (datasets.delivery || []).map((row) => ({ ...row }));
  const invoices = (datasets.invoice || []).map((row) => ({ ...row }));
  markDuplicates(pos);
  markDuplicates(deliveries);
  markDuplicates(invoices);

  const usedDelivery = new Set();
  const usedInvoice = new Set();
  const groups = [];

  // 1) 按单号精确匹配送货单
  for (const po of pos) {
    const candidates = deliveries.filter(
      (delivery) =>
        !usedDelivery.has(delivery.id) &&
        ((delivery.poRefKey && delivery.poRefKey === po.docNoKey) || (!delivery.poRefKey && delivery.docNoKey && delivery.docNoKey === po.docNoKey)),
    );
    if (!candidates.length) continue;
    const chosen = sortByCloseness(po, candidates)[0];
    usedDelivery.add(chosen.id);
    groups.push(makeGroup(po, chosen, null, { match: { poDelivery: 'exact' }, confidence: 100 }));
  }

  // 2) 单号缺失时按供应商+金额+日期+数量模糊匹配（一对一）
  const fuzzyPairs = [];
  for (const po of pos) {
    for (const delivery of deliveries) {
      if (usedDelivery.has(delivery.id)) continue;
      const scored = scorePair(po, delivery, config, 'delivery');
      if (scored?.accepted) fuzzyPairs.push({ po, delivery, score: scored.score });
    }
  }
  fuzzyPairs.sort((a, b) => b.score - a.score);
  const usedPo = new Set(groups.filter((group) => group.po).map((group) => group.po.id));
  for (const pair of fuzzyPairs) {
    if (usedPo.has(pair.po.id) || usedDelivery.has(pair.delivery.id)) continue;
    usedPo.add(pair.po.id);
    usedDelivery.add(pair.delivery.id);
    groups.push(makeGroup(pair.po, pair.delivery, null, { match: { poDelivery: 'fuzzy' }, confidence: pair.score }));
  }
  // 没有送货单的采购订单也建立对账单元
  for (const po of pos) {
    if (!usedPo.has(po.id)) groups.push(makeGroup(po, null, null, { match: { poDelivery: null }, confidence: 100 }));
  }

  // 3) 发票先按采购单号精确匹配
  for (const group of groups) {
    if (!group.po) continue;
    const candidates = invoices.filter(
      (invoice) =>
        !usedInvoice.has(invoice.id) &&
        ((invoice.poRefKey && invoice.poRefKey === group.po.docNoKey) || (!invoice.poRefKey && invoice.docNoKey === group.po.docNoKey)),
    );
    if (!candidates.length) continue;
    const chosen = sortByCloseness(group.po, candidates)[0];
    usedInvoice.add(chosen.id);
    group.invoice = chosen;
    group.match.invoice = 'exact';
  }

  // 4) 发票按供应商+金额+日期模糊匹配
  const invoicePairs = [];
  for (const group of groups) {
    if (group.invoice) continue;
    const reference = {
      supplier: group.po?.supplier || group.delivery?.supplier,
      amount: group.delivery?.amount ?? group.po?.amount,
      date: group.delivery?.date || group.po?.date,
      deliveryDate: group.delivery?.date,
      quantity: null,
    };
    for (const invoice of invoices) {
      if (usedInvoice.has(invoice.id)) continue;
      const scored = scorePair(reference, invoice, config, 'invoice');
      if (scored?.accepted) invoicePairs.push({ group, invoice, score: scored.score });
    }
  }
  invoicePairs.sort((a, b) => b.score - a.score);
  const groupsWithInvoice = new Set();
  for (const pair of invoicePairs) {
    if (groupsWithInvoice.has(pair.group.id) || pair.group.invoice || usedInvoice.has(pair.invoice.id)) continue;
    pair.group.invoice = pair.invoice;
    pair.group.match.invoice = 'fuzzy';
    pair.group.confidence = Math.min(pair.group.confidence, pair.score);
    usedInvoice.add(pair.invoice.id);
    groupsWithInvoice.add(pair.group.id);
  }

  // 5) 剩余送货单：尝试配剩余发票；否则单独成组
  for (const delivery of deliveries) {
    if (usedDelivery.has(delivery.id)) continue;
    usedDelivery.add(delivery.id);
    let invoice = null;
    const exact = invoices.find(
      (candidate) =>
        !usedInvoice.has(candidate.id) &&
        ((candidate.poRefKey && (candidate.poRefKey === delivery.poRefKey || candidate.poRefKey === delivery.docNoKey)) ||
          (!candidate.poRefKey && candidate.docNoKey && candidate.docNoKey === delivery.docNoKey)),
    );
    if (exact) {
      invoice = exact;
      usedInvoice.add(exact.id);
    } else {
      let best = null;
      for (const candidate of invoices) {
        if (usedInvoice.has(candidate.id)) continue;
        const scored = scorePair(
          { supplier: delivery.supplier, amount: delivery.amount, date: delivery.date, deliveryDate: delivery.date, quantity: null },
          candidate,
          config,
          'invoice',
        );
        if (scored?.accepted && (!best || scored.score > best.score)) best = { invoice: candidate, score: scored.score };
      }
      if (best) {
        invoice = best.invoice;
        usedInvoice.add(best.invoice.id);
      }
    }
    groups.push(makeGroup(null, delivery, invoice, { match: { poDelivery: null, invoice: invoice ? 'exact' : null }, confidence: invoice ? 90 : 100 }));
  }

  // 6) 剩余发票：单独成组
  for (const invoice of invoices) {
    if (usedInvoice.has(invoice.id)) continue;
    groups.push(makeGroup(null, null, invoice, { match: { poDelivery: null, invoice: null }, confidence: 100 }));
  }

  const classified = groups.map((group) => classifyGroup(group, config));
  const exceptions = classified.flatMap((group) => group.exceptions);
  const matchedGroups = classified.filter((group) => group.status === 'matched');
  const exceptionGroups = classified.filter((group) => group.status === 'exception');

  return {
    groups: classified,
    matchedGroups,
    exceptionGroups,
    exceptions,
    stats: {
      poRows: pos.length,
      deliveryRows: deliveries.length,
      invoiceRows: invoices.length,
      groups: classified.length,
      matchedGroups: matchedGroups.length,
      exceptionGroups: exceptionGroups.length,
      exceptionItems: exceptions.length,
      checkedGroups: classified.filter((group) => group.checked).length,
      amounts: {
        po: round(pos.reduce((sum, row) => sum + (row.amount || 0), 0), 2),
        delivery: round(deliveries.reduce((sum, row) => sum + (row.amount || 0), 0), 2),
        invoice: round(invoices.reduce((sum, row) => sum + (row.amount || 0), 0), 2),
      },
    },
  };
}

export { quantityWithin, dateWithin, amountDiffInfo };
