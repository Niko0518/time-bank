// [v9.11.0] 睡眠云端写入退避：防止网络异常时 saveProfile 堆积阻塞队列
// [v9.37.2] ★ 语义修正：窗口内的写入不再"直接丢弃"，改为「合并尾写」
//   旧行为：5s 内第二次调用直接跳过/return → 若"开始睡眠"恰好落在窗口内，
//     云端永远停在 isSleeping=false，平板端再也不会进入睡眠态
//     （这是跨设备睡眠失效的第二条诱因，第一条是 _.set() 包装体，详见 app-1.js 文件头）
//   新行为：窗口内记住"最新一次写入"，窗口结束时补发一次（latest-wins 且不丢状态）
const __sleepCloudSaveDebounce = {};
const __sleepCloudTailWrite = {};   // key -> { timer }

// 统一的退避+尾写入口（返回 true=已立即执行 / false=已排入尾写）
function __sleepCloudWrite(key, windowMs, writeFn) {
    const now = Date.now();
    const elapsed = now - (__sleepCloudSaveDebounce[key] || 0);
    const pending = __sleepCloudTailWrite[key];
    if (pending) { clearTimeout(pending.timer); __sleepCloudTailWrite[key] = null; }
    if (elapsed >= windowMs) {
        __sleepCloudSaveDebounce[key] = now;
        writeFn();
        return true;
    }
    const delay = windowMs - elapsed;
    __sleepCloudTailWrite[key] = {
        timer: setTimeout(() => {
            __sleepCloudTailWrite[key] = null;
            __sleepCloudSaveDebounce[key] = Date.now();
            try { writeFn(); } catch (e) { console.warn('[Sleep] 尾写失败:', e?.message || e); }
        }, delay)
    };
    console.log(`[Sleep] 云端写入合并：${key} 已排入尾写（${delay}ms 后发出，不丢弃）`);
    return false;
}

// 写入失败时清除退避标记，使下一次调用可立即重试（保留 v9.11.0 的 latest-wins 重试语义）
function __sleepCloudWriteFailed(key) {
    delete __sleepCloudSaveDebounce[key];
}

// [v7.32.0] 保存睡眠设置 - 参考屏幕时间系统重构
function saveSleepSettings() {
    // [v7.11.2] 详细调试日志
    console.log('[saveSleepSettings] 开始保存, enabled:', sleepSettings.enabled);
    
    // [v7.9.6] 添加更新时间戳（用于云端恢复时的时间比较）
    sleepSettings.lastUpdated = new Date().toISOString();
    
    const settingsJson = JSON.stringify(sleepSettings);
    
    // [v7.11.2] 优先使用 Android 原生存储（更可靠）
    if (typeof Android !== 'undefined' && Android.saveSleepSettingsNative) {
        try {
            Android.saveSleepSettingsNative(settingsJson);
            console.log('[saveSleepSettings] Android 原生存储成功');
        } catch (e) {
            console.error('[saveSleepSettings] Android 原生存储失败:', e);
        }
    }
    
    // 同时保存到 localStorage（作为备份和网页端兼容）
    try {
        localStorage.setItem('sleepSettings', settingsJson);
        console.log('[saveSleepSettings] localStorage 保存成功');
    } catch (e) {
        console.error('[saveSleepSettings] localStorage 保存失败:', e);
    }
    
    // [v7.9.6] 调试日志：检查云端同步条件
    console.log('[saveSleepSettings] 条件检查:', {
        isLoggedIn: isLoggedIn(),
        profileId: DAL.profileId,
        currentDeviceId,
        enabled: sleepSettings.enabled
    });
    
    // [v7.32.0] 同步到云端 Profile，按设备ID区分配置
    // 结构: deviceSleepSettings: { deviceId1: {...}, deviceId2: {...} }
    // [v9.42.x-sync] 修 E：sleepSettingsShared 改为「字段级合并」
    //   旧实现每次整对象 LWW，两端同改不同项时后写覆盖先写；
    //   现改为：写入时只下发相对基线的差异字段（点路径 update），读取时由 applySleepSettingsFromCloud 合并。
    if (isLoggedIn() && DAL.profileId && currentDeviceId) {
        const cloudSettings = __buildSleepCloudSettingsSnapshot();
        console.log('[saveSleepSettings] 准备保存到云端:', cloudSettings);

        // [v9.8.0] 双写：deviceSleepSettings.${currentDeviceId}（向后兼容老版本）+ sleepSettingsShared（v9.42 字段合并）
        const updateKey = `deviceSleepSettings.${currentDeviceId}`;
        // [v9.42.x-sync] 记录"本地待发送快照"：在写入落地前，Watch 回推的旧值不得覆盖本地未发送的修改
        sleepSettingsPendingSnapshot = __buildSleepCloudSettingsSnapshot();
        __sleepCloudWrite('sleepSettings', 5000, () => {
            // 差异必须在真正发出时计算：合并尾写窗口内用户可能又改了别的项
            const snapshot = __buildSleepCloudSettingsSnapshot();
            const changedKeys = Object.keys(__diffSleepSettingsForCloud(snapshot));
            if (changedKeys.length === 0) {
                sleepSettingsPendingSnapshot = null;   // 无待发送内容，解除读取侧保护
                console.log('[saveSleepSettings] 无字段变更，跳过云端写入');
                return;
            }
            const fields = {};
            for (const k of changedKeys) fields[`sleepSettingsShared.${k}`] = snapshot[k];
            fields['sleepSettingsShared.lastUpdated'] = sleepSettings.lastUpdated;

            const sharedPromise = (typeof DAL.saveProfileFields === 'function')
                ? DAL.saveProfileFields(fields)
                : DAL.saveProfile({ sleepSettingsShared: snapshot });   // 兜底：老构建仍可整体写
            sharedPromise
                .then(() => {
                    sleepSettingsCloudBaseline = snapshot;
                    if (sleepSettingsPendingSnapshot === snapshot) sleepSettingsPendingSnapshot = null;
                    console.log('[saveSleepSettings] 云端字段合并成功:', changedKeys.join(','));
                })
                .catch(e => {
                    console.error('[saveSleepSettings] 云端同步失败:', e.message, e);
                    if (sleepSettingsPendingSnapshot === snapshot) sleepSettingsPendingSnapshot = null;
                    // 失败后清除退避标记，下次可立即重试（latest-wins 不依赖历史版本）
                    __sleepCloudWriteFailed('sleepSettings');
                    // 云函数未部署/不支持 saveProfileMerge 时回退整对象写（保持旧行为，设置不至于完全不同步）
                    DAL.saveProfile({ sleepSettingsShared: snapshot })
                        .then(() => { sleepSettingsCloudBaseline = snapshot; })
                        .catch(() => { /* 队列已负责重试 */ });
                });

            // legacy 通道：per-device 整对象（老版本客户端回退读取，保持原行为）
            DAL.saveProfile({ [updateKey]: snapshot })
                .catch(e => console.warn('[saveSleepSettings] per-device 同步失败（不影响 shared）:', e.message));
        });
    } else {
        console.warn('[saveSleepSettings] 云端同步跳过 - 条件不满足');
    }
}

// [v9.42.x-sync] 睡眠设置字段级同步基线（修 E）
// 基线 = 最近一次确知已在云端的字段快照：
//   - 写入成功后更新为"本次发出的快照"
//   - 启动初始化时以"已与云端合并后的完整快照"为基线（云端即权威）
// 只下发差异字段，另一端并发修改的其它项不会被整对象覆盖。
let sleepSettingsCloudBaseline = null;

// [v9.42.x-sync] 本地待发送设置快照（修 E 读取侧）：Watch 回推旧值时保护尚未落云的本地修改
let sleepSettingsPendingSnapshot = null;

function __buildSleepCloudSettingsSnapshot() {
    return {
        enabled: sleepSettings.enabled,
        plannedBedtime: sleepSettings.plannedBedtime,
        plannedWakeTime: sleepSettings.plannedWakeTime,
        napPlanStart: sleepSettings.napPlanStart || '12:00',   // [v9.36.5] 小睡计划时段跨设备同步
        napPlanEnd: sleepSettings.napPlanEnd || '14:00',       // [v9.36.5] 小睡计划时段跨设备同步
        targetDurationMinutes: sleepSettings.targetDurationMinutes,
        durationTolerance: sleepSettings.durationTolerance,
        toleranceReward: sleepSettings.toleranceReward,
        autoDetectWake: sleepSettings.autoDetectWake,
        wakeDetectThreshold: sleepSettings.wakeDetectThreshold,
        earlyBedtimeRate: sleepSettings.earlyBedtimeRate,
        lateBedtimeRate: sleepSettings.lateBedtimeRate,
        earlyWakeRate: sleepSettings.earlyWakeRate,
        lateWakeRate: sleepSettings.lateWakeRate,
        durationDeviationRate: sleepSettings.durationDeviationRate,
        cardMode: sleepSettings.cardMode,
        napEnabled: sleepSettings.napEnabled,
        napDurationMinutes: sleepSettings.napDurationMinutes,
        napMaxDurationMinutes: sleepSettings.napMaxDurationMinutes,
        napMinDurationMinutes: sleepSettings.napMinDurationMinutes,
        napReward: sleepSettings.napReward,
        napAlarmEnabled: sleepSettings.napAlarmEnabled,
        napVibrateEnabled: sleepSettings.napVibrateEnabled,
        nightAlarmMode: sleepSettings.nightAlarmMode,
        alarmMode: sleepSettings.alarmMode,
        sleepAlarmEnabled: sleepSettings.sleepAlarmEnabled,
        autoSyncSystemAlarm: sleepSettings.autoSyncSystemAlarm,
        earnCategory: sleepSettings.earnCategory,
        spendCategory: sleepSettings.spendCategory,
        countdownSeconds: sleepSettings.countdownSeconds,
        preciseSleepEnabled: sleepSettings.preciseSleepEnabled === true,   // [v9.41.0] 实际睡眠数据总开关
        sleepRewardBasis: (sleepSettings.sleepRewardBasis === 'actual') ? 'actual' : 'record',   // [v9.41.0] 睡眠奖励依据
        lastUpdated: sleepSettings.lastUpdated
    };
}

// 相对基线发生变化的字段（不含 lastUpdated）
function __diffSleepSettingsForCloud(current) {
    const base = sleepSettingsCloudBaseline || {};
    const out = {};
    for (const k of Object.keys(current)) {
        if (k === 'lastUpdated') continue;
        if (base[k] !== current[k]) out[k] = current[k];
    }
    return out;
}

// 应用云端设置后调用：云端已是权威值，基线重置为当前完整快照
function __resetSleepSettingsCloudBaseline() {
    sleepSettingsCloudBaseline = __buildSleepCloudSettingsSnapshot();
}

// [v7.32.0] 保存睡眠状态 - 参考屏幕时间系统重构
function saveSleepState() {
    // 更新本地时间戳
    sleepState.lastUpdated = Date.now();
    // [v9.42.x-sync] 修订号单调递增，跨设备先后判定不再依赖本地时钟（D）
    sleepState.stateRev = (Number(sleepState.stateRev) || 0) + 1;
    
    // [v7.11.2] 优先保存到 Android 原生存储
    if (window.Android?.saveSleepStateNative) {
        try {
            window.Android.saveSleepStateNative(JSON.stringify(sleepState));
            console.log('[saveSleepState] Android 原生保存成功');
        } catch (e) {
            console.error('[saveSleepState] Android 原生保存失败:', e);
        }
    }
    
    // 保存到 localStorage
    try {
        localStorage.setItem('sleepState', JSON.stringify(sleepState));
        console.log('[saveSleepState] localStorage 保存成功');
    } catch (e) {
        console.error('[saveSleepState] localStorage 保存失败:', e);
    }
    
    // [v9.8.0] 同步到云端 Profile，写 per-user 共享字段（与任务系统 tb_running 一致）
    // 旧：按设备ID分存 `deviceSleepState.${currentDeviceId}`（v7.32.0~v9.7.4 行为）
    // 新：写共享字段 `sleepStateShared`，所有端 watch 触发后能感知同一睡眠状态
    if (isLoggedIn() && DAL.profileId && currentDeviceId) {
        const sharedState = {
            isSleeping: sleepState.isSleeping,
            sleepStartTime: sleepState.sleepStartTime,
            lastUpdated: sleepState.lastUpdated,
            clientId: clientId,  // [v9.8.0] 防本机回环（clientId 在 app-1.js L49 定义，与任务系统 tb_running 一致）
            // [v9.42.x-sync] 跨设备收敛/幂等字段
            sessionId: sleepState.sessionId || null,
            rev: Number(sleepState.stateRev) || 0,
            lastSettledSessionId: sleepState.lastSettledSessionId || null,
            lastSettledAt: Number(sleepState.lastSettledAt) || 0,
            lastSettledStartTime: Number(sleepState.lastSettledStartTime) || 0,
            pendingSleep: sleepState.pendingSleep || null,
            // [v9.42.x-sync] 会话发起者：跨设备识别"谁该发声"。本机亲自开始时=本机 clientId；
            // 接管端只透传原值，绝不改成自己（否则发起端会被误判成"非发起端"而静音）。
            initiatorClientId: sleepState.initiatorClientId || null
        };

        // [v9.11.0] 5s 退避 → [v9.37.2] ★ 合并尾写：睡眠状态是"必须送达"的关键事件
        // 旧行为若在此丢写，云端会长期停留在错误状态（平板端永远进不了睡眠态）
        // [v9.37.2] 去掉 _.set()：云函数已包一层，客户端再包会存成命令包装体
        __sleepCloudWrite('sleepState', 5000, () => {
            sleepStateCloudWritePending = true;
            DAL.saveProfile({ sleepStateShared: sharedState })
                .then(() => { sleepStateCloudWritePending = false; console.log('[saveSleepState] 云端同步成功:', sharedState.isSleeping ? '睡眠中' : '未睡眠'); })
                .catch(e => {
                    sleepStateCloudWritePending = false;
                    console.error('[saveSleepState] 云端同步失败:', e.message);
                    // 失败后清除退避，下次可立即重试
                    __sleepCloudWriteFailed('sleepState');
                });
        });
    } else {
        console.warn('[saveSleepState] 云端同步跳过 - 条件不满足');
    }
}

// [v9.42.x-sync] 睡眠结算幂等台账：同一会话只允许结算一次（A/C 共用）
// 作用域：内存 in-flight + 本地持久化台账（跨进程重启仍有效）+ 本地交易会话号反查
const SLEEP_SETTLED_LEDGER_KEY = 'sleepSettledSessions';
const sleepSettlementInFlight = new Set();
let sleepSettledLedgerCache = null;

function __loadSleepSettledLedger() {
    if (sleepSettledLedgerCache) return sleepSettledLedgerCache;
    let list = [];
    try {
        const raw = JSON.parse(localStorage.getItem(SLEEP_SETTLED_LEDGER_KEY) || '[]');
        if (Array.isArray(raw)) list = raw;
    } catch (e) { list = []; }
    sleepSettledLedgerCache = list;
    return list;
}

function __isSleepSessionSettled(sessionId) {
    if (!sessionId) return false;
    if (sleepSettlementInFlight.has(sessionId)) return true;
    const ledger = __loadSleepSettledLedger();
    if (ledger.some(x => x && x.id === sessionId)) return true;
    // 本机交易里已有该会话（另一端先结算、交易已同步到本机时也能拦住）
    try {
        if (typeof transactions !== 'undefined' && Array.isArray(transactions)) {
            const deterministicId = 'slp_' + sessionId;
            if (transactions.some(t => t && (t.id === deterministicId || (t.sleepData && t.sleepData.sessionId === sessionId)))) {
                return true;
            }
        }
    } catch (e) { /* 忽略 */ }
    return false;
}

function __markSleepSessionSettled(sessionId) {
    if (!sessionId) return;
    sleepSettlementInFlight.add(sessionId);
    const ledger = __loadSleepSettledLedger();
    if (!ledger.some(x => x && x.id === sessionId)) {
        ledger.unshift({ id: sessionId, at: Date.now() });
        if (ledger.length > 30) ledger.length = 30;
        try { localStorage.setItem(SLEEP_SETTLED_LEDGER_KEY, JSON.stringify(ledger)); } catch (e) { /* 忽略 */ }
    }
}

// 结算流程结束后释放内存标记（持久化台账仍在，重放仍会被拦住）
function __clearSleepSettlementInFlight(sessionId) {
    if (sessionId) sleepSettlementInFlight.delete(sessionId);
}

// [v9.42.x-sync] 状态云端写入中的标记：避免把尚未上传的新本地状态被同修订号的旧云端状态覆盖
let sleepStateCloudWritePending = false;

// [v9.42.x-sync] 会话ID生成：设备ID + 毫秒，天然唯一且可跨端传播
function __newSleepSessionId(startMs) {
    const dev = (typeof currentDeviceId !== 'undefined' && currentDeviceId) ? currentDeviceId : 'dev';
    return `${dev}-${Number(startMs) || Date.now()}`;
}


// 本地 sleepHistory 数组已废弃，权威源为 tb_transaction（通过 Transaction Watch 实时同步）
// 本函数仅保留：更新 sleepState.lastSleepRecord + 失效本地缓存
function saveSleepHistory(sleepRecord) {
    clearSleepHistoryCache();

    if (!sleepRecord || !sleepRecord.date) {
        console.warn('[saveSleepHistory] 无效的睡眠记录');
        return;
    }

    console.log('[saveSleepHistory] 已废弃本地/Profile写入，仅更新 lastSleepRecord:', sleepRecord.date, '类型:', sleepRecord.sleepType);
    sleepState.lastSleepRecord = sleepRecord;
}

// [v10.0.0] 加载睡眠历史记录（纯云端化：权威源为 tb_transaction，通过 Transaction Watch 同步）
function loadSleepHistory() {
    return getSleepHistory();
}

// [v10.0.0] 获取睡眠历史记录（从 transactions 数组实时过滤，带缓存）
let _sleepHistoryCache = null;
function getSleepHistory() {
    if (_sleepHistoryCache) return _sleepHistoryCache;
    if (!Array.isArray(transactions)) {
        _sleepHistoryCache = [];
        return _sleepHistoryCache;
    }
    _sleepHistoryCache = transactions
        // [v9.41.0] 只排除"仅对照"的设备数据（deviceRole='reference'）；
        // 作为正式记录的设备数据（deviceRole='record'）与普通睡眠记录同等参与统计
        .filter(t => t && t.sleepData && t.sleepData.sleepType && !isSleepReferenceTx(t))
        .map(t => {
            const startTime = Number(t.sleepData.startTime);
            const wakeTime = Number(t.sleepData.wakeTime);
            const durationMinutes = Number(t.sleepData.durationMinutes) || 0;
            const reward = (t.type === 'earn' ? 1 : -1) * Math.round((t.amount || 0) / 60);
            return {
                date: getSleepCycleDate(startTime),
                sleepStartTime: startTime,
                wakeTime: wakeTime,
                durationMinutes: durationMinutes,
                duration: durationMinutes * 60, // 【兼容 ai-service】秒为单位
                reward: reward,
                sleepType: t.sleepData.sleepType,
                details: t.sleepData.details || null,
                quality: t.sleepData.details ? (t.sleepData.details.quality || t.sleepData.details.score || 0) : 0,
                timestamp: Number(t.timestamp) || 0,
                txId: t.id,
                // [v9.41.1] 补齐轨道身份与金额：AI / 统计侧据此判断"这条是记录睡眠还是设备实测"，
                // 并可核对 reward（= amount/60）而不是靠 amount 反推时长
                source: t.sleepData.source || '',
                deviceName: t.sleepData.deviceName || '',
                isReference: isSleepReferenceTx(t),
                amount: Number(t.amount) || 0,
                type: t.type
            };
        })
        .sort((a, b) => new Date(b.date) - new Date(a.date));
    return _sleepHistoryCache;
}

// [v7.32.0] 清除睡眠历史缓存
function clearSleepHistoryCache() {
    _sleepHistoryCache = null;
}

// [v9.42.x-sync] 已删除 saveSleepSettingsShared(reason)：v9.8.0 双写改造的兼容入口，
// 全库 0 调用（设置统一走 saveSleepSettings，状态统一走 saveSleepState）。

// [v7.11.3] 从云端共享设置应用到本地
// [v7.33.8] 修复：全新安装时（localUpdated=0），旧格式云端数据不应覆盖代码默认值
function applySleepSettingsFromCloud(cloudSettings, source = 'cloud', force = false) {
    if (!cloudSettings) return false;
    // [v9.37.2] 防御性解包：历史脏数据（_.set() 命令包装体）在应用前先还原
    cloudSettings = __unwrapProfileField(cloudSettings);
    if (!cloudSettings) return false;
    const cloudUpdated = Date.parse(cloudSettings.lastUpdated || '') || 0;
    const localUpdated = Date.parse(sleepSettings.lastUpdated || '') || 0;
    
    // [v7.33.8] 全新安装保护：本地无时间戳时，不使用云端旧格式数据
    // 原因：云端 sleepSettingsShared 可能存有旧默认值，会覆盖代码新默认值
    if (localUpdated === 0 && cloudUpdated > 0 && !force) {
        console.log('[Sleep] 跳过云端设置（全新安装，保持代码默认值）, source:', source);
        return false;
    }
    
    if (force || cloudUpdated >= localUpdated) {
        // [v9.42.x-sync] 字段级合并（修 E 读取侧）：
        // 1) 云端字段逐项合并，不再整对象覆盖
        // 2) 本机尚未落云的修改优先，避免"刚改完被 Watch 回推的旧值打回去"
        const pending = sleepSettingsPendingSnapshot;
        const merged = { ...sleepSettings };
        for (const k of Object.keys(cloudSettings)) {
            if (pending && pending[k] !== undefined && pending[k] !== cloudSettings[k]) continue;
            merged[k] = cloudSettings[k];
        }
        sleepSettings = merged;
        sleepSettings.lastUpdated = pending
            ? (sleepSettings.lastUpdated || cloudSettings.lastUpdated || new Date().toISOString())
            : (cloudSettings.lastUpdated || new Date().toISOString());
        localStorage.setItem('sleepSettings', JSON.stringify(sleepSettings));
        if (window.Android?.saveSleepSettingsNative) {
            window.Android.saveSleepSettingsNative(JSON.stringify(sleepSettings));
        }
        console.log('[Sleep] 已应用云端设置:', source, 'ts=', cloudUpdated);
        return true;
    }
    return false;
}

// [v9.42.x-sync] 本机是否为"非发起端"（只做状态接管，不发声）
function __isRemoteSleepSession() {
    return sleepState.remoteAdopted === true;
}

// [v9.42.x-sync] 撤销本机所有睡眠类系统闹钟（夜间 ALARM_ID_SLEEP / 小睡 ALARM_ID_NAP）
// 用途：① 非发起端从不排闹钟，升级后清掉旧构建遗留的 PendingIntent；② 启动时清理无睡眠会话的残留
function __cancelLocalSleepAlarms(reason) {
    if (!window.Android?.cancelAlarmWithId) return;
    try {
        window.Android.cancelAlarmWithId(ALARM_ID_NAP);
        window.Android.cancelAlarmWithId(ALARM_ID_SLEEP);
        console.log('[Sleep] 已撤销本机睡眠类系统闹钟:', reason);
    } catch (e) { /* 忽略 */ }
}

// [v7.11.3] 从云端共享状态应用到本地
// [v9.8.0] 新增：clientId 防本机回环 + 检测"被其他端结束"自动触发 doSleepSettlement
// [v9.42.x-sync] 收敛规则重写：
//   - 先后判定改用修订号 rev（不依赖设备本地时钟，修 D）
//   - 同会话"结束"事件无条件采纳（修 D 的结束被忽略）
//   - 被其他端结束时，仅在云端未声明该会话已结算时补结算（修 A，且不重复记账，见 C）
function applySleepStateFromCloud(cloudState, source = 'cloud') {
    if (!cloudState) return false;
    // [v9.37.2] ★ 防御性解包：历史脏数据（_.set() 命令包装体）在应用前先还原。
    // 未解包时 cloudState.lastUpdated === undefined → cloudUpdated = 0，
    // 下方比较恒为 false → 跨设备睡眠状态**静默失效**
    // （用户反馈"手机开睡眠、平板无法结束"的直接根因）。
    cloudState = __unwrapProfileField(cloudState);
    if (!cloudState) return false;

    // [v9.8.0] 防本机回环（参考 tb_running L4107-L4119，null-safe：旧数据无 clientId 字段时跳过判断）
    if (source === 'watch' && cloudState.clientId && clientId && cloudState.clientId === clientId) {
        console.log('[applySleepStateFromCloud] 跳过本机回环, clientId=', clientId);
        return false;
    }

    const cloudUpdated = Number(cloudState.lastUpdated) || 0;
    const localUpdated = Number(sleepState.lastUpdated) || 0;
    const hasCloudRev = Number.isFinite(Number(cloudState.rev));
    const cloudRev = hasCloudRev ? Number(cloudState.rev) : 0;
    const localRev = Number(sleepState.stateRev) || 0;
    const sameSessionEnd = !!(cloudState.sessionId && sleepState.sessionId && cloudState.sessionId === sleepState.sessionId && cloudState.isSleeping === false);

    let accept = false;
    if (hasCloudRev) {
        if (sameSessionEnd) {
            accept = true;   // 同一会话的结束事件永远采纳，避免时钟偏差吞掉"已结束"
        } else if (cloudRev > localRev) {
            accept = true;
        } else if (cloudRev === localRev) {
            // 同修订号：本机有未上传的新写入时不采纳，避免覆盖；否则以云端为准（收敛到云端最后写入）
            accept = !sleepStateCloudWritePending && cloudUpdated >= localUpdated;
        }
    } else {
        // 旧格式（无 rev）：沿用时间戳规则；无任何时间戳的脏数据直接忽略
        if (cloudUpdated <= 0) return false;
        accept = sameSessionEnd || cloudUpdated > localUpdated;
    }
    if (!accept) return false;

    // [v9.8.0] 捕获本地变更前状态，用于判断"被其他端结束"以触发自动结算
    const wasSleeping = sleepState.isSleeping === true;
    const prevStartTime = sleepState.sleepStartTime || null;
    const prevSessionId = sleepState.sessionId || null;

    if (cloudState.isSleeping !== undefined) sleepState.isSleeping = cloudState.isSleeping;
    if (cloudState.sleepStartTime !== undefined) sleepState.sleepStartTime = cloudState.sleepStartTime;
    // [v9.42.x-sync] 会话与修订号随云端同步，保证两端判定使用同一套键
    if (cloudState.sessionId !== undefined) sleepState.sessionId = cloudState.sessionId || null;
    if (hasCloudRev) sleepState.stateRev = cloudRev;
    if (cloudState.lastSettledSessionId !== undefined) sleepState.lastSettledSessionId = cloudState.lastSettledSessionId || null;
    if (cloudState.lastSettledAt !== undefined) sleepState.lastSettledAt = Number(cloudState.lastSettledAt) || 0;
    if (cloudState.lastSettledStartTime !== undefined) sleepState.lastSettledStartTime = Number(cloudState.lastSettledStartTime) || 0;
    if (cloudState.pendingSleep !== undefined) sleepState.pendingSleep = cloudState.pendingSleep || null;
    // [v9.42.x-sync] 标记本机是否只是"状态接管端"：以会话发起者 initiatorClientId 为准
    // （接管端写云端时会透传该字段，不会把自己写成发起者）。
    // 只在本机生效、不上传；睡眠结束不立即清除（自动补结算的提示音仍需静音），
    // 下次本机真正开始睡眠时由 startSleepCountdown / startSleepRecording 复位为 false。
    if (cloudState.initiatorClientId) {
        sleepState.initiatorClientId = cloudState.initiatorClientId;
    } else if (cloudState.isSleeping === true && cloudState.clientId) {
        // 旧文档无 initiatorClientId：当时的写入者就是发起者
        sleepState.initiatorClientId = cloudState.clientId;
    }
    if (cloudState.isSleeping === true) {
        sleepState.remoteAdopted = !!(sleepState.initiatorClientId && sleepState.initiatorClientId !== clientId);
    }
    // [v7.16.0] 兼容旧版云端数据：如果旧数据有 isNapping=true，转换为统一的 isSleeping
    if (cloudState.isNapping && cloudState.napStartTime && !cloudState.isSleeping) {
        sleepState.isSleeping = true;
        sleepState.sleepStartTime = cloudState.napStartTime;
    }
    sleepState.lastUpdated = cloudUpdated;
    localStorage.setItem('sleepState', JSON.stringify(sleepState));
    if (window.Android?.saveSleepStateNative) {
        window.Android.saveSleepStateNative(JSON.stringify(sleepState));
    }
    console.log('[Sleep] 已应用云端状态:', source, 'rev=', cloudRev, 'rev(local→)', sleepState.stateRev, 'ts=', cloudUpdated);

    // [v9.42.x-sync] 修 F（仅状态接管，不排闹钟）：
    // 收到远端的"计划入睡" → 到点由本机接管为睡眠中（发起端被系统杀掉时也不会丢开始事件）
    // 注意：睡眠同步范围仅覆盖记录与开始/结束操作，**系统闹钟只在发起端本机排定**，
    //       其他端接管状态时不排任何闹钟（夜间、小睡同等对待）
    if (cloudState.pendingSleep && Number(cloudState.pendingSleep.startAt) > 0) {
        __scheduleRemotePendingPromotion(cloudState.pendingSleep);
    }

    // [v9.42.x-sync] 非发起端不保留任何睡眠系统闹钟：
    // 旧构建（11:32:03 那版）曾按本机设置在非发起端排过 ALARM_TRIGGER_2/3，升级后这些 PendingIntent
    // 仍可能留在 AlarmManager 里。只要识别到这是其他端的会话，就把本机的睡眠/小睡闹钟全部撤销。
    if (sleepState.remoteAdopted === true) __cancelLocalSleepAlarms('remote-adopted');

    // [v9.8.0]/[v9.42.x-sync] 检测"被其他端结束睡眠"：本地原本在睡眠中，云端变为未睡眠
    // 仅当云端未声明该会话已结算时才补结算（否则结束端已建记录，重复结算会双记账）
    if (wasSleeping && cloudState.isSleeping === false && prevStartTime && !__isSleepSessionSettled(prevSessionId)) {
        const settledSession = cloudState.lastSettledSessionId || null;
        const settledStartMs = Number(cloudState.lastSettledStartTime) || 0;
        const settledSameSession = !!(settledSession && prevSessionId && settledSession === prevSessionId);
        // 双端各自开始的极端场景：会话号可能不同，但入睡时刻几乎相同 → 按起始时刻近似判定同一场睡眠
        const settledSameStart = !!(settledStartMs && Math.abs(settledStartMs - prevStartTime) <= 120000);
        if (settledSameSession || settledSameStart) {
            console.log('[applySleepStateFromCloud] 该会话已由其他端结算（标记命中），跳过重复结算');
        } else {
            console.log('[applySleepStateFromCloud] 检测到被其他端结束且无结算标记，触发补结算');
            const wakeTime = Date.now();
            const durationMinutes = Math.floor((wakeTime - prevStartTime) / 60000);
            const detectedType = (typeof detectSleepType === 'function')
                ? detectSleepType(prevStartTime, wakeTime)
                : 'night';
            if (typeof doSleepSettlement === 'function') {
                doSleepSettlement(prevStartTime, wakeTime, durationMinutes, detectedType, prevSessionId);
            }
        }
    }

    return true;
}

// [v9.42.x-sync] 远端"计划入睡"接管（F/G）
let __remotePendingPromotionTimer = null;

function __scheduleRemotePendingPromotion(pending) {
    if (!pending || !Number(pending.startAt)) return;
    // 本机自己的倒计时由本地定时器/启动补接管处理，不走远端通道
    if (pending.deviceId && pending.deviceId === currentDeviceId) return;
    const startAt = Number(pending.startAt);
    const delay = startAt - Date.now();
    if (delay < 0) {
        // 刚错过（≤5 分钟）才补接管；更久视为过期计划（可能已在另一端取消），不接管
        if (-delay <= 5 * 60000) promotePendingSleepToRecording(pending.sessionId);
        return;
    }
    if (delay > 12 * 3600 * 1000) return;   // 超过 12 小时的计划视为无效
    if (__remotePendingPromotionTimer) clearTimeout(__remotePendingPromotionTimer);
    const expectedSession = pending.sessionId || null;
    __remotePendingPromotionTimer = setTimeout(() => {
        __remotePendingPromotionTimer = null;
        promotePendingSleepToRecording(expectedSession);
    }, Math.min(delay + 800, 2147483647));
    console.log('[Sleep] 已按远端计划排定入睡接管:', new Date(startAt).toLocaleTimeString());
}

// 把本地 pendingSleep 提升为"正在睡眠"（发起端进程被杀时由任意在线端兜底）
function promotePendingSleepToRecording(expectedSessionId) {
    const pending = sleepState.pendingSleep;
    if (!pending || !pending.startAt) return false;
    if (expectedSessionId && pending.sessionId !== expectedSessionId) return false; // 计划已被替换/取消
    if (sleepState.isSleeping) return false;
    const startAt = Number(pending.startAt);
    if (!startAt || Date.now() < startAt) return false;
    if (Date.now() - startAt > 12 * 3600 * 1000) return false;

    sleepState.isSleeping = true;
    sleepState.sleepStartTime = startAt;
    sleepState.sessionId = pending.sessionId || __newSleepSessionId(startAt);
    sleepState.pendingSleep = null;
    sleepState.unlockCount = 0;
    sleepState.lastUnlockTime = null;
    // [v9.42.x-sync] 计划来自其他设备 → 本机只是接管端：不发声、不排闹钟
    if (!sleepState.initiatorClientId && pending.deviceId && pending.deviceId !== currentDeviceId) {
        // 旧计划可能没带发起者 clientId：保持"非本机"，由 remoteAdopted 走静音分支
        sleepState.initiatorClientId = null;
    }
    sleepState.remoteAdopted = !!(pending.deviceId && pending.deviceId !== currentDeviceId)
        || !!(sleepState.initiatorClientId && sleepState.initiatorClientId !== clientId);
    if (!sleepState.remoteAdopted && !sleepState.initiatorClientId) sleepState.initiatorClientId = clientId;
    saveSleepState();
    updateSleepCard();
    if (typeof updateAllUI === 'function') updateAllUI();
    try { if (window.Android?.startSleepMonitor) window.Android.startSleepMonitor(); } catch (e) { /* 忽略 */ }
    // [v9.42.x-sync] 不排系统闹钟：闹钟只在发起端本机按本机设置排定，接管端只同步状态
    if (sleepState.remoteAdopted === true) __cancelLocalSleepAlarms('remote-pending-promoted');
    try {
        if (typeof sleepDurationTimer !== 'undefined' && sleepDurationTimer) clearInterval(sleepDurationTimer);
        sleepDurationTimer = setInterval(updateSleepDurationDisplay, 1000);
    } catch (e) { /* 忽略 */ }
    console.log('[Sleep] 已接管计划入睡（仅状态，不排闹钟）:', new Date(startAt).toLocaleString());
    return true;
}

// [v9.42.x-sync] 已删除 __scheduleRemoteWakeAlarm()：睡眠同步范围仅覆盖记录与开始/结束操作，
// 系统闹钟只在发起端本机排定；非发起端接管状态时不排闹钟（避免另一端误响）。

// [v9.42.x-sync] 从一份 profile 文档重应用睡眠设置 + 状态（B：统一补偿入口）
// 调用方：Profile Watch 初始快照、reconcileCloudAfterWatch 增量/全量路径
function reapplySleepFromProfileDoc(doc, source = 'profile-pull', settingsForce = false) {
    if (!doc) return false;
    let updated = false;
    try {
        if (doc.sleepSettingsShared) {
            updated = applySleepSettingsFromCloud(doc.sleepSettingsShared, source, settingsForce) || updated;
        } else if (doc.deviceSleepSettings && currentDeviceId && doc.deviceSleepSettings[currentDeviceId]) {
            updated = applySleepSettingsFromCloud(doc.deviceSleepSettings[currentDeviceId], source, settingsForce) || updated;
        }
        if (doc.sleepStateShared) {
            updated = applySleepStateFromCloud(doc.sleepStateShared, source) || updated;
        } else if (doc.deviceSleepState && currentDeviceId && doc.deviceSleepState[currentDeviceId]) {
            updated = applySleepStateFromCloud(doc.deviceSleepState[currentDeviceId], source) || updated;
        }
    } catch (e) {
        console.warn('[Sleep] 从 profile 重应用失败:', e?.message || e);
    }
    if (updated) {
        try { updateSleepCardVisibility(); } catch (e) { /* 忽略 */ }
        try { updateSleepSettingsSummary(); } catch (e) { /* 忽略 */ }
        try { updateSleepCard(); } catch (e) { /* 忽略 */ }
    }
    return updated;
}

// [v9.42.x-sync] 主动拉取 tb_profile 并重应用睡眠字段（B：增量补偿链路原本完全不覆盖 tb_profile）
async function pullSleepProfileFromCloud(source = 'reconcile') {
    try {
        if (typeof isLoggedIn !== 'function' || !isLoggedIn()) return false;
        if (typeof DAL === 'undefined' || typeof DAL.loadProfile !== 'function') return false;
        const doc = await DAL.loadProfile();
        if (!doc) return false;
        return reapplySleepFromProfileDoc(doc, source, false);
    } catch (e) {
        console.warn('[Sleep] 补偿拉取 profile 失败:', e?.message || e);
        return false;
    }
}

// [v9.38.2] 已删除 getLatestDeviceState()：它是 v9.8.0「deviceSleepState → sleepStateShared」
// 一次性迁移的专用辅助函数，迁移删除后全库 0 引用。

// [v9.45.0] 闹钟模式唯一入口：应用内 / 系统 / 不启用（三选一，互斥）
// 旧数据迁移：sleepAlarmEnabled === false → off；其余一律归到「应用内」
// （旧版本 autoSyncSystemAlarm 默认 true，若照搬会让所有老用户继续走"系统闹钟 + 通知响铃"的老链路）
function __normalizeSleepAlarmMode() {
    let mode = sleepSettings.alarmMode;
    if (mode !== 'inapp' && mode !== 'system' && mode !== 'off') {
        mode = sleepSettings.sleepAlarmEnabled === false ? 'off' : 'inapp';
    }
    sleepSettings.alarmMode = mode;
    sleepSettings.sleepAlarmEnabled = mode !== 'off';
    sleepSettings.autoSyncSystemAlarm = mode === 'system';
    return mode;
}

// 初始化睡眠设置
function initSleepSettings() {
    // [v7.11.2] 调试日志
    console.log('[initSleepSettings] 开始初始化');
    console.log('[initSleepSettings] isLoggedIn:', isLoggedIn());
    console.log('[initSleepSettings] currentDeviceId:', currentDeviceId);
    console.log('[initSleepSettings] DAL.profileId:', DAL.profileId);
    console.log('[initSleepSettings] deviceSleepSettings:', DAL.profileData?.deviceSleepSettings);
    
    // [v7.11.2] 优先从 Android 原生存储加载（最可靠）
    let nativeLoaded = false;
    if (window.Android?.getSleepSettingsNative) {
        try {
            const nativeSettings = window.Android.getSleepSettingsNative();
            console.log('[initSleepSettings] Android native settings:', nativeSettings ? 'exists' : 'null');
            if (nativeSettings) {
                sleepSettings = { ...sleepSettings, ...JSON.parse(nativeSettings) };
                nativeLoaded = true;
                console.log('[initSleepSettings] Android 原生加载成功, enabled:', sleepSettings.enabled);
            }
        } catch (e) {
            console.error('[initSleepSettings] Android 原生解析失败:', e);
        }
    }
    
    // 原生加载失败时，回退到 localStorage
    if (!nativeLoaded) {
        const savedSettings = localStorage.getItem('sleepSettings');
        console.log('[initSleepSettings] localStorage saved:', savedSettings ? 'exists' : 'null');
        if (savedSettings) {
            try {
                sleepSettings = { ...sleepSettings, ...JSON.parse(savedSettings) };
                console.log('[initSleepSettings] localStorage 加载成功, enabled:', sleepSettings.enabled);
            } catch (e) {
                console.error('[initSleepSettings] localStorage 解析失败:', e);
            }
        }
    }
    
    // 加载睡眠状态（也优先从 Android 原生）
    let stateNativeLoaded = false;
    if (window.Android?.getSleepStateNative) {
        try {
            const nativeState = window.Android.getSleepStateNative();
            if (nativeState) {
                sleepState = { ...sleepState, ...JSON.parse(nativeState) };
                stateNativeLoaded = true;
                console.log('[initSleepSettings] sleepState Android 原生加载成功');
            }
        } catch (e) {
            console.error('[initSleepSettings] sleepState Android 原生解析失败:', e);
        }
    }
    if (!stateNativeLoaded) {
        const savedState = localStorage.getItem('sleepState');
        if (savedState) {
            try {
                sleepState = { ...sleepState, ...JSON.parse(savedState) };
            } catch (e) {
                console.error('[initSleepSettings] sleepState 解析失败:', e);
            }
        }
    }
    
    // [v9.8.0] 与云端同步：读 sleepSettingsShared / sleepStateShared 优先，回退 per-device
    if (isLoggedIn() && currentDeviceId) {
        // [v9.7.5-fix] 用 try/catch 包住整个云端同步块，防止局部异常导致 initSleepSettings 中断
        // 历史 bug：v9.8.0 改造时遗漏 localUpdated 变量声明，第 517 行抛 ReferenceError
        //   使整个 init 异常退出 → UI 未刷新（toggle 显示 false）→ 用户看到"开关被关闭"
        // 修复后：云端同步块异常时降级到"仅使用本地值"，不影响后续 UI 更新
        try {
        // [v9.38.2] 已删除 v9.8.0 的两项升级迁移（deviceSleepState[*] → sleepStateShared、
        // deviceSleepSettings[*] → sleepSettingsShared）：云端实测已只有 shared 字段，迁移早已完成。

        // [v9.8.0] 读 sleepSettingsShared（权威）
        const sharedSettings = DAL.profileData?.sleepSettingsShared;
        const deviceSettingsMap = DAL.profileData?.deviceSleepSettings || {};
        let cloudSleep = sharedSettings;
        let cloudFormat = sharedSettings ? 'shared' : null;
        if (!cloudSleep && deviceSettingsMap[currentDeviceId]) {
            cloudSleep = deviceSettingsMap[currentDeviceId];
            cloudFormat = 'deviceSpecific';
        }

        const cloudUpdated = cloudSleep ? (Date.parse(cloudSleep.lastUpdated || '') || 0) : 0;
        // [v9.7.5-fix] 补 v9.8.0 改造时遗漏的变量声明。原 v9.8.0 误用未声明变量，第 517 行 console.log 抛 ReferenceError
        const localUpdated = Date.parse(sleepSettings.lastUpdated || '') || 0;

        console.log('[initSleepSettings] 云端设备数: ' + Object.keys(deviceSettingsMap).length);
        console.log('[initSleepSettings] 云端配置: ' + (cloudSleep ? 'exists(format=' + cloudFormat + '),enabled=' + cloudSleep.enabled : 'null'));
        console.log('[initSleepSettings] 时间比较: local=' + localUpdated + ', cloud=' + cloudUpdated);

        // [v7.33.8] 全新安装保护：localUpdated=0 且云端格式为 deviceSpecific 时，不覆盖代码默认值
        if (!cloudSleep) {
            console.log('[initSleepSettings] 云端无此设备配置，使用代码默认值');
        } else if (localUpdated === 0 && cloudUpdated > 0) {
            if (cloudFormat === 'deviceSpecific') {
                // [Fix] 原 v7.33.8 行为是「保持代码默认值，等待升级迁移」，但实际上：
                //   1) v9.8.0 之前的迁移代码 [L535-552] 是 fire-and-forget 异步执行，用户在迁移完成前打开 UI 会看到默认值
                //   2) 新设备用户期望「继承同一账户已配置参数」，而不是看到默认值
                // 新行为：直接采用 deviceSpecific 云端值（与 shared 同等对待），并立即触发 shared 迁移
                console.log('[initSleepSettings] 全新安装 + per-device 格式，采用云端 deviceSleepSettings 并触发 shared 迁移');
                sleepSettings = { ...sleepSettings, ...cloudSleep };
                sleepSettings.lastUpdated = cloudSleep.lastUpdated || new Date().toISOString();
                localStorage.setItem('sleepSettings', JSON.stringify(sleepSettings));
                if (window.Android?.saveSleepSettingsNative) {
                    window.Android.saveSleepSettingsNative(JSON.stringify(sleepSettings));
                }
                // 立即触发 deviceSpecific → sleepSettingsShared 迁移（与 [L535-552] 等价，但同步执行避免竞争）
                try {
                    const migratedSettings = { ...cloudSleep };
                    if (!migratedSettings.lastUpdated) migratedSettings.lastUpdated = new Date().toISOString();
                    // [v9.37.2] 去掉 _.set()：命令对象会被序列化成包装体写进云端
                    DAL.saveProfile({ sleepSettingsShared: migratedSettings })
                        .then(() => console.log('[initSleepSettings] per-device → sleepSettingsShared 迁移完成（fix）'))
                        .catch(e => console.error('[initSleepSettings] per-device 迁移失败:', e.message));
                } catch (e) {
                    console.error('[initSleepSettings] per-device 迁移异常:', e.message);
                }
            } else {
                // [v9.8.0] 全新安装 + 云端是 shared 格式：升级用户场景，采用云端
                console.log('[initSleepSettings] 升级用户，采用云端 sleepSettingsShared');
                sleepSettings = { ...sleepSettings, ...cloudSleep };
                sleepSettings.lastUpdated = cloudSleep.lastUpdated || new Date().toISOString();
                localStorage.setItem('sleepSettings', JSON.stringify(sleepSettings));
                if (window.Android?.saveSleepSettingsNative) {
                    window.Android.saveSleepSettingsNative(JSON.stringify(sleepSettings));
                }
            }
        } else if (localUpdated > 0) {
            // [v7.33.8] 本地有有效设置
            console.log('[initSleepSettings] 本地有有效设置，保持本地配置');
            if (localUpdated > cloudUpdated + 1000) {
                console.log('[initSleepSettings] 本地明显较新，同步到云端');
                saveSleepSettings();
            }
        }

        // [v9.8.0] 读 sleepStateShared（v9.8.0 权威），回退 per-device
        const sharedState = DAL.profileData?.sleepStateShared;
        const deviceStateMap = DAL.profileData?.deviceSleepState || {};
        let cloudSleepState = sharedState;
        if (!cloudSleepState && deviceStateMap[currentDeviceId]) {
            cloudSleepState = deviceStateMap[currentDeviceId];
        }
        if (cloudSleepState) {
            console.log('[initSleepSettings] 从云端恢复睡眠状态 format=' + (sharedState ? 'shared' : 'deviceSpecific'));
            // [v9.8.0] 走统一入口 applySleepStateFromCloud（带 clientId 防回环 + 自动结算）
            applySleepStateFromCloud(cloudSleepState, 'init-' + (sharedState ? 'shared' : 'device'));
        }
        } catch (e) {
            // [v9.7.5-fix] 云端同步块异常时降级：本地 sleepSettings 已被原生/localStorage 加载，保留本地值即可
            console.error('[initSleepSettings] 云端同步块异常，已降级使用本地值:', e && (e.message || e));
        }
    } else {
        console.log('[initSleepSettings] 未登录或无profileData，使用本地');
    }

    // [v9.45.0] 闹钟模式归一（本地/云端/旧字段都加载完之后执行，结果写回两条旧字段）
    try { __normalizeSleepAlarmMode(); } catch (e) { console.warn('[Sleep] 闹钟模式归一失败:', e?.message || e); }

    // [v9.42.x-sync] 设置字段同步基线（修 E）
    // 云端已有设置 → 以"当前（已与云端合并的）完整快照"为基线，之后只上传差异；
    // 云端完全没有 → 置空，让下一次保存把本地全量推上去。
    try {
        const hasCloudSettings = isLoggedIn() && (DAL.profileData?.sleepSettingsShared
            || (DAL.profileData?.deviceSleepSettings && DAL.profileData.deviceSleepSettings[currentDeviceId]));
        if (hasCloudSettings) __resetSleepSettingsCloudBaseline();
        else sleepSettingsCloudBaseline = null;
    } catch (e) { /* 忽略 */ }

    // [v9.42.x-sync] 修 F：进程被杀 / WebView 后台冻结导致倒计时回调没执行 → 启动时按本地持久化的 pendingSleep 补进入睡
    try {
        const pending = sleepState.pendingSleep;
        if (pending && pending.startAt && !sleepState.isSleeping) {
            const now = Date.now();
            const startAt = Number(pending.startAt);
            const withinWindow = now >= startAt && (now - startAt) <= 12 * 3600 * 1000;
            if (withinWindow && pending.deviceId === currentDeviceId) {
                console.log('[Sleep] 启动补进入睡（倒计时已到点）:', new Date(startAt).toLocaleString());
                sleepCountdownState.endTime = startAt;
                startSleepRecording();
            } else if (now >= startAt && (now - startAt) <= 5 * 60000) {
                // 远端计划只补"刚错过"的（≤5 分钟），更久的可能已被取消，不接管
                promotePendingSleepToRecording(pending.sessionId);
            }
        }
    } catch (e) {
        console.warn('[Sleep] 启动补进入睡失败:', e?.message || e);
    }

    // [v9.42.x-sync] 启动清理：本机没有在睡眠时，残留的睡眠类系统闹钟一定是旧构建遗留（非发起端排的），撤销
    try {
        if (!sleepState.isSleeping) __cancelLocalSleepAlarms('startup-not-sleeping');
    } catch (e) { /* 忽略 */ }

    // [v9.38.2] 已删除 v9.36.5 的"夜间计划被小睡计划污染"一次性修复：数据早已修复（云端 plannedBedtime 正常），
    // 该分支每次启动仍要读 localStorage 标记并比对云端，属纯空转。

    // [v7.11.3] 规范化入睡倒计时配置，避免异常值导致跳过倒计时
    if (!Number.isFinite(sleepSettings.countdownSeconds) || sleepSettings.countdownSeconds < 1) {
        sleepSettings.countdownSeconds = 30;
        localStorage.setItem('sleepSettings', JSON.stringify(sleepSettings));
    }
    
    // [v7.8.1] 更新设置入口的摘要文本
    console.log('[initSleepSettings] 最终状态: enabled=', sleepSettings.enabled);
    const sleepToggle = document.getElementById('sleepToggle');
    console.log('[initSleepSettings] UI 更新: toggle元素=', sleepToggle ? 'exists' : 'null', ', 设置 checked=', sleepSettings.enabled);
    if (sleepToggle) {
        sleepToggle.checked = sleepSettings.enabled;
        console.log('[initSleepSettings] UI 更新后: toggle.checked=', sleepToggle.checked);
    }
    // [v9.41.0] 实际睡眠数据开关初值 + 导入入口显隐（关闭时保持原状）
    const preciseToggle = document.getElementById('preciseSleepToggle');
    if (preciseToggle) preciseToggle.checked = sleepSettings.preciseSleepEnabled === true;
    const preciseEntry = document.getElementById('preciseImportEntry');
    if (preciseEntry) preciseEntry.classList.toggle('hidden', sleepSettings.preciseSleepEnabled !== true);
    const basisItem = document.getElementById('sleepRewardBasisItem');
    if (basisItem) basisItem.classList.toggle('hidden', sleepSettings.preciseSleepEnabled !== true);
    const basisSw = document.getElementById('sleepRewardBasisSwitcher');
    if (basisSw) {
        const cur = (sleepSettings.sleepRewardBasis === 'actual') ? 'actual' : 'record';
        basisSw.querySelectorAll('.style-btn').forEach(function (b) {
            b.classList.toggle('active', b.dataset.basis === cur);
        });
    }
    updateSleepSettingsSummary();
    
    // [v7.11.2] 从云端 profile.sleepTimeCategories 恢复分类标签（跨设备共享）
    if (isLoggedIn() && DAL.profileData?.sleepTimeCategories) {
        const categories = DAL.profileData.sleepTimeCategories;
        if (categories.earnCategory !== undefined) {
            sleepSettings.earnCategory = categories.earnCategory;
        }
        if (categories.spendCategory !== undefined) {
            sleepSettings.spendCategory = categories.spendCategory;
        }
        console.log('[initSleepSettings] 从云端恢复分类: earn=' + sleepSettings.earnCategory + ', spend=' + sleepSettings.spendCategory);
    }
    
    // [v7.9.3] 初始化分类显示
    initSleepCategoryDisplay();
    
    // [v7.33.8] 全新安装保护：若本地无有效时间戳且已登录，立即用代码默认值写入云端新格式
    // 目的：抢占旧格式 sleepSettingsShared 的位置，防止后续 Watch 用旧格式覆盖
    if (isLoggedIn() && currentDeviceId) {
        const localTs = Date.parse(sleepSettings.lastUpdated || '') || 0;
        const deviceMap = DAL.profileData?.deviceSleepSettings || {};
        if (localTs === 0 && !deviceMap[currentDeviceId]) {
            console.log('[initSleepSettings] 全新安装，立即用代码默认值写入云端新格式');
            sleepSettings.lastUpdated = new Date().toISOString();
            saveSleepSettings(); // 写入 deviceSleepSettings.${deviceId}
        }
    }
    
    // [v7.32.0] 加载睡眠历史记录
    loadSleepHistory();
    
    // 显示/隐藏设置面板
    document.getElementById('sleepSettingsPanel').classList.toggle('hidden', !sleepSettings.enabled);
    document.getElementById('sleepStatus').textContent = sleepSettings.enabled ? '已启用' : '未启用';
    
    // [v7.11.2] 延迟再次更新，确保 WebView 渲染完成
    setTimeout(() => {
        const toggle = document.getElementById('sleepToggle');
        if (toggle && toggle.checked !== sleepSettings.enabled) {
            console.log('[initSleepSettings] 延迟修正: toggle.checked=' + toggle.checked + ' -> ' + sleepSettings.enabled);
            toggle.checked = sleepSettings.enabled;
        }
    }, 100);
    
    // 更新首页卡片
    updateSleepCardVisibility();
    updateSleepCard();
}

// [v7.8.1] 更新设置入口的摘要文本
// [v7.16.0] 更新设置页摘要文本
function updateSleepSettingsSummary() {
    // 小睡摘要
    const napSummary = document.getElementById('napSettingsSummary');
    if (napSummary) {
        napSummary.textContent = `${sleepSettings.napDurationMinutes}分钟达标 · 奖励${sleepSettings.napReward}分钟`;
    }
    // 夜间睡眠摘要
    const nightSummary = document.getElementById('nightSleepSettingsSummary');
    if (nightSummary) {
        const hours = Math.floor(sleepSettings.targetDurationMinutes / 60);
        const mins = sleepSettings.targetDurationMinutes % 60;
        const durationText = mins > 0 ? `${hours}小时${mins}分钟` : `${hours}小时`;
        nightSummary.textContent = `${formatSettingClockHM(sleepSettings.plannedBedtime)}入睡 · ${durationText} · 奖励${sleepSettings.toleranceReward}分钟`;
    }
    // [v9.41.0] 实际睡眠数据摘要
    updatePreciseSleepSummary();
}

// 切换睡眠时间管理开关
function toggleSleepManagement() {
    sleepSettings.enabled = document.getElementById('sleepToggle').checked;
    document.getElementById('sleepSettingsPanel').classList.toggle('hidden', !sleepSettings.enabled);
    document.getElementById('sleepStatus').textContent = sleepSettings.enabled ? '已启用' : '未启用';
    saveSleepSettings();
    updateSleepCardVisibility();
    updateSleepCard();
}

// ============================================================================
// [v9.41.0] 实际睡眠数据 —— 接收外部设备实测的入睡 / 醒来时刻
// 术语（v9.41.0 定稿）：记录睡眠＝用户给的时刻；实际睡眠＝设备给的时刻。
// 定位：只做「手动导入设备读数 → 写入一条实际睡眠记录」。
// 记录特征：sleepData.source === 'device'（字段值保留 device，语义＝"实际睡眠"）。
//   · 这一夜【没有记录睡眠】→ 本条即该夜睡眠记录：按睡眠规则结算奖惩、参与统计
//   · 这一夜【已有记录睡眠】→ 两条平级并存、互为参考：本条 amount = 0、不参与统计
// 开关 preciseSleepEnabled 关闭时，睡眠卡片与弹窗保持原状（零可见变化）。
// ============================================================================

// 设置页摘要文案
function updatePreciseSleepSummary() {
    const el = document.getElementById('preciseSleepSummary');
    if (!el) return;
    if (sleepSettings.preciseSleepEnabled !== true) { el.textContent = '未开启'; return; }
    el.textContent = (sleepSettings.sleepRewardBasis === 'actual')
        ? '已开启 · 奖励依据：实际睡眠'
        : '已开启 · 奖励依据：记录睡眠';
}

// [v9.41.0] 切换「奖励依据」：同一夜同时有 记录睡眠 与实际睡眠 时，按哪一条结算奖惩与统计。
// 定稿：只影响之后的结算，不重算历史。
function setSleepRewardBasis(basis) {
    sleepSettings.sleepRewardBasis = (basis === 'actual') ? 'actual' : 'record';
    const sw = document.getElementById('sleepRewardBasisSwitcher');
    if (sw) {
        sw.querySelectorAll('.style-btn').forEach(function (b) {
            b.classList.toggle('active', b.dataset.basis === sleepSettings.sleepRewardBasis);
        });
    }
    updatePreciseSleepSummary();
    saveSleepSettings();
}

// 总开关：关闭时同时收起导入入口
function togglePreciseSleep() {
    const el = document.getElementById('preciseSleepToggle');
    sleepSettings.preciseSleepEnabled = !!(el && el.checked);
    const entry = document.getElementById('preciseImportEntry');
    if (entry) entry.classList.toggle('hidden', !sleepSettings.preciseSleepEnabled);
    const basisItem = document.getElementById('sleepRewardBasisItem');
    if (basisItem) basisItem.classList.toggle('hidden', !sleepSettings.preciseSleepEnabled);
    updatePreciseSleepSummary();
    saveSleepSettings();
    updateSleepCard();   // 卡片上的「导入」按钮随开关显隐
}

// [v9.41.1] 按「角色」取「某一夜」的两条睡眠记录（v9.41.0 的 getReferenceSleepForNight 由此取代）
//   record   = 记录睡眠（用户给的时刻，sleepData.source 非 'device'）
//   device   = 实际睡眠（设备实测，sleepData.source === 'device'）
//   credited = 该夜真正计奖的那条（由 isSleepReferenceTx 标记决定，与 sleepRewardBasis 无关）
// 两条**平级并存、互为参考**；该夜只有一条时另一项为 null，credited 指向那一条。
// 用途：卡片条形图（实心条=记录睡眠、精确竖虚线=实际睡眠）与睡眠报告的「记录 / 实际 / 差值」三列。
function getSleepTracksByRole(wakeDateStr) {
    const out = { record: null, device: null, credited: null };
    if (typeof transactions === 'undefined' || !Array.isArray(transactions) || !wakeDateStr) return out;
    transactions.forEach(t => {
        if (!t || !t.sleepData || t.sleepData.sleepType === 'nap' || !t.sleepData.startTime) return;
        if (getSleepEndDateStr(t) !== wakeDateStr) return;
        const startTime = Number(t.sleepData.startTime);
        const wakeTime = Number(t.sleepData.wakeTime);
        const item = {
            startTime: startTime,
            wakeTime: wakeTime,
            durationMinutes: Number(t.sleepData.durationMinutes) ||
                Math.max(0, Math.round((wakeTime - startTime) / 60000)),
            source: t.sleepData.source || '',
            deviceName: t.sleepData.deviceName || '',
            isReference: isSleepReferenceTx(t),
            amount: Number(t.amount) || 0,
            type: t.type,
            details: t.sleepData.details || null,
            txId: t.id
        };
        if (item.source === 'device') { if (!out.device) out.device = item; }
        else { if (!out.record) out.record = item; }
    });
    if (out.record && !out.record.isReference) out.credited = out.record;
    else if (out.device && !out.device.isReference) out.credited = out.device;
    else out.credited = out.record || out.device;
    return out;
}

// [v9.41.1] 睡眠差值格式化：+10m / -20m / +1h10m / 0m（差值 = 实际 − 记录）
function formatSleepDelta(diffMin) {
    const d = Math.round(Number(diffMin) || 0);
    if (d === 0) return '0m';
    const a = Math.abs(d), h = Math.floor(a / 60), m = a % 60;
    const body = h > 0 ? (m > 0 ? h + 'h' + m + 'm' : h + 'h') : (m + 'm');
    return (d > 0 ? '+' : '-') + body;
}

// ===== [v9.41.1] 睡眠卡片条形图的坐标轴：由「计划时段 + 边距比例」按比例推出 =====
//
// 关键前提：计划虚线**不是装饰**，它就是「计划入睡 / 计划起床在时间刻度上的真实位置」。
// 条形、条外记录时间、实际虚线及其差值、计划虚线与其时间标注，**全部共用这一条刻度**
// （各自的 timeToPercent）。因此：
//   · 想让条形两侧留白变大 → 只能把**轴按比例放宽**（边距 = 轴长 × 边距比例）。
//     计划时长不变 → 轴变长 → 条形等比变窄、计划虚线自动向心内收，且仍精确指向它标注的时刻。
//   · 单独去挪虚线的百分比会**破坏比例关系** —— 虚线不再指向它下面写的那个时间。
//
// 边距比例 SLEEP_AXIS_EDGE_RATIO 的含义：计划虚线到轴两端的距离 ÷ 整条轴长。
//   0.10 → 虚线在 10% / 90%（v9.41.0 之前的观感：计划 23:00→07:00 → 轴 22:00→08:00，缓冲 1h）
//   0.15 → 虚线在 15% / 85% = 到轴心的距离缩短 12.5%（缓冲 1.71h，轴 21:17–08:43）
//   0.20 → 虚线在 20% / 80% = 到轴心的距离缩短 25%（缓冲 2.67h，轴 20:20–09:40）
const SLEEP_AXIS_EDGE_RATIO = 0.15;

// 由计划时长与边距比例推出轴两端的单侧外扩小时数
// 轴总长 = 计划时长 /(1 − 2r)，单侧边距 = 轴总长 × r = 计划时长 × r /(1 − 2r)
function sleepAxisEdgeHour(plannedSpanHour, edgeRatio) {
    const span = Math.abs(Number(plannedSpanHour)) || 8;
    const r = Math.min(0.4, Math.max(0.02, Number(edgeRatio) || 0.1));
    return (span * r) / (1 - 2 * r);
}

// 查找「某一夜」的人工睡眠记录（排除全部设备数据，无论角色）
// 用途：导入时判断"这一夜是否已经有记录" → 决定设备数据是"正式记录"还是"仅对照"
function getManualSleepForEndDate(dateStr) {
    if (typeof transactions === 'undefined' || !Array.isArray(transactions)) return null;
    return transactions.find(t =>
        t && t.sleepData && t.sleepData.sleepType !== 'nap' && t.sleepData.startTime &&
        t.sleepData.source !== 'device' &&
        getSleepEndDateStr(t) === dateStr
    ) || null;
}

// 查找「某一夜」的设备数据（任意角色）——用于导入时的"替换同夜设备数据"判断
function getAnyDeviceSleepForNight(dateStr) {
    if (typeof transactions === 'undefined' || !Array.isArray(transactions)) return null;
    return transactions.find(t =>
        t && t.sleepData && t.sleepData.source === 'device' &&
        getSleepEndDateStr(t) === dateStr
    ) || null;
}

// 打开导入弹窗：默认值优先取该夜「记录睡眠」，没有记录时退回计划入睡 / 起床时间。
function showPreciseImportModal() {
    const modal = document.getElementById('preciseImportModal');
    if (!modal) return;

    const now = new Date();
    const wakeDateStr = getLocalDateString(now);
    const bedDate = new Date(now); bedDate.setDate(bedDate.getDate() - 1);

    const bedDateEl = document.getElementById('preciseImportBedDate');
    const bedTimeEl = document.getElementById('preciseImportBedTime');
    const wakeDateEl = document.getElementById('preciseImportWakeDate');
    const wakeTimeEl = document.getElementById('preciseImportWakeTime');

    // [dt-wheel] 默认值：该夜已有「记录睡眠」→ 用记录值；否则用计划值。
    const recordNight = getManualSleepForEndDate(wakeDateStr);
    const sd = (recordNight && recordNight.sleepData) ? recordNight.sleepData : null;
    if (sd && Number.isFinite(sd.startTime) && Number.isFinite(sd.wakeTime)) {
        bedDateEl.value = getLocalDateString(sd.startTime);
        bedTimeEl.value = formatSleepTimeInputHM(sd.startTime);
        wakeDateEl.value = getLocalDateString(sd.wakeTime);
        wakeTimeEl.value = formatSleepTimeInputHM(sd.wakeTime);
    } else {
        bedDateEl.value = getLocalDateString(bedDate);
        bedTimeEl.value = sleepSettings.plannedBedtime || '23:00';
        wakeDateEl.value = wakeDateStr;
        wakeTimeEl.value = sleepSettings.plannedWakeTime || '08:00';
    }

    ['preciseImportBedDate', 'preciseImportBedTime', 'preciseImportWakeDate', 'preciseImportWakeTime']
        .forEach(id => { document.getElementById(id).onchange = calcPreciseImportDiff; });

    calcPreciseImportDiff();
    modal.classList.remove('hidden');
    __sleepWheelInstall('preciseImportModal');   // [v9.44.1] 登记长按滚轮上下文并刷新数字
}

function closePreciseImportModal() {
    __sleepWheelRelease();   // [v9.44.1] 收起可能展开的数字列并解除上下文
    const modal = document.getElementById('preciseImportModal');
    if (modal) modal.classList.add('hidden');
}

// [v9.44.1] 差值说明：固定占位三行（入睡差 / 醒来差 / 时长差）+ 说明，
// 有数据就填、缺数据保持「—」，弹窗高度恒定，选完时间不会跳高。
// 只用弹窗现有数据计算——哪个时刻填了才算对应那一项（不编造）。
function calcPreciseImportDiff() {
    const grid = document.getElementById('preciseImportDiffGrid');
    if (!grid) return;

    const bd = document.getElementById('preciseImportBedDate').value;
    const bt = document.getElementById('preciseImportBedTime').value;
    const wd = document.getElementById('preciseImportWakeDate').value;
    const wt = document.getElementById('preciseImportWakeTime').value;

    const s = (bd && bt) ? new Date(`${bd}T${bt}:00`).getTime() : NaN;
    const w = (wd && wt) ? new Date(`${wd}T${wt}:00`).getTime() : NaN;

    // 这一夜 = 醒来日（睡眠归属日口径与落库一致）
    const nightKey = wd || bd;
    const recordNight = nightKey ? getManualSleepForEndDate(nightKey) : null;
    const sd = (recordNight && recordNight.sleepData) ? recordNight.sleepData : null;

    const fmt = (v) => (v > 0 ? '+' : '') + v + ' 分钟';
    const diff = (a, b) => (Number.isFinite(a) && Number.isFinite(b))
        ? fmt(Math.round((a - b) / 60000)) : '—';

    const startDiff = diff(s, sd && sd.startTime);
    const wakeDiff = diff(w, sd && sd.wakeTime);
    const durDiff = (Number.isFinite(s) && Number.isFinite(w) && w > s
        && sd && Number.isFinite(sd.startTime) && Number.isFinite(sd.wakeTime))
        ? fmt(Math.round((w - s - (sd.wakeTime - sd.startTime)) / 60000)) : '—';

    grid.innerHTML = [['入睡差', startDiff], ['醒来差', wakeDiff], ['时长差', durDiff]]
        .map(([label, value]) =>
            `<div class="precise-import-diff-row"><span>${label}</span><b>${value}</b></div>`
        ).join('')
        + `<div class="precise-import-diff-note">${sd
            ? '正数＝比记录睡眠更晚 / 更长'
            : '该夜暂无「记录睡眠」，只记录实际睡眠'}</div>`;
}

/* ============================================================================
   [v9.44.1] 睡眠卡片「补录（手动添加睡眠记录） / 导入实际睡眠」两个弹窗：
   日期与时刻复用补录任务那套长按数字滚轮（sdp 引擎 + 与 __BD_WHEEL_CTX 同构的上下文）。
   约定与补录任务完全一致：
     · 原 input（date / time）仍是唯一取值来源，滚轮只向它们写值；
     · 写完派发 input/change，让原有脏标记、入睡↔起床日期联动、实时预览照常执行；
     · 默认值、校验规则、落库字段（含 occurredAt / timePrecision）一个字都不改。
   ============================================================================ */
const __SLEEP_WHEEL_DATE = {
    manSleepY: { id: 'manualSleepDate', part: 'y' },
    manSleepM: { id: 'manualSleepDate', part: 'm' },
    manSleepD: { id: 'manualSleepDate', part: 'd' },
    manWakeY: { id: 'manualWakeDate', part: 'y' },
    manWakeM: { id: 'manualWakeDate', part: 'm' },
    manWakeD: { id: 'manualWakeDate', part: 'd' },
    piBedY: { id: 'preciseImportBedDate', part: 'y' },
    piBedM: { id: 'preciseImportBedDate', part: 'm' },
    piBedD: { id: 'preciseImportBedDate', part: 'd' },
    piWakeY: { id: 'preciseImportWakeDate', part: 'y' },
    piWakeM: { id: 'preciseImportWakeDate', part: 'm' },
    piWakeD: { id: 'preciseImportWakeDate', part: 'd' }
};
const __SLEEP_WHEEL_TIME = {
    manSleepT: 'manualSleepTime',
    manWakeT: 'manualWakeTime',
    piBedT: 'preciseImportBedTime',
    piWakeT: 'preciseImportWakeTime'
};

// 读日期框的 y / m / d（框为空时回退今天，仅用于滚轮起始位置）
function __sleepWheelDateParts(id) {
    const v = (document.getElementById(id) || {}).value || '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (m) return { y: parseInt(m[1], 10), m: parseInt(m[2], 10), d: parseInt(m[3], 10) };
    const n = new Date();
    return { y: n.getFullYear(), m: n.getMonth() + 1, d: n.getDate() };
}

// 派发 input/change：沿用各弹窗原有的 oninput/onchange（脏标记、日期联动、预览、校验）
function __sleepWheelNotify(el) {
    if (!el) return;
    try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* 忽略 */ }
    try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* 忽略 */ }
}

// 刷新两个弹窗里所有滚轮数字（时间框为空时显示「—」，不编造 00:00）
function __sleepWheelPaint() {
    document.querySelectorAll('#manualSleepModal .sdp-field[data-sdp-scene], #preciseImportModal .sdp-field[data-sdp-scene]')
        .forEach((field) => {
            const scene = field.dataset.sdpScene;
            const dateCfg = __SLEEP_WHEEL_DATE[scene];
            if (dateCfg) {
                const raw = (document.getElementById(dateCfg.id) || {}).value || '';
                const p = __sleepWheelDateParts(dateCfg.id);
                const text = !raw ? '—' : (dateCfg.part === 'y' ? String(p.y) : __BD_PAD2(p[dateCfg.part]));
                const num = field.querySelector('.sdp-num');
                if (num) {
                    if (num.textContent !== text) num.textContent = text;
                    num.classList.toggle('sdp-empty', text === '—');
                }
                return;
            }
            const id = __SLEEP_WHEEL_TIME[scene];
            if (!id) return;
            const parts = __bdParseHM((document.getElementById(id) || {}).value || '');
            field.querySelectorAll('.sdp-num').forEach((num) => {
                const v = parts ? (num.dataset.sdpUnit === 'h' ? parts.h : parts.m) : null;
                const text = (v === null) ? '—' : __BD_PAD2(v);
                if (num.textContent !== text) num.textContent = text;
                num.classList.toggle('sdp-empty', text === '—');
            });
        });
}

const __SLEEP_WHEEL_CTX = {
    // 年 2000–2100 / 月 1–12 / 日 1–当月天数；时刻 时 0–23、分 0–59（步长 1，与补录任务一致）
    spec(mode, scene, unit) {
        const dateCfg = __SLEEP_WHEEL_DATE[scene];
        if (dateCfg) {
            if (dateCfg.part === 'y') return { min: 2000, max: 2100, step: 1 };
            if (dateCfg.part === 'm') return { min: 1, max: 12, step: 1 };
            const p = __sleepWheelDateParts(dateCfg.id);
            return { min: 1, max: __bdDaysInMonth(p.y, p.m), step: 1 };
        }
        return unit === 'h' ? { min: 0, max: 23, step: 1 } : { min: 0, max: 59, step: 1 };
    },
    value(mode, scene, unit) {
        const dateCfg = __SLEEP_WHEEL_DATE[scene];
        if (dateCfg) return __sleepWheelDateParts(dateCfg.id)[dateCfg.part];
        const id = __SLEEP_WHEEL_TIME[scene];
        if (!id) return 0;
        const parts = __bdParseHM((document.getElementById(id) || {}).value || '');
        if (!parts) return 0;
        return unit === 'h' ? parts.h : parts.m;
    },
    write(mode, scene, unit, v) {
        const dateCfg = __SLEEP_WHEEL_DATE[scene];
        if (dateCfg) {
            const el = document.getElementById(dateCfg.id);
            if (!el) return;
            const p = __sleepWheelDateParts(dateCfg.id);
            p[dateCfg.part] = v;
            p.d = Math.min(p.d, __bdDaysInMonth(p.y, p.m));   // 日按当月实际天数收敛
            el.value = p.y + '-' + __BD_PAD2(p.m) + '-' + __BD_PAD2(p.d);
            __sleepWheelNotify(el);        // 改入睡日期 → 原有逻辑联动起床日期
            __sleepWheelPaint();
            return;
        }
        const id = __SLEEP_WHEEL_TIME[scene];
        if (!id) return;
        const el = document.getElementById(id);
        if (!el) return;
        const parts = __bdParseHM(el.value) || { h: 0, m: 0 };
        if (unit === 'h') parts.h = v; else parts.m = v;
        el.value = __BD_PAD2(parts.h) + ':' + __BD_PAD2(parts.m);
        __sleepWheelNotify(el);
        __sleepWheelPaint();
    },
    paint() { __sleepWheelPaint(); },
    // [v9.45.x] 点按入口：数字菜单；年月日按各自单位命名
    tapPick(mode, scene, unit) {
        const dateCfg = __SLEEP_WHEEL_DATE[scene];
        if (dateCfg) return { label: dateCfg.part === 'y' ? '年' : (dateCfg.part === 'm' ? '月' : '日') };
        return { label: unit === 'h' ? '小时' : '分钟' };
    }
};

// 打开弹窗时登记上下文并绑定长按手势（只在这两个弹窗打开期间生效）
function __sleepWheelInstall(modalId) {
    if (typeof __sdpUseContext !== 'function') return;
    __sdpUseContext(__SLEEP_WHEEL_CTX);
    const host = document.getElementById(modalId);
    if (host && typeof __sdpBindDigits === 'function') __sdpBindDigits(host, __SLEEP_WHEEL_CTX);
    __sleepWheelPaint();
}
function __sleepWheelRelease() {
    if (typeof __sdpAbort === 'function') __sdpAbort();
    if (typeof __sdpUseContext === 'function') __sdpUseContext(null);
}

// 删除一条设备睡眠数据
// [v9.41.0] 若它是"正式记录"角色（deviceRole='record'），带有已发放的奖惩 → 必须一并回退余额
// [v9.43.x] 修复两处缺陷：① 云端删除成功后才回滚本地余额（失败本地不动，对齐 performLegacyUndo v7.37.5）
//           ② 删除参数错误的 removeFromTransactionIndex(txId) —— 睡眠交易无 taskId，
//              buildTransactionIndex 已按 `if (!tx.taskId) continue` 跳过，本就不在索引中
async function removeDeviceSleepRecord(txId) {
    const idx = transactions.findIndex(t => t.id === txId);
    if (idx === -1) return true;
    const old = transactions[idx];
    if (isLoggedIn()) {
        try {
            await DAL.deleteTransaction(txId);
        } catch (e) {
            console.error('[removeDeviceSleepRecord] 云端删除失败:', e.message);
            showToast('删除旧设备数据失败：' + (e.message || ''));
            return false;
        }
    }
    // 等待云端期间 Watch 可能已把该条移除并反向过余额，此处重新定位避免重复调整
    const realIdx = transactions.findIndex(t => t.id === txId);
    if (realIdx === -1) {
        await __afterSleepRecordRemoved(old);
        return true;
    }
    const amt = Number(transactions[realIdx].amount) || 0;
    if (amt > 0) {
        if (transactions[realIdx].type === 'spend') currentBalance += amt; else currentBalance -= amt;
    }
    transactions.splice(realIdx, 1);
    if (typeof markTransactionsDirty === 'function') markTransactionsDirty();
    // [v9.43.x] 统一后处理：该夜奖惩归位（只剩一条/0 条时让剩下那条恢复计奖）+ 睡眠UI刷新
    await __afterSleepRecordRemoved(old);
    if (typeof saveLocalCache === 'function') saveLocalCache();
    return true;
}

// [v9.43.x] 睡眠记录被移除后的统一后处理（唯一一份）
// 调用方：performLegacyUndo（手动撤回）、removeDeviceSleepRecord（设备数据替换）
// 前置条件：调用时该交易必须已从 transactions 中移除，否则归位会把刚删的记录重新算进去
// 幂等：归位只经 settleNightSleepReward，内部按差额修正，重复调用不会重复加钱
async function __afterSleepRecordRemoved(tx) {
    if (!tx || !tx.sleepData) return;
    if (tx.sleepData.sleepType !== 'nap') {
        try {
            await settleNightSleepReward(getSleepEndDateStr(tx));
        } catch (e) {
            // 撤回本身已成功，归位失败不阻断流程
            console.error('[__afterSleepRecordRemoved] 该夜奖惩归位失败:', e);
        }
    }
    try {
        if (typeof clearSleepHistoryCache === 'function') clearSleepHistoryCache();
        if (typeof updateSleepCard === 'function') updateSleepCard();
    } catch (e) {
        console.warn('[__afterSleepRecordRemoved] 睡眠UI刷新失败:', e);
    }
}

// ---------------------------------------------------------------------------
// [v9.41.0] 该夜睡眠奖惩「归位」（幂等 —— 重复调用不会重复加钱）
// 规则：一夜最多两条睡眠记录（记录睡眠 / 实际睡眠），二者平级并存、互为参考；
//       只有一条计奖，由用户设置 sleepRewardBasis 决定（'record' 默认 / 'actual'）；
//       依据那条不存在时回退用另一条（"忘了记录睡眠、只导入实际数据"场景）。
// 触发时机：该夜新增 / 变更睡眠记录之后（夜间自动结算 / 手动补录 / 导入实际 / 删除实际）。
// 注意：只处理"夜间睡眠"（sleepType !== 'nap'）；小睡不参与。
// ---------------------------------------------------------------------------

// 该条睡眠记录"应有"的奖惩明细（幂等：已有结算明细就沿用，缺失才按睡眠规则补算）
function __desiredNightReward(tx) {
    const d = tx.sleepData && tx.sleepData.details;
    if (d && typeof d.totalReward === 'number') return d;
    const startMs = Number(tx.sleepData.startTime);
    const endMs = Number(tx.sleepData.wakeTime);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
    const result = calculateSleepReward(startMs, endMs);
    try {
        if (result.totalReward !== 0) {
            const mult = result.totalReward > 0 ? getEarnMultiplier() : getSpendMultiplier();
            if (mult != null && mult !== 1.0) result.totalReward = Math.round(result.totalReward * mult);
        }
    } catch (e) { /* 倍率异常不阻断结算 */ }
    return result;
}

// 把一条睡眠记录设成「计奖」或「参考轨」，并按【差额】修正余额（幂等）
function __applySleepReward(tx, details, isReference) {
    const oldAmt = Number(tx.amount) || 0;
    const oldSpend = tx.type === 'spend';
    let newAmt = 0, newSpend = false;
    if (!isReference) {
        newAmt = Math.abs(Number(details.totalReward) || 0) * 60;
        newSpend = (Number(details.totalReward) || 0) < 0;
        tx.sleepData.details = details;
    }
    const delta = (newSpend ? -newAmt : newAmt) - (oldSpend ? -oldAmt : oldAmt);
    if (delta !== 0) currentBalance += delta;
    tx.amount = newAmt;
    tx.type = newSpend ? 'spend' : 'earn';
    tx.balanceAfter = currentBalance;
    tx.sleepData.isReference = isReference === true;
    return delta !== 0;
}

// 按「奖励依据」把该夜的两条睡眠记录归位：计奖那条拿到正确金额，另一条清零并标为参考轨
async function settleNightSleepReward(wakeDateStr) {
    if (!wakeDateStr || typeof transactions === 'undefined' || !Array.isArray(transactions)) return false;
    const nightTx = transactions.filter(t =>
        t && t.sleepData && t.sleepData.sleepType !== 'nap' && t.sleepData.startTime &&
        getSleepEndDateStr(t) === wakeDateStr
    );
    if (!nightTx.length) return false;

    const recTx = nightTx.find(t => t.sleepData.source !== 'device') || null;   // 记录睡眠
    const actTx = nightTx.find(t => t.sleepData.source === 'device') || null;   // 实际睡眠
    const basis = (sleepSettings.sleepRewardBasis === 'actual') ? 'actual' : 'record';
    const target = (basis === 'actual') ? (actTx || recTx) : (recTx || actTx);
    if (!target) return false;

    const desired = __desiredNightReward(target);
    if (!desired) {
        console.warn('[settleNightSleepReward] 目标记录时间无效，跳过归位:', target.id);
        return false;
    }

    let touched = false;
    for (const tx of nightTx) {
        const isRef = (tx !== target);
        const before = [Number(tx.amount) || 0, tx.type, tx.sleepData.isReference === true];
        __applySleepReward(tx, isRef ? null : desired, isRef);
        if (before[0] !== (Number(tx.amount) || 0) || before[1] !== tx.type || before[2] !== isRef) touched = true;
    }
    if (!touched) return false;

    if (typeof markTransactionsDirty === 'function') markTransactionsDirty();
    if (typeof updateBalance === 'function') { try { updateBalance(); } catch (e) {} }
    if (isLoggedIn()) {
        for (const tx of nightTx) {
            try { await DAL.updateTransaction(tx); }
            catch (e) { console.error('[settleNightSleepReward] 云端同步失败:', tx.id, e.message); }
        }
    }
    console.log('[settleNightSleepReward] 已归位:', wakeDateStr, 'basis=' + basis, 'target=' + target.id);
    return true;
}

// 提交导入
async function submitPreciseImport() {
    const bd = document.getElementById('preciseImportBedDate').value;
    const bt = document.getElementById('preciseImportBedTime').value;
    const wd = document.getElementById('preciseImportWakeDate').value;
    const wt = document.getElementById('preciseImportWakeTime').value;
    // [v9.44.1] 弹窗里的「数据来源设备」已删除：来源名固定为空，落库字段结构不变
    const deviceName = '';

    if (!bd || !bt || !wd || !wt) {
        showToast('⚠️ 请填写完整的入睡与醒来时间');
        return;
    }
    const startMs = new Date(`${bd}T${bt}:00`).getTime();
    const wakeMs = new Date(`${wd}T${wt}:00`).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(wakeMs)) {
        showToast('⚠️ 时间格式有误');
        return;
    }
    if (wakeMs <= startMs) {
        showToast('⚠️ 醒来时间必须晚于入睡时间');
        return;
    }
    const durationMinutes = Math.floor((wakeMs - startMs) / 60000);
    if (durationMinutes > 24 * 60) {
        showToast('⚠️ 睡眠时长超过 24 小时，请检查');
        return;
    }

    // ===== [v9.41.0] 写入"实际睡眠"记录 =====
    // 这条是"计奖"还是"仅参考"【不在这里定】—— 交给该夜归位函数 settleNightSleepReward()，
    // 按用户设置的「奖励依据」统一决定。两条睡眠记录平级并存、互为参考。
    // 写入时先按"仅参考"（isReference=true）落库，归位时若它是计奖那条会自动清掉标记并补算奖惩。
    const wakeDateStr = getLocalDateString(new Date(wakeMs));

    // 同一夜的旧实际睡眠数据 → 询问替换（删除时会回退它已发放的奖惩并重新归位）
    const existingDevice = getAnyDeviceSleepForNight(wakeDateStr);
    if (existingDevice) {
        if (!await showConfirm('该夜已有实际睡眠数据，是否用新数据替换？', '替换实际睡眠数据')) return;
        if (!await removeDeviceSleepRecord(existingDevice.id)) return;
    }

    const txNote = `${formatSleepTimeHM(startMs)}~${formatSleepTimeHM(wakeMs)} ${formatSleepDuration(durationMinutes)}`;
    const transaction = {
        id: generateId(),
        type: 'earn',
        taskName: '睡眠时间管理',
        amount: 0,
        timestamp: wakeMs,
        description: `📝 实际睡眠: ${txNote}`,
        note: `设备实测${deviceName ? ' · ' + deviceName : ''}`,
        category: sleepSettings.earnCategory || '系统',
        isSystem: true,
        // 语义字段（addTransaction 中"调用方传入优先"，此处显式声明，导出侧可原样读出）
        entryMode: 'import',
        timeSource: 'device',
        timePrecision: 'exact',
        occurredAt: new Date(startMs).toISOString(),
        sleepData: {
            startTime: startMs,
            wakeTime: wakeMs,
            durationMinutes: durationMinutes,
            sleepType: 'night',
            source: 'device',
            isReference: true,                      // 默认"仅参考"；归位时若是计奖那条会自动清掉
            deviceName: deviceName || null,
            importedAt: new Date().toISOString()
        }
    };

    try {
        await addTransaction(transaction);
    } catch (err) {
        console.error('[submitPreciseImport] ❌ 写入失败:', err);
        showToast('⚠️ 保存失败：' + (err.message || ''));
        return;
    }

    // [v9.41.0] 归位：按「奖励依据」决定这条是否计奖（幂等；需要时给它补算奖惩）
    try {
        await settleNightSleepReward(wakeDateStr);
    } catch (e) {
        console.error('[submitPreciseImport] 睡眠奖惩归位失败:', e);
    }

    clearSleepHistoryCache();
    try { await saveLocalCache(); } catch (e) { console.error('[submitPreciseImport] 本地缓存保存失败:', e); }

    updateAllUI();
    updateSleepCard();
    closePreciseImportModal();
    // [通知治理] 原「已导入实际睡眠数据」提示为死调用（type=success 从未生效），已删除
}

// [v7.16.0] 小睡设置弹窗
function showNapSettingsModal() {
    const modal = document.getElementById('napSettingsModal');
    // 填充当前值
    document.getElementById('napDurationInput').value = sleepSettings.napDurationMinutes;
    document.getElementById('napRewardInput').value = sleepSettings.napReward;
    // [v9.36.5] 午睡计划时段（仅条形图展示用）
    if (document.getElementById('napPlanStartInput')) document.getElementById('napPlanStartInput').value = sleepSettings.napPlanStart || '12:00';
    if (document.getElementById('napPlanEndInput')) document.getElementById('napPlanEndInput').value = sleepSettings.napPlanEnd || '14:00';
    // [dt-wheel] 回填后同步滚轮显示
    if (typeof __dtwRefresh === 'function') { __dtwRefresh('napPlanStartInput'); __dtwRefresh('napPlanEndInput'); }
    document.getElementById('napAlarmEnabled').checked = sleepSettings.napAlarmEnabled !== false;
    document.getElementById('napVibrateEnabled').checked = sleepSettings.napVibrateEnabled !== false;
    modal.classList.remove('hidden');
}

function closeNapSettingsModal() {
    document.getElementById('napSettingsModal').classList.add('hidden');
}

function saveNapSettings() {
    sleepSettings.napDurationMinutes = parseInt(document.getElementById('napDurationInput').value) || 30;
    sleepSettings.napReward = parseInt(document.getElementById('napRewardInput').value) || 15;
    // [v9.36.5] 午睡计划时段（仅条形图展示用，不影响收益）
    if (document.getElementById('napPlanStartInput')) {
        sleepSettings.napPlanStart = document.getElementById('napPlanStartInput').value || '12:00';
    }
    if (document.getElementById('napPlanEndInput')) {
        sleepSettings.napPlanEnd = document.getElementById('napPlanEndInput').value || '14:00';
    }
    sleepSettings.napAlarmEnabled = document.getElementById('napAlarmEnabled').checked;
    sleepSettings.napVibrateEnabled = document.getElementById('napVibrateEnabled').checked;
    saveSleepSettings();
    updateSleepSettingsSummary();
    updateSleepCard();
    closeNapSettingsModal();
    // [通知治理] 原「小睡设置已更新」提示为死调用（type=info 从未生效），已删除
}

// [v7.9.7] 手动添加睡眠记录弹窗
// [v9.42.x] 补录默认值分层：夜间跨日（昨天22:30→今天06:30），小睡当日（所选日+小睡计划时段）
// 用户手动改过的字段记录在 manualSleepFieldDirty，切换类型/日期时不再覆盖
let manualSleepFieldDirty = { sleepDate: false, sleepTime: false, wakeDate: false, wakeTime: false };

function resetManualSleepFieldDirty() {
    manualSleepFieldDirty = { sleepDate: false, sleepTime: false, wakeDate: false, wakeTime: false };
}

// 本地日期字符串 ±N 天（用正中午构造，避开时区/夏令时边界）
function shiftLocalDateString(dateStr, days) {
    const d = new Date(`${dateStr}T12:00:00`);
    d.setDate(d.getDate() + days);
    return getLocalDateString(d);
}

// 按睡眠类型写入默认值：只写"用户没手动改过"的字段
function applyManualSleepTypeDefaults(type) {
    const sleepDateEl = document.getElementById('manualSleepDate');
    const sleepTimeEl = document.getElementById('manualSleepTime');
    const wakeDateEl = document.getElementById('manualWakeDate');
    const wakeTimeEl = document.getElementById('manualWakeTime');
    if (!sleepDateEl || !sleepTimeEl || !wakeDateEl || !wakeTimeEl) return;

    const todayStr = getLocalDateString(new Date());
    if (type === 'nap') {
        // 小睡：默认落在所选的那一天（未选择时用今天），入睡/醒来同一日，不跨日
        if (!manualSleepFieldDirty.sleepDate) sleepDateEl.value = todayStr;
        if (!manualSleepFieldDirty.sleepTime) sleepTimeEl.value = sleepSettings.napPlanStart || '12:00';
        if (!manualSleepFieldDirty.wakeTime) wakeTimeEl.value = sleepSettings.napPlanEnd || '14:00';
        if (!manualSleepFieldDirty.wakeDate) wakeDateEl.value = sleepDateEl.value || todayStr;
    } else {
        // 夜间：保持原有默认（入睡=昨天、起床=今天），跨日
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        if (!manualSleepFieldDirty.sleepDate) sleepDateEl.value = getLocalDateString(yesterday);
        if (!manualSleepFieldDirty.sleepTime) sleepTimeEl.value = sleepSettings.plannedBedtime || '22:30';
        if (!manualSleepFieldDirty.wakeTime) wakeTimeEl.value = sleepSettings.plannedWakeTime || '06:30';
        if (!manualSleepFieldDirty.wakeDate) wakeDateEl.value = shiftLocalDateString(sleepDateEl.value, 1);
    }
}

// 切换入睡日期时，起床日期跟随（小睡同日、夜间次日）；用户手动改过起床日期则不覆盖
function syncManualSleepWakeDate() {
    const sleepDateEl = document.getElementById('manualSleepDate');
    const wakeDateEl = document.getElementById('manualWakeDate');
    if (!sleepDateEl || !wakeDateEl) return;
    if (!sleepDateEl.value || manualSleepFieldDirty.wakeDate) return;
    wakeDateEl.value = shiftLocalDateString(sleepDateEl.value, manualSleepType === 'nap' ? 0 : 1);
}

function bindManualSleepInputs() {
    const dirtyMap = {
        manualSleepDate: 'sleepDate',
        manualSleepTime: 'sleepTime',
        manualWakeDate: 'wakeDate',
        manualWakeTime: 'wakeTime'
    };
    Object.keys(dirtyMap).forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        const onEdit = function () {
            manualSleepFieldDirty[dirtyMap[id]] = true;
            // 仅在"切换入睡日期"时联动起床日期，其余编辑只刷新预览，不覆盖用户输入
            if (id === 'manualSleepDate') syncManualSleepWakeDate();
            calculateManualSleepPreview();
        };
        el.oninput = onEdit;
        el.onchange = onEdit;
    });
}

function showManualSleepModal() {
    const modal = document.getElementById('manualSleepModal');

    resetManualSleepFieldDirty();
    bindManualSleepInputs();

    // 初始计算（并重置为夜间睡眠类型，默认值由 applyManualSleepTypeDefaults 写入）
    setManualSleepType('night');
    
    modal.classList.remove('hidden');
    __sleepWheelInstall('manualSleepModal');   // [v9.44.1] 登记长按滚轮上下文并刷新数字
}

// [v7.9.8] 从条形图点击进入手动补录，自动填充对应日期
// [v9.42.x] 小睡视图传入 type='nap'：所选日期当天入睡/醒来，默认小睡计划时段
function showManualSleepModalForDate(targetDate, type) {
    const modal = document.getElementById('manualSleepModal');

    resetManualSleepFieldDirty();
    // 日期来自用户所点的行，标记为已选定，默认值逻辑不得改动它
    document.getElementById('manualSleepDate').value = targetDate;
    manualSleepFieldDirty.sleepDate = true;
    bindManualSleepInputs();

    // 初始计算（夜间沿用跨日默认，小睡当日默认）
    setManualSleepType(type === 'nap' ? 'nap' : 'night');
    
    modal.classList.remove('hidden');
    __sleepWheelInstall('manualSleepModal');   // [v9.44.1] 登记长按滚轮上下文并刷新数字
}

function closeManualSleepModal() {
    __sleepWheelRelease();   // [v9.44.1] 收起可能展开的数字列并解除上下文
    document.getElementById('manualSleepModal').classList.add('hidden');
}

// [睡眠补录] 当前选择类型：night=夜间睡眠 / nap=小睡（默认夜间）
let manualSleepType = 'night';
// 切换补录类型并刷新预览（[v9.36.5] 悬浮滑块滑动指示）
// [v9.42.x] 切换时按类型写入默认值（仅覆盖用户未手动改过的字段）：小睡当日 / 夜间跨日
function setManualSleepType(type) {
    manualSleepType = type;
    const switcher = document.getElementById('manualSleepTypeSwitcher');
    if (switcher) {
        switcher.querySelectorAll('.style-btn').forEach(function (b) {
            b.classList.toggle('active', b.dataset.type === type);
        });
        const indicator = document.getElementById('manualSleepTypeIndicator');
        if (indicator) {
            const idx = type === 'nap' ? 1 : 0;
            indicator.style.transform = idx === 0 ? 'translateX(0)' : 'translateX(100%)';
        }
    }
    applyManualSleepTypeDefaults(type);
    calculateManualSleepPreview();
    __sleepWheelPaint();   // [v9.44.1] 切换类型会改写默认日期/时刻 → 同步刷新滚轮数字
}

// [v7.9.7] 实时计算手动睡眠预览
function calculateManualSleepPreview() {
    const sleepDate = document.getElementById('manualSleepDate').value;
    const sleepTime = document.getElementById('manualSleepTime').value;
    const wakeDate = document.getElementById('manualWakeDate').value;
    const wakeTime = document.getElementById('manualWakeTime').value;
    
    const durationEl = document.getElementById('manualSleepDuration');
    const rewardEl = document.getElementById('manualSleepReward');
    
    if (!sleepDate || !sleepTime || !wakeDate || !wakeTime) {
        durationEl.textContent = '--';
        rewardEl.textContent = '--';
        return;
    }
    
    // [v7.13.0] 显式指定本地时区，确保时间戳正确
    const sleepStartTime = new Date(`${sleepDate}T${sleepTime}:00`).getTime();
    const wakeTimeMs = new Date(`${wakeDate}T${wakeTime}:00`).getTime();
    
    if (wakeTimeMs <= sleepStartTime) {
        durationEl.textContent = '时间无效';
        durationEl.style.color = '#F44336';
        rewardEl.textContent = '--';
        return;
    }
    
    const durationMinutes = Math.floor((wakeTimeMs - sleepStartTime) / 60000);
    const hours = Math.floor(durationMinutes / 60);
    const mins = durationMinutes % 60;
    durationEl.textContent = `${hours}小时${mins > 0 ? mins + '分钟' : ''}`;
    durationEl.style.color = 'var(--text-color)';
    
    // 计算奖惩 [v7.9.8] 使用固定颜色确保通透模式可读
    if (manualSleepType === 'nap') {
        // 小睡：仅达标判定（到时长达标时长即给奖励，否则无奖惩）
        const reached = durationMinutes >= sleepSettings.napDurationMinutes;
        let mult = 1;
        try { mult = (typeof getEarnMultiplier === 'function') ? getEarnMultiplier() : 1; } catch (e) {}
        const reward = reached ? Math.round(sleepSettings.napReward * mult) : 0;
        rewardEl.textContent = `${reached ? '+' : ''}${reward} 分钟`;
        rewardEl.style.color = reached ? '#4CAF50' : 'var(--text-color)';
    } else {
        let result = calculateSleepReward(sleepStartTime, wakeTimeMs);
        // [v9.36.6] 与自动结算同款倍率（净奖励×赚取倍率、净惩罚×消费倍率），预览与入账一致
        if (result.totalReward !== 0) {
            try {
                const m = result.totalReward > 0 ? getEarnMultiplier() : getSpendMultiplier();
                if (m != null && m !== 1) result.totalReward = Math.round(result.totalReward * m);
            } catch (e) {}
        }
        const isPositive = result.totalReward >= 0;
        rewardEl.textContent = `${isPositive ? '+' : ''}${result.totalReward} 分钟`;
        rewardEl.style.color = isPositive ? '#4CAF50' : '#F44336';
    }
}

// [v7.9.7] 提交手动睡眠记录
async function submitManualSleep() {
    // [v7.32.0-debug] Android 原生日志
    if (window.Android?.nativeLog) {
        window.Android.nativeLog('ManualSleep', 'submitManualSleep 开始');
    }
    console.log('[submitManualSleep] 开始手动添加睡眠记录');
    
    const sleepDate = document.getElementById('manualSleepDate').value;
    const sleepTime = document.getElementById('manualSleepTime').value;
    const wakeDate = document.getElementById('manualWakeDate').value;
    const wakeTime = document.getElementById('manualWakeTime').value;
    
    if (!sleepDate || !sleepTime || !wakeDate || !wakeTime) {
        showToast('⚠️ 请填写完整时间');
        if (window.Android?.nativeLog) {
            window.Android.nativeLog('ManualSleep', '时间填写不完整');
        }
        return;
    }
    
    const sleepStartTime = new Date(`${sleepDate}T${sleepTime}`).getTime();
    const wakeTimeMs = new Date(`${wakeDate}T${wakeTime}`).getTime();
    
    if (wakeTimeMs <= sleepStartTime) {
        showToast('⚠️ 起床时间必须晚于入睡时间');
        return;
    }
    
    const durationMinutes = Math.floor((wakeTimeMs - sleepStartTime) / 60000);
    
    // 合理性检查
    if (durationMinutes < 60 || durationMinutes > 24 * 60) {
        if (!await showConfirm(`睡眠时长为 ${Math.floor(durationMinutes / 60)}小时${durationMinutes % 60}分钟，是否继续？`, '时长确认')) {
            return;
        }
    }
    
    // [v7.14.0] 检查是否已有该日期的睡眠记录，改进提示信息
    const cycleDate = getSleepCycleDate(sleepStartTime);
    const existingRecord = getSleepRecordForDate(cycleDate);
    if (existingRecord) {
        const existingStartStr = formatSleepTimeHM(existingRecord.sleepStartTime);
        const existingWakeStr = formatSleepTimeHM(existingRecord.wakeTime);
        const newStartStr = formatSleepTimeHM(sleepStartTime);
        const newWakeStr = formatSleepTimeHM(wakeTimeMs);
        const confirmMsg = `${cycleDate} 已有睡眠记录\n\n` +
                         `已有记录: ${existingStartStr} ~ ${existingWakeStr}\n` +
                         `新记录: ${newStartStr} ~ ${newWakeStr}\n\n` +
                         `是否仍要添加？（同一睡眠周期）`;
        if (!await showConfirm(confirmMsg, '记录已存在')) {
            return;
        }
    }
    
    // [睡眠补录] 计算奖惩：按所选类型区分（夜间=完整奖惩；小睡=达标判定）
    const useNap = manualSleepType === 'nap';
    let result, isPositive, sleepType;
    if (useNap) {
        let mult = 1;
        try { mult = (typeof getEarnMultiplier === 'function') ? getEarnMultiplier() : 1; } catch (e) {}
        const napMet = durationMinutes >= sleepSettings.napDurationMinutes;
        const napRewardTotal = napMet ? Math.round(sleepSettings.napReward * mult) : 0;
        // [v9.42.x-nap] 记录与奖励脱钩：补录的小睡无论是否达标都写入，details.metTarget 标注是否达标
        result = { totalReward: napRewardTotal, napTargetMinutes: sleepSettings.napDurationMinutes, metTarget: napMet };
        isPositive = true;
        sleepType = 'nap';
    } else {
        result = calculateSleepReward(sleepStartTime, wakeTimeMs);
        // [v9.36.6] 与自动结算同款倍率（净奖励×赚取倍率、净惩罚×消费倍率），修复补录夜间不入倍率
        if (result.totalReward !== 0) {
            try {
                const m = result.totalReward > 0 ? getEarnMultiplier() : getSpendMultiplier();
                if (m != null && m !== 1) result.totalReward = Math.round(result.totalReward * m);
            } catch (e) {}
        }
        isPositive = result.totalReward >= 0;
        sleepType = 'night';
    }
    
    // [v7.32.0] 创建睡眠记录
    // [v9.36.6] 修复补录失效根因：此处曾引用未定义全局 `note`，对象构造时抛 ReferenceError
    // 且位于 addTransaction 的 try 之前 → 整次补录静默失败。已移除该无效字段（与另两处 sleepRecord 结构对齐）。
    const sleepRecord = {
        date: cycleDate,
        sleepStartTime: sleepStartTime,
        wakeTime: wakeTimeMs,
        durationMinutes: durationMinutes,
        reward: result.totalReward,
        details: result,
        sleepType: sleepType,
        timestamp: Date.now(),
        manualEntry: true
    };
    
    // [v10.0.0] 更新 lastSleepRecord（本地快速引用，权威数据走 transaction）
    sleepState.lastSleepRecord = sleepRecord;
    clearSleepHistoryCache();

    console.log('[submitManualSleep] 调用 saveSleepState');
    if (window.Android?.nativeLog) {
        window.Android.nativeLog('ManualSleep', '调用 saveSleepState');
    }
    saveSleepState();
    
    // 创建交易记录
    const transaction = {
        id: generateId(),
        type: isPositive ? 'earn' : 'spend',
        taskName: '睡眠时间管理',
        amount: Math.abs(result.totalReward) * 60, // 转换为秒
        timestamp: wakeTimeMs, // 使用起床时间作为记录时间
        description: (useNap && result.metTarget === false)
            ? `📝 手动记录（未达 ${sleepSettings.napDurationMinutes} 分钟目标）`
            : '📝 手动记录',
        note: `手动记录: ${formatSleepTimeHM(sleepStartTime)} ~ ${formatSleepTimeHM(wakeTimeMs)}`,
        category: isPositive ? (sleepSettings.earnCategory || '系统') : (sleepSettings.spendCategory || '系统'),
        isSystem: true,
        sleepData: {
            startTime: sleepStartTime,
            wakeTime: wakeTimeMs,
            durationMinutes: durationMinutes,
            sleepType: useNap ? 'nap' : 'night',
            details: result,
            manualEntry: true
        }
    };
    
    // [v7.32.0-fix] 关键修复：等待交易写入完成，确保数据持久化
    try {
        console.log('[submitManualSleep] 等待交易写入...');
        await addTransaction(transaction);
        console.log('[submitManualSleep] ✅ 交易写入成功');
    } catch (err) {
        console.error('[submitManualSleep] ❌ 交易写入失败:', err);
        if (window.Android?.nativeLog) {
            window.Android.nativeLog('ManualSleep', '交易写入失败: ' + err.message);
        }
        // 即使云端写入失败，本地数据已经添加，继续执行
    }

    // [v9.41.0] 补录夜间睡眠后，按「奖励依据」把该夜两条睡眠记录归位（幂等）
    if (!useNap) {
        try {
            await settleNightSleepReward(getLocalDateString(new Date(wakeTimeMs)));
        } catch (e) {
            console.error('[submitManualSleep] 睡眠奖惩归位失败:', e);
        }
    }

    // [v9.9.0] 余额由 addTransaction 内部更新，此处不再重复
    // [v7.9.8] 旧逻辑：手动补录后显式更新余额（v9.9.0 由 addTransaction 统一处理）

    // [v9.1.0] dailyChanges 由云端 tb_daily 权威管理，提交睡眠时云端已自动更新
    // 不再需要本地 recalculateDailyStats
    
    // [v8.2.9] 关键修复：try/finally 确保弹窗一定关闭
    // saveLocalCache() 失败时（网络异常、数据库超时等）弹窗也必须关闭
    try {
        // [v7.32.0-fix] 强制保存数据到本地和云端
        await saveLocalCache();
    } catch (e) {
        console.error('[submitManualSleep] 保存失败:', e);
    } finally {
        // 更新UI
        updateAllUI();
        
        // [v7.14.0] 修复：强制刷新睡眠卡片和条形图
        updateSleepCard();
        // 如果睡眠详情弹窗已打开，重新渲染
        const sleepCardWrapper = document.getElementById('sleepCardWrapper');
        if (sleepCardWrapper && sleepCardWrapper.classList.contains('expanded')) {
            const sleepDetailContent = document.getElementById('sleepDetailContent');
            if (sleepDetailContent) {
                sleepDetailContent.innerHTML = renderSleepDetailContent();
            }
        }
        
        // 关闭弹窗
        closeManualSleepModal();
    }
    
    // 刷新系统任务历史
    showSystemTaskHistory('睡眠时间管理');
    
    // [v9.41.2 通知格式改造] 持续类规格：起~止 · 用时 · ±入账量。
    // 时刻均为用户给（记录睡眠/记录小睡），遵守睡眠术语表；归位后若本条成为参考轨（isReference、amount=0）不单独弹。
    let __sleepIsRef = false;
    try {
        const __createdTx = (typeof __getTxById === 'function') ? __getTxById(transaction.id) : null;
        __sleepIsRef = !!(__createdTx && typeof isSleepReferenceTx === 'function' && isSleepReferenceTx(__createdTx));
    } catch (e) { /* 判定失败不阻断，保守照常弹 */ }
    if (!__sleepIsRef && !__isRemoteSleepSession()) {
        const __range = `${formatNotifyClock(sleepStartTime)}~${formatNotifyClock(wakeTimeMs)} · 用时 ${formatTime(Math.round(durationMinutes * 60))}`;
        if (useNap) {
            showNotification('💤 已记录小睡', `${__range} · ${result.totalReward > 0 ? `+${result.totalReward}分钟` : '未达标'}`, 'task');
            // [v9.42.x-nap] 通知被关时也要有感知：补录小睡同样给 toast 明确反馈
            showToast(result.totalReward > 0
                ? `💤 小睡已记录：${formatSleepDuration(durationMinutes)} · 达成 ${sleepSettings.napDurationMinutes} 分钟目标 · +${result.totalReward}分钟`
                : `💤 小睡已记录：${formatSleepDuration(durationMinutes)} · 目标 ${sleepSettings.napDurationMinutes} 分钟 · 未达标，未计奖励`, 4000);
        } else {
            showNotification('😴 已记录睡眠', `${__range} · ${isPositive ? '+' : '-'}${Math.abs(result.totalReward)}分钟`, 'task');
        }
    }
}

// [v7.9.7] 系统任务撤回（包装 undoTransaction 并刷新列表）
async function undoSystemTransaction(transactionId) {
    const transaction = transactions.find(t => t.id === transactionId);
    if (!transaction) {
        // [v7.21.1] 移除通知，保留默默返回
        return;
    }
    
    // 调用原有撤回逻辑
    await undoTransaction(transactionId);
    
    // 刷新系统任务历史（如果弹窗仍然打开）
    if (currentSystemTaskName && document.getElementById('historyModal').classList.contains('show')) {
        showSystemTaskHistory(currentSystemTaskName);
    }
}

// 切换首页睡眠卡片显示
// [v7.33.9] 已废弃，卡片可见性由 enabled 直接控制
function toggleSleepCard() {
}

// 更新睡眠卡片可见性
// [v7.18.0] 修复：更新堆叠容器可见性
function updateSleepCardVisibility() {
    const sleepWrapper = document.getElementById('sleepCardWrapper');
    // [v7.33.9] 卡片可见性仅由系统开关控制
    const isWeb = !window.Android;
    const sleepVisible = isWeb ? true : sleepSettings.enabled;
    
    if (sleepVisible) {
        if (sleepWrapper) sleepWrapper.style.display = '';
    } else {
        if (sleepWrapper) sleepWrapper.style.display = 'none';
    }
    // [v7.18.0] 统一更新堆叠容器可见性
    updateStackedContainerVisibility();
}

// [v7.16.0] 智能睡眠类型检测：根据入睡时间和睡眠时长判断夜间/小睡
// 夜间判定：入睡时间在 20:00-06:00 之间，或睡眠时长 >= napMinDurationMinutes (默认4小时)
// 小睡判定：其他情况
function detectSleepType(sleepStartTime, wakeTime) {
    const startHour = new Date(sleepStartTime).getHours();
    const durationMinutes = Math.floor((wakeTime - sleepStartTime) / 60000);
    const isNightHour = (startHour >= 20 || startHour < 6);
    const isLongSleep = durationMinutes >= (sleepSettings.napMinDurationMinutes || 240);
    return (isNightHour || isLongSleep) ? 'night' : 'nap';
}

// [v7.16.0] 入睡时判断睡眠类型（仅根据入睡时间，用于选择正确的闹钟）
function detectSleepTypeAtStart(startTime) {
    const startHour = new Date(startTime).getHours();
    return (startHour >= 20 || startHour < 6) ? 'night' : 'nap';
}

// [v7.16.0] 统一处理睡眠操作（替代原 handleSleepAction）
function handleSleepAction() {
    if (sleepState.isSleeping) {
        endUnifiedSleep();
    } else {
        startUnifiedSleep();
    }
}

// [v7.16.0] 统一取消操作（替代原 handleSleepCancel）
function handleSleepCancel() {
    if (!sleepState.isSleeping) return;
    cancelSleep();
}

// [v7.16.0] 更新首页睡眠卡片（统一模式）
// [v7.18.0] 新增：经典模式使用动态渐变颜色
function updateSleepCard() {
    const isWeb = !window.Android;
    if (!isWeb && !sleepSettings.enabled) return;
    if (!sleepSettings.enabled) return;
    
    const wrapper = document.getElementById('sleepCardWrapper');
    const statusEl = document.getElementById('sleepCardStatus');
    const startBtn = document.getElementById('sleepStartBtn');
    const cancelBtn = document.getElementById('sleepCancelBtn');
    const addBtn = document.getElementById('sleepAddBtn');
    const durationRow = document.getElementById('sleepDurationRow');
    const chartEl = document.getElementById('sleepCardChart');
    
    if (!wrapper) return;
    
    // [v7.18.0] 经典模式：使用CSS变量设置动态渐变颜色
    // [v9.36.5] 小睡优先视图：按小睡收益配色，否则按夜间
    if (!document.body.classList.contains('glass-mode')) {
        // [v9.36.6] 统一渐变入口：与条形图共用 getSleepCardSelection，背景/条形永远一致；当天无记录→蓝灰
        const colors = getSleepCardGradient();
        wrapper.style.setProperty('--card-gradient-start', colors.start);
        wrapper.style.setProperty('--card-gradient-end', colors.end);
        // 添加方向类（由updateCardGradientDirections统一控制）
        updateCardGradientDirections();
    }
    
    // [v7.16.0] 补录按钮：未在睡眠中时显示
    if (addBtn) {
        addBtn.style.display = !sleepState.isSleeping ? '' : 'none';
    }

    // [v9.41.0] 导入按钮：实际睡眠数据开关打开、且未在睡眠中时显示（与补录左右对称）
    const importBtn = document.getElementById('sleepImportBtn');
    if (importBtn) {
        importBtn.style.display = (sleepSettings.preciseSleepEnabled === true && !sleepState.isSleeping) ? '' : 'none';
    }
    
    // 更新状态
    wrapper.classList.remove('sleeping', 'napping');
    
    if (sleepState.isSleeping) {
        wrapper.classList.add('sleeping');
        statusEl.textContent = '睡眠中';
        // [v7.26.2] 收起状态下点击"睡眠中"标签可结束睡眠
        const isSleepExpanded = wrapper.classList.contains('expanded');
        statusEl.style.cursor = isSleepExpanded ? '' : 'pointer';
        statusEl.onclick = isSleepExpanded ? null : function(e) { e.stopPropagation(); endUnifiedSleep(); };
        startBtn.textContent = '结束睡眠';
        startBtn.onclick = function(e) { e.stopPropagation(); endUnifiedSleep(); };
        if (cancelBtn) {
            cancelBtn.style.display = '';
            cancelBtn.onclick = function(e) { e.stopPropagation(); cancelSleep(); };
        }
        if (chartEl) chartEl.style.display = 'none';
        if (durationRow) {
            durationRow.style.display = '';
            updateSleepDurationDisplay();
        }
    } else {
        // [v7.16.0] 收起时显示"开始睡眠"可点击快捷入睡，展开时显示"未开始"
        const isExpanded = wrapper.classList.contains('expanded');
        statusEl.textContent = isExpanded ? '未开始' : '开始睡眠';
        statusEl.style.cursor = isExpanded ? '' : 'pointer';
        statusEl.onclick = isExpanded ? null : function(e) { e.stopPropagation(); startUnifiedSleep(); };
        startBtn.textContent = '开始睡眠';
        startBtn.onclick = function(e) { e.stopPropagation(); startUnifiedSleep(); };
        if (cancelBtn) cancelBtn.style.display = 'none';
        if (durationRow) durationRow.style.display = 'none';
        updateSleepCardChart();
    }
}

// [v7.16.0] 更新睡眠时长显示（统一模式）
function updateSleepDurationDisplay() {
    const durationValue = document.getElementById('sleepDurationValue');
    if (!durationValue) return;
    
    if (!sleepState.isSleeping || !sleepState.sleepStartTime) return;
    
    const now = Date.now();
    const durationMs = now - sleepState.sleepStartTime;
    const totalSeconds = Math.floor(durationMs / 1000);
    const totalMinutes = Math.floor(totalSeconds / 60);
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    const secs = totalSeconds % 60;
    
    // 1小时内显示"xx分xx秒"，超过1小时显示"xx小时xx分"
    if (hours < 1) {
        durationValue.textContent = `${mins}分钟${secs}秒`;
    } else {
        durationValue.textContent = `${hours}小时${mins}分钟`;
    }
}

// [v7.9.0] 获取睡眠周期日期
// 规则：凌晨入睡（0:00-12:00）算作前一天的睡眠
// 例如：1月25日凌晨2:30入睡 → 算作1月24日的睡眠
function getSleepCycleDate(timestamp) {
    const date = new Date(timestamp);
    const hour = date.getHours();
    
    // 凌晨0:00-11:59入睡，算作前一天的睡眠周期
    if (hour < 12) {
        date.setDate(date.getDate() - 1);
    }
    
    return getLocalDateString(date);
}

// [v10.0.0] 获取指定日期的睡眠记录（纯云端化：权威源为 tb_transaction）
// [v7.9.0] 使用睡眠周期日期匹配（凌晨入睡算前一天）
function getSleepRecordForDate(dateStr) {
    if (typeof transactions === 'undefined' || !Array.isArray(transactions)) return null;

    const tx = [...transactions].reverse().find(t => {
        if (!t || !t.sleepData || !t.sleepData.startTime) return false;
        // [v7.16.0] 仅匹配夜间睡眠记录（排除小睡）
        if (t.sleepData.sleepType === 'nap') return false;
        // [v9.41.0] 只排除"仅对照"的设备数据（正式记录角色的设备数据要能作为该夜记录被返回）
        if (isSleepReferenceTx(t)) return false;
        // [v7.9.0] 使用睡眠周期日期匹配（凌晨入睡算前一天）
        const cycleDate = getSleepCycleDate(t.sleepData.startTime);
        return cycleDate === dateStr;
    });

    if (!tx) return null;

    const startTime = Number(tx.sleepData.startTime);
    const wakeTime = Number(tx.sleepData.wakeTime);
    const signedReward = (tx.type === 'earn' ? 1 : -1) * Math.round((tx.amount || 0) / 60);
    return {
        date: dateStr,
        sleepStartTime: startTime,
        wakeTime: wakeTime,
        durationMinutes: Number(tx.sleepData.durationMinutes) || 0,
        amount: Number(tx.amount) || 0,
        type: tx.type,
        timestamp: Number(tx.timestamp) || 0,
        reward: signedReward,
        details: tx.sleepData.details || null,
        // [v9.41.1] 补齐轨道身份：source='device' 即实际睡眠；isReference=true 即"仅对照、不计奖"
        // 缺这两个字段，下游（报告 / 导出 / AI）分不清"记录睡眠"与"实际睡眠"
        source: tx.sleepData.source || '',
        deviceName: tx.sleepData.deviceName || '',
        isReference: isSleepReferenceTx(tx)
    };
}

// [v9.42.x-sync] 已删除 syncSleepStateFromCloud()：读取 v9.8.0 起已不存在的
// deviceSleepState[currentDeviceId] 老字段，全库 0 调用。

// [v7.9.8] 改为 async 以支持等待云端同步
// [v9.36.5] 睡眠展示归属改为"结束时间"：今天结束的大小睡眠均显示为今天（仅影响展示，不动记账/记录逻辑）
function getSleepEndDateStr(tx) {
    let end = Number(tx.sleepData?.wakeTime);
    if (!end) {
        const st = Number(tx.sleepData?.startTime || tx.timestamp);
        end = st + (Number(tx.sleepData?.durationMinutes) || 0) * 60000;
    }
    return getLocalDateString(new Date(end));
}

// [v9.43.x] 睡眠交易的身份标签（撤回确认文案用）；非睡眠交易返回 null
// 判定复用全库唯一入口 isSleepReferenceTx，禁止各自判断 isReference
function getSleepTxIdentityLabel(tx) {
    if (!tx || !tx.sleepData) return null;
    if (tx.sleepData.sleepType === 'nap') return '日间小睡';
    const isRef = (typeof isSleepReferenceTx === 'function')
        ? isSleepReferenceTx(tx)
        : (tx.sleepData.isReference === true);
    if (isRef) return '参考记录（仅对照）';
    if (tx.sleepData.source === 'device') return '实际睡眠（设备导入）';
    return '记录睡眠';
}

// 按"结束日期"查询夜间睡眠记录（展示用）
function getSleepRecordByEndDate(dateStr) {
    if (typeof transactions === 'undefined' || !Array.isArray(transactions)) return null;
    const tx = [...transactions].reverse().find(t =>
        t && t.sleepData && t.sleepData.sleepType !== 'nap' && t.sleepData.startTime &&
        !isSleepReferenceTx(t) &&                    // [v9.41.0] 只排除"仅对照"的设备数据
        getSleepEndDateStr(t) === dateStr
    );
    if (!tx) return null;
    const startTime = Number(tx.sleepData.startTime);
    const wakeTime = Number(tx.sleepData.wakeTime);
    const signedReward = (tx.type === 'earn' ? 1 : -1) * Math.round((tx.amount || 0) / 60);
    return {
        date: dateStr,
        sleepStartTime: startTime,
        wakeTime: wakeTime,
        durationMinutes: Number(tx.sleepData.durationMinutes) || 0,
        amount: Number(tx.amount) || 0,
        type: tx.type,
        timestamp: Number(tx.timestamp) || 0,
        reward: signedReward,
        details: tx.sleepData.details || null,
        // [v9.41.1] 补齐轨道身份：source='device' 即实际睡眠；isReference=true 即"仅对照、不计奖"
        // 缺这两个字段，下游（报告 / 导出 / AI）分不清"记录睡眠"与"实际睡眠"
        source: tx.sleepData.source || '',
        deviceName: tx.sleepData.deviceName || '',
        isReference: isSleepReferenceTx(tx)
    };
}

// [v7.4.2] 获取最近一次已结束的夜间睡眠：优先"今天结束"，其次"昨天结束"
function getYesterdaySleepRecord() {
    const today = getSleepRecordByEndDate(getLocalDateString(new Date()));
    if (today) return today;
    const y = new Date();
    y.setDate(y.getDate() - 1);
    return getSleepRecordByEndDate(getLocalDateString(y));
}

// [v9.36.5] 睡眠卡片统一选择器：背景配色与条形图共用同一判定，保证二者永远一致
// [v9.36.6] 改为「今日聚焦」：只取"今天结束"的睡眠/小睡；当天无任何记录 → 空态（卡片恢复默认蓝灰）
// 判定优先级：今天小睡 > 今天夜间(含补录) > 空
function getSleepCardSelection() {
    const todayStr = getLocalDateString(new Date());
    const napOf = (s) => transactions.filter(tx =>
        tx.sleepData?.sleepType === 'nap' && tx.type === 'earn' &&
        getSleepEndDateStr(tx) === s
    );
    const todayNaps = napOf(todayStr);
    if (todayNaps.length) return { mode: 'nap', records: todayNaps };
    const todayNight = getSleepRecordByEndDate(todayStr);
    if (todayNight) return { mode: 'night', record: todayNight };
    return { mode: 'empty' };
}

// [v9.36.5] 小睡优先：优先"今天结束"的小睡，其次"昨天结束"
// [v9.42.x-nap] 不再按 amount>0 过滤：未达标小睡也产生记录（amount=0），必须显示
function getYesterdayNapRecords() {
    const todayStr = getLocalDateString(new Date());
    const byEnd = (s) => transactions.filter(tx =>
        tx.sleepData?.sleepType === 'nap' && tx.type === 'earn' &&
        getSleepEndDateStr(tx) === s
    );
    const todayNaps = byEnd(todayStr);
    if (todayNaps.length) return todayNaps;
    const y = new Date();
    y.setDate(y.getDate() - 1);
    return byEnd(getLocalDateString(y));
}

// [v9.36.6] 奖惩等级统一判定（卡片背景渐变 与 卡片条形图 共用，保证二者颜色永远一致）
// 无惩罚：≥1h→翠绿(1)、>0→天蓝(2)、=0→天蓝(2)（0收益既非奖励也非惩罚，不再按惩罚色兜底）
// 有惩罚：≥1h→砖红(4)、<1h→琥珀(3)
function napRewardLevel(rewardMinutes, isPenalty) {
    if (!isPenalty) return rewardMinutes >= 60 ? 1 : (rewardMinutes > 0 ? 2 : 2);
    return rewardMinutes >= 60 ? 4 : 3;
}

// 等级 → 卡片配色（与夜间 getSleepGradientColorsFromLastRecord 同阈值同色系）
function _sleepCardLevelColors(level, isFlat) {
    const map = {
        1: ['#27ae60', isFlat ? '#27ae60' : '#16a085'],
        2: ['#3498db', isFlat ? '#3498db' : '#1a6dad'],
        3: ['#f39c12', isFlat ? '#f39c12' : '#d35400'],
        4: ['#e74c3c', isFlat ? '#e74c3c' : '#922b21']
    };
    const c = (map[level] || map[2]);
    return { start: c[0], end: c[1], level };
}

// [v9.36.6] 睡眠卡片背景渐变统一入口：与条形图共用 getSleepCardSelection，保证背景/条形二者一致
// 今天小睡 → 小睡收益配色；今天夜间 → 夜间奖惩配色；当天无记录 → 默认蓝灰（level 0）
function getSleepCardGradient() {
    const isFlat = typeof getGradientStyle === 'function' && getGradientStyle() === 'flat';
    const sel = getSleepCardSelection();
    if (sel.mode === 'nap') {
        let rewardMinutes = 0, isPenalty = false;
        sel.records.forEach(tx => {
            const raw = tx.amount != null ? Number(tx.amount) / 60 : Math.abs(Number(tx.reward) || 0);
            rewardMinutes += Number.isFinite(raw) ? raw : 0;   // [v9.36.5] 防护 NaN
            if (tx.type === 'spend') isPenalty = true;
        });
        return _sleepCardLevelColors(napRewardLevel(rewardMinutes, isPenalty), isFlat);
    }
    if (sel.mode === 'night') {
        const r = sel.record;
        const rewardMinutes = r.amount ? (r.amount / 60) : Math.abs(r.reward || 0);
        const isPenalty = r.type ? (r.type === 'spend') : ((r.reward || 0) < 0);
        return _sleepCardLevelColors(napRewardLevel(rewardMinutes, isPenalty), isFlat);
    }
    // 当天无任何睡眠/小睡 → 恢复默认蓝灰背景
    return { start: '#2e4a6e', end: isFlat ? '#2e4a6e' : '#1a2f47', level: 0 };
}

// [v9.36.5] 小睡优先：卡片条形图仅展示昨日各次小睡（0~24h 时间轴，主蓝色）
function renderSleepCardNapBars(napRecords) {
    const fmt = (ts) => { const d = new Date(ts); return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0'); };

    // [v9.36.5] 标签改为类型（睡眠/小睡），不再显示日期归属
    let napDateLabel = '小睡';

    // [v9.36.5] 计划轴：用午睡计划时段(默认12:00~14:00)建轴，实际小睡条按真实钟点映射（与夜间23:00/08:00完全同款）
    const parseTimeToHours = (t) => { const p = (t || '12:00').split(':').map(Number); return (p[0] || 12) + (p[1] || 0) / 60; };
    const napPlanStartStr = sleepSettings.napPlanStart || '12:00';
    const napPlanEndStr = sleepSettings.napPlanEnd || '14:00';
    const planStartH = parseTimeToHours(napPlanStartStr);
    const planEndH = parseTimeToHours(napPlanEndStr);

    // 坐标轴范围：与夜间**同一套比例公式**（SLEEP_AXIS_EDGE_RATIO），
    // 小睡时段短，边距自然按比例缩到 40min，虚拟线观感与夜间一致
    const napAxisBufferH = sleepAxisEdgeHour(planEndH - planStartH, SLEEP_AXIS_EDGE_RATIO);
    const axisStartHour = planStartH - napAxisBufferH;
    const axisEndHour = planEndH + napAxisBufferH;
    let axisTotalHours;
    if (axisEndHour < axisStartHour || (axisEndHour < 12 && axisStartHour > 12)) {
        axisTotalHours = (24 - axisStartHour) + axisEndHour;
    } else {
        axisTotalHours = axisEndHour - axisStartHour;
    }
    // 计划开始 / 结束（虚线）在轴内位置 = 计划时刻在刻度上的真实位置（与夜间同一公式）
    const planStartPct = (napAxisBufferH / axisTotalHours) * 100;
    const planEndPct = ((axisTotalHours - napAxisBufferH) / axisTotalHours) * 100;

    const timeToPercent = (timestamp) => {
        const d = new Date(timestamp);
        let hour = d.getHours() + d.getMinutes() / 60;
        if (hour < axisStartHour) hour += 24;
        let rel = hour - axisStartHour;
        rel = Math.max(0, Math.min(rel, axisTotalHours));
        return (rel / axisTotalHours) * 100;
    };

    // 汇总展示信息（仅展示，不影响收益）
    let totalMin = 0, rewardMin = 0;
    let isPenalty = false;
    napRecords.forEach(tx => {
        totalMin += tx.sleepData?.durationMinutes || 0;
        const raw = tx.amount != null ? Number(tx.amount) / 60 : (Number(tx.reward) || 0);
        const v = Number.isFinite(raw) ? raw : 0;   // [v9.36.5] 防护 NaN
        rewardMin += v;
        if (tx.type === 'spend') isPenalty = true;
    });
    const durStr = totalMin >= 60
        ? Math.floor(totalMin / 60) + 'h' + (totalMin % 60 ? totalMin % 60 + 'm' : '')
        : totalMin + 'm';
    // [v9.42.x-nap] 0 金额＝未达标记录（仍要显示），文案改为"未达标"，配色沿用 level-2 天蓝
    const rewardStr = rewardMin === 0
        ? '未达标'
        : (rewardMin >= 0 ? '+' : '-') + (Math.abs(rewardMin) / 60).toFixed(1) + 'h';
    // [v9.36.6] 等级统一判定（与背景渐变 napRewardLevel 一致，0 收益不再落入惩罚色）
    let barLevelClass = 'level-' + napRewardLevel(rewardMin, isPenalty);

    // 实际小睡条：按真实钟点映射到计划轴（左边会有未睡空余，右边可略微超出计划结束）
    // [v9.41.1] 小睡时长普遍较短 → 入睡/醒来时间移到**条形外**（贴条形两端、向条外延伸），
    // 条形内只留时长。否则两个时间会被挤在窄条里（曾出现 "13:1313:44" 这类粘连）。
    let inner = '';
    let outside = '';
    napRecords.forEach(tx => {
        const stMs = new Date(tx.sleepData?.startTime || tx.timestamp).getTime();
        const dMin = tx.sleepData?.durationMinutes || 0;
        const wtMs = tx.sleepData?.wakeTime ? new Date(tx.sleepData.wakeTime).getTime() : (stMs + dMin * 60000);
        const s = timeToPercent(stMs), e = timeToPercent(wtMs);
        const w = Math.max(e - s, 4);
        const durTxt = dMin >= 60 ? Math.floor(dMin / 60) + 'h' + (dMin % 60 ? dMin % 60 + 'm' : '') : dMin + 'm';
        // 条内只留时长（center-only 让它居中）
        inner += `<div class="sleep-card-bar ${barLevelClass} center-only" style="left:${s}%;width:${w}%;">
            <span class="sleep-card-bar-text">${durTxt}</span>
        </div>`;
        // 条外：入睡贴条形左端向左排、醒来贴条形右端向右排（越界由 clampSleepCardTimeLabels 收口）
        outside += `<span class="sleep-card-time outside anchor-right" style="left:${s}%">${fmt(stMs)}</span>`;
        outside += `<span class="sleep-card-time outside anchor-left" style="left:${e}%">${fmt(wtMs)}</span>`;
    });

    return `<div class="sleep-card-bar-row">
        <div class="sleep-card-bar-label">${napDateLabel}</div>
        <div class="sleep-card-bar-container">
            <div class="sleep-card-bar-marker bedtime" style="left:${planStartPct}%"></div>
            <div class="sleep-card-bar-marker waketime" style="left:${planEndPct}%"></div>
            ${inner}
            ${outside}
        </div>
        <div class="sleep-card-bar-reward">${rewardStr}</div>
    </div>
    <div class="sleep-card-axis">
        <span style="left:calc(28px + (100% - 60px) * ${planStartPct / 100})">${formatSettingClockHM(napPlanStartStr)}</span>
        <span style="left:calc(28px + (100% - 60px) * ${planEndPct / 100})">${formatSettingClockHM(napPlanEndStr)}</span>
    </div>`;
}

// [v7.16.0] 更新睡眠卡片内嵌昨日条形图
function updateSleepCardChart() {
    const chartEl = document.getElementById('sleepCardChart');
    if (!chartEl) return;

    if (sleepState.isSleeping) {
        chartEl.style.display = 'none';
        return;
    }
    chartEl.style.display = '';

    // [v9.36.5] 统一选择器：背景与条形图同一判定。小睡→小睡条形图；夜间→夜间条形图；空→空态
    const _sel = getSleepCardSelection();
    if (_sel.mode === 'nap') {
        chartEl.innerHTML = renderSleepCardNapBars(_sel.records);
        // [v9.41.1] 小睡的入睡/醒来时间现在也在条形外，同样需要防截断收口
        clampSleepCardTimeLabels(chartEl);
        requestAnimationFrame(function () { clampSleepCardTimeLabels(chartEl); });
        return;
    }
    const record = _sel.mode === 'night' ? _sel.record : null;

    // 解析计划时间
    const parseTimeToHours = (timeStr) => {
        const [h, m] = timeStr.split(':').map(Number);
        return h + m / 60;
    };
    const plannedBedHour = parseTimeToHours(sleepSettings.plannedBedtime);
    const plannedWakeHour = parseTimeToHours(sleepSettings.plannedWakeTime);

    // 坐标轴范围：计划入睡/起床各外扩一个「按比例算出的边距」（不是固定 1h —— 见 sleepAxisEdgeHour 注释）
    let plannedSpanHour = plannedWakeHour - plannedBedHour;
    if (plannedSpanHour <= 0) plannedSpanHour += 24;         // 跨零点
    const axisEdgeHour = sleepAxisEdgeHour(plannedSpanHour, SLEEP_AXIS_EDGE_RATIO);
    const axisStartHour = plannedBedHour - axisEdgeHour;
    const axisEndHour = plannedWakeHour + axisEdgeHour;
    let axisTotalHours;
    if (axisEndHour < axisStartHour || (axisEndHour < 12 && axisStartHour > 12)) {
        axisTotalHours = (24 - axisStartHour) + axisEndHour;
    } else {
        axisTotalHours = axisEndHour - axisStartHour;
    }

    // 计划虚线（及其下方时间标注）= 计划时刻在这条刻度上的真实位置
    const bedtimePercent = (axisEdgeHour / axisTotalHours) * 100;
    const waketimePercent = ((axisTotalHours - axisEdgeHour) / axisTotalHours) * 100;

    const timeToPercent = (timestamp, isWakeTime = false) => {
        const d = new Date(timestamp);
        let hour = d.getHours() + d.getMinutes() / 60;
        if (!isWakeTime && hour > axisEndHour && hour < axisStartHour) hour -= 24;
        if (isWakeTime && hour < axisStartHour && axisStartHour > 12) hour += 24;
        let relativeHour;
        if (hour >= axisStartHour) {
            relativeHour = hour - axisStartHour;
        } else {
            relativeHour = (24 - axisStartHour) + hour;
        }
        relativeHour = Math.max(0, Math.min(relativeHour, axisTotalHours));
        return (relativeHour / axisTotalHours) * 100;
    };

    const formatTimeHM = (timestamp) => {
        const d = new Date(timestamp);
        return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
    };

    let html = '';

    if (record && record.sleepStartTime && record.wakeTime) {
        // [v9.36.5] 标签改为类型「睡眠」，不再显示日期归属
        const sleepDateLabel = '睡眠';

        // ===== [v9.41.1] 按「角色」取该夜的两条睡眠 =====
        // 实心条 = 记录睡眠（用户给的时刻）；精确竖虚线 = 实际睡眠（设备实测）。
        // 差值恒为「实际 − 记录」，与「奖励依据」设置无关 —— 否则依据=实际时，
        // 虚线会标在记录时刻上、标签却写"实际比记录晚 10 分钟"，位置与标注错位。
        // 未开启开关 / 该夜只有一条 → 全部回退到计奖那条，渲染与本功能上线前完全一致。
        let barBedMs = record.sleepStartTime, barWakeMs = record.wakeTime;
        let barDurMin = record.durationMinutes || 0;
        let precise = null;
        if (sleepSettings.preciseSleepEnabled === true && record.date) {
            const tk = getSleepTracksByRole(record.date);
            const roleRec = tk.record || tk.credited;   // 记录条；该夜没有记录睡眠时回退到计奖那条
            const roleDev = tk.device;                  // 实际睡眠条
            if (roleRec) {
                barBedMs = roleRec.startTime;
                barWakeMs = roleRec.wakeTime;
                // [v9.41.1] 时长必须与条的跨度同源：v9.41.0 曾"跨度画记录条、字写参考轨时长"（对不上）
                barDurMin = roleRec.durationMinutes ||
                    Math.max(0, Math.round((barWakeMs - barBedMs) / 60000));
            }
            if (roleDev && roleRec) {
                precise = {
                    startTime: roleDev.startTime,
                    wakeTime: roleDev.wakeTime,
                    diffBedMin: Math.round((roleDev.startTime - roleRec.startTime) / 60000),
                    diffWakeMin: Math.round((roleDev.wakeTime - roleRec.wakeTime) / 60000)
                };
            }
        }

        const startPercent = timeToPercent(barBedMs, false);
        const endPercent = timeToPercent(barWakeMs, true);
        const width = Math.max(endPercent - startPercent, 10);
        const durationMin = barDurMin || Math.max(0, Math.round((barWakeMs - barBedMs) / 60000));
        const h = Math.floor(durationMin / 60);
        const m = durationMin % 60;
        const durationStr = m > 0 ? `${h}h${m}m` : `${h}h`;
        const actualBed = formatSleepTimeInputHM(barBedMs);
        const actualWake = formatSleepTimeInputHM(barWakeMs);
        const reward = record.reward || 0;
        const rewardSign = reward >= 0 ? '+' : '-';
        const rewardH = (Math.abs(reward) / 60).toFixed(1);
        const rewardText = `${rewardSign}${rewardH}h`;
        
        // [v7.18.0] 根据奖惩等级确定条形图颜色 (1h=60分钟为区间)
        // [v7.20.1-fix] 修复：record 可能没有 amount/type，回退到 reward 正负判断
        let barLevelClass = '';
        const rewardMinutes = record.amount ? (record.amount / 60) : Math.abs(reward);
        const isPenalty = record.type ? (record.type === 'spend') : (reward < 0);
        if (!isPenalty && rewardMinutes >= 60) {
            barLevelClass = 'level-1'; // 大奖励-翠绿
        } else if (!isPenalty && rewardMinutes > 0) {
            barLevelClass = 'level-2'; // 小奖励-蓝紫
        } else if (isPenalty && rewardMinutes < 60) {
            barLevelClass = 'level-3'; // 小惩罚-橙红
        } else {
            barLevelClass = 'level-4'; // 大惩罚-深红
        }

        // [v9.41.1] precise / barBedMs / barWakeMs / barDurMin 已在上面按「角色」算好
        // 该夜只有一条睡眠记录（或开关关闭）→ precise 为 null → 完全走原渲染，零变化

        // 缺口避让：条外标签若贴近容器边缘会导致文字溢出被裁，退化为贴边显示
        const LABEL_PCT = 7;
        let recStartCls = 'outside anchor-right', recStartPos = startPercent;
        if (startPercent < LABEL_PCT) { recStartCls = 'outside anchor-left'; recStartPos = 0; }
        let recEndCls = 'outside anchor-left', recEndPos = endPercent;
        if (endPercent > 100 - LABEL_PCT) { recEndCls = 'outside anchor-right'; recEndPos = 100; }

        html += `<div class="sleep-card-bar-row">`;
        html += `<div class="sleep-card-bar-label">${sleepDateLabel}</div>`;
        // 容器带奖惩等级类 → 参考轨虚线色由它统一驱动（见 main.css）
        html += `<div class="sleep-card-bar-container ${barLevelClass}">`;
        html += `<div class="sleep-card-bar-marker bedtime" style="left:${bedtimePercent}%"></div>`;
        html += `<div class="sleep-card-bar-marker waketime" style="left:${waketimePercent}%"></div>`;

        if (precise) {
            const pStart = timeToPercent(precise.startTime, false);
            const pEnd = timeToPercent(precise.wakeTime, true);

            // 实际睡眠区间的两条竖直虚线（颜色=比条形深一档，由容器 level 类决定）
            html += `<div class="sleep-card-bar-marker precise" style="left:${pStart}%"></div>`;
            html += `<div class="sleep-card-bar-marker precise" style="left:${pEnd}%"></div>`;
            // 记录条：只留时长文字（时间让位给条外的记录时间与条内的差值）
            html += `<div class="sleep-card-bar ${barLevelClass} center-only" style="left:${startPercent}%;width:${width}%;">`;
            html += `<span class="sleep-card-bar-text">${durationStr}</span>`;
            html += `</div>`;
            // 条外：记录时间（右端贴条形 / 左端贴条形，向条外延伸）
            html += `<span class="sleep-card-time ${recStartCls}" style="left:${recStartPos}%">${actualBed}</span>`;
            html += `<span class="sleep-card-time ${recEndCls}" style="left:${recEndPos}%">${actualWake}</span>`;
            // [v9.41.1] 条内：实际时刻「值替换」为它与记录时间的差值（位置/锚点/字号/颜色均不变）
            html += `<span class="sleep-card-time inside anchor-left" style="left:${pStart}%">${formatSleepDelta(precise.diffBedMin)}</span>`;
            html += `<span class="sleep-card-time inside anchor-right" style="left:${pEnd}%">${formatSleepDelta(precise.diffWakeMin)}</span>`;
        } else {
            html += `<div class="sleep-card-bar ${barLevelClass}" style="left:${startPercent}%;width:${width}%;">`;
            html += `<span class="sleep-card-bar-time">${actualBed}</span>`;
            html += `<span class="sleep-card-bar-text">${durationStr}</span>`;
            html += `<span class="sleep-card-bar-time">${actualWake}</span>`;
            html += `</div>`;
        }
        html += `</div>`;
        html += `<div class="sleep-card-bar-reward">${rewardText}</div>`;
        html += `</div>`;

        // 计划时间轴：始终渲染
        // [v9.41.0] 曾试过"有精确数据时整行隐藏并回收空间"，已按用户要求回退——计划时间行保持原样显示
        html += `<div class="sleep-card-axis">`;
        html += `<span style="left:calc(28px + (100% - 60px) * ${bedtimePercent / 100})">${formatSettingClockHM(sleepSettings.plannedBedtime)}</span>`;
        html += `<span style="left:calc(28px + (100% - 60px) * ${waketimePercent / 100})">${formatSettingClockHM(sleepSettings.plannedWakeTime)}</span>`;
        html += `</div>`;
    } else {
        html += `<div class="sleep-card-empty">最近无睡眠记录</div>`;
    }

    chartEl.innerHTML = html;
    clampSleepCardTimeLabels(chartEl);
    // 卡片处于隐藏态时量不到容器宽度 → 下一帧再试一次（重复调用是幂等的）
    requestAnimationFrame(function () { clampSleepCardTimeLabels(chartEl); });
}

// [v9.41.1] 条外时间标签防截断（渲染后按**实际像素**收口）
// 起因：条外的入睡/醒来时间采用「右端/左端贴合条形端点、向条外延伸」的画法。
// 当记录入睡早于计划入睡时（条形左端贴近容器左缘），向左延伸的入睡时间会溢出容器被裁掉，
// 表现为「入睡时间只显示后半截」。原先的 LABEL_PCT 是**固定百分比**阈值，
// 换算成像素后在窄容器上并不够用（标签宽度是固定的 px），所以仍会漏判。
// 这里在渲染完成后按真实像素复核：越界就把标签平移回容器内（此时它就"从条形图最左侧开始"，
// 不再强行右端贴合）；空间足够时一个像素都不动，观感与原来完全一致。
function clampSleepCardTimeLabels(chartEl) {
    if (!chartEl || !chartEl.querySelectorAll) return;
    chartEl.querySelectorAll('.sleep-card-bar-container').forEach(function (box) {
        const b = box.getBoundingClientRect();
        if (!b.width) return;
        const kept = [];
        box.querySelectorAll('.sleep-card-time').forEach(function (el) {
            el.style.display = '';
            el.style.marginLeft = '';
        });
        box.querySelectorAll('.sleep-card-time').forEach(function (el) {
            const r = el.getBoundingClientRect();
            if (!r.width) return;
            let dx = 0;
            if (r.left < b.left - 0.5) {
                dx = b.left - r.left;                 // 左侧越界 → 整体右推（此时它从容器最左侧开始）
            } else if (r.right > b.right + 0.5) {
                dx = b.right - r.right;               // 右侧越界 → 整体左拉
            }
            if (dx) el.style.marginLeft = dx + 'px';
            // [v9.41.1] 同一次小睡存在多次时，条外标签会互相重叠 → 隐去后出现的那个
            const r2 = el.getBoundingClientRect();
            for (let i = 0; i < kept.length; i++) {
                const k = kept[i];
                if (r2.left < k.right - 0.5 && r2.right > k.left + 0.5) { el.style.display = 'none'; return; }
            }
            kept.push(r2);
        });
    });
}

// [v7.4.2] 显示睡眠详细报告
// [v7.9.8] 改进：添加日期显示、通透模式样式优化（使用白色+阴影）
// [v7.13.0] 显示睡眠报告弹窗

// [v7.13.0] 从睡眠记录重构完整的结算结果（强力修复：确保任何记录都能显示完整明细）
function rebuildSleepResultFromRecord(record) {
    if (!record || !record.sleepStartTime || !record.wakeTime) return null;

    // [v9.41.1] 参考轨（仅对照、不计奖）本来就没有结算明细。
    // 旧代码在这里"拿时间现算一份奖惩"，会让报告给参考轨显示一个根本不存在的奖励分。
    if (record.isReference === true) return null;

    // 如果记录已有完整的 details，直接使用（账本口径 = 真实入账）
    if (record.details && record.details.totalReward !== undefined) {
        return record.details;
    }

    // 否则，从时间信息重新计算
    return calculateSleepReward(record.sleepStartTime, record.wakeTime);
}

// [v7.13.0] 从条形图元素中解析记录数据并显示报告（强力修复点击问题）
// [v9.41.1] 收敛为一套报告渲染：7 日图点行不再走旧版 showSleepReportModal ——
// 旧版不乘倍率（与现役卡片报告口径不一致），且参考轨会被现算成假分数。
function showSleepReportModalFromElement(element) {
    try {
        const recordData = element.getAttribute('data-record');
        if (!recordData) {
            console.error('[showSleepReportModalFromElement] 未找到记录数据');
            return;
        }
        const record = JSON.parse(decodeURIComponent(recordData));
        const dateStr = record.date || (record.sleepStartTime ? getSleepCycleDate(record.sleepStartTime) : null);
        if (!dateStr) { showSleepReportModal(record); return; }   // 兜底：极老数据缺归属日
        // [v9.42.x-nap] 记录与奖励脱钩：未达标小睡也写记录（amount=0），这里只按类型判断
        const napList = (Array.isArray(transactions) ? transactions : []).filter(tx =>
            tx && tx.sleepData && tx.sleepData.sleepType === 'nap' && tx.type === 'earn' &&
            getSleepEndDateStr(tx) === dateStr
        );
        _sleepCardReportCtx = {
            // 重新按归属日取一次：data-record 是序列化的快照，字段可能已过期
            nightRecord: getSleepRecordByEndDate(dateStr) || record,
            napRecords: napList,
            hasNight: true,
            hasNap: napList.length > 0
        };
        renderSleepCardReportModal('night');
    } catch (e) {
        console.error('[showSleepReportModalFromElement] 解析记录数据失败:', e);
        showToast('⚠️ 无法显示睡眠报告：数据解析错误');
    }
}

// 近7日小睡条形图点击：复用夜间图表的报告弹窗（同打开/关闭方式），按"结束日"取当日小睡
function showNapReportModalForDate(element) {
    try {
        const dateStr = element.getAttribute('data-date');
        if (!dateStr) { console.error('[showNapReportModalForDate] 缺少归属日'); return; }
        const napList = (Array.isArray(transactions) ? transactions : []).filter(tx =>
            tx && tx.sleepData && tx.sleepData.sleepType === 'nap' && tx.type === 'earn' &&
            getSleepEndDateStr(tx) === dateStr
        );
        const nightRecord = getSleepRecordByEndDate(dateStr);
        _sleepCardReportCtx = {
            nightRecord: nightRecord,
            napRecords: napList,
            hasNight: !!nightRecord,
            hasNap: napList.length > 0
        };
        renderSleepCardReportModal('nap');
    } catch (e) {
        console.error('[showNapReportModalForDate] 打开小睡报告失败:', e);
        showToast('⚠️ 无法显示小睡报告：数据解析错误');
    }
}

// [v7.13.0] 显示睡眠报告弹窗（使用与结束睡眠时相同的显示逻辑）
// footerMode='known'：默认，仅"知道了"（7日条形图点行等场景）
// footerMode='custom'：睡眠卡片进入的"昨日睡眠"视图 —— 底部"查看最近7日/更改睡眠计划"，顶部带关闭按钮
// 该函数始终复用原报告弹窗的居中排版（大😴 +「睡眠报告(日期)」标题），仅底部按钮与关闭按钮因场景不同
function showSleepReportModal(record, footerMode = 'known') {
    // 防御性检查：确保记录数据完整
    if (!record || !record.sleepStartTime || !record.wakeTime) {
        // 自定义模式无记录时展示空态（含关闭+两操作按钮），其余场景维持原行为（静默跳过）
        if (footerMode === 'custom') { showEmptySleepOverview(); return; }
        console.warn('[showSleepReportModal] 睡眠记录数据不完整，跳过显示');
        return;
    }
    
    // 重构完整的结算结果（确保有明细数据）
    const result = rebuildSleepResultFromRecord(record);
    const durationMinutes = record.durationMinutes || 
        Math.floor((record.wakeTime - record.sleepStartTime) / 60000);
    
    const startStr = formatSleepTimeInputHM(record.sleepStartTime);
    const wakeStr = formatSleepTimeInputHM(record.wakeTime);
    const durationStr = fmtDurCompact(durationMinutes) || '0m';

    // [v7.9.8] 计算日期标签（显示具体日期而非固定"昨日"）
    // [v7.13.0] 增加星期显示，格式：今日 · 周一、昨日 · 周日、2月3日 · 周一
    const sleepDate = record.date || getSleepCycleDate(record.sleepStartTime);
    const today = getLocalDateString(new Date());
    const yesterday = getLocalDateString(new Date(Date.now() - 86400000));
    const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const weekDay = weekDays[new Date(record.sleepStartTime).getDay()];
    
    let dateLabel;
    if (sleepDate === today) {
        dateLabel = `今日 · ${weekDay}`;
    } else if (sleepDate === yesterday) {
        dateLabel = `昨日 · ${weekDay}`;
    } else {
        // 格式化为 M月D日 · 周一（使用 · 分隔更清晰）
        const [y, m, d] = sleepDate.split('-');
        dateLabel = `${parseInt(m)}月${parseInt(d)}日 · ${weekDay}`;
    }

    // [v7.13.0] 顶部：原报告弹窗的居中排版（大😴 + 标题），右上角按场景加关闭按钮
    // custom（睡眠卡片进入）带右上角关闭按钮；known（条形图点行）维持原样
    const closeBtnHtml = footerMode === 'custom'
        ? `<button class="close-btn" style="position:absolute; top:10px; right:10px;" onclick="document.getElementById('sleepReportModal').remove()">×</button>`
        : '';
    // 底部按钮：custom 为查看7日/改计划两操作按钮；known 维持"知道了"
    const footerHtml = footerMode === 'custom'
        ? `<div style="display:flex; gap:8px; margin-top:16px;">
                <button class="btn btn-secondary" style="flex:1;" onclick="document.getElementById('sleepReportModal').remove(); showNightSleepDetailModal();">查看最近7日</button>
                <button class="btn btn-primary" style="flex:1;" onclick="document.getElementById('sleepReportModal').remove(); showSleepSettingsModal();">更改睡眠计划</button>
            </div>`
        : `<button class="btn btn-primary" onclick="document.getElementById('sleepReportModal').remove()" style="width: 100%; margin-top: 16px;">知道了</button>`;

    const r = result || {};

    // 数值格式化工具（局部）
    // 总分：紧凑英文时分（如 +1h15m / -30m）
    function fmtHzm(m) {
        const v = Math.round(Number(m) || 0);
        const neg = v < 0, a = Math.abs(v);
        const h = Math.floor(a / 60), mi = a % 60;
        let s = h > 0 ? (h + 'h') : '';
        if (mi > 0) s += mi + 'm';
        else if (h === 0) s = '0m';
        return (neg ? '-' : (v > 0 ? '+' : '')) + s;
    }
    // 时长格式：HhMm（如 7h55m / 8h / 30m）
    function fmtDurCompact(m) {
        const h = Math.floor(m / 60), mi = m % 60;
        let s = h > 0 ? h + 'h' : '';
        if (mi > 0) s += mi + 'm';
        else if (h === 0) s = mi + 'm';
        return s;
    }
    // 分项结果（分钟尾缀，取整显示，保证不出现小数）
    function resText(v) { const rv = Math.round(v); return rv > 0 ? '+' + rv + 'm' : (rv < 0 ? rv + 'm' : '0m'); }
    function resCls(v) { return v > 0 ? 'good' : (v < 0 ? 'bad' : 'ok'); }

    // 基础总分 = 各分项【四舍五入后】之和，与结果列逐项取整严格一致（不出现小数、不溢出误差）
    const baseTotal = Math.round(r.bedtimeReward || 0) + Math.round(r.wakeReward || 0) + Math.round(r.toleranceBonus || 0) + Math.round(r.durationReward || 0);
    const totalClr = baseTotal >= 0 ? '#4CAF50' : '#F44336';

    // [v9.39.1] 已删除总分行右侧的「×倍率」徽标（用户要求：睡眠报告不再出现 × 与倍率）
    // 注：报告总分本身仍为各项相加的基准值，未乘倍率，显示口径与之前完全一致

    // 时长行：计划(含容差写进计划列) 与 实际
    const planDur = fmtDurCompact(sleepSettings.targetDurationMinutes) || '8h';
    const planTol = '±' + (sleepSettings.durationTolerance || 0) + 'm';
    const actualDur = fmtDurCompact(durationMinutes) || '0m';

    function rowHtml(name, plan, actual, val, tolText) {
        const color = val > 0 ? '#4CAF50' : (val < 0 ? '#F44336' : 'var(--text-color-light)');
        const nowrap = 'white-space:nowrap;';
        const tolSpan = tolText ? `<span style="color:var(--text-color-light)">${tolText}</span>` : '';
        return `<tr>
            <td style="text-align:center;padding:12px 4px;font-weight:600;font-size:0.9rem;${nowrap}">${name}</td>
            <td style="text-align:center;padding:12px 4px;font-size:0.9rem;${nowrap}">${plan}${tolSpan}</td>
            <td style="text-align:center;padding:12px 4px;font-weight:600;font-size:0.9rem;${nowrap}">${actual}</td>
            <td style="text-align:center;padding:12px 4px;font-weight:700;font-size:0.9rem;${nowrap}color:${color};">${resText(val)}</td>
        </tr>`;
    }

    // 项目列去除 emoji，节省空间拓宽内容列；时长容差并入计划列且不换行
    const rowsHtml =
        rowHtml('入睡', formatSettingClockHM(sleepSettings.plannedBedtime), startStr, r.bedtimeReward || 0) +
        rowHtml('起床', formatSettingClockHM(sleepSettings.plannedWakeTime), wakeStr, r.wakeReward || 0) +
        rowHtml('时长', planDur, actualDur, (r.toleranceBonus > 0 ? r.toleranceBonus : (r.durationReward || 0)), planTol);

    // 列名跟随该条记录的来源：记录 → 「记录」，设备 → 「实际」
    const actualColName = record.source === 'device' ? '实际' : '记录';
    const tableHtml = `
        <table style="width:100%;border-collapse:collapse;font-size:0.85rem;margin-top:4px;">
            <thead><tr>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">项目</th>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">计划</th>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">${actualColName}</th>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">差值</th>
            </tr></thead>
            <tbody>${rowsHtml}</tbody>
        </table>`;

    const totalHtml = `<div style="display:flex;align-items:center;justify-content:center;gap:12px;margin:14px 0 4px;">
        <span style="font-size:2rem;font-weight:700;color:${totalClr};">${fmtHzm(baseTotal)}</span>
    </div>`;

    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepReportModal';
    modal.innerHTML = `
        <div class="modal-content" style="text-align: center; max-width: 380px; position: relative;">
            ${closeBtnHtml}
            <div style="font-size: 2.4rem; margin-bottom: 6px;">😴</div>
            <h3 style="margin-bottom: 6px;">睡眠报告（${dateLabel}）</h3>
            <p class="text-muted" style="margin-bottom: 10px;">${startStr} ~ ${wakeStr} · ${durationStr}</p>
            ${totalHtml}
            ${tableHtml}
            ${footerHtml}
        </div>
    `;
    document.body.appendChild(modal);
}

// ==================== [v9.36.5] 睡眠卡片弹窗：小睡优先 + 夜间/小睡报告左右切换 ====================
// 与夜间报告弹窗样式完全一致；标题右侧 ‹ › 切换（复用近7日切换按钮样式）
let _sleepCardReportCtx = { hasNight: false, hasNap: false, napRecords: [], nightRecord: null };

function showSleepCardReportModal() {
    const napRecords = getYesterdayNapRecords();
    const nightRecord = getYesterdaySleepRecord();
    _sleepCardReportCtx = {
        hasNight: !!nightRecord,
        hasNap: napRecords.length > 0,
        napRecords: napRecords,
        nightRecord: nightRecord
    };
    // [v9.36.6] 初始模式跟随卡片选择器（getSleepCardSelection），保证"卡片显示什么，弹窗就先弹什么"
    // 卡片今天小睡→小睡报告；今天夜间→夜间报告；卡片为空（当天无记录）→按昨日小睡优先兜底
    const cardMode = getSleepCardSelection().mode;
    const initMode = cardMode === 'nap' ? 'nap'
        : (cardMode === 'night' ? 'night'
        : (_sleepCardReportCtx.hasNap ? 'nap' : 'night'));
    renderSleepCardReportModal(initMode);
}

function renderSleepCardReportModal(mode) {
    document.getElementById('sleepReportModal')?.remove();
    const ctx = _sleepCardReportCtx;
    ctx.currentMode = mode;

    let bodyHtml;
    if (mode === 'nap') {
        bodyHtml = ctx.hasNap ? buildSleepCardNapReportHtml() : buildSleepCardEmptyHtml('💤', '小睡', 'nap');
    } else {
        bodyHtml = ctx.hasNight ? buildSleepCardNightReportHtml() : buildSleepCardEmptyHtml('🌙', '夜间睡眠', 'night');
    }

    // [v9.36.5] 打开逻辑对齐：小睡报告 → 打开近7天小睡视图；夜间报告 → 近7天夜间视图
    const initWeekMode = mode === 'nap' ? 'nap' : 'night';

    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepReportModal';
    modal.onclick = function(e) { if (e.target === modal) modal.remove(); };
    modal.innerHTML = `
        <div class="modal-content" style="text-align: center; max-width: 380px; position: relative;">
            <button class="close-btn" style="position:absolute; top:10px; right:10px;" onclick="document.getElementById('sleepReportModal').remove()">×</button>
            ${bodyHtml}
            <div style="display:flex; gap:8px; margin-top:16px;">
                <button class="btn btn-secondary" style="flex:1;" onclick="document.getElementById('sleepReportModal').remove(); showNightSleepDetailModal('${initWeekMode}');">查看最近7日</button>
                <button class="btn btn-primary" style="flex:1;" onclick="document.getElementById('sleepReportModal').remove(); showSleepSettingsModal();">${mode === 'nap' ? '更改小睡计划' : '更改睡眠计划'}</button>
            </div>
        </div>`;
    document.body.appendChild(modal);
}

function switchSleepCardReport() {
    const ctx = _sleepCardReportCtx;
    renderSleepCardReportModal(_sleepCardReportCtx.currentMode === 'nap' ? 'night' : 'nap');
}

// 标题右侧 ⇄ 双箭头切换按钮（与"最近任务右侧/报告页每日详情"同款 ⇄ 样式，点击切换）
// 另一侧无数据时禁用
function sleepReportSwitchBtn(mode) {
    const targetMode = mode === 'nap' ? 'night' : 'nap';
    const disabled = targetMode === 'night' ? !_sleepCardReportCtx.hasNight : !_sleepCardReportCtx.hasNap;
    const style = disabled ? 'opacity:.35;pointer-events:none;' : '';
    const title = targetMode === 'night' ? '切换到夜间睡眠报告' : '切换到小睡报告';
    return `<button class="view-switch-btn" onclick="switchSleepCardReport()" title="${title}" style="${style}">⇄</button>`;
}

// 标题行（大图标 + 标题，右侧 ⇄ 切换按钮，与旧报告同款排版）
function sleepReportTitleHtml(icon, text, mode) {
    return `
        <div style="font-size: 2.4rem; margin-bottom: 6px;">${icon}</div>
        <div style="display:flex; align-items:center; justify-content:center; gap:8px; margin-bottom:6px;">
            <h3 style="margin:0;">${text}</h3>
            ${sleepReportSwitchBtn(mode)}
        </div>`;
}

// 结算数值工具（与 showSleepReportModal 内同款）
function sleepCardFmtHzm(m) {
    const v = Math.round(Number(m) || 0);
    const neg = v < 0, a = Math.abs(v);
    const h = Math.floor(a / 60), mi = a % 60;
    let s = h > 0 ? (h + 'h') : '';
    if (mi > 0) s += mi + 'm';
    else if (h === 0) s = '0m';
    return (neg ? '-' : (v > 0 ? '+' : '')) + s;
}
function sleepCardFmtDurCompact(m) {
    const h = Math.floor(m / 60), mi = m % 60;
    let s = h > 0 ? h + 'h' : '';
    if (mi > 0) s += mi + 'm';
    else if (h === 0) s = mi + 'm';
    return s;
}
function sleepCardResText(v) { const rv = Math.round(v); return rv > 0 ? '+' + rv + 'm' : (rv < 0 ? rv + 'm' : '0m'); }

function sleepCardRowHtml(name, plan, actual, val) {
    const color = val > 0 ? '#4CAF50' : (val < 0 ? '#F44336' : 'var(--text-color-light)');
    const nowrap = 'white-space:nowrap;';
    return `<tr>
        <td style="text-align:center;padding:12px 4px;font-weight:600;font-size:0.9rem;${nowrap}">${name}</td>
        <td style="text-align:center;padding:12px 4px;font-size:0.9rem;${nowrap}">${plan}</td>
        <td style="text-align:center;padding:12px 4px;font-weight:600;font-size:0.9rem;${nowrap}">${actual}</td>
        <td style="text-align:center;padding:12px 4px;font-weight:700;font-size:0.9rem;${nowrap}color:${color};">${sleepCardResText(val)}</td>
    </tr>`;
}

// [v9.39.1] sleepCardMultHtml() 已删除：睡眠报告不再显示「×倍率」徽标（唯一调用点已移除）

// 日期标签（今日/昨日/M月D日 + 周几），与夜间报告一致
function sleepCardDateLabel(dateStr, ts) {
    const today = getLocalDateString(new Date());
    const yesterday = getLocalDateString(new Date(Date.now() - 86400000));
    const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const weekDay = weekDays[new Date(ts).getDay()];
    if (dateStr === today) return `今日 · ${weekDay}`;
    if (dateStr === yesterday) return `昨日 · ${weekDay}`;
    const [, m, d] = dateStr.split('-');
    return `${parseInt(m)}月${parseInt(d)}日 · ${weekDay}`;
}

// [v9.36.5] 小睡报告正文（聚合当日各次小睡，表格沿用夜间三行结构）
function buildSleepCardNapReportHtml() {
    const naps = _sleepCardReportCtx.napRecords;
    const metTarget = Math.max(5, Math.min(240, Number(sleepSettings.napDurationMinutes) || 30));
    const rewardPer = Number(sleepSettings.napReward) || 15;

    let totalMin = 0, metCount = 0, baseRewardMin = 0;
    let earliestStartMs = Infinity, latestWakeMs = 0;
    naps.forEach(tx => {
        const dMin = tx.sleepData?.durationMinutes || 0;
        totalMin += dMin;
        const st = Number(tx.sleepData?.startTime || tx.timestamp);
        const wt = Number(tx.sleepData?.wakeTime) || (st + dMin * 60000);
        earliestStartMs = Math.min(earliestStartMs, st);
        latestWakeMs = Math.max(latestWakeMs, wt);
        if (dMin >= metTarget) { metCount++; baseRewardMin += Math.round(rewardPer); }
    });

    // 倍率（奖励侧）
    // [v9.39.1] 已删除总分行右侧的「×倍率」徽标（乘入数值的逻辑不变）
    let mult = 1;
    try {
        const getter = (typeof getEarnMultiplier === 'function') ? getEarnMultiplier() : null;
        if (getter != null) mult = getter;
        else {
            const tbOn = (typeof turboMode !== 'undefined' && turboMode.enabled);
            mult = tbOn ? 1.5 : 1.0;
        }
    } catch (e) {}
    baseRewardMin = _applySleepCardMult(baseRewardMin, mult);

    const startStr = formatSleepTimeInputHM(earliestStartMs);
    const wakeStr = formatSleepTimeInputHM(latestWakeMs);
    const dateStr = getLocalDateString(new Date(latestWakeMs));
    const dateLabel = sleepCardDateLabel(dateStr, latestWakeMs);
    const actualDur = sleepCardFmtDurCompact(totalMin) || '0m';
    const planDur = sleepCardFmtDurCompact(metTarget) || '30m';

    const rowsHtml =
        sleepCardRowHtml('入睡', formatSettingClockHM(sleepSettings.napPlanStart || '12:00'), startStr, 0) +
        sleepCardRowHtml('起床', formatSettingClockHM(sleepSettings.napPlanEnd || '14:00'), wakeStr, 0) +
        sleepCardRowHtml('时长', planDur, actualDur, baseRewardMin);

    const tableHtml = `
        <table style="width:100%;border-collapse:collapse;font-size:0.85rem;margin-top:4px;">
            <thead><tr>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">项目</th>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">计划</th>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">记录</th>
                <th style="text-align:center;color:var(--text-color-light);padding:8px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;">差值</th>
            </tr></thead>
            <tbody>${rowsHtml}</tbody>
        </table>`;

    // [v9.42.x-nap] 有记录但一次都没达标（0 金额）→ 明确显示"未达标"，沿用 level-2 天蓝
    const napUnmet = baseRewardMin === 0 && totalMin > 0;
    const totalClr = baseRewardMin > 0 ? '#4CAF50' : (napUnmet ? '#3498db' : 'var(--text-color-light)');
    const totalHtml = `<div style="display:flex;align-items:center;justify-content:center;gap:12px;margin:14px 0 4px;">
        <span style="font-size:2rem;font-weight:700;color:${totalClr};">${napUnmet ? '未达标' : sleepCardFmtHzm(baseRewardMin)}</span>
    </div>`;

    return sleepReportTitleHtml('💤', `小睡报告（${dateLabel}）`, 'nap') +
        `<p class="text-muted" style="margin-bottom:10px;">${startStr} ~ ${wakeStr} · ${sleepCardFmtDurCompact(totalMin) || '0m'}</p>` +
        totalHtml + tableHtml;
}

// 倍率应用到奖励（round 到分钟）
function _applySleepCardMult(minutes, mult) {
    if (mult == null || mult === 1) return minutes;
    return Math.round(minutes * mult);
}

// [v9.36.5] 夜间报告正文（与旧 showSleepReportModal 生成逻辑完全一致）
// [v9.41.1] 睡眠报告的「记录 / 实际 / 差值」对照行
// 不加粗（用户要求）：两条轨只靠颜色深浅区分 —— 计奖那条深、参考轨淡。
// 差值列中性色：差值是观测事实（"比手点晚 10 分钟入睡"），不是奖惩结论，用红绿会误导。
function sleepCardDualRowHtml(name, recText, devText, diffMin, devIsLead) {
    const recCls = devIsLead ? 'sleep-report-ref' : 'sleep-report-lead';
    const devCls = devIsLead ? 'sleep-report-lead' : 'sleep-report-ref';
    const td = 'text-align:center;padding:12px 2px;font-size:0.9rem;';
    return `<tr>
        <td style="${td}">${name}</td>
        <td class="${recCls}" style="${td}">${recText}</td>
        <td class="${devCls}" style="${td}">${devText}</td>
        <td class="sleep-report-delta" style="${td}">${formatSleepDelta(diffMin)}</td>
    </tr>`;
}

// [v9.41.1] 通用表格外壳（表头 + 行），供夜间报告两种形态复用
function sleepCardTableHtml(headers, rowsHtml) {
    const th = 'text-align:center;color:var(--text-color-light);padding:8px 2px;border-bottom:1px solid var(--text-color-light);white-space:nowrap;';
    const ths = headers.map(h => `<th style="${th}">${h}</th>`).join('');
    return `<table style="width:100%;border-collapse:collapse;font-size:0.85rem;margin-top:4px;">
        <thead><tr>${ths}</tr></thead>
        <tbody>${rowsHtml}</tbody>
    </table>`;
}

function buildSleepCardNightReportHtml() {
    const record = _sleepCardReportCtx.nightRecord;
    if (!record) return buildSleepCardEmptyHtml('🌙', '夜间睡眠', 'night');
    const result = rebuildSleepResultFromRecord(record);
    const durationMinutes = record.durationMinutes ||
        Math.floor((record.wakeTime - record.sleepStartTime) / 60000);

    const startStr = formatSleepTimeInputHM(record.sleepStartTime);
    const wakeStr = formatSleepTimeInputHM(record.wakeTime);

    const sleepDate = record.date || getSleepCycleDate(record.sleepStartTime);
    const dateLabel = sleepCardDateLabel(sleepDate, record.sleepStartTime);

    // ===== [v9.41.1] 总分口径单点 =====
    // 优先取账本 details.totalReward（已含倍率、与真实入账逐分对齐）；
    // 账本缺明细时才回退旧的"分项 round 相加 ×倍率"，保证报告分 = 余额。
    const r = result || {};
    let total;
    if (record.details && record.details.totalReward !== undefined) {
        total = Math.round(record.details.totalReward);
    } else {
        total = Math.round(r.bedtimeReward || 0) + Math.round(r.wakeReward || 0) +
            Math.round(r.toleranceBonus || 0) + Math.round(r.durationReward || 0);
        if (total !== 0) {
            try {
                const mult = total > 0 ? getEarnMultiplier() : getSpendMultiplier();
                if (mult != null && mult !== 1) total = Math.round(total * mult);
            } catch (e) {}
        }
    }
    const totalClr = total >= 0 ? '#4CAF50' : '#F44336';

    const totalHtml = `<div style="display:flex;align-items:center;justify-content:center;gap:12px;margin:14px 0 4px;">
        <span style="font-size:2rem;font-weight:700;color:${totalClr};">${sleepCardFmtHzm(total)}</span>
    </div>`;

    // ===== [v9.41.1] 该夜两条并存 → 切成「记录 / 实际 / 差值」对照表；否则保持现状表格 =====
    const tk = sleepDate ? getSleepTracksByRole(sleepDate) : null;
    const roleRec = tk && tk.record;
    const roleDev = tk && tk.device;
    const hasDual = !!(roleRec && roleDev);
    // 抬头那行时刻显示的是「计奖那条」；胶囊与表格深浅色统一以 tk.credited 判定
    const creditedIsDevice = (tk && tk.credited) ? (tk.credited === roleDev) : (record.source === 'device');

    let tableHtml;
    if (hasDual) {
        const recDurMin = roleRec.durationMinutes || Math.round((roleRec.wakeTime - roleRec.startTime) / 60000);
        const devDurMin = roleDev.durationMinutes || Math.round((roleDev.wakeTime - roleDev.startTime) / 60000);
        const rows =
            sleepCardDualRowHtml('入睡',
                formatSleepTimeInputHM(roleRec.startTime), formatSleepTimeInputHM(roleDev.startTime),
                (roleDev.startTime - roleRec.startTime) / 60000, creditedIsDevice) +
            sleepCardDualRowHtml('起床',
                formatSleepTimeInputHM(roleRec.wakeTime), formatSleepTimeInputHM(roleDev.wakeTime),
                (roleDev.wakeTime - roleRec.wakeTime) / 60000, creditedIsDevice) +
            sleepCardDualRowHtml('时长',
                sleepCardFmtDurCompact(recDurMin) || '0m', sleepCardFmtDurCompact(devDurMin) || '0m',
                devDurMin - recDurMin, creditedIsDevice);
        tableHtml = sleepCardTableHtml(['项目', '记录', '实际', '差值'], rows);
    } else {
        const planDur = sleepCardFmtDurCompact(sleepSettings.targetDurationMinutes) || '8h';
        const actualDur = sleepCardFmtDurCompact(durationMinutes) || '0m';
        const rows =
            sleepCardRowHtml('入睡', formatSettingClockHM(sleepSettings.plannedBedtime), startStr, r.bedtimeReward || 0) +
            sleepCardRowHtml('起床', formatSettingClockHM(sleepSettings.plannedWakeTime), wakeStr, r.wakeReward || 0) +
            sleepCardRowHtml('时长', planDur, actualDur, (r.toleranceBonus > 0 ? r.toleranceBonus : (r.durationReward || 0)));
        // 列名跟随计奖那条的来源：记录 → 「记录」，设备 → 「实际」
        tableHtml = sleepCardTableHtml(['项目', '计划', creditedIsDevice ? '实际' : '记录', '差值'], rows);
    }

    // 身份胶囊只在"两条并存"时出现 —— 只有一条时没有歧义
    const srcPill = hasDual
        ? `<div style="margin-bottom:10px;"><span class="sleep-report-src">按「${creditedIsDevice ? '实际睡眠' : '记录睡眠'}」结算</span></div>`
        : '';

    return sleepReportTitleHtml('😴', `睡眠报告（${dateLabel}）`, 'night') +
        `<p class="text-muted" style="margin-bottom:6px;">${startStr} ~ ${wakeStr} · ${sleepCardFmtDurCompact(durationMinutes) || '0m'}</p>` +
        srcPill + totalHtml + tableHtml;
}

// 空态（如切换到的类别无记录）
function buildSleepCardEmptyHtml(icon, name, mode) {
    return sleepReportTitleHtml(icon, `${name}`, mode) +
        `<p class="text-muted" style="margin-bottom:8px;">${name}暂无记录</p>`;
}

// [睡眠卡片] 昨日无记录时的空态概览弹窗（复用 report 弹窗 id，含关闭 + 两操作按钮）
function showEmptySleepOverview() {
    document.getElementById('sleepReportModal')?.remove();
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepReportModal';
    modal.onclick = function(e) { if (e.target === modal) modal.remove(); };
    modal.innerHTML = `
        <div class="modal-content" style="text-align: center; max-width: 380px;">
            <div class="modal-header">
                <h3 class="modal-title">🌙 昨日睡眠</h3>
                <button class="close-btn" onclick="document.getElementById('sleepReportModal')?.remove()">×</button>
            </div>
            <div style="font-size:2rem; margin:8px 0;">😴</div>
            <p class="text-muted" style="margin-bottom: 8px;">昨日暂无睡眠记录</p>
            <div style="display:flex; gap:8px; margin-top:16px;">
                <button class="btn btn-secondary" style="flex:1;" onclick="document.getElementById('sleepReportModal')?.remove(); showNightSleepDetailModal();">查看最近7日</button>
                <button class="btn btn-primary" style="flex:1;" onclick="document.getElementById('sleepReportModal')?.remove(); showSleepSettingsModal();">更改睡眠计划</button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
}

// 点击睡眠卡片
function handleSleepCardClick(event) {
    // 如果点击的是按钮，不处理
    if (event.target.closest('.sleep-action-btn')) return;
    // [v7.16.0] 收起时点击"开始睡眠"状态标签，不展开卡片（由状态标签自身onclick处理）
    if (event.target.id === 'sleepCardStatus' && event.target.onclick) return;

    event.stopPropagation();
    const wrapper = document.getElementById('sleepCardWrapper');
    if (!wrapper) return;

    const isExpanded = wrapper.classList.contains('expanded');
    const header = document.getElementById('sleepCardHeader');
    const clickedHeader = header && header.contains(event.target);
    const isActionBtn = event.target.classList.contains('sleep-action-btn');

    if (isActionBtn) return; // 按钮点击不处理展开/收起

    if (!isExpanded) {
        // 收起状态，点击任何位置都展开
        wrapper.classList.add('expanded');
        saveCardExpandedState('sleep', true);
        // [v7.16.0] 展开后更新状态标签
        const statusElExp = document.getElementById('sleepCardStatus');
        if (statusElExp) {
            if (sleepState.isSleeping) {
                // [v7.26.2] 展开后睡眠中标签去除点击事件（展开时通过按钮操作）
                statusElExp.style.cursor = '';
                statusElExp.onclick = null;
            } else {
                statusElExp.textContent = '未开始'; statusElExp.style.cursor = ''; statusElExp.onclick = null;
            }
        }
    } else if (clickedHeader) {
        // 展开状态，点击 header 收起
        wrapper.classList.remove('expanded');
        saveCardExpandedState('sleep', false);
        // [v7.16.0] 收起后更新状态标签
        const statusElCol = document.getElementById('sleepCardStatus');
        if (statusElCol) {
            if (sleepState.isSleeping) {
                // [v7.26.2] 收起后为睡眠中标签添加点击结束睡眠
                statusElCol.style.cursor = 'pointer';
                statusElCol.onclick = function(e) { e.stopPropagation(); endUnifiedSleep(); };
            } else {
                statusElCol.textContent = '开始睡眠'; statusElCol.style.cursor = 'pointer'; statusElCol.onclick = function(e) { e.stopPropagation(); startUnifiedSleep(); };
            }
        }
    } else {
        // [v9.36.5] 展开状态，点击 body 显示睡眠报告（小睡优先 + 夜间/小睡左右切换）
        showSleepCardReportModal();
        return;
    }

    // [v9.7.4] 修复：睡眠卡片展开/收起后，同步堆叠容器的 st-expanded
    // 避免"无屏幕时间 + 收起"场景下容器残留 12px 上 margin 造成视觉间隙。
    // updateStackedContainerVisibility 定义在 app-systems.js（加载顺序在 app-sleep.js 之后），
    // 但用户点击时所有脚本已加载完毕；typeof 守卫以防未来加载顺序变化。
    if (typeof updateStackedContainerVisibility === 'function') {
        updateStackedContainerVisibility();
    }
}

// [v7.11.3] 入睡倒计时状态（防止非用户操作中断）
let sleepCountdownState = {
    active: false,
    endTime: 0,
    intervalId: null,
    userCanceled: false
};

// [v7.16.2] 持久化倒计时状态，防止休眠导致丢失
function saveSleepCountdownState() {
    const data = { active: sleepCountdownState.active, endTime: sleepCountdownState.endTime };
    localStorage.setItem('sleepCountdownState', JSON.stringify(data));
}
function clearSleepCountdownState() {
    localStorage.removeItem('sleepCountdownState');
}

function getSleepCountdownRemainingSeconds() {
    if (!sleepCountdownState.active) return sleepSettings.countdownSeconds;
    const remaining = Math.ceil((sleepCountdownState.endTime - Date.now()) / 1000);
    return Math.max(0, remaining);
}

function stopSleepCountdownTimer() {
    if (sleepCountdownState.intervalId) {
        clearInterval(sleepCountdownState.intervalId);
    }
    sleepCountdownState.intervalId = null;
    sleepCountdownState.active = false;
    clearSleepCountdownState(); // [v7.16.2]
}

function startSleepCountdown() {
    if (sleepCountdownState.active) return;
    sleepCountdownState.active = true;
    sleepCountdownState.userCanceled = false;
    sleepCountdownState.endTime = Date.now() + sleepSettings.countdownSeconds * 1000;
    saveSleepCountdownState(); // [v7.16.2] 持久化

    // [v9.42.x-sync] 修 F：倒计时一开始就把"计划入睡"写进共享状态（云端立即可见）
    // 进程被杀 / WebView 后台冻结导致倒计时回调不执行时，本机下次启动或另一端在线时，
    // 仍能按 startAt 补上"已入睡"，且 sessionId 在倒计时阶段就固定 → 双端共享同一会话
    // 注意：该字段只用于「状态接管」，不含闹钟信息（睡眠同步不覆盖系统闹钟）
    sleepState.remoteAdopted = false;   // 本机开始新一轮倒计时 → 发起端
    sleepState.initiatorClientId = clientId;
    sleepState.pendingSleep = {
        startAt: sleepCountdownState.endTime,
        sessionId: __newSleepSessionId(sleepCountdownState.endTime),
        deviceId: currentDeviceId,
        createdAt: Date.now()
    };
    saveSleepState();

    sleepCountdownState.intervalId = setInterval(() => {
        const remaining = getSleepCountdownRemainingSeconds();
        const display = document.getElementById('sleepCountdownDisplay');
        if (display) {
            display.textContent = remaining;
        }
        if (remaining <= 0) {
            stopSleepCountdownTimer();
            closeSleepCountdownModal();
            startSleepRecording();
        }
    }, 1000);
}

// [v7.16.0] 统一开始睡眠（替代原 startSleepMode + startNap）
// 所有睡眠统一进入倒计时 → 记录 → 结束时智能判定类型
function startUnifiedSleep() {
    if (sleepState.isSleeping) {
        showToast('⚠️ 已在睡眠中');
        return;
    }
    // [v7.11.3] 防止倒计时配置异常导致直接进入睡眠
    if (!Number.isFinite(sleepSettings.countdownSeconds) || sleepSettings.countdownSeconds < 1) {
        console.warn('[Sleep] countdownSeconds invalid, reset to 30', sleepSettings.countdownSeconds);
        sleepSettings.countdownSeconds = 30;
    }
    if (sleepCountdownState.active) {
        showSleepCountdownModal();
        return;
    }
    // 显示倒计时界面并启动倒计时
    showSleepCountdownModal();
    startSleepCountdown();
}

// 显示入睡倒计时弹窗
// [v7.16.0] 增加闹钟预告和本次跳过开关
let sleepCountdownAlarmEnabled = true; // [v7.19.0] 本次是否启用闹钟（默认跟随全局）
let sleepCountdownSkipAlarm = false;  // [v7.16.0] 本次跳过闹钟
let sleepCountdownSyncSystemAlarm = true; // [v7.19.0] 本次是否同步到系统时钟闹钟
// [v9.45.0] 本次会话的闹钟模式（inapp / system / off），所有排闹钟分支都以它为准
let sleepCountdownAlarmMode = 'inapp';
let sleepCountdownAlarmPrepared = false; // [v7.19.0] 本次会话是否已提前创建过 App 闹钟
let sleepCountdownSystemSyncState = { ok: false, message: '未同步', triggerAt: 0, lastLabel: '', detailResult: null, phase: 'sync' };
let sleepCountdownSession = null;

function isSystemAlarmSyncSupported() {
    return typeof Android !== 'undefined' && !!Android.canSetSystemAlarm && (!!Android.syncSystemAlarmWithResult || !!Android.syncSystemAlarm);
}

function getNextTriggerFromClockTime(timeStr, baseTimeMs) {
    if (!timeStr) return 0;
    const [hour, minute] = timeStr.split(':').map(Number);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;
    const target = new Date(baseTimeMs || Date.now());
    target.setHours(hour, minute, 0, 0);
    if (target.getTime() <= Date.now()) {
        target.setDate(target.getDate() + 1);
    }
    return target.getTime();
}

function getSleepCountdownSelectedType(baseTimeMs = Date.now()) {
    if (!sleepCountdownSession) return detectSleepTypeAtStart(baseTimeMs);
    if (sleepCountdownSession.mode === 'night') return 'night';
    if (sleepCountdownSession.mode === 'nap') return 'nap';
    return detectSleepTypeAtStart(baseTimeMs);
}

function initSleepCountdownSession() {
    const defaultNapMinutes = Math.max(5, Math.min(240, Number(sleepSettings.napDurationMinutes) || 30));
    // [sleep-two-row] 时间/时长两行同时显示、双向联动：
    //   夜间锚定「计划入睡」，时间＝计划起床（默认），时长＝起床−入睡（跨零点按 +24h 计）；
    //   小睡锚定为会话开始时刻，时长＝达标时长（默认），时间＝锚点+时长。
    const anchorMs = Date.now();
    const napAnchorMin = __sleepSnap5(new Date(anchorMs).getHours() * 60 + new Date(anchorMs).getMinutes());
    const bedMin = __sleepSnap5(__sleepHMToMin(sleepSettings.plannedBedtime, 23 * 60));
    const wakeMin = __sleepSnap5(__sleepHMToMin(sleepSettings.plannedWakeTime, 7 * 60));
    let nightTotal = ((wakeMin - bedMin) + 1440) % 1440;
    if (nightTotal === 0) nightTotal = 480;
    nightTotal = Math.max(5, Math.min(1435, nightTotal));
    sleepCountdownSession = {
        mode: 'auto', // auto/night/nap
        napAlarmType: 'time',   // 两行常显后，时间行即权威时刻
        napAnchorMs: anchorMs,
        napDurationMinutes: defaultNapMinutes,
        napDurationHoursPart: Math.floor(defaultNapMinutes / 60),
        napDurationMinutesPart: defaultNapMinutes % 60,
        napTimeValue: __sleepMinToHM(napAnchorMin + defaultNapMinutes),
        nightAlarmType: 'time',
        nightDurationHoursPart: Math.floor(nightTotal / 60),
        nightDurationMinutesPart: nightTotal % 60,
        nightTimeValue: __sleepMinToHM(bedMin + nightTotal)
    };
    sleepCountdownAlarmMode = __normalizeSleepAlarmMode();
    sleepCountdownAlarmEnabled = sleepCountdownAlarmMode !== 'off';
    sleepCountdownSkipAlarm = false;
    sleepCountdownSyncSystemAlarm = sleepCountdownAlarmMode === 'system';
    sleepCountdownAlarmPrepared = false;
    sleepCountdownSystemSyncState = { ok: false, message: '未同步', triggerAt: 0, lastLabel: '', detailResult: null, phase: 'sync' };
}

function getSleepNapDurationMinutesFromSession() {
    if (!sleepCountdownSession) return Math.max(5, Math.min(240, Number(sleepSettings.napDurationMinutes) || 30));
    const h = Math.max(0, Math.min(4, parseInt(sleepCountdownSession.napDurationHoursPart, 10) || 0));
    const m = Math.max(0, Math.min(59, parseInt(sleepCountdownSession.napDurationMinutesPart, 10) || 0));
    const total = Math.max(5, Math.min(240, h * 60 + m));
    sleepCountdownSession.napDurationHoursPart = Math.floor(total / 60);
    sleepCountdownSession.napDurationMinutesPart = total % 60;
    sleepCountdownSession.napDurationMinutes = total;
    return total;
}

function getSleepAlarmPlan(baseTimeMs = Date.now()) {
    const selectedType = getSleepCountdownSelectedType(baseTimeMs);
    let triggerAt = 0;
    let title = '';
    let body = '';
    let alarmId = 0;

    if (sleepCountdownAlarmMode === 'off') {
        return { selectedType, triggerAt: 0, title, body, alarmId, disabled: true, reason: 'alarm_disabled' };
    }

    if (sleepCountdownSkipAlarm) {
        return { selectedType, triggerAt: 0, title, body, alarmId, disabled: true, reason: 'skip' };
    }

    if (selectedType === 'nap') {
        alarmId = ALARM_ID_NAP;
        title = '⏰ 小睡时间到';
        if (sleepCountdownSession?.napAlarmType === 'time') {
            const napTime = sleepCountdownSession.napTimeValue || '06:45';
            triggerAt = getNextTriggerFromClockTime(napTime, baseTimeMs);
            body = `已到小睡闹钟时间 ${napTime}，可以起床啦！`;
        } else {
            const napMinutes = getSleepNapDurationMinutesFromSession();
            triggerAt = (baseTimeMs || Date.now()) + napMinutes * 60 * 1000;
            body = `已睡满 ${napMinutes} 分钟，可以起床啦！`;
        }
    } else {
        const nightType = sleepCountdownSession?.nightAlarmType || sleepSettings.nightAlarmMode || 'none';
        alarmId = ALARM_ID_SLEEP;
        title = '⏰ 起床时间到';
        if (nightType === 'duration') {
            const hourPart = Math.max(0, parseInt(sleepCountdownSession?.nightDurationHoursPart, 10) || 0);
            const minutePart = Math.max(0, Math.min(59, parseInt(sleepCountdownSession?.nightDurationMinutesPart, 10) || 0));
            const mins = Math.max(30, hourPart * 60 + minutePart);
            triggerAt = (baseTimeMs || Date.now()) + mins * 60 * 1000;
            const h = Math.floor(mins / 60);
            const m = mins % 60;
            body = `已睡满目标时长 ${h}小时${m > 0 ? m + '分钟' : ''}，该起床啦！`;
        } else {
            const wake = sleepCountdownSession?.nightTimeValue || sleepSettings.plannedWakeTime || '06:45';
            triggerAt = getNextTriggerFromClockTime(wake, baseTimeMs);
            body = `到了起床时间 ${wake}，该起床啦！`;
        }
    }

    return { selectedType, triggerAt, title, body, alarmId, disabled: !triggerAt, reason: triggerAt ? '' : 'invalid_time' };
}

function formatAlarmClockTime(ms) {
    if (!ms) return '—:—';
    const d = new Date(ms);
    return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}

function updateSleepSystemSyncStatus(ok, message, triggerAt = 0, extra = null) {
    sleepCountdownSystemSyncState = {
        ok: !!ok,
        message: message || (ok ? '同步成功' : '同步失败'),
        triggerAt: triggerAt || 0,
        lastLabel: extra?.label || sleepCountdownSystemSyncState?.lastLabel || '',
        detailResult: extra?.detailResult || null,
        phase: extra?.phase || 'sync'
    };
    // [v9.45.0] 同步成功 → 记下"本应用已排进系统时钟的闹钟"；取消成功 → 清除记录。
    //   切换闹钟模式时据此判断是否真的存在需要清理的系统闹钟。
    if (sleepCountdownSystemSyncState.ok) {
        if (sleepCountdownSystemSyncState.phase === 'cancel') {
            __clearSystemAlarmScheduled();
        } else if (sleepCountdownSystemSyncState.triggerAt > 0) {
            __markSystemAlarmScheduled(sleepCountdownSystemSyncState.triggerAt, sleepCountdownSystemSyncState.lastLabel);
        }
    }
    const statusEl = document.getElementById('sleepSystemSyncStatus');
    if (statusEl) {
        statusEl.textContent = sleepCountdownSystemSyncState.message;
        statusEl.style.color = sleepCountdownSystemSyncState.ok ? 'var(--color-positive)' : 'var(--color-spend)';
    }
}

function getSystemAlarmFailureTips(reason) {
    if (reason === 'missing_set_alarm_permission') {
        return [
            '系统未授予“闹钟/精确闹钟”相关权限。',
            '部分机型需要在系统设置里手动开启后才允许创建/取消系统闹钟。'
        ];
    }
    if (reason === 'no_alarm_app') {
        return [
            '系统未找到可处理闹钟的时钟应用。',
            '请确认系统“时钟”应用可用，或安装可用时钟应用后重试。'
        ];
    }
    if (reason === 'skip_ui_exception' || reason === 'with_ui_exception' || reason === 'exception') {
        return [
            '系统限制了当前调用方式（常见于后台/锁屏状态）。',
            '请先点“去系统闹钟设置”，再返回应用重试一次。'
        ];
    }
    if (reason === 'cancel_not_supported') {
        return [
            '当前系统时钟应用可能不支持“按条件取消”接口。',
            '可手动打开系统时钟删除对应闹钟。'
        ];
    }
    return [
        '系统返回了异常结果。',
        '建议打开系统闹钟设置后重试，或手动在时钟应用中处理。'
    ];
}

function openSleepSystemAlarmSettings() {
    if (window.Android?.openAlarmSettings) {
        window.Android.openAlarmSettings();
        return;
    }
    showAlert('当前环境不支持自动跳转，请在系统设置中搜索“闹钟/精确闹钟/时间银行”并开启相关权限。');
}

function showSleepSystemSyncDetailModal() {
    const detail = sleepCountdownSystemSyncState?.detailResult || null;
    if (!detail) {
        showAlert('当前没有可展示的失败详情。');
        return;
    }
    const reason = detail.reason || 'unknown';
    const summary = formatSystemAlarmSyncFailureReason(detail);
    const tips = getSystemAlarmFailureTips(reason);
    const isPermissionIssue = reason === 'missing_set_alarm_permission' || reason === 'skip_ui_exception' || reason === 'with_ui_exception';
    const phaseText = sleepCountdownSystemSyncState.phase === 'cancel' ? '取消系统闹钟' : '同步系统闹钟';
    const triggerText = sleepCountdownSystemSyncState.triggerAt ? formatAlarmClockTime(sleepCountdownSystemSyncState.triggerAt) : '—:—';
    const errorText = detail.errorMessage || detail.error || '';

    showInfoModal(`${phaseText}失败详情`, `
        <div style="line-height:1.6; font-size:0.92rem;">
            <div style="margin-bottom:8px;"><strong>失败原因：</strong>${escapeHtml(summary)}</div>
            <div style="margin-bottom:8px;"><strong>目标时间：</strong>${escapeHtml(triggerText)}</div>
            <ul style="margin: 4px 0 10px 18px; padding:0; color:var(--text-color-light);">
                ${tips.map(t => `<li>${escapeHtml(t)}</li>`).join('')}
            </ul>
            ${errorText ? `<div style="font-size:0.78rem; color:var(--text-color-light); margin-bottom:8px;">系统详情：${escapeHtml(errorText)}</div>` : ''}
            <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px;">
                ${isPermissionIssue ? `<button class="btn btn-primary" onclick="openSleepSystemAlarmSettings()" style="flex:1; min-width:140px;">去系统闹钟设置</button>` : ''}
                <button class="btn btn-secondary" onclick="openSleepSystemAlarmSettings()" style="flex:1; min-width:140px;">打开相关设置</button>
            </div>
        </div>
    `);
}

function formatSystemAlarmSyncFailureReason(result) {
    const reason = result?.reason || 'unknown';
    const error = result?.error || '';
    const errorMessage = result?.errorMessage || '';
    const detail = errorMessage || error;
    switch (reason) {
        case 'time_in_past': return '目标时间已过，请重新设置';
        case 'no_alarm_app': return '未检测到系统时钟应用';
        case 'missing_set_alarm_permission': return '缺少系统闹钟权限（SET_ALARM）';
        case 'cancel_not_supported': return '当前系统时钟不支持按条件取消';
        case 'dismiss_security_exception': return detail ? `取消权限受限（${detail}）` : '取消权限受限';
        case 'dismiss_label_exception': return detail ? `按标签取消失败（${detail}）` : '按标签取消失败';
        case 'dismiss_time_exception': return detail ? `按时间取消失败（${detail}）` : '按时间取消失败';
        case 'skip_ui_failed': return detail ? `静默创建失败（${detail}）` : '静默创建失败';
        case 'skip_ui_exception': return detail ? `静默创建异常（${detail}）` : '静默创建异常';
        case 'with_ui_exception': return detail ? `拉起系统时钟异常（${detail}）` : '拉起系统时钟异常';
        case 'exception': return detail ? `系统异常（${detail}）` : '系统异常';
        default: return detail ? `${reason}（${detail}）` : reason;
    }
}

function trySyncSystemAlarmFromCountdown(source = 'manual', planBaseTimeMs = Date.now()) {
    const plan = getSleepAlarmPlan(planBaseTimeMs);
    if (!sleepCountdownSyncSystemAlarm) {
        updateSleepSystemSyncStatus(false, '系统时钟同步已关闭');
        return;
    }
    if (!sleepCountdownAlarmEnabled) {
        updateSleepSystemSyncStatus(false, '闹钟总开关已关闭，不执行系统同步');
        return;
    }
    if (sleepCountdownSkipAlarm || plan.disabled || !plan.triggerAt) {
        updateSleepSystemSyncStatus(false, '本次无可同步闹钟');
        return;
    }
    if (!isSystemAlarmSyncSupported()) {
        updateSleepSystemSyncStatus(false, '当前设备不支持系统时钟同步');
        return;
    }

    try {
        const labelPrefix = plan.selectedType === 'nap' ? '💤' : '🌙';
        const label = `${labelPrefix} Time Bank ${plan.selectedType === 'nap' ? '小睡' : '起床'}提醒`;

        if (window.Android?.syncSystemAlarmWithResult) {
            // [v9.45.0] 不再允许「带 UI 兜底」：静默创建失败就回报失败状态（详情弹窗可手动去设置），
            //   避免任何自动跳转系统时钟页面的行为。
            const raw = window.Android.syncSystemAlarmWithResult(plan.triggerAt, label, false);
            let result = null;
            try { result = raw ? JSON.parse(raw) : null; } catch (e) {}
            if (result?.success) {
                updateSleepSystemSyncStatus(true, `已同步到系统闹钟（${formatAlarmClockTime(plan.triggerAt)}）`, plan.triggerAt, {
                    label,
                    detailResult: null,
                    phase: 'sync'
                });
            } else {
                const reason = result?.reason || 'unknown';
                if ((reason === 'exception' || reason === 'skip_ui_exception') && window.Android?.syncSystemAlarm) {
                    const fallbackOk = window.Android.syncSystemAlarm(plan.triggerAt, label);
                    if (fallbackOk) {
                        updateSleepSystemSyncStatus(true, `已同步到系统闹钟（${formatAlarmClockTime(plan.triggerAt)}）`, plan.triggerAt, {
                            label,
                            detailResult: null,
                            phase: 'sync'
                        });
                        return;
                    }
                }
                updateSleepSystemSyncStatus(false, `同步失败：${formatSystemAlarmSyncFailureReason(result)}`, plan.triggerAt, {
                    label,
                    detailResult: result || { reason: 'unknown' },
                    phase: 'sync'
                });
            }
        } else if (window.Android?.syncSystemAlarm) {
            const ok = window.Android.syncSystemAlarm(plan.triggerAt, label);
            updateSleepSystemSyncStatus(!!ok, ok ? `已同步到系统闹钟（${formatAlarmClockTime(plan.triggerAt)}）` : '同步失败', plan.triggerAt, {
                label,
                detailResult: ok ? null : { reason: 'legacy_sync_failed' },
                phase: 'sync'
            });
        }
        console.log('[Sleep] System alarm sync attempt:', source, sleepCountdownSystemSyncState);
    } catch (e) {
        console.error('[Sleep] System alarm sync error:', e);
        updateSleepSystemSyncStatus(false, '同步异常，请重试', plan.triggerAt || 0, {
            label: '',
            detailResult: { reason: 'exception', errorMessage: e?.message || String(e || '') },
            phase: 'sync'
        });
    }
}

function prepareSleepAlarmFromCountdown(source = 'confirm') {
    const baseTime = (sleepCountdownState.active && sleepCountdownState.endTime > 0)
        ? sleepCountdownState.endTime
        : Date.now();
    const plan = getSleepAlarmPlan(baseTime);

    // [v9.45.0] 应用内模式才排 App 闹钟（铃声由原生 AlarmRingService 自己播）
    if (sleepCountdownAlarmMode === 'inapp' && !sleepCountdownSkipAlarm && !plan.disabled && plan.triggerAt > Date.now() && window.Android?.scheduleAlarmWithId) {
        const delayMs = plan.triggerAt - Date.now();
        window.Android.scheduleAlarmWithId(plan.alarmId, plan.title, plan.body, delayMs);
        sleepCountdownAlarmPrepared = true;
        console.log('[Sleep] Alarm prepared before countdown end:', source, plan);
    }

    // [v9.45.0] 系统模式才同步系统时钟（与「应用内」互斥）
    if (sleepCountdownAlarmMode === 'system' && !sleepCountdownSkipAlarm) {
        trySyncSystemAlarmFromCountdown(`prepare-${source}`, baseTime);
    }
}

function confirmSleepCountdownAndPrepareAlarm() {
    // [v7.19.0] 确认即视为“倒计时结束”，立即进入睡眠
    sleepCountdownState.userCanceled = false;
    sleepCountdownState.endTime = Date.now();
    prepareSleepAlarmFromCountdown('confirm-btn');
    startSleepRecording();
}

function tryCancelSystemAlarmFromCountdown(source = 'cancel-countdown') {
    const triggerAt = Number(sleepCountdownSystemSyncState?.triggerAt) || 0;
    const label = sleepCountdownSystemSyncState?.lastLabel || '';
    if (!triggerAt || !window.Android?.dismissSystemAlarmWithResult) {
        return;
    }
    try {
        const raw = window.Android.dismissSystemAlarmWithResult(triggerAt, label || 'Time Bank 睡眠提醒');
        let result = null;
        try { result = raw ? JSON.parse(raw) : null; } catch (e) {}
        if (result?.success) {
            updateSleepSystemSyncStatus(true, `已尝试取消系统闹钟（${formatAlarmClockTime(triggerAt)}）`, 0, {
                label: '',
                detailResult: null,
                phase: 'cancel'
            });
        } else {
            updateSleepSystemSyncStatus(false, `取消失败：${formatSystemAlarmSyncFailureReason(result)}`, triggerAt, {
                label,
                detailResult: result || { reason: 'cancel_failed' },
                phase: 'cancel'
            });
        }
        console.log('[Sleep] System alarm cancel attempt:', source, result);
    } catch (e) {
        console.error('[Sleep] System alarm cancel error:', e);
        updateSleepSystemSyncStatus(false, '取消系统闹钟异常', triggerAt, {
            label,
            detailResult: { reason: 'exception', errorMessage: e?.message || String(e || '') },
            phase: 'cancel'
        });
    }
}

// [v9.45.0] 闹钟模式切换（应用内 / 系统 / 不启用，三选一互斥）
// 切换时必须把"另一条路径"的残留清干净：待触发的闹钟、正在响的铃声、通知、系统时钟闹钟。
function __cancelInAppSleepAlarms(reason) {
    try {
        if (window.Android?.cancelAlarmWithId) {
            window.Android.cancelAlarmWithId(ALARM_ID_NAP);   // 内部同时停铃声 + 撤通知
            window.Android.cancelAlarmWithId(ALARM_ID_SLEEP);
        } else {
            window.Android?.stopAlarmRing?.(0);
        }
    } catch (e) {
        console.warn('[Sleep] 清理应用内闹钟失败:', reason, e?.message || e);
    }
    sleepCountdownAlarmPrepared = false;
}

function __dismissSystemAlarmsQuiet(reason) {
    // [v9.45.0] 只有确实排过系统闹钟才发取消 intent：
    //   ACTION_DISMISS_ALARM 在部分机型（实测 Honor 时钟）会直接弹出时钟页面，
    //   没有闹钟可清时调用它 = 切换选项就跳转。这里以同步成功时写下的记录为准。
    const scheduled = __readScheduledSystemAlarm();
    if (scheduled) {
        try { window.Android?.dismissAllSystemAlarms?.(); } catch (e) {
            console.warn('[Sleep] 清理系统闹钟失败:', reason, e?.message || e);
        }
        __clearSystemAlarmScheduled();
    }
    sleepCountdownSystemSyncState = { ok: false, message: '未同步', triggerAt: 0, lastLabel: '', detailResult: null, phase: 'sync' };
    __paintSleepSystemSyncStatus();
}

// [v9.45.0] 系统闹钟排程记录（localStorage 持久化，跨会话判断是否需要清理）
const SLEEP_SYS_ALARM_KEY = 'tb_sleep_system_alarm';
function __readScheduledSystemAlarm() {
    try { return JSON.parse(localStorage.getItem(SLEEP_SYS_ALARM_KEY) || 'null'); } catch (e) { return null; }
}
function __markSystemAlarmScheduled(triggerAt, label) {
    try { localStorage.setItem(SLEEP_SYS_ALARM_KEY, JSON.stringify({ triggerAt, label: label || '' })); } catch (e) {}
}
function __clearSystemAlarmScheduled() {
    try { localStorage.removeItem(SLEEP_SYS_ALARM_KEY); } catch (e) {}
}

function onSleepAlarmModeSelect(mode) {
    if (mode !== 'inapp' && mode !== 'system' && mode !== 'off') return;
    if (mode === 'system' && !(isSystemAlarmSyncSupported() && window.Android?.canSetSystemAlarm && window.Android.canSetSystemAlarm())) {
        showAlert('当前设备不支持系统时钟闹钟，请选择「应用内」。');
        return;
    }

    sleepCountdownAlarmMode = mode;
    sleepSettings.alarmMode = mode;
    sleepSettings.sleepAlarmEnabled = mode !== 'off';
    sleepSettings.autoSyncSystemAlarm = mode === 'system';
    saveSleepSettings();

    sleepCountdownAlarmEnabled = mode !== 'off';
    sleepCountdownSyncSystemAlarm = mode === 'system';

    // 互斥清理：离开哪条路径，就清哪条路径的残留
    if (mode !== 'inapp') __cancelInAppSleepAlarms('mode-switch');
    if (mode !== 'system') __dismissSystemAlarmsQuiet('mode-switch');

    // [v9.45.0] 切换选项只保存选择 + 更新 UI/互斥状态，不在此处同步系统闹钟：
    //   同步会拉起系统时钟页面（skip_ui 失败时会带 UI 兜底），切换瞬间跳走属于异常体验。
    //   系统闹钟只在真正开始睡眠/确认提醒时由 prepareSleepAlarmFromCountdown 设置。
    refreshSleepAlarmInfoPanel(false);
}

function onSleepSkipAlarmToggle(checked) {
    sleepCountdownSkipAlarm = !!checked;

    if (sleepCountdownSkipAlarm) {
        if (sleepCountdownAlarmMode === 'system') {
            tryCancelSystemAlarmFromCountdown('session-skip-on');
        } else {
            __cancelInAppSleepAlarms('session-skip-on');
        }
    }

    refreshSleepAlarmInfoPanel(false);
}

function setSleepCountdownMode(mode) {
    if (!sleepCountdownSession) return;
    sleepCountdownSession.mode = mode;
    refreshSleepAlarmInfoPanel(false);
}

// [sleep-two-row] 时间/时长两行常显，不再有「按时间 / 按时长」模式切换

// [sleep-duration-wheel] 核心归位：只改会话值、不重建面板
// 滚轮逐格调用时若走 refreshSleepAlarmInfoPanel 会 innerHTML 重建 → 长按中的指针元素被销毁。
// 因此把「算值」与「重绘面板」拆开，滚轮只调用 __sleepXxxApplyXxx + 就地更新数字/预计时间。
function __sleepNapApplyHours(val) {
    if (!sleepCountdownSession) return;
    const nextH = Math.max(0, Math.min(4, parseInt(val, 10) || 0));
    const nextM = Math.max(0, Math.min(59, parseInt(sleepCountdownSession.napDurationMinutesPart, 10) || 0));
    const total = Math.max(5, Math.min(240, nextH * 60 + nextM));
    sleepCountdownSession.napDurationMinutes = total;
    sleepCountdownSession.napDurationHoursPart = Math.floor(total / 60);
    sleepCountdownSession.napDurationMinutesPart = total % 60;
}

function __sleepNapApplyMinutes(val) {
    if (!sleepCountdownSession) return;
    const nextH = Math.max(0, Math.min(4, parseInt(sleepCountdownSession.napDurationHoursPart, 10) || 0));
    const nextM = Math.max(0, Math.min(59, parseInt(val, 10) || 0));
    const total = Math.max(5, Math.min(240, nextH * 60 + nextM));
    sleepCountdownSession.napDurationMinutes = total;
    sleepCountdownSession.napDurationHoursPart = Math.floor(total / 60);
    sleepCountdownSession.napDurationMinutesPart = total % 60;
}

function __sleepNightApplyHours(val) {
    if (!sleepCountdownSession) return;
    sleepCountdownSession.nightDurationHoursPart = Math.max(0, Math.min(23, parseInt(val, 10) || 0));
}

function __sleepNightApplyMinutes(val) {
    if (!sleepCountdownSession) return;
    sleepCountdownSession.nightDurationMinutesPart = Math.max(0, Math.min(59, parseInt(val, 10) || 0));
}

// [sleep-two-row] 时间 ⇄ 时长 双向联动（唯一换算入口，滚轮与键盘都走这里）
function __sleepHMToMin(text, fallback) {
    const mt = /^(\d{1,2}):(\d{1,2})/.exec(String(text || ''));
    if (!mt) return fallback;
    const h = Math.max(0, Math.min(23, parseInt(mt[1], 10) || 0));
    const m = Math.max(0, Math.min(59, parseInt(mt[2], 10) || 0));
    return h * 60 + m;
}
function __sleepMinToHM(mins) {
    const v = ((Math.round(mins) % 1440) + 1440) % 1440;
    const h = Math.floor(v / 60);
    const m = v % 60;
    const pad2 = (n) => (n < 10 ? '0' + n : String(n));
    return pad2(h) + ':' + pad2(m);
}
// 统一对齐到 5 分钟档（与两行滚轮的分钟步长一致）
function __sleepSnap5(mins) { return Math.round(mins / 5) * 5; }
// 夜间锚点＝计划入睡；小睡锚点＝会话开始时刻（分钟数）
function __sleepAnchorMin(scene) {
    if (scene === 'nap') {
        const t = new Date((sleepCountdownSession && sleepCountdownSession.napAnchorMs) || Date.now());
        return __sleepSnap5(t.getHours() * 60 + t.getMinutes());
    }
    return __sleepSnap5(__sleepHMToMin(sleepSettings.plannedBedtime, 23 * 60));
}
// 改时间 → 反算时长（含跨零点）；小睡 5–240 分钟，夜间 0–1435 分钟
function __sleepSyncDurationFromTime(scene) {
    if (!sleepCountdownSession) return;
    const anchor = __sleepAnchorMin(scene);
    const t = __sleepHMToMin(__sleepClockParts(scene).text, anchor);
    let diff = ((t - anchor) % 1440 + 1440) % 1440;
    if (scene === 'nap') {
        diff = Math.max(5, Math.min(240, diff));
        if (__sleepMinToHM(anchor + diff) !== __sleepClockParts(scene).text) {
            sleepCountdownSession.napTimeValue = __sleepMinToHM(anchor + diff);
        }
        sleepCountdownSession.napDurationMinutes = diff;
        sleepCountdownSession.napDurationHoursPart = Math.floor(diff / 60);
        sleepCountdownSession.napDurationMinutesPart = diff % 60;
    } else {
        diff = Math.max(0, Math.min(1435, diff));
        if (__sleepMinToHM(anchor + diff) !== __sleepClockParts(scene).text) {
            sleepCountdownSession.nightTimeValue = __sleepMinToHM(anchor + diff);
        }
        sleepCountdownSession.nightDurationHoursPart = Math.floor(diff / 60);
        sleepCountdownSession.nightDurationMinutesPart = diff % 60;
    }
}
// 改时长 → 平移时间（锚点 + 时长）
function __sleepSyncTimeFromDuration(scene, totalMin) {
    if (!sleepCountdownSession) return;
    const anchor = __sleepAnchorMin(scene);
    const text = __sleepMinToHM(anchor + totalMin);
    if (scene === 'nap') sleepCountdownSession.napTimeValue = text;
    else sleepCountdownSession.nightTimeValue = text;
}

// 系统闹钟同步状态文案（唯一判定；未同步不显示）
function __sleepSystemSyncStatusText() {
    const supported = isSystemAlarmSyncSupported() && window.Android?.canSetSystemAlarm && window.Android.canSetSystemAlarm();
    if (!supported) return '不可用';
    if (!sleepCountdownSyncSystemAlarm) return '';
    if (sleepCountdownSystemSyncState?.ok) return '已同步';
    if (sleepCountdownSystemSyncState?.detailResult) return '失败';
    return '';
}
// 就地刷新状态 pill（不重建 DOM，保住开关的滑动过渡）
function __paintSleepSystemSyncStatus() {
    const text = __sleepSystemSyncStatusText();
    document.querySelectorAll('#sleepAlarmInfoSection .sleep-alarm-status').forEach(el => {
        el.textContent = text;
        el.className = 'sleep-alarm-status' + (text === '已同步' ? ' ok' : (text === '失败' ? ' fail' : ''));
        el.style.display = text ? '' : 'none';
    });
    // 「查看失败详情」同属状态区：就地显隐，避免为了它重建面板而丢掉开关过渡
    const showDetail = !sleepCountdownSystemSyncState?.ok && !!sleepCountdownSystemSyncState?.detailResult;
    document.querySelectorAll('#sleepAlarmInfoSection .sleep-alarm-detail-btn').forEach(el => {
        el.style.display = showDetail ? '' : 'none';
    });
}

// [sleep-duration-wheel] 「按时间」模式：把 "HH:MM" 拆成小时/分钟数字（缺省 06:45）
function __sleepClockParts(scene) {
    const raw = (sleepCountdownSession && (scene === 'nap' ? sleepCountdownSession.napTimeValue : sleepCountdownSession.nightTimeValue)) || '06:45';
    const mt = /^(\d{1,2}):(\d{1,2})/.exec(String(raw));
    const h = mt ? Math.max(0, Math.min(23, parseInt(mt[1], 10) || 0)) : 6;
    const m = mt ? Math.max(0, Math.min(59, parseInt(mt[2], 10) || 0)) : 45;
    const pad2 = (n) => (n < 10 ? '0' + n : String(n));
    return { h: h, m: m, text: pad2(h) + ':' + pad2(m) };
}

function buildAlarmInfoHtml() {
    const plan = getSleepAlarmPlan(Date.now());
    const selectedType = plan.selectedType;
    const supportsSystemSync = isSystemAlarmSyncSupported() && window.Android?.canSetSystemAlarm && window.Android.canSetSystemAlarm();
    const systemSyncShortStatus = __sleepSystemSyncStatusText();

    const modeBtns = `
        <div style="display:flex; border:1px solid var(--border-color); border-radius:10px; overflow:hidden; margin:0;">
            <button type="button" class="btn" style="flex:1; border:none; border-right:1px solid var(--border-color); border-radius:0; padding:8px 0; background:${selectedType === 'night' ? 'var(--color-primary)' : 'transparent'}; color:${selectedType === 'night' ? '#fff' : 'var(--text-color)'};" onclick="setSleepCountdownMode('night')">夜间</button>
            <button type="button" class="btn" style="flex:1; border:none; border-radius:0; padding:8px 0; background:${selectedType === 'nap' ? 'var(--color-primary)' : 'transparent'}; color:${selectedType === 'nap' ? '#fff' : 'var(--text-color)'};" onclick="setSleepCountdownMode('nap')">小睡</button>
        </div>
    `;

    // 闹钟区（[v9.45.0] 三选一互斥）：
    //   ① 顶部一行：「闹钟」+ 不启用 / 应用内 / 系统；系统不可用时置灰不可点；
    //   ② 只要不是「不启用」就展开时间/时长配置；
    //   ③ 展开/收起只切换 .is-open，由 CSS grid-template-rows 过渡 + 内容 opacity/translateY 完成，
    //      不重建 DOM、不逐帧改高度（见 __toggleSleepAlarmExpand）；
    //   ④ 小睡/夜间共用同一个生成器，改一处两支同时生效。
    //   ⑤ [sleep-two-row] 时间、时长两行常显并双向联动；时间行已展示具体时刻，不再单列「预计」。

    // [v9.45.0] 闹钟三选一（互斥）：不启用 / 应用内 / 系统。系统不可用时置灰且不可点。
    const alarmMode = (sleepCountdownAlarmMode === 'system' || sleepCountdownAlarmMode === 'off')
        ? sleepCountdownAlarmMode
        : 'inapp';
    const alarmEnabledChecked = alarmMode !== 'off';
    const segBtn = (value, text, disabled) => `
        <button type="button"
            class="sleep-alarm-seg-btn${alarmMode === value ? ' active' : ''}${disabled ? ' is-disabled' : ''}"
            ${disabled ? 'disabled' : ''}
            onclick="onSleepAlarmModeSelect('${value}')">${text}</button>`;
    // [sleep-two-row] 三选一滑块跟随「闹钟」标题独立成行：紧贴标题下方，
    //   宽度 / 左右边距 / 圆角 / 分段样式与上方「本次睡眠模式」滑块一致，视觉上构成对应的两行。
    const alarmModeSegHtml = `
        <div class="sleep-alarm-mode-seg" role="group" aria-label="闹钟模式">
            ${segBtn('off', '不启用', false)}
            ${segBtn('inapp', '应用内', false)}
            ${segBtn('system', '系统', !supportsSystemSync)}
        </div>`;
    const alarmStatusHtml = `<span class="sleep-alarm-status${systemSyncShortStatus === '已同步' ? ' ok' : (systemSyncShortStatus === '失败' ? ' fail' : '')}"${systemSyncShortStatus ? '' : ' style="display:none;"'}>${systemSyncShortStatus}</span>`;

    const buildAlarmPanel = (kind) => {
        const isNap = kind === 'nap';
        const hPart = isNap ? sleepCountdownSession.napDurationHoursPart : sleepCountdownSession.nightDurationHoursPart;
        const mPart = isNap ? sleepCountdownSession.napDurationMinutesPart : sleepCountdownSession.nightDurationMinutesPart;
        // [sleep-grid] 两行两列：第一行「时间 / 时长」列标题，第二行两组长按数字，
        //   数字组直接作为 grid 子项放在各自标题正下方，两行共用同一组列宽（1fr 1fr）。
        const clock = __sleepClockParts(kind);
        const pad2 = (n) => (n < 10 ? '0' + n : String(n));
        const timeHtml = `<div class="sleep-alarm-time sdp-field" data-sdp-scene="${kind}" data-sdp-mode="time">
                    <span class="sdp-box"><span class="sdp-num" data-sdp-unit="h" role="button" tabindex="0" aria-label="${isNap ? '小睡' : '夜间'}闹钟小时，长按选择">${pad2(clock.h)}</span></span>
                    <span class="sleep-alarm-sep">:</span>
                    <span class="sdp-box"><span class="sdp-num" data-sdp-unit="m" role="button" tabindex="0" aria-label="${isNap ? '小睡' : '夜间'}闹钟分钟，长按选择">${pad2(clock.m)}</span></span>
                </div>`;
        const durationHtml = `<div class="sleep-alarm-duration sdp-field" data-sdp-scene="${kind}" data-sdp-mode="duration">
                    <span class="sdp-box"><span class="sdp-num" data-sdp-unit="h" role="button" tabindex="0" aria-label="${isNap ? '小睡' : '夜间'}时长小时，长按选择">${hPart}</span></span>
                    <span class="sleep-alarm-unit">小时</span>
                    <span class="sdp-box"><span class="sdp-num" data-sdp-unit="m" role="button" tabindex="0" aria-label="${isNap ? '小睡' : '夜间'}时长分钟，长按选择">${mPart}</span></span>
                    <span class="sleep-alarm-unit">分钟</span>
                </div>`;

        return `
        <div class="sleep-alarm-panel" style="${selectedType === kind ? '' : 'display:none;'}">
            <div class="sleep-alarm-head">
                <span class="sleep-alarm-mode-label">闹钟</span>
                ${alarmStatusHtml}
            </div>
            ${alarmModeSegHtml}
            <div class="sleep-alarm-expand${alarmEnabledChecked ? ' is-open' : ''}" aria-hidden="${alarmEnabledChecked ? 'false' : 'true'}">
                <div class="sleep-alarm-expand-inner">
                    <div class="sleep-alarm-config">
                        <span class="sleep-alarm-col-head">时间</span>
                        <span class="sleep-alarm-col-head">时长</span>
                        ${timeHtml}
                        ${durationHtml}
                    </div>
                </div>
            </div>
        </div>`;
    };

    // 「本次睡眠模式」与「启用闹钟」为同组内的两段小标题（同一套字号/颜色/间距），
    // 两者与配置区共用一个组合区块（单一底色/圆角）。
    const modeRow = `
        <div class="sleep-alarm-mode">
            <div class="sleep-alarm-mode-label">本次睡眠模式</div>
            ${modeBtns}
        </div>
    `;

    return `
        <div style="margin-bottom: 12px; text-align:left;">
            <div class="sleep-alarm-group">
                ${modeRow}
                ${buildAlarmPanel('nap')}
                ${buildAlarmPanel('night')}
            </div>
            <button type="button" class="btn btn-secondary sleep-alarm-detail-btn" style="width:100%; margin-top:6px;${(!sleepCountdownSystemSyncState.ok && sleepCountdownSystemSyncState.detailResult) ? '' : 'display:none;'}" onclick="showSleepSystemSyncDetailModal()">查看失败详情</button>
        </div>
    `;
}

function refreshSleepAlarmInfoPanel(autoSync = false) {
    const host = document.getElementById('sleepAlarmInfoSection');
    if (!host) return;
    __sdpAbort();                       // 面板整体重建前，先安全掐断可能正在进行的数字展开
    host.innerHTML = buildAlarmInfoHtml();
    __sdpBindDigits(host, __SLEEP_COUNTDOWN_WHEEL_CTX);   // 重建后重新绑定（携带显式上下文，点按可开数字菜单）
    if (autoSync && sleepCountdownAlarmMode === 'system' && !sleepCountdownSkipAlarm) {
        trySyncSystemAlarmFromCountdown('auto-refresh');
    }
}

// [v9.42.x-alarm-ui4] 轻量展开/收起：
//   不再重建 DOM、也不逐帧改卡片高度——只切换 .is-open，让 grid-template-rows 0fr↔1fr 过渡；
//   内容只做 opacity / translateY（合成层），过渡期间临时关掉该弹窗的 backdrop-filter，
//   避免每帧重新模糊整块毛玻璃。其它弹窗与卡片不受影响。
// [v9.45.0] 原 onSleepAlarmEnabledToggle 已由「闹钟三选一」取代，随之删除（面板整块重建即可）。

function showSleepCountdownModal() {
    let modal = document.getElementById('sleepCountdownModal');
    if (modal) {
        const display = document.getElementById('sleepCountdownDisplay');
        if (display) {
            display.textContent = getSleepCountdownRemainingSeconds();
        }
        refreshSleepAlarmInfoPanel(false);
        return;
    }

    initSleepCountdownSession();
    modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepCountdownModal';
    modal.innerHTML = `
        <div class="modal-content" style="text-align: center; max-width: 360px;">
            <div style="font-size: 3.6rem; margin-bottom: 10px;">😴</div>
            <h3 style="margin-bottom: 6px;">准备入睡</h3>
            <div id="sleepCountdownDisplay" style="font-size: 3rem; font-weight: 700; color: var(--color-primary); margin: 4px 0 12px;">${getSleepCountdownRemainingSeconds()}</div>
            <div id="sleepAlarmInfoSection"></div>
            <div style="display:flex; gap:10px; margin-top:8px;">
                <button class="btn btn-secondary" onclick="cancelSleepCountdown()" style="flex:1;">取消</button>
                <button class="btn btn-primary" onclick="confirmSleepCountdownAndPrepareAlarm()" style="flex:1;">确认</button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    refreshSleepAlarmInfoPanel(false);
}

// 取消入睡倒计时
function cancelSleepCountdown() {
    sleepCountdownState.userCanceled = true;
    stopSleepCountdownTimer();
    if (sleepCountdownSystemSyncState?.ok && sleepCountdownSystemSyncState?.triggerAt) {
        tryCancelSystemAlarmFromCountdown('user-cancel-countdown');
    }
    sleepCountdownSession = null;
    // [v9.42.x-sync] 取消倒计时必须撤回云端"计划入睡"（否则另一端会按 startAt 误接管，F/G 失败模式 1）
    if (sleepState.pendingSleep) {
        sleepState.pendingSleep = null;
        saveSleepState();
    }
    closeSleepCountdownModal();
}

// 关闭入睡倒计时弹窗
function closeSleepCountdownModal() {
    __sdpAbort();                       // 弹窗销毁前收起数字层，避免残留
    const modal = document.getElementById('sleepCountdownModal');
    if (modal) {
        modal.remove();
    }
}

// [v7.13.0] 获取当前UTC时间戳（确保跨时区一致性）
// [v7.14.0] 修复：直接使用 Date.now() 获取正确的 UTC 时间戳
function getCurrentUTCTimestamp() {
    return Date.now();
}

// [v7.16.0] 开始记录睡眠（统一，用于倒计时结束后）
function startSleepRecording() {
    // [v7.16.2] 防止重复调用（visibilitychange 恢复 + setInterval 都可能触发）
    if (sleepState.isSleeping) {
        console.log('[Sleep] startSleepRecording: 已在睡眠中，跳过重复调用');
        stopSleepCountdownTimer();
        closeSleepCountdownModal();
        return;
    }
    stopSleepCountdownTimer();
    closeSleepCountdownModal(); // [v7.16.2] 确保弹窗关闭
    sleepState.isSleeping = true;
    // [v7.16.2] 使用倒计时结束时间作为入睡时间（而非当前时间）
    // 手机休眠时 setInterval 暂停，唤醒后 Date.now() 已是唤醒时间
    // sleepCountdownState.endTime 才是真正的倒计时结束（即入睡）时刻
    const persistedCountdown = localStorage.getItem('sleepCountdownState');
    let countdownEndTime = 0;
    if (sleepCountdownState.endTime > 0) {
        countdownEndTime = sleepCountdownState.endTime;
    } else if (persistedCountdown) {
        try { countdownEndTime = JSON.parse(persistedCountdown).endTime || 0; } catch(e) {}
    }
    sleepState.sleepStartTime = countdownEndTime > 0 ? countdownEndTime : getCurrentUTCTimestamp();
    // [v9.42.x-sync] 本机亲自开始睡眠 → 发起端，恢复发声与本地闹钟
    sleepState.remoteAdopted = false;
    sleepState.initiatorClientId = clientId;
    // [v9.42.x-sync] 每次入睡沿用倒计时阶段生成的会话号（C/D）：
    // 倒计时开始时已通过 pendingSleep 把该会话号传播给另一端，双端因此共享同一会话
    const pendingAtStart = sleepState.pendingSleep;
    sleepState.sessionId = (pendingAtStart && pendingAtStart.sessionId)
        ? pendingAtStart.sessionId
        : __newSleepSessionId(sleepState.sleepStartTime);
    sleepState.pendingSleep = null;
    sleepState.unlockCount = 0;
    sleepState.lastUnlockTime = null;
    saveSleepState();
    updateSleepCard();
    
    // [v9.41.2 通知格式改造] 时间点=入睡时刻（倒计时结束或当下），与记录睡眠同一来源
    // [v9.42.x-sync] 非发起端不发声（本函数只在本机亲自开始时执行，此处为防御性判定）
    if (!__isRemoteSleepSession()) {
        showNotification('😴 开始睡眠', `${formatNotifyClock(sleepState.sleepStartTime)} 开始`, 'task');
    }
    
    // [v9.36.4] 行为工坊：用户自定义「开始睡眠」时触发剧本（默认无动作，不打扰现有逻辑）
    if (window.TimeBot && typeof window.TimeBot.fireScene === 'function') {
        try { window.TimeBot.fireScene('onSleep'); } catch (e) { /* 忽略 */ }
    }
    
    // [v7.19.0] 使用本次倒计时会话配置调度闹钟（支持模式切换与自定义时间）
    const plan = getSleepAlarmPlan(sleepState.sleepStartTime || Date.now());
    console.log('[Sleep] Alarm plan at recording:', plan);

    if (!sleepCountdownAlarmPrepared && sleepCountdownAlarmMode === 'inapp' && !sleepCountdownSkipAlarm && !plan.disabled && plan.triggerAt > Date.now() && window.Android?.scheduleAlarmWithId) {
        const delayMs = plan.triggerAt - Date.now();
        window.Android.scheduleAlarmWithId(plan.alarmId, plan.title, plan.body, delayMs);
        console.log('[Sleep] Alarm scheduled:', plan.selectedType, 'delay(min)=', Math.round(delayMs / 60000));
    } else if (sleepCountdownAlarmMode === 'off' && !sleepCountdownSkipAlarm && !plan.disabled) {
        console.log('[Sleep] Alarm mode=off, skip scheduling');
    }

    // [v9.45.0] 系统模式：前台没同步成功时，入睡这一刻再补一次
    if (sleepCountdownAlarmMode === 'system' && !sleepCountdownSkipAlarm
        && (!sleepCountdownSystemSyncState.ok || !sleepCountdownSystemSyncState.triggerAt)) {
        trySyncSystemAlarmFromCountdown('recording-fallback');
    }

    // 重置本次会话配置，防止影响下次入睡
    sleepCountdownSession = null;
    sleepCountdownAlarmPrepared = false;
    
    // 调用 Android 原生服务监控屏幕解锁
    if (typeof Android !== 'undefined' && Android.startSleepMonitor) {
        try {
            Android.startSleepMonitor();
            console.log('[Sleep] Started Android sleep monitor');
        } catch (e) {
            console.error('[Sleep] Failed to start Android sleep monitor', e);
        }
    }
    
    // 启动定时器更新显示
    if (sleepDurationTimer) clearInterval(sleepDurationTimer);
    sleepDurationTimer = setInterval(updateSleepDurationDisplay, 1000);
}

// [v7.4.0] 屏幕解锁回调（由 Android 原生层调用）
// 注意：这与任务的自动检测解锁惩罚是不同的功能
// - 任务自动检测：检测应用使用时长，用于漏记补录
// - 睡眠解锁检测：检测是否起床，用于结束睡眠记录
window.onSleepScreenUnlock = function() {
    if (!sleepState.isSleeping) return;
    
    const now = Date.now();
    sleepState.unlockCount = (sleepState.unlockCount || 0) + 1;
    
    // [v7.4.0] 自动检测起床逻辑
    if (sleepSettings.autoDetectWake) {
        const sleepDurationMinutes = Math.floor((now - sleepState.sleepStartTime) / 60000);
        const minSleepMinutes = 120; // 至少睡了2小时才考虑自动结束
        
        if (sleepDurationMinutes >= minSleepMinutes) {
            // 检查是否在合理的起床时间范围内（计划起床时间 ± 2小时）
            const [wakeHour, wakeMin] = sleepSettings.plannedWakeTime.split(':').map(Number);
            const currentHour = new Date(now).getHours();
            const currentMin = new Date(now).getMinutes();
            const currentTimeMinutes = currentHour * 60 + currentMin;
            const plannedWakeMinutes = wakeHour * 60 + wakeMin;
            const wakeWindowMinutes = 120; // ±2小时
            
            // 处理跨午夜的情况
            let timeDiff = Math.abs(currentTimeMinutes - plannedWakeMinutes);
            if (timeDiff > 720) timeDiff = 1440 - timeDiff;
            
            if (timeDiff <= wakeWindowMinutes) {
                // 在合理起床时间范围内解锁，弹出确认框
                showWakeConfirmModal();
            }
        }
    }
    
    sleepState.lastUnlockTime = now;
    saveSleepState();
    console.log('[Sleep] Screen unlocked, count:', sleepState.unlockCount);
};

// [v7.4.0] 显示起床确认弹窗
function showWakeConfirmModal() {
    // 避免重复弹出
    if (document.getElementById('wakeConfirmModal')) return;
    
    const sleepDurationMs = Date.now() - sleepState.sleepStartTime;
    const sleepDurationMinutes = Math.floor(sleepDurationMs / 60000);
    const hours = Math.floor(sleepDurationMinutes / 60);
    const mins = sleepDurationMinutes % 60;
    
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'wakeConfirmModal';
    modal.innerHTML = `
        <div class="modal-content" style="text-align: center; max-width: 320px;">
            <div style="font-size: 4rem; margin-bottom: 16px;">☀️</div>
            <h3 style="margin-bottom: 8px;">早安！</h3>
            <p style="color: var(--text-color-light); margin-bottom: 16px;">检测到您已睡眠 <b>${hours}小时${mins}分钟</b></p>
            <p style="margin-bottom: 24px;">确认起床吗？</p>
            <div style="display: flex; gap: 12px;">
                <button class="btn btn-secondary" onclick="closeWakeConfirmModal()" style="flex: 1;">继续睡眠</button>
                <button class="btn btn-primary" onclick="closeWakeConfirmModal(); endUnifiedSleep();" style="flex: 1;">确认起床</button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    
    // 30秒后自动关闭（如果用户继续睡觉没操作）
    setTimeout(() => {
        closeWakeConfirmModal();
    }, 30000);
}

// [v7.4.0] 关闭起床确认弹窗
function closeWakeConfirmModal() {
    const modal = document.getElementById('wakeConfirmModal');
    if (modal) modal.remove();
}

// 确认取消睡眠
function confirmCancelSleep() {
    showConfirmModal(
        '⚠️ 确认取消睡眠？',
        '取消后今日将无法再次进入睡眠模式，且不记录本次睡眠数据。',
        () => {
            cancelSleep();
        },
        '确认取消',
        '返回睡眠'
    );
}

// [v7.16.0] 取消睡眠（统一版本，替代原 cancelSleep + cancelNap）
function cancelSleep() {
    if (!sleepState.isSleeping) return;
    
    sleepState.isSleeping = false;
    sleepState.sleepStartTime = null;
    saveSleepState();
    
    // 停止定时器
    if (sleepDurationTimer) {
        clearInterval(sleepDurationTimer);
        sleepDurationTimer = null;
    }
    
    // 取消可能存在的闹钟
    if (window.Android?.cancelAlarmWithId) {
        window.Android.cancelAlarmWithId(ALARM_ID_NAP);
        window.Android.cancelAlarmWithId(ALARM_ID_SLEEP);  // [v7.16.0]
    }

    // [v7.26.2] 取消睡眠时：尝试自动撤销系统闹钟，若创建过则提示用户手动确认关闭
    if (sleepCountdownSystemSyncState?.ok && sleepCountdownSystemSyncState?.triggerAt) {
        tryCancelSystemAlarmFromCountdown('cancel-sleep-card');
        showToast('⏰ 请手动关闭系统闹钟：本次睡眠已同步系统闹钟，若仍响起，请到系统时钟应用手动关闭');
    }
    
    // 停止 Android 原生监控
    if (typeof Android !== 'undefined' && Android.stopSleepMonitor) {
        try { Android.stopSleepMonitor(); } catch (e) {}
    }
    
    updateSleepCard();
    // [v9.42.x-sync] 非发起端不发声（即使在本机手动取消，也只是同步状态，不响提示音）
    if (!__isRemoteSleepSession()) {
        showNotification('❌ 睡眠已取消', '可随时重新开始', 'task');
    }
}

// [v7.7.0] 切换小睡功能开关
function toggleNapEnabled() {
    const toggle = document.getElementById('sleepNapToggle');
    const panel = document.getElementById('napSettingsPanel');
    sleepSettings.napEnabled = toggle ? toggle.checked : false;
    if (panel) {
        panel.style.display = sleepSettings.napEnabled ? '' : 'none';
    }
    saveSleepSettings();
    updateSleepCard();
}

// [v7.7.0] 更新小睡时长设置
function updateNapDuration(value) {
    const minutes = parseInt(value) || 30;
    sleepSettings.napDurationMinutes = Math.max(5, Math.min(120, minutes));
    document.getElementById('napDurationValue').textContent = sleepSettings.napDurationMinutes + '分钟';
    saveSleepSettings();
}

// [v7.7.0] 更新小睡奖励设置
// [v7.9.3] 闹钟 ID 常量（避免不同功能的闹钟互相覆盖）
const ALARM_ID_TASK = 1;      // 任务闹钟
const ALARM_ID_NAP = 2;       // 小睡闹钟
const ALARM_ID_SLEEP = 3;     // 夜间睡眠闹钟

// [v7.9.3] 检查并请求闹钟权限
async function checkAlarmPermission() {
    if (window.Android?.canScheduleExactAlarms) {
        const hasPermission = window.Android.canScheduleExactAlarms();
        if (!hasPermission) {
            const result = await showConfirm(
                '需要"精确闹钟"权限才能在小睡结束时准时提醒。\n\n点击确定将跳转到设置页面，请开启"允许设置精确闹钟"权限。',
                '需要闹钟权限'
            );
            if (result && window.Android?.openAlarmSettings) {
                window.Android.openAlarmSettings();
            }
            return false;
        }
        return true;
    }
    // 非 Android 环境或旧版本，假设有权限
    return true;
}

function updateNapReward(value) {
    sleepSettings.napReward = parseInt(value) || 15;
    saveSleepSettings();
}

// [v7.16.0] 统一结束睡眠（智能检测夜间/小睡）
// 替代原 endSleep + endNap，根据入睡时间和时长自动判定类型
async function endUnifiedSleep() {
    if (!sleepState.isSleeping) return;
    
    const wakeTime = Date.now();
    const startTime = sleepState.sleepStartTime;
    const sleepDurationMs = wakeTime - startTime;
    const sleepDurationMinutes = Math.floor(sleepDurationMs / 60000);
    
    // [v7.16.0] 智能检测睡眠类型
    const detectedType = detectSleepType(startTime, wakeTime);
    
    // 取消可能存在的闹钟
    if (window.Android?.cancelAlarmWithId) {
        window.Android.cancelAlarmWithId(ALARM_ID_NAP);
        window.Android.cancelAlarmWithId(ALARM_ID_SLEEP);  // [v7.16.0]
    }
    
    // 停止 Android 原生监控
    if (typeof Android !== 'undefined' && Android.stopSleepMonitor) {
        try { Android.stopSleepMonitor(); } catch (e) { console.error(e); }
    }
    
    // 停止定时器
    if (sleepDurationTimer) {
        clearInterval(sleepDurationTimer);
        sleepDurationTimer = null;
    }
    
    // [v7.16.1] 直接按检测类型结算，不再弹出确认弹窗
    await doSleepSettlement(startTime, wakeTime, sleepDurationMinutes, detectedType, sleepState.sessionId || null);
}

// [v7.16.0] 显示睡眠结算确认弹窗
function showSleepSettlementModal(startTime, wakeTime, durationMinutes, detectedType) {
    const startStr = formatSleepTimeHM(startTime);
    const wakeStr = formatSleepTimeHM(wakeTime);
    const hours = Math.floor(durationMinutes / 60);
    const mins = durationMinutes % 60;
    const durationText = hours > 0 ? `${hours}小时${mins > 0 ? mins + '分钟' : ''}` : `${mins}分钟`;
    
    // 预计算两种方案的结果
    const nightResult = calculateSleepReward(startTime, wakeTime);
    // [v9.34.0] 与结算保持一致的统一倍率：净奖励走获取倍率，净惩罚走消费倍率
    if (nightResult.totalReward !== 0) {
        const mult = nightResult.totalReward > 0 ? getEarnMultiplier() : getSpendMultiplier();
        if (mult !== 1.0) nightResult.totalReward = Math.round(nightResult.totalReward * mult);
    }
    const napRewardBase = durationMinutes >= sleepSettings.napDurationMinutes ? sleepSettings.napReward : 0;
    const napMultiplier = getEarnMultiplier();
    const napReward = Math.round(napRewardBase * napMultiplier);
    
    const nightRewardText = nightResult.totalReward >= 0 ? `+${nightResult.totalReward}` : `${nightResult.totalReward}`;
    const napRewardText = napReward > 0 ? `+${napReward}` : '0';
    
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepSettlementModal';
    modal.innerHTML = `
        <div class="modal-content" style="text-align: center; max-width: 380px;">
            <div style="font-size: 3rem; margin-bottom: 8px;">${detectedType === 'night' ? '🌅' : '💤'}</div>
            <h3 style="margin-bottom: 4px;">睡眠结算</h3>
            <p style="color: var(--text-color-light); margin-bottom: 16px;">${startStr} ~ ${wakeStr}，共 ${durationText}</p>
            
            <div style="margin-bottom: 16px;">
                <p style="font-size: 0.85rem; color: var(--text-color-light); margin-bottom: 12px;">系统检测为<b>${detectedType === 'night' ? '夜间睡眠' : '日间小睡'}</b>，你也可以手动切换：</p>
                <div style="display: flex; gap: 8px; justify-content: center;">
                    <button id="settlementTypeNight" class="btn ${detectedType === 'night' ? 'btn-primary' : 'btn-secondary'}" 
                        onclick="switchSettlementType('night')" style="flex: 1; font-size: 0.85rem; padding: 8px 12px;">
                        🌙 夜间睡眠<br><span style="font-size: 0.75rem; opacity: 0.8;">${nightRewardText} 分钟</span>
                    </button>
                    <button id="settlementTypeNap" class="btn ${detectedType === 'nap' ? 'btn-primary' : 'btn-secondary'}" 
                        onclick="switchSettlementType('nap')" style="flex: 1; font-size: 0.85rem; padding: 8px 12px;">
                        💤 日间小睡<br><span style="font-size: 0.75rem; opacity: 0.8;">${napRewardText} 分钟</span>
                    </button>
                </div>
            </div>
            
            <div style="display: flex; gap: 12px;">
                <button class="btn btn-secondary" onclick="cancelSettlementAndResume()" style="flex: 1;">继续睡眠</button>
                <button class="btn btn-primary" onclick="confirmSleepSettlement()" style="flex: 1;">确认结算</button>
            </div>
        </div>
    `;
    
    // 存储结算数据到弹窗
    modal.dataset.startTime = startTime;
    modal.dataset.wakeTime = wakeTime;
    modal.dataset.durationMinutes = durationMinutes;
    modal.dataset.selectedType = detectedType;
    // [v9.42.x-sync] 结算弹窗期间会话号可能被云端结束事件覆盖，这里固化当时的会话号
    modal.dataset.sessionId = sleepState.sessionId || '';
    modal.dataset.nightReward = JSON.stringify(nightResult);
    modal.dataset.napReward = napReward;
    
    document.body.appendChild(modal);
}

// [v7.16.0] 切换结算类型
function switchSettlementType(type) {
    const modal = document.getElementById('sleepSettlementModal');
    if (!modal) return;
    modal.dataset.selectedType = type;
    const nightBtn = document.getElementById('settlementTypeNight');
    const napBtn = document.getElementById('settlementTypeNap');
    if (nightBtn) {
        nightBtn.className = type === 'night' ? 'btn btn-primary' : 'btn btn-secondary';
    }
    if (napBtn) {
        napBtn.className = type === 'nap' ? 'btn btn-primary' : 'btn btn-secondary';
    }
}

// [v7.16.0] 取消结算，恢复睡眠状态
function cancelSettlementAndResume() {
    const modal = document.getElementById('sleepSettlementModal');
    if (modal) modal.remove();
    // 恢复睡眠状态（重新启动定时器和监控）
    if (sleepState.isSleeping) {
        if (typeof Android !== 'undefined' && Android.startSleepMonitor) {
            try { Android.startSleepMonitor(); } catch (e) {}
        }
        sleepDurationTimer = setInterval(updateSleepDurationDisplay, 1000);
        updateSleepCard();
    }
}

// [v7.16.0] 确认睡眠结算（兼容弹窗调用）
async function confirmSleepSettlement() {
    const modal = document.getElementById('sleepSettlementModal');
    if (!modal) return;
    
    const startTime = Number(modal.dataset.startTime);
    const wakeTime = Number(modal.dataset.wakeTime);
    const durationMinutes = Number(modal.dataset.durationMinutes);
    const selectedType = modal.dataset.selectedType;
    const sessionId = modal.dataset.sessionId || null;
    
    modal.remove();
    await doSleepSettlement(startTime, wakeTime, durationMinutes, selectedType, sessionId);
}

// [v7.16.1] 实际执行睡眠结算（直接调用或从弹窗确认调用）
// [v7.32.0] 重构：添加睡眠历史记录保存
// [v9.42.x-sync] 幂等结算（C/D）：
//   - settleSessionId = 本次结算的会话号（来自 sleepState.sessionId / 云端传播 / 结算弹窗快照）
//   - 交易 id 固定为 `slp_<sessionId>` → 云端 addTransaction 按 txId 幂等，双端并发结束只落一条
//   - 进入前先查本地台账/交易反查，已结算则只收敛状态、不建记录、不二次奖惩
async function doSleepSettlement(startTime, wakeTime, durationMinutes, selectedType, settleSessionId) {
    // [v9.42.x-sync] 会话键：优先显式传入；否则本机当前会话；再否则用入睡时刻生成确定性的兼容键
    const sessionKey = settleSessionId || sleepState.sessionId || ('legacy-' + (Number(startTime) || 0));
    if (__isSleepSessionSettled(sessionKey)) {
        console.log('[doSleepSettlement] 该会话已结算，跳过重复结算:', sessionKey);
        sleepState.isSleeping = false;
        sleepState.sleepStartTime = null;
        sleepState.sessionId = null;
        sleepState.pendingSleep = null;
        saveSleepState();
        updateSleepCard();
        updateAllUI();
        return;
    }
    // 先登记（in-flight 防同进程并发，台账防进程重启后重放）
    __markSleepSessionSettled(sessionKey);

    // [v7.32.0-debug] Android 原生日志
    if (window.Android?.nativeLog) {
        window.Android.nativeLog('SleepSettlement', 'doSleepSettlement 开始, 类型: ' + selectedType);
        window.Android.nativeLog('SleepSettlement', 'startTime: ' + startTime + ', wakeTime: ' + wakeTime);
    }
    console.log('[doSleepSettlement] 开始结算, 类型:', selectedType, '时长:', durationMinutes, '分钟, 会话:', sessionKey);
    
    // 重置状态（同时写入"已结算会话"标记，供另一端判定 A 分支时跳过重复结算）
    sleepState.isSleeping = false;
    sleepState.sleepStartTime = null;
    sleepState.sessionId = null;
    sleepState.pendingSleep = null;
    sleepState.lastSettledSessionId = sessionKey;
    sleepState.lastSettledAt = Date.now();
    sleepState.lastSettledStartTime = Number(startTime) || 0;
    
    // [v9.36.4] 行为工坊：用户自定义「苏醒」时触发剧本（默认无动作，不打扰现有逻辑）
    if (window.TimeBot && typeof window.TimeBot.fireScene === 'function') {
        try { window.TimeBot.fireScene('onWake'); } catch (e) { /* 忽略 */ }
    }
    
    if (selectedType === 'night') {
        console.log('[doSleepSettlement] 处理夜间睡眠结算');
        if (window.Android?.nativeLog) {
            window.Android.nativeLog('SleepSettlement', '处理夜间睡眠结算');
        }
        // 夜间睡眠：使用完整奖惩计算
        const result = calculateSleepReward(startTime, wakeTime);
        // [v9.34.0] 统一倍率：净奖励走获取倍率（均衡/turbo），净惩罚走消费倍率（turbo），与普通任务一致
        let sleepAdjustInfo = null;
        if (result.totalReward !== 0) {
            const mult = result.totalReward > 0 ? getEarnMultiplier() : getSpendMultiplier();
            if (mult !== 1.0) {
                sleepAdjustInfo = { multiplier: mult, originalAmount: result.totalReward };
                result.totalReward = Math.round(result.totalReward * mult);
            }
        }
        const sleepCycleDate = getSleepCycleDate(startTime);
        
        // [v10.0.0] 创建完整的睡眠记录（仅用于 lastSleepRecord，权威数据走 transaction）
        const sleepRecord = {
            date: sleepCycleDate,
            sleepStartTime: startTime,
            wakeTime: wakeTime,
            durationMinutes: durationMinutes,
            reward: result.totalReward,
            details: result,
            sleepType: 'night',
            timestamp: Date.now()
        };

        // [v10.0.0] 更新 lastSleepRecord（本地快速引用，非权威）
        sleepState.lastSleepRecord = sleepRecord;
        clearSleepHistoryCache();

        // [v7.32.0] 保存睡眠状态
        console.log('[doSleepSettlement] 调用 saveSleepState');
        if (window.Android?.nativeLog) {
            window.Android.nativeLog('SleepSettlement', '调用 saveSleepState');
        }
        saveSleepState();

        // [v10.0.0] 创建交易记录并等待完成（权威源：tb_transaction）
        if (result.totalReward !== 0) {
            const txType = result.totalReward > 0 ? 'earn' : 'spend';
            const txAmount = Math.abs(result.totalReward) * 60;
            const sleepStartStr = formatSleepTimeHM(startTime);
            const wakeStr = formatSleepTimeHM(wakeTime);
            const durationStr = formatSleepDuration(durationMinutes);
            const txNote = `${sleepStartStr}~${wakeStr} ${durationStr}`;

            const transaction = {
                id: 'slp_' + sessionKey,
                type: txType,
                taskName: '睡眠时间管理',
                amount: txAmount,
                timestamp: wakeTime,
                description: `😴 夜间睡眠: ${txNote}${sleepAdjustInfo ? ` ×${sleepAdjustInfo.multiplier} (${typeof turboMode !== 'undefined' && turboMode.enabled ? 'Turbo' : '均衡调整'})` : ''}`,
                note: txNote,
                category: txType === 'earn' ? (sleepSettings.earnCategory || '系统') : (sleepSettings.spendCategory || '系统'),
                isSystem: true,
                sleepData: {
                    startTime: startTime,
                    wakeTime: wakeTime,
                    durationMinutes: durationMinutes,
                    sleepType: 'night',
                    sessionId: sessionKey,
                    details: result,
                    plannedBedtime: sleepSettings.plannedBedtime,
                    plannedWakeTime: sleepSettings.plannedWakeTime,
                    targetDurationMinutes: sleepSettings.targetDurationMinutes
                }
            };
            
            // [v7.32.0-fix] 等待交易写入完成，确保数据持久化
            try {
                console.log('[doSleepSettlement] 等待交易写入...');
                await addTransaction(transaction);
                console.log('[doSleepSettlement] ✅ 交易写入成功');
            } catch (err) {
                console.error('[doSleepSettlement] ❌ 交易写入失败:', err);
                if (window.Android?.nativeLog) {
                    window.Android.nativeLog('SleepSettlement', '交易写入失败: ' + err.message);
                }
            }

            // [v9.41.0] 写入后按「奖励依据」把该夜两条睡眠记录归位（幂等；另一条转参考轨）
            try {
                await settleNightSleepReward(getLocalDateString(new Date(wakeTime)));
            } catch (e) {
                console.error('[doSleepSettlement] 睡眠奖惩归位失败:', e);
            }
            
            // [v9.9.0] 余额由 addTransaction 内部更新，此处不再重复
            // [v9.1.0] dailyChanges 由云端 tb_daily 权威管理，提交睡眠时云端已自动更新
            // 不再需要本地 recalculateDailyStats
        }
        
        // [v7.32.0-fix] 强制保存数据
        await saveLocalCache();
        
        updateSleepCard();
        updateAllUI();
        __clearSleepSettlementInFlight(sessionKey);
        showSleepResultModal(result, durationMinutes);
        
    } else {
        // 日间小睡：记录与奖励脱钩（v9.42.x-nap）
        // 规则：只要用户手动结束小睡，就一定产生一条记录（amount 可为 0）；
        //       「是否达标」只决定发不发奖励，不再决定记录是否存在。
        const sleepCycleDate = getSleepCycleDate(startTime);
        const napTargetMinutes = Number(sleepSettings.napDurationMinutes) || 30;
        const metTarget = durationMinutes >= napTargetMinutes;

        let reward = 0;
        let napAdjustInfo = null;
        if (metTarget) {
            const multiplier = getEarnMultiplier();
            if (multiplier !== 1.0) napAdjustInfo = { multiplier };
            reward = Math.round(sleepSettings.napReward * multiplier);
        }
        
        // [v10.0.0] 创建小睡记录（仅用于 lastSleepRecord，权威数据走 transaction）
        const sleepRecord = {
            date: sleepCycleDate,
            sleepStartTime: startTime,
            wakeTime: wakeTime,
            durationMinutes: durationMinutes,
            reward: reward,
            sleepType: 'nap',
            metTarget: metTarget,
            timestamp: Date.now()
        };

        sleepState.lastSleepRecord = sleepRecord;
        clearSleepHistoryCache();
        saveSleepState();

        // [v9.42.x-nap] 未达标也写：amount = 0 → addTransaction 里余额 += 0，余额计算完全不受影响
        const txAmount = reward * 60;
        const transaction = {
            id: 'slp_' + sessionKey,
            type: 'earn',
            taskName: '睡眠时间管理',
            amount: txAmount,
            timestamp: wakeTime,
            description: metTarget
                ? `💤 日间小睡: ${durationMinutes}分钟${napAdjustInfo ? ` ×${napAdjustInfo.multiplier} (${typeof turboMode !== 'undefined' && turboMode.enabled ? 'Turbo' : '均衡调整'})` : ''}`
                : `💤 日间小睡: ${durationMinutes}分钟（未达 ${napTargetMinutes} 分钟目标）`,
            note: metTarget
                ? `小睡 ${durationMinutes} 分钟`
                : `小睡 ${durationMinutes} 分钟（未达 ${napTargetMinutes} 分钟目标，未计奖励）`,
            category: sleepSettings.earnCategory || '系统',
            isSystem: true,
            sleepData: {
                startTime: startTime,
                wakeTime: wakeTime,
                durationMinutes: durationMinutes,
                sleepType: 'nap',
                sessionId: sessionKey,
                details: {
                    totalReward: reward,
                    napTargetMinutes: napTargetMinutes,
                    metTarget: metTarget
                }
            }
        };

        // [v7.32.0-fix] 等待交易写入完成
        try {
            console.log('[doSleepSettlement] 等待小睡交易写入...', metTarget ? '(达标)' : '(未达标，金额 0)');
            await addTransaction(transaction);
            console.log('[doSleepSettlement] ✅ 小睡交易写入成功');
        } catch (err) {
            console.error('[doSleepSettlement] ❌ 小睡交易写入失败:', err);
            if (window.Android?.nativeLog) {
                window.Android.nativeLog('SleepSettlement', '小睡交易写入失败: ' + err.message);
            }
        }
        // [v9.9.0] 余额由 addTransaction 内部更新，此处不再重复
        // [v9.1.0] dailyChanges 由云端 tb_daily 推送，删除本地写入

        // [v9.42.x-nap] 明确反馈：时长 · 目标 · 是否发放奖励
        // 通知（后台也能看到，非发起端静音）+ 应用内 toast（通知被关时也一定有感知）
        const __napRange = `${formatNotifyClock(startTime)}~${formatNotifyClock(wakeTime)} · 用时 ${formatTime(Math.round(durationMinutes * 60))}`;
        if (metTarget) {
            if (!__isRemoteSleepSession()) {
                showNotification('✨ 小睡完成', `${__napRange} · +${reward}分钟`, 'task');
            }
            showToast(`✨ 小睡已记录：${formatSleepDuration(durationMinutes)} · 达成 ${napTargetMinutes} 分钟目标 · +${reward}分钟`, 4000);
        } else {
            if (!__isRemoteSleepSession()) {
                showNotification('💤 小睡已记录', `${__napRange} · 未达 ${napTargetMinutes} 分钟目标 · 未计奖励`, 'task');
            }
            showToast(`💤 小睡已记录：${formatSleepDuration(durationMinutes)} · 目标 ${napTargetMinutes} 分钟 · 未达标，未计奖励`, 4500);
        }
        
        // [v7.32.0-fix] 强制保存数据
        await saveLocalCache();
        
        updateSleepCard();
        updateAllUI();
        __clearSleepSettlementInFlight(sessionKey);
    }
}

// [v7.7.0] 计算睡眠奖惩（移除解锁惩罚）
function calculateSleepReward(sleepStartTime, wakeTime) {
    const sleepStart = new Date(sleepStartTime);
    const wake = new Date(wakeTime);
    const sleepDurationMinutes = Math.floor((wakeTime - sleepStartTime) / 60000);
    
    // 解析计划时间
    const [plannedBedHour, plannedBedMin] = sleepSettings.plannedBedtime.split(':').map(Number);
    const [plannedWakeHour, plannedWakeMin] = sleepSettings.plannedWakeTime.split(':').map(Number);
    
    // 构建计划入睡时间（[v9.41.2] 算法C：锚点=「醒来日 − 1 天」的计划就寝时刻，对齐术语表铁律
    // 「这一夜 = businessDate − 1 天」。旧逻辑以"入睡日"为锚、仅 00:00-05:59 回退一天，
    // 导致熬夜后 06:00 起入睡被误判为"早睡奖励"（如 09:11 入睡被判早睡 888 分钟））
    const plannedBedtime = new Date(wake);
    plannedBedtime.setDate(plannedBedtime.getDate() - 1);
    plannedBedtime.setHours(plannedBedHour, plannedBedMin, 0, 0);

    // 构建计划起床时间（[v9.41.2] 锚点=醒来日当天的计划起床时刻。旧逻辑把 18 点后醒来推到
    // 次日、误判为"早起奖励"，与就寝分支同源错误，一并移除）
    const plannedWakeTime = new Date(wake);
    plannedWakeTime.setHours(plannedWakeHour, plannedWakeMin, 0, 0);
    
    // 计算入睡偏差（分钟，负数=早睡，正数=晚睡）
    const bedtimeDiffMinutes = Math.floor((sleepStart - plannedBedtime) / 60000);
    
    // 计算起床偏差（分钟，负数=早起，正数=晚起）
    const wakeDiffMinutes = Math.floor((wake - plannedWakeTime) / 60000);
    
    // 计算时长偏差
    const durationDiffMinutes = sleepDurationMinutes - sleepSettings.targetDurationMinutes;
    const durationDeviationMinutes = Math.abs(durationDiffMinutes) - sleepSettings.durationTolerance;
    
    let result = {
        bedtimeDiff: bedtimeDiffMinutes,
        bedtimeReward: 0,
        wakeDiff: wakeDiffMinutes,
        wakeReward: 0,
        durationDiff: durationDiffMinutes,
        durationReward: 0,
        toleranceBonus: 0,
        totalReward: 0,
    };
    
    // 入睡奖惩
    if (bedtimeDiffMinutes < 0) {
        // 早睡：奖励
        result.bedtimeReward = Math.abs(bedtimeDiffMinutes) * sleepSettings.earlyBedtimeRate;
    } else if (bedtimeDiffMinutes > 0) {
        // 晚睡：惩罚
        result.bedtimeReward = -bedtimeDiffMinutes * sleepSettings.lateBedtimeRate;
    }
    
    // 起床奖惩
    if (wakeDiffMinutes < 0) {
        // 早起：奖励
        result.wakeReward = Math.abs(wakeDiffMinutes) * sleepSettings.earlyWakeRate;
    } else if (wakeDiffMinutes > 0) {
        // 晚起：惩罚
        result.wakeReward = -wakeDiffMinutes * sleepSettings.lateWakeRate;
    }
    
    // 时长奖惩
    if (durationDeviationMinutes <= 0) {
        // 在容差范围内：固定奖励
        result.toleranceBonus = sleepSettings.toleranceReward;
        result.durationReward = 0;
    } else {
        // 超出容差：惩罚
        result.durationReward = -durationDeviationMinutes * sleepSettings.durationDeviationRate;
    }
    
    // 计算总奖惩
    result.totalReward = Math.round(
        result.bedtimeReward + 
        result.wakeReward + 
        result.toleranceBonus + 
        result.durationReward
    );
    
    return result;
}

// 显示睡眠结果弹窗
function showSleepResultModal(result, durationMinutes) {
    const isPositive = result.totalReward >= 0;
    const emoji = isPositive ? '🌅' : '😓';
    const color = isPositive ? 'var(--color-success)' : 'var(--color-danger)';
    
    let detailsHtml = '<div style="text-align: left; font-size: 0.9rem; margin-top: 16px;">';
    
    // 入睡
    if (result.bedtimeDiff !== 0) {
        const bedIcon = result.bedtimeDiff < 0 ? '🌙' : '⚠️';
        const bedText = result.bedtimeDiff < 0 ? `早睡 ${Math.abs(result.bedtimeDiff)} 分钟` : `晚睡 ${result.bedtimeDiff} 分钟`;
        const bedReward = result.bedtimeReward >= 0 ? `+${result.bedtimeReward.toFixed(1)}` : result.bedtimeReward.toFixed(1);
        detailsHtml += `<div style="display: flex; justify-content: space-between; margin-bottom: 8px;"><span>${bedIcon} ${bedText}</span><span style="color: ${result.bedtimeReward >= 0 ? 'var(--color-success)' : 'var(--color-danger)'}">${bedReward} 分钟</span></div>`;
    }
    
    // 起床
    if (result.wakeDiff !== 0) {
        const wakeIcon = result.wakeDiff < 0 ? '🌅' : '⚠️';
        const wakeText = result.wakeDiff < 0 ? `早起 ${Math.abs(result.wakeDiff)} 分钟` : `晚起 ${result.wakeDiff} 分钟`;
        const wakeReward = result.wakeReward >= 0 ? `+${result.wakeReward.toFixed(1)}` : result.wakeReward.toFixed(1);
        detailsHtml += `<div style="display: flex; justify-content: space-between; margin-bottom: 8px;"><span>${wakeIcon} ${wakeText}</span><span style="color: ${result.wakeReward >= 0 ? 'var(--color-success)' : 'var(--color-danger)'}">${wakeReward} 分钟</span></div>`;
    }
    
    // 时长
    if (result.toleranceBonus > 0) {
        detailsHtml += `<div style="display: flex; justify-content: space-between; margin-bottom: 8px;"><span>✅ 时长达标奖励</span><span style="color: var(--color-success)">+${result.toleranceBonus} 分钟</span></div>`;
    } else if (result.durationReward < 0) {
        const durText = result.durationDiff > 0 ? '睡眠过多' : '睡眠不足';
        detailsHtml += `<div style="display: flex; justify-content: space-between; margin-bottom: 8px;"><span>❌ ${durText}</span><span style="color: var(--color-danger)">${result.durationReward.toFixed(1)} 分钟</span></div>`;
    }
    
    detailsHtml += '</div>';
    
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepResultModal';
    modal.innerHTML = `
        <div class="modal-content" style="text-align: center; max-width: 360px;">
            <div style="font-size: 3rem; margin-bottom: 8px;">${emoji}</div>
            <h3 style="margin-bottom: 4px;">睡眠结算</h3>
            <p style="color: var(--text-color-light); margin-bottom: 16px;">睡眠时长: ${formatSleepDuration(durationMinutes)}</p>
            <div style="font-size: 2rem; font-weight: 700; color: ${color}; margin-bottom: 8px;">
                ${result.totalReward >= 0 ? '+' : ''}${result.totalReward} 分钟
            </div>
            ${detailsHtml}
            <button class="btn btn-primary" onclick="document.getElementById('sleepResultModal').remove()" style="width: 100%; margin-top: 16px;">知道了</button>
        </div>
    `;
    document.body.appendChild(modal);
}

// 格式化睡眠时长
function formatSleepDuration(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    if (h > 0 && m > 0) return `${h}小时${m}分钟`;
    if (h > 0) return `${h}小时`;
    return `${m}分钟`;
}

// [v7.4.1] 时间格式: HH:MM
// [v9.44.0] 输入框取值格式：<input type="time"> 必须 HH:MM
function formatSleepTimeInputHM(timeMs) {
    const d = new Date(timeMs);
    const h = d.getHours().toString().padStart(2, '0');
    const m = d.getMinutes().toString().padStart(2, '0');
    return `${h}:${m}`;
}
// 数据区/设置区时钟统一 HH:MM（24 小时制、两位补零）；入参为存储值 "HH:MM"
function formatSettingClockHM(v) {
    const m = String(v || '').match(/^(\d{1,2}):(\d{2})$/);
    return m ? `${m[1].padStart(2, '0')}:${m[2]}` : String(v || '');
}
// 时间点统一 HH:MM（24 小时制、两位补零）；复用输入框格式化，避免两份实现
function formatSleepTimeHM(timeMs) {
    return formatSleepTimeInputHM(timeMs);
}

// [v7.16.0] 显示睡眠历史（统一显示所有睡眠记录）
function showSleepHistory() {
    showNightSleepDetailModal();
}

// [v7.8.3] 夜间睡眠详情弹窗（带条形图）
// [v9.36.5] 近7日图表模式：night=近7天夜间睡眠 / nap=近7天小睡（左右切换按钮）
let sleepWeekChartMode = 'night';

// [v9.36.5] 近7日图表：夜间/小睡标题右侧左右切换（复用 .view-switch-btn 样式）
function switchSleepWeekChart() {
    sleepWeekChartMode = (sleepWeekChartMode === 'nap') ? 'night' : 'nap';
    const c = document.getElementById('sleepWeekChartContainer');
    if (c) {
        c.innerHTML = sleepWeekChartSection();
        fitSleepWeekBars(c);
        requestAnimationFrame(function () { fitSleepWeekBars(c); });
    }
}

// [v9.36.5] 构建近7日图表区（夜间 = 原近7天睡眠逻辑；小睡 = 当天小睡，样式与夜间一致）
function sleepWeekChartSection() {
    const isNap = sleepWeekChartMode === 'nap';
    const today = new Date();
    const recentRecords = [];
    // [v9.36.5] 近7日含今天（今天~6天前），与"按结束日归属"口径一致（今天结束的睡眠/小睡显示在今天行）
    const dayLabels = ['今天', '昨天', '前天'];

    const parseTimeToHours = (timeStr) => { const [h, m] = timeStr.split(':').map(Number); return h + m / 60; };
    const plannedBedHour = parseTimeToHours(sleepSettings.plannedBedtime);
    const plannedWakeHour = parseTimeToHours(sleepSettings.plannedWakeTime);
    // [v9.41.1] 与首页睡眠卡片**同一套比例公式**（SLEEP_AXIS_EDGE_RATIO）：
    // 计划虚线 = 计划时刻在刻度上的真实位置，边距按比例推出而非写死 1h，
    // 否则同一 App 里"卡片"与"近 7 天"两张图的刻度会不一致。
    let plannedSpanHour = plannedWakeHour - plannedBedHour;
    if (plannedSpanHour <= 0) plannedSpanHour += 24;         // 跨零点
    const axisEdgeHour = sleepAxisEdgeHour(plannedSpanHour, SLEEP_AXIS_EDGE_RATIO);
    const axisStartHour = plannedBedHour - axisEdgeHour;
    const axisEndHour = plannedWakeHour + axisEdgeHour;
    let axisTotalHours;
    if (axisEndHour < axisStartHour || (axisEndHour < 12 && axisStartHour > 12)) {
        axisTotalHours = (24 - axisStartHour) + axisEndHour;
    } else {
        axisTotalHours = axisEndHour - axisStartHour;
    }
    const bedtimePercent = (axisEdgeHour / axisTotalHours) * 100;
    const waketimePercent = ((axisTotalHours - axisEdgeHour) / axisTotalHours) * 100;

    // [v9.41.1] 小睡计划轴：与首页小睡卡片同一套比例公式
    const napPlanStartH = parseTimeToHours(sleepSettings.napPlanStart || '12:00');
    const napPlanEndH = parseTimeToHours(sleepSettings.napPlanEnd || '14:00');
    const napAxisBufferH = sleepAxisEdgeHour(napPlanEndH - napPlanStartH, SLEEP_AXIS_EDGE_RATIO);
    const napAxisStartHour = napPlanStartH - napAxisBufferH;
    const napAxisEndHour = napPlanEndH + napAxisBufferH;
    let napAxisTotalHours;
    if (napAxisEndHour < napAxisStartHour || (napAxisEndHour < 12 && napAxisStartHour > 12)) {
        napAxisTotalHours = (24 - napAxisStartHour) + napAxisEndHour;
    } else {
        napAxisTotalHours = napAxisEndHour - napAxisStartHour;
    }
    const napStartPct = (napAxisBufferH / napAxisTotalHours) * 100;
    const napEndPct = ((napAxisTotalHours - napAxisBufferH) / napAxisTotalHours) * 100;
    const napTimeToPercent = (timestamp) => {
        const d = new Date(timestamp);
        let hour = d.getHours() + d.getMinutes() / 60;
        if (hour < napAxisStartHour) hour += 24;
        let rel = hour - napAxisStartHour;
        rel = Math.max(0, Math.min(rel, napAxisTotalHours));
        return (rel / napAxisTotalHours) * 100;
    };

    // 夜间时间轴换算（跨午夜）
    const timeToPercent = (timestamp, isWakeTime = false) => {
        const d = new Date(timestamp);
        let hour = d.getHours() + d.getMinutes() / 60;
        if (!isWakeTime && hour > axisEndHour && hour < axisStartHour) hour -= 24;
        if (isWakeTime && hour < axisStartHour && axisStartHour > 12) hour += 24;
        let relativeHour;
        if (hour >= axisStartHour) relativeHour = hour - axisStartHour;
        else relativeHour = (24 - axisStartHour) + hour;
        relativeHour = Math.max(0, Math.min(relativeHour, axisTotalHours));
        return (relativeHour / axisTotalHours) * 100;
    };
    // 小睡时间轴换算已由上方 napTimeToPercent（计划轴）替代
    const formatTimeHM = (timestamp) => { const d = new Date(timestamp); return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0'); };
    const formatRewardHours = (minutes) => { const h = (Math.abs(minutes) / 60).toFixed(1); return `${minutes >= 0 ? '+' : '-'}${h}h`; };

    for (let i = 0; i < 7; i++) {
        const d = new Date(today);
        d.setDate(d.getDate() - i);
        const dateStr = getLocalDateString(d);
        // [v9.36.5] 夜间记录按"结束日"匹配（今日/昨日/M月D日，与卡片口径一致）
        const record = getSleepRecordByEndDate(dateStr);
        // 今天/昨天/前天沿用相对说法；第 4～7 天显示实际日期 MM-DD
        const dayLabel = i < 3
            ? dayLabels[i]
            : String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        recentRecords.push({ date: dateStr, dayLabel, record });
    }

    // 当天小睡聚合：按类型判定（[v9.42.x-nap] 未达标小睡也产生记录，amount=0 同样计入条数与时长）
    // [v9.36.5] 按"结束日"匹配（与卡片 getYesterdayNapRecords 口径一致）
    const getNapForDate = (dateStr) => {
        const hits = transactions.filter(tx =>
            tx.sleepData?.sleepType === 'nap' && tx.type === 'earn' &&
            getSleepEndDateStr(tx) === dateStr
        );
        let totalReward = 0;
        hits.forEach(tx => {
            // [v9.36.5] 修复：amount/reward 缺失或异常时累加出 NaN，导致显示 -NaNh
            const raw = tx.amount != null ? Number(tx.amount) / 60 : (Number(tx.reward) || 0);
            const amt = Number.isFinite(raw) ? raw : 0;
            totalReward += amt;
        });
        // [v9.41.1] 修复：totalReward 算出来了却**没放进返回体** → 调用处拿到 undefined，
        // 于是 formatRewardHours(undefined) = "-NaNh"，且等级判定全部落空（永远 level-2 蓝）。
        return { count: hits.length, totalMin: hits.reduce((s, tx) => s + (tx.sleepData?.durationMinutes || 0), 0), totalReward: totalReward, hits };
        };

    // [v9.36.5] 对侧7天内是否有记录：无数据则禁用 ⇄ 切换按钮
    const hasNightInWeek = recentRecords.some(r => r.record && r.record.sleepStartTime);
    const hasNapInWeek = recentRecords.some(r => getNapForDate(r.date).count > 0);
    const switchDisabled = isNap ? !hasNightInWeek : !hasNapInWeek;

    let chartHtml = '<div class="sleep-detail-section">';
    // [v9.36.5] 标题 + ⇄ 切换按钮紧贴排列（不再左右两端分布）
    chartHtml += '<div style="display:flex; align-items:center; gap:6px; margin-bottom:8px;">';
    chartHtml += `<div class="sleep-detail-title" style="margin-bottom:0; flex:none;">${isNap ? '📊 近7天日间小睡' : '📊 近7天夜间睡眠'}</div>`;
    chartHtml += `<button class="view-switch-btn sleep-week-toggle" onclick="switchSleepWeekChart()" title="${isNap ? '切换到近7天夜间睡眠' : '切换到近7天日间小睡'}" style="flex:none;${switchDisabled ? 'opacity:.35;pointer-events:none;' : ''}">⇄</button>`;
    chartHtml += '</div>';
    chartHtml += '<div class="sleep-bar-chart">';

    recentRecords.slice(0, 7).forEach(({ dayLabel, record, date }) => {
        if (isNap) {
            const nap = getNapForDate(date);
            if (nap.count === 0) {
                chartHtml += `
                    <div class="sleep-bar-row" style="opacity: 0.7; cursor: pointer;" onclick="showManualSleepModalForDate('${date}', 'nap');">
                        <div class="sleep-bar-label">${dayLabel}</div>
                        <div class="sleep-bar-container">
                            <div class="sleep-bar-marker bedtime" style="left: ${napStartPct}%;"></div>
                            <div class="sleep-bar-marker waketime" style="left: ${napEndPct}%;"></div>
                            <div class="sleep-bar-empty-text">点击补录</div>
                        </div>
                        <div class="sleep-bar-reward" style="font-size: 0.65rem;">+</div>
                    </div>`;
                return;
            }
            // [v9.36.5] 颜色等级：按当日小睡聚合收益套用奖惩色系（与夜间一致）
            let napBarLevel = 'level-2';
            if (nap.totalReward >= 60) napBarLevel = 'level-1';
            else if (nap.totalReward > 0) napBarLevel = 'level-2';
            else if (nap.totalReward < -60) napBarLevel = 'level-4';
            else if (nap.totalReward < 0) napBarLevel = 'level-3';
            const napRewardClass = nap.totalReward >= 0 ? 'positive' : 'negative';

            // [v9.41.1] 小睡时长普遍较短 → 入睡/醒来时间移到**条形外**（与首页小睡卡片同一版式），
            // 条形内只留时长。条外标签由 fitSleepWeekBars 负责收口（越界平移 / 重叠隐藏）。
            let inner = '';
            let napOutside = '';
            nap.hits.forEach(tx => {
                const stMs = new Date(tx.sleepData?.startTime || tx.timestamp).getTime();
                const dur = tx.sleepData?.durationMinutes || 0;
                const wtMs = tx.sleepData?.wakeTime ? new Date(tx.sleepData.wakeTime).getTime() : (stMs + dur * 60000);
                const s = napTimeToPercent(stMs), e = napTimeToPercent(wtMs);
                const w = Math.max(e - s, 4);
                const h = Math.floor(dur / 60), m = dur % 60;
                const durStr = m > 0 ? h + 'h' + m + 'm' : h + 'h';
                // 条内只留时长
                inner += `<div class="sleep-bar ${napBarLevel}" style="left: ${s}%; width: ${w}%;">
                            <span class="sleep-bar-text">${durStr}</span>
                        </div>`;
                // 条外：入睡贴条形左端向左排、醒来贴条形右端向右排
                napOutside += `<span class="sleep-bar-time outside anchor-right" style="left: ${s}%;">${formatSleepTimeInputHM(stMs)}</span>`;
                napOutside += `<span class="sleep-bar-time outside anchor-left" style="left: ${e}%;">${formatSleepTimeInputHM(wtMs)}</span>`;
            });
            const napRewardText = formatRewardHours(nap.totalReward);
            chartHtml += `
                <div class="sleep-bar-row" data-date="${date}" style="cursor: pointer;" onclick="showNapReportModalForDate(this);">
                    <div class="sleep-bar-label">${dayLabel}</div>
                    <div class="sleep-bar-container">
                        <div class="sleep-bar-marker bedtime" style="left: ${napStartPct}%;"></div>
                        <div class="sleep-bar-marker waketime" style="left: ${napEndPct}%;"></div>
                        ${inner}
                        ${napOutside}
                    </div>
                    <div class="sleep-bar-reward ${napRewardClass} ${napBarLevel}">${napRewardText}</div>
                </div>`;
            return;
        }

        // —— 夜间视图（原"近7天睡眠"逻辑不变）——
        if (record && record.sleepStartTime && record.wakeTime) {
            const startPercent = timeToPercent(record.sleepStartTime, false);
            const endPercent = timeToPercent(record.wakeTime, true);
            const width = Math.max(endPercent - startPercent, 10);
            const durationMin = record.durationMinutes || 0;
            const h = Math.floor(durationMin / 60);
            const m = durationMin % 60;
            const durationStr = m > 0 ? `${h}h${m}m` : `${h}h`;
            const actualBedTime = formatSleepTimeInputHM(record.sleepStartTime);
            const actualWakeTime = formatSleepTimeInputHM(record.wakeTime);
            const reward = record.reward || 0;
            const rewardText = formatRewardHours(reward);
            const rewardClass = reward >= 0 ? 'positive' : 'negative';
            let barLevelClass = '';
            const rewardMinutes = Math.abs(reward);
            if (reward >= 0 && rewardMinutes >= 60) barLevelClass = 'level-1';
            else if (reward >= 0 && rewardMinutes > 0) barLevelClass = 'level-2';
            else if (reward < 0 && rewardMinutes < 60) barLevelClass = 'level-3';
            else barLevelClass = 'level-4';

            const recordData = encodeURIComponent(JSON.stringify(record));
            chartHtml += `
                <div class="sleep-bar-row" data-record="${recordData}" onclick="showSleepReportModalFromElement(this);">
                    <div class="sleep-bar-label">${dayLabel}</div>
                    <div class="sleep-bar-container">
                        <div class="sleep-bar-marker bedtime" style="left: ${bedtimePercent}%;"></div>
                        <div class="sleep-bar-marker waketime" style="left: ${waketimePercent}%;"></div>
                        <div class="sleep-bar ${barLevelClass}" style="left: ${startPercent}%; width: ${width}%;">
                            <span class="sleep-bar-time">${actualBedTime}</span>
                            <span class="sleep-bar-text">${durationStr}</span>
                            <span class="sleep-bar-time">${actualWakeTime}</span>
                        </div>
                    </div>
                    <div class="sleep-bar-reward ${rewardClass} ${barLevelClass}">${rewardText}</div>
                </div>
            `;
        } else {
            chartHtml += `
                <div class="sleep-bar-row" style="opacity: 0.7; cursor: pointer;" onclick="showManualSleepModalForDate('${date}');">
                    <div class="sleep-bar-label">${dayLabel}</div>
                    <div class="sleep-bar-container">
                        <div class="sleep-bar-marker bedtime" style="left: ${bedtimePercent}%;"></div>
                        <div class="sleep-bar-marker waketime" style="left: ${waketimePercent}%;"></div>
                        <div class="sleep-bar-empty-text">点击补录</div>
                    </div>
                    <div class="sleep-bar-reward" style="font-size: 0.65rem;">+</div>
                </div>
            `;
        }
    });

    chartHtml += '</div>';
    if (!isNap) {
        chartHtml += '<div class="sleep-bar-time-axis">';
        chartHtml += `<span class="axis-bedtime" style="left: calc(46px + (100% - 92px) * ${bedtimePercent / 100});">${formatSettingClockHM(sleepSettings.plannedBedtime)}</span>`;
        chartHtml += `<span class="axis-waketime" style="left: calc(46px + (100% - 92px) * ${waketimePercent / 100});">${formatSettingClockHM(sleepSettings.plannedWakeTime)}</span>`;
        chartHtml += '</div>';
    } else {
        chartHtml += '<div class="sleep-bar-time-axis">';
        chartHtml += `<span class="axis-bedtime" style="left: calc(46px + (100% - 92px) * ${napStartPct / 100});">${formatSettingClockHM(sleepSettings.napPlanStart || '12:00')}</span>`;
        chartHtml += `<span class="axis-waketime" style="left: calc(46px + (100% - 92px) * ${napEndPct / 100});">${formatSettingClockHM(sleepSettings.napPlanEnd || '14:00')}</span>`;
        chartHtml += '</div>';
    }
    chartHtml += '</div>';
    return chartHtml;
}

// [v9.36.5] 近7日弹窗：initialMode='nap' 时打开即显示近7天小睡视图（弹窗标题/计划区随模式）
function showNightSleepDetailModal(initialMode) {
    sleepWeekChartMode = (initialMode === 'nap') ? 'nap' : 'night';
    const isNapView = sleepWeekChartMode === 'nap';
    const chartHtml = '<div id="sleepWeekChartContainer">' + sleepWeekChartSection() + '</div>';
    
    // 计划设置（[v9.36.5] 小睡视图展示小睡计划：达标时长/奖励 + 更改小睡设置）
    const targetHours = Math.floor(sleepSettings.targetDurationMinutes / 60);
    const targetMins = sleepSettings.targetDurationMinutes % 60;
    const targetStr = targetMins > 0 ? `${targetHours}小时${targetMins}分钟` : `${targetHours}小时`;
    const settingsHtml = isNapView
        ? `<div class="sleep-detail-section">
            <div class="sleep-detail-title">小睡计划</div>
            <div class="sleep-detail-settings">
                <div class="setting-row"><span>计划时段</span><span>${formatSettingClockHM(sleepSettings.napPlanStart || '12:00')} ~ ${formatSettingClockHM(sleepSettings.napPlanEnd || '14:00')}</span></div>
                <div class="setting-row"><span>达标时长</span><span>${sleepSettings.napDurationMinutes} 分钟</span></div>
                <div class="setting-row"><span>完成奖励</span><span>+${sleepSettings.napReward} 分钟</span></div>
            </div>
            <button class="btn btn-secondary btn-sm" onclick="showNapSettingsModal();" style="margin-top: 10px; width: 100%;">更改设置</button>
        </div>`
        : `<div class="sleep-detail-section">
            <div class="sleep-detail-title">⚙️ 夜间计划</div>
            <div class="sleep-detail-settings">
                <div class="setting-row"><span>计划入睡</span><span>${formatSettingClockHM(sleepSettings.plannedBedtime)}</span></div>
                <div class="setting-row"><span>计划起床</span><span>${formatSettingClockHM(sleepSettings.plannedWakeTime)}</span></div>
                <div class="setting-row"><span>目标时长</span><span>${targetStr} ± ${sleepSettings.durationTolerance}分钟</span></div>
                <div class="setting-row"><span>达标奖励</span><span>+${sleepSettings.toleranceReward} 分钟</span></div>
            </div>
            <button class="btn btn-secondary btn-sm" onclick="showSleepSettingsModal();" style="margin-top: 10px; width: 100%;">更改计划</button>
        </div>`;
    
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepDetailModal';
    modal.onclick = function(e) { if (e.target === modal) modal.remove(); };
    modal.innerHTML = `
        <div class="modal-content sleep-detail-modal modal-animate">
            <div class="modal-header">
                <h3 class="modal-title">${isNapView ? '💤 小睡记录' : '😴 睡眠记录'} <span class="help-icon" onclick="event.stopPropagation(); showSleepInfoModal();" title="使用说明">?</span></h3>
                <button class="close-btn" onclick="document.getElementById('sleepDetailModal')?.remove()">×</button>
            </div>
            <div class="modal-body">
                ${chartHtml}
                ${settingsHtml}
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    fitSleepWeekBars(modal);
    requestAnimationFrame(function () { fitSleepWeekBars(modal); });
}

// [v9.41.1] 近 7 天条形图的「防溢出 / 防重叠」渲染后处理
// 背景（均为实测截图里暴露的问题）：
//   ① `.sleep-bar { min-width: 60px }` 在条形贴到容器右缘时，会把它**撑出容器**，
//      而 `.sleep-bar-container { overflow: hidden }` 于是把条内右侧的时间裁掉（显示成 "14:0"）。
//      → 对越界的那一条单独解除 min-width（其余条形观感不变）。
//   ② 小睡窄条会隐藏中间的时长文字（`.sleep-bar-text`），条内只剩两个 nowrap 时间；
//      在 min-width 撑出的窄盒子里两个时间会挤成一团（"13:1313:44"）。
//      → 按真实像素逐级降级：先隐藏时长，再隐藏右侧时间。空间足够时一个字符都不动。
function fitSleepWeekBars(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('.sleep-bar-container').forEach(function (box) {
        const b = box.getBoundingClientRect();
        if (!b.width) return;                       // 隐藏态量不到宽度 → 跳过（下一帧会再试）
        // ① 条内文字：解除 min-width 后若仍越出容器右缘则不设最小宽度；文字塞不下则逐级隐藏
        box.querySelectorAll('.sleep-bar').forEach(function (bar) {
            bar.style.minWidth = '';
            const r = bar.getBoundingClientRect();
            if (r.right > b.right + 0.5) bar.style.minWidth = '0px';

            const dur = bar.querySelector('.sleep-bar-text');
            const times = bar.querySelectorAll('.sleep-bar-time');
            if (dur) dur.style.display = '';
            times.forEach(function (t) { t.style.display = ''; });
            if (dur && bar.scrollWidth > bar.clientWidth + 0.5) dur.style.display = 'none';
            if (times.length && bar.scrollWidth > bar.clientWidth + 0.5) {
                times[times.length - 1].style.display = 'none';
            }
        });

        // ② [v9.41.1] 条外时间标签（锚在条形两端、向条外延伸）：
        //    越出容器 → 整体平移回容器内；同侧互相重叠 → 隐去后出现的那个（同一天多次小睡会挤在一起）
        const outs = box.querySelectorAll('.sleep-bar-time.outside');
        outs.forEach(function (el) { el.style.display = ''; el.style.marginLeft = ''; });
        const kept = [];
        outs.forEach(function (el) {
            const r = el.getBoundingClientRect();
            if (!r.width) return;
            let dx = 0;
            if (r.left < b.left - 0.5) dx = b.left - r.left;
            else if (r.right > b.right + 0.5) dx = b.right - r.right;
            if (dx) el.style.marginLeft = dx + 'px';
            const r2 = el.getBoundingClientRect();
            for (let i = 0; i < kept.length; i++) {
                const k = kept[i];
                if (r2.left < k.right - 0.5 && r2.right > k.left + 0.5) { el.style.display = 'none'; return; }
            }
            kept.push(r2);
        });
    });
}

// [v7.5.3] 显示睡眠详情弹窗（保留兼容，转发到对应模式）
function showSleepDetailModal() {
    showSleepHistory();
}

// [v7.5.3] 显示睡眠设置弹窗
// [v7.9.8] 不再关闭上级弹窗，允许返回
function showSleepSettingsModal() {
    const targetHours = Math.floor(sleepSettings.targetDurationMinutes / 60);
    const targetMins = sleepSettings.targetDurationMinutes % 60;
    
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.id = 'sleepSettingsModal';
    modal.onclick = function(e) { if (e.target === modal) closeSleepSettingsModal(); };
    modal.innerHTML = `
        <div class="modal-content modal-animate" style="max-width: 380px; max-height: 85vh; overflow-y: auto;">
            <div class="modal-header">
                <h3 class="modal-title">⚙️ 睡眠计划设置</h3>
                <button class="close-btn" onclick="closeSleepSettingsModal()">×</button>
            </div>
            <div class="modal-body">
                <div class="sleep-setting-group">
                    <div class="sleep-setting-item">
                        <span class="sleep-setting-label">🌙 计划入睡时间</span>
                        <input type="time" id="modalSleepBedtime" class="threshold-input" data-dtw-size="compact" style="width: 100px;" value="${sleepSettings.plannedBedtime}">
                    </div>
                    <div class="sleep-setting-item">
                        <span class="sleep-setting-label">🌅 计划起床时间</span>
                        <input type="time" id="modalSleepWakeTime" class="threshold-input" data-dtw-size="compact" style="width: 100px;" value="${sleepSettings.plannedWakeTime}">
                    </div>
                    <div class="sleep-setting-item">
                        <span class="sleep-setting-label">🎯 目标睡眠时长</span>
                        <div style="display: flex; align-items: center; gap: 4px;">
                            <input type="number" id="modalSleepTargetHours" class="threshold-input" value="${targetHours}" min="4" max="12" style="width: 40px; text-align: center;">
                            <span style="color: var(--text-color-light);">小时</span>
                            <input type="number" id="modalSleepTargetMins" class="threshold-input" value="${targetMins}" min="0" max="59" style="width: 40px; text-align: center;">
                            <span style="color: var(--text-color-light);">分钟</span>
                        </div>
                    </div>
                    <div class="sleep-setting-item">
                        <span class="sleep-setting-label">📏 达标范围</span>
                        <div style="display: flex; align-items: center; gap: 4px;">
                            <span id="modalSleepTargetDisplay" style="font-size: 0.72rem; color: var(--text-color-light); white-space: nowrap;">${targetHours}时${targetMins > 0 ? targetMins + '分钟' : ''}</span>
                            <span style="color: var(--text-color-light);">±</span>
                            <input type="number" id="modalSleepTolerance" class="threshold-input" value="${sleepSettings.durationTolerance}" min="0" max="120" style="width: 50px; text-align: center;">
                            <span style="color: var(--text-color-light);">分钟</span>
                        </div>
                    </div>
                    <div class="sleep-setting-item">
                        <span class="sleep-setting-label">🏆 达标奖励</span>
                        <div style="display: flex; align-items: center; gap: 4px;">
                            <input type="number" id="modalSleepReward" class="threshold-input" value="${sleepSettings.toleranceReward}" min="0" max="180" style="width: 50px; text-align: center;">
                            <span style="color: var(--text-color-light);">分钟</span>
                        </div>
                    </div>
                    <div class="sleep-setting-item" style="flex-direction: column; align-items: stretch; gap: 8px;">
                        <span class="sleep-setting-label">⏰ 起床闹钟</span>
                        <div class="mode-switch" id="modalNightAlarmSwitch" style="width: 100%;">
                            <button type="button" data-value="none" class="${sleepSettings.nightAlarmMode === 'none' ? 'active' : ''}" onclick="document.querySelectorAll('#modalNightAlarmSwitch button').forEach(b=>b.classList.remove('active'));this.classList.add('active');">关闭</button>
                            <button type="button" data-value="duration" class="${sleepSettings.nightAlarmMode === 'duration' ? 'active' : ''}" onclick="document.querySelectorAll('#modalNightAlarmSwitch button').forEach(b=>b.classList.remove('active'));this.classList.add('active');" style="border-left: none; border-right: none;">按目标时长</button>
                            <button type="button" data-value="wakeTime" class="${sleepSettings.nightAlarmMode === 'wakeTime' ? 'active' : ''}" onclick="document.querySelectorAll('#modalNightAlarmSwitch button').forEach(b=>b.classList.remove('active'));this.classList.add('active');">按起床时间</button>
                        </div>
                    </div>
                </div>
                
                <div class="sleep-setting-group" style="margin-top: 16px;">
                    <div class="sleep-setting-subtitle" style="color: var(--text-color);">奖惩倍率 <span style="font-weight: 400; font-size: 0.75rem; color: var(--text-color-light);">（偏离分钟×倍率）</span></div>
                    <div class="sleep-rates-compact modal-rates">
                        <div class="rate-row reward">
                            <span class="rate-label">🌙 早睡</span>
                            <span class="rate-mult">×</span><input type="number" id="modalEarlyBedRate" class="threshold-input rate-input" placeholder="1" value="${sleepSettings.earlyBedtimeRate !== 1 ? sleepSettings.earlyBedtimeRate : ''}" min="0" max="5" step="0.1">
                            <div style="flex:1"></div>
                            <span class="rate-label">🌅 早起</span>
                            <span class="rate-mult">×</span><input type="number" id="modalEarlyWakeRate" class="threshold-input rate-input" placeholder="1" value="${sleepSettings.earlyWakeRate !== 1 ? sleepSettings.earlyWakeRate : ''}" min="0" max="5" step="0.1">
                        </div>
                        <div class="rate-row penalty">
                            <span class="rate-label">😴 晚睡</span>
                            <span class="rate-mult">×</span><input type="number" id="modalLateBedRate" class="threshold-input rate-input" placeholder="1" value="${sleepSettings.lateBedtimeRate !== 1 ? sleepSettings.lateBedtimeRate : ''}" min="0" max="5" step="0.1">
                            <div style="flex:1"></div>
                            <span class="rate-label">😪 晚起</span>
                            <span class="rate-mult">×</span><input type="number" id="modalLateWakeRate" class="threshold-input rate-input" placeholder="1" value="${sleepSettings.lateWakeRate !== 1 ? sleepSettings.lateWakeRate : ''}" min="0" max="5" step="0.1">
                        </div>
                        <div class="rate-row penalty">
                            <span class="rate-label">📏 总时长偏离</span>
                            <span class="rate-mult">×</span><input type="number" id="modalDurationDevRate" class="threshold-input rate-input" placeholder="1" value="${sleepSettings.durationDeviationRate !== 1 ? sleepSettings.durationDeviationRate : ''}" min="0" max="5" step="0.1">
                        </div>
                    </div>
                </div>
            </div>
            <div class="modal-footer" style="margin-top: 16px;">
                <button class="btn btn-primary" onclick="saveSleepSettingsFromModal();" style="width: 100%;">保存</button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    // [dt-wheel] 计划入睡 / 起床时间改为同款长按数字滚轮（原 input 仍是唯一取值来源）
    if (typeof __dtwEnhanceAll === 'function') __dtwEnhanceAll(modal);
}

// [v7.5.3] 关闭睡眠设置弹窗
function closeSleepSettingsModal() {
    const modal = document.getElementById('sleepSettingsModal');
    if (modal) modal.remove();
}

// [v7.5.3] 保存睡眠设置弹窗的设置
function saveSleepSettingsFromModal() {
    const bedtime = document.getElementById('modalSleepBedtime')?.value;
    const wakeTime = document.getElementById('modalSleepWakeTime')?.value;
    const targetHours = parseInt(document.getElementById('modalSleepTargetHours')?.value) || 8;
    const targetMins = parseInt(document.getElementById('modalSleepTargetMins')?.value) || 0;
    const tolerance = parseInt(document.getElementById('modalSleepTolerance')?.value) || 45;
    const reward = parseInt(document.getElementById('modalSleepReward')?.value) || 60;
    // [v7.16.0] 读取起床闹钟模式（从分段按钮）
    const nightAlarmActiveBtn = document.querySelector('#modalNightAlarmSwitch button.active');
    const nightAlarmMode = nightAlarmActiveBtn?.dataset.value || 'none';
    // 空值时默认为1
    const earlyBedVal = document.getElementById('modalEarlyBedRate')?.value;
    const lateBedVal = document.getElementById('modalLateBedRate')?.value;
    const earlyWakeVal = document.getElementById('modalEarlyWakeRate')?.value;
    const lateWakeVal = document.getElementById('modalLateWakeRate')?.value;
    const durationDevVal = document.getElementById('modalDurationDevRate')?.value;
    const earlyBedRate = earlyBedVal === '' ? 1 : (parseFloat(earlyBedVal) || 1);
    const lateBedRate = lateBedVal === '' ? 1 : (parseFloat(lateBedVal) || 1);
    const earlyWakeRate = earlyWakeVal === '' ? 1 : (parseFloat(earlyWakeVal) || 1);
    const lateWakeRate = lateWakeVal === '' ? 1 : (parseFloat(lateWakeVal) || 1);
    const durationDevRate = durationDevVal === '' ? 1 : (parseFloat(durationDevVal) || 1);
    
    if (bedtime) sleepSettings.plannedBedtime = bedtime;
    if (wakeTime) sleepSettings.plannedWakeTime = wakeTime;
    sleepSettings.targetDurationMinutes = targetHours * 60 + targetMins;
    sleepSettings.durationTolerance = tolerance;
    sleepSettings.toleranceReward = reward;
    sleepSettings.nightAlarmMode = nightAlarmMode;  // [v7.16.0]
    sleepSettings.earlyBedtimeRate = earlyBedRate;
    sleepSettings.lateBedtimeRate = lateBedRate;
    sleepSettings.earlyWakeRate = earlyWakeRate;
    sleepSettings.lateWakeRate = lateWakeRate;
    sleepSettings.durationDeviationRate = durationDevRate;
    
    // [v7.9.8] 调用统一的保存函数（同时保存到本地和云端）
    saveSleepSettings();
    
    // 更新设置页摘要
    updateSleepSettingsSummary();
    
    // 关闭设置弹窗
    closeSleepSettingsModal();
    
    // 更新首页卡片
    updateSleepCard();
    
    // [通知治理] 原「睡眠设置已更新并同步到云端」提示为死调用（type=info 从未生效），已删除
}

// 显示睡眠时间管理说明弹窗
function showSleepInfoModal() {
    showInfoModal('😴 睡眠时间管理说明', `
        <div style="text-align: left; font-size: 0.875rem; color: var(--text-color);">
            <p style="font-size: 0.78rem; color: var(--text-color-light); margin-bottom: 10px;">
                以下示例计划：
                入睡<b>22:30</b> · 起床<b>06:30</b> · 目标 <b>8小时</b><b>±45分钟</b> · 达标奖励 <b>+60分钟</b>
            </p>

            <div style="display:flex; gap:14px; font-size:0.72rem; color:var(--text-color-light); margin-bottom:8px; align-items:center; flex-wrap:wrap;">
                <span style="display:flex;align-items:center;gap:4px;">
                    <span style="display:inline-block;width:2px;height:15px;border-left:1.5px dashed #1a5276;"></span>计划入睡
                </span>
                <span style="display:flex;align-items:center;gap:4px;">
                    <span style="display:inline-block;width:2px;height:15px;border-left:1.5px dashed #27ae60;"></span>计划起床
                </span>
                <span>记录睡眠时段</span>
            </div>

            <div class="sleep-bar-chart">
                <div class="sleep-bar-row" style="cursor:default;">
                    <div class="sleep-bar-label">昨天</div>
                    <div class="sleep-bar-container">
                        <div class="sleep-bar-marker bedtime" style="left:10%;"></div>
                        <div class="sleep-bar-marker waketime" style="left:90%;"></div>
                        <div class="sleep-bar level-1" style="left:5%;width:85%;">
                            <span class="sleep-bar-time">22:00</span>
                            <span class="sleep-bar-text">8h30m</span>
                            <span class="sleep-bar-time">06:30</span>
                        </div>
                    </div>
                    <div class="sleep-bar-reward level-1" style="min-width:48px;">+66分钟</div>
                </div>
                <div class="sleep-bar-row" style="cursor:default;">
                    <div class="sleep-bar-label">前天</div>
                    <div class="sleep-bar-container">
                        <div class="sleep-bar-marker bedtime" style="left:10%;"></div>
                        <div class="sleep-bar-marker waketime" style="left:90%;"></div>
                        <div class="sleep-bar level-3" style="left:15%;width:70%;">
                            <span class="sleep-bar-time">23:00</span>
                            <span class="sleep-bar-text">7h00m</span>
                            <span class="sleep-bar-time">06:00</span>
                        </div>
                    </div>
                    <div class="sleep-bar-reward level-3" style="min-width:48px;">−24分钟</div>
                </div>
                <div class="sleep-bar-time-axis">
                    <span class="axis-bedtime" style="left:calc(36px + (100% - 72px) * 0.10);">22:30</span>
                    <span class="axis-waketime" style="left:calc(36px + (100% - 72px) * 0.90);">06:30</span>
                </div>
            </div>

            <div style="border-left:3px solid #27ae60; padding:6px 10px; margin:10px 0 6px; background:rgba(39,174,96,0.06); border-radius:0 6px 6px 0; font-size:0.8rem; line-height:1.9;">
                <b>昨天 +66分钟</b>：早睡30分钟 ×0.2 = <span style="color:var(--color-earn);">+6</span>
                &nbsp;|&nbsp; 准时起床 = 0
                &nbsp;|&nbsp; 偏差30分钟 ≤ 容差45分钟 → <span style="color:var(--color-earn);">+60</span>
            </div>
            <div style="border-left:3px solid #f39c12; padding:6px 10px; margin:0 0 12px; background:rgba(243,156,18,0.06); border-radius:0 6px 6px 0; font-size:0.8rem; line-height:1.9;">
                <b>前天 −24分钟</b>：晚睡30分钟 ×0.5 = <span style="color:var(--color-spend);">−15</span>
                &nbsp;|&nbsp; 早起30分钟 ×0.2 = <span style="color:var(--color-earn);">+6</span>
                &nbsp;|&nbsp; 偏差60分钟超容差15分钟 → <span style="color:var(--color-spend);">−15</span>
            </div>

            <div style="font-size:0.72rem; color:var(--text-color-light); display:flex; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
                <span><span style="color:#27ae60;font-weight:700;">■</span> 奖励≥60分钟</span>
                <span><span style="color:#3498db;font-weight:700;">■</span> 奖励&lt;60分钟</span>
                <span><span style="color:#f39c12;font-weight:700;">■</span> 惩罚&lt;60分钟</span>
                <span><span style="color:#c0392b;font-weight:700;">■</span> 惩罚≥60分钟</span>
            </div>
            <p style="font-size:0.72rem; color:var(--text-color-light); margin:0;">⚙️ 各项倍率均可在睡眠设置中单独调整</p>
        </div>
    `);
}

// 记录解锁（由 Android 原生调用）
function onSleepUnlock() {
    if (!sleepState.isSleeping) return;
    sleepState.unlockCount++;
    saveSleepState();
    console.log('[Sleep] 解锁次数:', sleepState.unlockCount);
}

// 触发起床（由 Android 原生调用，或用户手动）
function onSleepWakeUp() {
    if (!sleepState.isSleeping) return;
    // [v9.37.2] 修复：原调用 endSleep() 在全项目未定义 → ReferenceError，"确认起床"点了没反应。
    // 统一走 endUnifiedSleep()（智能判定夜间/小睡 + 完整结算入账）
    endUnifiedSleep();
}

// ========== [v5.2.0] 屏幕时间管理 ==========

// [v7.2.1] 当前设备ID（用于多设备去重）
let currentDeviceId = null;
// [v7.2.1] 自动结算执行锁（防止并发）
let isAutoSettling = false;

let screenTimeSettings = {
    enabled: false,
    dailyLimitMinutes: 120,      // 默认 2 小时
    whitelistApps: [],            // 白名单应用包名
    enabledDate: null,            // 首次启用日期（用于判断是否需要补结算）
    settledDates: {},             // [v7.2.1] 已结算的日期列表，格式: { deviceId: [dates] }
    // [v9.15.2] 删除 lastSettleDate / lastSettleTime 死字段（v5.2.0 提前结算功能下线后无任何代码再读写）
    autoSettle: true,             // 自动结算（v5.10.0起固定开启）
    earnCategory: null,           // [v5.10.0] 节省时间归属分类（null时使用「系统」）
    spendCategory: null,          // [v5.10.0] 超出时间归属分类（null时使用「系统」）
    cardStyle: 'classic',         // [v5.10.0] 卡片样式：'classic' | 'glass'
    glassStrength: 90,            // [v9.28.1] 通透强度（5档：0/30/60/90/120）
    glassBlurStrength: 90         // [v9.28.1] 模糊强度（5档：0/30/60/90/120）
};

// [v7.2.3] 初始化设备ID（需要尽早调用，DAL.loadAll 之前）

/* ============================================================
   [sleep-duration-wheel] 入睡时长：数字就地展开
   ------------------------------------------------------------
   · 长按「小时」或「分钟」那个数字 → 数字就地长出上下相邻值（无面板/遮罩/边框/按钮）
   · 同一次触摸内完成：长按 → 展开 → 继续上下滑 → 松手即确定（不抬手、不需再点）
   · 方向：上滑数值减小、下滑数值增大；跟手 + 惯性 + 吸附 + 每格咔哒音/振动 + 边界回弹
   · 只有数字槽位做 transform/opacity 合成层动画，不触碰带 backdrop-filter 的卡片
   ============================================================ */
const __SDP_ROW_H = 33;          // 每格像素高度（[dt-wheel] 原 44，按需求减少 25%）
const __SDP_SLOTS = 11;          // 虚拟槽位（中心 ±5 行）
const __SDP_HALF = (__SDP_SLOTS - 1) / 2;
const __SDP_TILT = 22;           // 每行 3D 倾角
const __SDP_LONG_PRESS = 420;    // 长按成立时长
const __SDP_COL_W = 150;         // 数字列宽度
// [v9.44.1] 手感重构：拖动严格 1:1 跟手；松手先做真惯性（速度按摩擦力衰减），
// 速度降到阈值后再用弹簧吸附到最近整格；越界用欠阻尼弹簧回弹。
// 参数单位统一为「格 / ms」，与 pos 一致。
const __SDP_RUBBER = 0.36;         // 越界拖动阻尼
const __SDP_OVER_MAX = 1.05;       // 拖动时最大越界格数
const __SDP_FRICTION = 0.942;      // 每 16.67ms 的速度保留率（比 iOS 0.998/ms 收得快，接近 Android Scroller）
const __SDP_MAX_V = 0.060;         // 甩动速度上限（≈2000px/s）
const __SDP_MIN_FLING_V = 0.0055;  // 低于此速度不做惯性，直接弹簧吸附
const __SDP_STOP_V = 0.0030;       // 惯性结束、交给弹簧的速度阈值
const __SDP_FLING_PROJ_MS = 52;    // 惯性→弹簧的轻微前投影，避免临界处回跳
const __SDP_SPRING_W = 17.0;       // 吸附弹簧角频率（rad/s，临界阻尼）
const __SDP_BOUNCE_W = 15.0;       // 越界回弹角频率
const __SDP_BOUNCE_Z = 0.72;       // 越界回弹阻尼比（保留轻微弹一下）
const __SDP_MOVE_SLOP = 8;         // 轻点展开后的拖动死区（px）
const __SDP_SAMPLE_MS = 110;       // 松手测速窗口
const __SDP_TICK_MS = 28;          // 跨格反馈节流
const __SDP_PINNED_IDLE_MS = 3000; // 轻点展开后无操作自动取消（还原展开前的值）

const __sdpClamp = (v, a, b) => (v < a ? a : (v > b ? b : v));
const __sdpEaseOutCubic = (p) => 1 - Math.pow(1 - p, 3);
const __sdpEaseInQuad = (p) => p * p;

/* 振动：无能力时静默 */
const __sdpHaptic = (ms) => {
    try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) { /* 忽略 */ }
};

/* 音效：Web Audio 现场合成，首次在用户手势内解锁；不支持时静默 */
const __sdpAudio = (() => {
    let ctx = null;
    function init() {
        try {
            if (!ctx) {
                const AC = window.AudioContext || window.webkitAudioContext;
                if (!AC) return null;
                ctx = new AC();
            }
            if (ctx.state === 'suspended') { const p = ctx.resume(); if (p && p.catch) p.catch(() => {}); }
            return ctx;
        } catch (e) { return null; }
    }
    function click(vol) {
        const c = init();
        if (!c) return;
        try {
            const t = c.currentTime;
            const v = vol || 1;
            const g = c.createGain();
            g.gain.setValueAtTime(0.16 * v, t);
            g.gain.exponentialRampToValueAtTime(0.0008, t + 0.05);
            g.connect(c.destination);
            // 噪声瞬态（咔哒的“齿”）
            const len = Math.max(1, Math.floor(c.sampleRate * 0.04));
            const buf = c.createBuffer(1, len, c.sampleRate);
            const data = buf.getChannelData(0);
            for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
            const src = c.createBufferSource();
            src.buffer = buf;
            const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2600; bp.Q.value = 1.2;
            const hp = c.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1100;
            src.connect(bp); bp.connect(hp); hp.connect(g);
            src.start(t);
            // 低频 thock
            const o = c.createOscillator(); o.type = 'triangle';
            o.frequency.setValueAtTime(196, t);
            o.frequency.exponentialRampToValueAtTime(120, t + 0.045);
            const g2 = c.createGain();
            g2.gain.setValueAtTime(0.09 * v, t);
            g2.gain.exponentialRampToValueAtTime(0.0008, t + 0.06);
            o.connect(g2); g2.connect(c.destination);
            o.start(t); o.stop(t + 0.07);
        } catch (e) { /* 静默 */ }
    }
    return { init, click };
})();

/* 每跨一格：音效 + 振动（节流窗口内合并，窗口末补发一次） */
let __sdpTickAt = 0;
let __sdpTickTrail = null;
function __sdpTick() {
    const now = performance.now();
    if (now - __sdpTickAt < __SDP_TICK_MS) {
        if (!__sdpTickTrail) {
            __sdpTickTrail = setTimeout(() => {
                __sdpTickTrail = null;
                __sdpTickAt = performance.now();
                __sdpAudio.click(1);
                __sdpHaptic(4);
            }, __SDP_TICK_MS);
        }
        return;
    }
    __sdpTickAt = now;
    __sdpAudio.click(1);
    __sdpHaptic(4);
}

/* 单列滚轮：虚拟化渲染 + 摩擦惯性 + 弹簧吸附 + 边界回弹 */
class SleepDurationWheel {
    constructor(slotsBox) {
        this.box = slotsBox;
        this.min = 0; this.max = 23; this.pos = 0;
        this.step = 1; this.count = 0;
        this.mode = 'idle';             // idle | drag | fling | spring
        this.flingV = 0;                // 惯性速度（格/ms）
        this.drag = null;
        this.raf = 0;
        this.lastTs = 0;
        this.lastIdx = null;
        this.samples = [];
        this.onChange = null;
        this.onSettled = null;
        this.format = null;             // 可选：数值→显示文本（「按时间」补零用）
        this.cyclic = false;            // 循环滚动（仅「按时间」分钟列）
        this.intro = 1;
        this.outro = 1;
        this.slots = [];
        // 弹簧状态：解析解，帧率无关
        this.springKind = '';           // snap | edge
        this.springTarget = 0;
        this.springX0 = 0;
        this.springV0 = 0;
        this.springStart = 0;
        this.springW = __SDP_SPRING_W;
        this.springZ = 1;
        this.edgeAt = 0; this.edgeTimer = 0;
        for (let i = 0; i < __SDP_SLOTS; i++) {
            const el = document.createElement('div');
            el.className = 'sdp-slot';
            this.box.appendChild(el);
            this.slots.push(el);
        }
        this._loop = this._loop.bind(this);
    }

    setRange(min, max, value, step) {
        this.stop();
        this.min = min; this.max = max;
        this.step = Math.max(1, step || 1);
        this.format = null;             // 每次展开复位，由调用方按模式设置
        this.cyclic = false;            // 每次展开复位，由调用方按模式设置
        // 以「格」为单位定位：count = 最大格号（分钟 0/5/…/55 → 11，小时 0–23 → 23）
        this.count = Math.max(0, Math.floor((max - min) / this.step));
        const idx = (value - min) / this.step;
        this.pos = __sdpClamp(idx, 0, this.count);
        this.lastIdx = Math.round(this.pos);
        this.render();
    }

    valueAt(idx) { return this.min + idx * this.step; }

    // 循环模式下把任意格号折回 0..count（分钟 12 格：-1 → 11=55，12 → 0=00）
    wrap(idx) {
        const n = this.count + 1;
        if (!this.cyclic || n <= 0) return idx;
        return ((idx % n) + n) % n;
    }

    render() {
        const pos = this.pos;
        const base = Math.round(pos);
        const intro = this.intro, outro = this.outro;
        for (let i = 0; i < __SDP_SLOTS; i++) {
            const el = this.slots[i];
            const raw = base - __SDP_HALF + i;        // 未折回格号（决定位置与远近）
            const idx0 = this.cyclic ? this.wrap(raw) : raw;
            if (!this.cyclic && (raw < 0 || raw > this.count)) { el.style.visibility = 'hidden'; if (el.textContent) el.textContent = ''; continue; }
            const v = this.valueAt(idx0);
            const d = pos - raw;                 // >0：该行位于中心上方
            const ad = Math.abs(d);
            if (ad > 2.6) { el.style.visibility = 'hidden'; if (el.textContent) el.textContent = ''; continue; }

            // 逐行错峰：中心行先出现（也最后消失），越外侧越晚
            let p = 1;
            if (intro < 1) p = Math.min(p, __sdpClamp(intro * 1.6 - ad * 0.16, 0, 1));
            if (outro < 1) p = Math.min(p, __sdpClamp(outro * 1.6 - ad * 0.12, 0, 1));
            if (p <= 0.02) { el.style.visibility = 'hidden'; if (el.textContent) el.textContent = ''; continue; }

            el.style.visibility = 'visible';
            // [sleep-duration-wheel] 显示文本由 format 决定（「按时间」补零为 06 / 45）
            const txt = this.format ? this.format(v) : String(v);
            if (el.textContent !== txt) el.textContent = txt;
            // p=0 时所有行都聚在被按数字原位，随 p 向外散开
            const y = (d * __SDP_ROW_H) * p + __SDP_ROW_H * 1.05 * (1 - p);
            const tilt = d * __SDP_TILT * p;
            const z = -ad * 16;
            const sc = (1 - Math.min(ad, 2.6) * 0.07) * (0.74 + 0.26 * p) * (raw === base ? 1.04 : 1);
            el.style.transform = 'translate3d(0,' + y.toFixed(2) + 'px,' + z.toFixed(1) + 'px) rotateX(' + tilt.toFixed(2) + 'deg) scale(' + sc.toFixed(3) + ')';
            el.style.opacity = (__sdpClamp(1 - ad * 0.30, 0.05, 1) * p).toFixed(3);
            el.classList.toggle('sel', raw === base);
        }
    }

    checkTick() {
        const raw = Math.round(this.pos);
        const idx = this.cyclic ? this.wrap(raw) : __sdpClamp(raw, 0, this.count);
        if (this.lastIdx === null) { this.lastIdx = this.cyclic ? raw : idx; return; }
        const prev = this.lastIdx;
        if (this.cyclic ? raw === prev : idx === prev) return;
        const steps = Math.min(6, Math.abs(this.cyclic ? raw - prev : idx - prev));
        this.lastIdx = this.cyclic ? raw : idx;
        // 每跨一格一次（__sdpTick 内部按 __SDP_TICK_MS 节流 + 窗口末补发，快速甩动不漏音）
        for (let i = 0; i < steps; i++) __sdpTick();
        this.onChangeValue(this.valueAt(idx));
    }

    onChangeValue(v) {
        if (typeof this.onChange === 'function') this.onChange(v);
    }

    /* 同一次触摸内接管：长按成立后，后续 pointermove 直接驱动滚轮 */
    startDrag(id, y) {
        this.stop();
        this.mode = 'drag';
        const now = performance.now();
        this.drag = { id: id, y: y, t: now };
        this.samples = [{ t: now, p: this.pos }];
    }

    moveDrag(id, y) {
        if (!this.drag || id !== this.drag.id) return;
        const now = performance.now();
        const dy = y - this.drag.y;
        this.drag.y = y;
        this.drag.t = now;

        let d = dy / __SDP_ROW_H;
        // 异常事件（被系统压缩成超大位移）夹住，避免数字瞬移
        d = __sdpClamp(d, -2.5, 2.5);
        if (this.cyclic) {
            // 循环列：无边界阻尼，绕回与普通滚动完全同速
            this.pos += d;
        } else {
            const atMin = this.pos <= 0 && d < 0;
            const atMax = this.pos >= this.count && d > 0;
            if (atMin || atMax) {
                d *= __SDP_RUBBER;
                this.showEdge(atMin ? 'min' : 'max');
            }
            this.pos = __sdpClamp(this.pos + d, -__SDP_OVER_MAX, this.count + __SDP_OVER_MAX);
        }
        this.samples.push({ t: now, p: this.pos });
        while (this.samples.length > 12) this.samples.shift();
        while (this.samples.length && now - this.samples[0].t > __SDP_SAMPLE_MS) this.samples.shift();
        this.render();
        this.checkTick();
    }

    // 松手速度：取最近 110ms 的位移；手指停住后再松手则视为 0
    _releaseVelocity() {
        const now = performance.now();
        const s = this.samples;
        if (s.length < 2) return 0;
        let i = s.length - 1;
        while (i > 0 && now - s[i - 1].t <= __SDP_SAMPLE_MS) i--;
        const first = s[i], last = s[s.length - 1];
        const dt = last.t - first.t;
        if (dt < 16) return 0;
        if (now - last.t > 80) return 0;
        return __sdpClamp((last.p - first.p) / dt, -__SDP_MAX_V, __SDP_MAX_V);
    }

    endDrag() {
        if (!this.drag) return;
        const v = this._releaseVelocity();
        this.drag = null;

        // 越界松手：弹簧回到边界（保留轻微弹出）
        if (!this.cyclic && (this.pos < 0 || this.pos > this.count)) {
            this._bounce(this.pos < 0 ? 0 : this.count, v);
            return;
        }

        // 有速度：先做真惯性，速度衰减完再吸附
        if (Math.abs(v) >= __SDP_MIN_FLING_V) {
            this._startFling(v);
            return;
        }

        const target = this.cyclic ? Math.round(this.pos) : __sdpClamp(Math.round(this.pos), 0, this.count);
        if (Math.abs(this.pos - target) < 0.002) {
            // 没拖动：松手立即确定并收列
            this.pos = target;
            this.render();
            this._confirm();
            if (typeof this.onSettled === 'function') this.onSettled();
            return;
        }
        this._springTo(target, v, 'snap');
        this._schedule();
    }

    _startFling(v) {
        this.mode = 'fling';
        this.springKind = '';
        this.flingV = v;
        this.lastTs = performance.now();
        this._schedule();
    }

    _schedule() {
        if (!this.raf && this.mode !== 'idle') this.raf = requestAnimationFrame(this._loop);
    }

    // 弹簧解析解（帧率无关）：x(t) = pos − target，单位「格」
    _springState(t) {
        const w = this.springW, z = this.springZ;
        const x0 = this.springX0, v0 = this.springV0;
        if (z < 1) {
            const wd = w * Math.sqrt(1 - z * z);
            const e = Math.exp(-z * w * t);
            const cos = Math.cos(wd * t), sin = Math.sin(wd * t);
            const B = (v0 + z * w * x0) / wd;
            return {
                x: e * (x0 * cos + B * sin),
                v: e * ((-z * w * x0 + wd * B) * cos + (-z * w * B - wd * x0) * sin)
            };
        }
        const e = Math.exp(-w * t);
        return {
            x: (x0 + (v0 + w * x0) * t) * e,
            v: (v0 - w * (v0 + w * x0) * t) * e
        };
    }

    _springTo(target, v, kind) {
        const edge = kind === 'edge';
        this.mode = 'spring';
        this.springKind = kind;
        this.springTarget = target;
        this.springX0 = this.pos - target;
        // 弹簧速度换算成「格/秒」；越界回弹限制初速，避免弹得太远
        const vms = __sdpClamp(v, edge ? -0.012 : -0.060, edge ? 0.012 : 0.060);
        this.springV0 = vms * 1000;
        this.springW = edge ? __SDP_BOUNCE_W : __SDP_SPRING_W;
        this.springZ = edge ? __SDP_BOUNCE_Z : 1;
        this.springStart = performance.now();
    }

    _loop(ts) {
        this.raf = 0;
        if (this.mode === 'idle') return;
        const now = (typeof ts === 'number' && ts > 0) ? ts : performance.now();

        if (this.mode === 'fling') {
            let dt = now - this.lastTs;
            this.lastTs = now;
            if (!(dt > 0)) { this._schedule(); return; }
            dt = Math.min(dt, 34);
            // 分子步积分，低帧率下也不会失稳
            let remain = dt;
            while (remain > 0) {
                const h = Math.min(6, remain);
                remain -= h;
                this.pos += this.flingV * h;
                this.flingV *= Math.pow(__SDP_FRICTION, h / 16.6667);
                if (!this.cyclic) {
                    if (this.pos <= 0 && this.flingV < 0) {
                        this.pos = 0;
                        this.render();
                        this.checkTick();
                        this._bounce(0, this.flingV);
                        return;
                    }
                    if (this.pos >= this.count && this.flingV > 0) {
                        this.pos = this.count;
                        this.render();
                        this.checkTick();
                        this._bounce(this.count, this.flingV);
                        return;
                    }
                }
            }
            this.render();
            this.checkTick();   // [v9.44.1] 惯性中每跨一格都给反馈（原实现要等停下才响）
            if (Math.abs(this.flingV) < __SDP_STOP_V) {
                const projected = this.pos + this.flingV * __SDP_FLING_PROJ_MS;
                const target = this.cyclic ? Math.round(projected)
                    : __sdpClamp(Math.round(projected), 0, this.count);
                this._springTo(target, this.flingV, 'snap');
                this._schedule();
                return;
            }
            this._schedule();
            return;
        }

        if (this.mode === 'spring') {
            const t = Math.max(0, (now - this.springStart) / 1000);
            const st = this._springState(t);
            this.pos = this.springTarget + st.x;
            this.render();
            this.checkTick();
            const settled = Math.abs(st.x) < 0.0015 && Math.abs(st.v) < 0.05 && t > 0.08;
            if (settled || t > 1.4) {
                this.pos = this.springTarget;
                this.mode = 'idle';
                this.render();
                this.checkTick();
                this._confirm();
                if (typeof this.onSettled === 'function') this.onSettled();
                return;
            }
            this._schedule();
        }
    }

    _bounce(edge, v) {
        this.showEdge(edge <= 0 ? 'min' : 'max');
        __sdpHaptic(12);
        this.pos = edge;
        this._springTo(edge, v, 'edge');
        this._schedule();
    }

    _confirm() {
        if (this.springKind === 'edge') return;
        __sdpAudio.click(1.15);
        __sdpHaptic(10);
        const raw = Math.round(this.pos);
        this.onChangeValue(this.valueAt(this.cyclic ? this.wrap(raw) : __sdpClamp(raw, 0, this.count)));
    }

    showEdge(dir) {
        const now = performance.now();
        if (now - this.edgeAt < 420) return;
        this.edgeAt = now;
        if (!__sdpEdgeEl || !__sdpCol) return;
        __sdpEdgeEl.textContent = dir === 'min' ? '已到下限' : '已到上限';
        const cr = __sdpCol.getBoundingClientRect();
        __sdpEdgeEl.style.left = (cr.left + cr.width / 2) + 'px';
        __sdpEdgeEl.style.top = (cr.top - 86) + 'px';
        __sdpEdgeEl.classList.add('show');
        clearTimeout(this.edgeTimer);
        this.edgeTimer = setTimeout(() => __sdpEdgeEl && __sdpEdgeEl.classList.remove('show'), 780);
    }

    stop() {
        if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
        this.mode = 'idle';
        this.drag = null;
        this.flingV = 0;
        this.springKind = '';
    }
}

/* 数字层（全透明、无边界）：承载数字槽位。
   长按路径不接收事件（指针留在原数字上）；轻点唤起后加 .sdp-live 接收事件，
   用于点击选值 / 点外部取消，全程无面板、无遮罩。 */
let __sdpLayer = null;
let __sdpCol = null;
let __sdpEdgeEl = null;
let __sdpWheel = null;
let __sdpCur = null;
let __sdpRaf = 0;
let __sdpTap = null;   // 轻点唤起后的按下信息（区分点击与拖动）
let __sdpIdleTimer = 0; // 轻点展开后的闲置取消计时
// [v9.44.1] 数字菜单（点按触发；仅上下文声明 tapPick 的场景；长按数字滚轮路径不受影响）
let __sdpGridEl = null;
let __sdpGridScroll = null;
let __sdpGridState = null;     // { mode, scene, unit, ctx, origin, openedAt }
let __sdpGridCloseTimer = 0;
let __sdpGridOwnerObserver = null;   // [v9.44.1] 监听所属表单/弹窗是否被关闭或移除
let __sdpGridKeyBound = false;       // [v9.44.1] Esc 监听只绑一次，避免反复创建泄漏


/* [v9.44.1] 外部上下文：让补录弹窗等其它表单复用同一套长按数字滚轮。
   约定：只在调用方界面打开期间登记（如补录弹窗 show/hide），字段读写与刷新由上下文提供；
   未登记时（睡眠设置等）一切行为与改造前完全一致。
   上下文接口：{ spec(mode,scene,unit), value(mode,scene,unit), write(mode,scene,unit,v), paint(mode,scene) } */
let __sdpCtx = null;
// [dt-wheel] 全局（弹窗级）上下文与「按宿主绑定」上下文分离：
// 通用日期 / 时刻滚轮在绑定时携带自己的 ctx，打开瞬间临时切换，收起后回落到全局上下文。
let __sdpBaseCtx = null;
function __sdpUseContext(ctx) { __sdpBaseCtx = ctx || null; __sdpCtx = __sdpBaseCtx; }

/* 轻点展开后的闲置取消：3 秒无操作视为放弃，恢复展开前的原值。
   拖动 / 惯性 / 吸附期间不计时，停下后重新计时；点击数字或点外部会先清掉计时。 */
function __sdpClearIdle() {
    if (__sdpIdleTimer) { clearTimeout(__sdpIdleTimer); __sdpIdleTimer = 0; }
}
function __sdpRestartIdle() {
    __sdpClearIdle();
    if (!__sdpCur || !__sdpCur.pinned || __sdpCur.closing) return;
    if (__sdpWheel && __sdpWheel.mode !== 'idle') return;   // 停下后由 onSettled 重新计时
    __sdpIdleTimer = setTimeout(() => {
        __sdpIdleTimer = 0;
        if (!__sdpCur || !__sdpCur.pinned || __sdpCur.closing) return;
        if (__sdpWheel && __sdpWheel.mode !== 'idle') { __sdpRestartIdle(); return; }
        __sdpCancel();
    }, __SDP_PINNED_IDLE_MS);
}

function __sdpEnsure() {
    if (__sdpLayer) return;
    const layer = document.createElement('div');
    layer.className = 'sdp-layer';
    layer.hidden = true;
    layer.setAttribute('aria-hidden', 'true');
    const col = document.createElement('div');
    col.className = 'sdp-col';
    layer.appendChild(col);
    const edge = document.createElement('div');
    edge.className = 'sdp-edge';
    edge.textContent = '已到上限';
    document.body.appendChild(layer);
    document.body.appendChild(edge);
    __sdpLayer = layer;
    __sdpCol = col;
    __sdpEdgeEl = edge;
    __sdpWheel = new SleepDurationWheel(col);

    // 轻点唤起后的交互：先过 8px 死区再接管拖动（点数字时不会因手抖改值），
    // 未越过死区则松手按点击处理
    layer.addEventListener('pointerdown', (e) => {
        if (!__sdpCur || !__sdpCur.pinned || __sdpCur.closing) return;
        __sdpClearIdle();           // 手指按下即视为有操作，暂停闲置取消
        __sdpAudio.init();
        const w = __sdpWheel;
        if (w) w.stop();            // 触摸即停住仍在进行的惯性/吸附（与原生选择器一致）
        __sdpTap = {
            id: e.pointerId,
            x: e.clientX, y: e.clientY,
            dragging: false,
            slot: __sdpSlotIndexAt(e.clientX, e.clientY)
        };
        try { layer.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
        e.preventDefault();
    });

    layer.addEventListener('pointermove', (e) => {
        const t = __sdpTap;
        if (!t || e.pointerId !== t.id) return;
        __sdpClearIdle();           // 拖动期间不计闲置
        if (!t.dragging) {
            if (Math.hypot(e.clientX - t.x, e.clientY - t.y) <= __SDP_MOVE_SLOP) return;
            t.dragging = true;
            // 越过死区才开始拖动，并以当前位置为新起点（与原生选择器一致，吞掉死区位移）
            if (__sdpWheel) __sdpWheel.startDrag(e.pointerId, e.clientY);
            return;
        }
        if (__sdpWheel) __sdpWheel.moveDrag(e.pointerId, e.clientY);
    });

    const layerUp = (e, cancelled) => {
        const t = __sdpTap;
        if (!t || (e && e.pointerId !== t.id)) return;
        __sdpTap = null;
        const w = __sdpWheel;
        if (!w) { __sdpCollapse(); return; }
        if (!t.dragging) {
            if (cancelled) { __sdpCancel(); return; }
            // 轻点：按位置选中该数字（点中心原数字＝确认当前值），随后收起
            w.stop();
            __sdpPickSlot(t.slot);
            return;
        }
        // 拖动松手（含被系统打断的真滑动）：惯性/吸附后保持展开，等用户点数字再确认
        w.endDrag();
        if (w.mode === 'idle') __sdpRestartIdle();
    };
    layer.addEventListener('pointerup', (e) => layerUp(e, false));
    layer.addEventListener('pointercancel', (e) => layerUp(e, true));
    // 极端情况下系统可能先丢捕获后补 pointerup：兜底结束手势，避免滚轮卡在 drag
    layer.addEventListener('lostpointercapture', (e) => {
        const t = __sdpTap;
        if (!t || e.pointerId !== t.id) return;
        __sdpTap = null;
        if (!__sdpWheel) { __sdpCancel(); return; }
        if (t.dragging) {
            __sdpWheel.endDrag();
            if (__sdpWheel.mode === 'idle') __sdpRestartIdle();
        } else {
            __sdpCancel();
        }
    });

    // Esc 取消（与点外部一致：恢复展开前的值）
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!__sdpCur || !__sdpCur.pinned) return;
        e.preventDefault();
        __sdpCancel();
    });
}

function __sdpTween(ms, ease, step, done) {
    const t0 = performance.now();
    cancelAnimationFrame(__sdpRaf);
    (function frame() {
        const p = __sdpClamp((performance.now() - t0) / ms, 0, 1);
        step(ease(p));
        if (p < 1) __sdpRaf = requestAnimationFrame(frame);
        else if (done) done();
    })();
}

/* 取值范围与步长（分钟列统一 5 分钟一格，小时列 1 小时一格）：
   duration 夜间 小时 0–23、分钟 0–55（步长 5）
   duration 小睡 小时 0–4、分钟 0–55（步长 5；0 小时时最少 5 分，4 小时锁 0 分）
   time     小时 0–23、分钟 0–55（步长 5） */
function __sleepCountdownSpec(mode, scene, unit) {
    if (mode === 'time') {
        return unit === 'h' ? { min: 0, max: 23, step: 1 } : { min: 0, max: 59, step: 5 };
    }
    if (scene === 'night') {
        return unit === 'h' ? { min: 0, max: 23, step: 1 } : { min: 0, max: 59, step: 5 };
    }
    if (unit === 'h') return { min: 0, max: 4, step: 1 };
    const h = Math.max(0, Math.min(4, parseInt(sleepCountdownSession && sleepCountdownSession.napDurationHoursPart, 10) || 0));
    if (h >= 4) return { min: 0, max: 0, step: 5 };
    if (h === 0) return { min: 5, max: 59, step: 5 };
    return { min: 0, max: 59, step: 5 };
}
function __sdpUnitSpec(mode, scene, unit) {
    // [v9.44.1] 外部上下文（如补录弹窗）优先决定取值范围
    if (__sdpCtx && __sdpCtx.spec) return __sdpCtx.spec(mode, scene, unit);
    return __sleepCountdownSpec(mode, scene, unit);
}

function __sleepCountdownValue(mode, scene, unit) {
    if (!sleepCountdownSession) return 0;
    if (mode === 'time') {
        const parts = __sleepClockParts(scene);
        return unit === 'h' ? parts.h : parts.m;
    }
    const key = scene === 'nap'
        ? (unit === 'h' ? 'napDurationHoursPart' : 'napDurationMinutesPart')
        : (unit === 'h' ? 'nightDurationHoursPart' : 'nightDurationMinutesPart');
    return Math.max(0, parseInt(sleepCountdownSession[key], 10) || 0);
}
function __sdpUnitValue(mode, scene, unit) {
    // [v9.44.1] 外部上下文（如补录弹窗）优先提供当前值
    if (__sdpCtx && __sdpCtx.value) return __sdpCtx.value(mode, scene, unit);
    return __sleepCountdownValue(mode, scene, unit);
}

/* 就地更新两行数字（时间 ⇄ 时长联动后同时刷新），不重建面板 */
function __sleepCountdownPaint(mode, scene) {
    if (!sleepCountdownSession) return;
    const h = __sleepCountdownValue(mode, scene, 'h');
    const m = __sleepCountdownValue(mode, scene, 'm');
    const pad2 = (v) => (v < 10 ? '0' + v : String(v));
    const text = (v) => (mode === 'time' ? pad2(v) : String(v));
    const host = document.getElementById('sleepAlarmInfoSection');
    const field = host && host.querySelector('.sdp-field[data-sdp-scene="' + scene + '"][data-sdp-mode="' + mode + '"]');
    if (field) {
        const hEl = field.querySelector('.sdp-num[data-sdp-unit="h"]');
        const mEl = field.querySelector('.sdp-num[data-sdp-unit="m"]');
        if (hEl && hEl.textContent !== text(h)) hEl.textContent = text(h);
        if (mEl && mEl.textContent !== text(m)) mEl.textContent = text(m);
    }
}
function __sdpPaint(mode, scene) {
    // [v9.44.1] 外部上下文（如补录弹窗）自行刷新显示
    if (__sdpCtx && __sdpCtx.paint) return __sdpCtx.paint(mode, scene);
    __sleepCountdownPaint(mode, scene);
}

function __sleepCountdownWrite(mode, scene, unit, v) {
    if (!sleepCountdownSession) return;
    if (mode === 'time') {
        const parts = __sleepClockParts(scene);
        const h = unit === 'h' ? v : parts.h;
        const m = unit === 'm' ? v : parts.m;
        const pad2 = (n) => (n < 10 ? '0' + n : String(n));
        const text = pad2(h) + ':' + pad2(m);
        if (scene === 'nap') sleepCountdownSession.napTimeValue = text;
        else sleepCountdownSession.nightTimeValue = text;
        __sleepSyncDurationFromTime(scene);   // 时间 → 时长
        __sleepCountdownPaint('time', scene);
        __sleepCountdownPaint('duration', scene);
        return;
    }
    if (scene === 'nap') {
        if (unit === 'h') __sleepNapApplyHours(v); else __sleepNapApplyMinutes(v);
        __sleepSyncTimeFromDuration(scene, getSleepNapDurationMinutesFromSession());   // 时长 → 时间
    } else {
        if (unit === 'h') __sleepNightApplyHours(v); else __sleepNightApplyMinutes(v);
        const total = (parseInt(sleepCountdownSession.nightDurationHoursPart, 10) || 0) * 60
            + (parseInt(sleepCountdownSession.nightDurationMinutesPart, 10) || 0);
        __sleepSyncTimeFromDuration(scene, total);
    }
    __sleepCountdownPaint('duration', scene);
    __sleepCountdownPaint('time', scene);
}
function __sdpWrite(mode, scene, unit, v) {
    // [v9.44.1] 外部上下文（如补录弹窗）自行把值写回表单字段
    if (__sdpCtx && __sdpCtx.write) return __sdpCtx.write(mode, scene, unit, v);
    __sleepCountdownWrite(mode, scene, unit, v);
}

/* 准备入睡弹窗的显式上下文：补齐数字菜单所需接口，写值仍走上面的倒计时默认逻辑 */
const __SLEEP_COUNTDOWN_WHEEL_CTX = {
    spec: __sleepCountdownSpec,
    value: __sleepCountdownValue,
    write: __sleepCountdownWrite,
    paint: __sleepCountdownPaint,
    tapPick(mode, scene, unit) {
        return { label: unit === 'h' ? '小时' : '分钟' };
    }
};

/* 展开：数字就在原位向上“长出”一列（无任何容器感）
   pinned=false：长按唤起，同一根手指继续拖动，松手确认并收列；
   pinned=true ：轻点唤起，保持展开，之后可点击选值 / 拖动 / 点外部取消 */
function __sdpOpen(mode, scene, unit, digit, pid, startY, pinned, ctx) {
    // [dt-wheel] 宿主自带上下文优先（通用日期 / 时刻滚轮），收起后回落全局上下文
    __sdpCtx = ctx || __sdpBaseCtx;
    __sdpClearIdle();
    __sdpEnsure();
    if (__sdpCur) {
        __sdpCur.digit.classList.remove('picked');
        if (__sdpCur.box) __sdpCur.box.classList.remove('open', 'closing');
        __sdpCur = null;
    }
    __sdpTap = null;

    const r = digit.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    // 中心行严格对齐被按数字：不做任何上下偏移、不做边界压缩，避免“数字被抬走”的观感
    const cy0 = r.top + r.height / 2;

    __sdpLayer.hidden = false;
    __sdpCol.style.left = (cx - __SDP_COL_W / 2) + 'px';
    __sdpCol.style.top = cy0 + 'px';

    const spec = __sdpUnitSpec(mode, scene, unit);
    const count = Math.max(0, Math.floor((spec.max - spec.min) / spec.step));
    const raw = __sdpUnitValue(mode, scene, unit);
    // 历史值可能不在整档上（如 07:23 的分钟）：就近归到整档后再展开，保证「滚轮显示 = 实际值」
    const idx = __sdpClamp(Math.round((raw - spec.min) / spec.step), 0, count);
    const val = spec.min + idx * spec.step;
    if (val !== raw) __sdpWrite(mode, scene, unit, val);
    const w = __sdpWheel;

    w.stop();
    w.onChange = (v) => __sdpWrite(mode, scene, unit, v);
    // [dt-wheel] 轻点展开的滚轮：拖动松手只吸附、不收起；只有点击某个数字（或点数字外取消）才收列。
    // 长按唤起（pinned=false）仍保持「松手即确认并收列」。
    const pinnedMode = !!pinned;
    w.onSettled = () => {
        if (!pinnedMode) __sdpCollapse();
        else __sdpRestartIdle();    // 惯性 / 吸附停下后重新开始 3 秒闲置计时
    };
    w.setRange(spec.min, spec.max, val, spec.step);
    // 「按时间」的分钟列循环滚动：00 继续上滑接 55、50…，55 继续下滑接回 00；
    // 「按时长」两列与「按时间」小时列保持有界
    w.cyclic = (mode === 'time' && unit === 'm');
    // 「按时间」是时钟显示：滚轮文字补零，与原数字（06 / 45）完全一致
    w.format = mode === 'time' ? ((v) => (v < 10 ? '0' + v : String(v))) : null;
    w.intro = 0;
    w.outro = 1;
    w.render();

    digit.classList.add('picked');
    const box = digit.closest('.sdp-box');
    if (box) { box.classList.remove('closing'); box.classList.add('open'); }   // 槽边 240ms 拉长到 26px / 浓度 1
    __sdpCur = {
        mode: mode, scene: scene, unit: unit, digit: digit, box: box,
        pinned: !!pinned, origin: raw, closing: false,
        cx: cx, cy0: cy0
    };
    if (pinned) {
        // 轻点唤起：保持展开，接收后续点击/拖动；不启动拖动
        __sdpLayer.classList.add('sdp-live');
        __sdpRestartIdle();
    } else {
        __sdpLayer.classList.remove('sdp-live');
        w.startDrag(pid, startY);
    }

    __sdpTween(320, __sdpEaseOutCubic, (e) => {
        w.intro = e;
        w.render();
    }, () => { if (__sdpWheel) __sdpWheel.intro = 1; });
    __sdpHaptic(6);
}

/* 命中检测：按固定行距几何换算（不受展开动画/磁吸影响），返回槽位序号 0..10，未命中 -1 */
function __sdpSlotIndexAt(x, y) {
    const cur = __sdpCur;
    const w = __sdpWheel;
    if (!cur || !w || cur.cy0 === undefined) return -1;
    if (Math.abs(x - cur.cx) > __SDP_COL_W / 2) return -1;
    const i = Math.round(__SDP_HALF - (y - cur.cy0) / __SDP_ROW_H);
    if (i < 0 || i > __SDP_HALF * 2) return -1;
    if (Math.abs(__SDP_HALF - i) > 2.5) return -1;          // 只接受可见的 ±2 行
    const raw = Math.round(w.pos) - __SDP_HALF + i;
    if (!w.cyclic && (raw < 0 || raw > w.count)) return -1; // 有界列越界行不可点
    return i;
}

/* 轻点选中：把点中的那一格写为当前值，随后收起确认（点中心原数字＝值不变） */
function __sdpPickSlot(i) {
    const cur = __sdpCur;
    const w = __sdpWheel;
    if (!cur || !w) { __sdpCollapse(); return; }
    if (i < 0) { __sdpCancel(); return; }         // 点在数字外：等同取消
    const rawIdx = Math.round(w.pos) - __SDP_HALF + i;
    const val = w.valueAt(w.wrap(rawIdx));
    if (val !== __sdpUnitValue(cur.mode, cur.scene, cur.unit)) {
        __sdpWrite(cur.mode, cur.scene, cur.unit, val);
        __sdpAudio.click(1);
        __sdpHaptic(4);
    }
    __sdpCollapse();
}

/* 取消：恢复展开前的原值（不确认、不触发跨格反馈） */
function __sdpCancel() {
    const cur = __sdpCur;
    if (!cur || cur.closing) return;
    if (__sdpWheel) __sdpWheel.stop();
    if (cur.origin !== undefined && cur.origin !== null) {
        const now = __sdpUnitValue(cur.mode, cur.scene, cur.unit);
        if (now !== cur.origin) __sdpWrite(cur.mode, cur.scene, cur.unit, cur.origin);
    }
    __sdpCollapse();
}

/* 收回：整列向被按数字聚拢并淡出，随后原数字淡回 */
function __sdpCollapse() {
    const cur = __sdpCur;
    if (!cur || cur.closing) return;
    __sdpClearIdle();
    cur.closing = true;
    __sdpTap = null;
    // 槽边 160ms 缩回闭合尺寸（与整列 220ms 收尽同时进行）
    if (cur.box) cur.box.classList.add('closing');
    if (__sdpLayer) __sdpLayer.classList.remove('sdp-live');
    const w = __sdpWheel;
    if (!w) { __sdpCur = null; __sdpLayer && (__sdpLayer.hidden = true); return; }
    w.stop();
    const digit = cur.digit;
    __sdpTween(220, __sdpEaseInQuad, (e) => {
        w.outro = 1 - e;
        w.render();
    }, () => {
        __sdpLayer.hidden = true;
        w.outro = 1;
        w.intro = 1;
        if (cur.box) cur.box.classList.remove('open', 'closing');
        if (__sdpTickTrail) { clearTimeout(__sdpTickTrail); __sdpTickTrail = null; }
        if (digit) {
            digit.classList.remove('picked');
            digit.classList.add('sdp-settle');
            setTimeout(() => digit.classList.remove('sdp-settle'), 280);
        }
        __sdpCur = null;
        __sdpCtx = __sdpBaseCtx;   // [dt-wheel] 收列后回落全局上下文
    });
}

/* 立即收起（面板重建 / 弹窗关闭）：不做动画，直接复位 */
function __sdpAbort() {
    __sdpGridClose();      // [v9.44.1] 宿主关闭时一并关掉数字菜单
    const cur = __sdpCur;
    __sdpClearIdle();
    __sdpCur = null;
    __sdpTap = null;
    __sdpCtx = __sdpBaseCtx;   // [dt-wheel] 立即复位上下文
    if (__sdpWheel && __sdpWheel.stop) __sdpWheel.stop();
    if (__sdpWheel) { __sdpWheel.intro = 1; __sdpWheel.outro = 1; }
    if (cur && cur.digit) cur.digit.classList.remove('picked');
    if (cur && cur.box) cur.box.classList.remove('open', 'closing');
    if (__sdpLayer) { __sdpLayer.hidden = true; __sdpLayer.classList.remove('sdp-live'); }
}

/* ============================================================
   [v9.44.1] 数字菜单：点按数字就地弹层（MVP）
   ------------------------------------------------------------
   · 数字选择器两种模式：长按 = 数字滚轮，点按 = 数字菜单
   · 只替换「数字菜单」路径：上下文声明 tapPick 后，点数字就地弹层
   · 长按路径完全不变：仍走上面的「数字滚轮」，松手即确认
   · 弹层锚定被点输入框：下方空间不足时向上展开，保持不出屏
   · 模糊只作用于弹层本身；点数字写入并关闭，
     点弹层外 / Esc / Android 返回键均取消，不写入
   ============================================================ */
function __sdpGridEnsure() {
    // 节点被外部移除时（页面重载/调试）丢弃旧引用，避免往脱离文档的层里渲染
    if (__sdpGridEl && !document.contains(__sdpGridEl)) {
        __sdpGridEl = null;
        __sdpGridScroll = null;
    }
    if (__sdpGridEl) return;
    const layer = document.createElement('div');
    layer.className = 'sdp-grid-layer';
    layer.hidden = true;
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');

    const panel = document.createElement('div');
    panel.className = 'sdp-grid-panel';
    const scroll = document.createElement('div');
    scroll.className = 'sdp-grid-scroll';
    panel.appendChild(scroll);
    const tail = document.createElement('div');
    tail.className = 'sdp-grid-tail apex-up';
    panel.appendChild(tail);   // 尾巴与面板同属一个绘制单元，接缝不可见
    layer.appendChild(panel);
    document.body.appendChild(layer);

    layer.addEventListener('click', (e) => {
        const st = __sdpGridState;
        if (!st) return;
        // 打开瞬间由同一根手指带出的合成 click 直接忽略
        if (performance.now() - st.openedAt < 150) return;
        const cell = e.target && e.target.closest ? e.target.closest('.sdp-grid-cell') : null;
        if (cell && scroll.contains(cell)) {
            const v = parseInt(cell.getAttribute('data-v'), 10);
            if (!isNaN(v)) __sdpGridCommit(v);
            return;
        }
        // 面板外空白：取消（不写入）
        if (!panel.contains(e.target)) __sdpGridClose();
    });

    if (!__sdpGridKeyBound) {
        __sdpGridKeyBound = true;
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !__sdpGridState) return;
            e.preventDefault();
            __sdpGridClose();
        });
    }

    __sdpGridEl = layer;
    __sdpGridScroll = scroll;
}

function __sdpGridFmt(mode, v) {
    return mode === 'time' ? (v < 10 ? '0' + v : String(v)) : String(v);
}

function __sdpGridOpen(mode, scene, unit, ctx, meta, anchorEl) {
    const effCtx = ctx || __sdpBaseCtx;
    if (!effCtx || typeof effCtx.spec !== 'function' || typeof effCtx.write !== 'function') return;
    __sdpClearIdle();
    __sdpGridEnsure();

    // 统一规则：分钟固定 0–59；小时仅限真正的小时字段（00–23），超限旧值原样保留；补录「日」用月历
    // 注意：日期三位与「次数」也带 unit='h'，必须按场景白名单区分，不能被小时规则接管
    const isDateScene = scene === 'bdDateY' || scene === 'bdDateM' || scene === 'bdDateD';
    const isMinute = unit === 'm' && !isDateScene;
    const isHour = unit === 'h' && !isDateScene
        && scene !== 'bdCount'
        && (scene === 'bdStart' || scene === 'bdDur'
            || scene === 'taskFixed' || scene === 'taskConsume' || scene === 'taskTarget' || scene === 'taskBonus');
    const isDay = scene === 'bdDateD';
    let spec = effCtx.spec(mode, scene, unit) || { min: 0, max: 0, step: 1 };
    let cur = effCtx.value(mode, scene, unit);
    if (isMinute) spec = { min: 0, max: 59, step: spec.step || 1 };
    if (isHour) spec = { min: 0, max: 23, step: spec.step || 1 };
    const step = Math.max(1, spec.step || 1);
    const count = Math.max(0, Math.floor((spec.max - spec.min) / step));
    const fmt = (v) => __sdpGridFmt(mode, v);

    let values = [];
    for (let i = 0; i <= count; i++) values.push(spec.min + i * step);
    if (isHour && (cur < spec.min || cur > spec.max)) {
        values.push(cur);   // 旧数据超限：不夹紧、不丢弃，追加列出原值
        console.warn('[sdp] 小时值超出 0–23，保留原值显示:', cur);
    }
    if (!isHour && !isMinute) cur = __sdpClamp(cur, spec.min, spec.max);

    let cal = null;
    if (isDay && typeof __bdGetDateParts === 'function' && typeof __bdDaysInMonth === 'function') {
        const p = __bdGetDateParts();
        const days = __bdDaysInMonth(p.y, p.m);
        const now = new Date();
        cal = {
            days,
            offset: new Date(p.y, p.m - 1, 1).getDay(),   // 首日偏移，0 = 周日
            isToday: (d) => d === now.getDate() && p.m === (now.getMonth() + 1) && p.y === now.getFullYear()
        };
        values = [];
        for (let d = 1; d <= days; d++) values.push(d);
        cur = p.d;
    }

    const makeCell = (v, extraClass) => {
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'sdp-grid-cell' + (extraClass ? ' ' + extraClass : '');
        cell.dataset.v = String(v);
        cell.textContent = fmt(v);
        if (v === cur) {
            cell.classList.add('sel');
            cell.setAttribute('aria-current', 'true');
        }
        return cell;
    };

    // ---- 边界与锚点（先算，供自适应排版使用）----
    const panel = __sdpGridEl.querySelector('.sdp-grid-panel');
    const vw = window.innerWidth || document.documentElement.clientWidth || 360;
    const vh = window.innerHeight || document.documentElement.clientHeight || 640;
    const edge = 8, gap = 6, pad = 6, tailH = 8;

    // 约束边界：有归属弹窗时用弹窗正文区（标题栏之下），否则退回屏幕安全区
    const ownerModal = (anchorEl && anchorEl.closest)
        ? anchorEl.closest('.modal, .drawer, [role="dialog"]') : null;
    let bx1 = edge, bx2 = vw - edge, by1 = edge, by2 = vh - edge;
    if (ownerModal && ownerModal !== __sdpGridEl) {
        const content = ownerModal.querySelector('.modal-content, .drawer-body') || ownerModal;
        const cr = content.getBoundingClientRect();
        if (cr.width > 60 && cr.height > 60) {
            bx1 = Math.max(edge, Math.round(cr.left + 8));
            bx2 = Math.min(vw - edge, Math.round(cr.right - 8));
            by1 = Math.max(edge, Math.round(cr.top + 8));
            by2 = Math.min(vh - edge, Math.round(cr.bottom - 8));
            const hd = content.querySelector('.modal-header');
            if (hd) by1 = Math.max(by1, Math.round(hd.getBoundingClientRect().bottom + 6));
        }
    }

    let ar = null;
    try {
        const digit = anchorEl && anchorEl.closest ? anchorEl.closest('.sdp-num') : null;
        const anchor = digit || (anchorEl && anchorEl.closest && anchorEl.closest('.sdp-field')) || anchorEl;
        if (anchor && anchor.getBoundingClientRect) ar = anchor.getBoundingClientRect();
    } catch (e) { ar = null; }
    if (!ar) ar = { left: edge, width: vw - edge * 2, top: vh / 2, bottom: vh / 2 };

    const availW = Math.max(120, bx2 - bx1);
    const spaceBelow = Math.max(0, by2 - ar.bottom - gap - tailH);
    const spaceAbove = Math.max(0, ar.top - gap - by1 - tailH);

    // ---- 自适应排版：最小命中 40px，优先整块不滚动，其次接近 1.35 的视觉比例 ----
    // 月历固定 7 列（按星期对齐是语义）；其余场景列数由可用宽高推算，不再有固定列数/数量分段
    const MIN_CELL = 40, MAX_CELL = 56, CELL_GAP = 4;
    const n = values.length;
    const weekHead = cal ? 22 : 0;
    const rowCount = (c) => (cal ? Math.ceil((cal.offset + cal.days) / c) : Math.ceil(n / c));
    const maxCols = Math.max(3, Math.min(9, Math.floor((availW - pad * 2 + CELL_GAP) / (MIN_CELL + CELL_GAP))));
    let best = null;
    for (let c = (cal ? 7 : 3); c <= (cal ? 7 : maxCols); c++) {
        let cell = Math.floor((availW - pad * 2 - CELL_GAP * (c - 1)) / c);
        if (cell < MIN_CELL) continue;
        cell = Math.min(cell, MAX_CELL);
        const rows = rowCount(c);
        const totalH = weekHead + rows * cell + Math.max(0, rows - 1) * CELL_GAP + pad * 2;
        const totalW = c * cell + (c - 1) * CELL_GAP + pad * 2;
        const overD = Math.max(0, totalH - spaceBelow);
        const overU = Math.max(0, totalH - spaceAbove);
        const over = Math.min(overD, overU);
        const aspectPenalty = Math.abs(Math.log((totalW / totalH) / 1.35));
        const score = over * 4 + aspectPenalty + (cell < 44 ? 0.12 : 0);
        if (!best || score < best.score) best = { c, cell, rows, totalH, totalW, overD, overU, score };
    }
    if (!best) {
        // 极窄屏兜底：塞满可用宽度，必要时牺牲命中尺寸
        const c = cal ? 7 : Math.max(3, Math.min(9, maxCols));
        const cell = Math.max(30, Math.min(MAX_CELL, Math.floor((availW - pad * 2 - CELL_GAP * (c - 1)) / c)));
        const rows = rowCount(c);
        const totalH = weekHead + rows * cell + Math.max(0, rows - 1) * CELL_GAP + pad * 2;
        const totalW = c * cell + (c - 1) * CELL_GAP + pad * 2;
        best = { c, cell, rows, totalH, totalW, overD: Math.max(0, totalH - spaceBelow), overU: Math.max(0, totalH - spaceAbove) };
    }
    const cols = best.c;
    const cellPx = best.cell;
    const panelW = Math.min(best.totalW, Math.max(120, bx2 - bx1));
    panel.style.width = panelW + 'px';
    panel.style.setProperty('--sdp-cell-w', cellPx + 'px');
    panel.style.setProperty('--sdp-cell-h', cellPx + 'px');
    panel.style.setProperty('--sdp-cell-gap', CELL_GAP + 'px');

    const cellsFor = (list) => {
        const cells = document.createElement('div');
        cells.className = 'sdp-grid-cells';
        cells.style.setProperty('--sdp-grid-cols', String(cols));
        list.forEach((v) => cells.appendChild(makeCell(v)));
        return cells;
    };

    const frag = document.createDocumentFragment();
    if (cal) {
        const wrap = document.createElement('div');
        wrap.className = 'sdp-grid-cal';
        const week = document.createElement('div');
        week.className = 'sdp-grid-week';
        ['日', '一', '二', '三', '四', '五', '六'].forEach((t) => {
            const s = document.createElement('span');
            s.textContent = t;
            week.appendChild(s);
        });
        wrap.appendChild(week);
        const grid = document.createElement('div');
        grid.className = 'sdp-grid-cells';
        grid.style.setProperty('--sdp-grid-cols', '7');
        for (let i = 0; i < cal.offset; i++) {
            const blank = document.createElement('span');
            blank.className = 'sdp-grid-blank';
            grid.appendChild(blank);
        }
        for (let d = 1; d <= cal.days; d++) {
            grid.appendChild(makeCell(d, cal.isToday(d) ? 'today' : ''));
        }
        wrap.appendChild(grid);
        frag.appendChild(wrap);
    } else {
        frag.appendChild(cellsFor(values));
    }
    __sdpGridScroll.innerHTML = '';
    __sdpGridScroll.appendChild(frag);

    __sdpGridEl.setAttribute('aria-label', (meta && meta.label) || (unit === 'h' ? '小时' : '分钟'));

    let left = ar.left + ar.width / 2 - panelW / 2;
    left = Math.max(bx1, Math.min(left, bx2 - panelW));
    panel.style.left = Math.round(left) + 'px';

    const fitsDown = best.totalH <= spaceBelow;
    const fitsUp = best.totalH <= spaceAbove;
    const openUp = fitsDown ? false : (fitsUp ? true : spaceAbove > spaceBelow);
    const maxH = Math.max(cellPx + weekHead + pad * 2,
        Math.min(best.totalH, openUp ? spaceAbove : spaceBelow, by2 - by1 - tailH));
    panel.style.maxHeight = maxH + 'px';
    const fittedH = maxH;

    // 垂直：向下展开时尾巴占面板上缘 tailH；向上展开时占下缘 tailH；整体 clamp 在弹窗正文区内
    let top = openUp
        ? (ar.top - gap - tailH - fittedH)
        : (ar.bottom + gap);
    top = openUp
        ? Math.max(by1, Math.min(top, by2 - tailH - fittedH))
        : Math.max(by1 + tailH, Math.min(top, by2 - fittedH));
    panel.style.bottom = 'auto';
    panel.style.top = Math.round(top) + 'px';
    panel.classList.toggle('sdp-grid-up', openUp);
    panel.classList.toggle('sdp-grid-down', !openUp);

    // 气泡尾巴：水平对准被点数字中心并 clamp 在圆角内，方向随锚定方向自动切换
    const tail = __sdpGridEl.querySelector('.sdp-grid-tail');
    if (tail) {
        const tailW = 16, radius = 15;
        const panelH = panel.offsetHeight || fittedH;   // 以实际渲染高度对齐，避免估算误差
        const panelLeft = Math.round(left);
        const centerX = ar.left + ar.width / 2;
        const tx = Math.max(panelLeft + radius + tailW / 2,
            Math.min(centerX, panelLeft + panelW - radius - tailW / 2));
        tail.style.left = Math.round(tx - panelLeft - tailW / 2) + 'px';
        if (openUp) {
            tail.style.top = panelH + 'px';     // 面板在上：尾巴接在下缘，尖朝下指数字
            tail.className = 'sdp-grid-tail apex-down';
        } else {
            tail.style.top = (-tailH) + 'px';   // 面板在下：尾巴接在上缘，尖朝上指数字
            tail.className = 'sdp-grid-tail apex-up';
        }
    }

    // 只在所属表单存在期间可见：表单关闭/切页/移除时立即销毁
    __sdpGridWatchOwner(ownerModal || anchorEl);

    // 错峰跃入：行优先 0/7/14… ms，封顶 60ms，配 150ms 动画 → 总时长 ≤ 210ms
    let seq = 0;
    __sdpGridScroll.querySelectorAll('.sdp-grid-cell').forEach((cell) => {
        cell.style.setProperty('--d', Math.min(60, seq * 7) + 'ms');
        seq++;
    });

    if (__sdpGridCloseTimer) { clearTimeout(__sdpGridCloseTimer); __sdpGridCloseTimer = 0; }
    __sdpGridEl.classList.remove('closing');
    __sdpGridEl.hidden = false;
    document.body.classList.add('sdp-grid-lock');

    // [v9.44.1] 点按展开同样给槽一个「张开」反馈：与长按滚轮共用 .open 槽边态
    const gridBox = (anchorEl && anchorEl.closest) ? anchorEl.closest('.sdp-box') : null;
    if (gridBox) { gridBox.classList.remove('closing'); gridBox.classList.add('open'); }
    __sdpGridState = {
        mode: mode, scene: scene, unit: unit, ctx: effCtx,
        origin: cur, openedAt: performance.now(), box: gridBox
    };

    // 当前值滚到视口中间，长列表也能一眼看到位置
    requestAnimationFrame(() => {
        const sc = __sdpGridScroll;
        const sel = sc && sc.querySelector('.sdp-grid-cell.sel');
        if (!sel) return;
        const sr = sc.getBoundingClientRect();
        const cr = sel.getBoundingClientRect();
        sc.scrollTop += (cr.top - sr.top) - (sc.clientHeight - cr.height) / 2;
    });
    __sdpHaptic(4);
}

function __sdpGridCommit(v) {
    const st = __sdpGridState;
    if (!st) return;
    let now = st.origin;
    try { now = st.ctx.value(st.mode, st.scene, st.unit); } catch (e) { /* 忽略 */ }
    if (v !== now) {
        try { st.ctx.write(st.mode, st.scene, st.unit, v); }
        catch (e) { console.warn('[sdp-grid] 写入失败:', e?.message || e); }
        __sdpAudio.click(1);
        __sdpHaptic(4);
    }
    __sdpGridClose();
}

// [v9.44.1] 监听所属表单/弹窗：一旦被隐藏或移出文档，浮层立即退场并销毁节点
function __sdpGridWatchOwner(owner) {
    __sdpGridUnwatchOwner();
    if (!owner || !owner.nodeType || owner === document.body) return;
    __sdpGridOwnerObserver = new MutationObserver(() => {
        if (!__sdpGridState) return;
        const cs = getComputedStyle(owner);
        if (!document.contains(owner) || cs.display === 'none' || cs.visibility === 'hidden'
            || owner.getClientRects().length === 0) {
            __sdpGridClose();
        }
    });
    __sdpGridOwnerObserver.observe(document.body, {
        childList: true, subtree: true,
        attributes: true, attributeFilter: ['class', 'style', 'hidden']
    });
}

function __sdpGridUnwatchOwner() {
    if (__sdpGridOwnerObserver) {
        __sdpGridOwnerObserver.disconnect();
        __sdpGridOwnerObserver = null;
    }
}

function __sdpGridClose() {
    if (!__sdpGridState) return;
    const gridBox = __sdpGridState.box || null;
    __sdpGridState = null;
    // [v9.44.1] 收起时槽边回到闭合态（短促回落，不改变数字本身）
    if (gridBox) {
        gridBox.classList.remove('open');
        gridBox.classList.add('closing');
        setTimeout(() => gridBox.classList.remove('closing'), 160);
    }
    document.body.classList.remove('sdp-grid-lock');
    __sdpGridUnwatchOwner();
    const el = __sdpGridEl;
    if (!el) return;
    el.classList.add('closing');
    if (__sdpGridCloseTimer) clearTimeout(__sdpGridCloseTimer);
    __sdpGridCloseTimer = setTimeout(() => {
        __sdpGridCloseTimer = 0;
        if (el.parentNode) el.parentNode.removeChild(el);
        __sdpGridEl = null;
        __sdpGridScroll = null;
    }, 100);
}

// [v9.44.1] Android 返回键：优先关闭数字菜单 / 数字滚轮，返回 '1' 表示已消费
window.__tbBackInterceptor = function () {
    if (__sdpGridState) { __sdpGridClose(); return '1'; }
    if (__sdpCur && __sdpCur.pinned) { __sdpCancel(); return '1'; }
    return '0';
};

/* 遮挡处理：中心行钉死在被按数字原位，不做整列上抬。
   手指遮挡当前值时，靠上下相邻值（±1）实时可见来判断位置；
   选中行加粗高亮，松手后原数字立即原位淡回。 */

/* 点按 / 长按的统一判定：上下文具备 spec + write 就允许数字菜单；
   未声明 tapPick 时用单位默认标题，不再让各场景各写一份触发条件。 */
function __sdpTapPickFor(effCtx, mode, scene, unit) {
    if (!effCtx || typeof effCtx.spec !== 'function' || typeof effCtx.write !== 'function') return null;
    if (typeof effCtx.tapPick === 'function') return effCtx.tapPick(mode, scene, unit) || null;
    return { label: unit === 'h' ? '小时' : '分钟' };
}

/* 绑定：小时/分钟各自独立长按；同一次触摸内完成全部动作
   触发口径（全站唯一）：
   · 长按 ≥ __SDP_LONG_PRESS 且位移 ≤ 死区 → 数字滚轮
   · 点按 < __SDP_LONG_PRESS 且位移 ≤ 死区 → 数字菜单
   · 位移 > 死区 → 取消本次触发（不误判成长按/点按）
   用 pointerup 的事件时间戳判断按住时长，主线程繁忙导致计时器延迟时也不会把长按算成点按。 */
function __sdpBindDigits(root, ctx) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('.sdp-num').forEach((el) => {
        const field = el.closest('.sdp-field');
        const scene = field && field.dataset.sdpScene;
        const mode = (field && field.dataset.sdpMode) || 'duration';
        const unit = el.dataset.sdpUnit;
        if (!scene || (unit !== 'h' && unit !== 'm')) return;

        // 同一节点只绑定一次；后续传入的新上下文只更新引用，避免重复监听导致二次触发
        if (el.dataset.sdpBound === '1') {
            if (ctx) el.__sdpWheelCtx = ctx;
            return;
        }
        el.dataset.sdpBound = '1';
        el.__sdpWheelCtx = ctx || null;

        let timer = 0, sx = 0, sy = 0, ly = 0, pid = null, live = false, moved = false, pressAt = 0;

        const clearPress = () => {
            if (timer) { clearTimeout(timer); timer = 0; }
            el.classList.remove('pressing');
        };
        const hostCtx = () => el.__sdpWheelCtx || null;

        el.addEventListener('pointerdown', (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            __sdpAudio.init();                  // 用户手势内解锁音频
            sx = e.clientX; sy = e.clientY; ly = e.clientY; pid = e.pointerId;
            live = false; moved = false;
            pressAt = e.timeStamp || performance.now();
            el.classList.remove('pressing');
            void el.offsetWidth;                // 重启动进度线
            el.classList.add('pressing');
            try { el.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
            e.preventDefault();

            timer = setTimeout(() => {
                timer = 0;
                el.classList.remove('pressing');
                live = true;                    // 关键：同一根手指继续用，不抬手
                // 以长按成立时的实际位置为拖动起点，避免死区内的小位移造成起手跳一下
                __sdpOpen(mode, scene, unit, el, pid, ly, false, hostCtx());
            }, __SDP_LONG_PRESS);
        });

        el.addEventListener('pointermove', (e) => {
            if (e.pointerId !== pid) return;
            ly = e.clientY;
            if (!live) {
                if (!moved && Math.hypot(e.clientX - sx, e.clientY - sy) > __SDP_MOVE_SLOP) {
                    moved = true;
                    clearPress();       // 滑动取消长按，松手后也不触发点按
                }
                return;
            }
            if (__sdpWheel) __sdpWheel.moveDrag(pid, e.clientY);
        });

        const release = (e, cancelled) => {
            if (e && e.pointerId !== pid) return;
            const endAt = (e && e.timeStamp) || performance.now();
            const held = endAt - pressAt;
            const withinSlop = (!e || Math.hypot(e.clientX - sx, e.clientY - sy) <= __SDP_MOVE_SLOP);

            if (!live) {
                clearPress();
                const tapPid = pid;
                pid = null;
                if (cancelled || moved || !withinSlop) return;
                const effCtx = hostCtx() || __sdpBaseCtx;
                if (held >= __SDP_LONG_PRESS) {
                    // 计时器被主线程延迟：按住时长已够，仍按数字滚轮处理（已松手，钉住展开）
                    __sdpOpen(mode, scene, unit, el, tapPid, sy, true, hostCtx());
                    return;
                }
                const pick = __sdpTapPickFor(effCtx, mode, scene, unit);
                if (pick) __sdpGridOpen(mode, scene, unit, effCtx, pick, el);
                else __sdpOpen(mode, scene, unit, el, tapPid, sy, true, hostCtx());
                return;
            }
            live = false;
            pid = null;
            if (__sdpWheel) __sdpWheel.endDrag();   // 松手即确定：吸附/惯性结束后自动收列
        };

        el.addEventListener('pointerup', (e) => release(e, false));
        el.addEventListener('pointercancel', (e) => release(e, true));
        el.addEventListener('lostpointercapture', (e) => {
            if (pid !== null && e.pointerId !== pid) return;
            if (live) release(e, false);
            else if (timer) clearPress();
        });

        // 数值槽自行处理轻点：阻止父级 onclick / 默认点击行为吞掉本次操作
        el.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        // 长按数字时禁止系统文本选择菜单，避免打断数字滚轮
        el.addEventListener('contextmenu', (e) => e.preventDefault());

        // 键盘兜底：方向键逐格（上=减小），与上滑方向一致
        el.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            // [dt-wheel] 键盘路径同样使用本宿主的上下文
            const prevCtx = __sdpCtx;
            __sdpCtx = hostCtx() || __sdpBaseCtx;
            const spec = __sdpUnitSpec(mode, scene, unit);
            const count = Math.max(0, Math.floor((spec.max - spec.min) / spec.step));
            const curV = __sdpUnitValue(mode, scene, unit);
            const idx = __sdpClamp(Math.round((curV - spec.min) / spec.step) + (e.key === 'ArrowUp' ? -1 : 1), 0, count);
            const next = spec.min + idx * spec.step;
            if (next !== curV) {
                __sdpWrite(mode, scene, unit, next);
                __sdpAudio.click(1);
                __sdpHaptic(4);
            }
            __sdpCtx = prevCtx;
        });
    });
}

/* ============================================================================
   [dt-wheel] 通用「日期 / 时刻」数字滚轮
   ----------------------------------------------------------------------------
   · 把 <input type="date|time|datetime-local"> 原位替换为同款长按数字滚轮
   · 原 input 仍是唯一取值来源（视觉隐藏），滚轮只写值并派发 input/change，
     因此所有既有校验、联动、落库口径一个字都不用改
   · 空值显示「—」，首次拨动才写入真实值（不编造日期 / 时刻）
   ============================================================================ */
const __DTW_PAD2 = (v) => (v < 10 ? '0' + String(v) : String(v));
const __DTW_SCENES = {};        // scene -> { id, kind: 'date'|'time', part }
let __DTW_SEQ = 0;

function __dtwDaysInMonth(y, m) { return new Date(y, m, 0).getDate(); }

// 解析输入框当前值：date → {y,m,d}；time → {h,mi}；datetime-local → 二者合并；空值 → null
function __dtwParse(inp) {
    if (!inp) return null;
    const type = inp.type;
    const v = String(inp.value || '').trim();
    if (!v) return null;
    if (type === 'time') {
        const mt = /^(\d{1,2}):(\d{2})/.exec(v);
        return mt ? { h: Math.min(23, parseInt(mt[1], 10) || 0), mi: Math.min(59, parseInt(mt[2], 10) || 0) } : null;
    }
    const md = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(v);
    if (!md) return null;
    const p = {
        y: parseInt(md[1], 10),
        m: Math.min(12, Math.max(1, parseInt(md[2], 10) || 1)),
        d: Math.min(31, Math.max(1, parseInt(md[3], 10) || 1)),
        h: 0,
        mi: 0
    };
    const mt = /T(\d{1,2}):(\d{2})/.exec(v);
    if (mt) {
        p.h = Math.min(23, parseInt(mt[1], 10) || 0);
        p.mi = Math.min(59, parseInt(mt[2], 10) || 0);
    }
    return p;
}

function __dtwToday() {
    const n = new Date();
    return { y: n.getFullYear(), m: n.getMonth() + 1, d: n.getDate(), h: 0, mi: 0 };
}

function __dtwSpec(inp, part) {
    if (part === 'y') return { min: 2000, max: 2100, step: 1 };
    if (part === 'm') return { min: 1, max: 12, step: 1 };
    if (part === 'd') {
        const p = __dtwParse(inp) || __dtwToday();
        return { min: 1, max: __dtwDaysInMonth(p.y, p.m), step: 1 };
    }
    return part === 'h' ? { min: 0, max: 23, step: 1 } : { min: 0, max: 59, step: 1 };
}

function __dtwValue(inp, part) {
    const p = __dtwParse(inp) || __dtwToday();
    return p[part];
}

// 写值：保留原输入的字符串格式（date / time / datetime-local），并派发 input/change
function __dtwWrite(inp, part, v) {
    const p = __dtwParse(inp) || __dtwToday();
    p[part] = v;
    if (p.y && p.m) p.d = Math.min(p.d, __dtwDaysInMonth(p.y, p.m));
    const dateStr = p.y + '-' + __DTW_PAD2(p.m) + '-' + __DTW_PAD2(p.d);
    if (inp.type === 'date') inp.value = dateStr;
    else if (inp.type === 'time') inp.value = __DTW_PAD2(p.h) + ':' + __DTW_PAD2(p.mi);
    else inp.value = dateStr + 'T' + __DTW_PAD2(p.h) + ':' + __DTW_PAD2(p.mi);
    __dtwPaint(inp);
    try { inp.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* 忽略 */ }
    try { inp.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* 忽略 */ }
}

function __dtwPaint(inp) {
    const wrap = inp && inp.__dtwWrap;
    if (!wrap) return;
    const p = __dtwParse(inp);
    wrap.querySelectorAll('.sdp-num').forEach((num) => {
        const field = num.closest('.sdp-field');
        const cfg = field && __DTW_SCENES[field.dataset.sdpScene];
        if (!cfg) return;
        const part = (cfg.kind === 'time') ? (num.dataset.sdpUnit === 'h' ? 'h' : 'mi') : cfg.part;
        const text = p ? (part === 'y' ? String(p.y) : __DTW_PAD2(p[part])) : '—';
        if (num.textContent !== text) num.textContent = text;
        num.classList.toggle('sdp-empty', text === '—');
    });
}

const __DTW_CTX = {
    spec(mode, scene, unit) {
        const cfg = __DTW_SCENES[scene];
        const inp = cfg && document.getElementById(cfg.id);
        if (!inp) return { min: 0, max: 0, step: 1 };
        if (cfg.kind === 'time') return __dtwSpec(inp, unit === 'h' ? 'h' : 'mi');
        return __dtwSpec(inp, cfg.part);
    },
    value(mode, scene, unit) {
        const cfg = __DTW_SCENES[scene];
        const inp = cfg && document.getElementById(cfg.id);
        if (!inp) return 0;
        if (cfg.kind === 'time') return __dtwValue(inp, unit === 'h' ? 'h' : 'mi');
        return __dtwValue(inp, cfg.part);
    },
    write(mode, scene, unit, v) {
        const cfg = __DTW_SCENES[scene];
        const inp = cfg && document.getElementById(cfg.id);
        if (!inp) return;
        if (cfg.kind === 'time') __dtwWrite(inp, unit === 'h' ? 'h' : 'mi', v);
        else __dtwWrite(inp, cfg.part, v);
    },
    paint() { /* 写入时已就地刷新 */ },
    // [v9.45.x] 点按入口：数字菜单；按 dt-wheel 的年 / 月 / 日 / 时 / 分命名
    tapPick(mode, scene, unit) {
        const cfg = __DTW_SCENES[scene];
        if (!cfg || cfg.kind === 'time') return { label: unit === 'h' ? '小时' : '分钟' };
        return { label: cfg.part === 'y' ? '年' : (cfg.part === 'm' ? '月' : '日') };
    }
};

function __dtwFieldEl(id, part, ariaLabel, unitText) {
    const scene = 'dtw_' + id + '_' + part;
    __DTW_SCENES[scene] = { id: id, kind: 'date', part: part };
    const field = document.createElement('div');
    field.className = 'sdp-field dtw-field' + (part === 'y' ? ' dtw-field-year' : '');
    field.dataset.sdpScene = scene;
    field.dataset.sdpMode = 'time';
    const box = document.createElement('span');
    box.className = 'sdp-box';
    const num = document.createElement('span');
    num.className = 'sdp-num';
    num.dataset.sdpUnit = 'h';
    num.setAttribute('role', 'button');
    num.setAttribute('tabindex', '0');
    num.setAttribute('aria-label', ariaLabel);
    box.appendChild(num);
    field.appendChild(box);
    if (unitText) {
        const u = document.createElement('span');
        u.className = 'dtw-unit';
        u.textContent = unitText;
        field.appendChild(u);
    }
    return field;
}

function __dtwTimeFieldEl(id, ariaH, ariaM) {
    const scene = 'dtw_' + id + '_t';
    __DTW_SCENES[scene] = { id: id, kind: 'time', part: null };
    const field = document.createElement('div');
    field.className = 'sdp-field dtw-field';
    field.dataset.sdpScene = scene;
    field.dataset.sdpMode = 'time';
    const makeBox = (unit, ariaLabel) => {
        const box = document.createElement('span');
        box.className = 'sdp-box';
        const num = document.createElement('span');
        num.className = 'sdp-num';
        num.dataset.sdpUnit = unit;
        num.setAttribute('role', 'button');
        num.setAttribute('tabindex', '0');
        num.setAttribute('aria-label', ariaLabel);
        box.appendChild(num);
        return box;
    };
    const sep = document.createElement('span');
    sep.className = 'sleep-alarm-sep';
    sep.textContent = ':';
    field.appendChild(makeBox('h', ariaH));
    field.appendChild(sep);
    field.appendChild(makeBox('m', ariaM));
    return field;
}

function __dtwMount(inp, opts) {
    if (!inp || inp.dataset.dtwReady === '1') return;
    const type = inp.type;
    if (type !== 'date' && type !== 'time' && type !== 'datetime-local') return;
    let id = inp.id;
    if (!id) { id = '__dtw_' + (++__DTW_SEQ); inp.id = id; }
    const compact = !!(opts && opts.compact);
    const label = inp.getAttribute('aria-label') || inp.id;

    const wrap = document.createElement('div');
    wrap.className = 'dtw-wheel' + (compact ? ' dtw-compact' : '');

    if (type === 'date' || type === 'datetime-local') {
        const row = document.createElement('div');
        row.className = 'dtw-date';
        row.appendChild(__dtwFieldEl(id, 'y', label + ' 年，长按选择', '年'));
        row.appendChild(__dtwFieldEl(id, 'm', label + ' 月，长按选择', '月'));
        row.appendChild(__dtwFieldEl(id, 'd', label + ' 日，长按选择', '日'));
        wrap.appendChild(row);
    }
    if (type === 'time' || type === 'datetime-local') {
        const row = document.createElement('div');
        row.className = 'dtw-time';
        row.appendChild(__dtwTimeFieldEl(id, label + ' 小时，长按选择', label + ' 分钟，长按选择'));
        wrap.appendChild(row);
    }

    if (inp.parentNode) inp.parentNode.insertBefore(wrap, inp.nextSibling);
    inp.hidden = true;
    inp.setAttribute('aria-hidden', 'true');
    inp.dataset.dtwReady = '1';
    inp.__dtwWrap = wrap;
    __sdpBindDigits(wrap, __DTW_CTX);
    __dtwPaint(inp);
}

// 值被程序改写后刷新滚轮显示（弹窗打开、设置回填等时机调用）
function __dtwRefresh(id) {
    const inp = document.getElementById(id);
    if (inp && inp.__dtwWrap) __dtwPaint(inp);
}

// 扫描并替换所有原生日期 / 时刻输入（可传入动态创建的弹窗根节点）
function __dtwEnhanceAll(root) {
    const scope = root || document;
    if (!scope.querySelectorAll) return;
    scope.querySelectorAll('input[type="date"], input[type="time"], input[type="datetime-local"]').forEach((inp) => {
        if (inp.hasAttribute('hidden')) return;
        if (inp.dataset.dtwReady === '1') return;
        __dtwMount(inp, { compact: inp.dataset.dtwSize === 'compact' });
    });
}
