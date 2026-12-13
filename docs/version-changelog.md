# TimeBank 版本更新日志（完整技术记录）

> 本文档记录所有版本更新，包括用户可见功能、技术修复、架构调整与内部优化。
>
> 用户-facing 的精简版本请见 `index.html` 关于页。

## v9.45.0 (2026-12-11) — 新功能「时限」：按时 / 超时判定 · 超时基础五折 · B 方案连带 · 报表与导出 · 应用内闹钟重构

### A. 数据与判定
1. 任务新增 `deadline: { enabled, time: "HH:mm" }`；仅获得类任务保存，消费类整块隐藏。老任务无该字段 → 默认关闭，行为不变。
2. 记录新增 `onTime`（Boolean|null）/ `deadlineSnapshot`（`YYYY-MM-DDTHH:mm:00`）/ `paidBase`（秒）/ `paidHabit`（秒）；`__normalizeTxDoc` 对老记录只做读取侧默认（`onTime=null`），不写回云端。
3. 唯一判定入口 `tbDeadlineEvaluate(task, judgeMs)`（app-2.js）：`judgeMs ≤ 当日时限` 即按时（等于截止时刻算按时）；业务日取判定时刻的本地日期，跨零点先归日再比较。
4. 判定时刻：计时类 `startAt`（`buildRunTiming` 反推含暂停区间的真实起点）、计次类完成时刻、补录只认用户填写的发生时刻（未填 → `onTime=null`，不判定）。

### B. 计算与连带（B 方案）
5. 唯一奖励计算入口 `tbDeadlineSettle(task, judgeMs, fullBase, fullAmount)` + 唯一常量 `LATE_BASE_RATIO = 0.5`；超时只对「不含目标加成的基础」向下取整五折，目标加成 0、习惯奖励 0，四个字段一起落库。
6. `processNormalCompletion` / `processHabitCompletion` / `saveBackdate` 三处入账路径全部改走同一入口；未开时限或按时记录金额与升级前完全一致。
7. 习惯打卡（`hasHabitValidCompletionOnDate`）、连胜（`rebuildHabitStreak` / `computeHabitStreakFromTransactions`）、习惯奖励（`finishHabitCompletionReward` / `triggerHabitRewardCheck`）、周期额度（`getHabitPeriodInfo` / `isHabitPeriodMet`）只认 `onTime !== false`；超时记录仍保留周期 → 连胜归零。
8. 每日完成上限不改：所有记录都算，含超时（唯一例外，防止反复刷半额基础）。

### C. 界面与文案
9. 编辑弹窗「获得时间」之后、「设置提醒」之前新增「限时完成」开关 + 时间槽（复用 `sdp` 数值槽，小时 0–23 / 分钟 0–59，默认 09:00）；关闭时整块收起不留空行；00:00 显示提示但不禁用。视觉为裸字段 + 左侧细竖线表示从属，不复用 `habit-settings` 的描边卡片，也不重复「时限设置」标题。
10. 开时限时默认建议「提前 30 分钟」提醒，仅在用户未设置提醒时写入，不覆盖已有提醒。
11. 卡片徽标：常态 `9:00 前`；当天已有超时记录变灰 `已超时`；按时完成后当天不显示（按 `deadlineSnapshot` 日期统计，跨零点正确；整列表一次扫描 + 缓存）。
12. 完成提示、补录超时确认、修改时限提示均按约定文案逐字实现；`showToast` 增加第二行小字能力。

### D. 报表与导出
13. 报告 KPI 新增按时率（按时 /（按时+超时））、超时次数、超时损失时长（≈超时记录的 `paidBase`）。
14. 导出字段字典与 `data-dictionary.md` 登记 `onTime` / `deadlineSnapshot` / `paidBase` / `paidHabit`。
15. 详情公式展示口径：超时记录不输出任何中文说明，统一渲染为「基础时间 × 外层倍率 ×0.5」；反推基础时间 = `paidBase ÷ 0.5 ÷ 外层倍率`，保证「公式算出来 = 右侧到账金额」，与其它倍率记录的公式视觉一致。

### E. 应用内闹钟（取代系统通知发声）
16. 新增唯一发声源 `AlarmRingService`（前台服务，`foregroundServiceType=mediaPlayback`）：`MediaPlayer` 单实例循环播放 `assets/alarm/radar.*`，缺失回退 `res/raw/tb_alarm_ring.wav`；重复触发只更新文案不叠音；通知渠道 `tb_alarm_ring_channel_v3` 置为静音，通知只做展示。
17. 新增全屏响铃页 `AlarmRingActivity`（锁屏可见、点亮屏幕、无标题栏）：只显示「时:分」+ 任务/提醒名称 + 停止/稍后；服务停止后界面自动退出，不留死界面；`onTaskRemoved` / `MainActivity.onDestroy` / `onDestroy` 均会停声，杜绝「退出应用还在响」。
18. 停止入口统一到 `AlarmRingService.stop/stopAll`：`cancelAlarmWithId`、`cancelTaskAlarm`、新增桥方法 `stopAlarmRing(int)` 全部经此；旧高优闹钟渠道 `tb_max_alarm_channel(_v2)` 在建渠道时顺手删除，避免残留渠道继续响。
19. 睡眠闹钟三选一（不启用 / 应用内 / 系统）互斥：切换时 `__cancelInAppSleepAlarms` 清应用内待触发闹钟与正在响的铃声，`__dismissSystemAlarmsQuiet` 只在确实排过系统闹钟（localStorage `tb_sleep_system_alarm` 有记录）时才发 `ACTION_DISMISS_ALARM`，避免切换选项就跳系统时钟。
20. 系统闹钟去重与静默：`setSystemAlarm*` 前先按固定标签 `DISMISS` 旧闹钟；所有 `ACTION_DISMISS_ALARM` 补 `EXTRA_SKIP_UI`，不再拉起系统时钟页面；新增桥方法 `dismissAllSystemAlarms()` 做互斥清理。
21. `MainActivity.onBackPressed` 改为先问前端 `window.__tbBackInterceptor()`（app-sleep.js 提供），数字网格/展开滚轮打开时由 JS 消费返回键，其它情况走原 WebView 回退。

## v9.44.0 (2026-11-30) — 任务模型收敛为四型 · 「达标」降为计时获得的目标开关 · 一次性数据迁移

### A. 类型模型与术语
1. 五类型收敛为四型：`reward`（计次获得）/ `continuous`（计时获得）/ `instant_redeem`（计次消费）/ `continuous_redeem`（计时消费）；内部值保持不变，只改中文显示名。
2. 新增一级归类：获得任务 / 消费任务；方向由 `type` 派生（`isEarnTask` / `isSpendTask`），不新增 `direction` 存储字段，避免双源。
3. 删除 `continuous_target` 类型及全部代码分支；旧任务一次性迁移为 `continuous` + `goal`。

### B. 目标能力（仅计时获得）
4. 新字段 `goal: { value, bonus }`，存在即开关；`hasGoal(task)` / `getTaskGoalSeconds(task)` / `getRunTargetSeconds(task, running)` 为全库唯一判定入口。
5. `stopTask` 的达标判定改为 `totalSeconds >= goal.value`，不再使用 `runningTask.achieved`，确保临时目标不会误发达标奖励。
6. 长按「开始」的 `tempTargetSeconds` 语义保持不变：只影响进度、徽章、提示与闹钟；`getRunTargetSeconds` 仍为「临时目标 > 任务级目标」。
7. 习惯计数统一为 `needTargetMet = hasGoal(task)`；旧 `continuous_target` 的「达标才计次」行为由目标能力承接。

### C. 数据与云端
8. 旧字段 `targetTime` / `bonusReward` 迁移进 `goal.value` / `goal.bonus` 后删除；缺失 `enableFloatingTimer` 的原达标任务补 `true`，保留显式 `false`。
9. `tbMutation.saveTask` 顶层新增 `goal`，与 `data` 快照双层一致；`timebankAI` prompt 改读 `goal`。
10. 迁移顺序：全量备份 → dry run → 云端转换 → 校验 → 所有设备更新到 v9.44.0。旧导出备份用独立脚本转换，App 内不保留旧类型兼容代码。

### D. 关联同步
11. 新手引导、任务类型帮助、演示任务、AI 任务画像、时间 Bot 计划时长、字段审计、导出说明书全部改读四型 + `goal`。
12. Android 原生无类型分支，不需要改；悬浮窗仍由 JS 传入 duration 与达标标记。

## v9.43.0 (2026-11-22) — 全局长按数字滚轮（补录 / 睡眠 / 提醒 / 导出复用一套）· 长按开始设本次目标 · 时间点统一 HH:MM · 分钟步长统一 5

### A. 交互组件：单列数字滚轮（app-sleep.js · `SleepDurationWheel`）
1. 「准备入睡」卡片的小睡/夜间闹钟，「按时长」与「按时间」的小时、分钟全部改为**长按数字就地展开**：同一根手指内完成长按→展开→滑动→松手确定，无弹窗、无遮罩、无确认按钮。
2. **只有一份滚轮实现**：`__sdpOpen(mode, scene, unit, …)` 由字段的 `data-sdp-mode` 分派；「按时间」仅复用 `setRange/format` 与 `__sdpWrite` 的时间字符串读写，未复制第二套逻辑。
3. 滚轮坐标制为**格号**（`count = (max-min)/step`），`checkTick()` 按跨越格数补发 tick；非长列表限速 `vCap = 0.05 格/ms`（≈每帧 1 格），快速甩动不出现数值成段跳变或漏格；音效/振动仍是「每跨一格」触发（32ms 节流 + 窗口末补发）。

### B. 两套模式数字对齐（main.css）
4. `.sdp-field` 统一为 `grid-template-columns: 54px 34px 54px 34px`：时长模式「数字 / 小时 / 数字 / 分」，时间模式「数字 / : / 数字 / 空」。列宽与顺序一致 → 切换模式时小时位、分钟位、分隔位坐标完全重合，长按展开锚点（`getBoundingClientRect` 中心）也随之一致；`.sdp-field .sdp-num` 改为 `width:100%; margin:0`，消除原 `-2px` 外边距带来的偏移。
5. 「按时间」数字补零显示（`06 / 45`），滚轮新增可选 `format` 钩子做同样补零，展开前后文本形态不变。

### C. 步长与最小值（口径变更）
6. 分钟列统一 **5 分钟一格**（夜间按时长、小睡按时长、按时间三处一致）；小时列仍 1 小时一格。
7. **小睡最小总时长由 10 分钟恢复为 5 分钟**（6 处 clamp 回改），5 分钟档可直接表达，不再需要特例。
8. 「按时间」分钟粒度由原 `<input type="time">` 默认的 1 分钟改为 5 分钟（本次明确要求）；若历史时刻不在 5 分钟档上（如 07:23），展开时就近归整为 07:25 并写回，保证「滚轮显示 = 实际值」。
9. 小睡 4 小时仍锁 0 分；0 小时时分钟列从 5 起。

### D. 性能
10. 仍只对数字槽位做 `transform/opacity` 合成层动画，不对带 `backdrop-filter` 的卡片做缩放或逐帧布局；面板重建前 `__sdpAbort()` 安全掐断进行中的展开。

### E. 睡眠报告表与时间口径（app-sleep.js · app-reports.js）
11. 报告表「计划 / 记录」两列改为同构（`sleepCardTableHtml`）；来源列跟随**计奖那条**的实际来源显示「记录」或「实际」，末列「结果」→「差值」（差值恒为 实际 − 记录）。
12. 数据区统一英文短写法 `22:30` / `8h15m` / `±35m`（表格、卡片条形起止、图表轴标签、报告抬头、近 7 日、总分）；成句说明仍用「点 / 分钟」。展示函数 `formatTimeHM()` 改为「HH点MM分」。
13. 导入实际睡眠弹窗**不再预填**记录睡眠值（原会把记录时刻当设备读数保存）；说明弹窗「彩色条」文案纠正为与实际条一致。

### F. 「分」→「分钟」全量统一（写侧 + 读侧）
14. 展示与交易 `description` 写入侧统一：时长「小时 / 分钟」、时刻「点 / 分」；覆盖 `stopTask` / `redeemTask` / `saveBackdate` / 额度分段描述 / 屏幕时间 / 习惯奖励 / AI prompt / 时间流轴标签。
15. **读侧正则全部兼容新旧两种写法**（`tbParseQuantitySeconds`、`parseTimeFromDescription`、`parseTransactionDescription` 的分段与倍率、`parseLegacySleepRange`），保证 4000+ 条历史 `xh xm` 记录时长反解、余额与 `checksum` 不受影响；`parseLegacySleepRange` 同时兼容「02:05~10:17」与「2点05分~10点17分」。
16. 窄位（饼图中心 / 角标 / 统计卡）保留 `8h15m` 紧凑写法，统一走 `formatTimeForPie`，同一界面不混排。

### G. 滑动开关规格统一（main.css）
17. `.switch` 统一 42×24、滑块 18px、行程 18px、过渡 0.18s；补 `[data-theme="dark"]` 与 `body.glass-mode` 未选中轨道色；删除习惯奖励里 `transform: scale(0.8)` 的旧写法（缩放会让滑块与轨道边缘发虚）。

### H. 「通透强度」滑块失效修复（app-reports.js `_applyGlassTokens`）
18. **根因（两处叠加）**：① 循环引用已删除的 `liquidAlpha` → 每次调用抛 `ReferenceError`，在第一个 token 处中断，五层 token 全部停止更新；② `blur` 丢失 `px` 单位 → `--g*-blur` 写成无单位数字，`backdrop-filter` 整条声明被浏览器丢弃。
19. 修复：恢复 `name === 'blur' ? v.toFixed(1)+'px' : …`；新增 `getGlassStrengthPercent()` 读取档位，避免 `0 || 90` 把 0% 档弹回 90%。

### I. 液态玻璃第四态下线
20. 删除 `js/liquid-glass.js`、`liquid-glass` 主题 / 卡片风格 / 设置入口与相关分支；卡片视觉回归纯色 / 渐变 / 通透三态，`CACHE_NAME` 加 `-nolg` 后缀确保旧缓存淘汰。

### J. 本轮一并入库的云端与原生改动
21. `tbMutation` 新增 `saveProfileMerge`：仅允许 `sleepSettingsShared.*` 白名单标量字段按点路径 `update`，两端同改不同项不再互相覆盖；兼容历史 `{ $set: … }` 包装体；前端 `DAL.saveProfileFields()` 对接。
22. 睡眠增量对账补拉 `tb_profile`；Watch `init` 快照也应用睡眠状态 / 设置（断连重连后无需等下一次写入）。
23. `AndroidManifest` 补 `ACCESS_NOTIFICATION_POLICY`（不声明则系统「勿扰访问」列表不显示本应用）；开机自启以 SharedPreferences 为唯一权威源并迁移旧 localStorage 值；`BootReceiver` 加日志与 `startActivity` 异常捕获；保活常驻通知文案中文化；TimeBot 新增总开关（关闭后不加载引擎 / 不播动画）。

### K. 通用长按数字滚轮（app-sleep.js · `__dtwEnhanceAll` / app-2.js / app-auth.js / app-reports.js）
24. 把「准备入睡」那套长按滚轮**通用化**：全局扫描页面内所有原生 `input[type=date|time|datetime-local]`（含动态创建的弹窗），长按就地展开单列滚轮；**原 input 仍是唯一取值来源**，滚轮只写值并派发 `input/change`，既有脏标记、联动、预览、校验与落库路径全部不变。程序改写值后统一走 `__dtwRefresh()` 同步显示。
25. 覆盖面：补录任务（日期 + 开始/结束时刻，两栏同屏）、睡眠补录（入睡/起床的日期与时刻）、导入实际睡眠、睡眠计划、习惯提醒时间、导出范围起止日期。补录弹窗以「最后一次被拖动的栏位」决定提交口径（时长 / 起止），默认按时长。
26. 甩动手感方案 B：松手后不做无限惯性，而是「速度投影目标格数 + 限距缓动」，按列类型限制最大步数；轻点展开的滚轮拖动松手只吸附、不收起，点数字才确认。
27. 导入实际睡眠弹窗新增「入睡差 / 醒来差 / 时长差」固定三行说明（缺数据保持「—」，弹窗高度恒定），并移除「数据来源设备」输入（落库字段结构不变）。
28. 弹窗底部按钮统一 `.modal-footer` 规格（main.css），替换各弹窗散落的内联 flex 样式。

### L. 任务「本次目标时长」（app-2.js）
29. 标准任务卡长按「开始」→ 打开本次目标面板，临时目标只写入 `runningData`，不写回任务；`getRunTargetSeconds()` 为全库唯一读取点（临时目标 > 任务级目标，都没有则正计时）。
30. 临时目标只影响进度、徽章、达标提示与闹钟，**金额与习惯计数一律不变**；离线恢复时临时目标秒数为 0，登录态由云端 `runningData` 带回。
31. 计时徽章 `formatKpiTimeCompact(seconds, { keepSecondsUnderHour: true })`：不足 1 小时保留秒（5m30s），有小时仍省略秒；默认调用方行为不变。

### M. 时间点全库统一 HH:MM（app-reports.js · app-1.js · app-auth.js · ai-brain.js · ai-service.js）
32. `formatTimeHM()` 由「HH点MM分」改为 24 小时制 `HH:MM`（两位补零）；时长仍用「小时 / 分钟」。同步覆盖评分明细、AI prompt、时间流轴标签、演示任务名、睡眠卡片与图表。
33. 读侧解析（`parseLegacySleepRange` / `parseTransactionDescription` / `tbParseQuantitySeconds`）继续兼容旧「点/分」与新旧时长写法，历史 4000+ 条记录反解、余额与 `checksum` 不受影响。

### N. 跨设备睡眠删除与撤回（app-1.js · app-sleep.js · app-2.js）
34. **根因**：Watch `change` 的删除事件 `change.doc` 为空，原集中读取 `c.doc.data` 的睡眠变更检测在删除时抛错/漏判，导致另一台设备删除睡眠记录后本机卡片不刷新。
35. 修复：在 `docChanges` 各分支**就地打标** `__sleepChanged`（删除分支用删除前本地对象判定），循环后再统一失效缓存并刷新睡眠 UI；刷新异常吞掉不影响同步。
36. 撤回睡眠记录：改为**云端删除成功后才回滚本地余额**（失败本地不动），删除错误的 `removeFromTransactionIndex(txId)` 调用；新增唯一后处理 `__afterSleepRecordRemoved` → `settleNightSleepReward` 幂等归位（调用前记录必须已从 `transactions` 移除）。
37. 睡眠/小睡记录使用专属撤回提示（参考轨不计入余额，不再说「影响余额和任务完成次数」）；近 7 日小睡条形图点击复用夜间报告弹窗。

### O. 卡片飞行动画（app-1.js）
38. `MORPH_PAIRS_*` 的标题改为 `single: true`：去掉源克隆淡影，只保留目标克隆全程可见地从迷你位飞向标准位；`_copyVisualStyles` 补回脱离玻璃祖先丢失的白色文字，消除重影与颜色跳变。

### P. 规则与项目技能
39. `AGENTS.md` 按源码实测重写校准（目录权威源、数据模型、睡眠术语与唯一入口、Watch 铁律、CloudBase、发布流程）。
40. 新增 `.trae/skills/timebank-data-reading`（字段地图 / 查询配方 / 已知不一致），供数据问答按真实字段作答。

## v9.42.1 (2026-11-03) — 通知治理（白名单 gate + 双开关）· 睡眠奖惩锚点算法 C · 跨设备完成通知 · 保活冷启动 FATAL 修复 · 原生四项

### A. showNotification gate 缺陷与白名单重构（app-reports.js）
1. **根因**：旧 gate 只放行 `'achievement'` 等少数类型，`info/success/warning/error` 四类调用（60+ 处）被**静默丢弃**——通知体系实际半失效。
2. 重构为白名单 `TB_NOTIFY_TYPES = {task, system, habitNudge, reminder}`：`task`/`system` 分别受设置页新开关 `taskNotifyEnabled` / `systemNotifyEnabled` 控制（**通知设置拆成两个开关**），`habitNudge` 受原习惯提醒开关控制，`reminder`（失败/同步异常类）常开；未知类型丢弃并 `console.warn`。
3. 64 处死调用处置计数：**删 27 / 改 toast 29 / 改 alert 3 / 改归 task/system 6**；`toggleAchievementNotifications` 全库删除，无 `'achievement'` 残留（已扫描）。

### B. 通知文案统一（app-2.js / app-sleep.js / app-systems.js / app-auth.js）
4. 任务完成通知改为「起止时间 + 时长 + 奖励/消费额」；睡眠、小睡、撤回、删除、开始恢复、达标等通知格式对齐（时间列统一走 `formatRecordTimeHM`，不再出现占位时刻）。

### C. 睡眠奖惩锚点算法 C（app-sleep.js）
5. **根因**：旧逻辑以"入睡日"为锚、仅 00:00-05:59 回退一天，熬夜后上午入睡（如 09:11）被误判"早睡奖励"（实测偏差 600→24480 秒量级）。
6. 改为**锚点 = 醒来日 − 1 天的计划就寝时刻**（对齐术语表铁律「这一夜 = businessDate − 1 天」），删除 `<6` 小时启发式；起床分支同源错误（18 点后醒来推次日误判早起奖励）一并移除。

### D. 跨设备完成通知（app-1.js）
7. Transaction watch add 分支新增 `notifyRemoteTaskCompletion()`：真实任务交易 + `clientId` ≠ 本机 + 入账时刻距今 ≤60s 新鲜度 + 会话级 Set 去重（>500 清空，仅内存）；冷启动拉历史/远端补录不补弹；异常吞掉不影响同步。

### E. KeepAliveService 冷启动 FATAL 修复（Java）
8. **根因**：保活关闭时 `MainActivity.onCreate` 无条件 `startForegroundService`，服务关闭分支不履约 `startForeground` → 10 秒后 `ForegroundServiceDidNotStartInTimeException` 整 App 闪退。
9. 修复：`startService()` 入口门控（未启用直接 return）+ `onStartCommand` 关闭分支先 `startForeground` 履约再 `stopForeground+stopSelf`，双保险。

### F. 原生四项（批次 5）
10. 保活常驻通知**默认关**（`keep_alive_enabled` 默认 `false`）；设置控件 `keepAlivePermissionToggle` 移入「启动与后台」组（**id 不变**，绑定未断）。
11. 闹钟勿扰真穿透：新增桥 `isNotificationPolicyAccessGranted()` / `openNotificationPolicySettings()`（跳 `ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS`）；高优渠道**换 ID `tb_max_alarm_channel_v2` 并删除旧渠道**（渠道授权不追溯，必须重建）。
12. 通知点击 `FLAG_ACTIVITY_CLEAR_TASK → SINGLE_TOP`（不再冷启动重载 WebView）；悬浮窗常驻通知中文化（标题「TimeBank · 计时运行中」+ 任务名与已计时长）。

### G. 习惯提醒本地错峰（批次 4，app-2.js）
13. 触发阈值 = `habitNudgeTime + hash(deviceId) % 10 分钟`（午夜封顶 23:59）。**这是错峰不是真去重**：两端仍可能各弹一次，只是不再同分钟齐响。

## v9.41.2 (2026-10-21) — 每日详情第三行时间口径统一：持续类任务显示起止分段 + 睡眠显示入睡~醒来

> 背景：每日详情第三行此前只调用 `formatRecordTimeHM()` 取单一 `occurredAt` —— 计时类实际显示的是"结束时刻"，睡眠显示的是"入睡时刻"，与第二行/时间流图口径不一致。

### A. 持续类任务：起止分段
1. 新增 `SIGNIFICANT_PAUSE_THRESHOLD_MS = 10 分钟`（全库唯一常量），并抽出 `splitBySignificantPauses()`；**时间流图 `getMultiDayFlowSlots` 与每日详情共用同一实现**，删除流图内部重复的阈值/过滤代码，分段行为保持不变。
2. 新增 `getContinuousTaskSegments(t, task)`：
   - 锚点语义复用 `getReliableOccurredMs`；`entryMode='backfill' && timeSource='user'` 时 `occurredAt` 是**开始**，结束 = 开始 + 活跃时长；
   - 其余情况 `occurredAt` 是**结束**，开始 = 结束 − 活跃时长 − **全部暂停时长**（短暂停也加回，保证整体区间真实）；
   - 活跃时长优先 `quantitySeconds` / `rawSeconds`（不含奖励与倍率），缺失时回退 `extractRealDurationFromTransaction()`；
   - 时刻不可信（`—:—`）、任务已删除、时长无法解析 → 返回 `null`，沿用原单一时刻展示。
3. 每日详情第三行按段输出 `HH:MM~HH:MM`，多段用 `、` 连接（A 方案全部平铺）；跨零点不加日期前缀。

### B. 睡眠（夜间睡眠 + 小睡）
4. 新增 `getSleepRecordTimeRange(t)`：优先 `sleepData.startTime / wakeTime`，老格式（无 `sleepData`）回退 `parseLegacySleepRange()` 解析描述，解析不到返回 `null`。
5. 第三行改为 `入睡~醒来`；同时移除第二行开头的重复区间（`22:30~06:30 8小时 ×1.5` → `8小时 ×1.5`），第二行保留时长与倍率。参考轨（实际睡眠）按自身起止显示，便于对比。

### C. 数据补全
6. `continuous_redeem`（计时消费）结束写交易时补存 `pauseHistory`，使新记录的起点可按真实暂停区间还原。

### D. 范围与限制
7. 仅改每日详情；历史页 / 系统任务历史 / AI 今日清单未动，避免超范围回归。
8. 不触碰 `timestamp / occurredAt / businessDate` 语义，不影响增量同步、结算与导出。
9. **已知限制**：本次之前生成的计时消费记录没有 `pauseHistory`，只能按「结束 − 活跃时长」估算（暂停过的老记录起点会偏晚）；时刻未知仍显示 `—:—`。

## v9.41.1 (2026-10-05) — 睡眠报告重构（适配「记录/实际」双轨）+ 卡片条形图改显差值

> 背景：v9.41.0 让一夜可以并存两条平级睡眠记录，但睡眠报告仍按"一夜一条"的旧假设渲染，出现 4 处**真实错误**（不是观感问题）。本版把报告重构到新体系上，并让卡片把"实际时刻"改成"差值"。

### A. 修掉的 4 处真实错误
1. **参考轨被伪造分数** —— `rebuildSleepResultFromRecord()` 在 `details` 为空时按时间 `calculateSleepReward()` **现算**一份奖惩；而只作参考、不发奖励的那条 `details` 恒为 `null` → 报告会给它显示一个**根本不存在的奖励分**。现改为**只认账本**：`record.isReference === true` 直接返回 `null`，禁止现算。
2. **两套报告倍率口径不一致** —— 旧式 `showSleepReportModal()`（7 日图点行入口）总分**不乘**倍率，卡片版 `buildSleepCardNightReportHtml()` **乘**倍率 → 同一夜两个入口两个总分。现**收敛为一套渲染**：`showSleepReportModalFromElement()` 改为构造 `_sleepCardReportCtx` 后走 `renderSleepCardReportModal('night')`。
3. **报告总分 ≠ 账本入账** —— 旧算法"各分项 `Math.round` 后相加 ×倍率"与账本 `details.totalReward`（已含倍率）存在四舍五入顺序差异。现**总分口径单点**：优先直接取 `details.totalReward`，账本缺明细时才回退旧算法。
4. **取数对象缺轨道身份（D1/D4 的根因）** —— `getSleepRecordByEndDate()` / `getSleepRecordForDate()` / `getSleepHistory()` 返回体均**缺 `source` / `isReference`**，下游无法判断"这条是记录睡眠还是实际睡眠"；7 日图还把它 `JSON.stringify` 进 `data-record` 传给报告。现三者统一补齐（含 `deviceName`；`getSleepHistory` 另补 `amount`/`type`，使 AI 侧可核对 `reward = amount/60` 而不必靠 amount 反推时长）。

### B. 统一入口：按「角色」取一夜两条
5. 新增 `getSleepTracksByRole(wakeDateStr)` 取代 `getReferenceSleepForNight(wakeDateStr)`：返回 `{ record, device, credited }`，按**角色**（`source === 'device'` = 实际睡眠）而非"计奖 / 参考"拆分。**理由**：当 `sleepRewardBasis === 'actual'` 时计奖那条就是实际睡眠，若仍按"计奖 / 参考"画图，虚线会标在**记录**时刻上、标签却写"实际比记录晚 10 分钟"，**位置与标注错位**；按角色拆分后语义永远成立。
6. 配套 `formatSleepDelta(diffMin)`：`+10m` / `-20m` / `+1h10m` / `0m`。
7. `settleNightSleepReward()` / `isSleepReferenceTx()` / `getSleepRecordByEndDate()` 仍是**唯一归位与判定入口**，本次未改其语义。

### C. 首页睡眠卡片条形图
8. **条内两个"实际时刻"做「值替换」**：`23:10` / `06:15` → `+10m` / `-20m`（差值 = 实际 − 记录，**与奖励依据无关**）。**位置 / 锚点（`inside anchor-left|right`，贴虚线朝条内延伸）/ 字号 / 颜色全部不变**，只换文字 → 视觉骨架零变化。
9. 顺带修 v9.41.0 的一处不一致：条形跨度画的是记录条、时长文字却写参考轨的 `pDurStr`（对不上）→ 改为与跨度同源。
10. 无对照记录或开关关闭 → 完全走原渲染分支，**零变化**。

### D. 睡眠报告正文
11. 该夜两条并存时表格为 `项目 / 记录 / 实际 / 差值`（**删掉「计划」列**、**「结果」列改为「差值」**）；无双轨时保持原 `项目 / 计划 / 实际 / 结果` 表。
12. **两条轨不加粗**（用户定），只靠 `.sleep-report-lead` / `.sleep-report-ref` 的**颜色深浅**区分；**差值列中性色** `#607D8B`（差值是观测事实、不是奖惩结论，沿用红绿会误导）。三条新类均补 `body.glass-mode` 覆盖 —— 权重必须高于全局 `body.glass-mode th/td` 规则，否则通透模式下会被刷白。
13. 抬头新增身份胶囊 `.sleep-report-src`（`按「记录睡眠」结算` / `按「实际睡眠」结算`），**仅两条并存时出现**。不加计划小字、不加「结算」标签、不加表格脚注（用户明确要求删除）。

### E. 清理与范围
14. 删死 CSS `.sleep-report-details` 4 条（JS 已不再产出该类，全库 0 匹配）。
15. **本期不动**（用户定）：近 7 日视图的条形本身；小睡报告（小睡不参与归位、无参考轨）。
16. 取舍：不提供"单独打开参考轨报告"的入口 —— 报告永远以该夜**计奖那条**为正文，参考轨只在表格里作对照，避免出现"没有分数的空报告"。

## v9.41.0 (2026-10-03) — 实际睡眠数据（导入设备实测入睡/醒来）+「实际/记录」术语定稿 + 平级记录与奖励依据

> 背景：睡眠记录一直是「用户点击入睡/醒来」的**动作时刻**，不是真实睡着/醒来的生理时刻。
> 本版新增"从外部设备导入实际时刻"的能力，并借此把睡眠数据模型里长期含糊的"两种时刻"一次性说清。

### A. 术语定稿（全库统一，已写入 AGENTS.md）
1. **记录睡眠** = 用户给的时刻（实时点按 / 事后补录）；**实际睡眠** = 设备实测的时刻。**「精准/精确睡眠」废弃**。
2. 禁用「设备记录的入睡时间」（歧义：会被读成"App 记录的"）。界面文案、`data-dictionary.md`、代码注释全部对齐；**内部标识符（`precise*`）与数据值 `source='device'` 保留不迁移**（不为改名批量动代码）。

### B. 数据模型：两种记录平级 + 用户设「奖励依据」
3. 一夜最多**两条**睡眠记录（记录睡眠 / 实际睡眠），**平级并存、互为参考**；只有一条计奖，由 `sleepSettings.sleepRewardBasis`（`record` 默认 / `actual`）决定，**依据那条不存在时回退另一条**（覆盖"忘了记录、只导入实际数据"场景）。
4. **单一归位入口 `settleNightSleepReward(wakeDateStr)`**（配套唯一判定 `isSleepReferenceTx` / 查找 `getReferenceSleepForNight`、`getSleepRecordByEndDate`）：按依据挑出唯一计奖那条 → 应有金额（有 `details.totalReward` 就沿用，缺失才按 `calculateSleepReward` 补算）→ **按差额**修正 `currentBalance` → 另一条清零并标 `sleepData.isReference` → `DAL.updateTransaction`。**幂等**：重复调用不重复加钱（"先导入拿奖、后补录"不出双份的根本保证）。
5. 触发点全部在写入/删除**之后**：`doSleepSettlement`（原调用点**移到 `addTransaction` 之后** —— 之前会在归位时新记录尚未进内存）/ `submitManualSleep` / `submitPreciseImport` / `removeDeviceSleepRecord`。
6. 取舍（用户定稿）：改设置**不重算历史**；默认 `record`；`source='device'` 不迁移；**不做 `deviceRole` 历史兼容** —— 新功能不引入"一上来就兼容旧字段"的兜底，该字段已全库清除（代码 + 两份文档 0 匹配）。

### C. 导入通道
7. `submitPreciseImport()`：仅夜间睡眠；写入 `amount=0` + `isReference=true`（**默认参考轨 = fail-safe**；归位时若它是计奖那条才清标记并补算）。同夜已有实际数据则询问替换（`removeDeviceSleepRecord` 按旧金额**回退余额**并重新归位）。
8. 宽容粘贴解析 `parsePreciseImportText()`（`23:12 入睡 07:03 醒来` / `23:12~07:03` / 可带设备名与日期，醒来≤入睡自动跨零点 +1 天）；弹窗实时预告"本条即睡眠记录"或"仅作参考"。

### D. 睡眠卡片
9. 操作行新增「导入」按钮（与「补录」左右对称，仅总开关打开时出现）。
10. 该夜有参考轨时：**条外**＝计奖那条的入睡/醒来（压暗白），**条内**＝参考轨那条（亮白），两条 `2px dashed` 竖直虚线标出参考轨边界；**两套标注共用同一三列网格**（`.sleep-card-bar-row` 的 `flex:1` 中列）→ 上下百分位严格同 x。
11. 四个数字**单行互不侵犯**：各自朝"背离锚点"方向延伸（右端贴锚点向左排 / 左端贴锚点向右排）；贴容器边缘时退化为贴边，避免被 `overflow:hidden` 裁掉。
12. 参考轨虚线色＝**比条形深一档的同色系**（由容器 `level-N` 类输出 `--pc-line`；渐变/纯色用深一档**纯色**，通透用深一档色 + alpha 随 `--g-strength` 联动）。**纯色模式不使用渐变**。

### E. 导出与统计
13. `resolveTransactionTime` 睡眠分支识别 `sd.source==='device'` → `entryMode='import' / timeSource='device' / timePrecision='exact'`；`data-dictionary.md` 新增 `timeSource=device` 档、`sleepData.isReference`、`sleep_device` 类型（写明"同夜两条**绝不能相加**"）。
14. 参考轨那条**不进** `getSleepHistory` / `getSleepRecordForDate` / `getSleepRecordByEndDate` / 时间流图 / 每日详情（六处统一走 `isSleepReferenceTx`）。

### 验证
15. IDE lint 0 错误；全仓 `deviceRole` 0 匹配；逐个从 **APK 解包**核验关键字（`isSleepReferenceTx`=有、`deviceRole`=无、「精确睡眠数据 / 精确区间」=无）。
16. 真机（AAQLBB6516002388）多次构建安装 + 冷启动 logcat 无 `Uncaught / TypeError / ReferenceError`（仅已知的 ServiceWorker 非问题）。
17. 待用户真机验证四场景：① 只导实际应计奖 ② 两条并存在依据=记录时应仅参考 ③ 切依据=实际后重导应改按实际结算 ④ 重复导入不累加。

## v9.40.1 (2026-10-02) — 通透模式收口（彩色元素去渐变）+ 时间概览格子弹窗 + 跨设备对账纳入发布

> 版本号说明：本轮的开发期标记为 `[v9.39.1]`（保留在代码注释里作历史线索），发布时版本号定为 **v9.40.1**；
> `[v9.38.3]` 那批跨设备对账代码此前一直未提交（本地 APK 已带、git 与根目录 PWA 副本都没有），本版一并纳入发布。

### A. 通透模式：彩色装饰元素「去渐变」收口
1. **新增 `isGlassVisualMode()`**（app-2.js）作为"彩色装饰元素"的单一判定点。根因：`setCardVisualMode('glass')` 内部会写入 `gradientStyle='gradient'`，导致所有只判断 `getGradientStyle()==='flat'` 的彩色元素（徽章/分类标签/图表条）在通透模式走进了渐变分支。
2. **徽章/分类标签/暂停徽章**不再注入内联渐变，改写 `--cat-rgb`，由 CSS 渲染「半透明毛玻璃胶囊」，alpha 由 `--g-strength` 派生。
3. **CSS 侧去渐变**：计时徽章、走势分析正负色条、收支条形图、AI 模型选中项、提示弹窗确定按钮。
4. **屏幕时间进度条对齐睡眠卡片条形图**：0.5 档半透明同色 + 同色描边 + 磨砂，删除此前的 0.75 实底与光晕。

### B. 报告页「时间概览」
5. **回退 v9.38.4「热力图色块」测试方案 → 改为文字上色**：JS 注入 `--kpi-glass-color`（流量色的提亮版），CSS `body.glass-mode .kpi-table-grid .kpi-cell-value.kpi-time` 用带 ID 的更高优先级接管（**切换通透模式无需重渲染**）；计数类保持白字。
6. **窄屏数值保护（两道）**：① 宽度估算（中文 1.0 / 数字字母 0.55，预算 5.6 字宽）② 渲染后实测 `scrollWidth > clientWidth` 就地降级；**整表单位统一**——任一格降级则全表 `12h30m`，第 2 行的时长变动值（`timeChange`）同步降级。
7. **每格「点按 / 长按滑动」弹窗**（`#kpiCellTooltip`，复用 `.heatmap-tooltip` 视觉家族），逐条对齐活动日历：250ms 激活（震动）/ `elementFromPoint` 滑动切换（震动）/ 影子气泡 1s 翻出 + 120ms 翻入 / 滑出即收 / **抬手即收** / 选中格放大 1.06 + 内圈高亮（0.15s 进 1s 退）/ 带日期格进度条 + 满 3 秒进当日详情 / 长按期间 `touchmove` 阻断页面滚动。
8. **六格分布饼图**（总获得 / 总消费 / 净余额 / 最高单日获得 / 最高单日消费 / 最大单日变动）：统一「**前四大任务 + 其他**」；周期聚合走 `processDashboardData`（缓存友好），**按天聚合走 `_computeDashboardData` 绕过缓存**（避免把"某一天的聚合"写进 `task|period` 缓存键）；净余额与最大单日变动**不分方向**（按流动总量排序、按各自净方向取色）；气泡内只保留左上角「详情」+ 饼图。标签落位抽出公共 `layoutPieSliceLabels()`（与构成分析/每日详情共用）。

### C. 屏幕时间
9. **详情弹窗抬头重排**为四行（📱 / 屏幕时间报告 / 已使用·限额 / 红绿数字），与睡眠报告统一；`showInfoModal(title, content, opts)` 新增可选「报告式抬头」，不传 opts 的 20+ 调用方外观零影响。
10. **「今日使用分布」列表改饼图**：复用 `.pie-chart` 体系 + `buildPieHighlightSVG`（通透模式必需，否则外圈整圈消失），标签画在扇区上；配色改 `TASK_VIEW_SPEND_COLORS` + `OTHER_COLOR`（弃用彩虹色）。
11. **修「通透模式红绿被刷白」**：v6.0.0 的 `body.glass-mode .modal.show .modal-content span[style]` 会把 `#generalInfoModal` 内的内联色 span 一律刷白 → 总分数字改用 `.info-modal-total` 类 + 带 ID 的高优先级规则恢复红绿。

### D. 睡眠
12. **准备入睡弹窗**：删除 `#sleepAlarmInfoSection` 的通透模式白底框；「本次睡眠模式」套用与闹钟面板同款浅色圆角容器；删除面板 emoji；`span/button` 强制白字（修「小时/分」深色看不清）。
13. **睡眠报告**：删除总分行右侧「×倍率」徽标（主报告 + 卡片夜间/小睡共 3 个入口，并删除只有它在用的 `sleepCardMultHtml()`）；通透模式局部覆盖全局 `th/td` 底，报告表格不再糊成白板。

### E. 跨设备（此前未提交、本版纳入）
14. `[v9.38.3]` `app-1.js` 的 tb_running 云端对账：新增第三条删除传播路径（本地有、云端无 → 判定已被其他设备结束），带 6 条安全护栏（未登录 / 离线 / 查询失败 / `startTask` 积压与在途 / 新建 60s 宽限期 / stop-cancel 静默期）+ 60s 节流。

### 验证
15. 每个子改动均 `node --check` 通过 + IDE lint 0 错误；逐项从 APK 解包核验关键字（`git status` 仅预期文件）。
16. 真机（ANYXVB4920000137）多次构建安装 + 冷启动 logcat 无 `Uncaught / TypeError / ReferenceError`。

## v9.39.0 (2026-10-01) — 通透强度分层体系重构（单标量 → 5 层 token + 逐层曲线）

> 背景：通透模式的强度控制一直是「**一个标量 × 各处就地写死的魔法数字**」——
> `--glass-opacity-scale` 被引用 ≈154 处、`--glass-blur-scale` ≈97 处，每处各自写 `0.08`/`0.3`/`20px` 这类常量。
> 后果：调一次观感要改几十处；层与层之间没有变量承载（5 档分层只活在注释里且与实现脱节）；49 处元素完全硬编码（拖滑块纹丝不动）；
> 滑块 0% 时卡片因「常数 × 0」整批消失。本版把整套控制权重构为**按「离用户的远近」分 5 层、每层独立曲线**的 token 体系。

### 核心变更

1. **5 层 token 体系**（按「离用户的远近」由远及近）：
   | 层 | 含义 | 曲线 `lo → hi`（浅色） |
   |---|---|---|
   | L1 | 一级卡片壳（贴壁纸） | `0.040 → 0.100` |
   | L1.1 | 卡片内的内衬（非交互：容器/凹槽/网格/表格/分隔线/中心孔） | `0.044 → 0.110`（= L1 × 1.1） |
   | L2 | 功能按键（可交互：任务按钮/更多/展开/下拉触发器） | `0.120 → 0.300`（= L1 × 3） |
   | L3 | 浮层（弹窗/抽屉/菜单/底栏/FAB/tooltip/Time Bot 对话窗与气泡） | `0.100 → 0.240` |
   | L4 | 浮层内元素（列表项/按钮/输入框/表单控件） | `0.140 → 0.320` |

   曲线：`value = lo + (hi − lo) × 档位 / 1.2`。每层 lo 即「0% 档保底」→ **不再整批归零**。
2. **曲线集中在 `GLASS_LAYERS`**（`js/app-reports.js`）：调参只改这一张表，CSS 侧 260+ 处引用自动跟随。
3. **主题联动架构化**：新增 `_applyGlassTokens()` 统一计算；深色主题各 alpha × 0.75（blur 不变）；
   并用 `MutationObserver` 监听 `data-theme`，覆盖「手动切换 / 系统跟随 / Android UiMode 回调」三条路径（与 `time-bot.js` 监听做法一致），避免在每个切换点各插一次调用。
4. **全量迁移**：`--glass-opacity-scale` 归零（0 残留）、`--glass-blur-scale` 仅剩 3 处「非通透模式也要生效」的固定模糊（`.task-card` 基础样式 + 两处普通 tooltip）。
   顺带删除 42 处 `max(--glass-*, 0.2)` 与 22 处 blur 保底——保底改由每层 `lo` 承担，语义更清晰。
5. **数据图形「高清保底」**：饼图扇形、时间概览热力图（6 档）、活动日历热力图（12 档）此前硬编码（`0.8~0.88`）；
   现纳入滑块但保底很高（如扇形 `opacity 0.75→0.98`、色块 `0.76→0.88`）——**数据不会随低档位消失**，高档位再变实。
6. **无保底强度因子 `--g-strength`**（0~1）：专供「彩色/装饰元素」（按钮底、睡眠色条、类目胶囊、时间流条块、负余额红底）派生，
   与容器 token 区分开——**容器归零保持干净、数据保底保持可读、彩色元素彻底归零**。
7. **背景图图片层**并入体系：`.task-card-bg-blur/-clear` 改用 `calc(0.10 + 0.20 × --g-strength)`（0% → 0.10，120% → 0.30），
   与 v9.38.5 定的区间逐档吻合；遮罩层保持原强度（裁决：为可读性服务，不参与分层）。

### 顺带修复的隐藏缺陷

1. **0% 档位「一片糊」**：首版实现给 blur 也设了下限（L1 `[8, 20]`），导致 0% 时底色只剩 0.04（几乎透明）而背后壁纸仍被模糊 8px → 呈现为「一块糊斑」。
   修复：**四层 blur 下限一律为 0**（上限取「原基准 × 1.2」，使各档位模糊量与改造前一致，如 L1 在 90% 档仍是 18px = 原 `20px × 0.9`）。
2. **背景图图层被钉死**：该处引用带 fallback 的 `var(--glass-opacity-scale, 1)`，而变量本身已删除 → 实际恒为 `0.267`，不再跟随滑块。
   修复：改用 `--g-strength` 派生。

### 一并清理

- **死变量 `--glass-strength`**（JS 写入 3 处但 CSS 零引用，与 `--glass-opacity-scale` 值完全相同）—— 删除函数内写入 + 变量定义。
- **死引用 `#glassAffectList`**（`index.html` 中已无该元素）。
- **从未生效的旧 FAB 规则**（`body.glass-mode .fab`，一直被下方 `[v9.28.1] 材质覆盖` 完整覆盖）。
- **6 处专用弹窗的独立覆盖**（小组件权限 / 卡片管理 / 推荐权重 / 小组件选择器 / 白名单 / 删除进度）→ 删除后统一继承通用 `.modal-content` 的 L3 规则。
- **6 处冗余深色变体**（L1 卡片、mini 卡、余额负值、KPI 网格等）→ 差异改由 token 主题因子承担。
- 过时的「按卡片类型分 5 档」注释（任务卡 8%→2% 等）已与实现脱节，重写为新的分层说明。

### 验证

- `node --check` 通过；IDE lint 0 错误。
- APK 内实测打包：`--g-strength` 引用 43 处、各层 token 引用 g1:72 / g1b:34 / g2:51 / g3:63 / g4:28；`--glass-opacity-scale` 0 残留。
- 真机（BVL-AN00）多次冷启动 logcat 无 `Uncaught / ReferenceError / TypeError`。
- 待用户实测：拖「通透强度」滑块，确认 5 层同步变化、0% 档位干净无糊、深色主题无突兀白块。

### 文件

`js/app-reports.js`（≈75 行）、`css/main.css`（≈800 行）

## v9.38.4 (2026-09-30) — 通透模式全面适配（42 处审计补丁）+ 每日详情饼图扇区丢失修复

> 背景：v9.26.0 起多次 UI 迭代新增了大量元素，但 `body.glass-mode` 覆盖未同步跟上，导致通透模式下出现「贴白纸」「深字压深底」「元素消失」三类问题。本版做一次全项目静态审计并批量收口。

### 核心变更

1. **每日详情饼图扇区丢失（真 bug）**：`renderDayDetailPie` 只画了 `conic-gradient` 那一层，**未生成 SVG 扇区层**；而通透模式下 `body.glass-mode .pie-chart { background: transparent !important }` 会把 conic 层隐藏 → 饼图外圈整圈消失（构成分析因有 SVG 层而正常）。
   - 修复：把构成分析的 SVG 生成抽为公共函数 **`buildPieHighlightSVG(slices, pieSize, expand)`**（app-2.js），报告页改用该函数，每日详情在渲染后补插同一层 → 两处饼图回归「同一套渲染」（符合"同类逻辑只能有一份"铁律）。
2. **每日详情 / 推荐分明细的通透覆盖补齐**：v9.26.0 新增的 `.day-detail-section-title` / `.day-detail-summary-row` / `.day-detail-summary-cell .label`（含 earn/spend/net）/ `.value-fluid`（含 positive/negative）此前**无 glass 覆盖**，用的是浅色主题的深色字（`--text-color` = #333）→ 深字压深玻璃不可读。
   - 修复：统一白字 + 阴影；正负值沿用既有通透色规范（正 `#90EE90` / 负 `#FFB6C1`，与 `.history-amount` 一致）；分割线改 `rgba(255,255,255,.2)`。
3. **时间概览表「热力图色块」**（用户提案）：该表数值原本靠内联 `color`（流量色系 `getFlowColorScaled`，6 色）表达好坏，但通透模式的 `body.glass-mode .kpi-cell-value { color: white !important }` 会把内联色**整片刷白** → 12 格中 9 格色彩信息丢失。
   - 修复：新增 `getFlowHeatClassScaled()`（与流量色系**同阈值** 1h/3h × 周期缩放，只输出档位类）+ `getCountHeatClass()`（计数类活跃度档位），`renderKpiCards` 的 `cell()` 增加档位参数；CSS 在通透模式下把 9 格时间格 + 3 格计数格渲染为**活动日历的 6 档色块**（浅色档在色块方案下才可用；文字按底色深浅自动取深/白）。**纯色/渐变模式零影响**（这些类不定义普通模式样式）。
4. **Time Bot 对话窗 / 气泡玻璃化**：上一版为守性能红线采用「深色半透明近似」（`rgba(28,32,42,.84)`），观感与整体玻璃不一致（用户反馈"像深色板"）。
   - 现改为与 `.modal-content` **完全同参数**：半透明白渐变（`.12/.06 × --glass-opacity-scale`）+ `backdrop-filter: blur(25px × --glass-blur-scale)` + 白描边 → 随「通透强度」滑块联动。
   - 性能处理：红线原文为「任何动效不得对 `backdrop-filter` 卡片做 transform 缩放」→ 把对话窗的入场 `transform` 从**容器**移到**内容层**（容器全程静止、不重采样 backdrop）；气泡为单体小浮层、不在列表滚动路径，保留原弹簧 pop。
5. **Time Bot 定制弹窗 + AI 设置 + 我的画像通透适配**：`#timeBotConfigModal` 内部（`.tb-card`/`.tb-tab`/`.tb-row`/`.tb-inp`/`.tb-btn`/`.tb-opt`/`.timebot-shape-btn`/`.timebot-state-chip` 等）、`.ai-model-card`/`.ai-model-row`/`.ai-segmented`/`.ai-memory-status`、`.brain-*` 此前**只有 `[data-theme="dark"]` 适配、无 glass 适配** → 玻璃弹窗内是"贴白纸"。统一改为半透明白底 + 白字。
6. **全项目扫描 + 42 处批量补丁**：写脚本对 `main.css` 做适配覆盖率分析（收集 `body.glass-mode` / `.xxx.glass` 覆盖涉及的类名，与「使用主题颜色变量」的选择器求差集，再逐条核对声明值、剔除被通用规则覆盖的误报）。
   - 结果：**430 已适配 / 290 使用主题变量 / 78 候选 → 42 处确认未适配**，按「固定浮层 / 常驻徽标 / 弹窗容器 / 主要文字 / 次级文字 / 输入控件」6 组补丁收口（`.tb-insight-card`、`.recommend-weight-modal-*`、`.export-range-grid`、`.score-breakdown-*`、`.bd-*`、`.detect-*`、`.recommend-empty-*`、`.app-dropdown`、`.demo-*`、`.whitelist-*`、`.sync-status` 等）。
7. **任务卡背景图通透度**：`.task-card.glass .task-card-bg-blur / .task-card-bg-clear` 增加 `opacity: calc(0.05 + 0.125 × --glass-opacity-scale)`（范围 0.05 ~ 0.20）。**只降图片层、遮罩层保持原强度** → 文字垫底不受影响。
8. **导航栏注入后强制重排**：`setAndroidNavBarInset` 写入 `--android-nav-bottom` 后增加 `void root.offsetHeight`，避免部分 WebView 不立即对依赖该变量的 `calc()` 重排（现象为"底部标签栏停在旧位置，手动调整窗口尺寸才恢复"）。注：该现象经核实非本版本引入（本版零 Java 改动），此处为顺带加固。
9. **AGENTS.md**：安装规范补充「安装后必须拉起应用」（用户要求）。

### 验证

- `node --check` 全部通过；IDE lint 0 错误。
- 真机 BVL-AN00 多次安装冷启动 logcat 无 `Uncaught / ReferenceError / TypeError`（仅已知 ServiceWorker/HTTPS 非问题）。
- 截图确认：通透模式下全部卡片、底部标签栏、「查看明细」等渲染正常 → 批量 CSS 补丁未破坏既有样式。
- 审计脚本保留在工作目录外，后续版本可复跑做回归对比。
- 待用户实测：① 每日详情饼图扇区是否恢复；② 时间概览色块深浅是否可读；③ Time Bot 对话窗/气泡是否与卡片质感一致、并随「通透强度」滑块变化。

### 文件

`css/main.css`、`js/app-1.js`、`js/app-2.js`、`js/app-reports.js`、`index.html`、`AGENTS.md`

## v9.38.3 (2026-09-29) — 推荐算法计分链路重构（消除三重重复，计算量 ↓约 100×）+ 迷你卡金色可读性

> 背景：推荐算法经 v9.20~v9.24 多轮迭代累积出"同一逻辑多份实现"——单次重算需 **2 次全量遍历 + 每任务 2×O(transactions)**。本版做减重，并顺手恢复 W1-④ 的下限。

### 核心变更

1. **W1-④ 时段匹配恢复 0.1 下限**（`_timeSlotMatch`）：`return concentration * 2` → `0.1 + 1.9 * concentration`；`total === 0` 返回 `0.1`（v9.23.1 曾取消该下限）。
   - **影响量化**：W1 为四子分量的四次根，`tsm = 0.1` 经 ∜ 放大后 `w1 ≈ 0.56`（a/b/r 均为 1 时）→ 归一化 `n̂1 ≈ 0.28`，即「完全错峰任务」可拿到峰值任务约 **47%** 的 W1 分（此前为 0）。
   - 属**有意回退** v9.24.0「取消 0.1 最小值，让完全错峰任务自然归零」的设计，已向开发者说明并确认。
2. **计分双实现合并**：删除 `_computeAlgoScore`（与 `_computeAlgoBreakdown` 逻辑完全重复，导致每任务被算两遍）；`_scoreAndRank` 改为只调 `_computeAlgoBreakdown` 并取其 `finalScore`。全仓仅 1 处调用点。
3. **直方图"一次聚合、两处复用"**：删除 `_build48BucketHist(task, transactions, 30)`（原**每个任务**都实时全量扫描）；W1 的 `regularity` 与 `time_slot_match` 统一取自 `_recommendHourHistograms`。
4. **聚合函数合并为单次遍历**：`_aggregateHourHistograms` + `_aggregateRecommendUsageStats` → **`_aggregateRecommendActivity(now)`**，一次遍历产出 48 桶直方图 + W3 特征 + 活跃天数（`activeDays = dailyCounts.size`）。
   - 顺带消除 `O(transactions × tasks)`：原每条交易都要 `tasks.find()` 查任务类型，改为预建 `Set`。
5. **删除失效机制**：`_bumpRecommendDataVersion()` 被调用 3 处（切换模式 / 60min 定时器 / 前台恢复），但 `_recommendDataVersion` **只写不读**，注释声称的"数据变化强制重算"从未实现。改为「特征每次重算全量重建」后，该函数、3 处调用、变量、以及 `recommendationCache` 的 `version/hour/weekday/dataVersion` 死字段一并删除。
6. **W3 收敛为唯一实现**：`_recentUsageScore` → `_recentUsageDetail(taskId, now)`（一次性返回全部中间量），计分与明细弹窗共用同一份结果；删除弹窗内联复制的 `_fitScore` 公式与"新近性"公式（后者改走 `_recencyScore`）。
7. **迷你卡片习惯达标金色可读性**（`css/main.css`）：原 `#f5c542` 与近白卡片（`--card-bg rgba(255,255,255,.95)`）对比度仅 **1.62:1**（远低于 4.5:1 阈值）。改为「背景固定就分色、背景不可控才上阴影」双轨策略：经典浅色用深金 `#a56a00`（4.47:1）；经典深色维持 `#ffd54a` + `text-shadow` 描边；通透模式（透出壁纸、背景不可控）亮金 + 较强阴影。

### 顺带修复的隐藏缺陷

1. **`_build48BucketHist` 未做时间戳类型归一**：`if (tx.timestamp < cutoff)` 在 `timestamp` 为 ISO 字符串时比较得 `NaN`、条件恒为假 → **30 天外的老记录被错误计入直方图**（`_countActiveDays` L10926 与 `_aggregateHourHistograms` L11166 早已归一，仅此函数遗漏）。该函数随第 3 项整体删除，缺陷自然消除。
2. **直方图/活跃天数在"本小时内新完成"时不更新**：原重建条件仅看 `hour !== hour || weekday !== weekday`，导致 `total` 原为 0 的任务其 W1 被整段清零到下一个整点。现改为每次重算全量重建。

### 验证

- `node --check` 通过；IDE lint 0 错误。
- 全仓残留扫描：`_computeAlgoScore / _build48BucketHist / _countActiveDays / _aggregateHourHistograms / _aggregateRecommendUsageStats / _recentUsageScore / _bumpRecommendDataVersion / hist48Match` **均为 0 处引用**。
- 明细弹窗消费字段逐个核对无变化（`todayCount / roundedAverage / average / fitScore / recencyScore / elapsedHours / finalScore`），无历史任务仍走「无历史数据」分支。
- 真机 BVL-AN00（23:21:52）冷启动 logcat 无 `Uncaught / ReferenceError / TypeError`；`initApp` 推荐缓存预热路径（含 `try/catch` + `console.error`）执行无异常。
- 待用户实测：推荐模式下「查看明细」确认错峰任务 `timeSlotMatch ≈ 0.10`；推荐顺序合理。

### 性能

单次重算：`2 次全量遍历 + 每任务 2×O(transactions)` → **`1 次全量遍历 + 每任务 O(1)`**。
按 100 任务 × 4000 交易估算，迭代次数约 **800,000 → 4,000**，且与「任务数」彻底解耦。

### 文件

`js/app-1.js`（-283 / +135）、`css/main.css`、`index.html`

## v9.38.2 (2026-09-27) — 清理 12 处过期「一次性迁移」死代码（屎山治理第二步）

### 核心变更

1. **app-sleep.js**：删除 v9.8.0「升级迁移 1/2」（`deviceSleepState[*] → sleepStateShared`、`deviceSleepSettings[*] → sleepSettingsShared`，各含一次云端 `saveProfile`）；删除其专用辅助函数 `getLatestDeviceState()`（删除后全库 0 引用）。云端实测只有 `sleepStateShared` / `sleepSettingsShared`，迁移早已完成。
2. **app-sleep.js**：删除 v9.36.5「夜间计划被小睡计划污染」一次性修复（含云端强制覆盖与 5s 退避清除）。云端 `plannedBedtime` 实测正常，修复早已生效。
3. **app-1.js**：删除 v9.24.0 一次性 localStorage 清理；删除已弃用且全库 0 引用的 `CATEGORY_TASK_LIMIT`；简化 `MINI_CARD_MODE` 的 v9.31.0 旧 key 迁移；删除 v7.20.0 云端旧主题迁移；删除报告卡片的两代旧默认顺序迁移（v9.19.2 / v9.29.1）与旧卡片 ID 迁移（`analysisDashboard → kpiDashboard`）。
4. **app-systems.js**：简化 `initAccentTheme()` 的 v7.20.x 旧主题迁移；简化导入设置时的 v7.20.0 主题迁移。
5. **ai-service.js**：删除"兼容旧独立 `timebankAIModel`"的一次性迁移分支。

**刻意保留**：v9.1.0 `dailyChanges` 首次云端迁移（含云端写入副作用，作为新装/空云端场景的兜底保留）；`aiCompanion` 幽灵卡片过滤（防止历史 localStorage 残留条目）；`getLatestDeviceSettings()`（app-systems.js 仍在用）。

6. **⚠️ 修复"删除类实时事件"同步失效（用户反馈：开始任务同步很好，结束任务不行）**：
   SDK 事件构造为 `doc: t.Doc && t.Doc !== "{}" ? JSON.parse(t.Doc) : void 0`
   —— 云端删除时下发 `Doc="{}"`，**`change.doc === undefined`**。而 Running / Task / Transaction / Daily 四个 watch
   回调都先 `const doc = change.doc` 再取 `doc.taskId` / `doc.date`，删除事件一到就抛 `TypeError`
   → 整个 snapshot 处理中断，跨设备「结束任务 / 删除任务 / 撤回记录 / 日汇总删除」**全部同步不到**，
   只能等 `ACTIVE_SYNC_FORCE_PULL_INTERVAL_MS`（watch 健康时 5 分钟）兜底补偿 —— 这正是"开始秒同步、结束要等几分钟"的根因。
   修复：① 四处统一 `const doc = change.doc || {}`（不再抛错）；
   ② 删除事件改用 **`change.docId`**（SDK 始终提供）+ 本地缓存（`runningCache` / `taskCache` / `transactionCache` / `dailyCache`）反查业务 ID；
   ③ 无法定位时打 warn 日志（可观测），不再静默丢弃。
   注：本机悬浮窗/原生计时不做主动停止 —— 原生侧以云端为权威，`__onFloatingTimerAction` 会因"云端无记录"自行丢弃事件并 ack（v9.3.2 防复活机制）。

### 验证

- 4 个改动文件 `node --check` 通过；残留引用扫描：仅剩说明性注释，0 处实际引用。
- 真机（平板 YLP-W00，21:30:14）冷启动 logcat 无 `Uncaught / ReferenceError / TypeError`。
- 待用户双端实测确认：手机开始任务 → 平板秒级出现；手机结束任务 → 平板秒级消失（日志应出现 `📡 [DAL] 任务停止: <taskId> (来自其他设备)`）。

### 文件

`js/app-1.js`、`js/app-sleep.js`、`js/app-systems.js`、`js/ai-service.js`、`index.html`

## v9.38.1 (2026-09-26) — 语义字段一次性迁移（6,436 条）+ 删除失效兜底层（屎山治理第一步）

> 背景：v9.36.7 代码健康审计指出病根为"同一数据多种存法 + 读时推导"。本版利用"产品未上线、无需向前兼容"的窗口做减法。

### 核心变更

1. **一次性数据迁移（云端 + 本地，6,436 条）**：历史交易的语义字段（`occurredAt / createdAt / entryMode / timeSource / timePrecision / businessDate / durationSource / taskType / quantitySeconds / taskNameAtTime / categoryAtTime / sourceDeviceLabel`）原本由 `enrichTransactionForExport → resolveTransactionTime` 在**每次导出/展示/画图时现场推导**；现一次性写入数据本身。
   - **计算复用唯一实现**（设备端 `enrichTransactionForExport()`），**不在云端复制一份逻辑**——这是本次最重要的设计决策（复制一份即制造第二个真理来源，正是屎山病根）。
   - 新增云函数 action **`bulkPatchTransactions`**：批量（200/批、内部 20 并发）、**纯字段写入**（同时写顶层与 `data.*`），**不触发余额 / 每日汇总重算**，幂等、可续跑，返回 `ok/fail/missing`。
   - 设备端迁移例程 `__migrateSemanticFields()`：以 localStorage 标记幂等，失败保留未完标记下次续跑；迁移完成后该例程**连同推导代码一并删除**（迁移版 → 清理版两次构建，版本号均为 9.38.1）。
2. **删除失效兜底层**：
   - `enrichTransactionForExport()`（app-auth.js，导出时推导）→ 删除，导出直接读字段。
   - 读取侧不再调用 `resolveTransactionTime()`：`getReliableOccurredMs()` / `resolveFlowAnchor()` 改为**直接读持久化字段**（判定：occurredAt 为空 或 `timePrecision==='date'` → 时刻未知；`anchorIsStart` 改由 `entryMode==='backfill' && timeSource==='user'` + 计时类任务判定）。`resolveTransactionTime()` 仅保留给**写入端**（`addTransaction` 注入新记录）。
   - Profile 解包/自愈三层：`__unwrapProfileData` / `__isDeviceKeyedField` / `__healProfileWrappers` / `__profileHealedPaths` → 删除（迁移前 MCP 直读核实云端 **0 处** `_.set()` 包装体残留，v9.37.3 自愈已完成使命；生产者 11 处早已改为传普通对象）。保留最小护栏：`DAL.saveProfile` 内仍兜底解包一次、`app-sleep.js` 两处防御性解包保留。
   - `__normalizeTxDoc` 双向兜底 → 单向（data 优先、顶层兜底）。
   - 云函数 `INDEX_DEFS` + `ensureIndexes()`（node-sdk 无 `createIndex`，纯空转噪音日志）→ 删除。
3. **顺带修复的历史数据**：144 条 2026-01~07 的**老格式睡眠记录**（入睡/醒来时刻只写在 description 文本里）在迁移中被 `parseLegacySleepRange()` 解析为真实 `occurredAt`，`timePrecision` 由 `date` 升级为 `exact` → 时间流图与 AI 分析首次可用这部分数据。

### 验证

- 迁移前：云端缺 `occurredAt` = 6,436（本账号）；迁移后 = **0**（32 批 ×200，全部 `fail:0 missing:0`）。
- 等价性（与迁移前全量导出基线 6,434 条逐项对照）：
  - `entryMode=backfill` 571 = 571 ✅ 完全一致
  - `occurredAt=null` 1,888 → **1,744**（−144 = 老睡眠升级，预期改进）
  - `timeSource=user` 16 → **163**（+144 升级 + 新增记录）
  - 6 条代表性样本（补录仅日期 / 补录有时刻 / 结构化睡眠 / 老格式睡眠 / 利息 / 屏幕时间 / 实时记录）**逐字段一致**；`createdAt` 为 null 的记录与基线一致（非迁移引入）。
- 清理版 APK：内嵌文件确认 enrich / 自愈 / 迁移例程 / 双向兜底**均已不存在**；冷启动 logcat 无 `Uncaught/ReferenceError/TypeError`。
- 后续导出将由字段直接提供（不再有推导路径），等价性由"删前 = 删后"保证。

### 文件

- 前端：`js/app-1.js`（迁移例程→删除、profile 解包/自愈删除、归一简化）、`js/app-auth.js`（删除 enrich）、`js/app-reports.js`（读取侧改直读字段）、`index.html`
- 云函数：`cloudbase-functions/tbMutation/index.js`（新增 `bulkPatchTransactions`；删除 `ensureIndexes`/`INDEX_DEFS`）

### 已知遗留

- 12 处"一次性迁移"死代码（v9.1.0 dailyChanges / v9.8.0 sleep 状态 ×2 / v9.18.2 分类行数 / v9.19.x 卡片顺序 / v9.24.0 / v9.31.0 / v9.36.5 / v7.20.0 主题 / ai-service 旧设置）**本次未删**——需逐处确认无云端副作用后再删，留 9.38.2。
- `parseLegacySleepRange()` 保留：它不是兼容层，而是从文本提取结构化信息（迁移后时间流图仍需它取"醒来时刻"）。
- 拆分 `app-1.js`（14k 行）、根目录 PWA 副本与商业版分叉清理 → 9.39+。

## v9.38.0 (2026-09-26) — 导出格式 v2「AI 分析友好化」+ P2 界面（补录真实时刻 / 导出范围）+ 余额重复计账全量修复（5 处）

### 核心变更

1. **导出格式 v2（`app-auth.js`）**：`TB_EXPORT_FORMAT_VERSION='2.0'`；`meta.readme` 内嵌 `data-dictionary.md`（`readmeSource=file/fallback`，不再单独输出说明书文件）；交易记录新增 11 个语义字段（`occurredAt / createdAt / entryMode / timeSource / timePrecision / businessDate / durationSource / taskType / quantitySeconds / balanceAfter` + 任务/分类快照）；`enrichTransactionForExport` 改「已有值优先」推导，避免覆盖用户填写的真实时刻。`checksum` 给出 `netSeconds / derivedBalance / diffSeconds`（diffSeconds 语义统一为"按流水推算的余额 − 权威余额"，全量/范围导出一致）。
2. **范围导出**：`exportData({from,to})` 纯日期按本地整日边界解析；范围文件写 `meta.scope`、文件名 `timebank_analysis_*`，**导入时被拒绝**（防误把片段当备份恢复）；`sw.js` 缓存清单加入 `data-dictionary.md`。
3. **时间可信度体系**：`timeSource`（live/user/estimated/auto）× `timePrecision`（exact/minute/date/derived）；硬规则 `occurredAt=null` 时禁止回退 `timestamp` 当发生时刻。睡眠归属日统一「醒来日」（`businessDate` 带例外说明："这一夜" = businessDate − 1）；历史睡眠记录启动期幂等升级出 `occurredAt`（入睡时刻，`timePrecision=derived`）。
4. **P2-① 补录真实时刻**：补录弹窗新增「发生时间」二选一——默认「只记得是这一天」（与原行为完全一致，不编造时刻）；「我记得具体时刻」→ `occurredAt=所选日期+该时刻`、`timeSource=user`、`timePrecision=minute`；「按起止时间」模式整组隐藏（开始时间即真实时刻）。**`timestamp` 语义不变**（云同步游标/每日归日不受影响）。
5. **P2-② 导出范围弹窗**：`#exportModal`（全部 / 近 1·3·6·12 个月 / 自定义 + 起止日期）；「全部」走原全量路径（行为不变）；弹窗缺失时兜底回退全量导出。
6. **⚠️ 余额重复计账全量修复（5 处）**：全量审计 20 个 `addTransaction` 调用点 × 全部 `currentBalance ±=` 交叉比对，删除 **补录（earn/spend）、计时消费扣费、利息结算、屏幕时间结算、屏幕时间补结算** 5 处重复累加 → 余额由 `addTransaction` **单点更新**（此前实测偏差 = 各路径金额之和，如补录 360+360+1080=1800）。保留 8 处**合法**手动变更（习惯奖励合并补偿 ×2、撤回回滚 ×2、利息去重 ×2、暂存清理退款）。修复前写入的历史 `balanceAfter` 仍带当时偏差；云端 `cachedBalance` / `tb_daily` 始终正确。
7. **AI 时间口径（`ai-service.js` / `ai-brain.js`）**：时段分布与 prompt「交易记录」时间列改用 `getReliableOccurredMs()`（时刻未知跳过 / 显示 `--:--` 并提示模型忽略该列），不再把补录占位值 12:00 当真实时段；修复 2 处 `timestamp` 混型（ISO 字符串与毫秒混存）排序得 NaN（"最早一条"与总天数可能取错）。按日归属/范围过滤保持 `timestamp`（入账日=归属日，语义正确）。
8. **云函数 `tbMutation`**：`SEMANTIC_TX_FIELDS`（10 字段）+ `_pickSemanticFields()`，交易增改时把语义字段同步写**顶层**（嵌套在 `data` 内无法建索引/查询）；前端 `TX_PROJECTION` 加 10 字段、`__normalizeTxDoc` 顶层与 `data` **双向兜底**。配置 `Timeout` 15s→30s（与 `cloudbaserc.json` 对齐；`migrateDailyChanges` 上限 10000 条，15s 偏紧）。
9. **缺陷修复**：`showFieldError()` 的实现曾在早期重构中被删除但 **13 处调用仍在**（任何表单校验失败抛 `ReferenceError` → 提示不显示、弹窗静默卡住）→ 按与 `clearFormErrors()` 配对的约定补回；`switchBackdateMode` 的选择器限定到 `#backdateModeSwitchContainer`（避免误清「发生时间」开关选中态）。
10. **工具**：`bump-version.ps1` 同步清单 6→9 条；diff 强校验清单加入 `app-reports.js / app-systems.js / ai-brain.js / ai-service.js`。

### 验证（真机）

- 设备实测（补录「洗澡（昨天）」→ 导出）：11 个语义字段 **6,433/6,433** 全覆盖（缺失 0）、`counts` 自检通过、说明书内嵌 8,458 字符、导出目录仅生成 **1 个文件**；新补录记录 `entryMode=backfill / occurredAt=null / timeSource=estimated / timePrecision=date / businessDate=昨天` 与历史推导口径一致（backfill 569→570）。
- 云函数：`updateFunctionCode` `ModTime 11:10:58` `CodeResult=success`；对补录记录执行**语义等价** `updateTransaction`（金额/类型/时刻与库中一致 → `balanceDelta=0`）后回读，顶层 `entryMode/occurredAt/createdAt/businessDate/timeSource/timePrecision/durationSource/taskType/balanceAfter` 全部就位（可查询）。
- 余额审计：修复后全库仅剩 8 处 `currentBalance ±=`，逐一核对合法；4 个改动 JS `node --check` + `read_lints` 0 诊断；APK 内嵌文件含 `v9.38.0-fix` 标记 ×7、`--:--` ×3；冷启动 logcat 无 `Uncaught/ReferenceError/SyntaxError`；`index.html` div 标签平衡。
- 多次 build+push+`pm install`，`lastUpdateTime` 11:07:58 → 11:21:26 → 13:11:17 → 13:14:46 递增。

### 文件

- 前端：`index.html`、`css/main.css`、`js/app-1.js`、`js/app-2.js`、`js/app-auth.js`、`js/app-reports.js`、`js/app-systems.js`、`js/ai-service.js`、`js/ai-brain.js`、`sw.js`、`data-dictionary.md`（新增）
- 云函数：`cloudbase-functions/tbMutation/index.js`
- 工具/文档：`bump-version.ps1`、`AGENTS.md`、`log&data/`（方案、总结）

### 已知遗留

- 语义字段索引未建（当前无服务端查询路径；现有索引由 v9.37.0 云 API RunCommands 统一维护，见 `tbMutation` 内 `INDEX_DEFS` 注释）。
- zip 分片导出 / `aggregates` 聚合区（需新增原生二进制保存接口）未做。
- `timebank-commercial/` 独立副本（v9.36.6）未同步本版改动。

## v9.37.3 (2026-09-23) — 睡眠/Profile 跨设备同步根因修复（`_.set()` 命令体入库存成包装体）+ 手机启动提速 + 加载圈回归

### 核心变更

1. **⚠️ 数据完整性根因（用户反馈："手机开启睡眠，平板无法结束，因为平板根本没进入睡眠状态"）**：`DAL.saveProfile` 的调用点用 `_.set(x)` 包装取值。`_.set()` 是 SDK 命令对象，经 `callMutation` → `app.callFunction` 的 **JSON 序列化**后变成 `{fieldName:{}, operands:[x], operator:'set'}`；云函数 `saveProfile` 见是普通对象又包一层 → **命令体被当成"值"存进 `tb_profile`**（MCP 直读核实）。读取端 `applySleepStateFromCloud` 取 `cloudState.lastUpdated` = `undefined` → `cloudUpdated = 0`，门控 `0 > localUpdated` **恒为 false** → 静默 `return false`（无任何日志/提示），跨设备睡眠状态永久失效；`applySleepSettingsFromCloud` 同理（`enabled` 亦为 `undefined`）。同款坑 v9.0.8 修过（categoryColors/collapsedCategories），当时只在读取端打补丁、未清生产者。
2. **P1 生产者（11 处）**：`app-sleep.js`(7) / `app-systems.js`(3) / `app-reports.js`(1) 去掉 `_.set()`，改传普通对象（云函数本就负责包一层）。
3. **P2 读取端统一解包**：新增 `__unwrapProfileField()` / `__unwrapProfileData()`（浅层 + `device*` 映射第二层），在 `loadProfile`、Profile watch 两处入口统一解包；两个 `apply*Sleep*FromCloud()` 加防御性解包。实测首启精确命中 12 个脏字段。
4. **P3 启动自愈回写（幂等）**：`__healProfileWrappers()` 由"加载时记录的脏字段路径"驱动 —— **不可用自愈时再检查 `profileData`（那时已被解包，检查恒为空，首版实现即踩此坑）**；延迟 4s、取已被 watch 刷新为解包后的最新值，故回写"仅改形态、不改内容"；`sleepStateShared` 的 `lastUpdated/clientId` 原样保留 → 他端新写入的 `lastUpdated` 更大，会拒绝旧值，不会误触发"被其他端结束睡眠"结算。重启后 0 条日志（幂等）。
5. **`DAL.profileData` 同步修复**：Profile watch 原先只更新全局 `profileData`（`DAL.profileData` 停留启动快照），导致 `getAutoDetectProcessedDates()`、`app-auth` 设备名恢复、`collectAutoDetectRawRecords()` 跨设备聚合长期读旧值。现 watch 同时刷新 `DAL.profileData`。
6. **P4 `endSleep()` 未定义**：全项目仅 2 处调用、0 处定义 → 起床确认弹窗"确认起床"与 `onSleepWakeUp()`（原生唤醒回调）必抛 `ReferenceError`，睡眠结束不了。统一改走 `endUnifiedSleep()`。
7. **P5 睡眠云端写入不再丢写**：4 个写入点原为"5s 窗口内直接丢弃/`return`"，改为 `__sleepCloudWrite()` 合并尾写（latest-wins + 窗口结束补发；失败清退避标记，保留立即重试语义）。原行为下"开始睡眠"若落在窗口内，云端会长期停在 `isSleeping=false`。
8. **手机启动提速（实测驱动）**：预热查询改「仅冷连接时执行」（手机实测 2776ms → 0，复用 `loadAll` 后已热的连接）；watch 错峰 50→20ms（−120ms）；索引与 `_ts` 预热合并单遍；`_ts` 预解析排序（6379 条省 31ms）；推荐缓存延后到"推荐模式才计算"；桌面小组件更新让到入场后（手机 74ms / 平板 5~7ms）；长任务让出主线程（0ms 定时器）。
9. **加载页回归基础加载圈**：删除 `earnLoadingTimer` 秒表（主线程阻塞时数字卡住→结束后跳变，观感如死机），改为纯 `transform: rotate`（合成层持续转动）+ `prefers-reduced-motion` 降速；新增 `__bootStages` 阶段历史 + longtask 探针，按 `startTime` 回查当时生效文案（避免把阻塞归到错误阶段）。

### 验证（真机 YLP-W00 平板 + 另一台手机，均 force-stop 冷启动）

- 平板日志：`[initSleepSettings] 云端配置: exists(format=shared),enabled=true`（改前恒为 `enabled=undefined`）；**`[Sleep] 已应用云端状态: init-shared ts=1790144301915`**（改前门控恒 false，此日志不可能出现）。
- 自愈链路：手机首启命中 12 脏字段 → `自愈回写完成`；平板（当时仍跑旧版）又用 `_.set()` 写脏 3 字段 → 新版再次自愈；最终重启 **包装体相关日志 0 条**，MCP 直读 `sleepStateShared` 已是普通对象且内容原样保留。
- 三次 `push + pm install`，`lastUpdateTime` 14:36:24 → 14:37:30 → 14:39:40 递增；并直读 APK 内 `app-1.js` 校验含新代码（防构建缓存导致的假成功）。
- `node --check` 6 个脚本通过；`read_lints` 0 诊断；`_.set(` 调用残留 0（29 处全为注释）；`endSleep(` 残留 0（仅注释）。
- 未做：真·两机"手机开睡眠 → 平板显示睡眠中"端到端（同一时刻仅单机在线；且伪造 `isSleeping:true` 会产生虚假睡眠记录与结算），改以"门控被打开 + 状态确实被应用"的日志为证。

### 文件

- 前端：`js/app-1.js`、`js/app-sleep.js`、`js/app-systems.js`、`js/app-reports.js`、`index.html`、`css/main.css`

### 已知遗留 / 后续可优化

- 睡眠修复的代码注释沿用了写码当时的 `[v9.37.2]` 标签（未回改，避免误伤已提交的历史注释），实际随 v9.37.3 发布。
- 建议两台设备都升到本版：旧版仍会继续写脏字段（虽会被新版启动自愈），且旧版读不到已修复的形态。
- `deviceSleepState.*` 旧字段在该用户文档中已不存在（v9.8.0 迁移完成），回退分支保留但无数据。

## v9.37.2 (2026-09-22) — 冷启动重构：移除「首屏可交互」中间态 + 交易并行分页 + 删除级联云端兜底

### 核心变更

1. **实测推翻旧假设（本版全部结论以真机测量为准）**：冷启动 13.0s → 4.2s。原以为瓶颈是"5600+ 条交易串行 6 页"，实测根因是 **`unsubscribeAll()` 内无条件 `[800,1200,1800,2700,4050]`（合计 10550ms）冷却退避**——`subscribeAll()` 每次都先 `await unsubscribeAll()`，而冷启动时 `watchers` 全为 null、无任何连接要关，仍空转（实测 UI 可见→实时就绪 7558ms 中 10440ms 是空转）。同时实测 `updateAllUI` 首屏仅 39ms、Android 段仅 186ms，均非瓶颈。
2. **S1 `unsubscribeAll` 冷却条件化**：新增 `__closedWatcherCount`，仅"确有 watcher 被关闭"（重连/重建）才走完整退避，否则仅让出 50ms。收益：UI→实时就绪 7558ms → 656ms。
3. **S2 交易加载改并行分页 + 严格完整性校验**：首页与 `count()` 并行 → 按 `skip` 并行拉取其余页 → 去重后与权威总数**严格比对**（短一条即回退 v9.23.0 串行翻页完整重拉）。并发写入导致的 skip 偏移同样会被发现。实测 7 页 6367 条：串行 ≈3.1s → **1.67s**。
4. **S4 下线"分阶段冷启动"（架构级回退）**：`loadAll({progressive:true})` → 全量；删除 `continueLoadingTransactions()`（116 行）与 `__txFullLoaded / __awaitTxFullLoaded / __beginTxProgressiveLoad / __resolveTxFullLoaded / __txPagingCursor` 门控及 5 处调用点。**"部分数据窗口"彻底消失** → 窗口内 3 类误算误写回风险（删任务级联漏删 / AI 画像用部分数据覆盖云端 / 打卡双击）一并消除，无需再加锁（`addTransaction` 与上限判定本就在同一同步块内）。
5. **⚠️ 连胜重建职责修复（易漏点）**：`continueLoadingTransactions` 的 finally 是启动期唯一的连胜重建入口（`refreshHabitStatuses()` 实为空实现），删除后改为在 `loadAll` 尾部显式重建全部习惯，否则界面会停留在云端持久化的旧 streak。
6. **S3 埋点修正**：`__androidBootMs` 原由 `myWebView.post()` 注入，此时页面仍是 about:blank → 注入值随导航丢弃，该段恒为 n/a；改由 `onPageStarted` 注入并新增 `onPageCommitVisible` 首帧锚点；补 T3(SDK 就绪)/T4(登录态就绪)；画像新增 `onCreate→UI`、`onCreate→RT` 与交易分页明细。
7. **S5 加载页守到实时就绪**：新增 `__bootFinishLoadingPage()`（幂等），把"收起加载页 + `data-ready` + 入场动画"从 T14 移到 T15；`updateAllUI` 留 4s 兜底防 `subscribeAll` 异常卡死；新增 `window.__bootStage()` 阶段文案（连接→登录→读取→渲染→实时）。
8. **习惯连胜云写回延迟队列（新发现）**：口径修正后升级首次启动有 61 个习惯同时触发 `saveTask` 云函数，把紧随其后的 WebSocket 预热挤后 ≈2.5s（实测 UI→RT 656ms → 3177ms）。改为启动期只入队（`window.__deferHabitCloudSync`），`__bootFinishLoadingPage` 后 800ms 起 3 并发分批写回；未登录时保留队列（出队前置校验）不丢写回。
9. **deleteTask 云端兜底删除（数据完整性）**：原实现 `transactions.filter(...)` 只删本地已加载交易 → 云端未加载的历史残留成孤儿（统计/余额继续计入；下次冷启动又出现在历史里）。新增 `DAL.deleteTransactionsByTaskId()`：云端按 taskId 分页枚举（仅取 `_id/txId`）后走既有 `deleteTransaction` 云函数通道（云端原子更新 cachedBalance/daily）；完成提示条数改为真实总数。

### 验证（真机 AAQLBB6516002388，均 force-stop 冷启动）

- 三次 build+push+`pm install`，`lastUpdateTime` 22:56:39 → 23:00:51 → 23:02:11 递增强校验（未用 `adb install -r`）。
- 改前：HTML→实时就绪 **13021ms**；S1+S3 后 **2356ms**（当时仅取第 1 页交易）；S1+S2+S4 后 **3873ms**（`onCreate→实时就绪 4208ms`），含全量 6367 条 + 实时通道，日志 `mode=parallel`、`docs=6367` 完整。
- 阶段明细（末次）：HTML parse 102ms｜SDK 就绪 73ms｜登录就绪 841ms｜全量交易 1671ms｜渲染 183ms｜UI→实时就绪 1068ms。
- `node --check` app-1/app-2 通过；`read_lints` 0 诊断；被移除符号的残留扫描仅剩历史注释。

### 文件

- 前端：`js/app-1.js`、`js/app-2.js`、`index.html`、`css/main.css`
- Android：`MainActivity.java`

### 已知遗留 / 后续可优化

- 全量交易仍是启动必经（3873ms 中占 1671ms）；进一步压缩可考虑收窄 `TX_PROJECTION`（如 `pauseHistory` 延迟加载）或服务端聚合，但不得破坏 9.22.S 的 `data:true` 防线。
- 重连/重建链路仍保留 10.55s 退避（本版只做条件化，未调时长）——该路径依赖服务器 unwatch ACK，需单独验证后再动。
- 连胜延迟写回若进程在写回前退出，云端保留旧值（本地已正确，下次启动重算并写回，幂等）。

## v9.37.1 (2026-09-19) — AI 设置弹窗重排 + 主动建议四档滑块 + 生图 404 根因修复 + Hermes 常驻止血

### 核心变更

1. **AI 设置弹窗重排**：`showAIAssistantSettings()` 由「模型(胶囊) + 记忆管理(内含主动建议)」改为**模型 / 记忆 / 主动建议三个平级分区**；模型改竖向列表并内联一句话说明（原 `title` 在移动端不可见）；记忆按钮由 3 枚通栏堆叠改**最多 2 枚并排**（未初始化仅「初始化 AI 大脑」，已初始化以「重新认识我」取代「重新初始化」）；删除重复长文案与「需自填 API Key（设置下方输入框）」等失效指引。新增 `.ai-model-row/.ai-segmented/.ai-memory-badge`，移除已无引用的 `.ai-model-chip*`。
2. **弹窗叠层修复**：新增 `closeAISettingsModal()`，`initAIAssistantBrain` / `rebuildAIBrainPortrait` / `viewAIBrainProfile` 在弹出画像前先收起设置弹窗（原 10001/10002 两层叠压、下层状态过期）。
3. **主动建议四档滑块**：关 / 低 / 中 / 高 单滑块（`left` 过渡，规避「backdrop-filter 卡片 transform」性能红线）；`ai-brain.js` 上限由 `mid?3:1` 改为 `{off:0, low:1, mid:3, high:5}`。
4. **模型清单精简 + 默认统一**：删除「混元角色扮演」；`CLOUDBASE_MODELS` 白名单收紧（残留 id 回落 `hy3`）；`initBrain` 不再「有自费 Key 就优先直连」而**跟随用户所选模型**；无调用方的历史残留 `analyzeTaskForVisual()` 由 MiniMax 前端直连改套餐内 `hy3` → **生图链路自费依赖清零**。
5. **生图 404 根因修复（用户反馈，根因跨 3 处代码）**：① 真凶 = `@cloudbase/ai@2.30.0` 的 `createImageModel('hunyuan-image')` 把请求拼成 `…/v1/hunyuan-image/images/ar/generations`（**缺 `/ai` 前缀**）→ 网关 `404 page not found`（224ms 秒拒）；其内部映射表只认旧模型名正则 `^hunyuan-image(-v[12](\..*)?)?$`。实测 6 条候选路径确证正确路径为 `/v1/ai/hunyuan-image/images/generations`，**改为云函数直连网关**（Bearer = 环境变量 `CLOUDBASE_AI_API_KEY`），不再依赖 SDK 路径解析。② 路径修好后网关返回 `429 EXCEED_TOKEN_QUOTA_LIMIT`（该 provider 当前无可用生图额度），已翻译为含控制台入口的中文提示。③ 顺带修两处「生成成功也存不下来」的隐患：`app.getTempFileURL()` 实际返回字段为 `download_url` 而非 `tempFileURL`（ASR v9.35.0-fix6 同一坑）、生图返回结构兼容 `{data:[{url}]}` 与 `[{url}]`。
6. **云托管 Hermes 常驻止血（成本）**：`timebank-hermes` 最小实例数 **1 → 0**。实测 1核2G 常驻 = 119 点/小时 ≈ 85,680 点/月，而个人版套餐仅 40,000 点/月；前端 `HERMES_ENABLED = false` 已软关闭（无任何请求），常驻属纯浪费。改后空闲成本 ≈ 0。

### 验证

- 真机 `AAQLBB6516002388`：三次构建安装 `dumpsys package | lastUpdateTime` = 22:13:11 → 22:38:11 → 22:45:15 递增，确认 APK 真实替换（未使用 `adb install -r`）。
- 云函数 `timebankAI`：`node --check` 通过；部署后 ModTime 22:58/23:0x；临时诊断分支（`imgProbe`）用后已删除并复查无残留。
- 生图端到端：探针调用由 `500 "Request failed with status code 404"` → `429 "AI 生图额度已用尽：…"`，404 消除、错误可读。
- 云托管：`queryCloudRun detail` 复核 MinNum=0 生效，Cpu/Mem/MaxNum/访问方式/端口/环境变量均未变；滚动发布 008 normal、健康检查 HTTP 200。
- 资源点账：本周期（09-16~10-15）合计约 1,593 / 40,000 点；Hermes 改后月度需求 ≈ 5,300 点（13%）。

### 文件

- 前端：`js/app-reports.js`、`js/ai-service.js`、`js/ai-brain.js`、`css/main.css`、`index.html`
- 云函数：`cloudbase-functions/timebankAI/index.js`；云端配置：`timebank-hermes` MinNum=0

### 已知遗留

- 生图需额度恢复后才能出图（属账务问题，非代码问题）。
- 云函数 `AI_CONFIG.cloudbase.models` 仍列有已下架的 `hunyuan-role-latest`（仅元数据，前端已不展示）；`AI_CONFIG` 内仍硬编码生产环境 ID（历史遗留，未在本版处理）。

## v9.37.0 (2026-09-19) — AI 认知层重写（双层画像+语言证据）+ 交易 Watch 恢复 + 全量对账

### 核心变更

1. **新增 AI 认知层 `js/ai-brain.js`（架构级，新加载项）**：画像由单一 `summary` 升级为**双层**——`core`（稳定层：身份/性格/长期目标，需 ≥2 次证据才写入）与 `state`（状态层：近期作息/专注/失衡，7 天 TTL 自动过期）；输入扩为**六类原料**（行为轨迹 / 任务命名与备注 / 跨维度对比 / 时间尺度 / **用户原话（语言证据）** / 矛盾检测），并强制模型指出矛盾（如"想早睡 vs 深夜记录多"）。落库 `tb_ai_brain.brainV2`（`cognitionVersion: 2`、`lastAnalysisMethod: 'v2_two_layer'`），旧 `summary/profile` 保留为回退。每条结论带依据，支持**逐条删除**与**整体重置**（可解释/可纠正）。
2. **新增 L1 本地数据问答（零 token 层）**：`AI_BRAIN.answerLocally()` 覆盖 10 类**事实型**提问（余额/今日汇总/今日清单/本周/本月/连胜/单任务/总量/趋势/活跃时段），在 `AI_SERVICE.chat()` 前置分流，命中即秒回且不入模型；`/(怎么办|该不该|建议|为什么|帮我|分析|开导)/` 类问题**显式放行**给模型，避免把"我该怎么办"降级成数字复读。
3. **对话上下文改按需检索注入（成本/延迟）**：新增 `AI_BRAIN.focusedContext(question)`，按问题类型注入约 1–1.5k token，替代此前每次 3–5k token 的全量统计注入（`buildDeepAnalysisContext` 保留为兜底）；`buildChatPrompt` 优先注入双层画像片段，无画像时回退旧 `summary`。
4. **交易 Watch 恢复（跨设备行为变更，历史 Bug 根因）**：`subscribeAll` 交易订阅条件由 `{_openid}` → `{_openid, timestamp: _.gte(近 30 天 ISO)}`。根因：主用户交易 **6290 条 > 平台单监听 5000 匹配上限**（日志 `Exceed max docs number 5000`），交易 Watch 长期建立失败 → 跨设备交易只能依赖轮询；其余 4 路（task/running/profile/daily 合计 475 条）本就正常。实测确证上限按"**匹配文档数**"计算（30 天窗口 558 条订阅成功）。窗口起点每次重建监听时重算 → 自动前滚，**稳态匹配数不随总量增长**（要撑到 5000 需 167 笔/天）。
5. **新增 6 小时全量对账（数据完整性）**：`reconcileCloudAfterWatch` 增加独立节流 `FULL_RECONCILE_INTERVAL_MS` / `FULL_RECONCILE_KEY`。原因：增量 `fetchDelta` 与交易 Watch 窗口**都以时间游标为准**，"补录旧日期"两者都看不到；而 10 秒级活跃同步不断刷新 `lastCloudSyncAt`，使原 120 分钟兜底永不触发（盲区被放大）。存在进行中任务时**推迟**，避免全量覆盖 `runningTasks` 打断计时。
6. **管家 Hermes 软关闭（可逆，服务/镜像/记忆全部保留）**：`time-bot.js` 新增 `HERMES_ENABLED: false`——`_hermesBase()` 不再逐域名探测（省 8s 超时）、按钮呈维护态、点击仅解释不切换；记忆中的语言证据（"核心目标：每天健身"）已迁入新画像。恢复只需改回 `true`（复活前须先修 `TARGET_USER_OPENID` 指错问题）。
7. **AI 设置新增入口**：`app-reports.js` 增加「🌱 重新认识我（双层画像）」与「主动建议：关 / 低（每天 1 条）/ 中（每天 3 条）」；`viewAIBrainProfile`/`showBrainResultModal` 优先走新结构展示，避免旧版把画像显示成"死照片"。
8. **主动建议（L3）**：`app-1.js` 首屏数据就绪后调用 `AI_BRAIN.onAppOpen()` → 按需刷新画像 + **最多一条**建议，必须过价值门槛（破纪录 / 习惯里程碑 / 连续失衡 / 模式下滑 / 承诺到点），带「看依据 / 有用 / 没用」反馈，连续 3 次"没用"自动关闭（可沉默原则）。

### 验证

- **交易 Watch（真机 AAQLBB6516002388 / 用户 2011857504337661952）**：日志出现 `📡 [DAL] Transaction watch 已注册`，`Exceed max docs number 5000` 消失；用服务端 SDK 按该 openid 写入探针交易 → 设备数秒内打印 `📡 [DAL] Transaction 变更`，删除探针 → 再次收到同名事件（**增/删双向实时**）；探针已删除，`total=6290 probe_left=0`。
- **本地问答 / 画像**：5 个改动 JS 全部 `node --check` 通过；Node 沙箱冒烟（构造真实结构数据）覆盖 10 类问答命中/放行、画像六类原料生成、建议门槛（无依据不说话）；期间修复一处分支冲突（"今天都干了什么"曾被今日汇总抢先）。
- **画像落库**：云端 `tb_ai_brain` 出现 `cognitionVersion: 2` / `lastAnalysisMethod: v2_two_layer`，`identity` 已含性格判断与矛盾（"夜型技术宅…健身是核心目标但习惯连胜常断"）。
- **轮询兜底并存**：日志 `✅ [Watch] active-sync 增量同步完成 (0 条新交易)`、`tb_running 增量同步完成 (1 条)`；全量对账到点但因存在进行中任务按设计推迟。

### 文件

- 新增：`js/ai-brain.js`、`docs/ai-v9.37-plan.md`、`docs/watch-realtime-plan.md`
- 修改：`js/ai-service.js`、`js/app-1.js`、`js/app-reports.js`、`js/time-bot.js`、`index.html`、`css/main.css`

### 三条同步通道分工（本版定型）

| 通道 | 负责 | 延迟 |
|---|---|---|
| Watch（主） | 近 30 天交易增/改/删 + 任务/进行中/画像/日汇总 | 亚秒 ~ 2 秒 |
| 轮询（兜底） | Watch 断线期间、窗口外变更 | 10 秒 |
| 全量对账（保底） | 补录旧日期等时间游标盲区 | ≤ 6 小时 |

### 已知遗留

- 管家 `TARGET_USER_OPENID` 尾号 `800000` 与实际用户 `2011857504337661952`（尾号 661952）不一致，复活 Hermes 前必须修正
- Watch 回推后冗余全量重渲染（历史遗留，见 AGENTS.md 第 6 节，未在本版处理）

## v9.36.6 (2026-09-08) — 睡眠卡片今日聚焦 + 颜色/倍率口径统一（含沙箱模拟回归）

### 核心变更

1. **睡眠卡片改「今日聚焦」（跨平台展示行为变更）**：`getSleepCardSelection` 去掉"昨天小睡/昨天夜间"兜底，仅按"今天结束"判定（今天小睡 > 今天夜间 > 空）。当天无任何睡眠/小睡时，卡片背景恢复默认蓝灰（level 0），不再沿用 v9.34.2 的"近7天最近记录"配色回退。近7日/报告仍可正常查看昨日数据，只改卡片展示。
2. **0 收益小睡颜色兜底统一（历史 Bug 余殃）**：新增 `napRewardLevel` 统一奖惩等级判定，卡片背景渐变 `getSleepCardGradient` 与条形图 `renderSleepCardNapBars` 共用，0 收益小睡不再落入"惩罚红"，修复此前"背景红、条图橙"的错配。背景/条图合流为同一入口，杜绝再次分叉。
3. **夜间报告倍率口径统一（展示/账本一致性）**：`buildSleepCardNightReportHtml` 对净奖励/净惩罚按结算同款逻辑（`getEarnMultiplier`/`getSpendMultiplier`）折算总值，使报告总值 = 卡片条图 `record.reward` = 账本实际入账；消除"夜间报告不乘倍率"与小睡报告（已乘）的不一致。夜间报告明细行仍显基础值，仅"总收益"乘倍率。
4. **卡片报告弹窗默认模式跟随卡片选择器**：`showSleepCardReportModal` 初始模式由 `getSleepCardSelection()` 决定（今日小睡→小睡、今日夜间→夜间、空→昨日按小睡优先兜底），消除"卡片显示夜间、弹窗却先弹小睡"的口径错配。
5. **「今日小睡」统计改按结束日归属**：`showNapDetailModal` 的今日统计由 `tx.timestamp` 改为 `getSleepEndDateStr`，与卡片/近7日口径统一，跨凌晨小睡不再漏计。
6. **修复手动补录睡眠失效根因（历史 Bug，数据丢失）**：`submitManualSleep` 构造 `sleepRecord` 时引用**未定义全局 `note`**，在 `addTransaction` 的 try 之前抛 `ReferenceError` → 整次补录静默失败（"点确认添加没反应"）。删除该无效字段（与另两处 `sleepRecord` 结构对齐），补录恢复正常写入。
7. **手动补录夜间漏乘倍率（账务一致）**：`submitManualSleep` 夜间分支此前直接用 `calculateSleepReward` 基础值入账，Turbo 用户补录夜间会少算 ×1.5。改为与自动结算同款（净奖励×`getEarnMultiplier`、净惩罚×`getSpendMultiplier`），预览同步；现已能配合第 3 点使「报告=条图=账本」在补录路径也成立。
8. **未达标小睡统一不显示（展示口径）**：4 处小睡展示过滤（卡片选择、`getYesterdayNapRecords`、近7日 `getNapForDate`、小睡详情 `allNapTxs`）加 `(Number(tx.amount)||0)>0`，手动补录的未达标小睡（amount=0）与自动结算一致，不再占卡片/报告显示；达标小睡不变。

### 沙箱回归
- 本轮以临时 Node `vm` 沙箱脚本（加载真实 app-sleep.js + 固定 Date 时钟/事务/倍率 stub，未入库）做一次性回归，覆盖 11 类真实场景 19 项断言：昨晚+午睡小睡优先、仅夜间、仅午睡、昨天有今天无→蓝灰、0收益同色、惩罚夜、跨凌晨归日、6天前不影响、玻璃模式、夜间/小睡报告 ×1.5 倍率。**全部通过**。

### 文件
- `js/app-sleep.js`（核心）；`index.html`（用户日志）；`docs/version-changelog.md`（本日志）。

## v9.36.5 (2026-09-06, 修订 2026-09-07) — 日间小睡统一展示 + 睡眠归日改结束时间 + 网页端自动补录降级

### 核心变更

1. **睡眠卡片小睡优先（跨平台行为变更）**：`updateSleepCardChart` 增加分支——昨日（结束日）有小睡时，卡片条形图切换为小睡视图，小睡条沿用夜间奖惩 4 级色系（`getSleepGradientColorsFromNap`），卡片渐变背景随小睡收益配色；无小睡保持原夜间条形图。新增 `getYesterdayNapRecords`（仅收 `earn`，未结算小睡自然废弃不占显示）。后续修订：新增 `getSleepCardSelection()` 统一选择器（今日小睡 > 今日夜间 > 昨日小睡 > 昨日夜间），卡片背景与条形图共用同一判定，修复两者错配。
2. **睡眠归日改为「结束时间」归属（跨设备口径统一）**：新增 `getSleepEndDateStr`/`getSleepRecordByEndDate`，卡片与报告展示层按「醒来当天」归类（昨晚入睡今早醒归今天）；`getYesterdaySleepRecord`/`getYesterdayNapRecords` 优先取"今天结束"、次选"昨天结束"。**仅改展示层**，记账/余额归属仍走 `getSleepCycleDate` 入睡周期，避免账务波动。
3. **近7日新增「日间小睡」视图**：`showNightSleepDetailModal`/week chart 增加夜间↔小睡切换（统一 `⇄` 双箭头按钮，复用最近任务切换样式），标题「近7天日间小睡」；小睡行轴用「计划时段 ±15min」，新增计划开端/结束虚线 marker，窄条去时长防拥挤。近7日日期范围改为含今天（昨天~6天前），记录按结束日匹配。
4. **睡眠详情弹窗夜间/小睡可切换**：点击卡片展开弹报告，昨日有小睡默认小睡报告，`⇄` 可在夜间/小睡报告间切换。
5. **修复小睡收益 `-NaNh`（历史 Bug，显示异常）**：4 处收益累加/换算（近7天小睡行、卡片配色、卡片条图、详情列表）对 `amount/reward` 缺失或异常累加出 `NaN`，统一加 `Number.isFinite` 防护按 0 处理。
6. **网页端自动检测补录降级（Android↔PWA 行为差异）**：新增 `isAutoDetectAvailable()`（仅安卓端有 UsageStats 接口返回 true）；任务卡菜单与全局菜单对「已开启自动补录」的任务，网页端改走普通手动补录 `showBackdateModal`，安卓端行为不变。后台 `autoDetectAppUsage` 在网页端本就因无接口跳过，未改。
7. **设备名称独立输入框**：同步状态框仅显示「已同步/同步中」，设备名称迁至独立 `deviceNameInput`，移除原内联「✏️ 展开编辑行」结构（`updateDeviceNameDisplay`/`setupAutoSync`）。
8. **修复夜间计划入睡时间被小睡计划污染（修订，数据完整性）**：用户在睡眠计划弹窗误将 `plannedBedtime`/`plannedWakeTime` 输成小睡计划时段（12:00/14:00）并同步云端。修复三处：① `sleepSettings` 默认值正式加入 `napPlanStart: '12:00'`/`napPlanEnd: '14:00'`（此前仅各处临时兜底）；② 云端同步白名单（`saveSleepSettings` 的 `cloudSettings`）补入小睡计划字段，实现跨设备同步；③ `initSleepSettings` 增加一次性数据修复（`nightPlanDepolluted_v2` 标记）——本地或云端 `sleepSettingsShared` 的夜间计划与默认小睡计划相同时重置为 23:00/08:00，并清除 5s 写入退避强制覆盖云端（初版修复的云端写入曾被退避跳过，v2 同时检测云端残留）。安全性：12:00 中午入睡不在夜间判定时段（20:00-06:00），重置无误伤风险。

### 收益
- 日间小睡获得与夜间一致的统一展示语言（卡片、近7日、详情报告），作息感知更直观；睡眠归日符合直觉；修复小睡收益异常显示；网页端自动补录降级避免误导；夜间计划污染自动修复，小睡计划可跨设备同步。

## v9.36.4 (2026-09-02) — 金融利率定位校准 + 推荐任务习惯达标不再硬过滤

### 核心变更

1. **金融利率互换（核心经济系统）**：`getFinanceRate` 由「turbo 0.25% / 均衡 1% / 常态 0.5%」改为「turbo 1% / 均衡 0.25% / 常态 0.5%」，落实「均衡保稳定、Turbo 加程度」语义；同步更新倍率模式说明、金融系统说明、开启通知等 6 处文案与 index.html 设置页标题/静态占位值（仍只读 `getFinanceRate`，`depositRate/loanRate` 继续锁定 1.0 不参与取值）。
2. **推荐任务习惯达标不再硬过滤（推荐算法）**：`_scoreAndRank` 删除 `_isHabitTargetReached` 硬过滤调用及该函数；达标习惯保留在推荐列表，W2 因 `currentCount >= target` 自然归零，推荐分数不再纳入习惯保护，仅由 W1/W3/W4 排序。

### 收益
- 利率按模式语义校准，激励/约束更明确；推荐列表对已完成习惯更连贯，避免「完成即消失」的突兀感。

## v9.36.3 (2026-08-29) — 均衡消费倍率拓展 + 金融利率三档

### 核心变更

1. **均衡模式消费倍率（跨模式行为变更）**：`getSpendMultiplier()` 由「turbo×1.5 / 否则 1.0」扩展为「turbo×1.5 / 均衡=2−赚取（0.8~1.2）/ 常态 1.0」。消费与赚取反向互补，赚取×消费≈1 系统总体中性；新增 `getSpendMultiplierTag()` 统一消费侧模式标签（Turbo/均衡调整），替换 4 处消费描述写死的 `(Turbo)` 文案（app-2 连续消费/兑换项目/手动补录、app-systems 自动检测补录）。
2. **均衡状态展示**：`updateBalanceModeUI` 由「赚取 ×x」改为「赚取 ×x · 消费 ×x」。
3. **金融利率三档（核心经济系统）**：`getFinanceRate` 由「turbo 锁定 0.5% / 否则 financeSettings 1%」改为「turbo 0.25% / 均衡 1% / 常态 0.5%」，存款与贷款共用；不再读取 `financeSettings.depositRate/loanRate`（仍锁定 1.0 但不参与取值）。

### 收益
- 均衡模式从「仅赚取」升级为「赚取+消费」双向均值回归，更贴合余额平衡目标；金融利率按模式差异化，激励与约束更明确。

## v9.36.2 (2026-08-20) — Time Bot 体验精修 + 弹窗层级统一

### 核心变更

1. **弹窗 z-index 层级统一（架构）**：建立五层体系——内容(0/1) < 悬浮控件(1000) < 特效(1300) < 交互浮层(1600) < 弹窗(2000)。修复任务结算/粒子等特效（原 1200/1000）偶尔覆盖到弹窗上方的问题；统一弹窗基座为 2000（与 `.modal` 一致），消除各浮层 1001/1002/1500 混乱取值导致的错误覆盖/穿透。
2. **聊天弹窗防频闪/防高度跳变**：`_chatLoadHistory` 新增可重入锁 `_histLoading` + 防重建标记 `_histLoaded`（仅首次真正加载云端历史，复开复用已有内容，不再 clear→重建）；移除静态默认问候、历史为空时动态插欢迎语；CSS 固定高度 `min(58vh,460px)` + 内部滚动，杜绝加载历史后瞬间变高。
3. **FAB 长按后秒点取消**：ai-voice.js `_pttGuard` 由固定 800ms 阻塞改为一次性消费；取消判定移至 `pointerup`（不再依赖时序不可靠的合成 click），松手即可立即点取消。
4. **手动结束任务不弹气泡**：`stopTask(taskId, fromVoice=false)`（语音指令结束传 true）；`TimeBot.onStop(task, seconds, fromVoice)` 仅 `fromVoice=true` 时 say 气泡确认，手动按钮只保留 react 视觉反馈（highlight 判定逻辑不变）。
5. **Time Bot 夜间恒定配色**：`_applyScheme` 固定 `setInk('#161513')` + `setEyeColor('#f6f1e6')`，绕开引擎默认 light-dark()；移除暗色主题对聊天气泡的 CSS 覆盖。

### 收益
- 彻底规避特效/弹窗层级错误覆盖，弹窗交互稳定无频闪；语音/手动结束反馈更贴合直觉，夜间观感统一。

## v9.36.1 (2026-08-20) — 开发流程精简（一键脚本）

### 核心变更

1. **bump-version.ps1 一键版本号升级 / 双端同步 / 校验**：早期流程繁琐（11 处版本号手动改、5 条 Copy-Item、5 重自检），模型性能提升后 token 消耗加大需简化。脚本自动完成：从 `app-1.js` 读当前版本 → 替换全部纯版本号位置（title / 副标题 / 关于页 / APP_VERSION / CACHE_NAME / sw 注释 / versionName / versionCode 自动 +1 / AGENTS.md）→ 5 条 Copy-Item 串行同步（失败即停）→ diff 强校验 → 版本位置残留扫描 + 全库旧版本快照。BOM 文件读写保留 BOM，精确匹配不触碰历史注释 / 历史版本日志。
2. **精简技术日志格式**：单版本技术日志从 30-200 行压缩为 10-30 行要点，降低上下文加载成本。
3. **AGENTS.md 精简**：5 重自检等防御规则改为脚本指引，文档从 ~650 行精简至 ~523 行。

### 收益
- 版本收尾从大量手动工具调用缩减为一条脚本命令，显著节省 token 与时间。

## v9.36.0 (2026-08-20) — Time Bot 动画伙伴 + 气泡对话 + 背景图生图 + AI 大脑画像优化

### 核心变更

#### 1. Time Bot 动画角色（Grok 风格引擎，接管悬浮按钮）
- **背景**：用户希望首页悬浮按钮更有陪伴感、更生动，并让语音交互具备"角色人格"反馈。
- **架构**：新增 2 个文件——`js/time-bot.js`（桥接层，全局 `window.TimeBot`，~1100 行）与 `js/time-bot-engine.js`（Grok 风格 SVG 驱动动画引擎，懒加载注入，~190KB 未压缩）。
- **懒加载**：等 `document.body.data-ready` 后再注入引擎，不抢冷启动资源；加载失败静默保留原麦克风按钮（`_loadEngine` onerror 降级）。
- **主题自适应**：跟随 `data-theme` 切换 Time Bot 墨色/眼色（亮页黑团+米色眼、暗页白团+深色眼），防暗色隐身。
- **性能守护**：页面隐藏时由引擎 setPaused；引擎仅更新单个 SVG 属性不触发布局；`reduceMotion` 强制开启动画（防系统"减少动态效果"把所有动作归零）。

#### 2. 状态作用域令牌（Lease）机制（结构性修复）
- **问题根因**：异步操作（语音/聊天）"忘记收回状态"导致 bot 卡在 thinking/listening 的历史性问题；并发异步回调相互覆盖状态。
- **方案**：`time-bot.js` 引入 `_leaseCounter` / `_activeLease` 状态租约。
  - `acquireLease()` 获取 id，`releaseLease(id)` 仅当 id 是当前活跃租约时才回 idle（防止旧 lease 覆盖新 lease）。
  - `setState(name, leaseId)` 带租约守卫：有活跃租约时只有匹配 leaseId 或无 leaseId 的内部释放能改状态；外部无 leaseId 调用在有活跃租约时被忽略（idle 例外，允许 react/writeOnce 定时回 idle）。
  - 任意状态接管先 `_morphHome()` 回收残形：A 级完成变卵石若被后续动作打断，不再残留卵石形态。
- **落地场景**：语音流 `_voiceLease`（ai-voice.js）、对话窗 `_chatLease`（time-bot.js）——关闭弹窗/新请求时自动释放旧 lease，彻底解决"关闭弹窗后气泡残留正在思考中"。

#### 3. 交互重构：单击弹窗 / 长按气泡（本次重点）
- **背景**：用户反馈"长按进入聊天打开弹窗，关闭弹窗后气泡显示正在思考中"不对——长按进入聊天不应打开弹窗，弹窗只由单击触发。
- **方案**：`chatSend` 抽离 `ensureVisible()` 控制弹窗打开；新增 `bubbleChat(text)` 走 `_bubbleMode` 状态：
  - 长按 PTT 语音非指令内容 → `TimeBot.bubbleChat(raw)`（ai-voice.js），指令逻辑同窗内（背景图→通用指令→AI 意图→LLM 兜底四层管线），但闲聊展示走主页气泡 `this.say()`，不弹窗。
  - 气泡闲聊分支 `finally` 强制 `setState('idle')`，配合 lease 机制根治状态残留。
- **指令反馈**：气泡模式下指令执行反馈经 `tbSay` 自动走主页气泡。

#### 4. 一句话生成任务背景图（CloudBase 资源点生图）
- **背景**：腾讯云已下线旧 `hunyuan-image` 模型，改用新模型 `HY-Image-3.0-Plus-4090-Tob-v1.0`；个人版套餐不含生图额度（依赖"小程序成长计划"赠送额度，当前未验证）。
- **流程**：`timebankAI` 云函数新增 `generateTaskImage` action——调腾讯云生图 → 上传云存储 → 返回 `tempFileURL`/`downloadUrl`（只回传 downloadUrl，避免 base64 在网关往返）。SDK 升级 `@cloudbase/node-sdk` ^3.18.3，`cloudbaserc.json` timeout 60→900s。
- **前端消费**：ai-service.js / time-bot.js / app-2.js 三处统一使用 `downloadUrl` 应用任务背景图，避免 base64 二次上传 413；tbMutation 兼容 png/webp/jpg 扩展名（生图可能返回 webp）。

#### 5. AI 大脑画像优化（时区 / 数据定义 / UI）
- **时区修复**：前端 collectFullData 改用本地日期而非 `toISOString()`（避免跨日习惯归属错位），meta 新增设备时区偏移（东八区 480），云函数 `handleInitBrain` 优先采用前端传入的 `data.prompt` 避免服务器时区重建（匹配前序 v9.35.x 会话的 UTC 凌晨误判修复）。
- **数据定义防幻觉**：前端 buildFullAnalysisPrompt 与云函数明确标注"总条数为累计值"并附程序实时算好的日均值（transactionCount / totalDays），禁止 AI 把累计当日均或夸大编造（前序 5716 条被误为日均值教训）。
- **画像读写安全**：ai-service.js saveBrain/getBrain 依赖云开发"仅创建者可读写"安全规则，不手动拼 uid、查询不带 where——由服务端注入真实登录 openid 并限定当前用户，保证读写同一用户（修复"查看画像"消失）。
- **UI**：拆分"初始化"/"查看画像"按钮，初始化加进度提示并禁用；作息规律改为单列四行避免 2×2 拥挤（`.brain-grid`）。

#### 6. 其余优化
- 完成/结束任务 S/A 分级反馈（点按/语音通用）：`onComplete`/`onStop` —— completeHighlight(excited+spin+burst)/completeNormal(humming+morphTo pebble)/stopHighlight/stop。
- 语音流程状态映射优化：listening(前倾点头)/thinking(视线飘+点点)/取消(一激灵)/识别失败(受惊)/没听懂(歪头困惑)等。
- 模型选择改为紧凑横向小标签（原竖向大卡片弃用）。
- 运行中任务卡片不再加 2px 高亮边框/外阴影，保持与普通卡片一致（移除 `.running-in-grid` 边框规则，保留类用于 JS 布局定位）。
- 分类任务标题行新增文字样式"创建任务"内联按钮。

### 性能
- Time Bot 引擎懒加载，不占首页首屏初始化；引擎仅更新单 SVG 属性，无 backdrop-filter 卡片 transform 缩放（命中性能红线禁止事项不触碰）。

### 文件清单（本次新增/修改）
- 新增：`js/time-bot.js`、`js/time-bot-engine.js`
- 修改：`js/ai-voice.js`（PTT 气泡分流、状态租约）、`js/ai-service.js`（生图、画像时区/数据定义/安全）、`js/app-1.js`（APP_VERSION）、`js/app-2.js`（生图应用、Time Bot 反馈钩子）、`css/main.css`（Time Bot/bubble/chat 卡片/画像布局/模型横排）、`index.html`（用户日志、版本号）、`sw.js`（CACHE_NAME）
- 云函数：`timebankAI/index.js`（generateTaskImage、handleInitBrain 优先前端 prompt、SDK 升级）、`timebankAI/package.json`、`tbMutation/index.js`（webp 兼容）、`cloudbaserc.json`（timeout 900）
- 删除：`js/vendor/lottie.min.js`（原 AI 伙伴动效库，已由 Time Bot 引擎取代）

### 核心变更

#### 1. 语音控制任务（分层架构：本地正则秒级解析 + AI 兜底）
- **背景**：用户希望"对手机说『开始/完成/结束/删除某某任务』即可直接操作"。需要秒级响应 + 高准确率 + 零 AI 边际成本。
- **分层方案**：
  - **第 1 层（本地正则）**：`js/ai-voice.js` 维护动词词表（completed/done/结束/取消/停止/开始/暂停/继续/删除）+ 任务名归一化 + `transactions.filter` 模糊匹配，命中即直接执行（零 AI 消耗、毫秒级）。"取消"在本版本纳入 stop 动作组。
  - **第 2 层（AI 兜底）**：本地未命中走云函数 `timebankAI`（hy3）解析意图 + 返回任务 ID，前端再执行（删除强制确认）。
- **录音方案演进**：
  - 初版用 Android 原生 `SpeechRecognizer`，荣耀/YOYO 设备静默识别受限 → "未识别到内容"/网络错误。
  - 改自录音 + 腾讯云 ASR：1s 内音频成功率高，>3s 易 413（base64 后超过 HTTP 网关请求体限制）。
  - 终版：云存储中转上传 → 云函数取临时链接识别（解决 413）；VAD 静音检测自动停止录音（用户说完即触发，无需再点一次）。
- **入口位置**：接管原创建任务按钮 `#fabButton`（fab 样式 56×56 主色圆不变），图标改为 🎙；创建任务按钮移至"分类任务"标题行内联（`.create-task-inline-btn`）。
- **桥接**：`WebAppInterface.java` 新增 `startVoiceRecording(callbackId)` / `stopVoiceRecording` / `getRecordingPath` / `clearRecording` / `startVoiceRecognition` 等方法；`MainActivity.java` 动态申请 `RECORD_AUDIO` 权限；`AndroidManifest.xml` 添加录音权限声明。
- **撤回指令**（同期落地，本版本未上用户日志）：分层方案支持"撤回最近一次 XX 的记录/撤回 X 月 X 号 XX 任务第 Y 条记录"——本地正则提取时间限定词、序数词、任务名，命中即调用 `tbMutation` 反向操作；歧义场景走 AI 判断意图。

#### 2. AI 深度建议（基于真实数据上下文）
- **背景**：原 AI 报告/对话是泛泛而谈，缺乏个性化。用户希望"AI 读取我的全部历史交易统计给出建议"。
- **方案**：`js/ai-service.js` 新增 `buildDeepContext(profile, transactions, daily)` 构建多维度上下文：
  - **收支趋势**：近 7/30 日余额变化斜率
  - **活跃时段**：按 24 小时桶统计交易频次（识别高效/低谷时段）
  - **习惯坚持**：习惯连胜统计 + 完成率
  - **金融利息**：金融系统利息累计 + 当前余额占比
  - **任务结构**：top 任务投入时长 + 分类分布
- **通道**：调用云函数 `timebankAI`（hy3）流式输出，前端 SSE 渲染逐字显示。

#### 3. AI 通道重构（CloudBase 套餐内 AI 额度）
- **背景**：原前端直连 Kimi/MiniMax，每月 20 元订阅仅用 CloudBase 数据库 + 云函数，AI 调用额外按 token 计费。
- **方案**：前端 → 云函数 `timebankAI` → CloudBase AI 通道（混元 hy3）→ 流式返回。
- **成本**：默认走套餐内 4 万资源点兑换的 AI Token，**边际零成本**；同时移除前端明文 API Key，提升安全性。
- **衍生**：每月 20 元支出价值最大化（数据库 + 云函数 + AI + 云存储 + 静态托管全覆盖）。

#### 4. AI 对话弹窗重构（情感化 + 不自动唤起键盘 + 语音转文字修复）
- **背景**：原弹窗进即唤起键盘（移动端体验差）、语音输入内容不显示、样式沉重。
- **重构**：`js/app-reports.js` `openAIAssistantDialog` / `sendAIAssistantMessage`：
  - 进入弹窗**不**自动 `input.focus()`，直接显示"输入框 / 发送 / 语音输入"三个入口。
  - 弹窗降高（78vh）+ 居中宽度 + 浮动定位 + 双层阴影 + 弹性入场动效。
  - 头像 🌟 + 称谓改"AI 伙伴" + 欢迎文案 + "正在思考..." 状态文案。
  - **Bug 修复**：原 `VoiceCommand.customHandler` 通过 `input.value = text` 中转 → `sendAIAssistantMessage()` 读 `input.value` 存在竞态条件，导致用户语音消息不显示。修改 `sendAIAssistantMessage(text)` 支持直接传入文本参数，绕过 input.value。
- **样式**：`css/main.css` 新增 `.ai-assistant-popup` / `.ai-assistant-message` / `.ai-assistant-input-area` 等浮动卡片样式。

#### 5. 隐藏首页 Watch 连接诊断入口（功能保留）
- **背景**：用户反馈首页 Watch 连接状态指示器占位且不必要。
- **方案**：`css/main.css` `.sync-status { display: none !important; }`（功能保留，仅入口不可见）。

#### 6. 版本号同步
- 11 处版本号全部从 v9.34.2 → v9.35.0：
  - 权威源 6 处：index.html (`<title>` / `.version-subtitle` / 关于页 / 用户日志最新条目) + app-1.js `APP_VERSION` + sw.js `CACHE_NAME`
  - Android 工程 2 处：build.gradle `versionName "9.35.0"` + `versionCode 128`
  - 根目录副本 3 处：通过 Copy-Item 同步
  - AGENTS.md 1 处：当前版本字段 + 章节标题 + 版本主题描述

### 衍生收益
- AI 通道重构后，所有 AI 调用统一走云函数，便于后续接入更多模型（hy3 / GLM / Kimi / DeepSeek 等 CloudBase 通道支持的模型）。
- 深度上下文构建可被复用于周报/月报自动生成、个性化任务推荐等场景。
- 自录音 + 云 ASR 方案为后续"语音备注""语音创建任务"等功能提供基础设施。

### 文件清单（本次新增/修改）
- 新增：`js/ai-voice.js`（语音指令模块，~700 行）
- 修改：`js/app-reports.js`（AI 对话弹窗重构、sendAIAssistantMessage 支持 text 参数、流式渲染）
- 修改：`js/ai-service.js`（CloudBase 资源点通道、buildDeepContext、流式 SSE 处理）
- 修改：`css/main.css`（AI 对话弹窗浮动样式、隐藏 .sync-status）
- 修改：`index.html`（用户日志、版本号）
- 修改：`js/app-1.js`（APP_VERSION）
- 修改：`sw.js`（CACHE_NAME）
- 修改：`android_project/app/build.gradle`（versionName/versionCode）
- 修改：`android_project/app/src/main/AndroidManifest.xml`（RECORD_AUDIO 权限）
- 修改：`android_project/app/src/main/java/com/jianglicheng/timebank/MainActivity.java`（动态申请录音权限）
- 修改：`android_project/app/src/main/java/com/jianglicheng/timebank/WebAppInterface.java`（语音桥接方法）
- 修改：`AGENTS.md`（当前版本号、版本主题）

## v9.34.2 (2026-08-16) — 分阶段冷启动 + 同步链路 P0 优化

### 核心变更

#### 1. 分阶段冷启动（首屏不等全量交易）
- **背景**：冷启动首屏被 `loadAllTransactions` 串行翻页（5600+ 条 / 6 页）阻塞，云端冷时数据就绪可达 11s+；而首屏实际只依赖 profile/tasks/running/daily（余额来自云端 `cachedBalance`，不依赖交易全量）。
- **方案**：启动路径 `handlePostLoginDataInit` → `loadAll({ progressive: true })` → 交易仅加载第 1 页（1000 条）即渲染首屏，剩余页由新增 `DAL.continueLoadingTransactions()` 后台续载（`_id` 游标 `orderBy desc`，投影与 `TX_PROJECTION` 严格一致含 `data:true` 灾难防线）。
- **门控体系**：`window.__txFullLoaded` 全量门 + `__awaitTxFullLoaded(timeout)` 超时保护（60s，防续载意外失败时结算死锁）；结算类路径（initApp 自动结算、`processHabitCompletion`、`saveBackdate`）在部分数据窗口内统一 await 门控，延续 9.22.S「数据完整性优先于速度」纪律。
- **连胜保护**：`rebuildHabitStreak` 在窗口期内跳过重建返回 null（防基于不完整交易史算出偏低连胜并写回云端）；续载完成后统一重算所有习惯连胜 + 清睡眠历史缓存 + `updateSleepCard` 重绘 + `updateAllUI` + `recomputeRecommendations`。
- **会话守卫**：`__loadAllSession` 会话号——`loadAll`/`importFromBackup` 递增，续载中检测到会话变更立即放弃并丢弃结果（防旧页污染全量重拉/导入后的新数据）。
- **重构**：`__normalizeTxDoc()` 从 `loadAllTransactions` 抽取（后台续载复用同一转换口径）；`finishHabitCompletionReward()` 从 `processHabitCompletion` 抽取（统一结算出口）。
- **打点**：`updateAllUI` 首屏分步耗时打点（`__updateAllUIParts`，仅首次调用测量，后续零开销）+ `t16_txFullEnd`。

#### 2. Watch 回推去重 + 100ms 防抖（落地 AGENTS.md「待优化」章节）
- **根因**：5 个 Watch `onChange` 末尾无条件全量 `updateAllUI()`；本机操作回推（最高频场景）经 clientId/txId 去重后数据零变化，渲染纯属冗余——即「暂停/继续按钮约 1 秒延迟」的根因。
- **方案**：task/transaction/running 三表 onChange 跟踪 `__meaningful` 实质变更标志——无实质变更直接跳过渲染；有实质变更走 `__scheduleUpdateAllUIFromWatch()` 100ms 批处理防抖（合并窗口内多次回推）。profile/daily 事件均为云端权威推送，全部直接排程防抖。
- **本地路径不受影响**：本地操作（completeTask/pauseTask 等）的 `updateAllUI()` 保持同步直调，即时反馈不变。

#### 3. txId O(1) 快速索引
- **背景**：Watch 回推/增量合并对 `transactions` 的查重依赖 `some/findIndex/filter` 数组扫描，5600+ 条下每次事件 O(N)。
- **方案**：`__getTxById(txId)`——按 `dataVersion` 惰性重建的 Map 索引（只读视图，永不参与写入路径）；`markTransactionsDirty` 后自动重建。watch 增删改查重全部 O(1) 化，收益随数据增长放大。

#### 4. activeSync 智能跳过
- **背景**：30s 周期的 `reconcileCloudAfterWatch` 无条件执行 `fetchDelta`（云函数调用）+ `fetchRunningDelta`（DB 查询），Watch 健康时与推送完全重复。
- **方案**：5 表 watch 全 healthy（`watchRegistered && watchConnected`）+ 失败队列为空 + 距上次强制拉取 < 5 分钟 → 跳过本轮增量拉取；每 5 分钟强制拉取一次兜底（防 WebSocket 半死假健康，心跳 20s 才能察觉）。节省日常后台云端调用约 90%。

#### 5. getDelta 云函数复合游标（同毫秒漏数根治）
- **根因**：旧版翻页用 `_.gt(cursorTime)`，若页边界（满 500 条）恰有后续记录与末条同毫秒，gt 会漏拉（批量导入/补录连发可触发，客户端无感知）。
- **方案**：复合游标 `(_updateTime, _id)`——同毫秒内用 `_id` 严格推进（全局唯一），`_.or([gt(time), (time 相等且 _id gt)])` + 双字段排序；既不漏数也不死循环（简单改 gte 在同毫秒 >500 条时会死循环）。客户端 `mergeTransactionDelta` 按 tx.id 去重，边界重叠不引入重复。

#### 6. 通知口径修正
- **Turbo 通知对齐**：`processNormalCompletion` Turbo 路径通知补上 `获得 X ×倍率 = Y (Turbo)` 格式（原只字未提倍率，与均衡模式不一致）。
- **习惯达标通知金额修正**：`triggerHabitRewardCheck` 路径通知改显示 `Math.round(habitBonusReward * multiplier)` 实际入账值（原显示未乘倍率原值，与入账不符）；与 `finishHabitCompletionReward` 主路径口径统一。

#### 7. 睡眠卡片配色兜底
- `getSleepGradientColorsFromLastRecord` 昨日无记录时，取最近 7 天内最新一条记录配色（原永远停在蓝灰默认色）；卡片颜色反映「最近一次睡眠状态」，卡片内条形图仍保持「昨日」口径。

### 涉及文件
- `js/app-1.js`：分阶段冷启动（loadAll progressive / continueLoadingTransactions / 门控体系 / 会话守卫）、Watch 回推去重+防抖、txId O(1) 索引、activeSync 智能跳过、updateAllUI 分步打点
- `js/app-2.js`：习惯/补录路径门控、rebuildHabitStreak 窗口期跳过、finishHabitCompletionReward 抽取、Turbo 通知对齐、达标通知金额修正
- `js/app-systems.js`：睡眠卡片 7 天配色兜底
- `cloudbase-functions/timebankSync/index.js`：getDelta 复合游标
- `index.html` / `sw.js` / `build.gradle` / `AGENTS.md`：版本号 v9.34.2 / versionCode 127 / 状态同步

## v9.34.1 (2026-08-15) — 习惯连胜修复 + 手动补录配额对齐 + 详情行公式化

### 核心变更

#### 1. 习惯连胜连续性算法重构（跨年安全）
- **根因**：`computeHabitStreakFromTransactions` / `rebuildHabitStreak` 用「周期内第一笔交易日期」的绝对日差判断连续（weekly 要求恰好 7 天），导致每周不同天完成的习惯 streak 永远卡在 1、习惯奖励几乎从不发放（如「称体重」）。
- **方案**：新增 `getHabitPeriodSeq()` 按周期序号判断连续（daily=绝对日号、weekly=周网格号 1970-01-05 周一基准、monthly=月序号），双端（app-1.js 纯计算 / app-2.js 重建）同一算法；`lastCompletionDate` 改存周期起始日（原存周期内第一笔交易日期）。
- **发放条件单条件化**：`shouldAwardBonus = newStreak > oldStreak`，同周期内重复完成不增长 → 不重复发放（原双条件 `thisCompletionStartsNewStreak || willReachTarget` 会误杀部分正常达标场景）。

#### 2. 习惯奖励 P0 余额补偿
- **根因**：addTransaction 时只入账了基础奖励，合并进描述的习惯奖励未同步计入余额，本地余额与明细不符。
- **方案**：`currentBalance += bonusAdjusted`，与补录路径 `addHabitRewardToTransaction` 对称；描述与通知统一显示实际入账金额（含倍率），不再显示未乘倍率的原值（P2-2 文案口径）。

#### 3. 手动补录配额对齐（与正常消费一致）
- **按次消费（continuous_redeem）**：补录复用 `calculateQuotaSpendInstant`——习惯配额模式下额度内 50%、超出 200%；无配额/非习惯退化为固定 consumeTime，行为不变。
- **持续消费（continuous/continuous_target）**：补录复用 `calculateAutoDetectSpendByHabitMode`——配额拆解描述三种情况（部分额度内/完全超出/完全额度内）与动态倍率，与正常消费同文案。
- **自动检测补录**：`createAutoMakeup`/`createAutoCorrection` 消费类改用 `getSpendMultiplier()`（原写死 1.0，Turbo 下补录消费漏乘 ×1.5）；惩罚倍率显示用纯惩罚值（不再混入配额折扣效果，避免「×0.6惩罚」误导）；文案区分 `(Turbo)` 与均衡调整。
- **rawSeconds 字段**：计时消费 amount 含配额折扣/翻倍效果，新增 `rawSeconds` 记录原始使用时长，展示层与配额用量统计不再从 amount 反推。

#### 4. 详情行公式化渲染（多层嵌套体系）
- **模型**：基础奖励 B=⌊原始时间 × 任务倍率⌋，入账 A=round((B+D)×K)+round(H×K)。
- **渲染**：新增 `renderFormulaDetail()`——(基础组) 圆括号（时间+任务倍率 ≥2 项）、[总和组] 方括号（加项非空即 ≥2 项）、×K 外层倍率（K≠1 着色、任务倍率不着色）；达标蓝 `bonus-target`、习惯金黄 `bonus-habit`、无中文字样。
- **G1 修复**：达标分支正则尾部放宽 `(?:均衡调整|Turbo)(?:含[^)]*)?\)`，恢复 `×1.5 (Turbo含达标奖励)` 形态中丢失的外层倍率（根因 app-2.js balanceModeSuffix 含 `含达标奖励` 提示）。
- **G2 修复**：balanceEndMatch 标题 `[^（(]+?` 禁括号，防止 `(15分 × 0.5)` 污染标题并丢失任务倍率。
- **习惯奖励口径**：详情行保持分量原值（从 balanceAdjust.habitBonus 还原），描述文案显示入账值，两端与末尾倍率心算一致（`[(原值+原值)×K]` 而非「原值+入账值」混算）。

### 涉及文件
- `js/app-1.js`：getHabitPeriodSeq、computeHabitStreakFromTransactions 连续性算法
- `js/app-2.js`：rebuildHabitStreak 同算法、P0 余额补偿、saveBackdate 配额对齐、rawSeconds
- `js/app-systems.js`：createAutoMakeup/createAutoCorrection 消费倍率与文案
- `js/app-reports.js`：renderFormulaDetail、G1/G2 正则、四分支 detail 组装统一
- `index.html` / `sw.js` / `build.gradle` / `AGENTS.md`：版本号 v9.34.1 / versionCode 126 / 状态同步

## v9.34.0 (2026-08-15) — Turbo 模式 + 金融利率改革 + 宽屏双列布局重构

### 核心变更

#### 1. 新增 Turbo 快速赚取模式
- **定位**：用户存在大量负余额、想快速赚取时间时开启的加速方案。
- **规则**：所有获取时间 ×1.5、所有消费时间 ×1.5、持续期间金融利率锁定 0.5%、取消负余额惩罚。
- **与均衡模式互斥**：开启一个自动关闭另一个（`turboMode.enabled` 与 `balanceMode` 双开关互斥）。
- **倍率收敛**：重构 `getEarnMultiplier()` / `getSpendMultiplier()` 统一倍率计算，Turbo 优先于均衡模式；均衡模式只作用于获取，消费侧仅考虑 Turbo。
- **影响范围**：任务结算、消费兑换、睡眠奖励/扣减、屏幕时间节省/扣减统一通过倍率函数收敛，避免分散乘数遗漏。
- **跨设备同步**：Turbo 开关状态云端实时同步（`app-1.js` subscribeAll / 云端恢复）。
- **测试版限制**：暂不限制使用时长与次数（正式版计划 30 天 / 一年 1 次）。

#### 2. 金融利率改革
- **负余额惩罚全面取消**：`shouldApplyNegativeBalancePenalty` 恒返回 `false`，清理所有消费结算点的 ×1.2 惩罚逻辑（此前仅屏幕时间超限惩罚，后全面取消）。
- **利率锁定 1%**：存款/贷款利率默认值、本地加载、云端同步全部强制为 1%。
- **新增 `getFinanceRate(type)`**：Turbo 开启时返回 0.5%，否则返回 `financeSettings`（默认 1%）。替换所有利率引用点（利息结算 `settleDailyInterest`、今日利息预估 `getExpectedTodayInterest`、报告页投影 `computeInterestProjection`、`updateFinanceSystemUI`/详情）。
- **利率不受 1.5 倍影响**：×1.5 仅作用于获取/消费时间，利率为独立锁定值，不乘倍率。

#### 3. 宽屏双列布局重构
- **修复设置页串页**：v9.32.1 中 `#reportTab { display:grid }` ID 选择器优先级过高，导致宽屏下报告页恒显示。为宽屏双列规则添加 `.active` 限定并扩展到设置页。
- **统一双列布局**：报告页/设置页宽屏（≥768px）使用 CSS Grid 最普通双列（卡片左→右、上→下），两张卡片等高拉伸填满行高，消除大面积空白。
- **停用设置页 masonry 分列**：`app-systems.js` 停用设置页的 masonry，统一走 CSS grid。

#### 4. 其他
- **荣耀桌面白名单修复**：白名单用 `getInstalledApps()` 会过滤掉无 launchIntent 的系统桌面，通过 Home intent 识别系统桌面并加入白名单（`WebAppInterface.java`）。
- **屏时间超限惩罚取消**：屏幕时间超限结算按实际超出量 1.0 倍扣减，取消 1.2 倍惩罚倍率。
- **卡片高度/按钮对齐**：标准卡 `justify-content: space-between` 吸收安卓端字体行高差；三按钮 `min-width: 0` 修复窄屏不对称。
- **说明弹窗合并**：均衡模式 + Turbo 说明合并为「获取倍率模式」一张卡片、一个 `?` 弹窗（`showModeInfo`）。

### 涉及文件
- `js/app-1.js`：Turbo 状态管理、云端同步、UI 初始化
- `js/app-systems.js`：倍率函数、利率函数、Turbo 开关、财务系统 UI
- `js/app-2.js`：任务结算/消费兑换应用倍率
- `js/app-sleep.js`：睡眠奖励/扣减应用倍率
- `js/app-reports.js`：每日详情倍率识别、利息投影
- `css/main.css`：宽屏双列、卡片高度、按钮对齐
- `index.html`：设置页合并卡片、说明弹窗
- `WebAppInterface.java`：荣耀桌面白名单

## v9.33.0 (2026-08-12) — 破产保护系统尝试（已放弃，代码已回退）

> ⚠️ **状态：已放弃**。本次尝试的代码已于当日全部回退至 v9.31.0，未推送任何版本。本记录仅作技术存档，供日后技术成熟时再次开发参考。

### 背景

当用户因债务过大、利息过重对偿债感到无能为力时，希望引入类似现实个人破产制度的「破产保护」机制：打包所有债务、余额清零、每日从结余扣除 10% 无息分期偿还。开发过程中发现整体复杂度过高，涉及余额一致性、报告污染、跨设备同步、利息系统互斥、任务执行规则等多处耦合，最终决定放弃。

### 已实现的核心设计（供日后参考）

#### 数据结构
```js
let bankruptcySettings = {
    status: 'inactive',           // 'inactive' | 'active' | 'exited'
    debtAmount: 0,                // 原始破产债务（秒）
    debtRemaining: 0,             // 剩余债务（秒）
    debtRepaid: 0,                // 已偿还总额（秒）
    appliedAt: null,              // 申请时间 ISO
    exitedAt: null,               // 退出时间 ISO
    exitReason: null,             // 'repaid' | 'negative_balance' | 'manual'
    lastAppliedYear: null,        // 上次申请的自然年（频次限制：每年最多 1 次）
    repaidDates: []               // 已偿还日期列表（防重复结算）
};
const BANKRUPTCY_REPAY_RATE = 0.10;  // 每日偿还余额的 10%
```

#### 关键规则
- **申请条件**：当前余额为负 + 本年度未申请过
- **申请效果**：余额清零，负值绝对值打包为 `debtAmount`，状态置为 `active`
- **偿还机制**：每日结算时间（与金融系统 `financeSettings.settlementTime` 一致）从当前余额扣除 `Math.floor(Math.max(0, currentBalance) * 0.10)`，与利息系统**互斥**（保护期内 `checkAndSettleInterest` 早退，由 `checkAndSettleBankruptcy` 接管）
- **退出方式**：① 还清债务自动退出（`repaid`）② 余额变负强制退出（`negative_balance`）③ 测试模式主动退出（`manual`）
- **强制退出结转**：剩余债务通过 `bankruptcyMeta` 标记的 spend 交易结转为普通欠款，恢复计息
- **任务执行规则**：
  - 兑换任务（`instant_redeem`）：允许执行，但若会导致余额变负，弹窗风险提示确认
  - 持续消费任务（`continuous_redeem`）：允许执行，停止后检查余额，变负则强制退出
- **频次限制**：每年最多 1 次（`lastAppliedYear`）

#### 交易标记方案（核心难点）

破产申请/偿还/结转产生的交易使用 `bankruptcyMeta: true` 标记 + `isSystem: true` 双标记：
- **余额一致性**：保留交易记录确保 `currentBalance` 计算正确（`addTransaction` 内部累加）
- **报告隔离**：报告页所有聚合函数（`_computeFilteredTransactions` / `collectHeatmapDailyData` / 热图 / 饼图 / 走势图）集中过滤 `bankruptcyMeta`，不污染图表
- **交易流水隐藏**：交易流水页通过 `isSystem` 过滤系统交易

#### 跨设备同步
- `bankruptcySettings` 通过 `DAL.saveProfile` 写入 `tb_profile`，4 处 `applyFinanceDataFromCloud` 调用点旁均增加 `applyBankruptcyDataFromCloud` 调用
- **多设备偿还去重**：使用 `repaidDates` 数组 + 交易级 `bankruptcyData.date` 字段双重去重，防止并发处理导致双倍偿还

#### UI 设计
- **余额卡片**：保护期内余额数字前显示脉冲盾牌 🛡️，底部"预计今日利息"切换为"预计今日偿还 xx / 剩余债务"
- **设置页**：金融系统区块后新增「破产保护系统」独立区域，三态状态卡（active/exited/inactive）+ 债务进度条 + 申请按钮

### 放弃原因（复杂度分析）

1. **余额一致性与报告隔离的矛盾**：破产申请需要"清零余额"但不能产生真实收入交易（会污染报告图表），必须引入 `bankruptcyMeta` 元标记并在所有聚合点过滤。随着聚合点增多（热图、饼图、走势、KPI、每日详情…），过滤遗漏风险线性增长，维护成本高。

2. **跨设备同步复杂度**：偿还结算涉及"余额扣除 + 债务减少 + 交易生成"三步原子操作，多设备并发时需要交易级去重 + 日期数组去重双重保险。云函数串行化写入虽能互斥，但前端 Watch 回推仍可能触发竞态。

3. **与现有系统耦合点过多**：
   - 利息系统（互斥早退）
   - 兑换任务（风险提示 + 退出检查）
   - 持续消费任务（停止时退出检查）
   - 余额卡片渲染（盾牌 + 偿还信息替代利息）
   - 设置页（新增区域）
   - 自动结算流程（新增 `checkAndSettleBankruptcy` 步骤）
   - 云端同步（4 处 profile 应用点）

4. **退出结转的语义模糊**：强制退出时剩余债务结转为普通欠款，但"普通欠款"本身依赖金融系统的 loanRate 计息，而金融系统可能未启用，导致结转后债务行为不一致。

### 日后再次开发的建议方向

1. **简化余额模型**：考虑将破产债务作为独立字段（不通过交易影响 `currentBalance`），偿还时直接修改 `debtRemaining` 并生成一条**用户可见**的偿还交易（不隐藏），避免 `bankruptcyMeta` 过滤的维护负担。
2. **后端原子化**：偿还结算整体迁移至云函数 `tbMutation`，前端只负责拉取结果，消除跨设备竞态。
3. **降低耦合**：破产状态作为金融系统的子模式（而非独立系统），复用金融系统的结算/同步/UI 框架，减少新增代码点。
4. **MVP 先行**：第一版只做"申请 + 每日偿还 + 还清退出"三条主路径，不做"强制退出结转"和"风险提示"，验证核心流程稳定后再逐步扩展。

### 备份数据验证

放弃前导出的备份 `D:\TimeBank\log&data\timebank_backup_2026-08-12.json` 已验证完全干净：
- 5509 条交易中无任何 `bankruptcyMeta` 字段、无 `bankruptcy-*` systemType、无 `system_bankruptcy_*` taskId
- 顶层无 `bankruptcySettings` 字段
- 余额 -567661 秒与交易累加值完全一致
- 可安全用于恢复

## v9.32.1 (2026-08-11) — 首页三卡片切换动画 + 报告宽屏双列 + 近期余额图表修复

### [UX] 首页三卡片纳入页面切换动画
- **背景**：v9.29.0 引入 Tab 方向性切换动画（tab-from-right/tab-from-left），但首页 cardStack（余额/屏幕时间/睡眠三卡片）未纳入，切换时无动画。
- **方案**：
  - CSS（main.css L738-758）：`.card-stack` 添加 transition（opacity/transform 0.28s）；新增 `.is-hiding` 淡出上移类；新增 `tab-from-right`/`tab-from-left` 弹入动画 keyframes。
  - JS（app-1.js switchTab L8891-8923）：cardStack 纳入方向动画系统。进入首页时添加方向类弹入；离开首页时添加 is-hiding 类淡出后 display:none；非首页间切换直接隐藏。堆叠/展开状态均视为整体弹入。
- **衍生收益**：三卡片切换与 Tab 内容切换动画一致，整体丝滑感提升。

### [UI] 报告页宽屏模式重构为最简单双列布局
- **背景**：v9.30.0 宽屏模式为"卡片内部双图并排"（余额2×2/饼图并排/走势并排/热力图双月/KPI 6×2），逻辑复杂且近期余额2×2空白过大。
- **方案**：
  - CSS（main.css L864-878）：删除旧宽屏内部样式（.dual-chart-row/.heatmap-dual/.kpi-table-grid/.balance-trend-grid-2x2），新增 `@media (min-width:768px) #reportTab { display:grid; grid-template-columns:1fr 1fr }`，所有卡片两两横向排列，grid 默认 stretch 等高。
  - JS（app-reports.js 4处）：活动日历/构成分析/走势分析/详细数据行数 wide 判断全部改为 false，取消内部双图并排。
  - JS（app-systems.js L2436）：REPORT_WIDE_BREAKPOINT 900→768。
  - JS（app-2.js updateBalanceTrendCard）：删除宽屏2×2四周期同屏分支，统一单周期渲染。
- **风险**：无数据完整性风险，纯布局调整。

### [Fix] 近期余额图表修复（用户反馈）
- **Bug 1**：折线图最右端标注 `-xxx.xh` 的 `h` 被截断。
  - **根因**：SVG `pad.right=12` 不足，负数标注宽度超过留白。
  - **修复**：`pad.right` 12→28（app-2.js L2352）。
- **Bug 2**：90日/全部模式标注点稀疏，图表空白过大。
  - **根因**：`getBalanceKeyPoints` 的 minGap 按 `Math.max(4, Math.ceil(total/9))` 计算，90日时 minGap≥4 导致标注点过少。
  - **修复**：minGap 固定为1（app-2.js L2339），让所有关键点都标注。
- **清理**：删除 buildBalanceTrendChart 的 compact 参数及相关分支（idSuffix、pad分支、日期标签条件、compact摘要返回），函数签名简化为 `buildBalanceTrendChart(period)`。

### 版本号
- versionCode 123→124，versionName 9.31.0→9.32.1
- 11处版本号同步完成，双端 diff 强校验通过

## v9.31.0 (2026-08-07)

### [架构] 迷你卡片范围四档滑块（替代旧 boolean 开关）

- **背景**：v9.18.0 引入的「最近任务迷你卡片」仅是 boolean 开关（`MINI_CARD_ENABLED`），作用域固定为最近任务区。v9.31.0 要把迷你卡能力扩展到分类任务区，需要一个能区分区域的范围控制。
- **变更**：
  - 状态变量：`MINI_CARD_ENABLED`（boolean）→ `MINI_CARD_MODE`（`'off'|'recent'|'category'|'all'`）
  - localStorage 键：`miniCardEnabled` → `miniCardMode`（旧键不再被读取，默认 `'off'`，用户需重新选择档位）
  - 设置页 UI：旧 `<label class="switch"><input type="checkbox">` → 新 `.style-switcher + .style-btn` 四档分段选择器（与卡片风格选择器 `cardVisualModeSwitcher` / `recentRowsSwitcher` 完全一致的风格），删除旧的悬浮指示器滑动动效方案
  - 函数更名：`toggleMiniCard` / `initMiniCardToggle` → `setMiniCardMode(mode)` / `initMiniCardModeSelector()` / `syncMiniCardModeSwitcher(mode)`（后者复用 `syncCardVisualModeSwitcher` 同款 active 类高亮逻辑）
- **作用域判定**：`shouldMiniForCategory()`（mode 为 `'category'` 或 `'all'` 时返回 true）；最近任务区判定改为 mode 为 `'recent'` 或 `'all'`。

### [架构] 升格状态按作用域隔离（recent / category）

- **问题**：旧 `PINNED_MINI_CARDS` 是单一全局 `Set`，分类任务区长按升格会把 taskId 写入同一 Set，导致最近任务区同 id 卡片也被识别为"已升格"而联动膨胀。
- **重构**：将三个全局容器改为按 scope 隔离的对象：
  ```js
  // 旧
  let PINNED_MINI_CARDS = new Set();
  let PINNED_MINI_TIMERS = new Map();
  let PINNED_MINI_PRESS_HANDLES = new Map();
  // 新
  let PINNED_MINI_CARDS = { recent: new Set(), category: new Set() };
  let PINNED_MINI_TIMERS = { recent: new Map(), category: new Map() };
  let PINNED_MINI_PRESS_HANDLES = { recent: new Map(), category: new Map() };
  ```
- **scope 来源**：`renderTaskCards` 通过 `options.pinScope`（默认 `'recent'`）传入；`__pinMiniStart` 通过 DOM 上下文 `event.target.closest('.category-tasks-grid')` 判断 scope（无法依赖 options，因为是事件回调）。`__pinMiniCancel`（松手取消）两处 scope 都清，因为松手时无法精确判断 scope。
- **下游函数**：`_computeGridLayout` / `_computeRecentRenderSig` / `_applyExplicitGridLayout` / `_animateTaskPromotion` / `_animateTaskDemotion` 均新增 `pinScope` 参数（或从 `options.pinScope` 读取），按 scope 查对应 Set/Map。

### [Feat] 分类任务迷你卡支持（复刻最近任务全部规则）

- **CSS**（`main.css`）：新增 `.category-tasks-grid.category-mini-mode` 类，复用最近任务区 grid 参数（`grid-auto-rows: 44px` / `grid-auto-flow: dense` / `gap: 8px`），标准卡/运行卡 `grid-row: span 3`，迷你卡背景/阴影/圆角统一。`.running-in-grid` 高亮选择器扩展到 `.category-tasks-grid`。
- **`renderCategoryTasks`**：新增 `miniForNotRunning: shouldMiniForCategory()` 和 `pinScope: 'category'` 两个 renderOptions；grid 元素根据 `shouldMiniForCategory()` 添加 `category-mini-mode` 类；记录 `_recentRenderSig`（key 为 `cat-${containerId}-${category}`）。
- **`_liftRunningCardsInGrid`**：分类任务迷你模式（`category-mini-mode`）走扁平化布局（直接 return，与最近任务区一致），避免旧 absolute 定位导致运行卡与迷你卡排布冲突。
- **`_applyExplicitGridLayout`**：早退检查从 `if (!container.classList.contains('recent-tasks-grid')) return` 改为允许 `recent-tasks-grid` 或 `category-mini-mode` 通过，使分类任务升格卡也能走显式布局实现覆盖模式（跨 3 子行 + 被覆盖卡 `display:none`）。
- **动画接入**：`__pinMiniStart` 分类任务区分支直接调用 `_animateTaskPromotion`（不走 `updateCategoryTasks`，因为 `renderCategoryTasks` 第一步 `container.innerHTML` 重建会销毁 DOM 导致 `_findCardEl` 找不到迷你卡）。新增 `_getCategoryGridRenderContext(grid, catWrapper)` 辅助函数复用 `renderCategoryTasks` 的上下文计算逻辑（visibleTasks / renderOptions / _gridKey）。
- **`_animateTaskPromotion` / `_animateTaskDemotion`**：新增 `_isRecentGrid` 判断，分类任务区不走 `_truncateTasksByRegions`（visibleTasks 已在 renderCategoryTasks 截取），并拼接 `options.prefix`（宠物 HTML）。
- **`renderCategoryTasks` 防打断**：函数开头检测 `_promotionInProgress` 中是否有 `cat-` 前缀的 key，有则跳过本次渲染（避免动画进行中 DOM 重建打断动画）。

### [UI] 「全部任务」改名「分类任务」

- `index.html` 两处 section-title（earn / spend 区）+ info-button aria-label 同步改名，更准确描述该区域按分类组织任务的特性。

### 风险评估

- **升格状态丢失**：`PINNED_MINI_CARDS` 结构变更（Set → `{recent:Set, category:Set}`），旧用户已 pin 的临时状态会丢失。但升格是 10 秒自动退回的临时态，无数据丢失，影响可忽略。
- **localStorage 键变更**：旧 `miniCardEnabled` 不被新代码读取，用户升级后迷你卡默认关闭，需重新选择档位。属于新功能上线的可接受成本。
- **覆盖模式一致性**：分类任务升格覆盖模式与最近任务区逻辑完全一致（同一套 `_computeGridLayout` / `_applyExplicitGridLayout`），已验证 grid 列数计算、被覆盖卡隐藏、末端卡不挤出等行为。
- **动画 DOM 重建风险**：分类任务区升格动画依赖 `__pinMiniStart` 直接调用动画函数绕过 `renderCategoryTasks`，并通过 `_promotionInProgress` 的 `cat-` 前缀 key 防止动画期间被重渲打断。若动画异常退出未清理 key，会导致分类任务区不更新——已通过 try/finally 确保清理。

## v9.30.1 (2026-08-06)

### [Fix] 平板端屏幕时间卡片/小组件显示为 0（跨设备行为差异）

- **症状**：平板端屏幕时间管理卡片始终显示 0 分钟，桌面小组件同步为 0；但点击卡片打开的详情弹窗（各应用使用时间）显示正常，每日结算记录也正常。手机端同版本无此问题。
- **根因**：`WebAppInterface.getTodayScreenTime`（卡片+小组件用）在 v7.18.2 引入了 `usageStats.getFirstTimeStamp()` 日期过滤——判断桶的 `firstTimeStamp` 是否属于"今天（同年同日）"才累加。但 Android `UsageStatsManager.INTERVAL_DAILY` 桶的 `firstTimeStamp` 在不同设备/系统版本上对齐策略不一致：
  - 手机端：桶按本地零点对齐，`firstTimeStamp` = 今天 00:00，过滤后仍保留
  - 平板端：桶可能按设备重启时间或 UTC 零点对齐，`firstTimeStamp` ≠ 今天 00:00，今天的数据被误判为"非今天"全部过滤掉，返回 0
- **对比**：`getAppUsageList`（详情弹窗用）和 `getScreenTimeForDate`（每日结算用）均**无此过滤**，直接累加查询区间内所有桶的 `getTotalTimeInForeground()`，故显示正常。
- **修法**（`WebAppInterface.java`）：移除 `getTodayScreenTime` 内的 `getFirstTimeStamp()` 日期过滤逻辑，与另外两个方法行为统一。查询时已指定 `startTime=今天0点`，系统返回的桶必与该区间重叠，无需二次过滤。
- **风险评估**：理论上极少数情况下，若系统返回的桶跨午夜，可能包含昨晚 23:59 前后的少量数据。但与详情弹窗、每日结算行为一致（它们本就不过滤），用户已确认这两个是"正常"的，故可接受。手机端行为不变。

### [UX] 双卡堆叠：未启用屏幕时间卡片时睡眠卡片也形成堆叠

- **背景**：v9.30.0 完成三卡堆叠（余额+屏幕时间+睡眠）视觉。但用户在未启用屏幕时间管理、仅启用睡眠时间管理时，余额卡 + 睡眠卡两张收起卡片是独立排列（睡眠卡有完整圆角、正常间距），未形成堆叠效果，与三卡时的堆叠观感不一致。
- **根因**：
  1. `updateStackedContainerVisibility`（`app-systems.js`）L2241-2242：屏幕时间不可见时无条件添加 `st-no-screen-time` 类，让容器恢复正常间距（无负 margin），导致睡眠卡无法堆叠到余额卡下方
  2. `.sleep-card-wrapper.first-visible-card`（`main.css`）L1192-1199：睡眠卡作为第一个可见卡片时强制 `border-radius: 15px`（完整圆角）+ `padding: 12px 16px`（无堆叠补偿），与堆叠状态视觉冲突
- **修法**：
  1. `st-no-screen-time` 触发条件改为 `!screenTimeVisible && !sleepVisible`——仅当屏幕时间和睡眠都不可见时才恢复正常间距；睡眠可见时保持容器负 margin，睡眠卡向上嵌入余额卡下方
  2. `.first-visible-card` 收起态：`border-radius: 0 0 15px 15px`（顶部圆角去掉，被余额卡遮挡）+ `padding: 22px 16px 12px 16px`（顶部补偿，与屏幕时间卡 22px 一致，避免内容被余额卡遮挡）。展开态保持 `margin-top: 0` + 容器 `st-expanded` 的 +12px，独立显示
- **边界场景验证**：
  - 仅睡眠可见+收起：容器 -12px，睡眠顶部被余额遮挡，header 22px 补偿 → 堆叠 ✓
  - 仅睡眠可见+展开：容器 +12px(st-expanded)，睡眠 margin-top:0，圆角 15px → 独立 ✓
  - 三卡片都在：睡眠无 `first-visible-card`，行为不变 ✓
  - 宽屏：强制展开 + `margin:0 !important`，不受影响 ✓

### 衍生收益

- 三个屏幕时间查询方法（`getTodayScreenTime` / `getAppUsageList` / `getScreenTimeForDate`）行为统一，消除设备差异导致的显示不一致
- 堆叠视觉在不同卡片组合下保持一致（三卡/两卡堆叠观感统一）

## v9.30.0 (2026-08-06)

### [Feat] 报告页宽屏布局：单列 + 卡片内部横向扩容

- **设计取舍**：旧方案宽屏多列瀑布流（`applyMasonryLayout`）导致卡片顺序视觉混乱、用户难定位。v9.30.0 改为单列布局 + 卡片内部横向扩容，宽屏红利用于"同屏看更多维度"而非"同屏看更多卡片"
- **宽屏判定**（`app-systems.js`）：新增 `REPORT_WIDE_BREAKPOINT=900`、`isReportWideMode()`、`syncReportWideBodyClass()`、`initReportWideLayout()`。阈值 900px：平板横屏（≥1024）触发，手机横屏（640-900）与分屏不触发。`report-wide` body class 控制 CSS 媒体查询。`applyMasonryLayout` 对 `reportTab` 直接 return 并清理残留列结构
- **余额趋势 2×2**（`app-2.js`）：`getBalanceDataForPeriod` 拆分为 `getFullBalanceSeries`（全量序列，O(N) 扫描一次）+ `slice(-days)` 截取。缓存键 `dataVersion|currentBalance` 双重保险防陈旧（利息等非交易路径改余额）。`buildBalanceTrendChart` 新增 `compact` 参数，SVG 渐变 id 加 `-p{period}` 后缀防四图串色。宽屏四周期同屏，当前余额顶部统一展示一次，每格仅净变动
- **构成/走势双图并排**（`app-reports.js`）：`renderPieCharts` / `updateTrendChart` 宽屏改 `dual-chart-row` flex 布局，跳过 swiper 初始化
- **活动日历双月并排**（`app-reports.js`）：`updateActivityHeatmap` 重构，抽离 `collectHeatmapDailyData(startMs, endMs)` + `buildHeatmapMonthCellsHTML(year, month, dailyData)`，宽屏渲染 `heatmap-dual` 双面板（左=当前导航月，右=下月），月份切换按钮在右侧已到当前月时禁用
- **KPI 6×2**（`main.css`）：`@media (min-width: 900px)` 下 `.kpi-table-grid` 改 6 列，卡片高度减半
- **跨阈值重渲染**（`app-systems.js`）：resize/orientationchange 跨 900px 阈值时强制重渲染各卡片（`updateActivityHeatmap` / `updateChartAnalysis` / `updateTrendChart` / `updateDetailedDataTable` / `updateBalanceTrendCard`），因 `updateAllReports` 有 dataVersion 守卫会跳过，故直接调用无守卫的卡片更新函数

### [Feat] 任务完成庆祝动效

- **卡片高光闪烁**（`main.css` `.card-complete-flash`）：`radial-gradient` 白→分类色→透明，`--flash-color` 由 JS 注入分类色 rgba。仅动画 opacity（不触碰 transform/backdrop-filter，避开毛玻璃缩放性能红线），0.65s ease-out
- **奖励徽章弹入**（`main.css` `.std-complete-reward`）：fixed 定位挂在 body 层（不怕完成后立即重渲染），在完成按钮位置弹性弹入（scale 0.4→1.1→1），上浮 -48px 淡出，1.05s。`.mini` 变体适配 44px 迷你卡比例。仅 transform+opacity 动画

### [Core] 升降格动画重构：morph-content-only 揭示层

- **新增 `.morph-content-only` 类**（`main.css`）：克隆卡仅保留内容，外壳（背景/边框/阴影/毛玻璃）全部隐形，与壳幽灵叠加时不产生双层背景。用于升降格变形后半程内容零拉伸浮现

### [Fix] 长按升格按钮频闪根治（fix14）

- **根因**（与历史 fix6-13 诊断方向不同）：`.task-btn` 声明了 `opacity 0.2s ease` transition（`main.css` L308-311），而 `.task-name`/`.task-category` 无此过渡。handoff 恢复 `t.style.opacity=''` 时按钮走 0→1 的 0.2s 淡入（克隆已 remove，按钮区真空→淡入），标题/分类瞬时恢复故不闪。历史 fix6-13 全部在调 WAAPI/克隆时序，未触及 CSS transition 这个真正差异源
- **修法**（`app-1.js` handoff）：恢复 opacity 前临时 `transition: none` + `void t.offsetWidth` 强制 reflow，让 opacity 同帧瞬时生效，再恢复 transition。保留按钮正常按压/hover 反馈，零副作用

### [UX] 升格按钮飞行重构：单 tc 提前就位（fix15-19）

- **fix15 双克隆全程交叉**：fc/tc 同起同终、全程交叉淡入淡出、tc 边飞边 scaleX 放大。问题：src（迷你按钮）与 tRect（全宽按钮）尺寸+内容差异大，交叉暴露成"两个按钮"
- **fix16 对称 scale**：fc/tc 都从 src 尺寸变形到 tRect 尺寸，消除高度不匹配重影。问题：仍是两个按钮同时可见
- **fix17 单 tc**：删除 fc，只保留 tc 独自飞行淡入。问题：WAAPI startTime 前有空白（t 已隐藏，tc 未就位）
- **fix18 fc 短暂顶替**：恢复 fc 在 src 原位 identity 覆盖，移动一小段后淡出。问题：fc 是 src 的 cloneNode 但样式与迷你卡不符
- **fix19 最终方案**：删除 fc，tc 在 append 前设置 inline `transform=scale(sxStart,syStart)` + `opacity=1`，使其在 WAAPI startTime 之前就处于"src 尺寸 + 位于 src 中心"的就位态，无缝覆盖原迷你按钮。tc 全程 opacity:1（不淡入），只有飞行 + scale 变形，落定 handoff 交接给真按钮 t

### [Perf] 余额序列缓存

- `getFullBalanceSeries` 缓存全量序列，四周期同屏渲染时只扫描一次交易（O(N)），避免 4×O(N) 重复扫描。缓存键 `dataVersion|currentBalance` 双重保险

### 衍生收益

- 报告页多列瀑布流死代码清理（`reportTab` 不再走 `applyMasonryLayout`）
- 升格 flyGrow 分支注释完整记录 fix6-19 演进史，便于后续维护
- SVG 渐变 id 唯一化（`-p{period}` 后缀）防止多图同屏串色

## v9.29.5 (2026-08-03)

### [Core] 长按迷你卡升格重塑：挤出+连锁补位 → 直接拓展覆盖

- **布局模型重写**（`_computeGridLayout`）：旧模型 span3 卡占位后其余卡按 DOM 顺序连锁补位、超出容量的末尾卡被 evicted（下滑消失）；新覆盖模式下普通卡全部停留自然位置（零位移），span3 卡按边界规则原地拓展（首行只向下/末行只向上/中间行居中），被覆盖卡进 `covered` 集合由 `_applyExplicitGridLayout` 设 `display:none` 静默隐藏（保留 DOM，退回后自动恢复）；网格总行数 = ceil(L/cols) 恒定，末端卡永不消失
- **截取函数重写**（`_truncateTasksByRegions`）：旧“按3张分组的 region 预算”有两处缺陷：①“零头不计容量直接保留”导致超出容量的 1-2 张卡独占一行；② pinned 卡计整 region，预算满时 pinned 卡自身被 break 剔除（长按末端卡会爆炸消失）。覆盖模式下网格高度仅由列表长度决定，截取简化为纯槽位容量：迷你模式 cap = regionLimit×3（每卡恒占 1 槽），标准模式 cap = regionLimit；升格不再改变任何卡片取舍 → 升格零消失
- **升格动画双分支**（`_animateTaskPromotion`）：长按升格改单阶段原地膨胀——迷你幽灵（真实内容保无缝起点，translate+非等比 scale 变形到标准矩形，后半程淡出）+ 放大幽灵（标准卡内容从迷你矩形弹性长大）双轨交接，被覆盖卡轻柔淡出；开始持续任务保留两阶段链路（飞行→放大→重排 FLIP），被覆盖卡改为下滑退场（`_animateCoveredCardsAway` 替代 `_pushOutDisappearingMiniCards`，按 covered 集合而非列表差集取目标）
- **新增退回动画**（`_detectDemotion` + `_animateTaskDemotion`）：长按到期/停止运行时标准卡幽灵原地缩回迷你位（380ms 无回弹），曾被覆盖卡随缩小错峰淡入逐渐显露；升/降级与其他卡变化并发时（签名差异>2 条）自动降级通用 FLIP 兜底
- 所有动画分支（升格/退回）重渲染前必须先走同一截取，防止云端回推绕过容量限制出现临时多余卡

### [Core] 列数读取重构：防内联污染 + 隐藏容器兜底

- `_getGridColumnCount` 改为容器宽度+真实 gap 反推（列数是 `repeat(auto-fit, minmax(min(100%,152px),1fr))` 下宽度的纯函数）：旧读 computed gridTemplateColumns 会被卡片的内联 `gridColumnStart`（升格显式定位残留）撑出隐式列，横→竖屏后仍报横屏列数 → 截取容量按错误列数放大 → 竖屏行数膨胀
- 隐藏容器兜底链：非激活页 display:none 时 clientWidth=0 不再直接返回 1 列（否则单列布局被烤进内联样式，切页后先单列几秒才恢复）——先借同类可见网格宽度（获得/消费网格等宽），再用视口宽-32px 估算

### [Perf] 动效节奏统一：匀速模型 MOTION 常量体系

- 旧固定时长 400ms 导致短移飘、长移赶；错峰按卡片序号无上限叠加，卡多时整体节奏被拉长。新增 `MOTION_SPEED=1.0px/ms、MIN 240ms、MAX 600ms、STAGGER 35ms（仅前 6 张递增）、SPRING/PUSH 双曲线`，`_motionDuration(dist)` 按时长∝距离计算；FLIP 主补位、升格重排、分类时间排序全部接入，禁止各自内联硬编码
- **布局事件与数据事件分流**：旋转/分屏触发的重渲染（`_suppressResizeAnim` 标志期）保留 FLIP 补位，但不播碎裂、不触发升降格专属动画；因容量减少消失的卡改用新增 `_slideOutDisappearingMiniCards` 下滑+淡出退场（顶部先动底部后动，匀速时长）；碎裂仅保留给完成/删除
- `_captureCardPositions` / `_flipAnimateCards` / `_findCardEl` 全部跳过 display:none 卡片，防止被覆盖卡恢复时被当成“从(0,0)飞入”

### [Fix] 迷你开关关闭时标准卡样式破坏

- `_applyExplicitGridLayout` 未区分模式，给标准卡写入 `gridRowEnd:'span 1'` 内联样式，覆盖 CSS `grid-row:span 3`，把 148px 标准卡压成 44px 子行。修复：非迷你模式整体跳过显式定位并清除残留内联样式，回归 CSS 自然流

### 衍生收益

- 挤出模型相关死代码清理（`_pushOutDisappearingMiniCards` 移除，`_computePinnedEviction` 降级为空集兜底）
- 升格/布局相关记忆规范同步更新（覆盖模式、槽位截取、列数安全读取、匀速节奏）

## v9.29.4 (2026-08-02)

### [UX] 持续类任务升格动画重构（原地缩小 → 飞行进入）

- 一阶段从“原地缩小”改为“飞行进入”：迷你卡幽灵从排序位平移到标准卡将出现的位置（取消“返回原位”的逆过程）。仅位移故**保留毛玻璃**（位移 blur 性能安全，观感与真卡一致）
- 二阶段：标准卡放大幽灵（scale 0.5→1，弹性曲线 + opacity 线性淡入双轨道）+ 其他卡 FLIP 让位（540ms / 30ms 错峰 / 无回弹）+ 被裁卡挤出
- 落点预测量：新增 `_measureCardRectInFinalLayout`，用等宽隐藏容器预渲染最终布局，量出标准卡位置供飞行瞄准
- 放大幽灵剥离 blur 后**按位置采样真实背景补底**（新增 `_sampleBackdropColor` 对主题渐变按卡片中心插值 + 叠回玻璃高光层），替代旧固定亮色(#3b4664)避免“泛白卡”
- 三拍节奏体系：移动 400ms / 放大 420ms / 挤走 540ms

### [UX] 退场动画语义区分

- 碎裂（`_shatterDisappearingMiniCards`）：任务完成/删除 → 原地 16 粒子径向飞散消散
- 挤出（`_pushOutDisappearingMiniCards`）：升格被标准卡挤掉 → 整卡向下滑出约 1.3 卡高（仅位移保留毛玻璃），两种退场语义不混用

### [Core] 毛玻璃强度统一控制（分级等比缩放）

- **背景**：早有“通透强度”滑块（`--glass-blur-scale` / `--glass-opacity-scale`），但仅主力卡片接入；大量毛玻璃用硬编码 blur，滑块调了不动 → 通透效果割裂
- **排查**：全文件清点出 7 种硬编码基准值（2/4/8/10/12/20/30px），散布于弹窗/面板/FAB/标签/睡眠条/AI 伙伴卡等
- **方案**：全部 `blur(Npx)` → `blur(calc(Npx * var(--glass-blur-scale)))`（含 -webkit- 与同行合并写法），各元件保留适配自身尺寸的基础模糊量、全部随滑块等比缩放（用户选定“分级等比缩放”）
- **透明度**：主力玻璃卡已接入 `--glass-opacity-scale`；功能性元素（弹窗/提示/FAB）透明度为可读性保留固定值，不宜等比缩放
- 性能优化（滚动降模糊等）按用户要求日后再议

### [Fix] 获得/消费页切换动画毛玻璃全透明（用户“心结”）

- **根因**：切换动画加在容器（`.recent-tasks-grid` / `.category-tasks`）上，容器 opacity/transform 形成“背景根（backdrop root）”，把子卡片毛玻璃的取景区隔离 → 动画期间子卡 backdrop-filter 取不到背景，整卡全透明。报告/设置页动画加在卡片自身（`.report-section`/`.settings-section`）故无此问题
- **修复**：动画目标从容器改为卡片自身（`.recent-tasks-grid .task-card` / `.category-tasks .category-header` + `.task-card`），对齐报告/设置页做法；卡片自动画不击穿自身毛玻璃
- **配套**：移除 `renderTaskCards` 写在卡片上的死值 `--spring-i`（原无 CSS 读取），让分类卡片继承 `.category-tasks` 容器的分类序号，保持“块级错峰”节奏；最近网格卡片同步=整体平移

## v9.29.3 (2026-08-01)

### [Fix] 报告页周期切换偏发不刷新（缓存 key 缺失 period 维度）

**根因**：`processDashboardData` 的缓存 key 仅用 `dataVersion + '|' + view`，漏掉 period。切换 7天/30天/全部时 key 不变，返回上一周期陈旧数据。且详细数据表的调用藏在超长单行函数 `updateDetailedDataTable` 内，grep 统计易漏，曾遗漏 period 参数。

**修复**：
- key 改为 `dataVersion + '|' + view + '|' + period`
- 4 个调用点全部传入各自 period（analysisPeriod / chartAnalysisPeriod / trendPeriod / tablePeriod）

### [Perf] 报告页缓存升级为多键 Map

**背景**：原单槽缓存被不同卡片互相覆盖，同周期同视图的计算结果无法共享。

**方案**：
- `_filteredTxCache`：Map 键 `period|sortBy`，dataVersion 变化时 map.clear() 整体失效
- `_dashboardCache`：Map 键 `view|period`，同上
- 缓存条目天然有界（周期×视图 ≈ 10 条），无需额外淘汰

### [Feat] 近期余额新增 90日/全部周期

- `getBalanceDataForPeriod(0)` 从最早交易日累加到今天
- 长周期（>45天）用简化渲染：Catmull-Rom 平滑单路径 + 整体净变动色渐变，避免数百个 SVG defs
- 关键点算法重写：优先级贪心 + minGap 约束，保证相邻标注不重叠
- **修复**：timestamp 字段存在 ISO 字符串格式，原 `t.timestamp < earliestTs` 在字符串情况下失效（NaN < Infinity = false），统一转为数字毫秒后比较

### [UI] 构成分析饼图图例删除 + 扇区标注增强

- 彻底移除 `.pie-chart-legend` DOM 和 CSS（任务视图）
- 扇区直接标注任务名（超 6 字截断）+ 时长 + 百分比（行序：名/时长/百分比）
- 系统任务在任务视图下使用简称（屏幕时间管理→屏幕时间，睡眠时间管理→睡眠时间）
- `#pieChartContainerWrapper` min-height 从 248/208px 统一调为 220px

### [Fix] 屏幕时间热力图图例色块不可见

**根因**：`.heatmap-legend-scale` 及其子 div 完全没有 CSS 定义，色块渲染为 0×0。

**修复**：添加 flex 布局 + 12×12px 尺寸 + 红绿色阶背景色。

### [UX] 报告页术语统一

- 趋势图/趋势分析/趋势演变图 → **走势分析**
- 仪表盘/时间仪表盘/KPI仪表盘 → **时间概览**
- 仅替换 UI 文本和代码注释，不改变量名/函数名/CSS类名/HTML ID

### [Fix] 补录异常弹窗精简

- 仅删除 `saveBackdate` 外层 catch 中的 `showAlert('补录过程出现异常...')`，其余弹窗全部保留

---

## v9.29.2 (2026-07-31)

### [Feat] 分类宠物养成系统（雏形）

**架构**：新增 `PET_SYSTEM` 模块（app-2.js 末尾），采用 renderer 抽象（`'css'` / `'lottie'`），当前默认渲染纯 CSS 手绘猫咪，零外部素材依赖。

**核心设计**：
- 宠物格子是 grid 的**原生参与者**：`getCellHtml(category)` 返回 HTML 字符串，与任务卡一起写入 `grid.innerHTML`，而非后插入 DOM。任务格数 = 总格数 - 宠物占位，不破坏行数控制。
- 心情系统：近 7 天该分类完成次数 × 15，封顶 100；等级 high/normal/low/sad 驱动 CSS 动画节奏与表情。
- 开关持久化：`petEnabledCategories` Set + `localStorage('tb_pet_enabled_categories')`。
- 分类头部新增第 5 个图标🐾（`toggleCategoryPet`），控制宠物格子显隐。

**文件影响**：
- `css/main.css`：+350 行宠物样式（猫咪结构、心情状态、庆祝、粒子）
- `js/app-1.js`：宠物开关声明 + grid 渲染逻辑集成
- `js/app-2.js`：PET_SYSTEM 模块 + completeTask 触发点
- `index.html`：lottie.min.js 引入（预留）
- `js/vendor/lottie.min.js`：lottie-web 5.12.2（当前未使用，待专属动画素材）

**性能考量**：宠物格子仅增加 1 个 DOM 节点 + CSS 动画，无 JS 定时器；Lottie 实例仅在 renderer='lottie' 时创建。

---

## v9.29.0 (2026-07-30)

### [Feat] Spring 弹性动画系统 + 入场编排

**变更**：引入 `cubic-bezier(0.34, 1.56, 0.64, 1)` 弹性曲线，任务卡片/按钮/FAB 出场与按压带自然回弹；首次渲染按“标题→余额卡→功能卡→分类→任务卡”时间轴交错浮现。

**实现**（main.css）：新增 `springIn`、`springScaleIn`、`fabSpringIn`、`headerDropIn` 四组 keyframes；`body.spring-entrance` 作用域下按 `animation-delay` 编排，入场完成后移除 class。

### [Feat] 页签方向感切换 + 双层动效统一

**变更**：记录 `_lastTabIndex`，右侧 Tab 从右滑入、左侧从左滑入。获得/消费页额外叠加卡片区域垂直弹跳（`tabSpringUp`）+ 逐区块 60ms 交错，与报告/设置页的容器水平滑入 + scroll-reveal 垂直弹跳风格完全一致。

**实现**（main.css + app-1.js switchTab）：容器级 `.tab-content.tab-from-right/left` 水平动画保留；获得/消费页额外对 `.recent-tasks-grid`、`.category-tasks`、`.recommend-empty-card` 施加 `tabSpringUp 0.5s/0.55s + delay(70ms + --spring-i*60ms)`。动画播完 900ms 后自动移除方向类，防止 DOM 重渲染触发幽灵动画。

### [Feat] 滚动显现系统（IntersectionObserver）

**变更**：报告/设置页卡片进入视口时弹性显现。

**实现**（app-1.js `initScrollReveal`）：按 tab 分组、按视觉位置（上→下、左→右）排序分配 `--reveal-i`，修复旧版联合编号导致设置页卡片延迟偏大、瀑布流列序≠阅读序的问题。

### [Fix] 悬浮窗点击跳页始终跳到获得页

**根因**：JS 端传给原生 `startFloatingTimer` 的 `taskType` 是原始任务类型（`instant_redeem`/`continuous_redeem`），而原生端 `setPendingTabForTask` 判断的是字面量 `"spend"`，永远不匹配。

**修复**：
- app-2.js：将 `task.type` 转换为 `'earn'`/`'spend'` 再传给原生
- FloatingTimerService.java：`persistTimersToDisk`/`restoreTimersFromDisk` 增加 `taskType` 字段持久化，防止 Service 被杀重启后类型丢失

### [Perf] 按压卡顿修复

**变更**：移除带 `backdrop-filter` 任务卡的 `:active` 缩放（会触发大面积合成层重绘），仅保留轻量按钮级反馈。动效仅使用 translateX/translateY/opacity 合成器属性。

---

## v9.28.1 (2026-07-28)

> 本版本与 v9.28.0 一并推送（v9.28.0 此前从未推送，累积改动合并发布）。

### [Feat] 悬浮胶囊标签栏 + FAB「4+1」布局全风格化

**变更**：v9.27.0 仅在通透模式（`body.glass-mode`）生效的悬浮胶囊标签栏 + 独立圆形 FAB 布局，升级为**所有视觉风格通用**（渐变 / 纯色 / 通透）。

**实现**（main.css）：将悬浮胶囊布局（`.bottom-tabs` 高度 56px / `border-radius: 28px`）与 FAB 定位（`border-radius: 50%`，与胶囊同底同高）下沉为**基础样式**；`.bottom-tabs.glass` / `.fab` 通透专属规则仅保留材质覆盖（背景渐变、`backdrop-filter`、阴影），布局继承基础类。指示器保持 `width: 25%` + `translateX(index*100%)` 兼容 JS。

### [Feat] 通透强度 5 档固定 + 通透/模糊滑块合并

**变更**：原「通透强度」「模糊强度」两个滑块合并为单个「通透强度」滑块，且只能在 5 个固定档位停留（0% / 30% / 60% / 90% / 120%，默认 90%）。

**实现**（app-reports.js）：新增 `GLASS_LEVELS=[0,30,60,90,120]` 与 `snapGlassLevel()` 吸附函数；`applyGlassStrength()` 一次性设置 `--glass-strength` / `--glass-opacity-scale` / `--glass-blur-scale` 三个 CSS 变量（合并后透明度与模糊度同步）。index.html 删除模糊强度滑块块，滑块 `step` 改 30。

### [Fix] 移除滚动降级机制（通透强度滑动漂移根因）

**根因**：v9.28.0-perf 引入的 `initGlassScrollPerf()` IIFE 在滚动中将 `--glass-blur-scale` 降至 0.25、滚动结束恢复，导致通透效果在滑动时可见地变弱再恢复。另有一处恢复值硬编码为 '1' 未跟随用户设置。

**修复**：彻底删除 `initGlassScrollPerf()` IIFE（app-2.js），通透效果在滑动时保持一致。

### [Fix] 通透模式顶部边框异常（21 处）

**根因**：iOS「顶部受光」拟物设计在多元素上叠加了 `border-top: ... rgba(255,255,255, 0.45~0.5)` 高亮覆盖，通透模式下与毛玻璃背景叠加导致上边框额外粗、白。

**修复**：删除全项目 21 处 `border-top` 高亮覆盖行（含悬浮标签栏 / FAB），统一由基础 border 规则渲染。

### [UX] FAB 全页面常驻

**变更**：创建任务按钮（FAB）此前在报告页 / 设置页被 `switchTab` 隐藏，改为全页面常驻，4+1 悬浮布局保持完整（app-1.js `switchTab` 中 `fab.style.display = ''`）。

### [Feat] 悬浮窗计时器按任务类型跳转对应 tab

**变更**：点击悬浮窗计时器跳转回 TimeBank 时，按关联任务类型自动切换页面：spend 任务→「消费时间」页，earn / 未知→「获得时间」页。仅在「跳转回 app」分支生效（已达标 / 关联应用内 / 后台），「在前台→跳转关联应用」不切页。

**实现**（跨 4 文件）：JS 启动悬浮窗时 `startFloatingTimer` 传入 `task.type`（app-2.js）→ `WebAppInterface` 透传 `TASK_TYPE` → `FloatingTimerService.TimerInfo.taskType` 存储；`handleFloatingTimerClick` 三个回 app 分支在 `openApp()` 前调用 `setPendingTabForTask()` 写入 `SharedPreferences("floating_timer_nav").pendingTab`；`MainActivity.onResume` 调用 `consumePendingFloatingTimerTab()` 读取并清空（一次性消费，60s TTL），延迟 300ms 执行 `switchTab(tab)`。仅对改动后新启动的悬浮窗生效。

## v9.28.0 (2026-07-27)

> 性能优化专项（`-perf`）。本版本此前从未推送，随 v9.28.1 一并发布。设计文档见 `docs/9.28.0-performance-plan.md`。

### [Perf] 数据层：时间戳预解析 + 缓存置脏机制

**背景**：主用户交易记录已达 5000+ 条，报告页每次切换 / 刷新对全量交易重复 `new Date(t.timestamp)` 解析 + `sort`，散落 10+ 处 `transactions.filter()`。

**实现**（app-reports.js / app-1.js / app-2.js / app-systems.js）：
1. **时间戳预解析**：数据加载 / 同步时为每条交易注入 `_ts` 派生字段（毫秒时间戳），排序 / 过滤改用数值比较，消除热路径 O(N log N) 次 Date 对象分配。
2. **数据版本号 + 置脏**：引入 `dataVersion`，任何增删改交易后调用 `markTransactionsDirty()` 置脏（覆盖 addTransaction、撤销、同步拉取、导入等全部写入路径）；派生索引 / 聚合缓存按版本号命中，未变更不重算。
3. **`getFilteredTransactions` 函数级缓存**：key = `period + sortBy + dataVersion`；循环内预计算毫秒边界，避免 5000 次 `new Date()`。

### [Perf] 渲染层：渐进式渲染 + 聚合缓存

**实现**（app-reports.js）：
1. **报告渐进式渲染**：首屏卡片（热力图 + 时间概览）立即上屏，其余卡片排队第二阶段渲染（`_reportsPhase2Pending`）。
2. **跳过冗余重绘**：记录上次渲染 `dataVersion`，数据未变更时（如反复切入报告页）跳过全量重绘。
3. **`processDashboardData` 聚合缓存**：按 `dataVersion + view` 缓存，视图切换时命中。
4. **详细数据表格**：默认展示行数 10 → 5（`defaultVisibleRows`），减少首屏 DOM 节点。

### [Perf] 合成层：滚动降级 blur（注：v9.28.1 已移除）

本版本引入 `initGlassScrollPerf()`：滚动中临时调低 `--glass-blur-scale` 至 0.25、停止后恢复，以提升通透模式滑动帧率。因用户反馈通透效果不应在滑动时变化，**该机制已在 v9.28.1 彻底删除**。

## v9.27.0 (2026-07-27)

### [Feat] 通透模式悬浮标签栏（iOS 26 Liquid Glass 风格 4+1 布局）

**新增功能**：仅在通透模式（`body.glass-mode`）下，底部导航从传统贴底全宽样式升级为悬浮玻璃胶囊 + 独立圆形 FAB 的「4+1」布局；非通透模式完全不受影响。

**实现细节**（main.css）：

1. **统一规格**：胶囊与 FAB 同高 `56px`；胶囊 `border-radius: 28px`（= 高度/2，完美胶囊）；FAB `56px` 正圆（`border-radius: 50%`）；两者底边对齐、间距 12px（胶囊 `right: 80px` = 12 间距 + 56 FAB + 12 边距）。
2. **统一材质**：两者共用同一背景渐变（0.25→0.12）、同一 `border`（1px / 0.35，顶部加亮 0.5）、同一 4 层 `box-shadow`、同一 `backdrop-filter: blur(24px) saturate(1.4)`。
3. **指示器重构**：glass 模式下 `.tab-indicator` 从底部 3px 线条改为背景胶囊高亮。**关键兼容点**：保持 `width: 25%` 不变（JS `switchTab`/`initTabIndicator` 用 `translateX(index * 100%)`，基于元素自身宽度计算），视觉胶囊由新增的 `::after` 伪元素（`inset: 0 4px` + `border-radius: 20px`）绘制，避免改动 JS 逻辑。
4. **暗色模式**：降低背景透明度（0.16→0.08）、加深阴影。

**选择器优先级陷阱**：主题特定 FAB 规则（如 `body.glass-mode[data-accent="the-starry-night"] .fab`）优先级高于普通 `body.glass-mode .fab`，故新规则采用 `body.glass-mode .fab, body.glass-mode[data-accent] .fab` 双选择器并置于其后，确保悬浮样式覆盖所有主题。

### [Fix] 报告页 KPI 卡片通透模式适配失效

**根因**：v9.19.0 将 KPI 从 `.kpi-card` 重构为 `.kpi-table-grid` + `.kpi-cell` 表格布局，但 glass 模式样式仍指向旧类名，导致新布局沿用不透明的 `var(--card-bg)` / `var(--border-color)`，通透模式下背景发灰。

**修复**：为 `.kpi-table-grid` / `.kpi-cell` / `.kpi-cell-label` / `.kpi-cell-value` / `.kpi-cell-change` / `.kpi-cell-delta` 补充 glass 模式透明化与文字高亮规则；涨跌色改用高亮绿 `#81f08a` / 高亮红 `#ff8a80` 提升玻璃背景上的可读性。

### [Fix] 构成分析卡片通透模式背景消失

**根因**：v6.2.1 遗留规则 `body.glass-mode #chartAnalysisWrapper`（ID 选择器，优先级高于 `.report-section` 类选择器）把整张卡片的 `background`/`border`/`box-shadow`/`backdrop-filter` 全部强制清空。其本意是移除内层背景，但内层 `.chart-container` 已有独立透明化规则，外层覆盖属误伤。

**修复**：删除该覆盖规则，构成分析回归标准 `.report-section` 玻璃卡片样式，与其他报告卡片一致。

## v9.25.0 (2026-07-26)

### [Feat] 每日详情弹窗可视化升级

**新增功能**：在每日详情弹窗中引入饼图，展示当日时间分配结构。

**实现细节**：

1. **饼图数据聚合**（app-reports.js `renderDayDetailPie`）：
   - 按任务标题聚合当日交易记录
   - 展示 Top5 任务 + "其它"分类
   - 虚拟预计记录（屏幕时间奖励、利息）：仅在当日未结算时注入饼图展示，不影响汇总行计算

2. **汇总行布局**（app-reports.js + main.css）：
   - 三列横排：获得 / 消费 / 净值
   - 净值置于第三列（最右）
   - 字号自适应（clamp），避免换行
   - ± 符号置于时长前，earn 段省略 + 号

3. **系统任务处理**：
   - 睡眠、屏幕时间等系统任务采用 `buildTaskViewColorMap` 的构成分析色系
   - 系统任务的方向通过 ± 符号区分

4. **视觉间距**（main.css）：
   - `modal-header padding-bottom: 8px`
   - 汇总行 `padding: 8px 0`
   - 饼图区 `padding: 8px 0`
   - 实现上下对称的视觉平衡

**复用策略**：饼图完全复用构成分析的 `.pie-chart*` / `.pie-legend*` / `.pie-center*` / `.pie-slice-label*` CSS 类，避免样式冗余。

## v9.24.2 (2026-07-25)

### [Fix] 结束任务后计时器"复活"修复（竞态条件）

**现象**：极小概率下，用户结束任务后计时器重新出现（任务卡片恢复为"运行中"状态）。

**根因分析**（代码审计确认 3 条独立复活路径）：

**路径 1（主因）：`recoverRunningTasksFromNativeService` 竞态**
- `stopTask` 调用 `window.Android.stopFloatingTimer(task.name)`（app-2.js L5845）
- Java 侧 `stopFloatingTimer`（WebAppInterface.java L199-204）通过 `startService(Intent)` 发送 STOP 指令——**异步 Binder IPC**，Service 的 `onStartCommand` 稍后才处理
- 在 IPC 窗口内，`FloatingTimerService.timerMap` 中该 timer 仍然存在
- 若此时 `visibilitychange` / `onPageFinished` 触发 `recoverRunningTasksFromNativeService`（app-2.js L5396），该函数调用 `getAllActiveFloatingTimers()`（同步直读 `timerMap`）发现 timer 仍在
- 由于 `runningTasks.has(task.id)` 为 false（stopTask 已在 L5872 删除），函数**无条件**将任务恢复到 `runningTasks`
- **关键缺陷**：该函数（v9.17.11 新增）缺少 `__onFloatingTimerAction`（v9.3.2 已有）的三层防护：静默期 `__stopTaskSilenceUntil`、maxElapsed `__recentlyStoppedMaxElapsed`、云端权威源校验

**路径 2：`DAL.loadAll` 全量覆盖**
- `stopTask` 的 `callMutation` 因网络异常进入重试队列（app-1.js L1685-1687），云端 `tb_running` 文档尚未删除
- 随后 Watch 重连/前台恢复触发 `DAL.loadAll` → `loadRunningTasks()` 查到云端仍有该文档
- `runningTasks = loadedRunning`（app-1.js L5284）无条件覆盖 → 任务复活

**路径 3：`mergeRunningDelta` 增量同步**
- 与路径 2 同理，`reconcileCloudAfterWatch` 的增量同步路径也可能将云端残留文档合并回 `runningTasks`

**排除的路径**：
- `DAL.stopTask` 的 `onRollback`：云函数 `stopTask` 返回 410（IDEMPOTENT）而非 1003，`callMutation` 将 410 视为成功，不触发回滚
- Watch `add` 事件：`clientId` 检查有效（app-1.js L4686），本机触发的 add 被跳过
- 本地缓存恢复：v9.0.9 已移除 `runningTasks` 的本地缓存

**修复方案**：

1. **`recoverRunningTasksFromNativeService`**（app-2.js）：在"首次恢复"分支前增加两层防护
   - 防护 1：检查 `__stopTaskSilenceUntil`，静默期内跳过恢复
   - 防护 2：检查 `__recentlyStoppedMaxElapsed`，原生 elapsed ≤ maxElapsed + 5s 容差 → 判定为陈旧残留 timer，跳过

2. **`DAL.loadAll`**（app-1.js）：在 `runningTasks = loadedRunning` 赋值前，遍历 `loadedRunning` 过滤掉 `__stopTaskSilenceUntil` 静默期内的任务

3. **`mergeRunningDelta`**（app-1.js）：在 `runningTasks.set(taskId, data)` 前增加 `__stopTaskSilenceUntil` 检查

**影响范围**：仅影响"恢复/同步"路径，不影响正常的 startTask/stopTask/pauseTask/resumeTask 流程。

## v9.24.1 (2026-07-22)

### [Fix] 计时器徽章双倍计数修复

**根因**：徽章计算公式 `elapsedTime + (isPaused ? 0 : Date.now() - startTime)` 依赖 `elapsedTime` 与 `startTime` 的不变量：写入 `elapsedTime` 时必须同步对齐 `startTime`，否则会把"已计入"时段重复计算。当 v9.3.x 引入"原生 Service 为权威源"架构后，多个写入路径违反了这一契约。

**触发场景**：
1. 悬浮窗事件回包触发强同步（`__onFloatingTimerAction` L5591）
2. WebView 冷启动从原生 Service 恢复（`recoverRunningTasksFromNativeService` L5397）
3. resumeTask 接收悬浮窗同步时间（`resumeTask` L5310）
4. pauseTask 接收悬浮窗同步时间（`pauseTask` L5236）

**修复方案**：
- 新增公共函数 `applyElapsedFromSource(r, sourceElapsedMs, opts)`，强制保证 running 态下 `startTime` 对齐
- 4 处写入点统一改为调用该函数
- pauseTask / startTask 加注释固化契约

**衍生收益**：
- 防止未来新增"外部权威源"时再次踩坑
- 统一契约后，徽章与悬浮窗、交易记录三者永远一致
- 不影响性能（徽章公式本身未改，每秒刷新的 `updateRunningTimers` 无新增调用）

## v9.23.0 (2026-07-21)

### [Core] 睡眠系统纯云端化改造

#### 背景

此前睡眠历史采用「三重存储」架构：
1. 本地 `localStorage.sleepHistory`（权威，UI 优先读取）
2. 云端 Profile.`deviceSleepHistory.${deviceId}`（冗余备份，per-device）
3. `tb_transaction`（已有独立 Watch，但 `sleepData` 只存基础字段）

问题：
- 跨设备同步依赖 Profile Watch（推送整个 Profile 文档，约 50KB+），延迟高
- 睡眠历史不在 `tb_transaction` 中，换机/清除数据会丢失历史
- `deviceSleepHistory` 导致 Profile 文档持续膨胀

#### 核心方案

**信任 Transaction Watch**：将 `tb_transaction` 作为睡眠历史的唯一权威源，复用现有交易监听链路。

#### 改动详情

**前端（app-sleep.js / app-1.js / app-reports.js）**

1. **`app-sleep.js` 数据模型扩展**
   - `doSleepSettlement` / `completeNapSleep` / `submitManualSleep` 的 `sleepData` 新增 `details` 字段（完整奖惩对象）、`plannedBedtime`、`plannedWakeTime`、`targetDurationMinutes`
   - 小睡 `sleepData.details` 包含 `totalReward` 和 `napTargetMinutes`

2. **`app-sleep.js` 读取链路重构**
   - `getSleepHistory()`：从 `transactions` 数组实时过滤，加 `_sleepHistoryCache` 缓存
   - `getSleepRecordForDate()`：直接从 `transactions` 查找，移除本地 `sleepHistory` 回退
   - `loadSleepHistory()`：透传 `getSleepHistory()`
   - 返回格式兼容 `ai-service.js`（新增 `duration` 秒字段和 `quality` 字段）

3. **`app-sleep.js` 写入链路清理**
   - `saveSleepHistory()`：删除本地 `localStorage` 写入和云端 `deviceSleepHistory` 写入，仅保留 `lastSleepRecord` 更新
   - `doSleepSettlement` / `completeNapSleep` / `submitManualSleep`：移除 `saveSleepHistory()` 调用

4. **`app-1.js` 监听链路增强**
   - `watchers.transaction.onChange`：检测 `sleepData` 变更，触发 `clearSleepHistoryCache()` + `updateSleepCard()`
   - `mergeTransactionDelta()`：transactions 变更后清除睡眠缓存
   - `importFromBackup()`：备份恢复后清除睡眠缓存
   - `DAL.loadAll()`：智能合并完成后清除睡眠缓存

5. **`app-reports.js` 写入链路增强**
   - `addTransaction()`：若写入的是睡眠交易，清除睡眠历史缓存

#### 兼容性

- **旧数据兼容**：旧版本 `tb_transaction` 的 `sleepData` 无 `details`，`getSleepRecordForDate` 返回 `details: null`，UI 降级展示基础信息
- **旧本地数据**：停止写入但不主动删除，自然过期
- **旧云端数据**：`deviceSleepHistory` 停止写入，Profile 中保留但不再读取

#### 架构收益

| 维度 | 改造前 | 改造后 |
|------|--------|--------|
| 同步级别 | Profile Watch（全量） | Transaction Watch（增量） |
| 同步延迟 | 受 Profile 大小影响 | 秒级（与任务同级） |
| Profile 大小 | 含 `deviceSleepHistory`（几百 KB） | 不含，持续缩小 |
| 数据一致性 | 本地历史 ≠ 交易历史 | 完全一致 |
| 换机数据 | 丢失本地 `sleepHistory` | 通过交易记录完整恢复 |

## v9.22.S (2026-07-21)

### [Core] 9.22.x 重启 · 安全投影方案

#### 背景

9.22.0 曾是一次雄心勃勃的冷启动优化（13s → ~2s），但因「任务数据精简时删除内嵌 data 对象」造成 32 个任务（22 个 reward / 4 个 instant_redeem / 6 个 continuous_target）丢失 `fixedTime/consumeTime/targetTime/bonusReward`，产生 NaN → amount=0 → 导出 null 的灾难。9.21.1 整体回退后用户决定重启 9.22.x 计划。

本次重启采用「安全投影」方案（区别于 9.22.0 的「精简投影」）：

| 维度 | 9.22.0（灾难版） | 9.22.S（本次重启） |
|------|------------------|---------------------|
| TASK_PROJECTION 含 `data:true` | ❌ 否 | ✅ 是 |
| TX_PROJECTION 含 `data:true` | ❌ 否 | ✅ 是 |
| 删除 `task.data` 逻辑 | ❌ 存在（直接诱因） | ✅ 无 |
| 客户端 NaN 兜底 | ❌ 无 | ✅ 有（4 处） |
| 字段缺失守护 | ❌ 无 | ✅ 有（仅打点不改写） |
| 云函数 | ❌ 改了 timebankSync | ✅ 不动 |

#### 改动详情

**前端（仅 app-1.js / app-2.js）**

1. **`app-1.js` 7 项冷启动优化（重贴，9.22.0 同款）**
   - `DAL.init → loadAll` 后 subscribeAll 改为后台化（relogin + handlePostLoginDataInit 两处）
   - `loadAllTasks` 加 `TASK_PROJECTION`（24 字段全展开，**含 data:true**）
   - `loadAllTransactions` 翻页键 `timestamp` → `_id`，加 `TX_PROJECTION`（**含 data:true**）
   - `subscribeAll` 预热等待 200 → 50ms
   - `subscribeAll` watch 错峰 200 → 50ms
   - `loadAll` 完成写 `window.__loadAllJustFinishedAt`
   - `reconcile` 入口加 5 秒退避（基于 `__loadAllJustFinishedAt`）

2. **`app-1.js` 兜底字段补齐**
   - `loadAllTasks` `doc.data` 缺失时兜底对象新增 `fixedTime/consumeTime/targetTime/bonusReward/habitType` 顶层读取
   - `loadAllTransactions` `doc.data` 缺失时兜底对象新增 `balanceAdjust/clientId/isBackdate/pauseHistory/_needsCloudUpdate` 顶层读取

3. **`app-1.js` 字段缺失守护（新增）**
   - `auditTaskFields(taskList)` 函数扫描 4 类任务的必备字段
   - `loadAll` 完成后调用，结果仅在 Console.warn + 累加 localStorage 计数（`tb_v922s_field_audit_count` / `tb_v922s_field_audit_last`）
   - **不自动修复用户数据**（9.22.0 灾难教训）

4. **`app-2.js` NaN 兜底（4 处）**
   - `completeTask` 入口：`task.fixedTime` 非数字 → 0
   - `processHabitCompletion` 入口：`baseReward` 非数字 → 0
   - `processHabitCompletion` 合并奖励处：`transaction.amount` 非数字 → 0
   - 新增 `computeHabitBaseRewardFromStreak`：占位函数（始终返回 0，调用即警告）

**云函数**：零改动（tbMutation v9.14.1 / timebankSync v9.12.2 / timebankAI / timebankTaskLock 全部保持）

#### 数据完整性影响

- **预期收益**：冷启动首屏可见时间 13s → ~2s（实测待用户验证）
- **数据兼容性**：完全保留 9.21.0 的字段语义，无任何破坏性变更
- **副作用**：投影因 `data:true` 比 9.22.0 包体积略大，但仍显著小于"投影全部 _updateTime 元数据"的 9.21.0 状态

#### 与 9.22.0 的核心差异

- 「**安全投影**」：投影必须包含 `data:true`，9.22.0 灾难路径在结构上被消除
- 「**字段缺失守护**」：只观测不干预，避免 9.22.0 "自动改写用户数据"的二次灾难
- 「**NaN 兜底**」：即使有字段异常，金额计算仍能给出 0 而非 NaN（避免 amount:null）

#### 回退路径

`git revert HEAD` 即可回到 9.21.1；云函数无需重新部署（本次完全不动）

#### 跟踪文档

- `docs/9.22.x-plan.md`（本次新建）：设计原则、灾难防线、禁忌清单
- `docs/restoring-v9.22.0-optimizations.md`（保留）：原 9.22.0 重启指令文档，标注"已被 9.22.S 替代"

---

## v9.21.1 (2026-07-21)

### [Core] 全面回退 9.22.x · 含云函数

#### 背景

9.22.0 / 9.22.1 / 9.22.4 期间引入了 3 个连续修复/优化，但每一个都暴露了上一轮的问题：
- 9.22.0：subscribeAll 后台化 + 投影 + 翻页键 _id（前端优化）
- 9.22.1：紧急 hotfix tbMutation 变量未定义 bug（云端）
- 9.22.4：客户端 NaN 兜底（前端）

用户决定整体回退到 9.21.0，并显式说明 **9.22.0 的方法要保留在指令文件中**，方便未来按步骤重启。

#### 改动

| 层 | 文件 | 状态 |
|----|------|------|
| 前端 | `app-1.js` 等 | ✅ 已回退到 9.21.0（`e70c04b`）|
| 前端 | 11 处版本号 | ✅ 全部同步到 `v9.21.1` |
| 云端 | `tbMutation` | ✅ 部署到 v9.14.1 旧版（`4c2ce14`）|
| 云端 | `timebankSync` | ✅ 部署到 v9.12.2 旧版（`e2d7b37`）|
| 文档 | `docs/restoring-v9.22.0-optimizations.md` | ✅ **新增**：记录未来重启步骤 |

#### 9.22.0 优化方法（已停止实施，但保留能力）

详见 `docs/restoring-v9.22.0-optimizations.md`。

#### 已知未修复（9.21.0 起就存在）

1. `cleanupDemoDataOnLogin` 内部 `currentBalance = transactions.reduce(...)` 与注释"禁止本地重算"自相矛盾。
2. 习惯完成后 `task.completionCount` 不递增到云端（只在内存中），因为 `processHabitCompletion` 没有显式调 `DAL.saveTask`——只在 `rebuildHabitStreak` 内 streak 变化时才上传。

这两点本次都不修，避免引入新的回归风险。

#### 回退路径

如果未来发现问题：
- 前端：单 `git revert HEAD` 即可回到 9.22.4-fix2
- 云端：`tcb fn deploy tbMutation --force` + `tcb fn deploy timebankSync --force` 重部署

---

## [已废弃] v9.22.0-v9.22.4 历史

> 9.22.x 系列已于 2026-07-21 整体回退到 9.21.0。以下是历史记录，便于追溯。

## v9.20.1 (2026-07-15)

### [UI] 迷你卡片统一与通透模式适配

#### 背景

v9.18.x 引入 region + 迷你卡片布局后，手机端和宽屏端存在不同的间距与按钮尺寸规则；迷你卡片此前沿用标准卡片的经典背景覆盖，切换全局通透模式后无法获得一致的毛玻璃视觉。同时，首次启用通透模式时的油画主题建议弹窗会错误启动 `glass-tuning` 新手引导。

#### 改动

- 最近任务迷你卡片的 region 间距和 region 内部间距统一为 8px，不再通过屏幕宽度区分。
- 保持最近任务网格的 144px 固定 region 高度，迷你卡片高度由内部网格剩余空间自动分配。
- 迷你卡片任务名、分类标签和操作按钮采用统一的可读性尺寸，宽屏不再额外放大按钮内边距。
- 普通迷你卡片和全部任务标准卡片移除外部阴影，保留背景、圆角和内嵌边框。
- 为 `.task-card-mini.glass` 增加浅色/深色通透背景、顶部高光、毛玻璃模糊和分类标签适配，并通过更高优先级覆盖经典模式背景规则。
- 首次切换通透模式时，“立即切换”只执行油画主题切换，不再调用 `switchTab('settings')` 或 `startSimpleOnboarding('glass-tuning')`，避免用户被错误带入新手引导页面。

#### 影响范围

- Android WebView 权威前端：`css/main.css`、`js/app-reports.js`。
- PWA 副本在推送流程中从 Android 权威源同步，保证两端样式和主题切换行为一致。
- 不涉及数据结构、交易计算、推荐算法或云函数；版本号统一为 v9.20.1，Android versionCode 从 98 升至 99。

#### 验证

- JavaScript 和 CSS 编辑器诊断均通过。
- APK 已成功构建、安装并启动。
- 主题建议弹窗回调已复核，不再包含设置页跳转或通透引导调用。

## v9.20.0 (2026-07-14)

### [Core] 推荐任务算法重构：w1/w2/w5/w3 四维调整

#### 背景

v9.15.0 引入推荐任务算法时，五维度评分（w1 时段匹配、w2 习惯紧迫度、w3 最近使用衰减、w4 类别平衡乘子、w5 提醒命中）以"广撒网"为设计原则：所有任务、所有习惯都参与排序。但实际使用中发现：

1. **w1 时段匹配**：用统一 σ=1.5 的高斯核匹配所有任务，无法区分"长期稳定在某时段"和"随机分布"的任务；冷启动任务拿到中性分 0.5 也会参与排序。
2. **w2 习惯紧迫度**：阶梯式权重（streak=0 给 0.7，streak≥1 给 1.0），导致新建的小习惯和连胜 30 天的老习惯拿到相近的紧迫度分数。
3. **w4 类别平衡**：在 earn/spend 独立排序时是常数乘子（earn 列表中要么全是 1.5 要么全是 1.0），对相对顺序无任何区分度。
4. **w5 提醒命中**：单点提醒 ±30min 内为 1、区间/跨夜提醒命中为 1，否则为 0，0/1 跳变导致列表抖动，且无法表达"距离提醒越近越该推荐"的直觉。
5. **w3 最近使用衰减**：仅按时间衰减控制推荐顺序，无法阻止"今日已完成目标的习惯"或"今日已过度重复的非习惯任务"继续占坑。

#### 改动

**w2：习惯紧迫度改为"重要性 × 紧急性"双因子模型**
- 入选项：`streak≥1` 或 `hour≥20`，否则 w2 = 0
- 重要性 = `_streakImportance(d) = ln(1+d/3) / ln(103/3) × 2.0`，封顶 2.0
  - d=1 → 0.09；d=7 → 0.67；d=30 → 1.34；d=100 → 2.0
- 紧急性 = `_dailyUrgency(hour, minute)`，仅 daily 习惯生效
  - 22 点前 3h 不变（1.0）；之后 5 段线性爬升到 2.0；超时后缓慢上升封顶 2.0
- 合成：`w2 = min(2.5, importance × urgency)`
- 效果：新建小习惯不再过度提醒；长期连胜在 22 点附近拿到 2.5 封顶值

**w1：时段匹配改为"稳定性 × 集中性"双因子模型**
- 稳定性 = `_stability(task, transactions, hist24)`
  - 三维：`abundance × consistency × dayRatio`
  - abundance：`total/(total+10)` 饱和曲线
  - consistency：基于 24 小时分布的方差系数 CV（CV 越小越集中）
  - dayRatio：严格 30 天窗口内的活跃天数占比；<30% 时打折
- 集中性 = `_concentration(hour, minute, hist48)`
  - 48 桶（30 分钟精度）环形均线，atan2 角度平均
  - logistic 衰减：`1 / (1 + (devMin/60)^1.5)`
  - 0min → 1.0；60min → 0.50；120min → 0.21；240min → 0.04
- 稳定性 < 0.2 → w1 = 0.5 中性（不参与匹配）
- 持续类任务按开始时间（`tx.amount` 即持续秒数，反推开始时间戳）
- 合成：`w1 = stability × concentration`
- 效果：只有"长期稳定在该时段"的任务才有时段匹配优势；冷启动任务不再因中性分参与匹配

**w5：提醒命中从离散开关改为平滑距离权重**
- 移除 `_isWithinReminderWindow(now, r)` 离散判断函数
- 新增 `_reminderScore(now, r)` 平滑距离权重函数
  - 支持 `08:00`（单点）、`08:00-12:00`（区间）、`22:00-06:00`（跨夜区间）三种格式
  - 距离定义：
    - 单点：`abs(now - target)`
    - 区间：若在区间内 → 0；否则 → 到最近端点的距离
    - 跨夜区间：若在窗口内 → 0；否则 → 到最近端点的距离
  - 衰减函数：`1 / (1 + (distanceMin / 60)^1.5)`
    - 0min → 1.00；30min → 0.78；60min → 0.50；120min → 0.21；240min → 0.04
- w5 范围保持 [0, 1]，与 w1、w3 同数量级，避免过度主导

**w3：新增今日饱和预过滤，仅作用于推荐模式**
- 在 `_scoreAndRank` 中先对候选任务做预过滤，运行中任务始终保留
- `_isTaskSaturatedToday(task, transactions, todayStr)`：
  - 习惯任务：当前周期已达标（`getHabitPeriodInfo` 的 `currentCount >= targetCount`）
  - 非习惯任务：今日次数 > 30天单日最大次数 + 1，但 30 天内首次记录除外
- `updateRecentTasks`（最近任务模式）不调用此过滤，避免影响"最近"行为

**w4：类别平衡删除**
- earn/spend 独立排序时 w4 是常数乘子，对相对顺序无区分度
- 合成公式从 `base * w4 + w5` 改为 `base + w5`

#### 衍生收益

- **对称设计**：w1（稳定性 × 集中性）与 w2（重要性 × 紧急性）形成对偶，公式风格统一
- **冷启动友好**：数据稀疏的任务不再因中性分参与排序，避免误导用户
- **30 天严格窗口**：避免长尾历史数据稀释当前时段规律（用户核心诉求）
- **持续类任务时段合理化**：连续任务按开始时间匹配，而非完成时间
- **推荐列表更安静**：w5 平滑化 + w3 饱和过滤减少无意义的跳动和重复任务

#### 影响范围

- `_computeAlgoScore` 函数（[app-1.js#L8676](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L8676)）
- 新增辅助函数：`_stability`、`_countActiveDays`、`_build48BucketHist`、`_concentration`、`_streakImportance`、`_dailyUrgency`、`_reminderScore`、`_isTaskSaturatedToday`、`_getTaskTodayCount`、`_getMaxDailyCountInWindow`、`_isFirstRecordInWindow`
- 算法分范围：`[0, ~3.5]` → 与 α=0.7 混合后 finalScore 范围合理
- 跨端一致：所有平台跑同一份 JS，无需云端改动

## v9.19.1 (2026-07-14)

### [Fix] 最近任务行数 · 迷你/标准卡模式行为一致

#### 背景

v9.18.2 引入迷你卡片 + region 截取架构后，`updateRecentTasks`（最近任务主入口）与
`renderRecommendedTasks`（推荐任务主入口）共 4 处 `renderTaskList` 调用未透传
`miniForNotRunning` 选项；而 `_truncateTasksByRegions` 仅按"运行中=标准卡、其他=迷你卡"
硬编码分类。

#### 现象

- **关闭迷你卡片开关 + 行数设置 1**：期望显示 1 行，但实际显示 3 行（被错误 trim 后的 3 张标准卡纵向堆叠）
- **开启迷你卡片开关 + 行数设置 1**：正常显示 1 行（3 张迷你卡凑成 1 个 region，恰好对齐预期）
- 切 tab / 切换推荐模式时表现差异：2 个次级入口（`_renderRecentTasksByType` /
  `_renderRecommendedByType`）传了选项，行为正常；4 个主入口未传，行为异常

#### 根因

`_truncateTasksByRegions` 是按 region 容量截取任务列表的纯数据层函数，但它的分类规则
写死了"非运行任务 = 进 miniBuffer 凑 3 张"，与渲染层的 `renderTaskCards` 分类逻辑脱节：

- `renderTaskCards`：按 `miniForNotRunning` 决定非运行任务渲染成标准卡还是迷你卡
- `_truncateTasksByRegions`：不读 `miniForNotRunning`，永远把非运行任务当迷你卡处理

结果：迷你关闭时，JS 数据层按"3 张 = 1 region"截取，渲染层按"1 张 = 1 region"出 3 张标准卡，
视觉行数 = 任务数 ≠ 用户期望行数。

#### 方案 F：调用方传递模式标志

1. `_truncateTasksByRegions` 签名扩展为 `(tasks, regionLimit, miniForNotRunning)`
2. 截取策略根据 `miniForNotRunning` 分支：
   - `false`（标准卡模式）：每张任务 = 1 region，前 N 张全部输出
   - `true`（迷你卡模式）：维持原 strict 行为，3 张 = 1 region，不足 3 整组丢弃
3. 运行中任务无论模式如何都走"1 region"分支（运行中始终渲染为标准卡）
4. 4 个未传选项的主入口补传 `{ miniForNotRunning: MINI_CARD_ENABLED }`

#### 衍生收益

- 渲染链路统一：`renderTaskList` 的 options 现在被完整透传到截取层，未来加新选项只需传一次
- Bug 自动消失：刷新、切 tab、模式切换的所有路径行为一致
- 后续扩展点：若再增加第三种卡片类型（如"宽屏大卡"），只需扩展 `_truncateTasksByRegions`
  的分支判断，无需修改调用方

#### 验证场景

| ROWS | cols | mini 关闭 | mini 开启 |
|------|------|----------|----------|
| 1 | 3 | 1 行 3 张标准卡 ✓ | 1 行 3 张迷你卡 ✓ |
| 1 | 1 | 1 行 1 张标准卡 ✓ | 1 行（miniBuffer 不足 3 丢弃 → 空 → 显示空态） ⚠️ |
| 4 | 3 | 4 行 12 张标准卡 ✓ | 4 行（每行 1 个 mini-region × 3 张 = 12 张） ✓ |
| 1 | 3 + 1 运行 | 1 行（1 标准卡运行 + 0 其他） ✓ | 2 行（1 std-region + 1 mini-region 不满 3 丢弃 → 仅 1 std-region） ⚠️ |

> 注：ROWS=1 + cols=1 + mini 开启的场景下，miniBuffer 不足 3 张被 strict 丢弃，会显示空态。
> 这是 v9.18.2 的已有行为，本次未改。如未来需要"不满 3 也显示"应改为非 strict 模式。

---

## v9.18.3 (2026-07-13)

### [Core] 配置管理器统一默认源 · 配置验证机制

#### 背景

v9.17.9 引入 `CloudConfigManager` + `config-manager.js` 后，业务代码硬编码已全部消除。
但配置管理器内部仍存在多处重复硬编码兜底值（`DEFAULT_CONFIG_JSON` 字符串 + 5 处 `get*()` 方法内联兜底），
导致：
- 同一套配置值（envId / endpoint URL / function name）在 5+ 处重复
- 修改默认值需同步 5 个位置，容易遗漏
- 配置文件缺失时无法验证有效性，可能导致运行时错误

#### 根因

配置管理器采用"内联字符串兜底"模式：Android 端用 Java 字符串拼接的 `DEFAULT_CONFIG_JSON`，
Web 端用 JS 对象字面量 `DEFAULT_CONFIG`，两套默认值又分别与各 `get*()` 方法的内联兜底值重复。
"多重兜底"既不优雅也易错。

#### 方案

**1. 统一默认配置源**
- 新增 `assets/config/default-config.json`（Android）+ `assets/www/config/default-config.json`（Web）
- 两份文件 JSON 数据完全一致（仅注释说明文件路径不同）
- 删除 `CloudConfigManager.java` 中 `DEFAULT_CONFIG_JSON` 字符串常量
- 删除 `config-manager.js` 中 `DEFAULT_CONFIG` 对象字面量
- 删除所有 `get*()` 方法的内联兜底字符串，改为从默认配置文件读取或返回 null

**2. 配置验证机制**
- Android：`CloudConfigManager.validateConfig()` 校验 `cloudbase.envId` 非空 + `endpoints.sync` 是合法 URL
- Web：`config-manager.js` 的 `validateConfig()` 镜像相同校验
- 验证失败 → 跳过该层配置叠加，回退到上一层（默认 → 环境 → 运行时）

**3. 加载容错与重试**
- Android `loadJsonFromAssets()`：3 次重试 + 指数退避（100ms / 200ms）
- Web `fetchJsonWithRetry()`：3 次重试 + 指数退避（100ms / 200ms）
- 文件缺失 → 极兜底返回空 object，不抛 NPE

**4. 调用方空值保护**
- `CloudSyncScheduler.Worker.doWork()`：检查 `syncEndpoint == null` 时返回 `Result.retry()`，避免 `new URL(null)` 抛 NPE

#### 收益
- 配置维护点从 1 个内联字符串 + 5 个内联兜底 → **1 个 JSON 文件**
- 配置修改同步成本降低约 70%
- 新增配置项无需同时修改两端代码（仅添加 JSON + getter 实现）

#### 风险/兼容性
- `getEndpoint/getFunctionName` 返回值由"兜底字符串"变为"可能为 null"
- 已分析所有调用方：唯一硬消费方 `CloudSyncScheduler.java:241` 新增 null 防护
- 业务代码调用方（`app-1.js:362`、`app-1.js:1327`、`ai-service.js:18`）原本就有 `|| 'cloud1-...'` 兜底，继续兼容
- 同步初始化期间 `configManager.get()` 返回 undefined（`config=空`），但业务层有兜底；SDK 初始化是异步，load() 完成后值正确

## v9.18.2 (2026-07-13)

### 🎴 迷你卡片区域对齐：修复全迷你场景下卡片被压扁

#### 背景

v9.18.0 引入迷你卡片（mini card）后，"最近任务"区域的渲染使用了 `grid + region 容器`结构：
- 每张标准卡包成 `.std-region`
- 每 3 张迷你卡包成 `.mini-region`

CSS 最初设计为：
```
grid-auto-rows: minmax(min-content, 1fr);  /* 行高跟随内容 */
```

这导致两种场景高度不一致：
- **混合场景**（1 std-region + N mini-region）：行高被 std-region 内容（约 144px）撑高 → 迷你卡 ≈ 40px × 3 张
- **全迷你场景**（仅 mini-region）：行高回落到 CSS 默认 → 迷你卡 ≈ 24px × 3 张，明显"被压扁"

#### 根因

`minmax(min-content, 1fr)` 让 grid 行高依赖**子项最大自然高度**：
- 存在 std-region 时：std-region 的内容（标准卡 padding + 标题/时间/参数三行 + ::before 边框）≈ 144px，行被拉高
- 全 mini-region 时：mini-region 内 `grid-template-rows: 1fr 1fr 1fr` 在外部 1fr 约束下塌缩为内容自然高（约 24px × 3 + 2 × 12 gap = 96-120px）

#### 方案

将 grid 行高从"内容自适应"改为"CSS 硬编码 144px"，让两种场景共用同一行高：

1. **grid 行高统一**：`grid-auto-rows: minmax(min-content, 1fr)` → `grid-auto-rows: 144px`
   - 144 = 3×40（迷你卡内容）+ 2×12（mini-region 内 gap）+ 20（留白），与原 std-region 自然高吻合
2. **std-region 高度跟随**：`.std-region` 由 `display: block` 改为 `display: flex; flex-direction: column`；内部 `.task-card` 增加 `flex: 1; min-height: 0` 让标准卡填满 grid 行
3. **移除 JS 高度同步**：删除 `_normalizeRegionSize` 函数及其在 `renderTaskList` 末尾的 `requestAnimationFrame` 调用。CSS 已保证高度统一，JS 同步函数成为冗余且会引入测量抖动（曾出现 fallback 110px 与 CSS 120px 不一致的问题）

#### 衍生收益

- 全迷你场景与混合场景高度一致 → 用户视觉一致
- 移除 JS 测量依赖 → 渲染更稳定（字体未加载完成时不再触发 0px 写入）
- 移除 `requestAnimationFrame` 调度 → 首屏渲染帧数减少

#### 改动文件清单

| 文件 | 改动 |
|------|------|
| `android_project/app/src/main/assets/www/css/main.css` | `grid-auto-rows` 改为 `144px`；`.std-region` 改为 flex；`.std-region > .task-card` 增加 flex:1 |
| `android_project/app/src/main/assets/www/js/app-1.js` | 删除 `_normalizeRegionSize` 函数及其调用 |

## v9.18.1 (2026-07-12)

### 📊 分类任务行数控制与响应式填满

#### 背景

v9.18.0 已将"最近任务"的显示数量开关改为"行数"控制（每行卡片数随屏幕宽度自适应），但"全部任务"分类栏仍保留旧版的固定数量逻辑。此外，v9.18.0 的窗口 resize 监听仅刷新最近任务，未刷新分类任务列表，导致旋转屏幕或调整窗口宽度后，分类栏的折叠/展开数量不会跟随新的列数重新计算，可能出现行数控制不准确或最后一行未填满的情况。

#### 目标

1. 统一交互语义：分类栏任务显示开关也转为"行数"控制，与最近任务保持一致。
2. 保证响应式正确：任意屏幕宽度变化后，分类任务列表自动重新计算实际列数并按设定行数填满。
3. 兼容旧设置：启动时自动将旧版分类独立数量值（2/4/6/8）迁移为行数（1/2/3/4）。

#### 方案

- **行数语义统一**：`categoryTaskLimits` 从存储"任务数量"改为存储"行数"；渲染时由 `updateCategoryTasks` 读取 grid 真实列数，计算 `catLimit = rowSetting × realCols`。
- **resize 刷新补充**：在 `window.addEventListener('resize')` 回调中同步调用 `updateCategoryTasks()`，与 `updateRecentTasks()` 一起防抖刷新。
- **旧值迁移**：启动时遍历 `tb_category_task_limits`，旧值 ≤4 直接映射为行数，旧值 >4 除以估算列数并四舍五入到 1-4。

#### 改动文件清单

| 文件 | 改动 |
|------|------|
| `android_project/app/src/main/assets/www/js/app-1.js` | resize 监听增加 `updateCategoryTasks()`；保留 `categoryTaskLimits` 行数语义与迁移逻辑 |
| `android_project/app/src/main/assets/www/js/app-2.js` | `setRecentTaskRows` 同步刷新分类任务；`toggleCategoryTaskLimit` 改为 1/2/3/4 行数循环 |
| `android_project/app/src/main/assets/www/index.html` | 设置项说明更新；新增 v9.18.1 用户日志 |

## v9.17.9 (2026-07-06)

### 🏗️ 架构重构：云端配置统一管理 + 多环境支持

#### 背景

过去 CloudBase 环境 ID / 云函数端点 / AI 端点等关键配置硬编码在 4 个不同文件中：

| 文件 | 硬编码内容 |
|------|-----------|
| `android_project/app/src/main/assets/www/js/app-1.js` L359 | `const TCB_ENV_ID = 'cloud1-8gvjsmyd7860b4a3';` |
| `android_project/app/src/main/assets/www/js/app-1.js` L1318-1320 | `cloudbase.init({env: TCB_ENV_ID, ...})`（硬重置分支） |
| `android_project/app/src/main/assets/www/js/ai-service.js` L15 | `HTTP_ENDPOINT: 'https://...timebankAI'` |
| `android_project/app/src/main/java/com/jianglicheng/timebank/CloudSyncScheduler.java` L70 | `CLOUDBASE_FUNCTION_URL = 'https://...timebankSync'` |

每次迁移环境或换域名需要同步修改 4 处源码并重新打包 + 重新部署云函数；环境隔离测试需要临时代码注释；用户日志和文档中关于环境的引用容易遗漏。

#### 目标

1. 集中化配置管理：所有云端配置统一存储，消除硬编码
2. 多环境支持：production / development / testing 三套独立配置，零代码改动切换
3. 加载失败兜底：任何一层配置加载异常都使用内置默认配置，应用不中断
4. 原生层 ↔ WebView 配置同步：消除双端配置可能不一致的隐患

#### 方案

引入**三层优先级配置架构**（高 → 低）：

```
运行时配置（window._nativeConfig）
  ↓ merge
环境配置文件（config/config.{env}.json）
  ↓ merge
默认配置（代码内置 DEFAULT_CONFIG）
```

- **JS 层**（`android_project/app/src/main/assets/www/js/config-manager.js`）：
  - 单例 `window.configManager`
  - API：`get('a.b.c')` 路径访问、`getEnv()` 当前环境、`isProduction()`、`isFeatureEnabled(name)`
  - 加载异步、不阻塞启动；通过 `ready(maxWaitMs)` 可选等待
- **Android 层**（`android_project/app/src/main/java/com/jianglicheng/timebank/CloudConfigManager.java`）：
  - 单例 + 线程安全双重检查锁
  - 环境来源：AndroidManifest `cloud_env` meta-data → 默认 production
  - 配置源：`assets/config/config.{env}.json` → 默认字符串
  - API：`getEndpoint('sync'|'ai')`、`getCloudBaseEnvId()`、`getConfigJson()`、`isFeatureEnabled(name)`
- **配置注入**（`MainActivity.java`）：
  - `WebViewClient.onPageStarted` 阶段注入 `window._ENV` + `window._nativeConfig`
  - 时序：HTML 解析前 JS 全局已可用 → config-manager.js 在 fetch 配置文件前就能拿到 env
- **环境切换机制**：
  - JS：`?env=development` URL 参数 或 `localStorage.tb_env=development`
  - Android：改 `AndroidManifest.xml` 的 `cloud_env` meta-data 后重新打包

#### 改动文件清单

**新建文件（7 个）**：

| 文件 | 作用 |
|------|------|
| `android_project/app/src/main/assets/www/js/config-manager.js` | JS 层配置管理器 |
| `android_project/app/src/main/assets/www/config/config.production.json` | JS 端生产环境配置 |
| `android_project/app/src/main/assets/www/config/config.development.json` | JS 端开发环境配置 |
| `android_project/app/src/main/assets/www/config/config.testing.json` | JS 端测试环境配置 |
| `android_project/app/src/main/java/com/jianglicheng/timebank/CloudConfigManager.java` | Android 层配置管理器 |
| `android_project/app/src/main/assets/config/config.production.json` | Android 端生产环境配置 |
| `android_project/app/src/main/assets/config/config.development.json` | Android 端开发环境配置 |

**修改文件（6 个）**：

| 文件 | 改动 |
|------|------|
| `android_project/app/src/main/assets/www/index.html` | 引入 `config-manager.js`；新增 v9.17.9 用户日志 |
| `android_project/app/src/main/assets/www/js/app-1.js` | `TCB_ENV_ID` 改为从 ConfigManager 读取（保留兜底） |
| `android_project/app/src/main/assets/www/js/ai-service.js` | `HTTP_ENDPOINT` 改为从 ConfigManager 读取（保留兜底） |
| `android_project/app/src/main/java/com/jianglicheng/timebank/CloudSyncScheduler.java` | 删除 `CLOUDBASE_FUNCTION_URL` 常量；改用 `CloudConfigManager.getEndpoint('sync')` |
| `android_project/app/src/main/java/com/jianglicheng/timebank/MainActivity.java` | 新增 `WebViewClient.onPageStarted` 注入 `_ENV` + `_nativeConfig` |
| `android_project/app/src/main/AndroidManifest.xml` | 新增 `cloud_env=production` meta-data |

**版本号同步**（v9.17.8 → v9.17.9，build 87 → 88）：

- `index.html` ×3（title / 副标题 / 关于页）
- `js/app-1.js` ×1（`APP_VERSION`）
- `sw.js` ×2（顶部注释 / `CACHE_NAME`）
- `build.gradle` ×2（`versionCode` / `versionName`）
- AGENTS.md L135（项目元信息）

#### 验证

- ✅ JS 语法：`node --check` 三个文件全部通过
- ✅ JSON 格式：5 个配置文件全部合法
- ✅ 功能测试（Node mock）：三层优先级全部正确
  - 默认配置加载正常（production）
  - `?env=development` + Android 注入 → cloudbase.envId 以注入值为准
  - 配置文件 404 → 自动回退默认配置
- ✅ Android Java：遵循项目 `CloudSyncScheduler.java` 等现有 Android API 调用模式（javac 因本地无 Android SDK classpath 失败属预期内）

#### 兜底策略（任意层失败都不会阻塞主流程）

| 失败场景 | 行为 |
|---------|------|
| JS fetch 配置文件 404 | 使用 `DEFAULT_CONFIG`，Console 输出 WARN |
| JS JSON 解析异常 | 使用 `DEFAULT_CONFIG`，Console 输出 WARN |
| Android `assets/config/config.{env}.json` 不存在 | 使用 `DEFAULT_CONFIG_JSON` 字符串，Logcat 输出 WARN |
| Android `cloud_env` meta-data 缺失 | 默认 production，Logcat 输出 DEBUG |
| Android Gson 解析异常 | 使用最小可用配置，Logcat 输出 ERROR |
| MainActivity 注入异常 | try-catch 包裹，Logcat 输出 ERROR 但不影响 WebView 加载 |

#### 回退预案

1. **立即回退**（推荐）：`git revert <本次 commit hash>`，然后执行第 3 节"双端同步规则"的 5 条 `Copy-Item` 命令 + `Get-FileHash` 验证 + 重新打包安装
2. **紧急回退**（保留 v9.17.9 commit 但禁用新代码）：
   - JS 端：将 `<script src="./js/config-manager.js"></script>` 注释掉即可
   - Android 端：将 `AndroidManifest.xml` 的 `cloud_env` meta-data 删除即可（不影响配置加载，配置从 `cloud_env=production` 回退到默认 production）
3. **配置回滚**（保留新架构但回退配置值）：
   - 编辑 `assets/www/config/config.production.json` 和 `assets/config/config.production.json`，将 envId / endpoints 改回旧值
   - 清空 `assets/www/config/config.development.json` 和 `assets/www/config/config.testing.json`（让所有用户走 production 兜底）

#### 衍生收益

1. **未来切换 CloudBase 环境**：仅改 2 个 JSON 文件 + 重新打包，无需修改任何 Java/JS 源码
2. **新云函数上线**：在 `endpoints` 节点新增一个字段，无需修改 Worker 调用代码
3. **配置变更审计**：JSON 文件可通过 Git diff 清晰看到所有环境变更历史
4. **iOS 端适配**：未来 iOS PWA 复用同一套 `config-manager.js`，零工作量

#### 风险与已知限制

- ⚠️ 配置变更需要重新打包 APK（JS 文件可热更新但 Android assets 不行）→ 这是 Android 平台限制，非本次重构引入
- ⚠️ 多环境切换后 `tb_profile` 等云端数据库不通用（CloudBase 环境是隔离的）→ 这是 CloudBase 平台特性
- ⚠️ `cloud_env` meta-data 调试期间切到 `development` 后再切回 `production` 需重新打包 → 建议配合 `?env=xxx` URL 参数在 JS 端做临时切换

---

## v9.17.8 (2026-07-06)

### 🐛 修复：自动检测补录 / 屏幕时间自动结算的余额暂时性双倍计入

#### 现象

当 `autoDetectAppUsage` 触发一笔 `createAutoMakeup` / `createAutoCorrection` 补录交易，或者屏幕时间自动结算（`autoSettleScreenTime`）创建补录交易时，本机的 `currentBalance` 会**双倍计入**——例如漏记 30 分钟（spend，含惩罚实际扣 36 秒×N），本机会扣两倍金额。云端 `tb_profile.cachedBalance` 因走 `callMutation → tbMutation` 原子更新，没被污染，所以下次云端同步拉回权威余额时本机显示自动恢复——表现就是"暂时性双倍计入"。

#### 根因

`addTransaction()` 自 [v7.36.5] 起内置了"按 `transaction.type` 增量更新 `currentBalance`"的乐观 UI 逻辑（[app-reports.js#L32-38](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L32-L38)）：

```javascript
// [v7.36.5-perf] 增量更新余额
const amt = transaction.amount || 0;
if (transaction.type === 'earn') {
    currentBalance += amt;
} else {
    currentBalance -= amt;
}
```

但以下三个调用方在调用 `addTransaction()` **之前**仍手动更新了 `currentBalance`：

| 调用方 | 位置 | 旧行为 |
|--------|------|--------|
| `createAutoMakeup`（自动补录，漏记录） | [app-systems.js#L3670-3675](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L3670-L3675) | 手动 `currentBalance -=/+ afterBalanceSeconds` → 再 `addTransaction()` 又按 type 改一次 |
| `createAutoCorrection`（自动修正，多记录） | [app-systems.js#L3794-3798](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L3794-L3798) | 手动 `currentBalance +=/- afterBalanceSeconds`（反向）→ 再 `addTransaction()` 又按 reverse-type 改一次 |
| 屏幕时间自动结算 | [app-systems.js#L2822-2824](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L2822-L2824) | `currentBalance += balanceChange` → 再 `addTransaction()` 又按 type 改一次 |

两次方向一致的余额更新叠加 = **2 倍计入**。

#### 排查路径

1. `autoDetectAppUsage` → `aggregateAutoDetectForTaskDates` → `createAutoMakeup` / `createAutoCorrection`
2. 三处都看到 `currentBalance` 显式赋值 → 紧跟着 `addTransaction()`
3. `addTransaction()` 内 33-38 行死写 `currentBalance += amt/-amt` → **没有幂等检测**（既不检查 `t.id === transaction.id` 也不复用 txId）
4. `DAL.addTransaction()`（[app-1.js#L3659](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L3659)）只调 `callMutation`，不再动余额——所以云端 `cachedBalance` 正确
5. `mergeTransactionDelta`（[app-1.js#L5358](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L5358)）已 v9.1.0 不重算余额——所以 Watch 重放补录交易不会触发双倍
6. `applyDataState`（[app-auth.js#L2557-2558](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-auth.js#L2557-L2558)）信任云端 `data.currentBalance` → 下次同步拉回时自动覆盖本地双倍余额 → **表现就是"暂时性"**

#### 修复

**方案 A：删除三处调用方的手动余额更新**，让 `addTransaction()` 统一负责。

| 文件 | 行 | 改动 |
|------|----|------|
| `app-systems.js` | 3670-3675 | 删除 `createAutoMakeup` 的 `if (isSpend) currentBalance -= ...` 整段 |
| `app-systems.js` | 3794-3798 | 删除 `createAutoCorrection` 的反向余额更新整段 |
| `app-systems.js` | 2822-2824 | 删除 `currentBalance += balanceChange`（保留 `totalChange += balanceChange` 用于启动报告汇总） |

#### 衍生收益

- `addTransaction()` 失败时 `onRollback`（[app-1.js#L3689-3711](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L3689-L3711)）的余额补偿路径天然对齐——以前手动余额更新在失败时不会被回滚（→失败也会双倍），现在彻底消除此隐患
- 屏幕时间自动结算的 `totalChange` 累加未受影响，启动报告金额展示不变

#### 影响范围

- 仅影响"自动检测补录/修正"和"屏幕时间自动结算"两类系统任务的余额展示时机
- 用户手动 `startTask` / `stopTask` 等常规路径行为完全不变
- 云端数据完全不变（云函数原子 `_.inc()` 没被本地双倍污染）

#### 相关历史背景

- v7.36.5：引入 `addTransaction()` 内置的"增量更新余额"乐观 UI（替换原"全量重算"路径）
- v9.1.0：删除 `updateDailyChanges` / `recalculateDailyStats` 等本地重算函数，余额云端权威化（`applyDataState` 信任云端 `cachedBalance`）
- v9.7.4：删除设置页"重算余额"按钮，余额唯一来源是云端 `tb_profile.cachedBalance`

## v9.17.7 (2026-07-03)

### 🐛 新设备登录后睡眠/小睡参数不显示云端配置

#### 现象

用户反馈在 A 设备修改了夜间睡眠计划和小睡参数后，在 B 设备首次登录会看到默认数字（如 `plannedBedtime=23:00`、`napReward=15`），不是 A 设备已配置的版本。即使云端 `deviceSleepSettings[deviceId]` 或 `sleepSettingsShared` 字段有正确数据，新设备仍显示默认值。

#### 根因

**问题 1：`initSleepSettings` 的全新安装保护分支设计过时**

[app-sleep.js#L575-588](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-sleep.js#L575-L588) 的保护逻辑（[v7.33.8] 引入）在 v9.8.0 之前合理——v9.8.0 之前云端 `deviceSleepSettings[deviceId]` 是「这台设备本来的配置」，全新设备不应该继承。但 v9.8.0 之后 `sleepSettingsShared` 已成为 per-user 跨设备权威，新设备理应继承而不该看默认值。该分支写得太保守：

```javascript
} else if (localUpdated === 0 && cloudUpdated > 0) {
    if (cloudFormat === 'deviceSpecific') {
        // ⚠️ 保持代码默认值（等待升级迁移）
    } else {
        // 升级用户，采用云端 sleepSettingsShared
    }
}
```

v9.8.0+ 用户每次保存都双写 `deviceSleepSettings.${deviceId}` 和 `sleepSettingsShared`，新设备登录时 `deviceSleepSettings` 格式分支仍会触发「保持默认值」。

**问题 2：Watch 监听回退路径 `force=false` 兜底失效**

[app-1.js#L4511-4513](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L4511-L4513) 的 `deviceSleepSettings` 回退分支传 `force=false`，新设备场景下 `localUpdated=0` 会被 v7.33.8 保护（[app-sleep.js#L362-367](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-sleep.js#L362-L367)）再次跳过，导致 Watch 兜底也失效。

**问题 3：`saveSleepSettings` 写入缺漏 `napMinDurationMinutes`**

[app-sleep.js#L44-72](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-sleep.js#L44-L72) 的 `cloudSettings` 没有包含 `napMinDurationMinutes`（小睡判定阈值，默认 240 分钟）。该字段从未上云，跨设备同步后被默认 240 覆盖，触发小睡/夜间睡眠判定异常。

#### 修复

1. **[app-sleep.js#L572-595](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-sleep.js#L572-L595)**：`initSleepSettings` 的 per-device 格式分支改为「直接采用云端值 + 立即触发 `deviceSleepSettings → sleepSettingsShared` 迁移」，与 shared 分支同等对待。
2. **[app-1.js#L4511-4516](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L4511-L4516)**：Watch 路径 `deviceSleepSettings` 回退 `force=false → force=true`。
3. **[app-sleep.js#L62](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-sleep.js#L62)**：`saveSleepSettings` 的 `cloudSettings` 补全 `napMinDurationMinutes` 字段。

#### 验证

- A 设备改几个非默认参数（如 `plannedBedtime`、`targetDurationMinutes`、`napReward`）
- B 设备首次登录（清空 localStorage）
- B 设备应立即显示 A 设备的配置，不显示默认值
- Console 应出现 `[initSleepSettings] 全新安装 + per-device 格式，采用云端 deviceSleepSettings 并触发 shared 迁移`

#### 影响范围

仅 `app-sleep.js`（initSleepSettings / saveSleepSettings）和 `app-1.js`（Watch 监听回调），不影响数据层和计费逻辑。

---

## v9.17.6 (2026-07-03)

### ✨ 简化设置页：失败队列迁移 + 删除全局开关 + 保活权限集中

#### 改动总览

| 区域 | 类型 | 说明 |
|------|------|------|
| `index.html` 设置页"数据同步"分组 | 删除 | 「📋 失败队列」按钮 + badge 自动刷新 script |
| `index.html` 监听状态详情页 | 新增 | 「📋 失败队列」按钮（位于"🔄 重启应用"旁） |
| `index.html` 设置页"通知设置"分组 | 删除 | 整段「悬浮窗计时器」开关 + 问号说明按钮 + 整段「应用保活服务」开关 |
| `index.html` 设置页"权限管理"分组 | 新增 | 「应用保活」权限项（`data-permission-key="keep-alive"`） |
| `index.html` 首页右上角 | 删除 | earn + spend 两个 tab 的 `<button class="btn-restart-app">🔄</button>` |
| `js/app-1.js` `notificationSettings` | 删除 | `floatingTimer: true` 字段 |
| `js/app-2.js` 启动悬浮窗 | 简化 | 删除 `notificationSettings.floatingTimer !== false` 判定 |
| `js/app-reports.js` 设置页逻辑 | 删除 | `toggleFloatingTimer()` 函数 + `toggleKeepAliveService()` 函数 + `updateNotificationSettingsUI` 中相关分支 |
| `js/app-reports.js` 权限管理 | 新增 | `toggleKeepAlivePermission()` 函数 + `updatePermissionStatusUI` 中保活服务状态分支 |
| `js/app-auth.js` | 不变 | 失败队列 UI 函数（`showFailedMutations` / `retryFailedMutation` / `discardFailedMutation` / `clearAllFailedMutations`）全部保留，仅入口位置变化 |

#### 设计决策

1. **失败队列入口迁移**：保留所有 `MutationFailureHandler` / `showFailedMutations` 等核心函数（仍在 `app-auth.js`），仅迁移入口。理由：失败队列 99% 场景由用户从"红色失败状态"自然点入，详情页是必经路径；设置页是低频路径，入口价值低。

2. **悬浮窗全局开关彻底删除**：用户决定"彻底删除全局变量"——`notificationSettings.floatingTimer` 字段直接移除，`!== false` 判定全部清理。`floatingTimerPermissionPrompted` 字段保留（控制首次权限提示弹窗，仍需要）。任务级别 `task.enableFloatingTimer` 完全保留。

3. **保活服务作为"权限项"而非"通知设置项"**：放在权限管理而非通知设置的理由是——保活服务的本质是"是否在系统层常驻"（与开机自启/电池优化是同一类），用户更容易理解为权限而非通知偏好。

4. **重启按钮从首页移除但保留在详情页**：首页右上角只保留"状态信号"（颜色 + 文字），不再有"动作按钮"。需要重启时必须先意识到"状态不对 → 进入详情 → 看到重启按钮"，减少误触。

#### 风险评估

- **失败队列**：核心函数和存储完全保留，仅 UI 入口变化 → 零风险
- **悬浮窗全局开关**：原有"全局关闭"用户（少数）会变成"所有任务都开"——这是用户明确选择的"彻底删除全局变量"权衡
- **保活服务**：`Android.toggleKeepAliveService` 桥接完全保留，只是 UI 入口位置变化 → 零风险
- **重启按钮**：详情页（`watchDiagnosticsModal`）中"🔄 重启应用"按钮完全保留 → 零风险
- **首页布局**：CSS 上原 `gap: 6px` flex 容器，删除按钮后 sync-status 自动靠左；显式添加 `justify-content: flex-end` 确保靠右

## v9.17.3 (2026-07-02)

### 🐛 补录弹窗不自动关闭 + 任务卡片状态更新延迟

#### 现象
1. 点击补录按钮 → 提交补录表单后，补录弹窗**偶尔不会自动关闭**，必须手动点关闭按钮
2. 任务卡片更新状态（完成次数、最近使用排序、习惯连胜）**有较明显延迟**，用户感觉"补录了但卡片没反应"

#### 根因

**问题 1：try/finally 包裹范围不足**

[saveBackdate 函数](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L6494-L6805) 内的 `try/finally`（v8.2.9 引入）注释声称"整个处理逻辑"都被包裹以保证弹窗一定关闭，但**实际只包裹了 `await saveLocalCache()`**。以下同步逻辑都不在保护内：

- 6557-6745 行的 `for` 循环（含 `addTransaction` 调用）
- 6737 行的 `DAL.saveTask(task)` 调用
- 6751-6762 行的 `rebuildHabitStreak(task)` 及连胜重建

一旦循环或上述同步逻辑因 task 为空、habitDetails 类型异常等原因**同步抛错**，`hideBackdateModal()` 不会被执行 → 弹窗卡住不关。

**问题 2：补录流程中 task 字段分散在多个时序写入云端 + Watch update 直接覆盖**

对照 [app-1.js:4225-4264](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L4225-L4264) 的 task watch update 事件处理：

```js
} else if (change.dataType === 'update') {
    const task = doc.data;
    if (task) {
        ...
        if (idx >= 0) {
            const existing = tasks[idx];
            if (task.lastUsed !== undefined) {
                task.lastUsed = Math.max(existing.lastUsed || 0, task.lastUsed || 0);
            }
            tasks[idx] = task;  // ← 用云端 task 直接覆盖本地 task
        }
    }
}
```

云端 watch update 事件会**直接用云端 task 覆盖本地 task**，而旧实现中补录流程分散在**两个时序**：
1. 第一次 `DAL.saveTask(task)`（行 6737-6739）— 此时 `completionCount` 已 +1，但 `habitDetails` 还没被 `rebuildHabitStreak` 更新
2. `rebuildHabitStreak(task)`（行 6748）→ 内部 `syncHabitRebuildToCloud`（行 6789-6807）是 `async (() => {...})()` 自调用，**第二次** `DAL.saveTask` 在 finally 之后才异步触发

Watch 在第 1 步与第 2 步之间收到 update 事件时，会用**没有最新连胜信息的 task 覆盖本地 task** → 任务卡片连胜/状态闪烁或回退 → 用户感受到"延迟"。

另外，`saveBackdate` 循环中只更新了 `task.completionCount`（行 6711），**没有更新 `task.lastUsed`**。对比 `stopTask` 等正常完成路径都会更新 `lastUsed = Date.now()`，导致 `updateRecentTasks` 的 `sortByLastUsed` 排序位置不变，**任务卡片视觉上像是"没动"**。

#### 修复

##### 修复 1：扩大 try 范围到整个处理逻辑

将 `try {` 上移到循环开始前（[app-2.js:6556-6559](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L6556-L6559)），外层 catch 手动调用 `hideBackdateModal()`。这样无论循环、`addTransaction`、`rebuildHabitStreak`、DAL.saveTask 在何处抛异常，**弹窗一定会关闭**。

##### 修复 2：补录循环中补上 `lastUsed`

[app-2.js:6707-6720](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L6707-L6720) 补录 earn / spend 后都更新 `task.lastUsed = Date.now()`，对齐 `stopTask` 路径的语义，让「最近任务」按 `lastUsed` 排序位置立即刷新。

##### 修复 3：合并两次 DAL.saveTask 为一次

[app-2.js:6787-6789](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L6787-L6789) 把 `DAL.saveTask(task)` 从循环末尾（行 6737-6739）挪到 `finally` 之后、通知之前——所有本地字段（`completionCount`、`lastUsed`、`habitDetails.streak`）都更新完毕后才**一次性**写入云端。Watch 只会回传**一次** update 事件，且携带最新所有字段。

##### 修复 4：task watch update 增加字段保护

[app-1.js:4225-4264](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L4225-L4264) 在用云端 task 覆盖本地 task 之前，对关键字段做"取较大值 / 保留较新"保护：

- `lastUsed`：取较大值（原已有）
- `completionCount`：取较大值（本次新增）
- `habitDetails.streak`：取较大值（本次新增）
- `habitDetails.lastCompletionDate`：保留较新的时间戳（本次新增）
- 若云端快照缺某字段（如 habitDetails），回退到本地值（本次新增）

这样即使云端 watch 事件携带的是旧快照，**本地刚刚 rebuildHabitStreak 的结果也不会被覆盖**。

#### 变更文件

| 文件 | 变更 |
|------|------|
| `android_project/app/src/main/assets/www/js/app-2.js` | `saveBackdate` 函数：扩大 try/finally 范围；循环中补 `lastUsed`；合并 `DAL.saveTask` 到 finally 之后 |
| `android_project/app/src/main/assets/www/js/app-1.js` | task watch update 事件：`completionCount` / `habitDetails.streak` / `habitDetails.lastCompletionDate` 字段保护 |

#### 兼容性
- **触发频率**：所有补录提交都会走新逻辑（高频场景）
- **回归范围**：
  - 老数据无 `taskMultiplierAtCreate` 字段 → 仍走 `??` 兜底，行为不变
  - `lastUsed` / `completionCount` 取较大值保护 → 单设备使用场景无影响（本地和云端一致）
  - 多设备场景：避免本地新值被云端旧值覆盖，体验改善
- **不涉及云函数 / 数据库 schema 变更**

#### 验证方法
- 补录弹窗提交后应**立即关闭**（包括触发 dailyLimit 等错误路径）
- 任务卡片「最近使用」排序在补录后**应立即**跳到顶部
- 习惯任务补录后，**连胜数字**应一致（无闪烁/回退）
- 多设备场景：另一台设备打开后也应看到一致的 task 状态

---

## v9.17.1 (2026-06-28)

### 🐛 任务卡片背景图：+x 标签 absolute 定位被覆盖

#### 现象
当一个任务卡片同时满足以下两个条件时，「+x」折叠/展开标签显示异常：

1. 该任务卡片被设置了背景图（即 `.task-card.has-bg`）
2. 该卡片处于分类显示中的"最后一张可见卡片"位置，且分类总任务数 > 显示上限（即存在 `+x` 折叠）

未设置背景图的同类卡片「+x」标签正常固定在卡片右下角；设置背景图后，标签脱离右下角、出现在底部居中位置，且失去了圆角"胶囊"视觉。

#### 根因
v9.14.0 引入任务卡片自定义背景图时，添加了如下通用规则（`css/main.css` L1799）：

```css
.task-card.has-bg > *:not(.task-card-bg) { position: relative; z-index: 3; }
```

这条规则的目的是把所有"非背景层"的子元素（标题、状态、按钮等）抬高到背景层之上。但选择器范围太宽，把 `.task-expand-tag` 也包括进去了——而 `.task-expand-tag` 在 `css/main.css` L5392 定义：

```css
.task-expand-tag {
    position: absolute;
    right: 0;
    bottom: 0;
    /* ... */
}
```

选择器 `.task-card.has-bg > *` 的优先级（0,2,1）高于 `.task-expand-tag`（0,1,0），所以 `position: absolute` 被覆盖为 `position: relative`，导致 `right: 0; bottom: 0;` 失效，标签从"右下角锚定"变成"普通文档流元素"。

#### 修复
在 `css/main.css` 第 1800 行后追加一条更精确的恢复规则：

```css
/* [v9.17.1-fix] 恢复 .task-expand-tag 绝对定位：上方通用规则会把它覆盖为 relative，导致 +x 标签脱离右下角 */
.task-card.has-bg .task-expand-tag { position: absolute; }
```

新规则选择器（0,2,1）与原冲突规则优先级相同，但因为在 CSS 中后定义所以胜出（CSS 后定义优先）。这样 `.task-expand-tag` 的 `position: absolute` 重新生效，`right: 0; bottom: 0;` 锚定回卡片右下角，与无背景卡片视觉一致。

#### 为什么不用 `:not(.task-expand-tag)` 排除
理论上可以改成：

```css
.task-card.has-bg > *:not(.task-card-bg):not(.task-expand-tag) { position: relative; z-index: 3; }
```

但这种"白名单"风格的选择器脆弱——以后新加一个本身需要 `position: absolute` 的子元素，又会被这条规则覆盖。本次的"恢复规则"显式表达意图（让 `.task-expand-tag` 在 `.has-bg` 下保持 absolute），对未来扩展更友好。

#### 回归覆盖范围
| 元素 | `.has-bg` 下行为 | 影响 |
|------|------------------|------|
| `.task-row`（标题/状态/参数/操作行） | `position: relative; z-index: 3` | 正常（位于背景层之上） |
| `.task-card-menu`（菜单） | `z-index: 4` | 正常（菜单在更上层） |
| `.task-expand-tag`（+x 标签） | `position: absolute; z-index: 10` | **本次修复**（恢复右下角定位） |
| `.task-card-bg`（背景层） | 不被通用规则影响 | 正常 |

#### 变更文件
| 文件 | 变更 |
|------|------|
| `android_project/app/src/main/assets/www/css/main.css` | L1800 后追加 `.task-card.has-bg .task-expand-tag { position: absolute; }` |

## v9.17.0 (2026-06-28)

### 🎨 任务卡片 AI 生图（MiniMax image-01，3:2 比例）

#### 背景
v9.14.0 已经埋好了任务卡片背景图的 CSS 框架（`.task-card.has-bg` + `.task-card-bg-blur` + `.task-card-bg-clear` + `.task-card-bg-overlay`）和数据字段（`task.backgroundImage`），但只支持用户从 Android 原生相册选图。本次升级：
- **新增 AI 生图路径**（MiniMax `image-01` 模型，前端直连，复用已配置的 `API_KEYS.minimax`）
- **PWA/Web 端上传补全**（之前只能在 Android 端选图，浏览器端点击会提示"请在 Android 端使用"）
- **区块改名**："自定义卡片背景" → "任务卡片背景"

#### 新增/修改清单

| 改动 | 位置 | 说明 |
|------|------|------|
| **新增 `generateTaskBackgroundImage(taskName, category, options)`** | [ai-service.js:213-307](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/ai-service.js#L213-L307) | MiniMax `https://api.minimaxi.com/v1/image_generation` 端点，模型 `image-01`，3:2 比例，返回 base64。兼容外部 `abortSignal`（防误触弹窗的"取消"按钮用） |
| **新增 `generateTaskBackgroundImage()` UI 入口** | [app-2.js:3227-3290](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3227-L3290) | 用户点「✨ AI 生成」触发。流程：参数校验 → 防误触弹窗 → 调 AI → 上传云存储 → 注入预览。失败不阻塞已有 `backgroundImage` |
| **新增防误触弹窗** `showTaskBgGenModal` / `hideTaskBgGenModal` / `cancelTaskBgGen` | [app-2.js:3292-3324](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3292-L3324) | 动态创建 DOM、半透明遮罩、spinner 动画、显式"取消生图"按钮（用 AbortController 终止 fetch）。无 X 关闭按钮，避免误关 |
| **新增 `onTaskBgFileSelected()`** | [app-2.js:3326-3381](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3326-L3381) | PWA/Web 端 file input 选中后回调。FileReader 读 base64 → canvas 压缩到 512px → 与 Android 走相同的 `uploadTaskBackgroundImage()` 流程 |
| **新增 `compressImageToDataUrl()`** | [app-2.js:3383-3413](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3383-L3413) | 纯 canvas 压缩，长边 512px，jpeg 0.85 质量 |
| **改 `pickTaskBackgroundImage()`** | [app-2.js:3097-3108](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3097-L3108) | 检测 `!window.Android` 时改为触发隐藏的 `#taskBgFileInput`，而非弹 alert |
| **改 `index.html` 任务卡片背景区** | [index.html:2137-2170](file:///d:/TimeBank/android_project/app/src/main/assets/www/index.html#L2137-L2170) | 区块改名、按钮组从 2 个改为 3 个（📷 上传 / ✨ AI 生成 / 🗑️ 删除）、新增隐藏 file input |
| **新增 `.task-bg-gen-modal*` 样式** | [main.css:1800-1854](file:///d:/TimeBank/android_project/app/src/main/assets/www/css/main.css#L1800-L1854) | 防误触弹窗视觉（z-index 100000，确保浮在所有 modal 之上；亮/暗主题适配） |

#### 关键技术细节

1. **prompt 设计**（避免版权与可识别风险）
   ```
   时间管理应用的任务卡片背景图，主题灵感：{taskName}，分类：{category}。
   要求：抽象水彩/印象派艺术风格，色调温暖柔和，主体居中偏虚，
         无任何文字，无人物特写，无可识别人物，背景简洁干净，3:2 横向比例。
   ```
   - 强制"无文字 / 无人特写"避免误生成敏感内容
   - 风格统一为抽象艺术，保持应用整体视觉调性

2. **MiniMax 响应结构兼容**
   公开 API 文档返回结构在不同版本中略有差异，代码兼容以下 4 种：
   - `data.data.image_base64[0]`
   - `data.data.image`
   - `data.image_base64[0]`
   - `data.image`
   取第一个非空且长度 > 100 字符（base64 实际数据特征）的字段。

3. **AbortController 跨层传递**
   - `AI_ASSISTANT_SERVICE.generateTaskBackgroundImage` 内部创建 `AbortController`
   - 兼容外部 `options.abortSignal`：若外部已 abort，立即 abort；否则监听外部 abort 事件 → 触发内部 abort
   - 90 秒超时保护（MiniMax 平均 5-15 秒，兜底 90 秒够用）
   - `fetch` 的 `signal` + `setTimeout` 双保险

4. **存储降级链**
   - 已登录：AI 生图 → base64 → `uploadTaskBackgroundImage()` → 云存储 URL → 存 `task.backgroundImage`
   - 未登录：AI 生图 → base64 → 直接存 `task.backgroundImage`（本地 base64 形式）
   - 云端上传失败：fallback 到本地 base64，toast 提示用户

5. **PWA 端 file input 与 Android 原生相册的复用**
   - 两者都通过 `onTaskBgFileSelected()` / `__onTaskBackgroundImagePicked` 最终调用同一个 `uploadTaskBackgroundImage()`
   - 复用 v9.14.0 的 `tbMutation` 云函数 `uploadTaskBackgroundImage` action，**云函数零改动**

#### 性能与边界

- **首次生图**：约 5-15 秒（MiniMax 冷启动 + 模型推理 + base64 编码）
- **重复生图**：约 3-8 秒（无冷启动）
- **云存储上传**：约 1-3 秒（取决于图片大小，压缩后约 50-200KB）
- **失败重试**：用户可重新点「✨ AI 生成」按钮，无需刷新页面
- **并发控制**：通过 `__taskBgGenAbortController` 单例，防止用户连续点击触发多次

#### 风险与回退

- **API key 暴露**：`API_KEYS.minimax` 已是前端明文（v9.16.0 起），与 Kimi 同等待遇
- **生成失败**：toast 提示，**不影响**用户当前已设置的 `backgroundImage`
- **PWA 端 canvas 污染**：若图片跨域，canvas.toDataURL 会抛 SecurityError——`compressImageToDataUrl` 已 try-catch 兜底，失败时使用原 dataUrl

### 🩹 v9.17.0-fix：AI 生图 prompt 优化（LLM 提取 + 生图两步）

#### 问题
初版实现只用任务名 + 分类作为 prompt，用户反馈"图片和任务几乎没有任何关系"。根因：
- **任务名往往很短很泛**（"阅读"、"冥想"、"运动"），单凭这些词生图模型只能生成泛泛的"书架+书桌"等套图
- **任务有更丰富的信息未利用**：备注（用户写具体内容的关键字段）、颜色（主题色）、类型（earn/spend）
- **生图模型对语义理解有限**：直接给它"阅读"它不知道是读《三体》还是经济学

#### 修复
**两步走**：先用 LLM (MiniMax M3 文字) 把任务信息"翻译"成 80-150 字中文视觉描述，再用视觉描述喂给生图模型 (MiniMax image-01)。

**信息源**：
| 字段 | 来源 | 作用 |
|------|------|------|
| `name` | 任务名 input | 必填，主题来源 |
| `note` | 备注 textarea | **关键**：用户写的具体内容（"读《三体》第三章"） |
| `category` | 分类 input | 主题分类 |
| `colorHex` | `currentEditingTask.color` 或 `getCategoryColorSafe(category)` | 主题色（HEX） |
| `type` | `currentEditingTask.type` | 任务类型（reward / instant_redeem / continuous / continuous_target / continuous_redeem） |

**LLM prompt 关键设计**：
- 角色：你是一个资深视觉设计师
- 要求 80-150 字中文描述
- 4 个维度：具体视觉意象、色调、光线、情绪基调
- 强调："如果有备注，请重点体现备注里的具体内容"
- 输出限制：只输出描述本身，不要任何 Markdown 符号

**生图 prompt 结构**：
```
[LLM 生成的 80-150 字视觉描述]

【风格与构图要求】
- 抽象水彩/印象派艺术风格
- 3:2 横向比例
- ...
```

#### 改动清单
| 改动 | 位置 | 说明 |
|------|------|------|
| **新增 `analyzeTaskForVisual(taskInfo)`** | [ai-service.js:213-260](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/ai-service.js#L213-L260) | 调 MiniMax M3 文字，输出 80-150 字中文视觉描述 |
| **重构 `generateTaskBackgroundImage(taskInfo, options)`** | [ai-service.js:262-378](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/ai-service.js#L262-L378) | 接收 `taskInfo: {name, note, category, colorHex, type}` 对象，**先调 LLM → 再生图**。新增 `options.onProgress` 回调。LLM 失败时 fallback 到简单 prompt |
| **改 UI 函数 `generateTaskBackgroundImage()`** | [app-2.js:3239-3326](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3239-L3326) | 从 `currentEditingTask` 提取 note/color/type，调用新签名 |
| **改防误触弹窗** | [app-2.js:3328-3363](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3328-L3363) | 新增"阶段文字"显示（"正在分析任务信息..." → "正在生成背景图..."） |
| **新增 `updateTaskBgGenStage()`** | [app-2.js:3360-3363](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L3360-L3363) | 由 `onProgress` 回调触发 |
| **改 CSS 弹窗样式** | [main.css:1847-1858](file:///d:/TimeBank/android_project/app/src/main/assets/www/css/main.css#L1847-L1858) | `.task-bg-gen-stage`（蓝色加粗主文字）+ `.task-bg-gen-tips`（灰色小字提示） |

#### 性能影响
- **总耗时**：7-20 秒（LLM 2-5 秒 + 生图 5-15 秒）—— 比初版多 2-5 秒
- **相关性**：用户报告"和任务无关"的问题应解决（待用户实测）
- **降级**：LLM 失败时 fallback 到简单 prompt，至少保证能出图

#### 风险
- **LLM 拒绝/幻觉**：罕见，但若 LLM 输出的视觉描述质量差，生图也会差。可在控制台日志里看 `visualDescription` 字段调试
- **总超时**：LLM 30s + 生图 90s ≈ 120s 上限。任一阶段失败立即抛错

### 🩹 v9.17.0-fix 续：任务卡片背景图性能分层（解决 CSS blur 渲染开销）

#### 问题
v9.14.0 引入的 `.task-card-bg-blur` 使用 `filter: blur(18px)`，在 200+ 任务卡片同时渲染时：
- **中低端 Android 机滚动掉帧**（GPU 不够，blur 滤镜每帧重算合成）
- **WebView 内存压力**（每张 blur 层都是独立合成层）

#### 修复：设备性能分层 + 渲染层数差异化

**性能检测**（`app-1.js:23-60`）：
```js
window.__perfTier = (navigator.hardwareConcurrency <= 4 && 
                     navigator.deviceMemory <= 4 && 
                     isMobile) ? 'low' : 'mid' / 'high'
```

| 分层 | 触发条件 | 渲染策略 | 视觉效果 |
|------|---------|---------|---------|
| **high** | 桌面/高端机 | 3 层 + `blur(18px)` | 完整（v9.14.0 现状） |
| **mid**  | 移动 + (低核心 **或** 低内存) | 3 层 + `blur(10px)` | 氛围感保留，弱化 |
| **low**  | 移动 + 低核心 + 低内存 | **2 层（跳过 blur）** | 中心清晰 + mask 渐隐边缘 |

#### 关键设计

1. **低端机不渲染 blur 层**（最大优化）
   - JS 端 `renderTaskCards` 根据 `window.__perfTier` 决定是否输出 `.task-card-bg-blur` div
   - 低端机 DOM 直接少 1 层，省去 GPU 合成开销
   - 视觉效果：中心清晰 + mask 渐隐边缘（CSS mask 不用 filter，纯 GPU 渐变）

2. **中端机弱化 blur 半径**（10px vs 18px）
   - CSS 媒体查询 `body[data-perf="mid"] .task-card-bg-blur`
   - 渲染量减少约 70%（blur 半径线性相关）

3. **GPU 提升**（中高端机）
   - `.task-card-bg-blur` 加 `will-change: transform, opacity`
   - 提示浏览器提前提升为合成层，避免运行时切换

4. **低端机 mask 加强**
   - `body[data-perf="low"] .task-card-bg-clear` mask 渐变更柔（避免边缘生硬）
   - 无 blur 时用 4 段 mask（100% → 85% → 40% → 0%）替代原 3 段（100% → 100% → 0%）

#### 改动清单
| 改动 | 位置 | 说明 |
|------|------|------|
| **新增性能检测 IIFE** | [app-1.js:22-60](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L22-L60) | 早于 DOMContentLoaded 执行，结果存 `window.__perfTier` + `body[data-perf]` |
| **改 `renderTaskCards`** | [app-2.js:1681-1690](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L1681-L1690) | 根据 `_perfTier` 决定是否输出 blur 层（low 跳过） |
| **改 CSS** | [main.css:1741-1783](file:///d:/TimeBank/android_project/app/src/main/assets/www/css/main.css#L1741-L1783) | `will-change` + low/mid 媒体查询 + 增强 mask |

#### 预期收益
- **低端机滚动 60fps**：少 1 层 GPU 合成 + 弱化 mask
- **中端机滚动 60fps**：blur 半径减半，GPU 压力降 70%
- **高端机无感**：保持 v9.14.0 完整视觉

#### 风险
- **navigator.deviceMemory** 部分浏览器（特别是旧版 Android WebView）不支持，会回退到 4GB 默认 → 误判为 low
- **降级不可逆**：用户当前会话固定一个 tier，刷新页面才能重新检测
- **视觉效果差异**：low 模式没有"中心向四周模糊渐变"效果，改为"中心清晰 + 边缘渐隐"（仍美观但风格不同）

## v9.15.3 (2026-06-27)

### 🛡️ 冷启动鉴权根治——`if(state)` 分支的 token 健康度探测 + 自动重登录

#### 根因（v9.15.2 修复的真正漏洞）

v9.15.2 修了一个 bug：**[app-1.js:438-449](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L438-L449)** 的 `waitForCloudBase` 回调中，`if (state)` 分支**永远不调 `tryAutoReLogin()`**——它假设"既然 `auth.getLoginState()` 返回 truthy，token 就是有效的"。

**但这个假设是错的**。CloudBase SDK 的 `auth.getLoginState()` 用 SDK 内部缓存判断登录态，**不主动探测 token 实际有效性**。设备关机后冷启动时：
- SDK 内存里的 `access_token` 已过期（refresh_token 也可能过期）
- `auth.getLoginState()` 仍返回 `{ user: {uid: 'xxx'} }`
- 但实际数据库请求的 token 是过期的 → 401
- `auth.hasLoginState()` 也返回 true

→ `if (state)` 分支走"已登录"路径 → **永不调 `tryAutoReLogin()`** → token 永远刷不了 → 弹"数据加载失败: credentials not found"

v9.15.2 的 15s 启动协调超时是另一回事——它解决的是"两条路径并发撞 token"的时序问题，**但没有解决"token 真正失效"的根本问题**。所以 `bug反馈.txt` 显示 v9.15.2 升级后，**设备关机后第一次启动几乎必定出现**这个错误。

#### 修复策略

| 修复点 | 位置 | 作用 |
|--------|------|------|
| **Fix 1**：已登录路径加 token 健康度探测 + 自动重登录 | [app-1.js:443-468](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L443-L468) | `if (state)` 分支在 resolve 协调 promise 前，先调 `ensureDatabaseAuthReady(3, 300)` 轻量探测（3 次 × 300ms × 2 轮 ≈ 1.8s 总探测）。**若探测失败**，自动调 `tryAutoReLogin()` 通过 `signInWithPassword` 刷新 token |
| **Fix 2**：initApp catch 块兜底增强 | [app-1.js:6507-6520](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L6507-L6520) | 抓到 `unauthenticated` 错误时，先调 `tryAutoReLogin()` 刷新 token，再重试 `handlePostLoginDataInit`——双保险 |

#### 性能与边界

- **token 健康时**：探测成功，零额外网络开销（只是 1 次 `tb_profile.limit(1).get()`）
- **token 失效 + 有自动登录凭据**：`tryAutoReLogin` 成功 → 新 token 注入 → initApp 继续（多 ~2s 启动时间）
- **token 失效 + 无自动登录凭据**：`tryAutoReLogin` 立即返回 false（无网络调用），原错误处理流程继续

#### 实测验证

- 冷启动 + 4490+ 笔交易账户 → 数据加载顺利（`__dataLoaded=true`），**无 `unauthenticated` 错误**
- `[Auth] 数据库鉴权探测成功` —— 探测通过，token 健康
- 没有增加 4490 笔交易加载的总时间（在健康路径下探测只跑 1 次就过）

## v9.15.2 (2026-06-26)

<h4>冷启动鉴权修复——启动协调 promise</h4>

### 🛡️ 根因：两条数据加载路径在冷启动时撞 token
- **问题**：v9.14.1 / v9.15.1 的"探测 + 重试"治标不治本。真正的根因是启动时存在两条并行的数据加载路径：
  - 路径 A：`app-auth.js` `DOMContentLoaded` 处理器 → `initApp()` → `DAL.loadAll()`（[app-auth.js:3053-3055](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-auth.js#L3053-L3055)）
  - 路径 B：`app-1.js` `waitForCloudBase` 回调 → `tryAutoReLogin()` → `signInWithPassword` → `DAL.loadAll()`（[app-1.js:434-453](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L434-L453)）
  - 冷启动时，路径 A 用 localStorage 里缓存的旧 session 拿到 UID，紧接着发 `db.collection().get()`；与此同时路径 B 调 `signInWithPassword` 让 SDK 内部刷新 access token。**新 token 注入的瞬间，路径 A 携带的旧 token 被服务端拒绝** → `unauthenticated / credentials not found`。
- **证据**：v9.15.2 注释（[app-1.js:1022-1026](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L1022-L1026)）已经声明了 `__startupReloginDone` / `__startupReloginResolve` / `__startupReloginPromise` 三个协调变量，注释也准确描述了"避免 signInWithPassword 导致 credentials not found"，但**全文 0 引用**——v9.15.2 当初只打了桩，没有接线。

### ⚙️ 修复：把协调 promise 真正接上
- **修改 1**（[app-1.js:442-457](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L442-L457)，`waitForCloudBase` 回调）：
  - 在 `tryAutoReLogin()` 完成后（无论成功失败），调用 `__startupReloginResolve('relogin-done')` 通知 `initApp`。
  - 配套把 `__startupReloginDone = true`，并把 `__startupReloginResolve` 置 null（避免重复 resolve）。
- **修改 2**（[app-1.js:533-548](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L533-L548)，`tryAutoReLogin` 成功路径）：
  - `signInWithPassword` 返回后先做一次 4 次/300ms 的 `ensureDatabaseAuthReady()` 探测——确保新 token 在数据库请求链路里真正就绪再放行 `initApp`。探测失败也不阻塞。
  - 然后再 resolve `__startupReloginPromise` 并置 `__startupReloginDone = true`。
- **修改 3**（[app-1.js:580-586](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L580-L586)，`tryAutoReLogin` 失败路径）：
  - 失败也必须 resolve（幂等），否则 `initApp` 永远等不到 → 用户看到白屏。清除错误凭据后再 resolve。
- **修改 4**（[app-1.js:6434-6450](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L6434-L6450)，`initApp` 数据加载前置门）：
  - `await Promise.race([__startupReloginPromise, 15s 超时])`——强制 `initApp` 等待 relogin 完成后才进入数据加载。
  - 15s 上限是冷启动最坏情况（离线 + 慢网络 + relogin 挂起）的兜底，绝不卡死用户。
  - 等待完成后，才继续走原有的 `ensureDatabaseAuthReady()` + `handlePostLoginDataInit('initApp')` 流程。

### 🔍 不影响以下场景
- **未登录用户**：没有自动登录凭据的设备上 `tryAutoReLogin` 立即失败 → 立即 resolve → `initApp` 几乎无延迟继续。
- **登录状态已恢复的设备**：路径 B 走 `if (state)` 分支，不会触发 `tryAutoReLogin`；`__startupReloginPromise` 在路径 A `await` 时已经是 resolved 状态（因为 v9.15.2 之前的代码从未 resolve 过它，导致它永远 pending——这个 bug 也顺手修了）。
- **v9.14.1 / v9.15.1 探测逻辑**：保留，作为双保险（极端情况 token 注入晚于协调 resolve）。

### 📌 业务影响
- 彻底消除"冷启动时第一次打开应用必报 unauthenticated 错误"现象。
- 多端一致：安卓 / PWA 共用同一份 `app-1.js`，行为一致。
- 不影响后续开发：`__startupReloginPromise` 是一次性协调（启动后即 resolved），不参与运行时逻辑。

### 📌 任务倍率变更后历史补录的"反推时长"修复
- **问题**：`parseTransactionDescription` 内部的 `buildBackdateDetail` 函数（[app-reports.js:935-981](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L935-L981)）和"完成习惯/任务"分支的兜底逻辑（[app-reports.js:1371-1392](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L1371-L1392)）都用 **当前** `task.multiplier` 反推"实际时长 = baseSeconds / taskMult"。
  - 当用户对连续计时类任务（`continuous` / `continuous_target` / `continuous_redeem`）进行手动补录后修改了任务倍率，历史页列表详情会被静默改写：
    - 例：补录"晨跑 1小时 ×2"→ `transaction.amount = 7200s`、description 文本含"1小时 ×2"
    - 改任务倍率为 3 → 显示从"1小时 ×2"变成"40分 ×3"
    - 金额、余额、日历聚合都正确（用 `transaction.amount`），只有列表详情行被"篡改"
- **修复**（方案 A：新增 `taskMultiplierAtCreate` 字段）：
  - **修改 1**（[app-2.js:6346-6365](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L6346-L6365)，`saveBackdate` 交易创建）：
    - 在 `addTransaction({...})` 内增加 `taskMultiplierAtCreate: task.multiplier` 字段。对 `reward` / `instant_redeem` 等无倍率任务，字段值为 `undefined`（无副作用）。
  - **修改 2**（[app-reports.js:949-967](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L949-L967)，`buildBackdateDetail`）：
    - `const taskMult = task.multiplier || 1;` → `const taskMult = trans.taskMultiplierAtCreate ?? task.multiplier ?? 1;`
    - 优先用补录时记录的倍率，缺失时回退到当前倍率（保留旧行为）。
  - **修改 3**（[app-reports.js:1375-1392](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L1375-L1392)，"完成习惯/任务"兜底分支）：
    - 同样的优先级调整。
- **数据迁移**：无。`??` 兜底确保旧交易行为完全不变，新交易从现在起永远正确。
- **影响范围**：仅影响手动补录 + 连续计时类任务 + 倍率修改过的 3 条件同时满足的边角场景。普通完成、自动补录、习惯奖励等路径均无影响（它们的展示逻辑不走 `buildBackdateDetail`）。
- **业务效果**：用户的"历史不被改写"——补录当时是多少就是多少。

### 📱 屏幕时间超限 1.2 倍惩罚（v9.15.2 终版）
- **背景**：旧版屏幕时间超限时线性扣费（如超 6 小时扣 6 小时），力度偏弱；任务系统已有"负余额 1.2 倍惩罚"先例，逻辑上需要让屏幕时间超限也有同等负反馈。
- **设计决策**（按用户批示）：
  - **触发条件默认**：硬编码常量 `1.2`，不开放用户配置。
  - **可叠加**：与其他倍率独立叠加。当前屏幕时间消费路径上的倍率只有本惩罚本身；但设计原则是"如果以后引入其他倍率（如负余额惩罚）会叠加"。
  - **与均衡倍率互不影响**：均衡倍率（[app-systems.js:2804](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L2804)）只在 `isReward===true` 路径生效；超限惩罚只在 `isReward===false` 路径生效。**永远不会作用于同一笔交易**。
- **修改 1**（[app-systems.js:2808-2820](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L2808-L2820)，`autoSettleScreenTime` 启动时自动结算）：
  - 在 `balanceAdjust` 块之后添加 `overLimitPenalty` 块。
  - `!isReward` 时按 `Math.floor(absAmount * 1.2)` 计算新金额，记录 `{ multiplier: 1.2, originalAmount: diffSeconds }`。
- **修改 2**（[app-systems.js:2862-2864](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L2862-L2864)）：将 `overLimitPenalty` 写入 `screenTimeData` 便于历史回看。
- **修改 3**（[app-systems.js:4109-4116](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L4109-L4116) + [app-systems.js:4128-4133](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L4128-L4133) + [app-systems.js:4154-4156](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L4154-L4156)，`addManualScreenTimeRecord` 手动记录）：
  - 与自动结算路径完全一致的 3 处修改。
- **修改 4**（[app-reports.js:1035-1058](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L1035-L1058)，屏幕时间描述解析）：
  - 兼容"屏幕时间"和"屏幕时间(手动)"两种前缀。
  - 新增 `penaltyMatch = /[×x]([\d.]+)\s*\(超限惩罚\)/`，命中后追加 `coloredMultiplier(penaltyMatch[1], 'spend')`（红色标注）。
  - 调整索引：原 `match[1]` → `match[2]`，依此类推（因为新增了"(手动)"分组）。
- **业务效果**：
  - 用户用 7 小时 / 限额 2 小时：扣 6 小时 × 1.2 = 7 小时 12 分（原 6 小时）。
  - 描述显示"📱 屏幕时间: 7小时/2小时 (超出5小时) ×1.2 (超限惩罚)"，历史页详情用红色标注倍率。
  - 与"奖励路径"互不影响：未超限时只走均衡倍率，超限时只走超限惩罚。

### 🗑️ 删除"提前结算今日"历史遗留功能（v9.15.2 终版）
- **背景**：v5.2.0 引入的"提前结算今日"功能允许用户在当日手动锁定结果，但带来"今日后续使用不再计入"的副作用，与"实时结算"理念冲突。UI 入口早已移除，但函数本体、`updateLastSettleTimeDisplay`、`screenTimeSettings.lastSettleDate/Time` 死字段一直存在。
- **删除清单**：
  - **删除 1**（[app-systems.js:3983-4087](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L3983-L4087)）：`settleScreenTimeToday` 函数（104 行）+ `settleScreenTime` 旧名兼容别名（4 行）。函数本身没有外部调用方（grep 验证 0 引用），纯死代码。
  - **删除 2**（[app-systems.js:4644-4658](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L4644-L4658)）：`updateLastSettleTimeDisplay` 函数（15 行）。它操作的 `#lastSettleTime` HTML 元素早已不存在（grep 验证），纯死代码。
  - **删除 3**（[app-systems.js:191](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L191)）：`updateLastSettleTimeDisplay()` 调用点（从 `initScreenTimeSettings` 内移除）。
  - **删除 4**（[app-sleep.js:3536-3537](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-sleep.js#L3536-L3537)）：`screenTimeSettings` 初始值中的 `lastSettleDate` / `lastSettleTime` 死字段。旧 localStorage 数据仍可能保留这两个字段，但无人再读写，会随下次保存自动清除。
- **业务影响**：
  - 屏幕时间结算只剩两条入口：启动时自动结算过去 7 天（`autoSettleScreenTime`）+ 手动记录指定日期（`addManualScreenTimeRecord`）。
  - "今日已提前结算"死文案从代码中彻底消失，避免未来误以为存在此功能。
  - 代码体积减少约 130 行（[app-systems.js](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js)），可读性提升。

### 🐛 v9.15.2 启动协调 bug 修复（实测：从 16.7s 降到 2.5s 可操作）
- **发现过程**：首次安装测试时抓取 logcat，发现 `app-1.js` 第 1049 行 `WATCH_DEGRADE_STATE_KEY` 被 v9.15.2 启动协调 patch 重复声明（`const` 不可重声明），导致整个 app-1.js 模块加载失败，app-auth.js 链式引用 `checkAndBootstrap` / `setupSwipeNavigation` 也全部报错。修复 syntax error 后，应用可以启动但数据加载延迟 15 秒。
- **第二个 bug**：v9.15.2 启动协调 `__startupReloginPromise` 在"已登录"路径下不会被 resolve（因为 `tryAutoReLogin` 只在 `!state` 分支调用），导致 `initApp` 必须等到 15s 超时才能继续加载数据。
- **修复 1**（[app-1.js:1048](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L1048)）：删除 v9.15.2 启动协调 patch 误加的重复 `const WATCH_DEGRADE_STATE_KEY`。
- **修复 2**（[app-1.js:438-447](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-1.js#L438-L447)）：在 `waitForCloudBase` 回调的 `if (state)` 分支也 resolve `__startupReloginPromise` 并置 `__startupReloginDone = true`，确保任何登录态下 `initApp` 都能立即继续。
- **实测数据**（4490 交易 / 57 任务账户）：
  | 阶段 | 修复前 | 修复后 |
  |------|--------|--------|
  | Login state restored | T+0.5s | T+0.5s |
  | initApp 启动 | T+0.5s | T+0.5s |
  | **__dataLoaded=true（数据就绪）** | **T+16.7s（被 15s 启动协调超时阻塞）** | **T+2.4s** |
  | 所有表实时监听已启动 | T+20.3s | T+19.9s |

### 📍 设备名称从描述末尾迁到任务标题末尾（v9.15.2 终版）
- **背景**：自动检测补录（`createAutoMakeup`）和自动修正（`createAutoCorrection`）原本把设备名追加在 description 末尾（如 `漏记30分 ×1.2惩罚 · 本机`），用户看历史时不易注意到。多端场景下不同设备的补录难以一眼区分。
- **修改 1**（[app-systems.js:3668-3693](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L3668-L3693) + [app-systems.js:3784-3796](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L3784-L3796)，`createAutoMakeup` / `createAutoCorrection`）：
  - 新增 `deviceSuffix`：`创建设备名` 的当前设备名（通过 `getDeviceNameById(creatingDeviceId)` 查找）。
  - `taskName` 改为 `${task.name}${deviceSuffix}`（如 `"晨跑 · 本机"`）。
  - `description` 中的标题部分同步改为 `${task.name}${deviceSuffix}`，确保从 description 解析出的 title 也带设备名。
  - 多端补录（`deviceRecords.length > 1`）时，标题额外显示 `(N端汇总)` 标记，提示这是聚合了多台设备的数据。
- **修改 2**（[app-reports.js:702-725](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L702-L725)，`buildAutoDetectDeviceDetail`）：
  - 旧逻辑：所有情况都返回 ` · ${deviceName}` 拼到描述末尾。
  - 新逻辑：单设备情况（`sourceDevices.length <= 1`）返回 `''`（设备名已在标题里），多设备情况（`sourceDevices.length > 1`）返回 ` · 来源: 设备1 X分 + 设备2 Y分`——`来源:` 前缀让用户一眼明白这是来源设备分布。
- **修改 3**（[app-reports.js:728-755](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-reports.js#L728-L755)）：**老数据兼容**——`getAutoDetectDeviceSuffix` / `appendDeviceSuffixIfMissing` 工具函数。
  - **问题**：v9.15.2 初版只改了 `createAutoMakeup` 创建的新交易。4490 条历史交易的 `description` 文本和 `taskName` 都没有"· 设备名"，在历史页打开时显示为"晨跑"（没有"· 本机"）。
  - **修复**：解析器从 `transaction.autoDetectData.deviceName` 或 `sourceDevices[0].deviceName` 重建后缀。`appendDeviceSuffixIfMissing` 包装函数检测到 title 已包含 " · "（新数据）时跳过，避免重复。
- **业务效果**：
  - 新交易：标题显示"晨跑 · 本机"，多端显示"晨跑 · 本机 (3端汇总)"，detail 显示"漏记30分 ×1.2惩罚"（单端）或"漏记30分 ×1.2惩罚 · 来源: 设备1 30分 + 设备2 15分"（多端）。
  - 旧交易：解析器自动从 `autoDetectData` 重建设备名后缀，**4490 条历史记录在升级后立即显示设备名**，无需任何数据迁移。

### 📱 屏幕时间多端区分（v9.15.2 终版）
- **背景**：每台设备都产生独立的屏幕时间交易（同一日期 2-3 条记录），但历史页只显示"节省奖励"或"超出惩罚"，无法区分是哪台设备的。
- **方案选择**：使用新字段 `taskNameDisplay`（保留旧 `taskName` 字段为"屏幕时间管理"以兼容饼图系统任务检测）。
- **修改 1**（[app-systems.js:2838-2845](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L2838-L2845) + [app-systems.js:2858](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L2858) + [app-systems.js:4152-4158](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L4152-L4158) + [app-systems.js:4655-4664](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-systems.js#L4655-L4664)）：
  - 3 个屏幕时间交易创建路径（`autoSettleScreenTime`、`addManualScreenTimeRecord`、补结算路径）都加 `taskNameDisplay` 字段。
  - 格式：`${systemTask.name} · ${deviceName}`（如 `"屏幕时间管理 · 本机"`）。
  - 第 3 个补结算路径同时补全了缺失的 `deviceId` 字段。
- **修改 2**（[app-2.js:990-1010](file:///d:/TimeBank/android_project/app/src/main/assets/www/js/app-2.js#L990-L1010)，`showSystemTaskHistory`）：
  - 从 `taskNameDisplay` 提取设备名后缀（如 `· 本机`），追加到 title 末尾。
  - 显示效果：`节省奖励 · 本机` / `超出惩罚 · iPhone` / `屏幕时间节省奖励 · 平板` 等。
  - **老数据兼容**（v9.15.2 第二次修订）：从 `transaction.screenTimeData.deviceId` 查设备名。`screenTimeData.deviceId` 自 v7.2.1 起就有，旧交易可重建。优先级：`taskNameDisplay`（新数据）→ `getDeviceNameById(screenTimeData.deviceId)`（老数据）→ 空（极老数据，< v7.2.1）。
- **历史数据兼容**：升级 v9.15.2 后的瞬间，4490 条交易里的所有屏幕时间记录都自动显示设备名后缀，无需任何数据迁移。
- **饼图保持不变**：仍按 `t.taskName = '屏幕时间管理'` 聚合所有设备的屏幕时间数据（总览视图），只在历史页区分设备。

---

## v9.15.1 (2026-06-24)

<h4>首次启动 unauthenticated 错误自愈 + 推荐/最近任务切换状态持久化</h4>

### 🛡️ 数据库鉴权就绪探测强化
- **问题**：v9.14.1 引入的 `ensureDatabaseAuthReady()` 探测 3 次/500ms 退避（约 1.5s 总窗口），在部分设备冷启动时仍不够——access token 注入到数据库请求链路的延迟偶尔 > 1.5s，导致 `initApp` 中 `handlePostLoginDataInit('initApp')` 抛出 `unauthenticated / credentials not found`，触发"数据加载失败"弹窗。
- **修改**（`js/app-1.js:821-852`）：
  - 单轮重试 3 → 8 次（最大 4s 等待窗口），覆盖绝大多数冷启动 token 注入场景。
  - 失败后再追加一轮 8 次探测（第 2 轮前额外等待 800ms），双层兜底（极端网络慢场景下覆盖到 8.8s 总探测窗口）。
- **修改**（`js/app-1.js:6396-6458`，initApp catch 块）：
  - `isUnauthenticatedError(e)` 检测到 unauthenticated 错误时，**不再立即弹错误**——而是等待 1.5s 后自动重试一次 `ensureDatabaseAuthReady` + `handlePostLoginDataInit('initApp-retry')`。
  - 重试成功时静默通过（仅 console.log），重试失败才弹错误弹窗。
  - 非 unauthenticated 错误（如网络断开、数据库故障）保持原行为，立即弹错误。
- **影响**：基本消除"冷启动时第一次打开应用必报 unauthenticated 错误"现象；多端（安卓 / 网页）一致。

### 💾 推荐/最近任务切换状态持久化
- **问题**：v9.15.0 引入的 `recommendMode = { earn: 'recent'|'recommend', spend: ... }` 是纯内存变量（`let` 初始化为 recent/recent），用户切换 ⇄ 按钮后只在当前会话有效，重启后回到"最近任务"模式。**应该持久化**。
- **修改**（`js/app-1.js:8270-8312`，recommendMode 初始化）：
  - 改为 lazy init，从 `localStorage.tb_recommendation_mode` 读取（同时校验 `earn` / `spend` 字段合法性，回退到 `recent`）。
  - 新增 `_persistRecommendMode()` 工具函数：切换时立即写入 localStorage。
  - 新增 `_syncRecommendModeToCloud()` 工具函数：500ms 去抖后通过 `DAL.saveProfile({ recommendMode: { earn, spend } })` 写云端 profile。
- **修改**（`js/app-1.js:8544-8558`，toggleRecommendMode）：
  - 切换时调用 `_persistRecommendMode()` + `_syncRecommendModeToCloud()`，localStorage 立即生效，云端去抖同步。
- **修改**（`js/app-1.js:4951-4969`，DAL.loadAll）：
  - 从云端 `profile.recommendMode` 读取时覆盖内存变量 + 写回 localStorage（云端优先策略，与 v9.15.0 `recommendStrength` 一致）。
  - 加载完成后调用 `_updateRecommendToggleUI('earn'/'spend')` 同步按钮视觉状态（防止云端加载晚于 initRecommendUI 时按钮仍显示默认态）。
  - 加载完成后若当前是 recommend 模式，调用 `recomputeRecommendations()` 预热推荐缓存。
- **修改**（`js/app-1.js:2745-2751`，DAL.importFromBackup）：导入备份 JSON 时包含 `recommendMode` 字段。
- **修改**（`js/app-auth.js:1165-1169`，导出备份）：导出 JSON 时包含 `recommendMode` 字段。
- **跨端行为**：
  - 同一账号 A 端选"推荐任务"，B 端登录后云端 `profile.recommendMode` 同步覆盖本地，自动呈现"推荐任务"。
  - 未登录或首次启动：从 localStorage 读取上次切换状态；登录后由云端覆盖（云端为权威）。
  - 数据迁移：v9.15.0 老用户升级后，localStorage 中 `tb_recommendation_mode` 不存在，默认 recent；用户首次切换后立即上云。

## v9.15.0 (2026-06-23)

<h4>推荐任务（Recommended Tasks）—— 智能首页任务排序</h4>
- 🆕 **新功能：推荐任务区域** —— earnTab / spendTab 顶部的"最近任务"右上角新增切换按钮（无背景无边框，复用 `view-switch-btn` 样式，参考每日详情页/时间流图的 `⇄` 切换按钮），点击在"最近任务"与"推荐任务"两种视图间切换。section-title 文字随之变化（"最近任务" ↔ "推荐任务"），切换按钮在"推荐任务"模式下显示 `.recommend-active` 激活态。
- 🧠 **五维度加权打分算法**（w1-w5 全部启用）：
  - **w1 时段匹配**：每个任务预聚合过去 30 天的 24 小时完成次数桶（Map<taskId, number[24]>，在 `recomputeRecommendations` 内按小时跨边界时增量重建），用高斯核（σ=1.5）对当前小时 ±1h 加权求和，归一化到 [0,1]；新任务无历史时退化为 0.5 中性分。
  - **w2 习惯紧迫度**：`isHabit && 今日未完成` → 1.0（streak≥1）/ 0.7（streak=0）；daily 习惯在 22:00 后仍未完成 → ×1.2 即将断档加权。
  - **w3 最近使用衰减**：`exp(-Δt_min / 360)`，τ=6h=360min。
  - **w4 类别平衡（乘子）**：`currentBalance < 0` → earn 任务 ×1.5；`> 0` → spend 任务 ×1.2；`= 0` → ×1。
  - **w5 提醒命中（离散加分）**：当前本地时间在 `reminderDetails.time` 区间内（支持 `08:00-12:00` 区间和 `22:00-06:00` 跨夜区间，单点时间 ±30 分钟窗口）→ +1。
  - **总分**：`finalScore = w1 + w2 + w3` 作为基础（0-3.2 区间），乘以 w4 乘子，加 w5 离散加分。
- ⚙️ **强度滑杆混合公式**：设 `α = intensity/100`，`finalScore = α·algo + (1-α)·lastUsedRank`，其中 `lastUsedRank = 1 - rank/N`（按 lastUsed 倒序排，rank 越靠前分数越高）。`α=0` 退化为纯 lastUsed 排序（与最近任务一致），`α=100` 完全使用算法。默认强度 70。
- 🛡️ **A4 严格不降级**：算法输出为空（候选池无任务 / 历史数据缺失等）时显示 `recommend-empty-card` 空状态卡，含 `💡 暂无推荐任务` 与 `点击切换为最近任务` 提示；整卡可点击，触发 `toggleRecommendMode` 切回"最近任务"模式。**不**自动降级到最近任务（按用户明确要求）。
- 🔄 **重算时机**（用户体验最优）：`initApp` 末尾预热 + `switchTab` 切到 earn/spend 时 + `visibilitychange → visible` 时 + `updateRecentTasks` 调用时（缓存命中直接返回）+ 数据写入（`addTransaction` / 任务 CRUD）后 + 60 分钟兜底定时器。时段直方图仅在小时跨边界时重建（O(transactions) ≈ 4000+），分数计算每次 O(tasks) ≈ 50 项 < 1ms。
- 🌐 **跨端同步**：算法纯客户端（无需云端），所有平台跑同一份 JS 算同一份结果；推荐强度存到 `tb_profile.recommendStrength` 字段，走 `DAL.saveProfile` 链路，登录后多设备自动同步；本地 `localStorage.tb_recommendation_strength` 作为离线缓存；数据导入/导出 JSON 包含此字段。
- 🎚️ **设置页新增"推荐功能"区**：包含 0-100 强度滑杆（实时写 localStorage + 云端）+ 文字说明。位置：通知设置区上方。
- 🪟 **运行中任务硬置顶**：与最近任务行为一致，运行中任务按 startTime 升序排在最前面。
- ⚠️ **冷启动行为**：新用户/数据孤儿用户也能获得推荐（w1 退化 0.5 + w2/w3/w4 仍生效），不显示"暂无推荐"。

## v9.14.2 (2026-06-23)

<h4>分类排序重构（云端统一 + 本设备独立开关） + 利息功能清理</h4>
- ☁️ **分类排序迁移到云端统一字段**：原 `deviceSpecificData[*].categoryOrder`（设备级，云端仅做同步）改为 `profile.categoryOrderCloud`（云端统一字段），所有设备共享同一份顺序。`showCategorySortModal` / `renderCategoryTasks` / 重命名分类时都改写 `categoryOrderCloud`（通过 `DAL.saveProfile`）。
- 🖥️ **新增"本设备独立排序"开关**：开关状态为 `profile.categoryOrderLocalOnly`，开启时使用本地 `localStorage.categoryOrderLocal`，关闭时使用云端。开启时把当前云端顺序复制到本地作为初值；关闭时直接用云端覆盖本地（用户明确要求）。开关状态本身在云端持久化（`categoryOrderLocalOnly` 字段），每设备独立选择但不会因共享 profile 而被同账号其它设备意外覆盖——它只是"本地独立模式"的标记。
- 🗑️ **移除 `recalculateAllInterest`（前端 + 云函数 action 范围）**：原 v8.2.14 引入的"一键重算历史利息"功能整段删除——前端函数 + 金融系统设置页"执行修复"按钮 + "全部任务说明"中的长按文字均清理；云函数 `tbMutation` 中并无对应的 `recalculateAllInterest` action（该功能一直纯前端），无需云函数侧动作。`recalculateFinanceStatsFromTransactions`（仅刷新利息统计显示）保留。
- 🎨 **排序抽屉 UI 重新设计**：底部抽屉增加序号徽标（1/2/3…）、分类前色点缩小、模式提示条按本地/云端切换色（绿/橙）、底部新增独立排序开关容器；玻璃模式同步适配。
- 🧹 **清理 `localStorage.categoryOrder` 旧键**：前端不再读写；旧值保留在 storage 中以便回退兼容。`saveDeviceSpecificData` 不再写 `categoryOrder` 字段到云端。
- ⚠️ **首次升级行为**：升级到 v9.14.2 后，`categoryOrderCloud` 默认空，分类将按当前 JS 内部规则（创建/合并顺序）展示，用户需在抽屉中拖动一次才会持久化到云端；旧设备级 `deviceSpecificData[*].categoryOrder` 字段保留在云端但不再被前端消费。

## v9.14.1 (2026-06-21)

<h4>启动鉴权与睡眠状态同步稳定性</h4>
- 🛡️ **修复冷启动偶发 `unauthenticated / credentials not found`**：`initApp` 在调用 `handlePostLoginDataInit` 前先执行 `ensureDatabaseAuthReady()`，通过轻量 `tb_profile.limit(1)` 探测数据库鉴权 token 是否真正就绪，未就绪则最多重试 3 次；`DAL.loadAll()` 对鉴权类错误增加一次 500ms 重试，避免首次启动或 token 恢复延迟时直接白屏报错。
- ☁️ **补齐原生兜底同步链路的睡眠状态应用**：`__onNativeCloudDelta` 之前对 `delta.profiles` 仅记录日志，未实际应用 `sleepStateShared` / `sleepSettingsShared`，导致 Watch 断开或后台恢复时睡眠/小睡状态无法同步。现改为对 profile 差集应用睡眠设置/状态、金融设置、均衡模式等字段，并通过 `source='native'` 参数避免 clientId 回环误判。
- 🔓 **放宽原生 pending delta 注入过滤**：`MainActivity.onResume` 原过滤条件要求 `transactions`/`running` 非空，导致仅 profile 变化（如睡眠状态）的差集被丢弃。改为只要 `maxUpdateTime > 0` 即注入 WebView，确保 profile-only 的变更也能被 JS 消费。
- 📌 **业务影响**：解决多端睡眠/小睡状态不一致；降低首次安装或清除数据后启动失败的概率。

## v9.14.0 (2026-06-20)

<h4>任务卡片自定义背景图</h4>
- 🖼️ **原生相册选择**：`WebAppInterface` 新增 `pickTaskBackgroundImage(callbackId)`，`MainActivity` 通过 `ACTION_PICK` 启动系统相册；选中后在新线程中压缩、旋转校正、缩放至最大 512px、JPEG 80% 质量，转 base64 通过 `__onTaskBackgroundImagePicked` 回调 JS。
- ☁️ **CloudBase 云存储上传**：JS 端将 base64 转为 `Uint8Array`，调用 `app.uploadFile()` 上传至 `task-bg/${uid}/${taskId}_${timestamp}.jpg`，任务对象保存公开 CDN URL，支持多端同步。
- ✨ **中心清晰四周模糊的视觉处理**：CSS 采用双层背景叠加——底层整张图放大+高斯模糊，上层同图通过 `mask-image: radial-gradient(...)` 只在中心椭圆区域显示清晰原图，再叠加主题色半透明遮罩，保证文字可读；暗色/亮色模式、经典/通透卡片样式均有对应遮罩。
- 🧩 **全链路数据兼容**：`tbMutation/saveTask`、DAL `saveTask`/`loadAllTasks`/`importFromBackup`、`trustThisDeviceAsAuthoritative` 均增加 `backgroundImage` 字段；导入导出、跨设备字段级合并均保留背景图 URL。
- ⚠️ **风险点**：CloudBase 存储 `task-bg/**` 需配置公开读取规则，否则 CDN URL 无法加载；未登录用户选择图片后仅本地保存 base64，不跨端同步。

## v9.13.0 (2026-06-20)

<h4>宽屏响应式布局 + 报告页体验优化</h4>
- 📐 **任务卡片流体网格**：根据容器宽度自动 1/2/3/4 列切换，列数变化时使用 FLIP 动画平滑过渡；普通手机竖屏保持单列不变。
- 💳 **首页卡片宽屏横向等宽排列**：屏幕宽度足够时，余额、金融、屏幕时间、睡眠等卡片取消堆叠、横向等宽展开，充分利用横向空间。
- 🔄 **横屏转竖屏自动恢复堆叠**：宽度从宽屏阈值减小后，首页卡片自动收起为堆叠状态，不再保持展开。
- 🧱 **报告/设置页 masonry 多栏**：使用 JS masonry 按显示顺序从左到右紧密排列，保持 `.report-section` / `.settings-section` 原卡片组合，避免标题与选项分离；修复 masonry 选择器导致报告页与设置页同时显示的 bug。
- 📊 **详细数据页显示优化**：非天然双向分类/任务（屏幕/睡眠除外）统一显示抵消后的净额，避免自动检测返还或历史奖励被显示为“增加时间”。
- 📏 **详细数据表格自适应**：移除固定像素宽度与 80px 任务名截断，名称列自动占据剩余宽度，时间/平均/次数等数值列按内容收缩，所有单元格不换行、数字不省略。
- 🖱️ **报告卡片标签切换保持滚动位置**：切换周期/视图/分类/任务/排序/显示更多时，保存并恢复 `#appScrollContainer` 滚动位置，避免页面回滚到顶部。

## v9.12.2 (2026-06-19)

<h4>自动检测补录多设备去重 + 设备名展示</h4>
- 🤖 **确定性 ID 防跨设备竞态重复**：`createAutoMakeup` / `createAutoCorrection` 生成的交易 ID 固定为 `auto_makeup_${taskId}_${dateStr}` 与 `auto_correction_${taskId}_${dateStr}`，复用 `tbMutation` 已有的 `txId` 幂等检查，彻底消除两台设备同时启动时产生重复自动交易的可能。
- 📱 **详情页展示设备来源**：在 `autoDetectData` 中记录 `deviceName`（生成本交易的设备）与 `sourceDevices`（各设备实际 UsageStats 分钟数），`parseTransactionDescription` 在详情行追加设备名；多设备场景显示为 "设备A 20分 + 设备B 10分"。
- 🛠️ **按 deviceId 解析设备名**：新增 `getDeviceNameById()`，优先读取本机 `tb_device_name`，其次从云端 `profile.deviceSpecificData[deviceId].deviceName` 回退。
- 📌 单设备用户仅看到设备名后缀，交互无变化。

<h4>原生层同步兜底通道修复 + 彻底废弃 MQTT/个推</h4>
- 🔧 **修复 Worker 4 处不匹配**：`CloudSyncWorker` 调用 `timebankSync` 云函数时存在 action 名称不匹配（`getNativeDelta` vs `getDelta`）、HTTP 调用未传 `_openid` 鉴权失败、返回数据结构不匹配（期望对象实际数组）、云函数只查单集合 4 处断裂，导致 Worker 无限重试、原生层兜底同步形同虚设。本次修复后原生层兜底通道真正可用。
- 📡 **新增 `getNativeDelta` action**：`timebankSync` 云函数新增 `getNativeDelta` action，并行查询 5 个集合（`tb_transaction`/`tb_running`/`tb_task`/`tb_profile`/`tb_daily`）的增量数据，返回结构化 delta 对象 `{transactions, running, tasks, profiles, dailies, maxUpdateTime}`，用 `_.gte` 避免同毫秒记录丢失。
- 🔐 **新增 `saveUserOpenId` 桥方法**：`WebAppInterface` 新增 `saveUserOpenId`/`clearUserOpenId` 桥方法，JS 端登录成功后调用 `saveUserOpenId(uid)` 保存到 `TimeBankAuth` SharedPreferences，`CloudSyncWorker` 读取后放入请求体供云函数鉴权。
- 🗑️ **彻底废弃 MQTT/个推架构**：删除 `cloudbaserc.json` 中 `tbConnectToken` 和 `tbPushRelay` 两个云函数定义（含 9 个环境变量、敏感凭证），删除 `docs/version-changelog.md` 中 v9.7.1 版本回退日志段落。MQTT 长连接和个推 PUSH 架构自 v9.7.1 回退后已废弃，本次彻底清除所有残留配置。
- 📌 **业务影响**：db.watch 失效时（如 WebView 后台、WebSocket 断连），原生层 WorkManager 每 15min 拉取 5 集合增量差集，前台时通过广播注入 WebView 合并，不再完全失效。

## v9.12.0 (2026-06-15)

<h4>自愈探针历史可观测 + 显示器"自愈中"状态</h4>
- 📊 **累计自愈启动次数**：顶部状态条进入 paused 状态时，会显示"自愈中 · Xs 后重试 · 历史 N 次"——直接告诉你系统已经启动过几次自愈了。N 是跨刷新累计的（从 localStorage 恢复），重启应用也不会丢。
- 💚 **新状态色：自愈中（绿色）**：之前 paused 状态统一显示红色"已暂停"，但 paused 本身就是"系统在自救"的入口——红色容易让人误以为系统坏了。现在探针在跑时显示 💚"自愈中"，只有探针真的没在跑才显示 🔴"已暂停"，区分"系统在做事"和"系统卡死"。
- 🔍 **诊断面板新增 2 行**：点击状态条打开诊断面板，底部新增"累计自愈启动"和"上次自愈启动"两个字段，上次启动时间精确到秒（如"2026-06-15 17:43:21"），便于排查"自愈功能是否真的在工作"。
<p class="log-note">📌 本版本专注"自愈机制的可观测性"，不修复任何功能 bug，逻辑零侵入。</p>

## v9.8.1 (2026-06-15)

<h4>自愈探针完整性修复</h4>
- 🛠️ **自愈探针 B 路径补齐**：之前在 1 小时内频繁重建监听时，系统会自动进入"暂停"状态并启动自愈探针，但探针实际上没有真正运行——状态条会变红，但点击监听状态打开诊断面板，会看到"自愈探针"始终是 0、"自愈倒计时"始终是"未运行"。修复后：连续 8 次失败 / watchdog 限频暂停 / 启动恢复三种触发路径行为完全一致，断网恢复更可靠。
- 📊 **诊断面板更准确**：现在通过 watchdog 暂停进入的设备，诊断面板会实时显示探针累计次数和倒计时，便于排查频繁断网问题。
<p class="log-note">📌 本版本为 1 处隐藏 bug 的修复，专注同步机制的完整性。无新 UI、无新功能。</p>

## v9.8.0 (2026-06-15)

<h4>睡眠系统云端统一</h4>
- ☁️ **睡眠计划设置跨设备统一**：在任一端修改入睡时间、起床时间、目标时长等 22 个设置项，其他端会自动同步（之前每台设备独立设置）。
- 🌙 **睡眠状态跨设备实时同步**：A 端入睡，B 端首页睡眠卡片会立即显示"睡眠中"；B 端点击"起床"，A 端会自动结算奖励——与任务系统一致的体验。
- 📱 **离网补结算**：A 端无网络时，B 端帮结束睡眠，A 端联网启动后会自动结算入账，不会丢奖励。
- ⚙️ **默认睡眠计划调整**：计划入睡时间改为 23:00，计划起床时间改为 8:00，目标睡眠时长改为 8 小时 15 分，晚睡倍率改为 1:1。
- 🛠️ **v9.7.4 首页堆叠间距回归修复**：在"三卡片全部可见 + 屏幕时间收起 + 睡眠展开"组合下，屏幕时间卡片被错误下移 24px（容器 st-expanded 被睡眠展开误触）。修复后：屏幕时间 ↔ 余额的间距只由屏幕时间卡片决定，睡眠 ↔ 屏幕时间的间距由睡眠卡片自身决定，物理层解耦两层关系。v9.7.4 原本修复的"屏幕时间关闭后容器残留 12px"旧 bug 也同步保留修复。
- [FIX-LOCAL] 睡眠开关持久化修复：v9.8.0 改造时遗漏了一处 `localUpdated` 变量声明，启动时 `initSleepSettings()` 会抛 ReferenceError 中断，导致睡眠开关 enabled=true 状态在重启后 UI 仍显示关闭。已补齐变量声明 + 用 try/catch 包住云端同步块降级处理，重启后开关状态正确还原。
<p class="log-note">📌 本版本专注"睡眠 = 任务"的体验统一：与达标任务一致，任一端可开始、可结束、跨设备同步。无新 UI，无新按钮。</p>

## v9.7.4 (2026-06-15)

<h4>首页卡片间距修复 + 设置页清理</h4>
- 🛠️ **首页堆叠间距修复**：在"无屏幕时间 + 睡眠时间可见"组合下，睡眠卡片收起时与上方余额卡片之间多出 12px 间隙。根因是堆叠容器的 `st-expanded` 类残留屏幕时间卡片的历史状态。修复后容器的 `st-expanded` 由"实际可见卡片"的展开状态决定，睡眠卡片收起时与余额卡片紧贴重叠（堆叠语义），展开时正常 12px 间距。
- 🧹 **设置页清理冗余入口**：移除"修复习惯连胜"和"重算余额"两个调试入口及相关代码。习惯连胜已无回归问题（v9.0.7 ~ v9.0.10 多轮修复后稳定），余额由云端 `tb_profile.cachedBalance` 权威化（v9.1.0 起）不再需要手动触发重算。如未来真出现异常，请通过数据导出 + 控制台诊断。
<p class="log-note">📌 本版本专注 UI 修复与界面精简，无新功能。</p>

## v9.7.3 (2026-06-14)

<h4>同步机制优化 — activeSync 防并发 + 增量窗口延长 + 数据安全</h4>
- 🔄 **activeSync 从 setInterval 改为递归 setTimeout**：之前 10 秒固定间隔，如果某次同步耗时超过 10 秒会堆积并发 tick。现在改用递归 `setTimeout` + 执行中标记，上次同步完成后才调度下一次，彻底消除并发风险。
- ⏱️ **activeSync 间隔 30 秒**：基于 4000+ 条交易记录的背景，每 tick 的 `__fixCompletionCount` 遍历所有任务 × 所有交易（约 12 万次过滤/秒）。30 秒间隔将此类开销降低 2/3，且 Watch 正常时 activeSync 仅确认"无新数据"，30 秒不影响跨设备同步质量。
- ⏱️ **增量同步窗口从 30 分钟延长至 120 分钟**：Watch 不稳定的用户（如 Android 后台冻结频繁重建）之前会频繁触发全量 `loadAll()`，现在窗口期长了 4 倍，减少不必要的全量加载。
- 🔄 **增量失败自动重试一次**：增量查询偶发网络抖动时不再直接降级全量同步，而是重试一次，重试成功则继续走增量。
- 💾 **离线变更队列（mutationQueue）每次出队即落盘**：修复了 `flushMutationQueue` 中途崩溃导致已移出的 mutation 丢失的隐患，每出队一条立即保存到 `localStorage`。
<p class="log-note">📌 本版本不动架构、不碰 Watch 核心机制，只修 4 个有确切证据的问题。4000+ 交易用户和数据量大时同步更稳定可靠。</p>

## v9.7.2 (2026-06-14)

<h4>滚动性能优化 — 消除安卓端滑动卡顿</h4>
- ⚡ **移除永久性 GPU 合成层**：之前所有任务卡片都带 `will-change: transform`，每个卡片独占一个 GPU 合成层。大量卡片时 GPU 内存耗尽导致掉帧。现在只在拖动/移位动画时才创建 GPU 层。
- ⚡ **滚动监听器改为 passive**：饼图/趋势图 tooltip 的 scroll 监听器改为 `{ passive: true }`，浏览器不再等待 JS 执行完毕才滚动，滑动更跟手。
- ⚡ **早期返回守卫**：tooltip 未显示时跳过 `classList.remove`+`getElementById` 等 DOM 操作，每帧零开销。
- 📌 4000+ 条交易记录的用户：交易数据存储在 JS 数组中，不直接渲染成 DOM，不影响主页面滚动性能。
<p class="log-note">📌 本版本专门针对安卓端滑动卡顿问题排查修复。修复后滚动更流畅，尤其是任务卡片多时效果明显。</p>

## v9.3.3 (2026-06-12)

<h4>原生层云端同步保活 — 从根上消除后台同步丢失</h4>
- 🛡️ **架构改造（关键）**：云端同步从 JS 端 `setInterval/setTimeout` 迁移到 Android 原生层 **WorkManager 周期任务**（15min 周期 + 前台即时任务）。
- 🔧 **WebView 后台冻结不再致命**：`CloudSyncScheduler` + `CloudSyncWorker` 在 WebView 进程被 Doze 冻结时仍能被系统调度执行，不再依赖 `JS setInterval`。
- 📡 **WebSocket 静默死亡兜底**：JS 端心跳（`__startWatchHeartbeat`）失败时上报原生层，原生层立即调度一次 Worker reconcile。后台期间差集暂存到 `SharedPreferences`，前台时一次性注入 WebView。
- 🔄 **visibilitychange 改为 always-reconcile**：任何长度的后台返回都假设 WebSocket 已断，移除 60s 阈值，立即拉取原生层差集 + 重建 Watch。
- 📊 **监控状态显示器增加原生层维度**：监听状态徽章旁新增 🟢/🟡/🔴 同步状态点，反映 WorkManager 周期任务当前状态。
- 🪪 **新建 TimeBankApplication**：维护 `isForeground` 标志位，被 `MainActivity.onResume/onPause` 翻转，供 Worker 决定"注入 WebView"还是"仅暂存"。
- 🔌 **4 个新桥方法**：`consumeNativeCloudDelta` / `getPendingCloudDelta` / `isNativeSyncActive` / `markJsHeartbeatFailed`，全部 `@JavascriptInterface` 安全暴露给 JS。
- 📊 **状态显示器重设计（收尾）**：从"圆点 + 文本 + 原生层徽章 + 重启按钮"4 元素简化为"状态点 + 紧凑文本"2 元素。综合 JS WebSocket + 原生层 WorkManager 数据源为单一状态（ok/lag/fail/inactive/init 5 级），显示"X秒前"时间维度，每 5s 自动递减。点击 → 展开诊断（重启按钮移至诊断面板内）。
- 🪣 **QPS 限流拆桶**：用户场景保留 450 QPS，新增 batch 桶 800 QPS 专供 `flushMutationQueue` / `importTransaction` 批量操作。两者独立降级：用户场景出错不会拖慢批量重连。
<p class="log-note">📌 业务影响：**长后台后"168/8"失败队列堆积**根因被消除（后台差集不再依赖 JS WebSocket）。WorkManager 周期任务每 15min 在 Java 侧拉取差集，前台时一次性合并，不再产生"失败队列 168"的视觉冲击。频繁点击"重启"按钮的 workaround 不再被需要。新状态显示器一眼看穿"数据新鲜度 + 失败积压"，无需展开诊断。</p>

## v9.3.2 (2026-06-11)

<h4>任务复活修复 + 跨设备 10 秒同步</h4>
- 🛡️ **Bug 1 修复（关键）**：v9.3.1 的"找不到 runningTask → 从原生 Service 拉回"恢复逻辑在特定时序下会复活已被停止的任务。本版本改为以**云端为唯一权威源**，云端无记录则丢弃事件 + ack，不再走原生 Service 兜底恢复。
- ⏸️ **stopTask 静默期**：`stopTask` / `cancelTask` 入口记录 5 秒静默期，期间对悬浮窗 pause/resume 事件一律 ack + 丢弃。完美覆盖 1~3 秒的 scheduleRetry 重试窗口期。
- 📊 **maxElapsed 双重防护**：静默期外，恢复逻辑检查"原生 elapsed ≤ maxElapsed"则视为"陈旧已暂停的 timer"，丢弃 + ack，防止原生 Service 残留状态复活任务。
- ☁️ **云端权威**：找不到 runningTask 时优先查云端（`DAL.loadRunningTasks`），云端有则恢复、云端无则丢弃；仅在云端查询失败（离线）时才回退到原生 Service。
- 📋 **返回值语义明确化**：`__onFloatingTimerAction` 新增 `"ok"` 返回值表示"主动丢弃事件"（静默期内/云端无记录/原生陈旧），Java 侧 `scheduleRetry` 收到 `"ok"` 立即停止重试。
- 🌐 **Bug 2 修复：跨设备 10 秒同步**：用户反映"另一台设备 30+ 秒才同步到任务变更"。本版本新增 `DAL.fetchRunningDelta` + `mergeRunningDelta`，配合 activeSync 周期 30s → 10s，**跨设备开始/取消任务在 10 秒内同步**，不再依赖 watch 推送的健壮性。
- 📑 **复合索引**：云函数 `tbMutation` 首次调用时自动创建 `idx_openid_updateTime` 复合索引，确保 `_updateTime` 范围查询性能。
<p class="log-note">📌 业务影响：**"结束任务 1 秒后任务复活"**与**"跨设备同步延迟 30 秒"**两个核心 bug 一次性修复。所有 v9.0.5+ 历史上"任务复活/不消失"的症状均由 Bug 1 根因导致；v8.x ~ v9.3.1 跨设备同步依赖 watch 推送，watch 断开期间完全失同步，现在 activeSync 10 秒兜底。</p>

## v9.3.1 (2026-06-10)

<h4>悬浮窗架构重构：原生 Service 成为定时器唯一事实来源</h4>
- 🏗️ **根本性架构改造**：悬浮窗定时器状态以原生 `FloatingTimerService` 为唯一事实来源（Single Source of Truth），WebView 仅作镜像。修复长时间运行后"任务消失 / 计时被吞"问题。
- 💾 **磁盘持久化**：Service 每 5 秒刷盘一次，被系统杀死后重启可完整恢复所有 timer 状态。进程死亡不再丢数据。
- 🔄 **拉模型取代 Push**：新增 `getAllActiveFloatingTimers`、`getTimerElapsedByName`、`getAllPendingFloatingTimerEvents` 三个 JS 拉取接口，取代不可靠的广播+SharedPreferences push。
- ✅ **事件 ACK 机制**：JS 处理完事件后通过 `ackFloatingTimerEvent` 回传确认，原生层才清理该事件，TTL 从 60 秒延长到 30 分钟。
- 🔁 **重试队列**：`scheduleRetry` 替代固定 500ms 延迟，最多重试 15 次（3 秒），配合 JS 端"waiting/applied"返回值。
- 🛡️ **同名 timer 保护**：`startTask` 启动前先查原生是否有同名 timer 残留，若有则复用已计时的时长，**绝不 reset**。修复"30 分钟被静默丢弃"的核心 bug。
- 🧠 **多源状态恢复**：`__onFloatingTimerAction` 找不到 `runningTask` 时主动从原生 Service → 云端 两级拉回，不再静默 return。
- 🎯 **多进程游戏识别**：`isInAssociatedApp` 兼容 `com.netease.idv:core` 类子进程名，修复《第五人格》等多进程游戏点击悬浮窗走错分支的问题。
- ⏱️ **权威时长**：`stopTask` / `cancelTask` 优先采用原生 Service 时长，避免 JS 时钟漂移 / WebView 暂停期间时长不准。
<p class="log-note">📌 业务影响：游戏类任务 30 分钟后回到 TimeBank，**任务正常显示已计时状态**，可正常结束；"开始"按钮不再误重置悬浮窗、丢弃已计时的时长。</p>

## v9.3.0 (2026-06-10)

<h4>同步链路幂等修复</h4>
- ✅ **云函数 tbMutation 幂等化**：`stopTask / deleteTask / updateTransaction / deleteTransaction` 在云端记录不存在时不再返回 1003 错误，改返回 410（幂等），客户端视为成功。失败队列不再堆积"数据不存在"条目。
- 🔇 **1003 业务错误静默化**：`callMutation` 中 1003 仍记录失败、仍触发回滚，但**不再弹 toast 打扰用户**（作为云函数幂等化的兜底防护）。
- 📝 **失败队列错误体可读化**：`MutationFailureHandler.recordFailure` 错误序列化增加 stack/JSON.stringify 兜底，杜绝 `[object Object]`，调试更高效。
- 🛡️ **兼容旧数据**：升级前已有的 1003 失败记录仍会保留；升级后新增的失败记录走新路径。
<p class="log-note">📌 业务影响：用户不会再看到"失败队列 5"红标 + "❌ 数据不存在"弹窗的组合；调试日志可读性大幅提升。</p>

## v9.2.3 (2026-06-10)

<h4>冷启动不加载数据修复 + 监听状态显示器优化</h4>
- ✅ **冷启动不加载数据修复**：安卓端冷启动后任务/交易列表立即显示，不再出现"已登录+已同步"但无数据；不再需要"关闭重开"作为临时解决方案。
- ✅ `DAL.init()` 增加 2 次重试（200/600ms 退避），冷启动 SDK 首次握手失败不再误判"无数据"。
- ✅ `handlePostLoginDataInit` 移除 `if (hasData)` gate，始终走完整数据加载链（`loadAll + subscribeAll + updateAllUI + startActiveSync`）。
- 📊 **监听状态显示器升级 5 态**：拆分🟢"已同步"和🟡"已连接"两态——Watch 建立后显示"已连接"，数据加载完成才显示"已同步"，彻底告别"已同步但列表为空"的尴尬。
- 🔄 **保活中显示重连倒计时**：指数退避期间状态条显示"保活中 3/8 · 12s 后重试"，让用户清楚知道"系统正在努力"。
- 💚 **自愈探针成功后补偿同步**：断网期间云端产生的新数据不再丢失——探针恢复后立即调用 `reconcileCloudAfterWatch` 拉取 delta。
- 🔍 **诊断面板倒计时实时刷新**：打开诊断弹窗后，自愈倒计时每秒自动更新，不再是"死数字"。
- 🚪 **登出重置降级状态**：退出登录时清零 `__watchDegradeStatus`，避免再次登录时残留旧 paused 状态导致自愈探针误启动。
- 🎨 **状态点过渡动画**：🟢↔🟡↔🔴 切换 0.5s 渐变动画 + 首次连接 scale 动效，视觉反馈更自然。
- ⚡ **UI 更新防抖**：`updateWatchStatusUI` 100ms 防抖，避免 15+ 高频触发点同时重排 DOM。
- 🔄 **右侧图标替换为"重启"**：移除无功能的 🔧 "重置 Watch" 和 🔄 "手动同步"两个旧按钮，替换为单一 🔄 "重启"按钮——点击后调用 `Android.restartApp()` 桥接，**彻底关闭进程并重新启动应用**（用户看到完整的"关闭→打开"周期，比"重置 Watch"更彻底）。
- 📱 **Android 桥接新增 `restartApp()`**：<a href="file:///d:/TimeBank/android_project/app/src/main/java/com/jianglicheng/timebank/WebAppInterface.java">WebAppInterface.java</a> 新增 `@JavascriptInterface restartApp()`，通过 `FLAG_ACTIVITY_CLEAR_TASK + startActivity + finishAffinity + killProcess` 实现真正的"应用重启"。
<p class="log-note">📌 用户体验改善：监听状态显示更准确、更可读、更及时反馈同步进度；冷启动+断网恢复双场景均无数据丢失。</p>

## v9.2.2 (2026-06-09)

<h4>Watch 生命周期修复</h4>
- ✅ 页面关闭/刷新时主动清理 Watch 连接，消除 "no realtime listener found" 僵尸推送
- ✅ Watchdog 补偿同步改为重建完成后再执行，避免时序竞态
- ✅ 重建后心跳时间戳重置，给新连接完整 60 秒窗口，避免连续超时循环

## v9.2.1 (2026-06-09)

<h4>PWA 实时性问题彻底修复</h4>
- ✅ 启动并完成第一个任务不再报 "isImportMode is not defined" 错误
- ✅ 5 分钟连续操作，监控状态指示器长期保持 🟢（不再每分钟变红重建）
- ✅ 启动/停止任务不再被误判为"来自其他设备"，任务数据不重复
- ✅ 控制台错误数从 700+ 降到 < 20（之前的 ReferenceError + Watch 雪崩都消失了）
- ✅ 重复代码清理：3 处 "completionCount 修复" 统一为一个工具函数
<p class="log-note">📌 本版本是 v9.0.12 工作的延续。原 v9.0.12 版本号废弃，实际工作以 v9.2.1 版本号发布。</p>

## v9.2.0 (2026-06-09)

**[UI + 内务] 使用偏好独立化 + 报告页 AI 伙伴「时光」合并 + 推送自动化**：v9.2.0 是一个"使用偏好独立化 + 工程内务自动化"版本，3 个改造互相配合：
- 🪄 **改造 A：报告页 AI 伙伴「时光」+ AI 洞察报告 合并**：把"AI 伙伴"和"AI 洞察报告"两张卡片合并成一张「AI伙伴 · 时光」卡片。**默认显示「时光」今日问候**（点击进聊天），点击右上角"▼ AI 洞察报告"展开报告工具区（周期/模型选择 + 生成报告 + AI 记忆管理）。收起后只剩问候区，简洁不打扰。合并后的卡片自动出现在「设置 → 自定义报告卡片」中，**默认排在报告页最末位**。
- 📂 **改造 B：分类折叠状态改为每端独立**：之前收起/展开分类操作会立即同步到所有设备——这导致手机和平板互相"打架"。本版本改为**每端独立**（参考"分类栏顺序"模式），使用 localStorage 持久化本端偏好，与云端解耦。**首次升级自动迁移**：从云端取一次初始值，之后完全独立。
- 🤖 **改造 C：版本号位置从 11 减为 9 + 推送自动化**：之前 11 处版本号易遗漏。删除 2 处装饰性重复（启动日志注释 + AGENTS.md 当前版本号），**AGENTS.md 改用占位符 + 推送前自动注入**。以后只需改 `app-1.js` 一处，`pre-push-check.ps1` 自动同步到 AGENTS.md。
- 🛡️ **完全兼容旧配置**：如果你已经手动调整过卡片顺序，本次升级会自动把新卡片追加到列表末尾，不会打乱你的现有排序。云端 AI 服务、报告生成逻辑、AI 认知记忆、聊天浮层 100% 保留——只是把两个 UI 入口合并到一张卡片里。
**用户可见改善**：报告页从 6 张卡片精简为 5 张；「时光」问候消息与 AI 工具区合一，视觉更连贯；多端折叠状态独立，不再互相覆盖；推送版本号永不遗漏。

## v9.1.0 (2026-06-08)

**[架构] 纯云端架构：dailyChanges + 余额 双云端权威**：v9.1.0 是一个大版本，把"本地业务数据"全部迁到云端，杜绝多设备数据漂移。共 3 个互相配合的改造：
- ☁️ **改造 A：启动数据流统一为 `DAL.loadAll` 唯一入口**：之前启动有 2 条路径（本地缓存秒开 + 云端全量同步），容易产生"本地旧数据覆盖云端新数据"的诡异 bug。本版本统一为单一入口——启动后只能从云端拉取，不再有"秒开但数据陈旧"或"秒开但被云端回滚"的二选一难题。
- 📅 **改造 B：日数据（dailyChanges）云端权威化**：之前的"今日获得/消费"数据是各设备自己从交易流累加的——如果某台设备错过一笔交易，就会显示不一样的数。本版本改为**云端 tb_daily 表原子维护**，所有设备只能读取不能写入。
- 💰 **改造 C：余额云端权威化**：之前余额是各设备本地重算的。本版本改为**信任云端 tb_profile.cachedBalance**，本地不再重算。设置页新增"重算余额"按钮——点击后云端原子扫描所有交易、重算并写回。
**用户可见改善**：彻底消除"多设备余额诡异不一致""今日数据不同步"等历史遗留问题。

## v9.0.11 (2026-06-08)

**[修复] PWA 端控制台 bug 反馈修复 + Watch 雪崩治理**：本次是一次"机制层修复"——把多个互相叠加的脆弱性一次性拆解。共 6 类问题：
- 🐛 **真 Bug：`currentUid is not defined`**：`DAL.fetchDelta` 引用了未声明的变量，导致第一次增量同步必抛 `ReferenceError`。这是雪崩的第一块多米诺骨牌。修复：在函数顶部显式 `const currentUid = await this.getCurrentUid()`。
- ☁️ **SDK 加载失败连环报错**：本地 `cloudbase.v2.bundle.js` 加载 `ERR_CONNECTION_RESET`，CDN 兜底也失败，旧版每 200ms 重试 20 次打 5 行错误。修复：引入 `whenCloudBaseReady()` Promise，首次失败只打一行日志；`waitForCloudBase` 扩到 30s；`refreshLoginState` 改用 await。
- 🐕 **Watch 60s 雪崩**：`onError` 把 `watchLastEventTime=0`，`onChange` 又不刷新心跳，60s 后 watchdog 误判触发重建 + 补偿同步，补偿同步因 #1 失败又触发重建，**5 次循环产生 700+ 行日志**。修复：watchdog 限频 1h 6 次 + 60s 探针接管；`unsubscribeAll` 真正等 ws ACK（800ms）；5 处 `onChange` 恢复心跳刷新（v8.2.17 设计的语义修正）；补偿同步延后到 8s（给重建留窗口）。
- 📊 **completionCount 反复 +1 修复**：三处"修复"循环只改内存，`DAL.saveTask` 和云函数 `tbMutation.saveTask` 的 `taskData` 都不写 `completionCount` 字段——下次 `loadAll` 又读到旧值，循环报警。修复：客户端 `DAL.saveTask` taskData 增加 `completionCount` 字段；云函数 `tbMutation.saveTask` 同步加字段；三处"修复"循环改为"修 + 写回云端"。
- 🔘 **按钮 ID 错误**：`setupTaskModalEventListeners` 绑定了 `#registerButton` 和 `#loginButton`，但 index.html 实际是 `#startSyncButton` / `#emailLoginBtn` / `#emailRegisterBtn`，且该函数是**死代码**——没人调。修复：改用真实 ID；`setAuthLoading` 用 null-safe getElementById；DOMContentLoaded 时激活 `setupTaskModalEventListeners`。
- 🤖 **AI 服务每 3 秒抛"CloudBase 尚未初始化"**：`app-reports.js:8171` setInterval 3 秒一报。修复：先 `await whenCloudBaseReady(3000)` + try/catch；setInterval 间隔 3s → 30s。
**用户可见改善**：启动后 5 分钟内控制台错误行数从 **700+** 降到 **< 20**；5 个 taskId 反复报 completionCount 不一致→首次自动修复后不再出现；watch 不再 60s 雪崩；邮箱登录按钮可点击。

## v9.0.10 (2026-06-05)

**[修复] Watch 报错刷屏 + 用户感知强化 + 紧急热修复**：从"机制修复 + 主动恢复"双管齐下，Watch 不再无声降级。
- 💚 **修复 Watch 报错刷屏（根因）**：之前空闲 30 秒 SDK 内部 WebSocket 会自动断开，控制台大量 `pong timed out` 报错。新版本每 20 秒主动产生一次极轻量网络流量，让 SDK 不会进入空闲超时。
- 🛠️ **修复优先于降级**：连续重试上限从 3 次提升到 8 次，给修复更多机会，不轻易降级。
- 🔄 **自愈探针——不等用户**：Watch 进入"已暂停"状态后，后台自愈探针每 60 秒自动尝试一次恢复，网络恢复后无需任何操作即可自动重建。
- 📊 **监听状态显示器 4 状态**：复用原有的"最近任务"标题旁状态指示器——🟢已同步 / 🟡保活中 n/8 / 🔴已暂停 Xs（倒计时实时刷新）/ ⚫未登录。点击弹出诊断面板。顶部不再有横条。
- 🔍 **诊断面板（点击监听状态）**：显示失败次数、失败原因、自愈探针状态、最后心跳时间等内部状态细节。
- 🔧 **暂停时一键重置**：监听状态显示器右侧的按钮在暂停时会自动从 🔄（手动同步）切换为 🔧（重置 Watch），用同样的小图标样式，不破坏原有外观。
- 🛡️ **修 Bug：戒除习惯 weekly 崩溃**：之前传 null/无效时间参数会抛 `TypeError: baseDate.getDay is not a function`。新增 `__normalizeDate` 工具，无效输入返回 null 不崩溃。
- 🛡️ **修 Bug：任务模态框事件 null 崩溃**：之前删除某个元素 id 后启动会抛 `Cannot read properties of null (reading 'addEventListener')`。新增 `__safeBind`/`__safeBindAll` 工具，缺失仅警告不崩溃。
- 🔥 **热修复：v9.0.10 第一版 SyntaxError**：如果你在 v9.0.10 第一版安装后看到"页面空白/卡住"，那是 v9.0.10 第一版有两个 JS 语法错误（变量重复声明 + 函数重复定义），导致整个脚本加载失败。本热修复已修复——App 可正常使用。
- 🛡️ **热修复：后台同步不再弹"数据导入中"卡住**：之前 App 启动时如果检测到本地有数据但云端为空，会自动调用导入流程并弹出"数据导入中"模态框；如果云端 hang 住模态框会卡死无法关闭。现在后台同步改为静默模式（仅日志+通知），用户主动点击"导入数据"按钮时仍显示模态框；同时模态框增加"取消"按钮作为兜底，万一卡住可手动关闭。
- 🛡️ **热修复：启动瞬间 5 个 watch 抢 WebSocket 全部失败**：之前 v9.0.10 的修复解决了"空闲 30s 自动断开"问题，但启动瞬间 5 个 watch 在 <100ms 内同时抢同一个还没就绪的 WebSocket，导致 5 个 watch 全部抛 `wsclient.send timedout` 错误。本热修复做了三件事：①建 watch 之前先做一次预热查询 + 200ms 延迟，让 WebSocket 完成握手；②5 个 watch 之间各加 200ms 错峰间隔；③心跳保活首次 tick 改为 1s 后立即触发（不等 20s）。预期 watch 建立成功率从"几乎 0"提升到"接近 100%"。
修复后，**Watch 错误频率从每 30 秒一次降至接近 0**，且 Watch 出问题时你随时能看见、能主动干预、能查看详情。

## v9.0.8 (2026-06-04)

**[修复] 分类颜色/折叠状态丢失问题**：修复网页端任务标签颜色丢失、折叠状态异常的 bug，根因是云端同步时错误地使用了数据库保护格式导致数据损坏。
- 🎨 **修复分类颜色丢失**：之前网页端修改分类颜色后，云端存储的是数据库保护格式（如 `{fieldName, operands, operator}`）而非实际的颜色值，导致刷新后颜色全部丢失。本版本修复了同步逻辑，颜色数据现在正确存储。
- 📂 **修复折叠状态异常**：与分类颜色同根因，折叠状态（哪些分类是收起/展开的）也使用了错误的存储格式，导致状态无法持久化。已一并修复。
- 🔄 **自动修复已损坏的云端数据**：如果你的云端数据已经被错误格式污染，App 加载时会自动识别并提取原始值恢复，无需手动操作。
- 🛡️ **防止未来再次损坏**：移除了同步代码中多余的数据库格式包装，云端直接存储原始数组格式，与数据库更新机制配合更可靠。
修复后，**分类颜色和折叠状态将正确持久化到云端**，跨设备同步也不再丢失。

## v9.0.7 (2026-06-04)

**[修复] 习惯连胜重算与奖励发放更可靠**：彻底修复 v9.0.1 之后才暴露的"连胜突然清零"bug；新增"修复习惯连胜"按钮，可一键恢复被错误清零的连胜数据。
- 🐛 **修复"连胜突然清零"问题**：之前在某些启动场景下（App 走本地缓存秒开、后台同步尚未完成时）点击完成习惯任务，会导致连胜从 14 天突然变成 1 天——即使你已连续完成 14 天。本版本彻底修复了这个隐性 bug，连胜数据将准确反映你的实际完成情况。
- 🔄 **习惯系统数据源统一**：之前连胜计算依赖一个"交易索引"（用于性能优化），但该索引在某些启动路径下为空，导致计算结果错误。本版本改为**始终从交易记录读取**，杜绝数据漂移。
- 🎁 **习惯奖励发放更准确**：之前"连胜是否达标"和"是否发放奖励"由两次独立的判断组成，两次判断之间可能因异步操作导致数据漂移。本版本将两次判断合并为**一次原子操作**，确保奖励发放与连胜状态完全一致。
- 🧹 **索引清理更彻底**：之前"添加交易"等操作失败时，会清理交易数组但漏掉交易索引，残留数据导致后续计算错误。本版本在 3 类操作（添加/编辑/删除交易）的失败回滚中**同步清理索引**，彻底杜绝残留。
- 🛠️ **设置页新增"修复习惯连胜"按钮**：如果你的某些习惯任务连胜数据看起来不对（特别是 v9.0.1 ~ v9.0.6 期间被错误清零的任务），现在可以在设置页手动触发"修复"——系统会重新扫描交易记录，算出正确的连胜并写回云端。**建议每个受影响用户都点一次**。
本次更新彻底重构了习惯系统，**所有失败的操作都有明确的反馈与回滚**，连胜数据完全由交易历史决定，不会因为任何 bug 丢失你的真实努力。

## v9.0.5 (2026-06-03)

**[修复] 任务复活数据损坏 + 数据操作更可靠**：完善 v9.0.0 引入的 onRollback（回滚）机制，修复"任务瞬间复活后数据被破坏"的核心 bug；同时为更多操作加上"失败自动回滚"保护。
- 🛡️ **修复"任务复活数据损坏"**：之前在安卓端结束一个计时任务时，云端如果报错"任务不存在"（你可能在另一台设备刚结束过），任务会在界面上"瞬间复活"——但这次复活的任务数据是损坏的（之前保存的是任务 ID 字符串，不是任务内容）。本版本修正了回滚快照，复活的任务保留完整的原始数据（计时、暂停历史、累计时间等），不会因为"回滚"而损坏。
- 🔄 **4 类操作新增"失败自动回滚"**：编辑交易、删除交易、编辑任务、删除任务——这 4 类操作现在失败时也会自动回滚本地界面（撤销乐观更新），不再"瞬变瞬回"。之前只有"添加交易"和"停止任务"有回滚保护。
- 🧹 **自动同步设置字段更可靠**：之前分类颜色、折叠状态、报告视图等设置的"自动云端同步"机制，在某些边界情况下会漏掉某些类型的修改（比如 `delete` 操作）。本版本补全了 Proxy 拦截器，**任何**修改（包括删除属性）都会触发云端同步。
- 🛠️ **失败通知不再重复打扰**：之前多次失败时可能弹窗通知好几次。本版本用"已通知 ID 集合"避免重复弹窗，且从集合中正确清理已处理的失败项，防止长会话后内存占用持续增长。
- 🔧 **清理冗余字段**：移除"重算余额"操作中的一个云端不再使用的标识字段——节省云端存储，避免误以为是"重要数据"但其实已经无效。
修复后，**所有失败的操作都会有明确的反馈与回滚**，不会再出现"任务复活但数据坏了"或"修改了但没存上"等诡异现象。v9.0.5 是一次彻底的可靠性增强——本次更新也是为下一个大版本（v9.1.0 复合操作原子性）打基础。

## v9.0.4 (2026-06-02)

**[架构] saveData 重构 + Proxy 自动云端同步**：彻底拆分"本地缓存保存"与"云端同步"两件事，用 Proxy 拦截机制让 profile 字段的修改自动同步到云端。
- 🪄 **Proxy 自动云端同步**：分类颜色、折叠状态、报告视图状态这三个 profile 字段，现在通过 JavaScript Proxy 拦截"修改"操作，**自动云端同步**。无需任何手动调用——你设置分类颜色，300ms 后自动同步到云端；你切换报告页时间范围，自动保存。
- 🧹 **清理 clientId 字段**：v9.0.0 后云函数不再使用 clientId 区分设备，但客户端还在向 mutation data 注入它、云函数还在写入数据库。本版本彻底清理——节省云端存储空间、消除"数据已无意义但仍占用"的冗余。
- 🔧 **profile 写入自动扩展**：之前云端用 9 个写死 key 决定哪些 profile 字段需要"嵌套保护"（避免覆盖整个子对象）。现在改为自动判断"值是普通对象 → 嵌套保护"，新增 profile 子对象（如 aiSettings）无需改云函数即可生效。
- 🔒 **更安全的类型判断**：自动遍历时排除 null、数组、Date 对象，避免误包装破坏数据结构。
- 🔀 **本地缓存与云端同步解耦**：拆分 `saveLocalCache()`（仅本地）和 `DAL.saveProfile()`（云端精确同步），不再耦合。业务层 56 处调用已全部迁移到 `saveLocalCache()`，消除"全量字段模糊保存"的性能浪费。
本次升级是底层架构优化，**用户界面和操作流程完全无感知**，但云端同步更及时、更精确，分类颜色等设置跨设备也能立即生效。

## v9.0.2 (2026-06-02)

**[修复] 数据失败回滚 + 失败队列**：完善 v9.0.0 引入的"乐观更新 + 云函数写入"模式，修复"安卓端'连接中'时操作 1 秒后退回"bug。
- 🛡️ **onRollback 机制**：完成交易/任务/Profile 等操作失败时，UI 自动回滚到修改前状态（移除交易、恢复余额、恢复 running 等），不再"瞬变瞬回"。
- 📋 **失败队列**：设置页新增"📋 失败队列"按钮，可查看历史失败记录（最多 50 条），单条"重新执行"或"删除记录"操作。
- 🔔 **实时通知**：失败队列按钮右侧红色 badge 角标（30 秒自动刷新），失败时立即弹窗告知原因（业务异常/数据冲突/网络/限流等）。
- 🏷️ **错误码标准化**：云函数与客户端错误码统一为 0/410/400/401/1001-1004/429/500/503 体系。业务错误（如余额不足）不再入重试队列，节省 QPS。
- 🛠️ **静默数据丢失修复**：mutationQueue 重试 10 次后不再静默丢弃，而是记录到失败队列 + 通知用户。
修复后用户不会再遇到"显示已计入，1 秒后回退"的现象，所有失败都有明确反馈与可恢复路径。

## v9.0.1 (2026-06-02)

**[架构清理] v9.0.0 同步架构兼容性修复**：清理 v9.0.0 重构后的残留代码，确保客户端严格遵守"服务端权威写入"哲学。
- 🧹 **移除 v6.4.x 冲突对话框死代码**（~470 行）：forceCloudSync/forceLocalToCloud/showMultiDeviceConflictDialog/resolveConflict* 等函数。其中 forceLocalToCloud 内部引用了 v7.0.0 迁移到 CloudBase 后已不存在的 LeanCloud 全局（AV.User/AV.Query/AV.Object/AV.ACL），触发时会 ReferenceError 崩溃。
- 🔧 **DAL.recalculateBalance 改为云函数调用**：原实现直接 `db.collection().update({ cachedBalance })`，绕过云函数串行化与 `_.inc()` 原子性保证。改为 `callFunction('tbMutation', { action: 'recalculateBalance' })`，与 v9.0.0 服务端权威写入架构一致。
- 🧹 **移除 isSaving 标志及检查**：v9.0.0 后客户端不再直接写 DB，isSaving "防并发保存"已无意义。同步移除 app-auth.js 中 triggerSync 和 v7.24.1 自愈同步中的相关检查。
- 🧹 **移除客户端直接删 DB 逻辑**：loadAllTasks/loadAllTransactions 中遇到重复时不再 `db.collection().doc().remove()`，重复检测由云函数 addTransaction/saveTask 的幂等检查保证。
- 🧹 **移除死代码**：isSyncing 标志、saveQueue 队列、USER_OPERATION_PROTECTION_MS 常量、误导性 v8.2.17 注释。
预计净减少约 480 行代码，提升架构一致性并消除潜在崩溃点。

## v9.0.0 (2026-05-31)

**[架构重构] 服务端权威写入**：全面重构数据同步架构，所有数据变更通过云函数 tbMutation 统一执行，客户端不再直接写入数据库。新增 callMutation 统一变更入口和离线变更队列；移除 pendingRegistry 回声识别机制（不再需要）；移除跨设备 clientId 感知合并（云函数权威仲裁）；移除陈旧端写入门禁和全局写锁（云函数天然互斥）；余额由云函数原子更新，消除双倍计算和漂移问题；Watch 处理逻辑统一简化。预计减少约 800 行防御性代码。

## v8.20 (2026-05-07)

<h4>v8.20.2 分类栏独立控制任务显示数量</h4>

## v8.2 (2026-05-30)

<h4>同步 Android 项目到根目录</h4>

## v8.1 (2026-05-05)

<h4>AI伙伴时光：每日关怀、长期记忆、聊天浮层、时段分布修复、CLI自动部署</h4>

## v8.0 (2026-05-05)

<h4>v8.0.0 AI 洞察报告（云端 DeepSeek 方案）</h4>

## v7.40 (2026-05-03)

<h4>优化认识报告系统引导 - 修复气泡溢出和卡片展开定位问题</h4>

## v7.39 (2026-05-02)

<h4>修复 continuous_target 习惯奖励不发放；修复补录弹窗异常时不关闭</h4>

## v7.38 (2026-04-20)

<h4>pendingRegistry 确定性本地写入追踪替代时间窗口去重</h4>

## v7.37 (2026-04-20)

<h4>[v7.37.4] 修复达标任务习惯连胜计算：continuous_target类型交易标记advancement异常</h4>

## v7.36 (2026-04-14)

<h4>修复continuous_target习惯判定逻辑，支持targetCountInPeriod>1的场景</h4>

## v7.35 (2026-04-09)

<h4>v7.35.2 手动同步与上传云端可靠性修复</h4>

## v7.34 (2026-04-08)

<h4>v7.34.0 数据同步区域间距统一</h4>

## v7.33 (2026-04-08)

<h4>监听与同步机制修复 - DAL.stopTask重试 + stopTask断连补偿同步</h4>

## v7.31 (2026-04-05)

<h4>极大简化云函数机制 + 修复数组顺序问题</h4>

## v7.30 (2026-04-03)

<h4>hotfix 修复 v7.30.6 函数名错误导致的余额计算问题</h4>

## v7.29 (2026-03-31)

<h4>云同步竞态修复: 任务结束操作添加完整异步等待</h4>

## v7.28 (2026-03-30)

<h4>(v7.28.1): stopTask 竞态修复 + 纯色深色主题屏幕时间卡片亮度统一</h4>

## v7.25 (2026-03-27)

<h4>同步修复、导入提速、备注可见、色板优化</h4>

## v7.24 (2026-03-06)

<h4>v7.24.2 - 代码优化与项目精简</h4>

## v7.23 (2026-03-02)

<h4>(v7.23.0): 任务表单布局优化 - 类型/分类同行、分类combo-box、备注自适应、高度对齐、z-index修复</h4>

## v7.22 (2026-03-01)

<h4>(v7.22.0): 任务卡片恢复原样并更新日志</h4>

## v7.21 (2026-03-01)

<h4>修复习惯戒除奖励统计逻辑</h4>

## v7.20 (2026-02-26)

<h4>更新版本号至 v7.20.2</h4>

## v7.19 (2026-02-22)

<h4>docs(release): expand v7.19.0 user log and normalize comment version tags</h4>

## v7.18 (2026-02-15)

<h4>(v7.18.5): 悬浮窗点击跳转修复 + 拖拽边界约束</h4>

## v7.17 (2026-02-12)

<h4>任务展开标签重构与云端调用优化</h4>

## v7.16 (2026-02-12)

<h4>云端调用优化与任务展开重构</h4>

## v7.15 (2026-02-09)

<h4>(v7.15.4): 数据同步审计修复 - 余额undone过滤+云端去重同步+屏幕时间/睡眠守卫+休眠恢复串联+导入关闭watch+删除中间文件</h4>

## v7.14 (2026-02-07)

<h4>Tab indicator animation, widget permission management, glass mode fixes</h4>

## v7.13 (2026-02-05)

<h4>hotfix: v7.13.3 - 修复睡眠撤销与重算逻辑（recalculateDailyStats + 撤销时强制重算）</h4>

## v7.11 (2026-02-03)

<h4>报告视图持久化与趋势弹窗优化</h4>

## v7.10 (2026-02-01)

<h4>新手引导系统完善 - 帮助中心/示例任务引导/数据隔离/跳过提示</h4>

## v7.9 (2026-01-31)

<h4>bump version v7.9.12</h4>

## v7.8 (2026-01-24)

<h4>每日启动报告优化与通知设置持久化修复</h4>

## v7.6 (2026-01-21)

<h4>睡眠详情与设置弹窗</h4>

## v7.5 (2026-01-21)

<h4>睡眠简报与报告</h4>

## v7.4 (2026-01-21)

<h4>交易记录显示优化 - 颜色代替文字</h4>

## v7.3 (2026-01-18)

<h4>均衡模式持久化修复 - 改用独立本地存储</h4>

## v7.2 (2026-01-18)

<h4>多设备同步增强 - 设备名称显示/编辑、屏幕时间分类云端统一、主题色按设备同步、饼图/趋势图鼠标交互修复</h4>

## v7.1 (2026-01-17)

<h4>修复预置规则兼容性 - 移除手动设置 _openid</h4>

## v7.0 (2026-01-16)

<h4>任务编辑同步到云端, 归档v7.0.0日志</h4>

## v6.6 (2026-01-16)

<h4>移除不必要的 clientId，v2 SDK 只需 env 和 region</h4>

## v6.5 (2026-01-15)

<h4>丰富示例数据</h4>

## v6.4 (2026-01-07)

<h4>同步机制修复</h4>

## v6.0 (2026-01-16)

<h4>修复更新日志 v6.0.1 处的容器嵌套问题</h4>

## v5.5 (2025-12-23)

<h4>手动检测补录、屏幕时间详情Top5、趋势图分类全显示、Android导出修复、云同步冲突修复</h4>

## v5.2 (2025-12-22)

<h4>屏幕时间管理功能完善</h4>

## v5.1 (2025-12-21)

<h4>为时间流图、时间仪表盘增加了长按弹窗</h4>

## v5.0 (2025-12-20)

<h4>修复页面过度滚动、日历长按冲突，新增任务分类折叠功能</h4>

## v4.12 (2025-12-19)

<h4>全面细节优化</h4>

## v4.11 (2025-12-19)

<h4>release v4.11.0 with universal floating timer and menu fix</h4>

## v4.10 (2025-12-18)

<h4>release v4.10.0 with smart app launcher and UI polish</h4>

## v4.9 (2025-12-13)

<h4>Self-Healing Sync Engine (Retry Guard, Auto-Reconnect, Stale Lock Fix)</h4>

## v4.8 (2025-12-13)

<h4>Fix Sync Deadlock, Smart State Merge, and Optimistic Locking</h4>

## v4.7 (2025-12-05)

<h4>Update to v4.7.1: 修复达标任务自动取消的问题</h4>

## v4.6 (2025-12-04)

<h4>修复悬浮窗多任务冲突，优化趋势图布局，完善后台保活机制</h4>

## v4.5 (2025-11-28)

<h4>(PWA): Update Service Worker cache version to v4.5.9 to force cache clear.</h4>

## v4.4 (2025-11-06)

<h4>修复 v4.4.0 启动语法错误</h4>

## v4.3 (2025-11-08)

<h4>添加 LiveQuery 守卫修复竞态条件</h4>

## v4.2 (2025-11-02)

<h4>补充 v1.0-v3.0 历史日志</h4>

## v4.1 (2025-11-01)

<h4>更新：支持点击余额卡片及修复习惯UI</h4>

## v4.0 (2025-11-01)

<h4>更新：修复每日N>1习惯卡片UI Bug</h4>

## v3.19 (2025-10-31)

<h4>新增限时系统与提醒联动</h4>

## v3.18 (2025-10-28)

<h4>习惯任务新增周期内达标次数</h4>

## v3.17 (2025-10-28)

<h4>修复循环提醒时区漂移Bug</h4>

## v3.9 (2025-10-18)

<h4></h4>

## v3.8 (2025-10-17)

<h4></h4>

## v3.7 (2025-10-17)

<h4></h4>

## v3.6 (2025-10-16)

<h4>[修复] 修复了“深度分析”模块因无法识别旧数据格式而导致的计算错误（如平均值、占比显示为0）。现在该功能已完全兼容新旧两种数据格式。[新功能] 新增数据迁移功能。在“设置”中执行“导出数据”操作时，应用会自动将所有旧格式的交易记录无缝转换为新版标准格式。这有助于您逐步统一和净化历史数据。</h4>

## v3.5 (2025-10-16)

<h4></h4>

## v3.4 (2025-10-16)

<h4>版本回退</h4>

## v3.2 (2025-10-16)

<h4></h4>

## v3.1 (2025-10-16)

<h4></h4>

## v3.0 (2025-10-15)

<h4></h4>

## v2.85 (2025-10-11)

<h4>内容更新</h4>

## v2.9 (2025-10-15)

<h4></h4>

## v2.8 (2025-10-04)

<h4>更新时间银行至 v2.8 逻辑</h4>

## v9.21.0 (2026-07-21)

### [Core] 推荐算法全面重构：W1-W4 统一 [0, 2] 范围

#### 背景

推荐算法的四个维度（W1 时段匹配、W2 习惯紧迫度、W3 最近使用、W4 提醒命中）原本各自独立设计，范围不一致（[0,1]、[0,2.5]、[0,1]、[0,2]），导致加权求和需要各自除以不同分母，弹窗展示不直观。本次重构将所有 W 子分量统一到 [0.1, 2] 或 [-2, 2] 范围，组合方式全部采用几何平均（任一弱 = 整体弱原则）。

#### W1 时段匹配：完全重构

旧实现只用一个"稳定性"复合分（含丰度、一致性、活跃天数），存在多个问题：环形均值在双峰分布时算出错误中间值；稳定性阈值 0.2 过严导致新任务走默认值；consistency 语义反转（高 CV = 集中分布反而得低分）。

新实现拆分为四个独立子分量，几何平均组合：
- **abundance**（丰度）：total=0→0.1，total=30→1.0，total=60→2.0，线性 + 最小值
- **activeDayRatio**（活跃天数比例）：activeDays=0→0.1，activeDays=15→1.0，activeDays=30→2.0，线性 + 最小值
- **regularity**（规律性）：48 桶直方图 CV 衍生，sigmoid 平滑过渡（消除分段跳变）
- **time_slot_match**（时段匹配）：高斯叠加（σ=4 桶 = 2 小时），解决双峰/多峰分布问题

W1 = ∜(abundance × activeDayRatio × regularity × time_slot_match)，[0.1, 2]

#### W2 习惯紧迫度：几何平均

旧实现：importance × cycleUrgency × targetPull 后乘以 2.5 封顶，范围 [0, 2.5]，不统一。

新实现：
- importance（重要性）：ln(1+streak)/ln(31) × 2，锚点 streak=0→0.1（最小值，避免几何平均归零），streak=7→1.0，streak=30→2.0
- cycleUrgency（周期紧迫度）：1-cos(p·π)，p=0→0，p=0.5→1，p=1→2（不变）
- targetPull（目标引力）：2×(1-0.5^r)，r=0→0，r=1→1.0，r≥5→2.0（封顶）

W2 = ∛(importance × cycleUrgency × targetPull)，[0, 2]

**关键 bug 修复**：旧代码 W2 入口条件 streak >= 1 || hour >= 20 让 streak=0 且 hour<20 的习惯任务跳过整个 W2 计算，导致 importance=0.1 永远不会被调用。改为永远进入 W2，依赖其他子分量做最终过滤。

#### W3 最近使用：几何平均

旧实现：fitScore × recencyScore，范围 [0, 1]，完美拟合=0（数值小），解释困难。

新实现：
- fit_pull（拟合引力）：48 桶数据 CV 衍生，完美拟合（todayCount === round(average)）= 1.0（中性），未做侧 1~2（拉回），超额侧 0~1（抑制）。均线以四舍五入纳入判断，average 本身不变。
- recency_score（新近性）：24h 线性衰减，0h→2.0（峰值），6h→1.5，24h→0。

W3 = √(fit_pull × recency_score)，[0, 2]

#### W4 提醒命中：双曲线衰减 [-2, 2]

旧实现：高斯曲线 2×exp(-x²/5202)，范围 (0, 2]，永远为非负，"远离提醒"仅趋近 0。

新实现：双曲线衰减 2 - 4|x|/(|x|+180)，范围 [-2, 2]，原有锚点（x=0→2.0 峰值，x=±60→1.0）保持不变。远离提醒的实际拉低 finalScore 而非中性。

#### 补录交易过滤

W1 和 W3 不再包含补录交易（手动补录 isBackdate=true 和自动检测补录 isAutoDetected=true 都标记 isBackdate=true）。推荐基于"用户自然行为"，补录是修正性数据。W2 streak 和 W4 提醒不受影响。

#### 持续类任务时间基准统一

旧实现：_aggregateHourHistograms 使用完成时间入桶，_build48BucketHist 使用反推的开始时间，W1 内部两个直方图对持续类任务使用不同时间基准。

新实现：两个函数都按"开始时间"入桶（持续类任务 amount 即为持续秒数，反推）。W1 内部一致。

#### Bug 修复

- _countActiveDays 中 	x.timestamp < cutoff 的字符串/数字比较失败导致返回历史所有天数（240+），改为统一转为数字再比较。同时修正 getMonth() 缺少 +1 导致 key 冲突。

#### 涉及文件

- Android 权威前端：js/app-1.js（核心算法重写）
- 同步到 PWA 副本（推送流程）
- uild.gradle versionCode 102 → 103

#### 收益

- W1-W4 范围全部统一，弹窗展示更直观
- 几何平均 + 最小值机制：符合"任一弱 = 整体弱"原则
- 双峰/多峰分布正确识别
- 远离提醒时间真正拉低推荐分数
- 新习惯（streak=0）和新任务不再被压制
