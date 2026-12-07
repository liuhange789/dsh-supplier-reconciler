import path from 'node:path';
import { deepMerge, ensureDir, readJson, resolveDataDir, writeJsonAtomic } from './util.js';

export const DEFAULT_CONFIG = {
  fieldAliases: {
    docNo: ['单号', '单据号', '单据编号', '编号', '订单号', '采购单号', '采购订单号', '送货单号', '送单号', '发票号', '发票号码', '合同号'],
    poRef: ['采购单号', '采购订单号', '订单号', 'PO号', 'PO', '关联单号', '关联采购单', '合同号', '原订单号'],
    supplier: ['供应商', '供应商名称', '供方', '供货单位', '厂商', '单位', '客户名称'],
    amount: ['金额', '含税金额', '价税合计', '开票金额', '发票金额', '总额', '合计', '金额合计'],
    date: ['日期', '单据日期', '订单日期', '采购日期', '送货日期', '到货日期', '开票日期', '发票日期'],
    quantity: ['数量', '件数', '数量合计', 'qty', 'QTY', 'Qty'],
    item: ['品名', '物料', '物料名称', '产品', '产品名称', '货物名称', '商品名称'],
    dueDate: ['交期', '要求到货日期', '预计到货日期', '约定交期', '到货期限'],
  },
  match: {
    amountPercent: 1,
    amountAbs: 0.01,
    dateWindowDays: 15,
    quantityPercent: 2,
    threshold: 60,
    weights: { supplier: 40, amount: 30, date: 20, quantity: 10 },
  },
  exception: {
    amountPercent: 0,
    amountAbs: 0.01,
    quantityPercent: 0,
    quantityAbs: 0.001,
  },
  rules: {
    invoiceDelayDays: 15,
    deliveryDelayDays: 7,
  },
};

export function configPath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'config.json');
}

export function loadConfig(dataDir) {
  const raw = readJson(configPath(dataDir), {});
  return deepMerge(DEFAULT_CONFIG, raw && typeof raw === 'object' ? raw : {});
}

export function saveConfig(dataDir, patch) {
  const dir = resolveDataDir(dataDir);
  ensureDir(dir);
  const merged = deepMerge(loadConfig(dir), patch || {});
  writeJsonAtomic(path.join(dir, 'config.json'), merged);
  return merged;
}
