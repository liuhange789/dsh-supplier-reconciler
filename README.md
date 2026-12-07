# 供应商对账差异标记 · dsh-supplier-reconciler

把送货单、发票、采购订单三组表丢进来，先按单号精确匹配；单号缺失时按「供应商 + 金额 ± 容差 + 日期 ± 容差」模糊匹配。**对得上的自动过，对不上的只确认例外。**

## 它解决什么

月底对账最耗时的不是算总额，而是找出「哪张发票没来、哪笔金额对不上、哪批货晚到」：

- 采购订单、送货单、发票分别在三个人手里，单号格式还不一致；
- 用 VLOOKUP 对一遍，漏掉的行没人发现；
- 差异原因靠翻聊天记录，无法留痕。

这个插件把三方数据归并成「对账单元」，自动匹配并只把例外推给人确认。

## 三步用法

1. **导入**：`recon_import` 分别导入 `po`（采购订单）、`delivery`（送货单）、`invoice`（发票）。支持 CSV / TSV / JSON / XLSX，自动识别常见中文列名。
2. **对账**：`recon_run` 生成一次对账运行，返回已匹配清单与差异清单。
3. **处理例外**：`recon_decide_exception` 对每条差异选择接受/退回并备注；`recon_mark_checked` 把无差异的已匹配单元一键标记核对完成；`recon_export` 导出报告。

## 匹配规则

- **精确匹配**：送货单/发票的「采购单号/订单号/关联单号」与采购订单号一致（忽略大小写、空格、连字符）。
- **模糊匹配**：供应商名称归一化后一致，金额在容差内、日期在窗口内、数量在容差内，按加权分排序做一对一分配，避免同一张送货单被重复匹配。
- **差异分类**：
  - `missing_invoice` 漏发票
  - `missing_delivery` 漏送货单
  - `missing_po` 无采购订单（计划外）
  - `amount_mismatch` 金额差异
  - `quantity_mismatch` 数量差异
  - `date_delay` 日期延迟（发票晚于送货、送货晚于订单交期）
  - `supplier_mismatch` 供应商名称不一致
  - `duplicate_doc` 单号重复

## 容差配置

数据目录（默认 `$DSH_HOME/storages/dsh-supplier-reconciler/`）下的 `config.json`：

```json
{
  "match": {
    "amountPercent": 1,
    "amountAbs": 0.01,
    "dateWindowDays": 15,
    "quantityPercent": 2,
    "threshold": 60
  },
  "exception": {
    "amountPercent": 0,
    "amountAbs": 0.01,
    "quantityPercent": 0,
    "quantityAbs": 0.001
  },
  "rules": {
    "invoiceDelayDays": 15,
    "deliveryDelayDays": 7
  }
}
```

金额差异默认精确到分；数量差异默认精确到 0.001。模糊匹配窗口可按你的账期调整。

## 工具

| 工具 | 作用 |
| --- | --- |
| `recon_import` | 导入一组数据（po / delivery / invoice） |
| `recon_run` | 执行三方匹配与差异分类 |
| `recon_get` | 查看某次对账的完整结果 |
| `recon_mark_checked` | 已匹配清单一键标记核对完成 |
| `recon_decide_exception` | 差异逐条接受/退回并备注 |
| `recon_export` | 导出差异清单、已匹配清单与 Markdown 报告 |
| `recon_config` | 读取/更新容差与列名配置 |

## 安装

```bash
dsh plugin --profile web add dsh-supplier-reconciler
```

## 边界

- 单号格式差异很大时，精确匹配可能失效，此时依赖供应商+金额+日期模糊匹配；模糊匹配仍对不上会进入差异清单。
- 发票可能是多张对应一张订单，当前按一对一匹配；拆票场景请按发票行拆成多行后导入，或把拆票金额合并为一行。
- 所有数据与结果保存在本机，不上传云端。
