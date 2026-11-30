# 字段对照与结构（实测版）

> 依据：2026-11-23 对 `cloud1-8gvjsmyd7860b4a3` 的只读抽样 + 源码（`app-1.js` / `app-auth.js` / `app-reports.js` / `app-sleep.js`）。
> 只列与"回答用户问题"相关的字段，不做全量 dump。

## 1. 集合文档结构（`tb_transaction`）

真实文档是「顶层索引字段 + `data` 业务快照」双层：

```jsonc
{
  "_id": "…",
  "_openid": "…",
  "txId": "…",                  // 业务 ID（导出后叫 id）
  "amount": 0,                  // ⚠️ 顶层可能滞后，分析用 data.amount
  "timestamp": "2026-11-07T20:45:00.000Z",
  "description": "📝 实际睡眠: …",
  "businessDate": "2026-11-08", // 顶层也有语义字段
  "occurredAt": "2026-11-07T20:45:00.000Z",
  "entryMode": "import",
  "timeSource": "device",
  "timePrecision": "exact",
  "data": {                     // ⭐ 业务快照：存在时**整体优先**
    "id": "…", "amount": 1320, "type": "spend",
    "timestamp": "…", "description": "…",
    "sleepData": { … },         // ⭐ 睡眠字段只在这里
    "taskId": "…", "taskName": "…", "category": "…",
    "taskType": "user", "isSystem": false,
    "quantitySeconds": null, "durationSource": null,
    "occurredAt": "…", "businessDate": "…", …
  }
}
```

**读取优先级**：`doc.data || {顶层兜底}`（`__normalizeTxDoc`）。`data` 存在时**不会**逐字段去顶层补齐。

**字段路径对照（集合 → 导出）**：

| 集合路径 | 导出 `transactions[]` | 说明 |
|---|---|---|
| `txId` | `id` | 业务 ID；`_id` 不导出 |
| `data.amount` | `amount` | 秒；含定价与倍率 |
| `data.type` | `type` | `earn` / `spend` |
| `data.timestamp` | `timestamp` | 入账时刻（ISO UTC） |
| `data.occurredAt` | `occurredAt` | 发生时刻，可为 null |
| `data.businessDate` | `businessDate` | 归属日（本地） |
| `data.entryMode` / `timeSource` / `timePrecision` | 同名 | 语义字段 |
| `data.quantitySeconds` | `quantitySeconds` | 原始量（秒） |
| `data.balanceAfter` | `balanceAfter` | 本地余额快照 |
| `data.sleepData` | `sleepData` | **导出后提到顶层** |
| `data.taskId` / `taskName` / `category` | `taskId` / `taskName`(或 `taskNameAtTime`) / `category` | 以实际文件为准，聚合用 `taskId` |
| — | `_ts` 等内部字段 | 不导出 |

> 集合里 `sleepData` 顶层字段虽然出现在读取投影中，但实测 0 条；**永远查 `data.sleepData`**。

## 2. `sleepData` 结构（实测）

### 2.1 夜间睡眠（记录睡眠）

```jsonc
{
  "sleepType": "night",
  "startTime": 1794065100000,      // epoch ms（本地时钟含义）
  "wakeTime": 1794099300000,
  "durationMinutes": 570,          // 分钟
  "manualEntry": true,             // 可选
  "plannedBedtime": "23:59",       // 仅夜间路径、可选
  "plannedWakeTime": "08:00",
  "targetDurationMinutes": 480,
  "details": {                     // 奖惩明细（字段随口径变化）
    "bedtimeDiff": -34, "bedtimeReward": 8.5,
    "durationDiff": 90, "durationReward": -22.5,
    "wakeDiff": 55, "wakeReward": -13.75,
    "toleranceBonus": 0, "totalReward": -22
  }
}
```

### 2.2 实际睡眠（设备导入）

在上面基础上增加：

```jsonc
{
  "source": "device",
  "deviceName": null,              // 可能为 null
  "importedAt": "2026-11-08T01:14:32.984Z",
  "isReference": false             // true = 参考轨（amount=0、不统计）
}
```

### 2.3 小睡

```jsonc
{
  "sleepType": "nap",
  "startTime": 1795241879574,
  "wakeTime": 1795243904282,
  "durationMinutes": 33,
  "manualEntry": true,
  "details": { "napTargetMinutes": 30, "totalReward": 54 }
}
```

- 小睡**没有** `plannedBedtime` / `plannedWakeTime`。
- `details` 实测**没有** `metTarget`；是否达标用 `amount > 0` 判断。
- `amount=0` 的小睡是"真实存在但未达标"，必须计入次数。

### 2.4 参考轨判定

```
isReference === true  → 仅参考：amount 应为 0，不结算、不统计
否则                  → 该夜计奖轨（参与奖惩与统计）
```

同一夜两条不可相加；`sleepRewardBasis` 决定哪条计奖（`record` 默认 / `actual`）。

## 3. 其他集合

### `tb_profile`

| 字段 | 说明 |
|---|---|
| `cachedBalance` | 云端权威余额（秒）。可能是 `$numberDouble`（如 `-1.151812E+06`），解析注意科学计数法 |
| `sleepSettingsShared.sleepRewardBasis` | `record`（默认）/ `actual` |
| `sleepSettingsShared.preciseSleepEnabled` | 是否启用实际睡眠导入 |
| `sleepSettingsShared.plannedBedtime` / `plannedWakeTime` / `targetDurationMinutes` | 夜间计划 |
| `sleepSettingsShared.napPlanStart` / `napPlanEnd` | 小睡计划时间段（`HH:MM` 字符串，不是时间戳） |
| `sleepSettingsShared.napEnabled` / `napDurationMinutes` / `napMaxDurationMinutes` | 小睡设置 |
| `sleepSettingsShared.lastUpdated` | 上次更新时间 |

### `tb_daily`

```jsonc
{ "_openid": "…", "date": "2026-11-23", "earned": 12345, "spent": 6789 }
```

- **不是** `earnSeconds/spendSeconds`。导出文件里对应 `dailyChanges[date] = { earned, spent }`。
- 缓存汇总，覆盖规则可能与明细不一致 → 以 `transactions` 为准。

### `tb_task`

任务定义。用于把历史 `taskId` 映射到当前名称；**不要**按名称做聚合键。完整字段、`type` 枚举与判定入口见第 6 节。

## 4. 可信度速查

| `timeSource` | `timePrecision` | 典型来源 | 允许的分析 |
|---|---|---|---|
| `live` | `exact` | 实时点击 | 任何分析 |
| `user` | `minute` | 补录填了时刻 | 时间点分析（±10~30 分钟误差） |
| `estimated` | `date` | 补录只记得日期 | 仅日级 |
| `auto` | `exact` | 系统结算但时刻来自用户动作（睡眠入睡） | 按 exact |
| `user` | `exact` | 老格式睡眠从描述解析 | 按 exact |
| `auto` | `date` | 利息 / 屏幕时间 / 自动补录修正 | 仅日级 |
| `device` | `exact` | 设备实测睡眠 | 任何分析（可信度高于 live） |

## 5. 老格式描述解析（`parseLegacySleepRange`）

正则等价于：

```
(\d{1,2})(:(\d{2})|点(\d{1,2})分?)  ~  (\d{1,2})(:(\d{2})|点(\d{1,2})分?)
```

- 仅当文本含 `睡眠|小睡|午睡` 才解析。
- 分隔符：`~ ～ - — － 至 到`。
- 入睡分钟 > 醒来分钟 ⇒ 入睡在**前一天**（跨零点）。
- 醒来 = 入睡 + `((endMin - startMin + 1440) % 1440)` 分钟。
- 只有时长（如 `25分钟`）或 `📝 手动记录 | 睡眠结算` 无时刻 ⇒ 按 `date` 精度处理。

## 6. 任务类型：字段与判定来源（2026-11-24 源码核准）

### 6.1 `tb_task` 文档

写入函数 `DAL.saveTask`：顶层写索引字段，`data` 存完整快照；读取优先 `data`（`__normalizeTxDoc` 同款单向兜底）。

- 顶层字段：`taskId`、`name`、`category`、`amount`（兼容字段，可能为空）、`unit`（默认 `minutes`）、`type`、`multiplier`、`isHabit`、`habitDetails`、`enableFloatingTimer`、`lastUsed`、`isSystem`、`backgroundImage`、`completionCount`、`data`。
- `type` 枚举（5 种）：`reward` / `instant_redeem` / `continuous` / `continuous_target` / `continuous_redeem`。
- 金额/时长配置字段：`reward→fixedTime`（基础奖励秒）；`instant_redeem→consumeTime`（单次消耗秒）；`continuous→multiplier`；`continuous_redeem→multiplier`；`continuous_target→multiplier / targetTime（目标秒）/ bonusReward（达标奖励秒）`。
- `habitDetails`：`period`（`daily`/`weekly`/`monthly`）、`targetCountInPeriod`、`dailyLimit`（`null`=无上限）、`type`（`positive`/`abstinence`）、`quotaMode`（`none`/`quota`/`dynamic`，仅消费类）、`rewards[]`（`{type:'fixed'|'incremental', start, value, limit?}`，秒）、`lastSettledDate`、`streak`（当前连胜快照）、`planDuration`/`planStartDate`（旧字段）。
- `habitType` 只在读回兜底清单里出现，`saveTask` 不写 → 旧字段，勿依赖。
- 系统任务常量 `SYSTEM_TASKS.SCREEN_TIME`（`id='system-screen-time'`、`isSystem:true`）只作为交易 `taskId` 使用，代码中未见写入 `tb_task`，不要指望在 `tb_task` 里查到。

### 6.2 `tb_running` 与完成交易的对应

- 文档字段：`taskId`、`startTime`（epoch ms）、`accumulatedTime`、`isPaused`、`clientId`、`data`（完整 `runningData`）。
- `runningData`：`{ startTime, elapsedTime, isPaused, achieved, achievedTime, tenMinReminderSent, pauseHistory, clientId }`（原生恢复时另有 `recoveredFromNative`）。
- 结束/取消即删除文档，**不保留历史**；不能用 `tb_running` 复盘过去。
- 与交易无外键：对应靠 `taskId` + 时间区间。交易 `timestamp` = 结束/入账时刻；`rawSeconds` = 实际计时秒数（已扣暂停）。

### 6.3 交易侧来源标记

| 字段 | 取值 | 说明 |
|---|---|---|
| `taskId` | 用户任务 = 任务 id；屏幕时间 `'system-screen-time'`；利息 `'system_interest'` | 睡眠/小睡交易**无** `taskId` |
| `isSystem` | `true` / `false` | 睡眠、小睡、屏幕时间、利息为 `true` |
| `systemType` | `'screen-time'` / `'interest'` | 历史 `'interest-adjust'` 仅读取，当前代码不写 |
| `taskType` | 仅 `'user'` / `'system'` | `addTransaction` 单点注入；**不是**任务 `type` |
| `entryMode` | `live` / `backfill` / `auto` / `import` | 补录=`backfill`，系统=`auto` |
| `isBackdate` | `true` / 缺省 | 补录、屏幕时间结算、自动补录/修正 |
| `isAutoDetected` + `autoDetectType` | `true` + `'makeup'`/`'correction'` | 自动补录/自动修正 |
| `deviceId` | 设备标识 / `'local'` | `addTransaction` 注入 |
| `sourceDeviceLabel` | `taskName` 含 `' · '` 时取后缀，否则 `null` | 系统任务通常为 `null`（设备名在 `taskNameDisplay`） |
| `quantitySeconds` | 不含倍率原始量 | 计时赚取（非习惯）正常完成**不写** |
| `durationSource` | `'timer'` / `'user'` / `'auto'` / `null` | 原始量来源 |
| `isStreakAdvancement` + `balanceAdjust` | `true` + `{multiplier, originalAmount, baseReward, habitBonus}` | 习惯奖励合并进同一笔交易 |
| `isProjection` | `true` | 内存虚拟记录（屏幕时间预计奖励），**不落库** |
| `undone` | — | 读取端过滤用；前端 JS + 云函数全仓**未见写入点**，勿依赖 |

### 6.4 核对来源（文件 + 关键行）

| 事实 | 位置 |
|---|---|
| `tb_task` 写入字段 | `assets/www/js/app-1.js:4169-4193`（`saveTask`） |
| 任务读回兜底字段（含 `habitType`） | `assets/www/js/app-1.js:4089-4110` |
| `type → fixedTime/consumeTime/targetTime/bonusReward` | `assets/www/js/app-2.js:4406` |
| `habitDetails` 与 `rewards[]` | `assets/www/js/app-2.js:4420-4461` |
| `habitDetails.streak` 写入/读取 | `assets/www/js/app-2.js:4795`、`7718`、`1720` |
| 交易语义字段注入（`taskType`/`sourceDeviceLabel`/`quantitySeconds`/`durationSource`/`deviceId`） | `assets/www/js/app-reports.js:24-113` |
| 计时赚取完成不写 `rawSeconds` | `assets/www/js/app-2.js:5036-5047` |
| 习惯完成交易（`rawSeconds`/`targetMet`） | `assets/www/js/app-2.js:5222-5246` |
| 习惯奖励合并（`amount` 累加 + `balanceAdjust`） | `assets/www/js/app-2.js:5314-5340`、`6963-6988` |
| 计时消费 `rawSeconds` | `assets/www/js/app-2.js:6321-6377` |
| 按次消费 `quantitySeconds = consumeTime` | `assets/www/js/app-2.js:6504-6517` |
| 手动补录字段 | `assets/www/js/app-2.js:7382-7411` |
| 自动补录 makeup | `assets/www/js/app-systems.js:3941-3983` |
| 自动修正 correction（确定性 id） | `assets/www/js/app-systems.js:4059-4100` |
| 屏幕时间交易（`systemType`/`originalDate`/`taskNameDisplay`） | `assets/www/js/app-systems.js:3062-3107`、`4941-4959` |
| 利息交易（`taskId='system_interest'`/`interestData.date`） | `assets/www/js/app-systems.js:1895-1909` |
| 设备实测睡眠交易（无 taskId） | `assets/www/js/app-sleep.js:1414-1439` |
| 手动补录睡眠（`manualEntry`/`sleepType`） | `assets/www/js/app-sleep.js:1791-1811` |
| `SYSTEM_TASK_NAMES` / `NORMALIZED_SYSTEM_NAMES` | `assets/www/js/app-reports.js:2385-2402` |
| `isProjection` 虚拟记录 | `assets/www/js/app-reports.js:2284-2369` |
| `tb_running` 写入/读取/删除 | `assets/www/js/app-1.js:4711-4819` |
| 运行态 → 交易时长换算 | `assets/www/js/app-2.js:6216-6265` |
| 5 种 `type` 的中文标签 | `assets/www/js/ai-service.js:258-264` |

> 路径前缀均为 `android_project/app/src/main/`（前端权威源）。
