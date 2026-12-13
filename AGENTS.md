# TimeBank（时间银行）AI 开发指南

> 本文件是项目唯一的 AI 规则入口，面向 AI 编程助手。项目交流语言为中文。
> 最后校准：2026-12-07 · 当前版本 `v9.45.0` · 校准依据：源码实测 + CloudBase 真实数据抽样

---

## 0. 速览

| 维度 | 内容 |
|---|---|
| 定位 | 基于「时间货币」的个人时间管理与任务追踪应用：赚时间、花时间、看时间花在哪 |
| 形态 | Android 原生 APK（WebView + 原生桥 + 悬浮窗/小组件）+ PWA 网页端 |
| 技术栈 | Vanilla JS（ES6，无框架）+ 单文件 CSS 变量 + Java 11（minSdk 24 / targetSdk 36）+ CloudBase（JS SDK v2 / Node 18.15 云函数） |
| 前端权威源 | `android_project/app/src/main/assets/www/`（根目录同名文件只是推送时生成的 PWA 副本） |
| 数据规模 | 主用户交易 7,000+ 条（集合共 8,000+，含旧账号与测试数据），任何 O(N) 遍历先想性能 |
| 版本 | 由用户指定，AI 不得擅自升级；收尾统一跑 `bump-version.ps1` |

**一句话铁律**
> 改前端 → 只改 `assets/www/`；改导出说明书 → 只改 `data-dictionary.md`；推送 → 写日志 + `bump-version.ps1` + git push；云函数 → 优先 MCP / CLI；版本号 → 用户不指定就不动。

---

## 1. 目录与权威源

### 1.1 双源镜像（最容易踩的坑）

| 位置 | 角色 |
|---|---|
| `android_project/app/src/main/assets/www/` | **权威源**，日常开发只改这里 |
| 根目录的 `index.html` / `js/` / `css/` / `sw.js` / `manifest.json` / `data-dictionary.md` | **PWA 副本**，仅在收到「推送」指令后由 `bump-version.ps1` 覆盖 |

注意：
- 根目录副本是**全量目录复制**，可能残留权威源已删除的旧文件（例如根目录 `js/app.js` 已无对应源文件）。排查问题一律以 `assets/www/` 为准。
- 看到 `index.html` / `js/*.js` / `css/main.css` / `sw.js` / `manifest.json` / `data-dictionary.md`，第一反应都应该是「在 `assets/www/` 下改」。

**该改哪里**

| 类型 | 位置 |
|---|---|
| 前端页面 / JS / CSS / SW / 说明书 | `assets/www/` 下的同名文件 |
| Java 源码 | `android_project/app/src/main/java/com/jianglicheng/timebank/` |
| Android 资源 / Manifest | `android_project/app/src/main/res/`、`app/src/main/AndroidManifest.xml` |
| Gradle | `android_project/app/build.gradle`、`android_project/build.gradle` |
| 云函数 | `cloudbase-functions/<fnName>/index.js` |
| 规则 / 云配置 / 忽略清单 | 根目录 `AGENTS.md`、`cloudbaserc.json`、`.gitignore` |

### 1.2 前端文件与加载顺序

加载顺序**不可调整**（`index.html` 底部）：

```
config-manager.js → qps-limiter.js → ai-service.js → ai-brain.js → time-bot.js
→ ai-voice.js → app-1.js → app-2.js → app-reports.js → app-sleep.js
→ app-systems.js → app-auth.js → sw-register.js
```

`time-bot-engine.js` 由 `time-bot.js` 在 `body[data-ready]` 后**懒加载**，不写进 `index.html`。

| 文件 | 约行数 | 职责 |
|---|---|---|
| `index.html` | 3,600 | 页面骨架 + 全部设置弹窗（体积大，改前先搜 id） |
| `css/main.css` | 10,000 | 全部样式、主题令牌、三大卡片视觉（纯色/渐变/通透） |
| `js/app-1.js` | 13,300 | 全局变量、`DAL`、CloudBase、`subscribeAll` Watch、任务卡片、`initApp`、`__normalizeTxDoc` |
| `js/app-2.js` | 8,000 | 计时/完成/停止/撤回、习惯连胜、`showFieldError` |
| `js/app-reports.js` | 9,900 | `addTransaction`、报告页、时间流图、时间语义判定、AI 伙伴 UI |
| `js/app-sleep.js` | 6,200 | 睡眠/小睡、双轨归位、准备入睡滚轮、睡眠报告 |
| `js/app-systems.js` | 5,500 | 设备 ID、屏幕时间、金融利息、自动检测补录 |
| `js/app-auth.js` | 3,300 | 登录、导入导出（导出 v2 实现）、`TB_EXPORT_FIELDS` |
| `js/ai-service.js` | 2,050 | AI 报告、AI 对话、认知同步、prompt 组装 |
| `js/ai-brain.js` | 780 | 双层画像（core/state）+ 本地问答 `AI_BRAIN.answerLocally()` |
| `js/ai-voice.js` | 830 | 语音指令：原生识别 → 本地精确解析 → AI 兜底 |
| `js/time-bot.js` | 1,100 | TimeBot 桥接层、首页悬浮球、任务反馈分级 |
| `js/time-bot-engine.js` | 2,760 | Grok 风格动画引擎（懒加载，勿在冷启动路径引用） |
| `js/config-manager.js` | 300 | 三层配置（原生注入 → 环境文件 → 默认文件） |
| `js/qps-limiter.js` / `sw-register.js` | 小 | 请求限速 / Service Worker 注册 |
| `cloudbase.v2.bundle.js` | 700KB | 第三方 SDK 打包产物，**禁止手改** |
| `data-dictionary.md` | 163 | 导出数据说明书（唯一维护点，见 3.4） |

`js/app-sleep.js` 与 `app-2.js` 在 9.41~9.43 期间增长最快；动睡眠与准备入睡相关代码前先读 3.3。

### 1.3 Android 原生

| 文件 | 约行数 | 职责 |
|---|---|---|
| `MainActivity.java` | 680 | WebView 宿主，`WebViewAssetLoader` 映射 `https://timebank.local` |
| `WebAppInterface.java` | 2,700 | JS Bridge `window.Android`（权限、通知、语音、闹钟、Widget、Shizuku…） |
| `FloatingTimerService.java` | 1,400 | 悬浮窗计时器 |
| `KeepAliveService.java` | 145 | 保活常驻通知（默认关，注意 `startForeground` 必须履约） |
| `ShizukuOpsManager/Service` | 210 | Shizuku 授权与提权操作 |
| `BalanceWidget*Provider` / `ScreenTimeWidget*Provider` | 各 100~210 | 四套小组件皮肤（纯色/系统/通透/玻璃）× 余额与屏幕时间 |
| `AlarmReceiver` / `BootReceiver` / `CloudSyncScheduler` | 小~300 | 闹钟、开机自启、后台同步 |
| `CloudConfigManager` | 310 | 原生侧读取云端配置并注入 `window._nativeConfig` |
| `TimeBankLLM` / `SentencePieceTokenizer` | 小 | 历史本地模型残留；AI 实际走云函数，勿在此扩展 |

Manifest 已声明：悬浮窗、精确闹钟、勿扰访问、通知、录音、开机自启、电池优化白名单、`PACKAGE_USAGE_STATS` 等。新增原生能力时同步权限与 `WebAppInterface` 桥方法。

### 1.4 其他目录

| 目录/文件 | 说明 |
|---|---|
| `native_app/` | 纯原生 Compose 实验沙盒（包名 `timebank2`），**不参与生产、双端同步与版本号**，已被 `.gitignore` 忽略 |
| `timebank-commercial/` | 商业版分叉（Pro 激活码、独立签名），与主线**不同步**，改动前先问维护方式 |
| `液态玻璃/` | 液态玻璃历史素材，v9.43.0 已下线该功能，目录被忽略，不要再接入 |
| `timebank-mascot-shishi/`、`www/assets/pets/` | 宠物素材（未接入主线），已忽略 |
| `log&data/` | 本地开发日志与方案文档，已忽略，**不要提交** |
| `docs/` | 技术版本日志 + 历史方案（`version-changelog.md` 为权威） |
| `.trae/skills/` | 项目内技能：`timebank-data-reading`（数据问答/分析）、`cloudbase`（云开发参考） |
| `2026-11-*`、`grok-icon-study/`、`.dbg/` 等 | 研发临时目录，勿提交 |

---

## 2. 硬性约束

### 2.1 角色

- 开发者本人 = 与你对话的人：技术小白但有长期产品经验，复杂技术问题要讲清楚、给结论。
- 用户 = TimeBank 使用者，反馈通常由开发者转述；开发者本人也是重度用户。

### 2.2 禁令

- **禁止擅自改版本号**（`APP_VERSION`、`CACHE_NAME`、`build.gradle` 的 `versionName`/`versionCode`、`<title>`、副标题、关于页、用户日志标题）。改前必须问：「本次版本号是多少？」
- 禁止日常开发自动同步双端；只有「推送」指令才运行 `bump-version.ps1`。
- 禁止未经「推送」指令 `git push`。
- **绝对禁止卸载重装 APK**（含 `adb uninstall`）：会清空 localStorage、失败队列与未同步交易。遇到 `INSTALL_FAILED_VERSION_DOWNGRADE` 先报告并询问。
- 前端代码默认只在 `assets/www/` 修改，禁止直接改根目录副本。

### 2.3 指令语义

| 指令 | AI 行为 |
|---|---|
| **推送** | 写两份日志 → 运行 `bump-version.ps1 <新版本>` → `git add -A` → `git commit` → `git push` |
| **安装** | 检测到设备即直接构建安装并 `am start`，无需询问；未检测到则提示连接 USB |
| **调试** | 先安装；优先 Chrome `chrome://inspect` 调 WebView；原生日志用 `adb logcat` 过滤 `chromium:D`、`WebAppInterface:D`、`TimeBank:D` |
| **方案** | 只给 1~3 个候选 + 优缺点 + 推荐，**不实施**，等确认 |

### 2.4 安装与调试

```powershell
# 1) 检测设备
& "D:\SDK\platform-tools\adb.exe" devices
# 2) 增量构建（只改前端时）
android_project\gradlew.bat -p android_project assembleDebug
# 3) 安装
& "D:\SDK\platform-tools\adb.exe" install -r -g "android_project\app\build\outputs\apk\debug\app-debug.apk"
# 4) 启动（每次安装后必须执行）
& "D:\SDK\platform-tools\adb.exe" shell am force-stop com.jianglicheng.timebank
& "D:\SDK\platform-tools\adb.exe" shell am start -n com.jianglicheng.timebank/.MainActivity
```

- 改了 Java / Gradle / Manifest：先 `clean` 再 `assembleDebug`。
- **安装有效性校验**：部分设备 `adb install -r` 会「Success 但未替换」。怀疑假成功时改用
  `adb push <apk> /data/local/tmp/tb.apk` + `adb shell pm install -r -t -d /data/local/tmp/tb.apk`，
  并用 `adb shell dumpsys package com.jianglicheng.timebank | findstr lastUpdateTime` 核对时间。
- APK 输出：debug 在 `app/build/outputs/apk/debug/`，release 在 `.../release/`。
- 调试视觉问题时，若反馈反复不一致，先**全部归零**确认基准再逐项加回。

### 2.5 工作流

开工前：复述需求 → 确认是否涉及版本号 → 列出将改文件 → 说明风险。
完成后：逐文件 Read 复核关键行（不信工具「成功」回报）→ 需要版本/同步时交给 `bump-version.ps1` → `git status --short` + `git diff --stat` 自查改动清单。
向用户说明时用产品语言：改了哪些文件、用户能看到什么变化。

### 2.6 PowerShell 红线（本项目 shell 是 Windows PowerShell）

| 错误本能 | 正确写法 |
|---|---|
| `a && b` / `a \|\| b` | 用 `;`；条件判断用 `if ($LASTEXITCODE -eq 0) { ... }` |
| heredoc `<<EOF` | 单行 `-m "..."`；多行用 here-string `@" ... "@`（结束符必须行首） |
| 反引号当命令替换 | 反引号是转义符；字面反引号用双反引号或单引号 |
| 双引号里 `$x` 想写字面量 | 用 `` `$ `` 转义或单引号 |
| `Get-Content` 读写中文默认 GBK | 用 .NET API 保留 BOM/UTF-8，或显式 `-Encoding UTF8` |
| 用 `cat`/`grep`/`find`/`ls` | 用 Read / Grep / Glob 工具 |

### 2.7 方案与可视化

- UI/UX 改动（布局、配色、动效、交互）或多个方案对比：**先出可视化预览或 HTML 示意，确认后再改代码**。
- 预览产物只用于对话确认，不写入项目、不进 git、不参与版本号与双端同步。

---

## 3. 数据模型（改数据相关代码前必读）

### 3.1 云端文档是「顶层索引字段 + data 快照」双层

以 `tb_transaction` 为例：

```jsonc
{
  "_openid": "…",
  "txId": "…",                  // 业务 ID（导出后才叫 id）
  "amount": 0,                  // 顶层可能滞后，分析用 data.amount
  "timestamp": "…",
  "businessDate": "2025-11-08", // 语义字段顶层也有一份，供查询/索引
  "occurredAt": "…",
  "data": {                     // 业务快照，存在时整体优先
    "amount": 1320, "type": "spend", "sleepData": { … },
    "taskId": "…", "category": "…", "quantitySeconds": null, …
  }
}
```

- 读取优先级：`doc.data` → 顶层兜底（`__normalizeTxDoc`，`app-1.js`）。v9.38.1 起是**单向**，不再反向补齐。
- **`sleepData` 只在 `data.sleepData` 中**；顶层 `sleepData` 实测 0 条，按顶层过滤会误判「没有睡眠记录」。
- `amount` 含额度定价与倍率；原始时长用 `quantitySeconds`（不含倍率）。
- 语义字段同时存在于 `data` 与顶层：前端 `addTransaction` 写快照，云函数 `tbMutation._pickSemanticFields()` 同步顶层。**改任一侧必须同步另一侧**。
- 语义字段已随数据持久化（历史已完成迁移）。新记录缺字段 = 写入端漏注入，去查 `addTransaction()`，不要往读取端加兜底。

### 3.2 `timestamp` 与 `occurredAt`

| | `timestamp` | `occurredAt` |
|---|---|---|
| 语义 | 入账时刻（账本时间） | 事件发生时刻 |
| 赋值 | 实时=`now`；补录历史=所选日 **12:00 占位**；日终系统类=当天 23:00 / 昨日 23:59:59；导入=原样 | 实时=`timestamp`；补录填了时刻=该时刻；时刻未知=`null` |
| 参与一致性链路 | 云同步增量游标 / 每日归日 / 排序 / 去重键 `(clientId, timestamp)` | **完全不参与**，只被读取 |
| 可为空 | 否 | 是 |

硬规则：
- **禁止改 `timestamp` 语义**，否则破坏增量同步与每日汇总。
- 展示记录时刻必须走 `formatRecordTime()` / `formatRecordTimeHM()` / `getDisplayTime()`（`app-reports.js`），**禁止直接 `new Date(t.timestamp)`**，否则会把 12:00 占位值当真实时刻。
- 时刻不可信显示 `—:—`；时间流图另有 `resolveFlowAnchor()` 规则：不可信记录**不上轴**。
- 时刻是否可信的**全库唯一判定**是 `resolveTransactionTime(t, task)`（`app-reports.js`）。消费方只能调用，禁止复制阈值或文案识别规则。

| 需要什么 | 用哪个 |
|---|---|
| 单条记录显示时刻 | `formatRecordTime` / `formatRecordTimeHM` / `getDisplayTime` |
| 时间流图定位 | `getReliableOccurredMs` / `resolveFlowAnchor` |
| 持续类任务起止分段 | `getContinuousTaskSegments`（含 `splitBySignificantPauses`，阈值 10 分钟） |
| 老格式睡眠时段解析 | `parseLegacySleepRange` |

### 3.3 睡眠：术语、双轨、唯一入口

**统一用词（v9.41.0 定稿，讨论睡眠一律以此为准）**

| 用词 | 含义 | 数据落点 |
|---|---|---|
| **记录睡眠** | 用户给的时刻：实时点按开始/结束 + 事后补录 | 有 `sleepData` 且无 `source` |
| **实际睡眠** | 设备实测时刻（手环/手表导入） | `sleepData.source === 'device'` |
| **记录入睡 / 记录醒来** | 用户给的时刻 | — |
| **实际入睡 / 实际醒来** | 设备实测时刻 | — |
| **这一夜** | 一次夜间睡眠，归属**醒来日** → 这一夜 = `businessDate − 1 天` | `businessDate` |
| **该夜睡眠记录** | 该夜参与奖惩与统计的那条（一夜最多一条） | `isReference !== true` |
| **参考轨（仅参考）** | 另一条：不结算、不统计、`amount = 0` | `sleepData.isReference === true` |
| **奖励依据** | 两条并存时按哪条计奖（用户设置） | `sleepSettings.sleepRewardBasis`：`record`（默认）/ `actual`，缺失回退另一条 |

禁用说法：「精准睡眠 / 精确睡眠」→ 改说 **实际睡眠**；「设备记录的入睡时间」→ 改说 **实际入睡时间**；单说「睡眠数据」→ 必须区分 **记录睡眠 / 实际睡眠**。
代码内部保留 `source='device'` 与 `precise*` 标识符，只统一用户可见文案与文档术语。

**唯一入口（禁止各自复制条件）**

| 函数 | 位置 | 职责 |
|---|---|---|
| `isSleepReferenceTx(t)` | `app-reports.js` | 是否参考轨（全库唯一判定） |
| `getSleepTracksByRole(wakeDateStr)` | `app-sleep.js` | 按角色取一夜两条 `{ record, device, credited }` |
| `getSleepRecordByEndDate(dateStr)` | `app-sleep.js` | 取该夜计奖那条（卡片主轨） |
| `settleNightSleepReward(wakeDateStr)` | `app-sleep.js` | 该夜奖惩归位，**幂等**；改金额必走这里 |

- 归属日统一按醒来时刻计算（`resolveTransactionTime` 返回 `dateBasisMs`）。**改归属口径只改这一处**。
- 参考轨不进 `getSleepHistory` / `getSleepRecordForDate` / `getSleepRecordByEndDate` / 时间流图 / 每日详情 / 统计。
- 睡眠奖惩锚点：**醒来日 − 1 天的计划就寝时刻**，不要再用「入睡小时 < 某值」的启发式（v9.42.1 已修过熬夜误判）。
- 准备入睡滚轮（`SleepDurationWheel`）只有一套实现，按时长/按时间共用；分钟步长统一 5 分钟。

### 3.4 导出格式 v2 与说明书

| 组成 | 位置 | 说明 |
|---|---|---|
| 说明书（人读） | `assets/www/data-dictionary.md` | **唯一维护点**，导出时 `fetch` 后嵌入 `meta.readme`，不再单独输出 `.md` |
| 字段字典（机读） | `app-auth.js` 的 `TB_EXPORT_FIELDS` | 与说明书第 2 节保持一致 |
| 特殊类型登记 | `app-auth.js` 的 `TB_SPECIAL_DATA_TYPES` | 新增特殊记录类型时此处 + 说明书第 6 节**两处**登记 |
| 兜底文本 | `app-auth.js` 的 `TB_DICT_FALLBACK` | 说明书读取失败时使用（`meta.readmeSource = 'fallback'`） |

- `exportData(options)` 支持 `{ from, to }` 范围导出，按本地整日边界；范围文件 `meta.scope.mode='range'`、文件名 `timebank_analysis_*`，**导入会被拒绝**（防片段当备份覆盖历史）。
- `meta.checksum` 给出 `earnSeconds / spendSeconds / netSeconds / derivedBalance / currentBalance / diffSeconds`；`diffSeconds` 应为 0。
- 余额自 v9.38.0 起由 `addTransaction` **单点更新**；历史 `balanceAfter` 可能带旧偏差，分析以 `transactions` 流水为准。
- 改导出后必做：说明书与 `TB_EXPORT_FIELDS` 对齐、特殊类型两处登记、不影响 `timestamp` 语义、回归旧备份导入、同步 `bump-version.ps1` 校验清单。
- 说明书现有 0~8 节；已知说明书与真实数据的不一致点见 `.trae/skills/timebank-data-reading/references/known-gaps.md`（如顶层 `amount` 与 `data.amount` 不一致的 8 条设备睡眠），**修说明书时顺便核对**。

### 3.5 数据问答与分析

- 回答「多少小时 / 哪天记录 / 睡眠情况」这类问题，先加载项目技能 `.trae/skills/timebank-data-reading`，按 `references/field-map.md`、`query-recipes.md` 查；不要凭字段名猜。
- 关键坑：集合字段名是 `txId` / `taskName`（导出才叫 `id` / `taskNameAtTime`）；`tb_daily` 结构是 `{ date, earned, spent }`，是缓存汇总，明细优先。
- 不要为了「回答一个问题」去改代码或加兜底。

---

## 4. 已知高危区域

### 4.1 清单

| 区域 | 风险 | 说明 |
|---|---|---|
| 睡眠时区 / 归属日 / 奖惩锚点 | 高 | 97.13.1、v9.42.1 均修过；改动前读 3.3 |
| 配额 + 自动检测补录 | 高 | 计时消费配额曾出错 |
| 习惯连胜 | 高 | 97.39.x 重构，合并奖励有合法手动余额补偿 |
| Watch 连接与同步 | 高 | 删除事件、跨设备 running、断线重连 |
| 金融利息 | 高 | 98.2.14 修过；与余额单点更新联动 |
| 交易语义字段 | 高 | 改 `timestamp` 语义会破坏增量同步 |
| 导出 / 导入兼容 | 中 | 改 `exportData` / `importData` / `repairAndMigrateData` 必须回归旧备份 |
| 通知体系 | 中 | v9.42.1 白名单 gate：`TB_NOTIFY_TYPES = {task, system, habitNudge, reminder}`，未知类型静默丢弃；新增通知必须归入这四类 |
| 通透强度 token | 中 | `_applyGlassTokens` 曾因循环引用与丢 `px` 单位整体失效；层 token 命名与单位不要随意改 |
| 性能红线 | 高 | 交易列表已达数千~上万条，任何动效不得对带 `backdrop-filter` 的卡片做 transform 缩放（实测卡顿） |

### 4.2 Watch 事件铁律

处理 `change` 时**永远不要假设 `change.doc` 存在**：云端删除事件下发 `Doc="{}"`，SDK 解析后 `change.doc === undefined`。
删除事件必须用 `change.docId` + 本地 `xxxCache`（业务 ID → docId）反查；四处回调统一 `const doc = change.doc || {}` 加固。违反会导致「开始同步很灵、结束/删除要等 5 分钟兜底」。

### 4.3 待优化：Watch 回推全量重渲染

`subscribeAll` 内 5 个集合的 `onChange` 无条件调 `updateAllUI()`，本机触发也重渲染 → 暂停/继续约 1 秒延迟、偶发卡顿。
方向（未实施，用户明确留待日后）：① 本机触发跳过全量重渲染；② `updateAllUI` 按需拆分 + `renderTaskCards` 的 `transactions.filter` 计数改为缓存；③ 核实 `pauseTask`/`resumeTask` 乐观更新是否被覆盖。

### 4.4 已下线，勿复活

- 液态玻璃第四态：`liquid-glass.js`、`liquid-glass` 主题/卡片风格/设置入口已于 v9.43.0 删除。
- 一次性迁移死代码（12 处，v9.38.2 清理）：睡眠状态迁移、夜间计划污染修复、旧主题迁移、卡片顺序迁移、迷你卡开关迁移、AI 旧设置迁移等，不要再加回。
- 失效兜底层：`enrichTransactionForExport`、`__unwrapProfileData` / `__healProfileWrappers`、`__normalizeTxDoc` 反向补齐、云函数 `ensureIndexes()` 均已删除。
- 刻意保留：v9.1.0 `dailyChanges` 首次云端迁移（有云端写入副作用，作新装/空云端兜底）、`aiCompanion` 幽灵卡片过滤。

---

## 5. CloudBase

| 项 | 值 |
|---|---|
| 环境 ID | `cloud1-8gvjsmyd7860b4a3`（由 `config/config.production.json` 与 `cloudbaserc.json` 管理，勿散落硬编码） |
| 云函数根目录 | `cloudbase-functions` |
| 运行时 | Nodejs18.15 |

| 集合 | 用途 |
|---|---|
| `tb_profile` | 用户资料 / 余额缓存 / 睡眠设置 |
| `tb_task` | 任务 |
| `tb_transaction` | 交易（自定义安全规则，查询必须带 `where({ _openid })`） |
| `tb_running` | 运行中任务 |
| `tb_daily` | 每日缓存汇总 `{ date, earned, spent }` |
| `tb_ai_*` | AI 相关 |

| 云函数 | 用途 | 超时 |
|---|---|---|
| `tbMutation` | 统一数据变更（17 个 action，含 `saveProfileMerge` 点路径白名单更新） | 30s |
| `timebankSync` | 增量查询 | 30s |
| `timebankAI` | AI 洞察 / 对话 / 伙伴 / 认知 / 生图转发 | 120s |
| `timebankTaskLock` | 分布式任务锁（60s TTL） | 10s |
| `generateTaskImage` | 生图桥（部署在 plan 环境，HTTP 访问 + 共享密钥） | 120s |

- 生图链路（A2）：`timebankAI` → `ai-inspire-plan` 的 HTTP 访问服务 `/generateTaskImage`；`TB_IMAGE_BRIDGE_URL` / `TB_IMAGE_BRIDGE_SECRET` 只放环境变量，`cloudbaserc.json` 中为空占位。
- plan 环境生图桥用 `@cloudbase/node-sdk` 的 `SYMBOL_CURRENT_ENV`（当前版本 `DYNAMIC_CURRENT_ENV` 为 `undefined`），并启用 `cloudbase` 组的 `hy-image-v3.5-preview`。

- Web SDK `callFunction` **不会**自动注入 `context.OPENID`，统一用 `context.OPENID || event._openid || event.data?._openid`。
- 部署优先级：CloudBase MCP → `tcb fn deploy <name> --force` → 控制台手动粘贴。CLI 授权可能要等 1 分钟。
- 写入一律走 `tbMutation`，余额用 `_.inc()` 原子更新；不要在前端直写交易集合。

---

## 6. 版本、发布与日志

### 6.1 `bump-version.ps1`

```powershell
powershell -ExecutionPolicy Bypass -File bump-version.ps1 9.44.0
```

脚本自动完成：
1. 从 `app-1.js` 读当前 `APP_VERSION`；
2. 替换版本位置：`index.html`（title / 副标题 / 关于页）、`app-1.js`、`sw.js`（注释 + `CACHE_NAME`）、`build.gradle`（`versionName`，`versionCode` 自动 +1）、`AGENTS.md` 当前版本；
3. 双端同步 6 项：`index.html`、`sw.js`、`manifest.json`、`data-dictionary.md`、`css/*`、`js/*`；
4. diff 强校验 12 个文件（注意：`ai-voice.js` / `time-bot.js` / `time-bot-engine.js` / `config-manager.js` / `qps-limiter.js` / `sw-register.js` 目前只靠 `js/*` 全量复制，不在 diff 清单内，新增关键文件时应补进脚本）；
5. 旧版本号残留扫描。

注意事项：
- 脚本通过**反引号包裹的纯版本号**定位本文件的当前版本行，因此本文件必须保留一个形如 `` `v9.45.0` `` 的当前版本标记，不要改成别的写法。
- 历史注释（`// [v9.15.1] …`）与历史日志条目不会被改，也不要手改。
- 用户日志条目必须在运行脚本**之前**写入 `index.html` 关于页 `<details>` 顶部。
- 脚本不做 git、不构建安装。

### 6.2 日志

| | 用户日志 | 技术日志 |
|---|---|---|
| 位置 | `index.html` 关于页 `<details>` 顶部（`version-history-item`） | `docs/version-changelog.md` 顶部 |
| 受众 | 终端用户 | 开发者 + 后续 AI |
| 写法 | 用户价值导向，3~8 行，避免术语 | 根因 / 方案 / 收益，10~30 行要点 |
| 保留 | 最近 22 个版本 | 全部版本 |

技术日志入选门槛（命中任一即写）：数据完整性风险；跨设备/跨平台行为变更；架构或配置重构；性能显著变化（≥30%）；涉及 2 处以上代码的历史 Bug 修复。纯 UI / 改名 / 注释不写技术日志。

顺序：`git status --short` → 判断门槛 → 写用户日志 → 写技术日志 → `bump-version.ps1` → 询问是否润色 → 提交推送。

---

## 7. 代码风格

- JavaScript：Vanilla、全局函数、内联 `onclick`；新增代码用 `const`/`let`；关键修复注释标版本（`// [v9.43.x] 修复…`）。
- 同类逻辑只允许一份实现（余额单点、时间语义单点、睡眠归位单点是范例）；新增「判定 / 换算 / 归位」前先全库搜是否已有唯一入口。
- CSS：单文件 `main.css`，用 CSS 变量做设计令牌；主题覆盖需同时考虑 `[data-theme="dark"]` 与 `body.glass-mode`，且权重必须高于全局规则。
- Android：WebView 通过 `WebViewAssetLoader` 映射 `https://timebank.local`；新增桥方法同步 `WebAppInterface` 与前端守卫。
- 删除任何函数前全库搜调用点（历史 `showFieldError` / `__unwrappedDoc` 都因漏搜导致过 `ReferenceError`）。

### 7.1 说明弹窗（统一帮助入口）

**说明弹窗** = 标题旁边那个「?」圆圈按钮点开的统一信息弹窗，唯一实现如下，不要再复制一套：

| 组成 | 位置 | 说明 |
|---|---|---|
| 打开 / 关闭 | `showInfoModal(title, content, opts)` / `hideInfoModal()` | `assets/www/js/app-reports.js`（`[v5.2.0]` 起） |
| DOM 容器 | `#generalInfoModal`，内含 `#generalInfoModalTitle`、`#generalInfoModalContent` | `assets/www/index.html`（`[v5.2.0]` 起） |
| 可选第 3 参 | `opts = { icon, subtitle }` | 传入后切换为「睡眠报告同款」居中大图标抬头（目前仅「屏幕时间报告」用），不传则保持左标题 / 右关闭 |
| 触发按钮 | `class="info-button"` 的「?」圆圈按钮 | 与标题同排；设置项里需 `event.stopPropagation()` 防止误触整行 |
| 主题适配 | `body.glass-mode #generalInfoModal` 等 | `css/main.css` 已覆盖暗色与通透态，弹窗内容无需单独适配 |

规则：
- **新增任何帮助 / 解释 / 功能说明类内容，一律复用说明弹窗 `showInfoModal`，不要再造新弹窗、新函数或新「?」交互。**
- 内容用 HTML 字符串直接传给 `content`（内部 `innerHTML` 注入），标题用纯文本。
- 现有使用场景（示例，非全部）：新手引导（`app-1.js`）、任务类型说明（`app-2.js`）、每日详情 / 习惯戒除 / 习惯养成说明（`app-reports.js`）、睡眠时间管理说明与失败详情（`app-sleep.js`）、获取倍率 / 时间金融 / 利率 / 自动检测 / 屏幕时间报告 / 分类修复等（`app-systems.js`）。

### 7.2 数字选择器（统一术语与分类）

**数字选择器** = 页面上一切「改一个数字」的入口。统一术语：

| 术语 | 含义 |
|---|---|
| **数值槽** | 一个数字的完整单元 = 两条槽边 + 中间数字 |
| **槽边** | 数值槽左右两条竖线本身（成对出现，不单指一根） |
| **数字滚轮** | 数字选择器的长按模式：长按数字后就地展开成可拖拽 / 惯性 / 吸附的一列 |
| **数字菜单** | 数字选择器的点按模式：点按数字就地弹出分段网格浮层，点选即提交 |

旧称「数字滚轮 / 步进器 / 数值输入框」一律改用「数字选择器」；代码用 `sdp` 前缀、`data-sdp-scene` 标记场景。

槽边颜色固定为主题蓝：亮色 `#2196f3`，夜间 / 通透 `#64b5f6`；**不随主题变成灰 / 白**。

分类采用**两轴三类**，不要再用「有限 / 无限 / 循环」三级并列：

| 分类 | 判定标准 | 适合的交互 |
|---|---|---|
| **封闭数字**（Bounded） | 值域固定，首尾**不**相接，越界夹紧 | 数字菜单（分段铺满值域） |
| **循环数字**（Cyclic） | 值域固定，首尾**相接**，越界回绕 | 数字滚轮 |
| **开放数字**（Open-ended） | 无硬上界，只有业务**软上限** | 数字菜单 + 软上限 |

判定规则：
- **循环是封闭的子类**：循环数字一定封闭，封闭数字不一定循环。「无限 / 有限」说的是值域封闭性，「循环 / 不循环」说的是首尾是否相接，二者正交，不能并列为三级。
- 判定顺序：先问「有没有硬上界」——有则归封闭类；再问「越界是回绕还是夹紧」——回绕是循环，夹紧是封闭；没有硬上界才是开放类。
- 时刻（0–23 时 / 0–59 分）是循环；时长里的「分」是封闭但要向「时」进位，且不进位到天；「日 1–当月天数」依赖年月，属条件封闭。
- 开放类的上限是业务软上限（如次数 1–99），只做提示与夹紧，不改成语义硬边界。

交互约定：
- **点按**数字 → 数字菜单：就地浮层分段网格（当前值高亮，点选即提交）。
- **长按**数字 → 数字滚轮：数字就地展开成列（拖拽 / 惯性 / 吸附），不要再造第二套滚轮。
- 触发的长按 / 点按判定统一在 `__sdpBindDigits`：按住时长取 `pointerup` 的事件时间戳，主线程繁忙时也不会把长按误判成点按；位移超过死区则取消本次触发。
- 数值槽需阻止 `contextmenu` 与文本选择，避免长按被系统菜单打断。
- 各场景绑定必须显式传入自身上下文（`__TASK_WHEEL_CTX` / `__BD_WHEEL_CTX` / `__SLEEP_WHEEL_CTX` / `__SLEEP_COUNTDOWN_WHEEL_CTX` / `__DTW_CTX`），禁止依赖 `__sdpBaseCtx` 的打开时序。
- 两条路径共用同一 `scene`、同一取值与落库路径；隐藏输入框仍是唯一数据源。

各场景归属：

| 场景 | 归属分类 |
|---|---|
| 补录-时刻 时 / 分 | 循环数字 |
| 睡眠-计划就寝 / 起床 时 / 分 | 循环数字 |
| 任务计时-时长 分、补录-时长 时 / 分 | 封闭数字（进位 / 不进位到天） |
| 补录-年（当前年份 ±10，21 项）、补录-月（1–12） | 封闭数字 |
| 补录-日（1–当月天数） | 封闭数字（条件封闭） |
| 睡眠-目标时长 / 容差、小睡时长（10–120）、小睡奖励（0–60） | 封闭数字 |
| 屏幕时间-限额 时 / 分、手动分钟 | 封闭数字 |
| 倍率 / 利率等离散档位 | 封闭数字（离散） |
| 任务计时-时长 时（0–99 软上限）、补录-次数（1–99 软上限） | 开放数字 |
| 周期额度 / 习惯每日上限 / 计划天数（≥1） | 开放数字 |
| 提醒-相对时长（时无界 + 分 0–59） | 开放数字 + 封闭数字 |
| 导出范围（枚举分段，非数字） | 不属于数字选择器 |

实现落点（勿复制第二套）：

| 组成 | 位置 |
|---|---|
| 数字滚轮（长按） | `assets/www/js/app-sleep.js` `__sdpOpen` / `__sdpPickSlot` / `__sdpCancel` / `__sdpCollapse` |
| 数字菜单（点按） | `assets/www/js/app-sleep.js` `__sdpGridOpen` / `__sdpGridCommit` / `__sdpGridClose` |
| 场景绑定与取值 | `assets/www/js/app-2.js`（`data-sdp-scene`，如 `bdCount` 走 `__bdGetCount`） |
| 数值槽 / 槽边样式 | `css/main.css`（`.sdp-field` / `.sdp-box` / `.sdp-num` / `.bd-count-row`，槽边令牌 `--sdp-bar`） |

---

## 8. 安全

- 所有数据变更走 `tbMutation`；余额 `_.inc()` 原子更新，云函数串行化天然互斥。
- `timebankTaskLock` 提供任务级 60s TTL 锁，用于跨设备互斥。
- API Key 只放云函数环境变量，禁止进前端。
- 签名密钥、`.jks`、激活码文件已被 `.gitignore` 忽略，**严禁入库**。
- `tb_transaction` / `tb_daily` 查询必须带 `_openid`，不要写全表查询。

---

## 9. 速查

**常搜符号**

| 需求 | 关键词 |
|---|---|
| 任务 | `renderTaskCards`, `startTask`, `stopTask`, `pauseTask`, `resumeTask` |
| 交易 | `addTransaction`, `writeTransaction`, `__normalizeTxDoc` |
| 余额 | `balance`, `financialSystem`, `updateCachedBalance` |
| 睡眠 | `sleepSettings`, `settleNightSleepReward`, `getSleepTracksByRole` |
| 屏幕时间 | `screenTime`, `collectScreenTime` |
| 自动检测 | `autoDetectAppUsage`, `recordAutoDetectRawUsage` |
| 习惯 | `rebuildHabitStreak`, `computeHabitStreakFromTransactions` |
| 同步 | `subscribeAll`, `unsubscribeAll`, `manualSync`, `flushMutationQueue` |
| 导出 | `exportData`, `loadDataDictionary`, `TB_EXPORT_FIELDS` |
| 通知 | `TB_NOTIFY_TYPES`, `showNotification` |
| 说明弹窗 | `showInfoModal`, `hideInfoModal`, `generalInfoModal`, `info-button` |
| AI | `AI_BRAIN`, `VoiceCommand`, `TimeBot` |

**常用命令**

```powershell
# 设备
& "D:\SDK\platform-tools\adb.exe" devices
# WebView 日志
& "D:\SDK\platform-tools\adb.exe" logcat -v time -s chromium:D WebAppInterface:D TimeBank:D
# 确认安装时间
& "D:\SDK\platform-tools\adb.exe" shell dumpsys package com.jianglicheng.timebank | findstr lastUpdateTime
```

**关键文件**

| 文件 | 用途 |
|---|---|
| `assets/www/data-dictionary.md` | 导出说明书（唯一维护点） |
| `.trae/skills/timebank-data-reading/` | 数据字段地图、查询配方、已知不一致 |
| `docs/version-changelog.md` | 全部版本技术记录 |
| `bump-version.ps1` | 版本号 + 双端同步 + 校验 |
| `install-to-device.ps1` | 手动一键构建安装（AI 默认直接执行命令，不依赖此脚本） |

**紧急排查**

| 症状 | 先查 |
|---|---|
| 应用无法启动 | `adb logcat` → `index.html` 语法 → JS 加载顺序 |
| 数据不同步 | 网络 → 环境 ID → 云函数是否部署 → Watch 状态 |
| 余额异常 | 是否重复交易 → `pendingRegistry` → 跨设备冲突 → 导出 `checksum.diffSeconds` |
| 时间显示异常 | 是否绕过了 `formatRecordTime` → `resolveTransactionTime` 判定 |
| 睡眠归属错一天 | 「这一夜 = businessDate − 1」是否被破坏 → `dateBasisMs` |
