# 只读查询配方（MCP / tcb CLI）

> 全部为读操作。任何时候都不要执行写工具、不要部署、不要打印密钥或他人数据。

## 1. 先确定"当前用户"的 openid

```jsonc
// aggregate 统计每个 openid 的交易数，取最大的那个（主用户）
{ "aggregate": "tb_transaction",
  "pipeline": [ { "$group": { "_id": "$_openid", "n": { "$sum": 1 } } } ],
  "cursor": {} }
```

- 主用户特征：交易数最多（本机实测 7,371 条，全库另有旧账号与 1 条测试脏数据）。
- 后续所有查询都必须带 `"_openid": "<主用户>"`。
- 不要把 openid 列表或他人数据写进回答。

## 2. 方式 A：MCP（`readNoSqlDatabaseContent`）

适用：Trae 会话内已挂载 `cloudbase` MCP 时。

| 参数 | 说明 |
|---|---|
| `collectionName` | `tb_transaction` / `tb_profile` / `tb_daily` / `tb_task` |
| `query` | Mongo 过滤条件（支持 `$exists`、`$regex`、`$gte/$lte`） |
| `projection` | 只取需要的字段（强烈建议；单层嵌套字段如 `"data.amount": 1` 可用） |
| `sort` | 按工具 schema 传入（通常是 `[{ "key": "businessDate", "direction": -1 }]`） |
| `limit` / `offset` | 单次建议 ≤ 100，分页取 |

限制：该工具**没有** `count` / `aggregate`；统计类问题需拉回记录本地算，或改用 CLI。

示例（最近 7 条夜间睡眠）：

```jsonc
{
  "collectionName": "tb_transaction",
  "query": { "_openid": "<主用户>", "data.sleepData.sleepType": "night" },
  "projection": { "businessDate": 1, "timestamp": 1, "data.amount": 1, "data.sleepData": 1 },
  "sort": [{ "key": "businessDate", "direction": -1 }],
  "limit": 7
}
```

## 3. 方式 B：tcb CLI（本地已登录时）

```powershell
tcb db nosql execute --env-id cloud1-8gvjsmyd7860b4a3 --command '<JSON 数组>'
```

命令体是数组，每项 `{ TableName, CommandType, Command }`；`Command` 是**字符串化的** Mongo 命令：

```jsonc
[
  { "TableName": "tb_transaction", "CommandType": "QUERY",
    "Command": "{\"find\":\"tb_transaction\",\"filter\":{\"_openid\":\"<主用户>\",\"data.sleepData.sleepType\":\"night\"},\"projection\":{\"businessDate\":1,\"data.amount\":1,\"data.sleepData\":1},\"sort\":{\"businessDate\":-1},\"limit\":7}" },
  { "TableName": "tb_transaction", "CommandType": "COMMAND",
    "Command": "{\"count\":\"tb_transaction\",\"query\":{\"_openid\":\"<主用户>\",\"data.sleepData.sleepType\":\"nap\",\"amount\":0}}" }
]
```

⚠️ **PowerShell 5 引号坑**：直接把 JSON 作为原生命令参数会被转义破坏。可靠做法：把 JSON 写入临时文件，再用 Node 以参数数组方式调起 CLI（`spawnSync(process.execPath, [tcbBin, ...args])`），或使用项目内已有的脚本化方式。

### 输出解析

CLI 返回的数值带 BSON 包装，需要解包：

| 包装 | 含义 |
|---|---|
| `{"$numberInt":"3240"}` | 整数 |
| `{"$numberLong":"1795241879574"}` | 长整数（sleepData 时间戳常见） |
| `{"$numberDouble":"-1.151812E+06"}` | 浮点（`cachedBalance` 常见，注意科学计数法） |

## 4. 常用配方

### 4.1 最近 N 天夜间睡眠（计奖轨优先）

```jsonc
// 先取最近 14 条 night，再在本地按夜去重
{ "find": "tb_transaction",
  "filter": { "_openid": "<主用户>", "data.sleepData.sleepType": "night" },
  "projection": { "businessDate": 1, "timestamp": 1, "amount": 1, "data.amount": 1, "data.sleepData": 1, "data.type": 1 },
  "sort": { "businessDate": -1 }, "limit": 14 }
```

本地规则：同一 `businessDate` 可能两条；保留 `sleepData.isReference !== true` 的那条为统计口径。

### 4.2 最近小睡（含未达标）

```jsonc
{ "find": "tb_transaction",
  "filter": { "_openid": "<主用户>", "data.sleepData.sleepType": "nap" },
  "projection": { "businessDate": 1, "amount": 1, "data.amount": 1, "data.sleepData": 1 },
  "sort": { "businessDate": -1 }, "limit": 20 }
```

`amount`/`data.amount` 为 0 的记录**要计入次数**。

### 4.3 某月收支

```jsonc
{ "aggregate": "tb_transaction",
  "pipeline": [
    { "$match": { "_openid": "<主用户>", "businessDate": { "$gte": "2026-11-01", "$lte": "2026-11-30" } } },
    { "$group": { "_id": "$data.type", "total": { "$sum": "$data.amount" } } }
  ], "cursor": {} }
```

- 用 `data.type` / `data.amount`（顶层可能滞后）。
- 行为分析再排除 `data.taskType = 'system'`。

### 4.4 余额核对

```jsonc
// 1) 云端权威余额
{ "find": "tb_profile", "filter": { "_openid": "<主用户>" }, "projection": { "cachedBalance": 1 }, "limit": 1 }
// 2) 流水净额（earn 为正、spend 为负）
{ "aggregate": "tb_transaction",
  "pipeline": [
    { "$match": { "_openid": "<主用户>" } },
    { "$group": { "_id": "$data.type", "total": { "$sum": "$data.amount" } } }
  ], "cursor": {} }
```

回答要给出：`净额`、`cachedBalance`、`差额`，并说明差额可能来自余额调整/退款/云端覆盖/历史重复计账（v9.38.0 已修）。

### 4.5 时刻未知的记录

```jsonc
{ "count": "tb_transaction",
  "query": { "_openid": "<主用户>", "timePrecision": "date" } }
```

这些记录只能做日级统计，回答时不要给出具体时刻。

### 4.6 每日汇总（可选）

```jsonc
{ "find": "tb_daily", "filter": { "_openid": "<主用户>" },
  "projection": { "date": 1, "earned": 1, "spent": 1 },
  "sort": { "date": -1 }, "limit": 30 }
```

与明细冲突时以 `tb_transaction` 为准。

## 5. 回答前的自检

- [ ] 是否带了 `_openid`？
- [ ] 金额是否用了 `data.amount`（不是顶层 `amount`）？
- [ ] "时长"是否用了 `quantitySeconds` / `durationMinutes`，而不是 `amount`？
- [ ] 睡眠是否已按"醒来日"归夜、并排除了参考轨？
- [ ] 时刻未知的记录是否没有被编造时刻？
- [ ] 是否避免了输出 openid、密钥、无关个人数据？

## 6. 禁止动作

- ❌ `writeNoSqlDatabaseContent`、`manage*`、`deploy*`、`callCloudApi`
- ❌ `tcb fn detail`（会把全部环境变量明文打印出来，含密钥）
- ❌ 查询 `tb_ai_*` 之外的他人数据；不要全表 dump
- ❌ 把原始文档整段贴进回答
