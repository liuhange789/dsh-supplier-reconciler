import fs from 'node:fs';
import path from 'node:path';
import {
  detectDelimiter,
  hashId,
  normalizeDate,
  normalizeDocNo,
  nowIso,
  parseAmount,
  parseDelimited,
  parseQuantity,
  supplierKey,
} from './util.js';

const KIND_DOC_ALIASES = {
  po: ['采购单号', '采购订单号', '订单号', '采购订单', '单号', '合同号', '编号'],
  delivery: ['送货单号', '送单号', '送货单', '单号', '单据号', '编号'],
  invoice: ['发票号', '发票号码', '发票编号', '发票代码', '单号', '编号'],
};
const KIND_POREF_ALIASES = {
  po: ['关联单号', '原订单号'],
  delivery: ['采购单号', '采购订单号', '订单号', 'PO号', 'PO', '关联单号', '合同号'],
  invoice: ['采购单号', '采购订单号', '订单号', 'PO号', 'PO', '关联单号', '合同号'],
};

export const SUPPORTED_EXTENSIONS = ['.csv', '.tsv', '.txt', '.json', '.xlsx', '.xls'];

function normalizeHeader(value) {
  return String(value ?? '')
    .replace(/[（(].*?[）)]/g, '')
    .replace(/[\s_\-/\\]/g, '')
    .trim();
}

function headerMatches(header, alias) {
  const left = normalizeHeader(header);
  const right = normalizeHeader(alias);
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

function mapHeaderToField(header, kind, config, used) {
  const h = normalizeHeader(header);
  if (!h) return null;
  const docAliases = [...(KIND_DOC_ALIASES[kind] || []), ...(config.fieldAliases.docNo || [])];
  const refAliases = [...(KIND_POREF_ALIASES[kind] || []), ...(config.fieldAliases.poRef || [])];
  const isRefHeader = kind !== 'po' && /采购|订单|合同|关联|PO/i.test(h) && !/送货/.test(h);
  const tryDoc = () => {
    if (!used.has('docNo') && docAliases.some((alias) => headerMatches(h, alias))) return 'docNo';
    return null;
  };
  const tryRef = () => {
    if (!used.has('poRef') && refAliases.some((alias) => headerMatches(h, alias))) return 'poRef';
    return null;
  };
  if (isRefHeader) {
    const ref = tryRef();
    if (ref) return ref;
    const doc = tryDoc();
    if (doc) return doc;
  } else {
    const doc = tryDoc();
    if (doc) return doc;
    const ref = tryRef();
    if (ref) return ref;
  }
  for (const field of ['supplier', 'amount', 'date', 'quantity', 'item', 'dueDate']) {
    const aliases = config.fieldAliases[field] || [];
    if (!used.has(field) && aliases.some((alias) => headerMatches(h, alias))) return field;
  }
  return null;
}

function mapHeaders(headerRow, kind, config) {
  const columns = {};
  const used = new Set();
  headerRow.forEach((header, index) => {
    const field = mapHeaderToField(header, kind, config, used);
    if (field && columns[field] === undefined) {
      columns[field] = index;
      used.add(field);
    }
  });
  return columns;
}

function findHeaderRow(rows, kind, config) {
  const limit = Math.min(rows.length, 20);
  let best = null;
  for (let i = 0; i < limit; i += 1) {
    const columns = mapHeaders(rows[i], kind, config);
    const score = Object.keys(columns).length;
    if (!best || score > best.score) best = { index: i, columns, score };
  }
  return best && best.score >= 2 ? best : null;
}

function cell(row, columns, field) {
  const index = columns[field];
  return index === undefined ? '' : row[index];
}

export function rowsToRecords(rows, kind, config) {
  if (!Array.isArray(rows) || rows.length === 0) return { records: [], skipped: 0, headerRow: -1 };
  const header = findHeaderRow(rows, kind, config);
  if (!header) {
    const err = new Error('未找到表头：至少需要能识别出单号与供应商/金额等两列');
    err.code = 'E_HEADER_NOT_FOUND';
    throw err;
  }
  const records = [];
  let skipped = 0;
  for (let i = header.index + 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || row.every((value) => String(value ?? '').trim() === '')) {
      skipped += 1;
      continue;
    }
    const docNo = String(cell(row, header.columns, 'docNo') ?? '').trim();
    const poRef = String(cell(row, header.columns, 'poRef') ?? '').trim();
    const supplier = String(cell(row, header.columns, 'supplier') ?? '').trim();
    const amount = parseAmount(cell(row, header.columns, 'amount'));
    const quantity = parseQuantity(cell(row, header.columns, 'quantity'));
    const date = normalizeDate(cell(row, header.columns, 'date'));
    const dueDate = normalizeDate(cell(row, header.columns, 'dueDate'));
    const item = String(cell(row, header.columns, 'item') ?? '').trim();
    if (!docNo && !poRef && !supplier && amount === null && quantity === null) {
      skipped += 1;
      continue;
    }
    const raw = {};
    Object.entries(header.columns).forEach(([field, index]) => {
      raw[field] = row[index];
    });
    const signature = [kind, docNo, poRef, supplier, amount, date, quantity, item, i].join('|');
    records.push({
      id: `${kind}-${hashId(signature)}`,
      kind,
      rowIndex: i + 1,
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
      item,
      raw,
    });
  }
  return { records, skipped, headerRow: header.index, columns: header.columns };
}

function readJsonRows(text) {
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed)) {
    if (parsed.length && Array.isArray(parsed[0])) return parsed;
    if (parsed.length && typeof parsed[0] === 'object') {
      const headers = [...new Set(parsed.flatMap((row) => Object.keys(row)))];
      return [headers, ...parsed.map((row) => headers.map((header) => row[header] ?? ''))];
    }
  }
  if (parsed && Array.isArray(parsed.rows)) return readJsonRows(JSON.stringify(parsed.rows));
  throw new Error('JSON 必须是对象数组、二维数组，或 {"rows": [...]}');
}

async function readXlsx(file) {
  let XLSX;
  try {
    const lib = await import('xlsx');
    XLSX = lib.default || lib;
  } catch {
    const err = new Error('未安装 xlsx 依赖，无法读取 Excel；请另存为 CSV 或重新安装插件');
    err.code = 'E_XLSX_MISSING';
    throw err;
  }
  const workbook = XLSX.read(fs.readFileSync(file), { type: 'buffer', cellDates: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error('Excel 没有工作表');
  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '', blankrows: false });
  return { rows, sheetName };
}

export async function readDatasetFile(file, kind, config) {
  const resolved = path.resolve(String(file));
  if (!fs.existsSync(resolved)) {
    const err = new Error(`文件不存在: ${resolved}`);
    err.code = 'E_INPUT_MISSING';
    throw err;
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    const err = new Error(`不支持的格式 ${ext}；支持 ${SUPPORTED_EXTENSIONS.join(' / ')}`);
    err.code = 'E_UNSUPPORTED_FORMAT';
    throw err;
  }
  let rows;
  let sheetName = '';
  if (ext === '.xlsx' || ext === '.xls') {
    const parsed = await readXlsx(resolved);
    rows = parsed.rows;
    sheetName = parsed.sheetName;
  } else if (ext === '.json') {
    rows = readJsonRows(fs.readFileSync(resolved, 'utf8'));
  } else {
    const text = fs.readFileSync(resolved, 'utf8');
    rows = parseDelimited(text, ext === '.tsv' ? '\t' : detectDelimiter(text));
  }
  const parsed = rowsToRecords(rows, kind, config);
  return {
    kind,
    file: resolved,
    fileName: path.basename(resolved),
    sheetName,
    importedAt: nowIso(),
    rowCount: parsed.records.length,
    skipped: parsed.skipped,
    headers: parsed.columns,
    records: parsed.records,
  };
}

export const KINDS = ['po', 'delivery', 'invoice'];
