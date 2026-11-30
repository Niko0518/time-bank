# 说明书 ↔ 真实数据：不一致清单（2026-11-23 实测）

> 对照对象：`assets/www/data-dictionary.md` / `app-auth.js` 的 `TB_EXPORT_FIELDS`、`TB_SPECIAL_DATA_TYPES`，与 CloudBase `cloud1-8gvjsmyd7860b4a3` 的真实文档。
> 本轮只记录，不改说明书、不改代码。

## 0. 实测规模

| 对象 | 数值 |
|---|---|
| `tb_profile` | 5 条（1 个主用户 + 4 个空壳/旧账号） |
| `tb_transaction` | 8,130 条（主用户 7,371 条） |
| 含 `data.sleepData` 的交易 | 208 条（顶层 `sleepData` 为 **0** 条） |
| `source='device'`（实际睡眠） | 22 条 |
| `sleepType='nap'` 且 `amount=0` | 2 条（**证明未达标小睡真实存在**） |
| 缺顶层 `occurredAt` 的主用户记录 | 0 条（说明语义字段迁移已覆盖） |
| `tb_task` / `tb_daily` | 121 / 413 条 |

## 1. 不一致 / 缺失清单

| # | 位置 | 说明书说法 | 真实情况 | 影响 |
|:-:|---|---|---|---|
| 1 | 说明书 2.1 | 交易有 `sleepData` 字段 | 集合里只在 `data.sleepData`；顶层 `sleepData` 0 条 | 按顶层过滤会得到"没有睡眠记录"的错误结论 |
| 2 | 说明书 6 `sleep_night` | 同一格里同时写「入睡<12:00 归前一天」与「归属日统一为醒来日」 | 代码（`resolveTransactionTime`）已统一为**醒来日** | 读者可能用旧规则，把夜归错一天 |
| 3 | `TB_SPECIAL_DATA_TYPES.sleep_night.aiGuidance` | 仍是「入睡小时<12 则该夜归前一天」 | 与醒来日规则冲突；该字符串会随导出文件下发 | 外部 AI 读到 `meta.specialData` 会得到旧口径 |
| 4 | `TB_EXPORT_FIELDS.timeSource.enum` | `['live','user','estimated','auto']` | 说明书正文有 `device`，实测也存在 `timeSource='device'` | 机器可读字典与实际数据枚举不一致 |
| 5 | `TB_SPECIAL_DATA_TYPES.sleep_nap.aiGuidance` | 只说"与夜间独立结算" | 说明书正文有"未达标 `amount=0`、按类型计数"；字典没有 | 外部 AI 可能用 `amount>0` 过滤，漏掉未达标小睡 |
| 6 | 说明书 2.2 / 6 | 小睡"是否达标见 `sleepData.details.metTarget`" | 实测小睡 `details` 只有 `napTargetMinutes`、`totalReward`，**没有 `metTarget`** | 按 `metTarget` 判断会全部拿不到值；应改用 `amount > 0` |
| 7 | 说明书 2.2 | 未列 `sleepData.details`、`deviceRole` | §6 又引用了 `deviceRole`；`details` 结构随奖惩口径变化 | 字段表不完整，容易误判 |
| 8 | 说明书 4 标题 | 写「五档」 | 表里实际 7 行（多出 `user/exact`、`auto/date`、`device/exact`） | 轻微，但会让读者以为漏读 |
| 9 | 说明书 2.1 | 交易 ID 叫 `id` | 集合里是 `txId`（导出时才叫 `id`）；任务名快照集合为 `taskName`，字典写 `taskNameAtTime` | 直接按字典字段名查库会查不到 |
| 10 | 说明书 1 / 2 | 只描述 `dailyChanges` | 集合 `tb_daily` 实际是 `{ date, earned, spent }`，说明书未写来源结构 | 想直接查每日汇总时无从下手 |
| 11 | 说明书 2.1 / 7 | 以 `amount` 为准、未提双层 | 顶层 `amount` 与 `data.amount` 有 **8 条**不一致（均为设备睡眠，顶层为 0） | 用顶层 `amount` 做统计会少算这 8 条 |
| 12 | 说明书 | 全文未描述"范围导出" | 代码已有 `meta.scope.mode='range'`、`timebank_analysis_*.json`、导入拒绝 | 外部分析方不知道该模式与不可恢复性 |
| 13 | 说明书 2.1 | `balanceAfter` 仅 2026-09-26 起写入 | 一致；但历史记录仍可能带当时偏差 | 已写明，无新增问题 |

## 2. 建议修法（仅建议，本轮未实施）

1. **说明书 2.1** 增加一句：集合中睡眠结构位于 `data.sleepData`，导出时展平；同时把 `id` 标注为"导出名，集合为 `txId`"。
2. **说明书 6 `sleep_night`** 删除"入睡<12:00 归前一天"整句，只保留醒来日规则；`TB_SPECIAL_DATA_TYPES` 同步。
3. **`TB_EXPORT_FIELDS.timeSource.enum`** 补 `device`；`sleepData` 条目补 `details` / `source` / `isReference` / `deviceName` / `importedAt`。
4. **小睡达标**：统一改成"`amount > 0` 为达标"，删除 `metTarget` 表述（或先在写入端补齐该字段）。
5. **新增第 9 节**：说明范围导出（字段、文件名、导入会被拒绝）。
6. **补 `tb_daily` 结构**：`{ date, earned, spent }`，并注明"缓存汇总，明细优先"。
7. **可选（写入端）**：核查 8 条设备睡眠的顶层 `amount=0` 是否应在结算后同步顶层，避免查询侧踩坑。

> 修完任一项，记得同步 `data-dictionary.md` 与 `TB_EXPORT_FIELDS` / `TB_SPECIAL_DATA_TYPES` 两侧（说明书是唯一维护点，但机器可读镜像在 `app-auth.js`）。
