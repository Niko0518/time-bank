// [v7.21.1] 已删除: highlightIncompleteHabits 函数

// ========== [v9.28.0-perf] 时间戳预解析工具 ==========
// 懒注入 _ts（毫秒时间戳），首次访问时计算并缓存，后续 O(1)
// _ts 是派生字段，不参与云端同步、不参与导出
function getTs(t) {
    return t._ts || (t._ts = new Date(t.timestamp).getTime());
}
// 批量确保 _ts 已注入（用于数据加载后一次性预热，避免首次查询时 5000 次懒计算）
function ensureAllTs(arr) {
    for (let i = 0, len = arr.length; i < len; i++) {
        const t = arr[i];
        if (!t._ts) t._ts = new Date(t.timestamp).getTime();
    }
}

// --- Data Handling ---
// [v6.6.0] 修改为支持云端同步
// [v7.9.8] 修复：timestamp 格式统一为 ISO 字符串
// [v7.30.1] 改为 fire-and-forget：云端同步不阻塞主线程
// [v7.30.8-fix] 修复：添加交易后重新计算余额
// [v7.32.0-fix] 返回 Promise，允许调用方等待云端同步完成
// [v7.36.5-perf] 性能优化：采用增量更新替代全量重算
function addTransaction(transaction) {
    if (typeof transaction.timestamp === 'number') {
        transaction.timestamp = new Date(transaction.timestamp).toISOString();
    } else {
        transaction.timestamp = transaction.timestamp || new Date().toISOString();
    }
    transaction.id = transaction.id || (Date.now().toString() + Math.random().toString(36).substr(2, 9));
    transaction.isStreakAdvancement = transaction.isStreakAdvancement || false;
    // [v9.17.5] 注入 deviceId：标记"该交易由哪台设备产生"，用于自动检测按设备比对 recordedMinutes。
    // 修复 PWA 端手动计时后被手机端 UsageStats=0 误判为"多记 50 分钟"→ 触发 correction 返还。
    // 已存在的老交易（deviceId 缺失）→ getTaskRecordedTimeForDateIncludeAuto 视为"本机"，保留旧行为。
    if (!transaction.deviceId) {
        try { transaction.deviceId = (typeof currentDeviceId !== 'undefined' && currentDeviceId) ? currentDeviceId : 'local'; } catch (e) {}
    }
    // [v9.28.0-perf] 注入 _ts 派生字段，后续排序/过滤不再重复 new Date()
    transaction._ts = new Date(transaction.timestamp).getTime();

    // ===== [导出格式 v2] 语义字段注入：让新数据天生带可信度标记 =====
    // 字段含义与硬规则见 assets/www/data-dictionary.md 第 3-5 节。
    // 原则：调用方显式传入的值优先；未传入则按记录类型推导默认值（与历史数据回填规则一致）。
    // 关键：createdAt 记录**真实写入时刻**，不再依赖"从 id 前 13 位猜测"。
    try {
        const _sd = transaction.sleepData;
        const _isSys = transaction.isSystem === true;
        let _defEntry, _defSource, _defPrec, _defOccurred;
        if (_sd && _sd.startTime) {
            _defEntry  = 'auto';                                  // 睡眠记录由结算流程自动生成
            _defSource = _sd.manualEntry ? 'user' : 'live';       // 时刻来源：手工录入 / 点击入睡
            _defPrec   = 'exact';
            _defOccurred = new Date(Number(_sd.startTime)).toISOString();
        } else if (_isSys) {
            // 系统整日累计类（利息 / 屏幕时间等）：timestamp 为当日占位值（如 23:00）→ 时刻未知
            _defEntry  = 'auto'; _defSource = 'auto'; _defPrec = 'date';
            _defOccurred = null;
        } else {
            _defEntry  = 'live'; _defSource = 'live'; _defPrec = 'exact';
            _defOccurred = transaction.timestamp;
        }
        transaction.createdAt     = transaction.createdAt || new Date().toISOString();
        transaction.entryMode     = transaction.entryMode || _defEntry;
        transaction.timeSource    = transaction.timeSource || _defSource;
        transaction.timePrecision = transaction.timePrecision || _defPrec;
        transaction.occurredAt    = (transaction.occurredAt !== undefined) ? transaction.occurredAt : _defOccurred;
        // 归属日（只到日，本地时区）：走唯一实现 —— 睡眠记录按「醒来日」，其余 = occurredAt ?? timestamp
        if (!transaction.businessDate) {
            const _tt = resolveTransactionTime(transaction);
            const _basisMs = (_tt && Number.isFinite(_tt.dateBasisMs)) ? _tt.dateBasisMs : NaN;
            const _bd = new Date(Number.isFinite(_basisMs) ? _basisMs : (transaction.occurredAt || transaction.timestamp));
            if (!isNaN(_bd.getTime())) {
                transaction.businessDate = _bd.getFullYear() + '-' +
                    String(_bd.getMonth() + 1).padStart(2, '0') + '-' +
                    String(_bd.getDate()).padStart(2, '0');
            }
        }
        // 任务/分类快照（任务改名或删除后仍可追溯）
        if (!transaction.taskNameAtTime) transaction.taskNameAtTime = transaction.taskName || null;
        if (!transaction.categoryAtTime) {
            let _cat = transaction.category;
            if (!_cat && transaction.taskId && typeof tasks !== 'undefined' && tasks) {
                const _t = tasks.find(x => x.id === transaction.taskId);
                if (_t) _cat = _t.category;
            }
            transaction.categoryAtTime = _cat || null;
        }
        if (!transaction.taskType) transaction.taskType = _isSys ? 'system' : 'user';
        if (transaction.sourceDeviceLabel === undefined) {
            transaction.sourceDeviceLabel = (transaction.taskName && transaction.taskName.indexOf(' · ') > -1)
                ? (transaction.taskName.split(' · ')[1] || null) : null;
        }
        // 原始量：连续类任务已有 rawSeconds，直接作为不含倍率的原始量
        if (transaction.quantitySeconds === undefined && typeof transaction.rawSeconds === 'number') {
            transaction.quantitySeconds = transaction.rawSeconds;
        }
        // 原始量来源：系统计时 → timer；无时长概念 → null（补录/系统推算由调用方显式指定）
        if (transaction.durationSource === undefined) {
            transaction.durationSource = (typeof transaction.rawSeconds === 'number') ? 'timer' : null;
        }
    } catch (e) {
        console.warn('[addTransaction] 语义字段注入异常（不影响写入）:', e);
    }
    transactions.unshift(transaction);
    transactions.sort((a, b) => getTs(b) - getTs(a));
    markTransactionsDirty(); // [v9.28.0-perf] 置脏缓存

    // [v10.0.0] 若写入的是睡眠交易，清除睡眠历史缓存（确保 getSleepHistory 从最新 transactions 过滤）
    if (transaction.sleepData && typeof clearSleepHistoryCache === 'function') {
        clearSleepHistoryCache();
    }

    // [v7.37.0] 更新交易索引
    if (typeof addToTransactionIndex === 'function') {
        addToTransactionIndex(transaction);
    }

    // [v7.36.5-perf] 增量更新余额（dailyChanges 由云端 tb_daily 推送，删除本地写入）
    const amt = transaction.amount || 0;
    if (transaction.type === 'earn') {
        currentBalance += amt;
    } else {
        currentBalance -= amt;
    }
    // [导出格式 v2] 记录该笔入账后的余额，供外部校验流水完整性（期初 + 区间净额 = 期末）
    transaction.balanceAfter = currentBalance;

    // [v7.30.1] 云端同步改为 fire-and-forget，不阻塞 UI
    // [v7.32.0-fix] 返回 Promise，允许调用方等待
    if (isLoggedIn()) {
        const syncPromise = DAL.addTransaction(transaction).catch(err => {
            console.error('[addTransaction] ❌ 云端同步失败:', err.code, err.message);
            throw err; // [v7.32.0-fix] 抛出错误让调用方处理
        });
        // [v7.32.0-fix] 添加默认错误处理，防止未处理的 Promise 拒绝
        syncPromise.catch(() => {});
        return syncPromise;
    }
    // [v9.15.0] 交易写入后刷新推荐缓存（transactions[]、currentBalance 已更新）
    try { if (typeof recomputeRecommendations === 'function') recomputeRecommendations(); } catch (e) {}
    return Promise.resolve(); // [v7.32.0-fix] 未登录时返回 resolved Promise
}
// [v9.1.0] dailyChanges 完全由云端 tb_daily 推送，删除本地 updateDailyChanges / recalculateDailyStats
// 旧函数 updateDailyChanges（49-53 行）和 recalculateDailyStats（56-77 行）已废弃，禁止使用
// 任何 dailyChanges 写入必须通过云端 mutation（addTransaction / updateTransaction / deleteTransaction）

// --- Reports Tab ---
// [v9.0.10 完善] 用 __safeBindAll 替代裸 getElementById().addEventListener
// 避免 id 缺失时抛 TypeError
function setupReportEventListeners() {
    __safeBindAll([
        { id: 'heatmapPrevMonth', event: 'click', handler: () => navigateHeatmap(-1), critical: true },
        { id: 'heatmapNextMonth', event: 'click', handler: () => navigateHeatmap(1), critical: true }
    ]);
}
// [v9.28.0-perf] 记录上次渲染的 dataVersion，跳过数据未变更时的冗余全量重绘
let _lastRenderedVersion = -1;
let _reportsPhase2Pending = false; // [v9.28.0-perf] 渐进式渲染：第二阶段是否已排队
function updateAllReports(force = false) {
    // [v9.28.0-perf] 数据未变更时跳过全量重绘（如 switchTab 反复切入报告页）
    if (!force && _lastRenderedVersion === dataVersion) {
        console.debug(`[perf] updateAllReports: skipped (dataVersion=${dataVersion} unchanged)`);
        return;
    }
    _lastRenderedVersion = dataVersion;
    // [v9.28.0-perf] 渐进式渲染：首屏卡片（热力图+时间概览）立即上屏，
    // 其余卡片延迟到下一帧，避免单帧阻塞 100-200ms 造成"首次卡顿"
    const _t0 = performance.now();
    updateActivityHeatmap();
    updateAnalysisDashboard();
    const _phase1 = performance.now() - _t0;
    // 第二阶段：剩余卡片 + masonry（rAF 延迟，让首屏先绘制）
    if (!_reportsPhase2Pending) {
        _reportsPhase2Pending = true;
        requestAnimationFrame(() => {
            _reportsPhase2Pending = false;
            const _t1 = performance.now();
            updateChartAnalysis();
            updateDetailedDataTable();
            updateTrendChart();
            // [v9.26.0] 近7天余额独立卡片
            if (typeof updateBalanceTrendCard === 'function') updateBalanceTrendCard();
            // [v9.13.0] 报告内容更新后重新计算 masonry 布局
            if (typeof applyMasonryLayout === 'function') applyMasonryLayout('reportTab');
            const _phase2 = performance.now() - _t1;
            console.debug(`[perf] updateAllReports: phase1=${_phase1.toFixed(1)}ms phase2=${_phase2.toFixed(1)}ms (dataVersion=${dataVersion})`);
        });
    }
    if (_phase1 > 50) console.warn(`[perf] updateAllReports phase1: ${_phase1.toFixed(1)}ms (dataVersion=${dataVersion})`);
}

function normalizeDeletedTaskCategoryMap(rawMap) {
    const normalized = {};
    if (!rawMap || typeof rawMap !== 'object') return normalized;
    Object.entries(rawMap).forEach(([taskId, entry]) => {
        if (!taskId || !entry || typeof entry !== 'object') return;
        const category = typeof entry.category === 'string' ? entry.category.trim() : '';
        if (!category) return;
        normalized[String(taskId)] = {
            category,
            taskName: typeof entry.taskName === 'string' ? entry.taskName : '',
            taskType: typeof entry.taskType === 'string' ? entry.taskType : '',
            deletedAt: entry.deletedAt || null
        };
    });
    return normalized;
}

function getDeletedTaskCategoryFromMap(taskId, taskName = '') {
    if (taskId) {
        const hit = deletedTaskCategoryMap[String(taskId)];
        if (hit && hit.category) return hit.category;
    }
    if (taskName) {
        const name = String(taskName).trim();
        if (name) {
            const hitByName = Object.values(deletedTaskCategoryMap).find(entry => entry && entry.taskName === name && entry.category);
            if (hitByName) return hitByName.category;
        }
    }
    return null;
}

function rememberDeletedTaskCategory(task) {
    if (!task || !task.id) return;
    const taskId = String(task.id);
    const fallbackCategory = getDeletedTaskCategoryFromMap(taskId, task.name) || task.category || null;
    if (!fallbackCategory) return;

    const previous = deletedTaskCategoryMap[taskId] || {};
    deletedTaskCategoryMap[taskId] = {
        category: fallbackCategory,
        taskName: task.name || previous.taskName || '',
        taskType: task.type || previous.taskType || '',
        deletedAt: new Date().toISOString()
    };

    if (isLoggedIn()) {
        // [v9.37.2] 去掉 _.set() 命令包装：否则云端存的是 {fieldName,operands,operator}，
        // normalizeDeletedTaskCategoryMap() 读回来的 map 是空的 → 已删任务的分类映射丢失
        DAL.saveProfile({ deletedTaskCategoryMap: deletedTaskCategoryMap }).catch(err => {
            console.error('[rememberDeletedTaskCategory] 云端同步失败:', err.message || err);
        });
    }
}

// [v5.2.0] 获取 transaction 的分类（支持系统任务）
// [v5.10.0] 支持屏幕时间的自定义分类
function getTransactionCategory(t) {
    // 系统任务处理
    if (t.isSystem) {
        // [v7.9.3] 屏幕时间：始终使用当前设置的分类（强制覆盖记录中的分类）
        if (t.systemType === 'screen-time' || t.taskName === '屏幕时间管理') {
            if (t.type === 'earn' && screenTimeSettings.earnCategory) {
                return screenTimeSettings.earnCategory;
            }
            if (t.type === 'spend' && screenTimeSettings.spendCategory) {
                return screenTimeSettings.spendCategory;
            }
            // [v7.16.1] 默认分类改为“屏幕”
            return SCREEN_TIME_CATEGORY;
        }
        // [v7.9.3] 睡眠时间：始终使用当前设置的分类（强制覆盖记录中的分类）
        // [v7.9.7] 兼容历史数据（带图标任务名）
        if (t.sleepData || t.taskName === '睡眠时间管理' || t.taskName === '😴 睡眠时间管理' || t.taskName === '小睡' || t.taskName === '💤 小睡') {
            if (t.type === 'earn' && sleepSettings.earnCategory) {
                return sleepSettings.earnCategory;
            }
            if (t.type === 'spend' && sleepSettings.spendCategory) {
                return sleepSettings.spendCategory;
            }
            // [v7.16.1] 默认分类改为“睡眠”
            return SLEEP_CATEGORY;
        }
        // [v7.16.1] 利息交易默认分类“利息”
        // [v7.30.5] 删除 interest-adjust 判断（利息重算机制已移除）
        if (t.systemType === 'interest') {
            return INTEREST_CATEGORY;
        }
        return SYSTEM_CATEGORY;
    }
    // 普通任务从 tasks 数组查找
    const task = tasks.find(tsk => tsk.id === t.taskId);
    if (task && task.category) return task.category;
    if (t.category) return t.category;
    const mappedCategory = getDeletedTaskCategoryFromMap(t.taskId, t.taskName);
    return mappedCategory || '未知';
}

// [v9.13.0] 判断某分类是否为“天然双向”分类：屏幕/睡眠自定义分类，或同时存在获得/消费任务
function isBidirectionalCategory(category) {
    if (!category) return false;
    if (category === SCREEN_TIME_CATEGORY || category === SLEEP_CATEGORY) return true;
    if (typeof screenTimeSettings !== 'undefined' && screenTimeSettings) {
        if (category === screenTimeSettings.earnCategory || category === screenTimeSettings.spendCategory) return true;
    }
    if (typeof sleepSettings !== 'undefined' && sleepSettings) {
        if (category === sleepSettings.earnCategory || category === sleepSettings.spendCategory) return true;
    }
    let hasEarn = false, hasSpend = false;
    if (Array.isArray(tasks)) {
        tasks.forEach(task => {
            if (task.category === category) {
                if (task.type === 'earn') hasEarn = true;
                if (task.type === 'spend') hasSpend = true;
            }
        });
    }
    return hasEarn && hasSpend;
}

// [v5.2.0] 安全获取分类颜色（支持系统分类）
// [v7.16.1] 系统子分类动态选色，避开用户已选颜色
function getCategoryColorSafe(category) {
    if (category === SYSTEM_CATEGORY) return SYSTEM_CATEGORY_COLOR;
    if (category === INTEREST_CATEGORY) return INTEREST_CATEGORY_COLOR;
    if (category === SCREEN_TIME_CATEGORY) {
        const used = new Set(categoryColors.values());
        return SCREEN_TIME_COLORS.find(c => !used.has(c)) || SCREEN_TIME_COLORS[0];
    }
    if (category === SLEEP_CATEGORY) return SLEEP_CATEGORY_COLOR;
    return categoryColors.get(category) || '#888';
}

// [v9.28.0-perf] getFilteredTransactions 函数级缓存
// [v9.29.3-perf] 升级为多键 Map 缓存：dataVersion 变化时整体失效，同周期同排序的多个调用方共享命中（原单槽缓存会被不同周期的卡片互相覆盖）
const _filteredTxCache = { version: '', map: new Map() };
function getFilteredTransactions(period, sortBy = 'desc') {
    if (_filteredTxCache.version !== dataVersion) {
        _filteredTxCache.version = dataVersion;
        _filteredTxCache.map.clear();
    }
    const cacheKey = period + '|' + sortBy;
    if (_filteredTxCache.map.has(cacheKey)) {
        return _filteredTxCache.map.get(cacheKey);
    }
    const result = _computeFilteredTransactions(period, sortBy);
    _filteredTxCache.map.set(cacheKey, result);
    return result;
}
function _computeFilteredTransactions(period, sortBy = 'desc') {
    let filtered = transactions.filter(t => !t.undone);
    if (period !== 'all') {
        // [v9.19.0] 使用上海时区自然日边界：startDate = 上海「N 天前」的 00:00
        // 含义：从上海 N 天前的 00:00 起，到当前时刻为止的所有交易
        // 这样窗口内恰好包含 N 个自然日（N-1 天前 ~ 今天）
        // 例：今天 7-14，days=7 → startDate = 上海 7-07 00:00 → 覆盖 7-07 ~ 7-14 共 8 天 → 调整为 days-1 = 6 → startDate = 7-08 00:00 → 覆盖 7-08 ~ 7-14 共 7 天
        let days;
        if (period === '1d') days = 1;
        else if (period === '3d') days = 3;
        else if (period === '7d') days = 7;
        else if (period === '30d') days = 30;
        // [v9.28.0-perf] 预计算截止毫秒数，避免循环内重复 new Date()
        const startMs = getShanghaiStartOfDayNDaysAgo(days - 1).getTime();
        filtered = filtered.filter(t => getTs(t) >= startMs);
    }
    // [v9.28.0-perf] 排序用缓存的 _ts 数值比较，消除 O(N log N) 次 Date 对象分配
    filtered.sort((a, b) => (sortBy === 'asc' ? getTs(a) - getTs(b) : getTs(b) - getTs(a)));
    return filtered;
}

// [v5.8.0] 格式化时间为 HH:MM
// [v9.43.2] 时间点统一口径：24 小时制 `HH:MM`（两位补零）；时长仍用「小时/分钟」
function formatTimeHM(date) {
    const d = new Date(date);
    return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
}

// [v5.8.0] 从交易描述中提取真实时长（倍率换算前）
function extractRealDurationFromTransaction(t, task) {
    // 尝试从 description 中解析 "(时长 × 倍率)" 格式
    if (t.description) {
        const match = t.description.match(/\(([^)]+)\s*×\s*[\d.]+\)/);
        if (match) {
            const realSeconds = parseDurationTextToSeconds(match[1]);
            if (realSeconds > 0) return realSeconds;
        }
    }
    
    // 如果解析失败，尝试通过任务倍率反推
    if (task && task.multiplier && task.multiplier > 0) {
        // 连续类任务：amount = 真实时长 × 倍率
        if (['continuous', 'continuous_redeem'].includes(task.type)) {
            return Math.abs(t.amount) / task.multiplier;
        }
    }
    
    // 其他情况（奖励任务、即时消费等）：amount 就是真实时长
    return Math.abs(t.amount);
}

// [v9.41.2] 持续类任务「显著暂停」阈值（10 分钟）：时间流图与每日详情第三行共用
// 小于该阈值的暂停不切段（视为同一段内的小停顿）
const SIGNIFICANT_PAUSE_THRESHOLD_MS = 10 * 60 * 1000;

// [v9.41.2] 按「显著暂停」把 [startMs, endMs] 切成多段 —— 全库唯一实现
// 调用方：① 时间流图 getMultiDayFlowSlots ② 每日详情第三行 getContinuousTaskSegments
// 返回 { segments: [{ startMs, endMs }], pauses: [{ startMs, endMs, raw }] }
// 规则与原时间流图一致：只认有 pauseEnd 且时长 >= 阈值的暂停；重叠/逆序暂停会被吸收。
function splitBySignificantPauses(startMs, endMs, pauseHistory, thresholdMs = SIGNIFICANT_PAUSE_THRESHOLD_MS) {
    const pauses = (Array.isArray(pauseHistory) ? pauseHistory : [])
        .map(p => ({
            startMs: new Date(p && p.pauseStart).getTime(),
            endMs: (p && p.pauseEnd) ? new Date(p.pauseEnd).getTime() : NaN,
            raw: p
        }))
        .filter(p => Number.isFinite(p.startMs) && Number.isFinite(p.endMs)
            && p.endMs > p.startMs && (p.endMs - p.startMs) >= thresholdMs)
        .sort((a, b) => a.startMs - b.startMs);

    const segments = [];
    let cursor = startMs;
    pauses.forEach(p => {
        if (p.startMs > cursor) segments.push({ startMs: cursor, endMs: p.startMs });
        cursor = Math.max(cursor, p.endMs);
    });
    if (cursor < endMs) segments.push({ startMs: cursor, endMs: endMs });
    return { segments, pauses };
}

// [v9.41.2] 持续类任务的起止分段（每日详情第三行展示用）
// 返回 [{ startMs, endMs }, ...]；非持续类 / 时刻不可信 / 时长无法确定 → null（调用方沿用原单一时刻展示）
// 起点推算时把**全部暂停**（含短暂停）加回，保证整体区间真实；随后按显著暂停切段。
function getContinuousTaskSegments(t, task) {
    if (!t || !task) return null;
    if (!['continuous', 'continuous_redeem'].includes(task.type)) return null;
    const anchorMs = getReliableOccurredMs(t, task);
    if (anchorMs === null) return null;

    // 活跃时长（不含倍率/奖励）：优先写入端持久化的原始量，其次描述里的「时长 × 倍率」
    let activeSeconds = NaN;
    if (typeof t.quantitySeconds === 'number' && t.quantitySeconds > 0) activeSeconds = t.quantitySeconds;
    else if (typeof t.rawSeconds === 'number' && t.rawSeconds > 0) activeSeconds = t.rawSeconds;
    if (!Number.isFinite(activeSeconds)) activeSeconds = extractRealDurationFromTransaction(t, task);
    if (!Number.isFinite(activeSeconds) || activeSeconds <= 0) return null;

    // 补录且用户填了时刻 → occurredAt 是**开始**，结束 = 开始 + 活跃时长（补录无暂停）
    if (t.entryMode === 'backfill' && t.timeSource === 'user') {
        return [{ startMs: anchorMs, endMs: anchorMs + activeSeconds * 1000 }];
    }

    // 其余（实时计时 / 补录今天）→ occurredAt 是**结束**，起点 = 结束 − 活跃时长 − 全部暂停时长
    const endMs = anchorMs;
    let pauseMs = 0;
    (Array.isArray(t.pauseHistory) ? t.pauseHistory : []).forEach(p => {
        const ps = new Date(p && p.pauseStart).getTime();
        if (!Number.isFinite(ps)) return;
        // 最后一笔暂停可能尚无 pauseEnd（结束任务时仍在暂停中）→ 以结束时刻收口
        const pe = (p && p.pauseEnd) ? new Date(p.pauseEnd).getTime() : endMs;
        if (Number.isFinite(pe) && pe > ps) pauseMs += pe - ps;
    });
    const startMs = endMs - activeSeconds * 1000 - pauseMs;

    const { segments } = splitBySignificantPauses(startMs, endMs, t.pauseHistory);
    return segments.length ? segments : [{ startMs: startMs, endMs: endMs }];
}

// [v9.38.0] 解析「老格式」睡眠记录描述里的入睡／醒来时刻
// 背景：2026-01 ~ 2026-07 的睡眠记录没有结构化 sleepData，时刻**只写在 description 里**，例如：
//   😴 夜间睡眠: 02:05~10:17 8小时12分钟      💤 日间小睡: 13:00~13:40 40分钟
// 返回 { startMs, endMs }；无法解析时返回 null。
// 归属日：以入账时刻（timestamp）所在日为基础；若入睡钟点晚于醒来钟点（跨零点），入睡归**前一天**。
function parseLegacySleepRange(t) {
    if (!t) return null;
    const text = String(t.description || '') + ' ' + String(t.note || '');
    if (!/睡眠|小睡|午睡/.test(text)) return null;                      // 仅限睡眠类，避免误伤普通任务
    // [v9.44.0] 兼容两种时刻写法：旧「02:05~10:17」与新「2点05分~10点17分」
    const m = text.match(/(\d{1,2})(?::(\d{2})|点(\d{1,2})分?)\s*[~～\-—－至到]\s*(\d{1,2})(?::(\d{2})|点(\d{1,2})分?)/);
    if (!m) return null;
    const sh = +m[1], sm = (m[2] != null) ? +m[2] : (+m[3] || 0);
    const eh = +m[4], em = (m[5] != null) ? +m[5] : (+m[6] || 0);
    if (sh > 23 || eh > 23 || sm > 59 || em > 59) return null;
    const tsMs = t.timestamp ? new Date(t.timestamp).getTime() : NaN;
    if (!Number.isFinite(tsMs)) return null;
    const base = new Date(tsMs);
    const startMin = sh * 60 + sm, endMin = eh * 60 + em;
    const start = new Date(base.getFullYear(), base.getMonth(), base.getDate(), sh, sm, 0, 0);
    if (startMin > endMin) start.setDate(start.getDate() - 1);          // 跨零点 → 入睡在前一天
    const startMs = start.getTime();
    if (!Number.isFinite(startMs)) return null;
    // 醒来时刻 = 入睡 + 区间长度（区间长度用 24h 取模，天然处理跨零点）
    let span = (endMin - startMin + 1440) % 1440;
    if (span <= 0) span += 1440;
    return { startMs: startMs, endMs: startMs + span * 60000 };
}

// [v9.41.2] 睡眠记录（夜间睡眠 / 小睡）的起止时刻：优先结构化 sleepData，老格式回退描述解析
function getSleepRecordTimeRange(t) {
    if (!t) return null;
    const sd = t.sleepData;
    if (sd) {
        const s = Number(sd.startTime);
        const e = Number(sd.wakeTime);
        if (Number.isFinite(s) && Number.isFinite(e) && e > s) return { startMs: s, endMs: e };
    }
    return parseLegacySleepRange(t);
}

// ==================== [v9.41.0] 睡眠记录「参考轨」判定（全库唯一实现） ====================
// 模型：一夜最多两条睡眠记录，二者【平级并存、互为参考】：
//   记录睡眠（用户给的时刻；sleepData 无 source）
//   实际睡眠（设备给的时刻；sleepData.source === 'device'）
// 其中只有一条"计奖"（参与奖惩结算与统计），另一条是"参考轨"。
// 哪条计奖 = 用户设置 sleepSettings.sleepRewardBasis（'record' 默认 / 'actual'）；
// 依据那条不存在时回退用另一条。统一由 settleNightSleepReward() 在该夜记录变动后归位（幂等）。
// 标记：参考轨那条 sleepData.isReference === true 且 amount = 0；计奖那条无此标记（或为 false）。
// 判定入口只有这一处，其余地方一律调用 isSleepReferenceTx()，禁止各自复制条件。
function isSleepReferenceTx(t) {
    return !!(t && t.sleepData && t.sleepData.isReference === true);
}

// ==================== [v9.38.0] 交易「时间语义」——全库唯一判定实现 ====================
// 这是**唯一**一处回答「一条记录的时刻可不可信、发生时刻是多少」的地方。
// 所有消费方都必须调用它，**禁止各自复制规则**：
//   ① 导出增强 enrichTransactionForExport（app-auth.js）
//   ② 界面展示 formatRecordTime / formatRecordTimeHM（本文件）
//   ③ 时间流图 getReliableOccurredMs / resolveFlowAnchor（本文件）
// 规则说明见 assets/www/data-dictionary.md 第 4-5 节。**改判定规则只改这里。**
//
// 判定顺序（与改造前的导出侧逐字一致）：
//   0. 写入端已记录的语义字段（v9.38.0 起的新记录）优先，缺失项才用推导值兜底
//   1. 睡眠记录（sleepData.startTime）→ auto /（manualEntry ? user : live）/ exact
//   2. 补录 + timestamp 恰为 12:00:00.000 + 创建滞后 > 30 分钟 → 事后补录，时刻不可信
//   3. 系统整日累计类（利息 / 屏幕时间 / 自动补录 / 自动修正等 isSystem）→ 时刻不可信
//   4. 其余补录 → occurredAt = timestamp，minute 级
//   5. 其余（正常实时记录）→ occurredAt = timestamp，exact 级
function resolveTransactionTime(t, task) {
    if (!t) return null;

    const desc = t.description || '';
    const isBackfill = /^补录[:：]/.test(desc);
    const isAutoKind = /^自动补录[:：]/.test(desc) || /^自动修正[:：]/.test(desc);
    const tsMs = t.timestamp ? new Date(t.timestamp).getTime() : NaN;
    const hasTs = Number.isFinite(tsMs);

    // 创建时刻（判断补录是否"事后补记"用）：优先字段，历史数据从 id 前 13 位（epoch 毫秒）还原
    let createdAt = t.createdAt || null;
    if (!createdAt && /^\d{13}/.test(String(t.id || ''))) {
        createdAt = new Date(Number(String(t.id).slice(0, 13))).toISOString();
    }
    const createdMs = createdAt ? new Date(createdAt).getTime() : NaN;
    const lagMin = (Number.isFinite(createdMs) && hasTs) ? (createdMs - tsMs) / 60000 : null;

    // ---- 第一步：推导值（历史数据规则） ----
    let dOccurredAt, dEntryMode, dTimeSource, dTimePrecision;
    const sd = t.sleepData;
    // 老格式睡眠记录：无 sleepData、属系统记录 → 尝试从 description 解析入睡时刻
    // （2026-01 ~ 07 的睡眠记录把时刻只写在文本里，见 parseLegacySleepRange）
    let legacySleep = null;
    if (!sd && t.isSystem === true && !isAutoKind && /睡眠|小睡|午睡/.test(desc)) {
        legacySleep = parseLegacySleepRange(t);
    }
    if (sd && sd.startTime) {
        dOccurredAt = new Date(Number(sd.startTime)).toISOString();
        // [v9.41.0] 设备实测睡眠数据：来源可信度高于"点击入睡"，单独一档 device（见 data-dictionary 第 4 节）
        // 注意：写入端仍显式传 timeSource/entryMode（`t.xxx || dXxx` 中前者优先），此处只是缺失时的兜底
        const _isDeviceSleep = sd.source === 'device';
        dEntryMode = _isDeviceSleep ? 'import' : 'auto';
        dTimeSource = _isDeviceSleep ? 'device' : (sd.manualEntry ? 'user' : 'live');
        dTimePrecision = 'exact';
    } else {
        const d = hasTs ? new Date(tsMs) : null;
        const isNoonPlaceholder = !!d && d.getHours() === 12 && d.getMinutes() === 0 &&
            d.getSeconds() === 0 && d.getMilliseconds() === 0;
        if (isBackfill && isNoonPlaceholder && lagMin !== null && lagMin > 30) {
            dOccurredAt = null; dEntryMode = 'backfill'; dTimeSource = 'estimated'; dTimePrecision = 'date';
        } else if (isAutoKind || t.isSystem === true) {
            dOccurredAt = null; dEntryMode = 'auto'; dTimeSource = 'auto'; dTimePrecision = 'date';
        } else if (isBackfill) {
            dOccurredAt = t.timestamp || null;
            dEntryMode = 'backfill';
            dTimeSource = (lagMin !== null && lagMin <= 30) ? 'live' : 'user';
            dTimePrecision = 'minute';
        } else {
            dOccurredAt = t.timestamp || null;
            dEntryMode = 'live'; dTimeSource = 'live'; dTimePrecision = 'exact';
        }
    }

    // ---- 第二步：写入端语义字段优先（新记录），缺失项用推导值兜底 ----
    // 特例（老格式睡眠记录）：`timePrecision === 'date'` 表示"时刻未知"，它是**旧版本的判定结果**，
    // 而不是用户填写的时间。既然现在能从 description 解析出真实入睡时刻，就把它**升级**为可用，
    // 口径与 sleepData.manualEntry 的睡眠记录一致（auto / user / exact）。
    // 注意：绝不覆盖用户填写的 `user` / `live` / `minute` / `exact`。
    let occurredAt, entryMode, timeSource, timePrecision;
    if (legacySleep && (!t.timePrecision || t.timePrecision === 'date')) {
        occurredAt = new Date(legacySleep.startMs).toISOString();
        entryMode = 'auto';
        timeSource = 'user';
        timePrecision = 'exact';
    } else {
        occurredAt = (t.occurredAt !== undefined) ? t.occurredAt : dOccurredAt;
        entryMode = t.entryMode || dEntryMode;
        timeSource = t.timeSource || dTimeSource;
        timePrecision = t.timePrecision || dTimePrecision;
    }

    // 流图专用：仅当**写入端显式标注**了「计时类补录 + 时刻由用户填写」时，
    // occurredAt 才代表"开始时刻"（结束 = 开始 + 时长）。历史推导的记录不适用
    // （它们的 occurredAt 就是 timestamp 占位值），故必须限定为写入端字段。
    const wroteSemantics = !!(t.timePrecision && t.occurredAt !== undefined);
    const isDurationTask = !!(task && ['continuous', 'continuous_redeem'].includes(task.type));
    const anchorIsStart = wroteSemantics && isDurationTask && entryMode === 'backfill' && timeSource === 'user';

    // ---- 第三步：归属日依据（毫秒）：决定 `businessDate` 落在哪一天 ----
    // 一般记录 = `occurredAt ?? timestamp`；
    // **睡眠记录统一按「醒来日」** —— 一夜算作醒来的那天，更符合直觉。
    // 由此「这一夜」= `businessDate − 1 天`（不必再做"入睡 < 12:00 归前一天"的条件换算）。
    let dateBasisMs = NaN;
    if (sd && sd.wakeTime) {
        const _w = Number(sd.wakeTime);
        if (Number.isFinite(_w)) dateBasisMs = _w;
    }
    if (!Number.isFinite(dateBasisMs) && legacySleep) dateBasisMs = legacySleep.endMs;
    if (!Number.isFinite(dateBasisMs)) {
        const _b = occurredAt || t.timestamp;
        if (_b) dateBasisMs = new Date(_b).getTime();
    }

    return {
        occurredAt: occurredAt,
        entryMode: entryMode,
        timeSource: timeSource,
        timePrecision: timePrecision,
        anchorIsStart: anchorIsStart,
        createdAt: createdAt,
        dateBasisMs: dateBasisMs
    };
}

// 便捷封装：可信发生时刻（毫秒）；null = 时刻不可信（只记得日期）
// [v9.38.1] 语义字段已随数据持久化（一次性迁移完成），读取侧**直接读字段**，不再现场推导。
// 判定规则：occurredAt 为空 / timePrecision === 'date' → 时刻未知（硬规则：绝不回退用 timestamp）。
function getReliableOccurredMs(t, task) {
    if (!t || t.occurredAt === undefined || t.occurredAt === null) return null;
    if (t.timePrecision === undefined || t.timePrecision === 'date') return null;
    const ms = new Date(t.occurredAt).getTime();
    return Number.isFinite(ms) ? ms : null;
}

// 流图锚点：把记录映射为它应该画在哪；返回 null → 不上时间轴
function resolveFlowAnchor(t, task) {
    const ms = getReliableOccurredMs(t, task);
    if (ms === null) return null;
    // 写入端已持久化的判定依据：计时类任务 + 补录 + 时刻由用户填写 → occurredAt 是**开始时刻**
    const isDurationTask = !!(task && ['continuous', 'continuous_redeem'].includes(task.type));
    const anchorIsStart = isDurationTask && t.entryMode === 'backfill' && t.timeSource === 'user';
    return { anchorMs: ms, anchorIsStart: !!anchorIsStart };
}

// [v5.8.0] 多天连续时间流图状态
let multiDayFlowState = {
    currentDate: null,   // 当前显示的日期
    oldestDate: null,    // 最早加载的日期
    newestDate: null,    // 最新加载的日期
    isLoading: false     // 防止重复加载
};

// [v5.8.0] 获取多天时间段数据（不截断跨午夜任务）
function getMultiDayFlowSlots(endDate, days) {
    const slots = [];
    const processedTransactions = new Set(); // 防止重复处理
    
    // 计算日期范围
    const startDate = new Date(endDate);
    startDate.setDate(startDate.getDate() - days + 1);
    startDate.setHours(0, 0, 0, 0);
    const endDateTime = new Date(endDate);
    endDateTime.setHours(23, 59, 59, 999);
    
    // 获取范围内所有交易（包括开始时间可能在范围外的跨天任务）
    // 扩展搜索范围：往前多搜1天以捕获跨午夜任务
    const searchStart = new Date(startDate);
    searchStart.setDate(searchStart.getDate() - 1);
    
    // [v9.28.0-perf] 预计算毫秒边界，避免循环内 5000 次 new Date()
    const searchStartMs = searchStart.getTime();
    const endDateTimeMs = endDateTime.getTime();
    transactions.filter(t => {
        if (t.undone) return false;
        const ts = getTs(t);
        // 交易结束时间在搜索范围内
        return ts >= searchStartMs && ts <= endDateTimeMs;
    }).forEach(t => {
        if (processedTransactions.has(t.id)) return;
        processedTransactions.add(t.id);
        // [v9.41.0] "参考轨"那条睡眠记录不参与时间流图：与同夜计奖那条会重复画块
        if (isSleepReferenceTx(t)) return;
        
        const task = tasks.find(tsk => tsk.id === t.taskId);
        const isSleepRecord = t.sleepData || t.taskName === '睡眠时间管理' || t.taskName === '😴 睡眠时间管理' || t.taskName === '小睡' || t.taskName === '💤 小睡';
        if (!task && !t.isSystem) return;
        if (t.isSystem && !isSleepRecord) return;
        if (t.description && (t.description.startsWith('自动补录:') || t.description.startsWith('自动修正:'))) return;
        
        let endTime;
        let taskStartTime;
        let realDurationSeconds;
        if (isSleepRecord) {
            let sleepStart = t.sleepData?.startTime;
            let sleepEnd = t.sleepData?.wakeTime;
            if (!sleepStart || !sleepEnd) {
                // [v9.38.0] 老格式睡眠记录（无 sleepData）：入睡/醒来时刻从 description 解析
                const legacy = parseLegacySleepRange(t);
                if (legacy) { sleepStart = legacy.startMs; sleepEnd = legacy.endMs; }
            }
            if (!sleepStart || !sleepEnd) return;
            taskStartTime = new Date(sleepStart);
            endTime = new Date(sleepEnd);
            realDurationSeconds = Math.max(0, (endTime.getTime() - taskStartTime.getTime()) / 1000);
        } else {
            // [v9.38.0] 锚点改为「可信发生时刻」：精确补录按 occurredAt 定位；时刻不可信则不画
            realDurationSeconds = extractRealDurationFromTransaction(t, task);
            const anchor = resolveFlowAnchor(t, task);
            if (!anchor) return;
            if (anchor.anchorIsStart) {
                // 计时类补录·按起止时间：occurredAt 是开始时刻 → 结束 = 开始 + 时长
                taskStartTime = new Date(anchor.anchorMs);
                endTime = new Date(anchor.anchorMs + realDurationSeconds * 1000);
            } else {
                endTime = new Date(anchor.anchorMs);
                taskStartTime = new Date(endTime.getTime() - realDurationSeconds * 1000);
            }
        }
        
        // 检查任务是否与显示范围有交集
        if (endTime < startDate || taskStartTime > endDateTime) return;
        
        const color = getCategoryColorSafe(getTransactionCategory(t));
        const taskName = isSleepRecord ? (t.taskName || (t.sleepData?.sleepType === 'nap' ? '小睡' : '睡眠时间管理')) : (task?.name || '未知任务');
        const isSpend = isSleepRecord ? (t.type === 'spend') : (task && ['instant_redeem', 'continuous_redeem'].includes(task.type));
        
        // 处理暂停历史（[v9.41.2] 切段规则与每日详情第三行共用 splitBySignificantPauses）
        if (t.pauseHistory && t.pauseHistory.length > 0) {
            const { segments, pauses } = splitBySignificantPauses(taskStartTime.getTime(), endTime.getTime(), t.pauseHistory);
            
            if (pauses.length === 0) {
                addMultiDaySlot(slots, t, taskStartTime, endTime, taskName, color, isSpend, 'only', null, null, startDate, endDateTime, 0, 1, null, null, isSleepRecord ? realDurationSeconds : undefined);
            } else {
                const totalSegments = segments.length;
                
                segments.forEach((seg, i) => {
                    const isLast = i === segments.length - 1;
                    const segmentType = segments.length === 1 ? 'only' : (i === 0 ? 'first' : (isLast ? 'last' : 'middle'));
                    const resumeTime = (i > 0 && pauses[i - 1]) ? formatTimeHM(new Date(pauses[i - 1].endMs)) : null;
                    const pause = (!isLast && pauses[i]) ? pauses[i] : null;
                    
                    addMultiDaySlot(slots, t, new Date(seg.startMs), new Date(seg.endMs), taskName, color, isSpend, segmentType,
                        resumeTime, pause ? formatTimeHM(new Date(pause.startMs)) : null, startDate, endDateTime, i, totalSegments,
                        pause ? pause.raw.pauseStart : null, pause ? pause.raw.pauseEnd : null, isSleepRecord ? realDurationSeconds : undefined);
                });
            }
        } else {
            addMultiDaySlot(slots, t, taskStartTime, endTime, taskName, color, isSpend, 'only', null, null, startDate, endDateTime, 0, 1, null, null, isSleepRecord ? realDurationSeconds : undefined);
        }
    });
    
    return slots.sort((a, b) => a.start - b.start);
}

// 辅助函数：添加多天时间段（不截断）
function addMultiDaySlot(slots, t, startTime, endTime, taskName, color, isSpend, segmentType, resumeTime, pauseTime, rangeStart, rangeEnd, segmentIndex = 0, totalSegments = 1, pauseStartTs = null, pauseEndTs = null, durationSecondsOverride = null) {
    // 裁剪到显示范围（但不按天截断）
    let slotStart = new Date(Math.max(startTime.getTime(), rangeStart.getTime()));
    let slotEnd = new Date(Math.min(endTime.getTime(), rangeEnd.getTime()));
    
    if (slotEnd <= slotStart) return;
    
    // 原始任务完整时长（用于判断是否显示时间标签）
    const originalDurationMinutes = (endTime - startTime) / (60 * 1000);
    
    slots.push({
        id: t.id + (segmentIndex > 0 ? '_seg' + segmentIndex : ''),
        taskId: t.taskId,
        transactionId: t.id,
        start: slotStart,
        end: slotEnd,
        originalStart: startTime, // 保留原始时间用于显示
        originalEnd: endTime,
        durationSeconds: Number.isFinite(durationSecondsOverride) ? durationSecondsOverride : Math.abs(t.amount),
        realDurationSeconds: (slotEnd - slotStart) / 1000,
        durationMinutes: originalDurationMinutes, // 使用原始时长判断显示
        taskName,
        color,
        isSpend,
        segmentType,
        segmentIndex,
        totalSegments,
        resumeTime,
        pauseTime,
        pauseStartTs,
        pauseEndTs
    });
}

// [v5.8.0] 获取当天时间段数据
function getFlowTimeSlots(date) {
    const dateStr = getLocalDateString(date);
    const slots = [];
    const SHORT_PAUSE_THRESHOLD = 10 * 60 * 1000; // 10分钟阈值
    
    transactions.filter(t => !t.undone && getLocalDateString(t.timestamp) === dateStr)
        .forEach(t => {
            // [v9.41.0] "参考轨"那条睡眠记录不进入"每日详情"时段统计（与同夜计奖那条重复）
            if (isSleepReferenceTx(t)) return;
            const task = tasks.find(tsk => tsk.id === t.taskId);
            const isSleepRecord = t.sleepData || t.taskName === '睡眠时间管理' || t.taskName === '😴 睡眠时间管理' || t.taskName === '小睡' || t.taskName === '💤 小睡';
            const isSpend = isSleepRecord ? (t.type === 'spend') : (task && ['instant_redeem', 'continuous_redeem'].includes(task.type));
            // 排除系统任务和无任务关联的交易（如时间调整）
            if (!task && !t.isSystem) return;
            // 排除非睡眠的系统任务
            if (t.isSystem && !isSleepRecord) return;
            // 排除自动补录的漏记和多记
            if (t.description && (t.description.startsWith('自动补录:') || t.description.startsWith('自动修正:'))) return;
            
            let endTime;
            let taskStartTime;
            let realDurationSeconds;
            if (isSleepRecord) {
                let sleepStart = t.sleepData?.startTime;
                let sleepEnd = t.sleepData?.wakeTime;
                if (!sleepStart || !sleepEnd) {
                    // [v9.38.0] 老格式睡眠记录（无 sleepData）：入睡/醒来时刻从 description 解析
                    const legacy = parseLegacySleepRange(t);
                    if (legacy) { sleepStart = legacy.startMs; sleepEnd = legacy.endMs; }
                }
                if (!sleepStart || !sleepEnd) return;
                taskStartTime = new Date(sleepStart);
                endTime = new Date(sleepEnd);
                realDurationSeconds = Math.max(0, (endTime.getTime() - taskStartTime.getTime()) / 1000);
            } else {
                // [v9.38.0] 锚点改为「可信发生时刻」：精确补录按 occurredAt 定位；时刻不可信则不画
                realDurationSeconds = extractRealDurationFromTransaction(t, task);
                const anchor = resolveFlowAnchor(t, task);
                if (!anchor) return;
                if (anchor.anchorIsStart) {
                    // 计时类补录·按起止时间：occurredAt 是开始时刻 → 结束 = 开始 + 时长
                    taskStartTime = new Date(anchor.anchorMs);
                    endTime = new Date(anchor.anchorMs + realDurationSeconds * 1000);
                } else {
                    endTime = new Date(anchor.anchorMs);
                    taskStartTime = new Date(endTime.getTime() - realDurationSeconds * 1000);
                }
            }
            
            const color = getCategoryColorSafe(getTransactionCategory(t));
            const taskName = isSleepRecord ? (t.taskName || (t.sleepData?.sleepType === 'nap' ? '小睡' : '睡眠时间管理')) : (task?.name || (t.isSystem ? '系统任务' : '未知任务'));
            
            // [v5.8.0] 如果有 pauseHistory，构建活动段和暂停区间
            if (t.pauseHistory && t.pauseHistory.length > 0) {
                // 先过滤/合并短暂停（<10分钟）
                const significantPauses = [];
                for (const pause of t.pauseHistory) {
                    if (!pause.pauseEnd) continue; // 跳过未结束的暂停
                    const pauseDuration = pause.pauseEnd - pause.pauseStart;
                    if (pauseDuration >= SHORT_PAUSE_THRESHOLD) {
                        significantPauses.push(pause);
                    }
                }
                
                if (significantPauses.length === 0) {
                    // 所有暂停都<10分钟，视为连续任务
                    addSingleSlot(slots, t, taskStartTime, endTime, taskName, color, isSpend, dateStr, date, 'only', null, null, 0, 1, null, null, isSleepRecord ? realDurationSeconds : undefined);
                } else {
                    // 有显著暂停，拆分为多段
                    let currentStart = taskStartTime;
                    const totalSegments = significantPauses.length + 1;
                    
                    for (let i = 0; i < significantPauses.length; i++) {
                        const pause = significantPauses[i];
                        const pauseStart = new Date(pause.pauseStart);
                        const pauseEnd = new Date(pause.pauseEnd);
                        const segmentType = i === 0 ? 'first' : 'middle';
                        
                        // 添加活动段
                        if (pauseStart > currentStart) {
                            addSingleSlot(slots, t, currentStart, pauseStart, taskName, color, isSpend, dateStr, date, segmentType, 
                                null, formatTimeHM(new Date(pause.pauseStart)), i, totalSegments, pause.pauseStart, pauseEnd.getTime(), isSleepRecord ? realDurationSeconds : undefined);
                        }
                        currentStart = pauseEnd;
                    }
                    
                    // 最后一段
                    if (currentStart < endTime) {
                        const lastPause = significantPauses[significantPauses.length - 1];
                        addSingleSlot(slots, t, currentStart, endTime, taskName, color, isSpend, dateStr, date, 'last',
                            formatTimeHM(new Date(lastPause.pauseEnd)), null, significantPauses.length, totalSegments, null, null, isSleepRecord ? realDurationSeconds : undefined);
                    }
                }
            } else {
                // 无暂停历史，单独一段
                addSingleSlot(slots, t, taskStartTime, endTime, taskName, color, isSpend, dateStr, date, 'only', null, null, 0, 1, null, null, isSleepRecord ? realDurationSeconds : undefined);
            }
        });
    
    return slots.sort((a, b) => a.start - b.start);
}

// 辅助函数：添加单个时间段
function addSingleSlot(slots, t, startTime, endTime, taskName, color, isSpend, dateStr, date, segmentType, resumeTime, pauseTime, segmentIndex = 0, totalSegments = 1, pauseStartTs = null, pauseEndTs = null, durationSecondsOverride = null) {
    const startDateStr = getLocalDateString(startTime);
    const endDateStr = getLocalDateString(endTime);
    
    // 跨天处理
    if (startDateStr !== dateStr && endDateStr !== dateStr) return; // 不在当天
    
    let slotStart = startTime;
    let slotEnd = endTime;
    
    if (startDateStr !== dateStr) {
        slotStart = new Date(date);
        slotStart.setHours(0, 0, 0, 0);
    }
    if (endDateStr !== dateStr) {
        slotEnd = new Date(date);
        slotEnd.setHours(23, 59, 59, 999);
    }
    
    if (slotEnd <= slotStart) return;
    
    // 原始任务完整时长（用于判断是否显示时间标签）
    const originalDurationMinutes = (endTime - startTime) / (60 * 1000);
    
    slots.push({
        id: t.id + (segmentIndex > 0 ? '_seg' + segmentIndex : ''),
        taskId: t.taskId,
        transactionId: t.id,
        start: slotStart,
        end: slotEnd,
        durationSeconds: Number.isFinite(durationSecondsOverride) ? durationSecondsOverride : Math.abs(t.amount),
        realDurationSeconds: (slotEnd - slotStart) / 1000,
        durationMinutes: originalDurationMinutes, // 使用原始时长判断显示
        taskName,
        color,
        isSpend,
        segmentType,    // 'only', 'first', 'middle', 'last'
        segmentIndex,
        totalSegments,
        resumeTime,     // 继续时间（用于middle/last段顶部）
        pauseTime,      // 暂停时间（用于first/middle段底部）
        pauseStartTs,   // 暂停开始时间戳（用于列占用）
        pauseEndTs      // 暂停结束时间戳（用于列占用）
    });
}

// [v5.8.0] 分配列（固定3列，暂停区间保护，时长排序，超3条忽略）
function assignFlowColumns(slots) {
    const MAX_COLS = 3;
    // 每列维护占用区间列表 [{start, end}, ...]
    const columnOccupied = [[], [], []];
    
    // 辅助函数：检查时间段是否与列的占用区间重叠
    function isOverlapping(colIndex, start, end) {
        return columnOccupied[colIndex].some(interval => 
            !(end.getTime() <= interval.start || start.getTime() >= interval.end)
        );
    }
    
    // 辅助函数：添加占用区间
    function addOccupied(colIndex, start, end) {
        columnOccupied[colIndex].push({ start: start.getTime(), end: end.getTime() });
    }
    
    // 1. 按开始时间排序，同开始时间按时长降序
    slots.sort((a, b) => {
        const startDiff = a.start - b.start;
        if (startDiff !== 0) return startDiff;
        return b.durationMinutes - a.durationMinutes; // 时长大的优先
    });
    
    // 2. 分配列
    const assignedSlots = [];
    slots.forEach(slot => {
        // 计算此slot的完整占用区间（包括暂停虚线区域）
        let occupyEnd = slot.end;
        if (slot.pauseEndTs && slot.segmentType !== 'last') {
            occupyEnd = new Date(slot.pauseEndTs);
        }
        
        // 找到可用列
        let assigned = false;
        for (let col = 0; col < MAX_COLS; col++) {
            if (!isOverlapping(col, slot.start, occupyEnd)) {
                slot.column = col;
                addOccupied(col, slot.start, occupyEnd);
                assigned = true;
                assignedSlots.push(slot);
                break;
            }
        }
        
        // 所有列都被占用，忽略此slot
        if (!assigned) {
            slot.column = -1; // 标记为被忽略
        }
    });
    
    // 过滤掉被忽略的slots
    slots.length = 0;
    assignedSlots.forEach(s => slots.push(s));
    
    // 重新按开始时间排序（恢复显示顺序）
    slots.sort((a, b) => a.start - b.start);
    
    return 3; // 固定返回3列
}

// [v5.8.0] 找出同一任务的暂停-继续连接（仅同一transactionId内的段）
function findFlowPauseConnections(slots) {
    const connections = [];
    const transactionSlots = new Map();
    
    slots.forEach(slot => {
        if (!slot.transactionId) return;
        if (!transactionSlots.has(slot.transactionId)) {
            transactionSlots.set(slot.transactionId, []);
        }
        transactionSlots.get(slot.transactionId).push(slot);
    });
    
    transactionSlots.forEach((slotList) => {
        if (slotList.length < 2) return;
        slotList.sort((a, b) => a.start - b.start);
        for (let i = 0; i < slotList.length - 1; i++) {
            connections.push({
                from: slotList[i],
                to: slotList[i + 1],
                color: slotList[i].color
            });
        }
    });
    
    return connections;
}

function navigateHeatmap(offset) { reportState.heatmapDate.setMonth(reportState.heatmapDate.getMonth() + offset); updateActivityHeatmap(); }
// [v9.30.0] 采集指定时间范围内的每日收支数据（仅遍历范围内交易，延续 v9.28.0-perf 优化）
function collectHeatmapDailyData(startMs, endMs) {
    const dailyData = new Map();
    for (let i = 0, len = transactions.length; i < len; i++) {
        const t = transactions[i];
        if (t.undone) continue;
        const ts = getTs(t);
        if (ts < startMs || ts > endMs) continue;
        const localDateStr = getLocalDateString(t.timestamp);
        if (!dailyData.has(localDateStr)) {
            dailyData.set(localDateStr, { earned: 0, spent: 0, count: 0 });
        }
        const dayData = dailyData.get(localDateStr);
        dayData.count++;
        if (t.type) {
            const typeKey = t.type === 'earn' ? 'earned' : 'spent';
            dayData[typeKey] += t.amount;
        } else {
            if (t.amount > 0) dayData.earned += t.amount;
            else dayData.spent += Math.abs(t.amount);
        }
    }
    return dailyData;
}
// [v9.30.0] 生成单月热力图格子 HTML（双月并排时两个月复用）
function buildHeatmapMonthCellsHTML(year, month, dailyData) {
    const firstDayOfMonth = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    let html = '';
    for (let i = 0; i < firstDayOfMonth; i++) {
        html += `<div class="heatmap-spacer"></div>`;
    }
    for (let day = 1; day <= daysInMonth; day++) {
        const currentDate = new Date(year, month, day);
        const localDateStr = getLocalDateString(currentDate);
        const data = dailyData.get(localDateStr);
        let colorClass = '';
        let tooltipContent = '';
        if (data) {
            const net = data.earned - data.spent;
            colorClass = getHeatmapColorClass(net);
            const netClass = net > 0 ? 'positive' : (net < 0 ? 'negative' : '');
            const netSign = net > 0 ? '+' : '';
            tooltipContent = `<div class="heatmap-tooltip-date">${localDateStr}</div>` +
                `<div class="heatmap-tooltip-net ${netClass}">${netSign}${formatTime(net)}</div>` +
                `<div class="heatmap-tooltip-stats">获得 ${formatTime(data.earned)}</div>` +
                `<div class="heatmap-tooltip-stats">消费 ${formatTime(data.spent)}</div>` +
                `<div class="heatmap-tooltip-stats">${data.count} 条记录</div>` +
                `<div class="heatmap-tooltip-hint">长按 3 秒自动查看详情</div>` +
                `<div class="heatmap-tooltip-progress"></div>`;
        } else {
            tooltipContent = `<div class="heatmap-tooltip-date">${localDateStr}</div>` +
                `<div class="heatmap-tooltip-stats" style="opacity:0.7">暂无活动记录</div>`;
        }
        const encodedTooltip = encodeURIComponent(tooltipContent);
        html += `<div class="heatmap-day" data-date="${localDateStr}" data-tooltip="${encodedTooltip}" onclick="handleHeatmapDayClick(event, '${localDateStr}')"><div class="heatmap-day-content ${colorClass}">${day}</div></div>`;
    }
    return html;
}
const HEATMAP_WEEKDAYS_HTML = '<span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span>';
function updateActivityHeatmap() { 
    const legendContainer = document.getElementById('heatmapLegend'); 
    const label = document.getElementById('heatmapMonthLabel'); 
    const year = reportState.heatmapDate.getFullYear(); 
    const month = reportState.heatmapDate.getMonth();
    // [v9.32.1] 取消宽屏双月并排，统一单月显示（新宽屏模式改为卡片两两组合）
    const wide = false;
    const monthsToShow = [{ year, month }];
    // [v9.28.0-perf] 仅遍历展示范围内的交易，而非全部 5000+ 条
    const first = monthsToShow[0], lastM = monthsToShow[monthsToShow.length - 1];
    const rangeStartMs = new Date(first.year, first.month, 1).getTime();
    const rangeEndMs = new Date(lastM.year, lastM.month + 1, 0, 23, 59, 59, 999).getTime();
    const dailyData = collectHeatmapDailyData(rangeStartMs, rangeEndMs);
    // 标题：宽屏展示月份区间
    if (wide) {
        const m1 = monthsToShow[0], m2 = monthsToShow[1];
        label.textContent = m1.year === m2.year
            ? `${m1.year}年 ${m1.month + 1}月 - ${m2.month + 1}月`
            : `${m1.year}年${m1.month + 1}月 - ${m2.year}年${m2.month + 1}月`;
    } else {
        label.textContent = `${year}年 ${month + 1}月`;
    }
    // [v9.30.0] 按模式重建格子容器结构（宽屏双面板 / 窄屏单面板）
    // 限定在活动日历卡片内，避免误选历史弹窗等其他热力图容器
    const heatmapCard = document.querySelector('[data-card-id="activityHeatmap"]');
    const wrapper = heatmapCard ? heatmapCard.querySelector('.heatmap-grid-wrapper') : null;
    if (wrapper) {
        if (wide) {
            wrapper.innerHTML = '<div class="heatmap-dual">' + monthsToShow.map((m, idx) =>
                `<div class="heatmap-month-panel">` +
                `<div class="heatmap-month-sublabel">${m.month + 1}月</div>` +
                `<div class="heatmap-weekdays">${HEATMAP_WEEKDAYS_HTML}</div>` +
                `<div id="${idx === 0 ? 'heatmapGrid' : 'heatmapGridNext'}" class="heatmap-grid"></div>` +
                `</div>`
            ).join('') + '</div>';
        } else {
            wrapper.innerHTML = `<div class="heatmap-weekdays">${HEATMAP_WEEKDAYS_HTML}</div><div id="heatmapGrid" class="heatmap-grid"></div>`;
        }
    }
    monthsToShow.forEach((m, idx) => {
        const gridEl = wrapper ? wrapper.querySelector(idx === 0 ? '#heatmapGrid' : '#heatmapGridNext') : null;
        if (gridEl) gridEl.innerHTML = buildHeatmapMonthCellsHTML(m.year, m.month, dailyData);
    });
    // [v9.30.0] 宽屏时右侧面板已到当前月则禁止继续前进
    const nextLimit = new Date(lastM.year, lastM.month + 1, 1);
    document.getElementById('heatmapNextMonth').disabled = nextLimit > new Date(); 
    legendContainer.innerHTML = `减少 <div class="legend-item"><div class="legend-box" style="background-color: #ffcdd2;"></div><div class="legend-box" style="background-color: #e57373;"></div><div class="legend-box" style="background-color: #f44336;"></div></div> | <div class="legend-item"><div class="legend-box" style="background-color: #9be9a8;"></div><div class="legend-box" style="background-color: #40c463;"></div><div class="legend-box" style="background-color: #216e39;"></div></div> 增加`; 
    // 初始化长按交互
    initHeatmapTooltips();
}

// [v5.6.0] 将“1小时30分45秒/30分/45秒/1h30m”解析为秒
function parseDurationTextToSeconds(text) {
    if (!text) return 0;
    let total = 0;
    const h = text.match(/(\d+)\s*(小时|时|h)/i);
    const m = text.match(/(\d+)\s*(分钟|分|m)/i);
    const s = text.match(/(\d+)\s*(秒|s)/i);
    if (h) total += parseInt(h[1], 10) * 3600;
    if (m) total += parseInt(m[1], 10) * 60;
    if (s) total += parseInt(s[1], 10);
    return total;
}

// [v5.6.0] 解析交易描述，分离标题和详情
// [v5.7.0] 新增 isBackdate, isTarget, hasHabitBonus 标记
function parseTransactionDescription(transaction) {
    const originalDesc = (transaction && transaction.description) ? String(transaction.description) : '';
    let desc = originalDesc;
    const transType = transaction.type; // earn 或 spend
    let title = '';
    let detail = '';
    let icon = ''; // 主图标
    let warning = false; // 是否有负余额警告
    let isBackdate = false; // 是否为手动补录
    let isTarget = false; // 是否为设置目标的任务
    let hasHabitBonus = false; // 是否包含习惯奖励
    const hasHistoricalPenaltyFlag = !!transaction?.historicalPenalty;
    const hasNegativeBalanceWarningFlag = !!transaction?.negativeBalanceWarning;
    if (hasNegativeBalanceWarningFlag) warning = true;

    // [v9.12.2] 从 autoDetectData 构建设备来源展示文本
    // [v9.15.2-fix] 单设备名称已迁移到任务标题末尾（taskName="任务名 · 设备名"）
    // [v9.36.x] 进一步简化：多设备汇总文字不再出现在详情行里
    //   — 设备名在标题里（getAutoDetectDeviceSuffix 处理），详情行保持纯算式不追加任何"来源:..."
    function buildAutoDetectDeviceDetail(autoDetectData) {
        return '';
    }

    // [v9.15.2-fix] 老数据兼容：从 autoDetectData 重建设备名后缀（用于历史标题显示）
    // 背景：v9.15.2 之前创建的 auto-detect 交易，description 里没有" · 设备名"，
    //       taskName 也没有设备名。历史页打开时会显示为"晨跑"（没有"· 本机"）。
    // 修复：从 transaction.autoDetectData.deviceName 或 sourceDevices[0].deviceName 重建后缀。
    // 注：新创建的交易（v9.15.2+）已经在 description/taskName 里写了" · 设备名"，
    //     此函数检测到 " · " 已存在时返回 ''，避免重复。
    function getAutoDetectDeviceSuffix(transaction) {
        const ad = transaction?.autoDetectData;
        if (!ad) return '';
        // 优先 sourceDevices[0].deviceName（v9.5.1 起的字段，最准确）
        if (ad.sourceDevices && ad.sourceDevices.length === 1) {
            const n = ad.sourceDevices[0].deviceName;
            if (n) return ` · ${n}`;
        }
        // 多端情况：创建设备名 + (N端汇总) 标记，让用户知道这是多端补录的标题
        if (ad.deviceName) {
            const devCount = ad.deviceCount || (ad.sourceDevices && ad.sourceDevices.length) || 1;
            if (devCount > 1) {
                return ` · ${ad.deviceName} (${devCount}端汇总)`;
            }
            return ` · ${ad.deviceName}`;
        }
        return '';
    }

    // [v9.15.2-fix] 统一的"老数据加设备名后缀"包装
    // 作用：如果当前 title 还没有" · 设备名"后缀，从 autoDetectData 重建并追加
    function appendDeviceSuffixIfMissing(transaction, title) {
        if (!title || title.includes(' · ')) return title;  // 新数据已包含，不重复
        const suffix = getAutoDetectDeviceSuffix(transaction);
        return suffix ? (title + suffix) : title;
    }

    // [v7.4.1] 兜底：description 为空时，使用 taskName / note 作为展示
    if (!desc) {
        title = transaction && transaction.taskName ? transaction.taskName : '系统记录';
        detail = transaction && transaction.note ? transaction.note : '';
        if (detail.startsWith('睡眠结算:')) {
            detail = detail.replace(/^睡眠结算:\s*/, '');
        }
        // 统一将旧格式的“|”替换为空格
        if (detail.includes('|')) {
            detail = detail.replace('|', ' ');
        }
        // [v7.4.1] 睡眠结算详情补全：若只有时长，补成 入睡~起床 总时长
        // [v7.9.10] 睡眠记录统一标题为"夜间睡眠时间"
        const isSleepTask = transaction?.sleepData || 
            title === '睡眠时间管理' || 
            title === '😴 睡眠时间管理';
        if (isSleepTask) {
            // [v7.16.0] 根据 sleepType 区分小睡和夜间睡眠
            if (transaction?.sleepData?.sleepType === 'nap') {
                title = '小睡';
                icon = '💤';
            } else {
                title = '夜间睡眠时间';
                icon = '😴';
            }
            // 从 sleepData 构建详情
            if (transaction && transaction.sleepData && transaction.sleepData.startTime && transaction.sleepData.wakeTime) {
                const startMs = transaction.sleepData.startTime;
                const wakeMs = transaction.sleepData.wakeTime;
                const minutes = transaction.sleepData.durationMinutes || Math.round((wakeMs - startMs) / 60000);
                detail = `${formatSleepTimeHM(startMs)}~${formatSleepTimeHM(wakeMs)} ${formatSleepDuration(minutes)}`;
            } else if (detail && !detail.includes('~')) {
                // 降级：尝试从 note 重建详情
                const seconds = parseDurationTextToSeconds(detail);
                if (seconds > 0) {
                    const minutes = Math.round(seconds / 60);
                    const wakeMs = transaction && transaction.timestamp ? new Date(transaction.timestamp).getTime() : Date.now();
                    const startMs = wakeMs - minutes * 60000;
                    detail = `${formatSleepTimeHM(startMs)}~${formatSleepTimeHM(wakeMs)} ${formatSleepDuration(minutes)}`;
                }
            }
            return { title, detail, icon, warning, isBackdate: false, isTarget, hasHabitBonus };
        } else if (title.includes('睡眠') && detail && !detail.includes('~')) {
            // 其他睡眠相关任务（保留原有逻辑）
            if (transaction && transaction.sleepData && transaction.sleepData.startTime && transaction.sleepData.wakeTime) {
                const startMs = transaction.sleepData.startTime;
                const wakeMs = transaction.sleepData.wakeTime;
                const minutes = transaction.sleepData.durationMinutes || Math.round((wakeMs - startMs) / 60000);
                detail = `${formatSleepTimeHM(startMs)}~${formatSleepTimeHM(wakeMs)} ${formatSleepDuration(minutes)}`;
            } else {
                const seconds = parseDurationTextToSeconds(detail);
                if (seconds > 0) {
                    const minutes = Math.round(seconds / 60);
                    const wakeMs = transaction && transaction.timestamp ? new Date(transaction.timestamp).getTime() : Date.now();
                    const startMs = wakeMs - minutes * 60000;
                    detail = `${formatSleepTimeHM(startMs)}~${formatSleepTimeHM(wakeMs)} ${formatSleepDuration(minutes)}`;
                }
            }
        }
        return { title, detail, icon, warning, isBackdate, isTarget, hasHabitBonus };
    }

    const txTask = transaction?.taskId ? tasks.find(t => t.id === transaction.taskId) : null;
    const isTimedTask = !!txTask && ['continuous', 'continuous_redeem'].includes(txTask.type);

    // [v7.24.1] 统一计时详情展示：计时类任务超过1小时不显示秒
    function normalizeTimedDurationText(text) {
        const raw = (text || '').trim();
        if (!raw || !isTimedTask) return raw;
        const durationSeconds = parseDurationTextToSeconds(raw);
        if (durationSeconds >= 3600) {
            return formatTimeNoSeconds(durationSeconds).replace(/小时0分钟$/, '小时');
        }
        return raw;
    }

    function hasDurationText(text) {
        return /(\d+)\s*(小时|时|分|秒|h|m|s)/i.test(text || '');
    }

    // [v7.24.1] 按次消费详情兜底：确保展示基础时长
    function ensureInstantRedeemBase(detailText) {
        const raw = (detailText || '').trim();
        if (!txTask || txTask.type !== 'instant_redeem' || typeof txTask.consumeTime !== 'number') {
            return raw;
        }
        const baseText = formatTimeNoSeconds(txTask.consumeTime).replace(/小时0分钟$/, '小时');
        if (!raw) return baseText;
        return hasDurationText(raw) ? raw : `${baseText} ${raw}`;
    }
    
    // [v7.4.0] 辅助函数：根据倍率和交易类型返回带颜色的倍率HTML
    function coloredMultiplier(mult, type) {
        const m = parseFloat(mult);
        if (m === 1.0) return `×${mult}`; // 1.0 不着色
        // earn: <1 不利(红), >1 有利(蓝)
        // spend: >1 不利(红), <1 有利(蓝)
        const isBad = (type === 'earn' && m < 1) || (type === 'spend' && m > 1);
        const cls = isBad ? 'multiplier-bad' : 'multiplier-good';
        return `<span class="${cls}">×${mult}</span>`;
    }

    // [v9.34.1] 统一渲染"多层嵌套公式"详情行：(基础组) + 加项 → [总和组] → ×外层倍率
    // baseItems: 基础组元素（如 ['15分', '×0.5']），≥2 项时用圆括号包裹
    // addItems:  总和组内加项（达标/习惯奖励，可传 {text, cls} 着色对象，文本不含 + 号）
    // balanceMult: 外层均衡/Turbo 倍率（'' 则不显示）
    // type: 'earn'/'spend'，决定外层倍率着色方向
    function renderFormulaDetail(baseItems, addItems, balanceMult, type) {
        const render = (item) => (item && typeof item === 'object')
            ? (item.cls ? `<span class="${item.cls}">${item.text}</span>` : item.text)
            : String(item);
        const baseHtml = baseItems.map(render).join(' ');
        let formula;
        if (addItems && addItems.length) {
            // [解析格式统一] 含加项（达标/习惯奖励）时：基础组与加项用圆括号统一包裹为"总和组"
            // 单个或多个加项都使用圆括号（不再使用方括号），避免"仅一个加项也用中括号"的不一致
            // 基础组与加项平铺进同一括号（基础组如"30分 ×1.5"不做嵌套，靠乘法优先级保证正确）
            // [v9.36.x] 此括号在数学上必要：外层倍率作用于"基础+加项"总和，去掉会被误读为仅乘加项
            const inner = [...baseItems.map(render), ...addItems.map(render)].join(' + ');
            formula = `(${inner})`;
        } else {
            // [v9.36.x] 无加项：纯乘法链（时间 × 任务倍率 × 外层倍率），按数学规则不添加括号
            // 乘法满足结合律，"1小时18分 ×0.75 ×1.5"与"(1小时18分 ×0.75) ×1.5"等价，括号冗余
            formula = baseHtml;
        }
        if (balanceMult) formula += ` ${coloredMultiplier(balanceMult, type || 'earn')}`;
        return formula;
    }

    // [v7.24.1] 戒除专属倍率格式化：仅保留百分数（用于倍率序列末尾）
    function formatAbstinenceMultiplierDetail(text, type = 'spend') {
        const raw = (text || '').trim();
        if (!raw) return '';

        function toDisplayPercent(value) {
            if (!isFinite(value)) return '';
            const normalized = Math.max(0, value);
            return Number.isInteger(normalized)
                ? String(normalized)
                : normalized.toFixed(1).replace(/\.0$/, '');
        }

        function coloredPercent(percent, txType) {
            const pct = Number(percent);
            if (!isFinite(pct)) return '';
            const ratio = pct / 100;
            const display = `×${toDisplayPercent(pct)}%`;
            if (Math.abs(ratio - 1) < 1e-9) return display;
            const isBad = (txType === 'earn' && ratio < 1) || (txType === 'spend' && ratio > 1);
            const cls = isBad ? 'multiplier-bad' : 'multiplier-good';
            return `<span class="${cls}">${display}</span>`;
        }

        // 额度内/超出分段：额度内10分×50% + 超出20分×200%
        // [v9.44.0] 兼容旧「分」与新「分钟」两种写法
        const segmented = raw.match(/^(?:额度内|配额内)\s*(\d+)分(?:钟)?\s*[×x]\s*50%\s*\+\s*超出(?:额度|配额)?\s*(\d+)分(?:钟)?\s*[×x]\s*200%$/);
        if (segmented) {
            const within = parseInt(segmented[1], 10);
            const over = parseInt(segmented[2], 10);
            const total = within + over;
            const weighted = total > 0 ? ((within * 50 + over * 200) / total) : 50;
            return coloredPercent(Math.round(weighted), type);
        }

        // [v7.30.5] 修复：支持带分钟数的额度内/超出格式
        // 例如：额度内10分×50%、配额内30分×50%
        const quotaWithinWithMins = raw.match(/^(?:额度内|配额内)\s*(\d+)分(?:钟)?\s*[×x]\s*50%$/);
        if (quotaWithinWithMins) return coloredPercent(50, type);

        // 例如：超出额度20分×200%、超出配额20分×200%、超出20分×200%
        const quotaOverWithMins = raw.match(/^超出(?:额度|配额)?\s*(\d+)分(?:钟)?\s*[×x]\s*200%$/);
        if (quotaOverWithMins) return coloredPercent(200, type);

        if (/^(?:额度内|配额内)\s*50%$/.test(raw)) return coloredPercent(50, type);
        if (/^超出(?:额度|配额)?\s*200%$/.test(raw)) return coloredPercent(200, type);

        // 动态倍率标签：动态倍率≈85%
        const dynamic = raw.match(/^动态倍率≈\s*([\d.]+)%$/);
        if (dynamic) {
            const pct = parseFloat(dynamic[1]);
            if (!isNaN(pct)) {
                return coloredPercent(pct, type);
            }
        }

        return '';
    }
    
    // [v7.39.x-revert] 恢复旧格式解析：单笔交易内嵌习惯奖励
    // 识别方式：description 包含 "含习惯奖励"，isStreakAdvancement 为 true
    // 旧格式："完成习惯: 任务名 (含习惯奖励 X分) ×Y (均衡调整)"
    if (/\s含习惯奖励\s/.test(desc)) {
        // 从 description 提取任务名（去掉 "完成习惯: " 前缀）
        const nameMatch = desc.match(/^(?:完成习惯:\s*)?(.+?)(?:\s+\(含习惯奖励|$)/);
        title = nameMatch ? nameMatch[1].trim() : transaction.taskName || '习惯任务';
        icon = '⭐';
        hasHabitBonus = true;

        // 从 balanceAdjust 拆解基础奖励和习惯奖励秒数（还原原始值）
        const baseReward = transaction.balanceAdjust?.baseReward ?? null;
        const habitBonus = transaction.balanceAdjust?.habitBonus ?? null;
        let detailText;
        if (baseReward && habitBonus) {
            // 旧格式：分别显示基础奖励和习惯奖励
            detailText = `+${formatTime(baseReward)} +${formatTime(habitBonus)} ⭐`;
        } else {
            // fallback：直接用 transaction.amount（已均衡调整后的值）
            detailText = `+${formatTime(transaction.amount)} ⭐`;
        }

        // 追加均衡调整倍率显示
        const balanceMult = transaction.balanceAdjust?.multiplier ?? null;
        let detailParts = [detailText];
        if (balanceMult && balanceMult !== 1) {
            detailParts.push(coloredMultiplier(String(balanceMult), 'earn'));
        }
        detail = detailParts.join(' ');

        return finalizeResult({ title, detail, icon, warning, isBackdate: !!transaction?.isBackdate, isTarget: false, hasHabitBonus: true });
    }

    // 检测通用标记
    isBackdate = !!transaction?.isBackdate || /^补录[:：]/.test(desc) || desc.startsWith('补录');
    isTarget = desc.includes('达标奖励');
    hasHabitBonus = desc.includes('含习惯奖励');

    // [v9.45.0] 时限「超时」记录统一展示：与其它倍率一致，详情为「基础时间 ×外层倍率 ×0.5」，不输出任何中文说明。
    // 口径：超时实发 = paidBase（基础 × 外层倍率 × 0.5，向下取整），右侧金额仍是 transaction.amount；
    // 反推基础时间 = paidBase ÷ 0.5 ÷ 外层倍率，保证「详情公式算出来 = 右侧到账」。
    if (transaction && transaction.onTime === false) {
        const lateRatio = (typeof LATE_BASE_RATIO === 'number' && LATE_BASE_RATIO > 0) ? LATE_BASE_RATIO : 0.5;
        const outerMult = (transaction.balanceAdjust && typeof transaction.balanceAdjust.multiplier === 'number' && transaction.balanceAdjust.multiplier > 0)
            ? transaction.balanceAdjust.multiplier : 1;
        const paidRaw = Number(transaction.paidBase);
        const paidSeconds = Math.max(0, Math.round((Number.isFinite(paidRaw) && paidRaw > 0) ? paidRaw : (Number(transaction.amount) || 0)));
        const baseSeconds = Math.max(0, Math.round(paidSeconds / lateRatio / outerMult));
        let lateTitle = transaction.taskName ? String(transaction.taskName) : '';
        if (!lateTitle) {
            const tm = desc.match(/^(?:完成任务|完成习惯|任务未达标|补录)[:：]\s*(.+?)(?:\s*[（(]|$)/);
            lateTitle = tm ? tm[1].trim() : (desc || '记录');
        }
        const lateBaseItems = [normalizeTimedDurationText(formatTime(baseSeconds))];
        if (outerMult !== 1) lateBaseItems.push(coloredMultiplier(String(outerMult), transType || 'earn'));
        return {
            title: appendDeviceSuffixIfMissing(transaction, lateTitle),
            detail: renderFormulaDetail(lateBaseItems, [], String(lateRatio), transType || 'earn'),
            icon: '',
            warning,
            isBackdate,
            isTarget: false,
            hasHabitBonus: false
        };
    }

    // [v7.9.10] 辅助函数：从原始标题中清理所有时间/倍率/均衡信息
    function cleanBackdateTitle(rawTitle) {
        if (!rawTitle) return '';
        return rawTitle
            // 移除 (补录) 或 （补录）后缀
            .replace(/\s*[（(]补录[）)]/g, '')
            // 移除 ×数字 及之后所有内容
            .replace(/\s*[×x]\s*[\d.]+.*$/g, '')
            // 移除完整括号对（全角/半角）包含数字/时间信息的
            .replace(/\s*[（(][^）)]*[）)]/g, '')
            // 移除未闭合的括号及之后内容
            .replace(/\s*[（(].*$/g, '')
            .trim();
    }

    // [v7.9.10] 手动补录强制重建详情：确保显示"实际时长 × 任务倍率 (+均衡倍率)"
    function buildBackdateDetail(trans, transType) {
        const task = trans?.taskId ? tasks.find(t => t.id === trans.taskId) : null;
        if (!task) return '';
        
        // 获取均衡倍率
        let balanceMult = null;
        if (trans.balanceAdjust && typeof trans.balanceAdjust === 'object') {
            if (typeof trans.balanceAdjust.multiplier === 'number') {
                balanceMult = trans.balanceAdjust.multiplier;
            }
        }
        
        // 计时类任务：显示 实际时长 × 任务倍率 (+均衡倍率)
        if (['continuous', 'continuous_redeem'].includes(task.type)) {
            // [v9.15.2] 优先使用补录时记录的任务倍率，避免倍率修改后历史"被篡改"
            // 旧交易无 taskMultiplierAtCreate 字段 → 兜底到当前 task.multiplier，行为不变
            const taskMult = trans.taskMultiplierAtCreate ?? task.multiplier ?? 1;
            let actualSeconds = null;

            // [v9.34.x-fix] 优先使用创建时记录的原始时长：
            // continuous_redeem 的 amount 含配额折扣/翻倍效果（额度内×50%、超出×200%），
            // 用 amount/multiplier 反推会把配额调整后的时间当作用户实际使用时长
            // （如补录1小时显示成"30分×0.75"或"2小时×0.75"）
            if (typeof trans.rawSeconds === 'number' && trans.rawSeconds > 0) {
                actualSeconds = trans.rawSeconds;
            } else if (task.type === 'continuous_redeem') {
                // 旧记录无 rawSeconds：从描述"(1小时 × 0.75)"解析原始时长
                const parsed = (typeof parseTimeFromDescription === 'function') ? parseTimeFromDescription(trans.description) : null;
                if (typeof parsed === 'number' && parsed > 0) actualSeconds = parsed;
            }

            if (actualSeconds === null) {
                let baseSeconds = trans.amount;

                // 优先使用 balanceAdjust.originalAmount
                if (trans.balanceAdjust && typeof trans.balanceAdjust.originalAmount === 'number') {
                    baseSeconds = trans.balanceAdjust.originalAmount;
                }

                // 反推实际时长 = 基础金额 / 任务倍率
                actualSeconds = taskMult ? Math.round(baseSeconds / taskMult) : baseSeconds;
            }

            let parts = [formatTimeNoSeconds(actualSeconds)];
            if (taskMult !== 1) {
                parts.push(`×${taskMult}`);
            }
            if (balanceMult && balanceMult !== 1) {
                parts.push(coloredMultiplier(balanceMult.toString(), transType || 'earn'));
            }
            return parts.join(' ');
        }
        
        // 固定时间类任务：显示固定时间 (+均衡倍率)
        if (task.type === 'reward' || task.type === 'instant_redeem') {
            const baseAmount = task.type === 'reward' ? task.fixedTime : task.consumeTime;
            let parts = [formatTime(baseAmount)];
            if (balanceMult && balanceMult !== 1) {
                parts.push(coloredMultiplier(balanceMult.toString(), transType || 'earn'));
            }
            return parts.join(' ');
        }
        
        return '';
    }

    // [v7.9.10] 对手动补录强制应用标题清理和详情重建
    function finalizeResult(result) {
        // 仅处理手动补录（非自动补录：自动补录有 🤖 图标，自动修正有 🔧 图标）
        if (isBackdate && !result.icon) {
            // [v7.9.10] 强制使用 taskName 作为纯净标题（最可靠）
            if (transaction?.taskName) {
                result.title = transaction.taskName;
            } else if (result.title) {
                // 降级：清理已解析的标题
                result.title = cleanBackdateTitle(result.title);
            }
            
            // 强制重建详情（计时类任务）
            const task = transaction?.taskId ? tasks.find(t => t.id === transaction.taskId) : null;
            if (task && ['continuous', 'continuous_redeem'].includes(task.type)) {
                const rebuilt = buildBackdateDetail(transaction, transType);
                if (rebuilt) {
                    result.detail = rebuilt;
                }
            }
        }

        // [v7.24.1] 补录历史惩罚：去掉文案后仍保留⚠与惩罚倍率展示
        if (hasHistoricalPenaltyFlag && transaction?.type === 'spend') {
            result.warning = true;
            const penaltyInText = /(?:历史)?余额不足/.test(originalDesc);
            if (!penaltyInText) {
                const penaltyPart = coloredMultiplier('1.2', 'spend');
                result.detail = result.detail ? `${result.detail} ${penaltyPart}` : penaltyPart;
            }
        }
        return result;
    }

    // [v7.9.10] 手动补录统一显示格式：使用与正常完成相同的解析规则，仅保留📆图标
    if (isBackdate && /^补录[:：]/.test(desc)) {
        let rest = desc.replace(/^补录[:：]\s*/, '').replace(/[（(]补录[)）]/g, '').trim();
        const task = transaction?.taskId ? tasks.find(t => t.id === transaction.taskId) : null;
        const isHabitLike = !!task?.isHabit || (transaction?.isStreakAdvancement || false) || rest.includes('含习惯奖励');
        let prefix = '完成任务:';
        if (isHabitLike) {
            prefix = '完成习惯:';
        } else if (task?.type === 'instant_redeem') {
            prefix = '兑换项目:';
        } else if (task?.type === 'continuous_redeem') {
            prefix = '连续消费:';
        }
        desc = `${prefix} ${rest}`.trim();
    }
    
    // 屏幕时间特殊处理
    // 格式: 📱 屏幕时间: 实际时间/设定时间 (奖励/超出XX) ×倍率 (备注)
    // 格式: 📱 屏幕时间(手动): 实际时间/设定时间 (奖励/超出XX) ×倍率 (备注)
    if (desc.startsWith('📱')) {
        // 修复：兼容 (手动) 圆括号（实际存储格式），之前错写 [手动] 方括号导致手动屏幕时间无法正确解析
        const match = desc.match(/📱\s*屏幕时间(?:\((手动)\))?:\s*(.+?)\/(.+?)\s*\((奖励|超出)(.+?)\)/);
        if (match) {
            title = '屏幕时间';
            const used = match[2].trim();    // 实际时间（used）
            const limit = match[3].trim();   // 设定时间（limit）
            const isReward = match[4] === '奖励';
            // 设备名后缀进标题（getScreenTimeDeviceSuffix 内部兼容 taskNameDisplay / screenTimeData）
            title = title + getScreenTimeDeviceSuffix(transaction);
            // 均衡调整（earn 着色）/ 超限惩罚（spend 着色）；两者永不同时出现
            const balanceMatch = desc.match(/[×x]([\d.]+)\s*\((?:均衡(?:调整|模式)|Turbo)\)/);
            const penaltyMatch = desc.match(/[×x]([\d.]+)\s*\(超限惩罚\)/);
            // 详情行：(设定时间 - 实际时间) × 倍率
            // 数学含义：节省奖励 = limit - used；超出惩罚方向由 type 决定，用户只看括号式子
            const baseItems = [`(${limit} - ${used})`];
            let multStr = '';
            if (balanceMatch) multStr = coloredMultiplier(balanceMatch[1], isReward ? 'earn' : 'spend');
            else if (penaltyMatch) multStr = coloredMultiplier(penaltyMatch[1], 'spend');
            detail = multStr ? `${baseItems.join(' ')} ${multStr}` : baseItems.join(' ');
        } else {
            title = desc.replace('📱', '').replace(/屏幕时间(?:\(手动\))?:/, '').trim();
        }
        return finalizeResult({ title, detail, icon: '📱', warning, isBackdate: false, isTarget, hasHabitBonus });
    }
    
    // [v7.9.10] 睡眠记录统一处理（自动结算 + 手动记录）
    // 检测条件：有 sleepData 或 taskName 包含"睡眠时间管理"
    const isSleepRecord = transaction?.sleepData || 
        transaction?.taskName === '睡眠时间管理' || 
        transaction?.taskName === '😴 睡眠时间管理';
    if (isSleepRecord) {
        // [v7.37.0] 根据 sleepType 区分小睡和夜间睡眠
        if (transaction.sleepData?.sleepType === 'nap') {
            title = '小睡';
            icon = '💤';
        } else {
            title = '夜间睡眠时间';
            icon = '😴';
        }
        
        // 从 sleepData 构建详情：入睡时间~起床时间 总时长
        if (transaction.sleepData && transaction.sleepData.startTime && transaction.sleepData.wakeTime) {
            const startMs = transaction.sleepData.startTime;
            const wakeMs = transaction.sleepData.wakeTime;
            const minutes = transaction.sleepData.durationMinutes || Math.round((wakeMs - startMs) / 60000);
            detail = `${formatSleepTimeHM(startMs)}~${formatSleepTimeHM(wakeMs)} ${formatSleepDuration(minutes)}`;
        } else if (transaction.note) {
            // 降级：使用 note 字段（去除"手动记录:"前缀）
            detail = transaction.note.replace(/^手动记录:\s*/, '').replace(/^睡眠结算:\s*/, '');
        }

        // [v9.34.0] 附加统一倍率（turbo/均衡）显示，与普通任务一致
        const sleepDesc = transaction.description || desc;
        const sleepMultMatch = sleepDesc.match(/[×x]([\d.]+)\s*\((?:均衡(?:调整|模式)|Turbo)\)/);
        if (sleepMultMatch) {
            detail = `${detail} ${coloredMultiplier(sleepMultMatch[1], transaction.type === 'earn' ? 'earn' : 'spend')}`;
        }

        return { title, detail, icon, warning, isBackdate: false, isTarget, hasHabitBonus };
    }
    
    // [v7.15.0] 利息交易特殊处理
    // 检测条件：systemType === 'interest'
    if (transaction?.isSystem && transaction?.systemType === 'interest') {
        // 纯净标题
        const isDeposit = transaction.type === 'earn';
        title = isDeposit ? '存款利息' : '贷款利息';
        
        // 从 interestData 构建详情：-42小时58分 × 1%
        if (transaction.interestData) {
            const { baseBalance, rate } = transaction.interestData;
            const sign = baseBalance >= 0 ? '+' : '-';
            detail = `${sign}${formatTime(Math.abs(baseBalance))} × ${rate}%`;
        } else {
            // 降级：使用 description
            detail = desc;
        }
        
        return { title, detail, icon: isDeposit ? '💰' : '💸', warning, isBackdate: false, isTarget, hasHabitBonus };
    }
    
    // [v7.30.5] 删除：利息调整交易特殊处理（利息重算机制已移除）
    
    // 自动补录: 任务名 (漏记X分钟, ×任务倍率×惩罚倍率) 或 (漏记X分钟, ×惩罚倍率)
    //   [v9.36.x] 去冗余文字（漏记/惩罚/返还/扣减等），详情行改为纯式子：时长 × 任务倍率 × 惩罚倍率 × 外层倍率
    //   [v9.36.x] 兼容生成端在括号内追加的外层倍率标签（消费: " ×N (Turbo)/(均衡调整)"；赚取: " ×N均衡调整"），
    //   旧正则要求以 "惩罚)" 结尾会因括号内标签失配，导致带外层倍率的记录落到 fallback 显示原始乱码
    if (desc.startsWith('自动补录:')) {
        let taskMultiplier = 1, penaltyMultiplier = 1, minutes = 0, balanceMult = '', matched = false;
        // 宽松主匹配：标题 + 分钟 + 括号内全部内容（贪婪匹配到最后一个右括号，容忍尾部标签）
        const m = desc.match(/^自动补录:\s*(.+?)\s*\(漏记(\d+)分钟,\s*(.+)\)\s*$/);
        if (m) {
            title = m[1].trim();
            minutes = parseInt(m[2]);
            const inner = m[3].trim();
            const penM = inner.match(/[×x]([\d.]+)惩罚/);
            if (penM) {
                penaltyMultiplier = parseFloat(penM[1]);
                matched = true;
                // 任务倍率：惩罚倍率之前可能还有 ×N（任务倍率）
                const pre = inner.slice(0, penM.index).trim();
                const preM = pre.match(/[×x]([\d.]+)\s*$/);
                if (preM) taskMultiplier = parseFloat(preM[1]);
                // 外层倍率：惩罚倍率之后的 ×N（可能带 均衡调整/Turbo 标签，带不带括号均可）
                const post = inner.slice(penM.index + penM[0].length).trim();
                const postM = post.match(/^[×x]([\d.]+)\s*(?:\((?:均衡(?:调整|模式)|Turbo)\)|均衡(?:调整|模式))?/);
                if (postM) balanceMult = postM[1];
            }
        }
        if (matched && minutes > 0) {
            // 基础组：时长 + 任务倍率（不着色）+ 惩罚倍率（spend 不利红）
            const baseItems = [`${minutes}分钟`];
            if (taskMultiplier !== 1) baseItems.push(`×${taskMultiplier}`);
            baseItems.push(coloredMultiplier(penaltyMultiplier, 'spend'));
            detail = renderFormulaDetail(baseItems, [], balanceMult, transaction.type || 'earn');
            title = appendDeviceSuffixIfMissing(transaction, title);
        } else {
            const simpleMatch = desc.match(/^自动补录:\s*(.+?)(?:\s*\(|$)/);
            title = simpleMatch ? simpleMatch[1].trim() : desc.replace('自动补录:', '').trim();
            const bracketMatch = desc.match(/\(([^)]+)\)/);
            if (bracketMatch) detail = bracketMatch[1];
            title = appendDeviceSuffixIfMissing(transaction, title);
        }
        return finalizeResult({ title, detail, icon: '🤖', warning, isBackdate: true, isTarget, hasHabitBonus });
    }

    // 自动修正: 任务名 (多记录X分钟, ×任务倍率×惩罚倍率返还/扣减) 或 (多记录X分钟, ×惩罚倍率返还/扣减)
    // earn多记 → 扣减(×1.2)，spend多记 → 返还(×0.8)
    //   [v9.36.x] 去冗余文字（多记/返还/扣减等），详情行改为纯式子：时长 × 任务倍率 × 惩罚倍率 × 外层倍率
    //   [v9.36.x] 兼容生成端在括号内追加的外层倍率标签（与自动补录一致，旧正则因以"返还)/扣减)"结尾失配）
    if (desc.startsWith('自动修正:')) {
        let taskMultiplier = 1, penaltyMultiplier = 1, minutes = 0, isReturn = false, balanceMult = '', matched = false;
        // 宽松主匹配：标题 + 分钟 + 括号内全部内容（贪婪匹配到最后一个右括号，容忍尾部标签）
        const m = desc.match(/^自动修正:\s*(.+?)\s*\(多记录(\d+)分钟,\s*(.+)\)\s*$/);
        if (m) {
            title = m[1].trim();
            minutes = parseInt(m[2]);
            const inner = m[3].trim();
            const penM = inner.match(/[×x]([\d.]+)(返还|扣减)/);
            if (penM) {
                penaltyMultiplier = parseFloat(penM[1]);
                isReturn = penM[2] === '返还';
                matched = true;
                // 任务倍率：惩罚倍率之前可能还有 ×N（任务倍率）
                const pre = inner.slice(0, penM.index).trim();
                const preM = pre.match(/[×x]([\d.]+)\s*$/);
                if (preM) taskMultiplier = parseFloat(preM[1]);
                // 外层倍率：惩罚倍率之后的 ×N（可能带 均衡调整/Turbo 标签，带不带括号均可）
                const post = inner.slice(penM.index + penM[0].length).trim();
                const postM = post.match(/^[×x]([\d.]+)\s*(?:\((?:均衡(?:调整|模式)|Turbo)\)|均衡(?:调整|模式))?/);
                if (postM) balanceMult = postM[1];
            }
        }
        if (matched && minutes > 0) {
            // 惩罚倍率着色：返还是 earn 有利用蓝，扣减是 spend 不利用红
            const effectiveType = isReturn ? 'earn' : 'spend';
            const baseItems = [`${minutes}分钟`];
            if (taskMultiplier !== 1) baseItems.push(`×${taskMultiplier}`);
            baseItems.push(coloredMultiplier(penaltyMultiplier, effectiveType));
            detail = renderFormulaDetail(baseItems, [], balanceMult, transaction.type || effectiveType);
            title = appendDeviceSuffixIfMissing(transaction, title);
        } else {
            const simpleMatch = desc.match(/^自动修正:\s*(.+?)(?:\s*\(|$)/);
            title = simpleMatch ? simpleMatch[1].trim() : desc.replace('自动修正:', '').trim();
            const bracketMatch = desc.match(/\(([^)]+)\)/);
            if (bracketMatch) detail = bracketMatch[1];
            title = appendDeviceSuffixIfMissing(transaction, title);
        }
        return finalizeResult({ title, detail, icon: '🔧', warning, isBackdate: false, isTarget, hasHabitBonus });
    }
    
    // 设置目标的任务（包含"达标奖励"）+ 可能有习惯奖励
    // 例如: "完成习惯: 腿部拉伸 (30分6秒 × 1) + 15分 达标奖励"
    // 例如: "补录: 腿部拉伸 (38分 × 1) + 15分 达标奖励"
    // 例如: "完成习惯: 腿部拉伸 (30分45秒 × 1) + 15分 达标奖励 (含习惯奖励 30分) ×0.9 (均衡调整)"
    if (desc.includes('达标奖励')) {
        // [v7.4.0] 增加对均衡调整的匹配
        // [v9.34.1] 尾部放宽：均衡/Turbo 后缀可能带"含达标奖励"提示（如 "×1.5 (Turbo含达标奖励)"）
        const match = desc.match(/^[^:]+:\s*(.+?)\s*\(([^)]+)\)\s*\+\s*(.+?)\s*达标奖励(?:\s*\(含习惯奖励\s*(.+?)\))?(?:\s*[×x]([\d.]+)\s*\((?:均衡调整|Turbo)(?:含[^)]*)?\))?/);
        if (match) {
            title = match[1].trim();
            const timeDetail = match[2].trim();
            const targetBonus = match[3] ? match[3].trim() : '';
            const habitBonus = match[4] ? match[4].trim() : '';
            const balanceMult = match[5] ? match[5] : '';
            // [v7.4.0] 解析时间详情中的倍率，任务倍率不着色
            const timeMatch = timeDetail.match(/^(.+?)\s*[×x]\s*([\d.]+)$/);
            // [v9.34.1] 基础组（时间 × 任务倍率，≥2 项时圆括号包裹）
            let baseItems = [];
            if (timeMatch) {
                baseItems.push(normalizeTimedDurationText(timeMatch[1]));
                if (parseFloat(timeMatch[2]) !== 1) {
                    baseItems.push(`×${timeMatch[2]}`); // 任务倍率不着色
                }
            } else {
                baseItems.push(normalizeTimedDurationText(timeDetail));
            }
            // [v9.34.1] 总和组加项：达标（蓝 bonus-target）/ 习惯（金黄 bonus-habit）
            let addItems = [];
            // [v7.4.0] 达标奖励用蓝色 +Xmin，删除"达标"字样
            if (targetBonus) {
                addItems.push({ text: targetBonus, cls: 'bonus-target' });
            }
            // [v7.4.0] 习惯奖励用黄色 +Xmin，删除"习惯"字样
            if (habitBonus) {
                // [v9.34.x-fix] 描述文案中的习惯奖励已改为显示入账值（P2-2），但详情行保持原值口径
                // （各分量原值 × 末尾倍率 = 入账值），需从 balanceAdjust.habitBonus 还原原值，
                // 否则"(原值分量+入账分量)×倍率"心算不一致；旧记录无 habitBonus 字段则不受影响
                let habitBonusDisplay = habitBonus;
                const _hbOriginal = transaction?.balanceAdjust?.habitBonus;
                if (typeof _hbOriginal === 'number' && _hbOriginal > 0) {
                    habitBonusDisplay = formatTime(_hbOriginal);
                }
                addItems.push({ text: habitBonusDisplay, cls: 'bonus-habit' });
            }
            // [v9.34.1] 统一渲染：基础组 + 加项 → 总和组方括号，末尾追加外层倍率（着色）
            detail = renderFormulaDetail(baseItems, addItems, balanceMult, 'earn');
            icon = '🎯';
        }
        return finalizeResult({ title, detail, icon, warning, isBackdate, isTarget: true, hasHabitBonus });
    }
    
    // 习惯任务（含习惯奖励但无达标）
    // 例如: "完成习惯: 晚上刷牙 (含习惯奖励 30分)"
    // 例如: "完成习惯: 晚上刷牙 (含习惯奖励 30分) ×0.9 (均衡调整)"
    if (desc.includes('含习惯奖励')) {
        // [v7.4.0] 增加对均衡调整的匹配（兼容均衡调整在前/后）
        let match = desc.match(/^[^:]+:\s*(.+?)\s*\(含习惯奖励\s*(.+?)\)(?:\s*[×x]([\d.]+)\s*\((?:均衡调整|Turbo)\))?/);
        let balanceMult = '';
        let habitBonusText = '';
        if (match) {
            title = match[1].trim();
            habitBonusText = match[2].trim();
            balanceMult = match[3] ? match[3] : '';
        } else {
            const altMatch = desc.match(/^[^:]+:\s*(.+?)\s*[×x]([\d.]+)\s*\((?:均衡调整|Turbo)\)\s*\(含习惯奖励\s*(.+?)\)/);
            if (altMatch) {
                title = altMatch[1].trim();
                balanceMult = altMatch[2] ? altMatch[2] : '';
                habitBonusText = altMatch[3].trim();
            }
        }
        // [v9.34.x-fix] 描述文案中的习惯奖励已改为显示入账值（P2-2），但详情行保持原值口径：
        // 分量原值 × 末尾倍率 = 入账值。若不还原，会显示成"基础(原值) + 奖励(入账值) ×倍率"，
        // 用户心算结果与实际入账不符（仅均衡/Turbo 倍率≠1 时出现）。旧记录无 habitBonus 字段 → 不受影响
        const _habitBonusOriginal = transaction?.balanceAdjust?.habitBonus;
        if (typeof _habitBonusOriginal === 'number' && _habitBonusOriginal > 0) {
            habitBonusText = formatTime(_habitBonusOriginal);
        }
        if (title) {
            
            // [v7.8.1] 优先使用 balanceAdjust 对象中的精确数据
            let baseSeconds = 0;
            const habitSeconds = parseDurationTextToSeconds(habitBonusText);
            
            if (transaction.balanceAdjust && typeof transaction.balanceAdjust === 'object') {
                // 新格式：包含 baseReward 字段
                if (typeof transaction.balanceAdjust.baseReward === 'number') {
                    baseSeconds = transaction.balanceAdjust.baseReward;
                } else if (typeof transaction.balanceAdjust.originalAmount === 'number') {
                    // 有 originalAmount 但无 baseReward（过渡格式）
                    // [v7.9.10] 手动补录：originalAmount 为基础奖励本身，不应再减去习惯奖励
                    if (isBackdate) {
                        baseSeconds = transaction.balanceAdjust.originalAmount;
                    } else {
                        baseSeconds = Math.max(transaction.balanceAdjust.originalAmount - habitSeconds, 0);
                    }
                }
            } else if (balanceMult) {
                // 旧格式：从 amount 和倍率反推原始金额
                const mult = parseFloat(balanceMult);
                const originalTotal = Math.round(transaction.amount / mult);
                baseSeconds = Math.max(originalTotal - habitSeconds, 0);
            } else {
                // 无均衡调整的情况
                baseSeconds = Math.max(transaction.amount - habitSeconds, 0);
            }
            
            // [v7.4.0] 习惯奖励用黄色，删除"习惯"字样
            // [v9.34.1] 基础组（纯时间）+ 习惯加项 → 总和组方括号，末尾追加外层倍率（着色）
            if (!balanceMult && transaction.balanceAdjust && typeof transaction.balanceAdjust.multiplier === 'number') {
                balanceMult = transaction.balanceAdjust.multiplier.toString();
            }
            detail = renderFormulaDetail([formatTime(baseSeconds)], [{ text: habitBonusText, cls: 'bonus-habit' }], balanceMult, 'earn');
        }
        return finalizeResult({ title, detail, icon, warning, isBackdate, isTarget, hasHabitBonus: true });
    }
    
    // 普通习惯（无任何奖励）或 reward 类型
    // 例如: "完成习惯: 哑铃站姿弯举"
    // 例如: "完成任务: 阅读30分钟 (30分6秒 × 1)"
    // 例如: "完成任务: 阅读30分钟 (原30分 ×0.9 均衡调整)"
    // 例如: "完成习惯: 吃饱饭 ×0.9 (均衡调整)"  [v7.8.1 新增]
    if (desc.startsWith('完成习惯:') || desc.startsWith('完成任务:') || desc.startsWith('任务未达标:')) {
        const balanceSuffixMatch = desc.match(/\s*[×x]([\d.]+)\s*\((?:均衡(?:调整|模式)|Turbo)\)\s*$/);
        const suffixBalanceMult = balanceSuffixMatch ? balanceSuffixMatch[1] : '';
        // [v7.8.1] 修复：先检查是否有 "×倍率 (均衡调整)" 后缀在括号之前
        // 新格式: "完成习惯: 任务名 ×0.9 (均衡调整)" / "×1.5 (Turbo)"
        // [v9.34.1] 标题防污染：排除含括号的描述（如 "(15分 × 0.5) ×1.5 (Turbo)" 走下方分支解析）
        const balanceEndMatch = desc.match(/^[^:]+:\s*([^（(]+?)\s*[×x]([\d.]+)\s*\((?:均衡(?:调整|模式)|Turbo)\)$/);
        if (balanceEndMatch) {
            title = balanceEndMatch[1].trim();
            const balanceMult = balanceEndMatch[2];
            // 从 balanceAdjust 或 amount 反推原始金额
            let originalAmount = transaction.amount;
            if (transaction.balanceAdjust && typeof transaction.balanceAdjust === 'object' && 
                typeof transaction.balanceAdjust.originalAmount === 'number') {
                originalAmount = transaction.balanceAdjust.originalAmount;
            } else {
                originalAmount = Math.round(transaction.amount / parseFloat(balanceMult));
            }
            detail = renderFormulaDetail([formatTime(originalAmount)], [], balanceMult, 'earn');
            return finalizeResult({ title, detail, icon, warning, isBackdate, isTarget, hasHabitBonus });
        }
        
        const match = desc.match(/^[^:]+:\s*(.+?)(?:\s*[（(]|$)/);
        if (match) {
            title = match[1].trim();
            // [v7.4.0] 检查均衡调整格式: (原Xmin ×倍率 均衡调整)
            const balanceMatch = desc.match(/[（(]原(.+?)\s*[×x]([\d.]+)\s*(?:均衡调整|Turbo)[）)]/);
            // [v7.9.6] 检查任务倍率格式: (时间 × 倍率)
            const taskMultMatch = desc.match(/[（(]([^）)]+?)\s*[×x]\s*([\d.]+)[）)]/);
            
            if (balanceMatch && taskMultMatch) {
                // [v7.9.6] 同时有任务倍率和均衡倍率
                // [v9.34.1] 基础组圆括号 (时间×任务倍率)，末尾追加外层倍率（着色）
                const taskMult = parseFloat(taskMultMatch[2]);
                const balanceMult = balanceMatch[2];
                const baseItems = [normalizeTimedDurationText(taskMultMatch[1])]; // 原始时间
                if (taskMult !== 1) {
                    baseItems.push(`×${taskMultMatch[2]}`); // 任务倍率不着色
                }
                detail = renderFormulaDetail(baseItems, [], balanceMult, transType || 'earn');
            } else if (balanceMatch) {
                detail = `${normalizeTimedDurationText(balanceMatch[1])} ${coloredMultiplier(balanceMatch[2], 'earn')}`;
            } else {
                // 检查普通括号内容（如时间×倍率）
                const bracketMatch = desc.match(/[（(]([^）)]+)[）)]/);
                if (bracketMatch) {
                    const bracketContent = bracketMatch[1].trim();
                    // 解析 时间 × 倍率 格式
                    const timeMultMatch = bracketContent.match(/^(.+?)\s*[×x]\s*([\d.]+)$/);
                    if (timeMultMatch) {
                        // [v9.34.1] 基础组圆括号 (时间×任务倍率)，末尾追加外层倍率（着色）
                        const mult = parseFloat(timeMultMatch[2]);
                        const baseItems = [normalizeTimedDurationText(timeMultMatch[1])];
                        if (mult !== 1) {
                            baseItems.push(`×${timeMultMatch[2]}`); // 任务倍率不着色
                        }
                        detail = renderFormulaDetail(baseItems, [], suffixBalanceMult, transType || 'earn');
                    } else {
                        detail = normalizeTimedDurationText(bracketContent);
                        if (suffixBalanceMult) {
                            detail = `${detail} ${coloredMultiplier(suffixBalanceMult, transType || 'earn')}`;
                        }
                    }
                } else {
                    // 无括号，显示获得的时间
                    detail = renderFormulaDetail([formatTime(transaction.amount)], [], suffixBalanceMult, transType || 'earn');
                }
            }
        }
        // [v7.9.10] 手动补录计时类兜底：确保详情显示“实际时长 × 任务倍率 (+均衡倍率)”
        if (isBackdate && (!detail || !detail.includes('×'))) {
            const task = transaction?.taskId ? tasks.find(t => t.id === transaction.taskId) : null;
            if (task && ['continuous'].includes(task.type)) {
                // [v9.15.2] 同 buildBackdateDetail：优先用补录时的历史倍率
                const taskMult = transaction.taskMultiplierAtCreate ?? task.multiplier ?? 1;
                let baseSeconds = transaction.amount;
                if (transaction.balanceAdjust && typeof transaction.balanceAdjust.originalAmount === 'number') {
                    baseSeconds = transaction.balanceAdjust.originalAmount;
                }
                const timeSeconds = taskMult ? Math.round(baseSeconds / taskMult) : baseSeconds;
                // [v9.34.1] 兜底同样走统一公式渲染：基础组圆括号 + 末尾外层倍率（着色）
                const baseItems = [formatTimeNoSeconds(timeSeconds)];
                if (taskMult !== 1) {
                    baseItems.push(`×${taskMult}`);
                }
                detail = renderFormulaDetail(baseItems, [], suffixBalanceMult, transType || 'earn');
            }
        }
        return finalizeResult({ title, detail, icon, warning, isBackdate, isTarget, hasHabitBonus });
    }
    
    // 检测负余额惩罚
    const hasPenalty = desc.includes('余额不足') || desc.includes('历史余额不足') || desc.includes('负余额预警') || hasHistoricalPenaltyFlag || hasNegativeBalanceWarningFlag;
    if (hasPenalty) warning = true;
    
    // [v7.4.0] 检查戒除挑战成功格式
    // 例如: "戒除挑战成功: 任务名 (额度 30/60) ×0.9 (均衡调整)"
    if (desc.startsWith('戒除挑战成功:')) {
        const match = desc.match(/^戒除挑战成功:\s*(.+?)\s*\(额度\s*(\d+)\/(\d+)\)(?:\s*[×x]([\d.]+)\s*\((?:均衡调整|Turbo)\))?/);
        if (match) {
            title = match[1].trim();
            const used = match[2];
            const limit = match[3];
            const balanceMult = match[4] ? match[4] : '';
            let detailParts = [`${used}/${limit}`];
            if (balanceMult) {
                detailParts.push(coloredMultiplier(balanceMult, 'earn'));
            }
            detail = detailParts.join(' ');
            return finalizeResult({ title, detail, icon: '🛡️', warning, isBackdate, isTarget, hasHabitBonus });
        }
    }
    
    // 通用格式: "前缀: 任务名 (详情1) (详情2)..."
    // 例如: "补录: 看视频 (30分 × 1.0) (历史余额不足, 1.2倍消耗)"
    // 例如: "补录: 任务名 (30分 × 1) ×0.9 (均衡调整)"
    // 例如: "兑换项目: 涩涩 (余额不足, 1.2倍消耗)"
    const mainMatch = desc.match(/^([^:：]+)[:：]\s*(.+)$/);
    if (mainMatch) {
        const prefix = mainMatch[1].trim(); // 补录、兑换项目等
        let rest = mainMatch[2].trim();
        
        // [v7.4.0] 先检查末尾的均衡调整 / turbo
        const balanceEndMatch = rest.match(/\s*[×x]([\d.]+)\s*\((?:均衡调整|Turbo)\)$/);
        let balanceMult = '';
        if (balanceEndMatch) {
            balanceMult = balanceEndMatch[1];
            rest = rest.replace(/\s*[×x][\d.]+\s*\((?:均衡调整|Turbo)\)$/, '');
        }
        
        // 提取所有括号内容
        const bracketMatches = rest.match(/\([^)]+\)/g) || [];
        // 任务名是括号之前的部分
        const taskName = rest.replace(/\s*\([^)]+\)/g, '').trim();
        
        title = taskName;
        
        // 判断交易类型：补录/兑换等
        const effectiveType = (prefix === '兑换项目' || prefix === '兑换') ? 'spend' : transType;
        
        // 合并括号内容作为详情
        if (bracketMatches.length > 0) {
            // 去掉括号
            let details = bracketMatches.map(b => b.slice(1, -1));
            
            // 检查是否有负余额惩罚：(时间 × 倍率) + (余额不足, 1.2倍消耗)
            const timeMatch = details[0] ? details[0].match(/^(.+?)\s*[×x]\s*([\d.]+)$/) : null;
            const penaltyMatch = details.find(d => d.includes('余额不足') || d.includes('历史余额不足'));
            
            if (timeMatch && penaltyMatch) {
                // [v7.4.0] 合并为: 时间 × 倍率(不着色) × 惩罚(红色)
                const penaltyMultiplier = penaltyMatch.match(/([\d.]+)倍/);
                const penalty = penaltyMultiplier ? penaltyMultiplier[1] : '1.2';
                const extraDetails = details.filter(d => d !== details[0] && d !== penaltyMatch);
                let abstinenceMultiplier = '';
                let detailParts = [normalizeTimedDurationText(timeMatch[1])];
                if (parseFloat(timeMatch[2]) !== 1) {
                    detailParts.push(`×${timeMatch[2]}`); // 任务倍率不着色
                }
                // [v7.24.1] 保留并格式化戒除专属倍率（额度/动态）
                extraDetails.forEach(d => {
                    const formatted = formatAbstinenceMultiplierDetail(d, effectiveType || 'spend');
                    if (formatted) abstinenceMultiplier = formatted;
                });
                detailParts.push(coloredMultiplier(penalty, 'spend')); // 惩罚总是不利的
                if (balanceMult) {
                    detailParts.push(coloredMultiplier(balanceMult, effectiveType));
                }
                if (abstinenceMultiplier) {
                    // 戒除倍率固定放在倍率序列最后
                    detailParts.push(abstinenceMultiplier);
                }
                detail = detailParts.join(' ');
            } else if (penaltyMatch && !timeMatch) {
                // [v7.24.1] 无时间项但有惩罚：保留戒除专属倍率并统一渲染惩罚倍率
                const penaltyMultiplier = penaltyMatch.match(/([\d.]+)倍/);
                const penalty = penaltyMultiplier ? parseFloat(penaltyMultiplier[1]) : 1.2;
                const nonPenaltyDetails = details.filter(d => d !== penaltyMatch);

                if (nonPenaltyDetails.length === 0) {
                    // 仅惩罚信息（如：兑换项目 + 余额不足）
                    const originalAmount = Math.round(transaction.amount / penalty);
                    detail = `${formatTime(originalAmount)} ${coloredMultiplier(penalty.toString(), 'spend')}`;
                } else {
                    let detailParts = [];
                    let abstinenceMultiplier = '';
                    for (const d of nonPenaltyDetails) {
                        const cleaned = d.replace(/\s*(?:均衡调整|Turbo)\s*/g, '').replace(/\s*原\s*/g, '').trim();
                        if (cleaned) {
                            const formatted = formatAbstinenceMultiplierDetail(cleaned, effectiveType || 'spend');
                            if (formatted) {
                                abstinenceMultiplier = formatted;
                            } else {
                                detailParts.push(normalizeTimedDurationText(cleaned));
                            }
                        }
                    }
                    detailParts.push(coloredMultiplier(penalty.toString(), 'spend'));
                    if (balanceMult) {
                        detailParts.push(coloredMultiplier(balanceMult, effectiveType));
                    }
                    if (abstinenceMultiplier) {
                        // 戒除倍率固定放在倍率序列最后
                        detailParts.push(abstinenceMultiplier);
                    }
                    detail = detailParts.join(' ');
                }
            } else {
                // [v7.4.0] 普通情况：任务倍率不着色
                let detailParts = [];
                let abstinenceMultiplier = '';
                for (const d of details) {
                    const tmMatch = d.match(/^(.+?)\s*[×x]\s*([\d.]+)$/);
                    if (tmMatch) {
                        if (parseFloat(tmMatch[2]) !== 1) {
                            detailParts.push(`${normalizeTimedDurationText(tmMatch[1])} ×${tmMatch[2]}`); // 任务倍率不着色
                        } else {
                            detailParts.push(normalizeTimedDurationText(tmMatch[1])); // ×1 不显示
                        }
                    } else {
                        // 非时间×倍率格式，过滤掉"均衡调整"等文字
                        const cleaned = d.replace(/\s*(?:均衡调整|Turbo)\s*/g, '').replace(/\s*原\s*/g, '').trim();
                        if (cleaned) {
                            const formatted = formatAbstinenceMultiplierDetail(cleaned, effectiveType || 'spend');
                            if (formatted) {
                                abstinenceMultiplier = formatted;
                            } else {
                                detailParts.push(normalizeTimedDurationText(cleaned));
                            }
                        }
                    }
                }
                // 均衡调整前不加·，用空格连接
                let mainDetail = detailParts.join(' ');
                if (balanceMult) {
                    detail = mainDetail + ' ' + coloredMultiplier(balanceMult, effectiveType);
                } else {
                    detail = mainDetail;
                }
                if (abstinenceMultiplier) {
                    // 戒除倍率固定放在倍率序列最后
                    detail = detail ? `${detail} ${abstinenceMultiplier}` : abstinenceMultiplier;
                }
            }
        } else if (balanceMult) {
            // 无括号但有均衡调整
            detail = `${formatTime(transaction.amount)} ${coloredMultiplier(balanceMult, effectiveType)}`;
        }

        // [v7.24.1] 按次消费详情兜底：若仅有倍率，自动补上基础时长
        if (prefix === '兑换项目' || prefix === '兑换') {
            detail = ensureInstantRedeemBase(detail);
        }

        // [v7.9.10] 手动补录计时类兜底（通用分支）
        if (isBackdate && (!detail || !detail.includes('×'))) {
            const task = transaction?.taskId ? tasks.find(t => t.id === transaction.taskId) : null;
            if (task && ['continuous'].includes(task.type)) {
                const taskMult = task.multiplier || 1;
                let baseSeconds = transaction.amount;
                if (transaction.balanceAdjust && typeof transaction.balanceAdjust.originalAmount === 'number') {
                    baseSeconds = transaction.balanceAdjust.originalAmount;
                }
                const timeSeconds = taskMult ? Math.round(baseSeconds / taskMult) : baseSeconds;
                let fallbackDetail = formatTimeNoSeconds(timeSeconds);
                if (taskMult !== 1) {
                    fallbackDetail += ` ×${taskMult}`;
                }
                if (balanceMult) {
                    fallbackDetail += ` ${coloredMultiplier(balanceMult, effectiveType)}`;
                }
                detail = fallbackDetail;
            }
        }
    } else {
        // 无前缀格式，直接使用
        title = desc;
    }
    
    return finalizeResult({ title, detail, icon, warning, isBackdate, isTarget, hasHabitBonus });
}

// [v7.9.10] 每日详情图例说明
function showDayDetailLegend() {
    showInfoModal('每日详情说明', `
        <div style="text-align: left; font-size: 0.9rem; line-height: 1.7;">
            <p style="margin-bottom: 8px;"><strong>图标说明</strong></p>
            <ul style="margin: 0 0 16px 18px; padding-left: 8px; color: var(--text-color-light); line-height: 1.8;">
                <li>⚠️ 负余额消费</li>
                <li>⭐ 含习惯奖励</li>
                <li>🎯 达标奖励</li>
                <li>🤖 自动补录</li>
                <li>🔧 自动修正</li>
                <li>📆 手动补录</li>
                <li>📱 屏幕时间记录</li>
                <li>😴 睡眠记录</li>
            </ul>
            <p style="margin-bottom: 8px;"><strong>颜色与倍率</strong></p>
            <ul style="margin: 0 0 6px 18px; padding-left: 8px; color: var(--text-color-light); line-height: 1.8;">
                <li><span class="multiplier-good">×1.1</span> 有利倍率（奖励更高/消耗更低）</li>
                <li><span class="multiplier-bad">×1.1</span> 不利倍率（奖励更低/消耗更高）</li>
                <li><span class="bonus-target">+30分钟</span> 达标奖励加成</li>
                <li><span class="bonus-habit">+15分钟</span> 习惯奖励加成</li>
            </ul>
        </div>
    `);
}

// [原版] 活动日历的每日详情（交易列表版）[v9.26.0] 恢复原版结构：汇总行 + 饼图 + 交易列表 + ⇄切换时间流图
function showDayDetails(localDateStr) { 
    const modal = document.getElementById('dayDetailModal'); 
    modal.classList.remove('flow-mode');
    const title = document.getElementById('dayDetailModalTitle'); 
    const content = document.getElementById('dayDetailContent'); 
    content.onscroll = null;
    
    title.innerHTML = `
        <div style="display:flex; align-items:center; gap:6px;">
             <button class="view-switch-btn" onclick="event.stopPropagation();showDayFlowChart('${localDateStr}')" title="切换到时间流图">⇄</button>
             <span>${localDateStr} 详情</span>
             <button class="info-button" onclick="event.stopPropagation();showDayDetailLegend()" aria-label="每日详情说明">?</button>
        </div>
    `;
    
    const dayTransactions = transactions.filter(t => !t.undone && getLocalDateString(t.timestamp) === localDateStr).sort((a, b) => getTs(b) - getTs(a));  
    const screenTimeProjection = computeScreenTimeProjection(localDateStr, dayTransactions);
    const interestProjection = computeInterestProjection(localDateStr, dayTransactions);
    const pieProjections = [screenTimeProjection, interestProjection].filter(Boolean);

    if (dayTransactions.length === 0 && pieProjections.length === 0) { 
        content.innerHTML = '<div class="empty-message">本日无活动记录</div>'; 
        modal.classList.add('show'); 
        return; 
    } 
    const dailyEarned = dayTransactions.reduce((sum, t) => sum + (t.type === 'earn' ? t.amount : (!t.type && t.amount > 0 ? t.amount : 0)), 0); 
    const dailySpent = dayTransactions.reduce((sum, t) => sum + (t.type === 'spend' ? t.amount : (!t.type && t.amount < 0 ? Math.abs(t.amount) : 0)), 0); 
    const dailyNet = dailyEarned - dailySpent; 
    const netClass = dailyNet > 0 ? 'positive' : (dailyNet < 0 ? 'negative' : ''); 
    const netSign = dailyNet > 0 ? '+' : ''; 
    let summaryHtml = `<div class="day-detail-section-title">📈 今日收支</div><div class="day-detail-summary-row">
                        <div class="day-detail-summary-cell">
                            <div class="label label-earn">获得</div>
                            <div class="value value-fluid positive">${formatTime(dailyEarned)}</div>
                        </div>
                        <div class="day-detail-summary-cell">
                            <div class="label label-spend">消费</div>
                            <div class="value value-fluid negative">${formatTime(dailySpent)}</div>
                        </div>
                        <div class="day-detail-summary-cell net">
                            <div class="label label-net">净值</div>
                            <div class="value value-fluid ${netClass}">${netSign}${formatTime(dailyNet)}</div>
                        </div>
                    </div>`; 
    let listHtml = dayTransactions.map(transaction => { 
        const isPositive = transaction.type === 'earn' || (!transaction.type && transaction.amount > 0); 
        const amount = Math.abs(transaction.amount); 
        const parsed = parseTransactionDescription(transaction);
        let descLine1 = parsed.title;
        let descLine2 = parsed.detail;
        const hasWarning = parsed.warning;
        let iconPrefix = '';
        if (hasWarning) iconPrefix += '⚠️';
        if (parsed.hasHabitBonus) iconPrefix += '⭐';
        if (parsed.isTarget && parsed.icon === '🎯') iconPrefix += '🎯';
        if (parsed.icon === '🤖' || parsed.icon === '🔧' || parsed.icon === '📱' || parsed.icon === '😴' || parsed.icon === '💤') {
            iconPrefix += parsed.icon;
        } else if (parsed.isBackdate) {
            iconPrefix += '📆';
        }
        if (iconPrefix) iconPrefix += ' ';
        descLine1 = iconPrefix + descLine1;
        // [v9.41.2] 第三行统一为「时间段」：
        //   · 持续类任务 → 起止分段（显著暂停 ≥10 分钟切段，短暂停不切）
        //   · 夜间睡眠 / 小睡 → 入睡~醒来（第二行只留时长与倍率，避免重复）
        //   · 其余 / 时刻未知 → 沿用原逻辑（—:— 或单一时刻）
        const isSleepTx = parsed.icon === '😴' || parsed.icon === '💤';
        const sleepRange = isSleepTx ? getSleepRecordTimeRange(transaction) : null;
        if (sleepRange && descLine2) {
            // 去掉第二行开头的重复区间（如「22:30~06:30 8小时」→「8小时」）
            descLine2 = descLine2.replace(/^\s*\d{1,2}:\d{2}\s*[~～]\s*\d{1,2}:\d{2}\s*/, '').trim();
        }
        const txTaskForRange = transaction.taskId ? tasks.find(x => x.id === transaction.taskId) : null;
        const continuousSegments = getContinuousTaskSegments(transaction, txTaskForRange);
        const timeStr = sleepRange
            ? `${formatSleepTimeHM(sleepRange.startMs)}~${formatSleepTimeHM(sleepRange.endMs)}`
            : ((continuousSegments && continuousSegments.length)
                ? continuousSegments.map(s => `${formatTimeHM(new Date(s.startMs))}~${formatTimeHM(new Date(s.endMs))}`).join('、')
                : formatRecordTimeHM(transaction));
        return `<div class="history-item">
                    <div class="history-info" title="${transaction.description}">
                        <div class="history-description">
                            <div class="desc-line-1">${descLine1}</div>
                            ${descLine2 ? `<div class="desc-line-2">${descLine2}</div>` : ''}
                        </div>
                        <div class="history-time">${timeStr}</div>
                    </div>
                    <div class="history-amount-wrapper">
                        <div class="history-amount ${isPositive ? 'positive' : 'negative'}">${isPositive ? '+' : '-'}${formatTime(amount)}</div>
                    </div>
                </div>`; 
    }).join(''); 
    // [v9.26.0] 饼图标题（有内容才显示）；交易明细不加标题直接列出
    const pieRendered = renderDayDetailPie(pieProjections.length > 0 ? dayTransactions.concat(pieProjections) : dayTransactions);
    const pieHtml = pieRendered ? `<div class="day-detail-section-title">🥧 时间分配</div>${pieRendered}` : '';
    content.innerHTML = summaryHtml + pieHtml + listHtml;
    modal.classList.add('show');
    content.scrollTop = 0;
}

// [v9.25.0-fix2] 计算指定日期屏幕时间预计收益（与自动结算逻辑一致，但不入账，仅用于饼图展示）
// 返回虚拟 transaction 对象（含 isProjection: true），或 null（不需要注入）
function computeScreenTimeProjection(localDateStr, dayTransactions) {
    try {
        // 前置条件：屏幕时间管理已启用 + Android 接口可用
        if (typeof screenTimeSettings === 'undefined' || !screenTimeSettings.enabled) return null;
        if (typeof Android === 'undefined' || !Android.getScreenTimeForDate) return null;
        if (typeof currentDeviceId === 'undefined' || !currentDeviceId) return null;
        // 仅对当天注入（未来日期无屏幕时间数据）
        const todayStr = getLocalDateString(new Date());
        if (localDateStr !== todayStr) return null;
        // 启用日期之后才计算
        if (screenTimeSettings.enabledDate && localDateStr < screenTimeSettings.enabledDate) return null;
        // 当日已存在屏幕时间结算记录 → 不注入（避免重复）
        const alreadySettled = dayTransactions.some(t =>
            t.screenTimeData && (t.screenTimeData.originalDate === localDateStr || t.screenTimeData.deviceId === currentDeviceId)
        );
        if (alreadySettled) return null;

        const usedMs = Android.getScreenTimeForDate(localDateStr, JSON.stringify(screenTimeSettings.whitelistApps || []));
        const usedMinutes = Math.floor(usedMs / 60000);
        if (usedMs <= 0 || usedMinutes <= 0) return null;

        const limitMinutes = screenTimeSettings.dailyLimitMinutes;
        const diff = limitMinutes - usedMinutes;             // 节省 = 正；超出 = 负
        const diffSeconds = diff * 60;
        const isReward = diff >= 0;
        let absAmount = Math.abs(diffSeconds);

        // [v7.3.0] 均衡 / [v9.34.0] turbo：earn 走统一获取倍率，spend 走统一消费倍率（与实际结算一致）
        if (isReward && typeof getEarnMultiplier === 'function') {
            const multiplier = getEarnMultiplier();
            if (multiplier !== 1.0) absAmount = Math.round(absAmount * multiplier);
        } else if (!isReward && typeof getSpendMultiplier === 'function') {
            const multiplier = getSpendMultiplier();
            if (multiplier !== 1.0) absAmount = Math.round(absAmount * multiplier);
        }
        // [v9.15.2→v9.34.0] 超限惩罚已取消：超出部分不再 ×1.2（与实际结算一致）
        if (absAmount <= 0) return null;

        const title = isReward ? '屏幕时间管理 节省奖励' : '屏幕时间管理 超出惩罚';
        return {
            type: isReward ? 'earn' : 'spend',
            amount: isReward ? absAmount : -absAmount,
            title: title,
            isProjection: true
        };
    } catch (e) {
        console.warn('[computeScreenTimeProjection]', e);
        return null;
    }
}

// [v9.25.0-fix3] 计算指定日期利息预计收益（与 settleDailyInterest 逻辑一致）
// 当日已结算（financeSettings.settledDates 含昨日）则不注入；仅对当日进行预计
function computeInterestProjection(localDateStr, dayTransactions) {
    try {
        if (typeof financeSettings === 'undefined' || !financeSettings.enabled) return null;
        // 仅对当天注入（历史日利息已结算）
        const todayStr = getLocalDateString(new Date());
        if (localDateStr !== todayStr) return null;
        // 当日已存在利息结算记录 → 不注入（避免重复）
        const alreadySettled = dayTransactions.some(t => t.systemType === 'interest');
        if (alreadySettled) return null;
        if (typeof currentBalance !== 'number' || currentBalance === 0) return null;

        // 复用 settleDailyInterest 中的纯函数 calculateDailyInterest
        let absAmount = 0;
        let isDeposit = false;
        if (currentBalance > 0 && financeSettings.depositEnabled) {
            absAmount = (typeof calculateDailyInterest === 'function')
                ? calculateDailyInterest(currentBalance, getFinanceRate('deposit'))
                : 0;
            isDeposit = true;
        } else if (currentBalance < 0 && financeSettings.loanEnabled) {
            absAmount = (typeof calculateDailyInterest === 'function')
                ? calculateDailyInterest(currentBalance, getFinanceRate('loan'))
                : 0;
            isDeposit = false;
        }
        if (absAmount <= 0) return null;

        return {
            type: isDeposit ? 'earn' : 'spend',
            amount: isDeposit ? absAmount : -absAmount,
            title: isDeposit ? '存款利息' : '贷款利息',
            isProjection: true
        };
    } catch (e) {
        console.warn('[computeInterestProjection]', e);
        return null;
    }
}

// [v9.25.0] 每日详情饼图：按任务标题聚合、Top5 + 其它
// 视觉规范：完全复用构成分析（renderSinglePie）的 .pie-chart* 体系
// 聚合口径：parseTransactionDescription(t).title 去掉 " · 设备名" 后缀；
// 系统级任务（屏幕时间/睡眠等）按方向（+earn/-spend）拆段，确保 earn/spend 色系正确
function renderDayDetailPie(dayTransactions) {
    if (!Array.isArray(dayTransactions) || dayTransactions.length === 0) return '';

    // 系统任务列表（与 buildTaskViewColorMap / 其它模块保持一致）
    const SYSTEM_TASK_NAMES = new Set([
        '屏幕时间管理', '睡眠时间管理', '小睡',
        '😴 睡眠时间管理', '💤 小睡', '夜间睡眠时间'
    ]);

    // [v9.26.0] 饼图显示名规范化：系统任务统一简称，去掉"超出惩罚/节省奖励"等后缀
    const PIE_DISPLAY_NAMES = {
        '屏幕时间管理': '屏幕时间',
        '屏幕时间管理 超出惩罚': '屏幕时间',
        '屏幕时间管理 节省奖励': '屏幕时间',
        '夜间睡眠时间': '睡眠时间',
        '睡眠时间管理': '睡眠时间',
        '😴 睡眠时间管理': '睡眠时间',
        '小睡': '小睡',
        '💤 小睡': '小睡'
    };
    // 规范化后的名称仍视为系统任务（保证方向拆段 + 配色正确）
    const NORMALIZED_SYSTEM_NAMES = new Set(['屏幕时间', '睡眠时间', '小睡', '存款利息', '贷款利息']);
    // [v9.26.0] 利息段固定色：金色=存款利息，红色=贷款利息
    const PIE_FIXED_COLORS = { '存款利息': '#FFC107', '贷款利息': '#F44336' };

    // 1) 聚合：key = `${title}|${direction}`（方向用于系统任务显示 +/- 标记，并保证配色正确）
    // 普通任务统一方向 '+'（聚合后只占一段）；系统任务 earn 与 spend 分开占段
    const buckets = new Map();
    dayTransactions.forEach(t => {
        // [v9.25.0-fix2] 虚拟记录（如屏幕时间预计奖励）：跳过 parseTransactionDescription，直接用 t.title
        const rawTitle = t.isProjection
            ? (t.title || '未命名')
            : (parseTransactionDescription(t).title || '未命名');
        let strippedTitle = rawTitle.split(' · ')[0].trim() || '未命名';
        // [v9.26.0] 规范化显示名（屏幕时间管理 超出惩罚 → 屏幕时间，夜间睡眠时间 → 睡眠时间）
        strippedTitle = PIE_DISPLAY_NAMES[strippedTitle] || strippedTitle;
        const abs = Math.abs(Number(t.amount) || 0);
        if (abs <= 0) return;
        const isEarn = (t.type ? t.type === 'earn' : (t.amount > 0));
        const isSystem = SYSTEM_TASK_NAMES.has(strippedTitle) || NORMALIZED_SYSTEM_NAMES.has(strippedTitle) || !!t.isSystem;
        const direction = isEarn ? '+' : '-';
        // 普通任务：key 直接用 title（避免一段任务被 + 和 - 拆成两段）
        // 系统任务：key = `${title}|${direction}`（按方向拆分，earn/spend 色系分别走）
        const key = isSystem ? `${strippedTitle}|${direction}` : strippedTitle;
        buckets.set(key, (buckets.get(key) || 0) + abs);
    });
    if (buckets.size === 0) return '';

    // 2) 排序：按聚合值降序，取 Top5；剩余并入"其它"
    const sorted = Array.from(buckets.entries()).sort((a, b) => b[1] - a[1]);
    const TOP_N = 5;
    const processedData = sorted.slice(0, TOP_N).map(([key, value]) => {
        const isSystem = key.includes('|');
        if (isSystem) {
            const [name, direction] = key.split('|');
            // [v9.26.0] 显示名不带方向后缀（负号由数值行体现）
            return { name: name, baseName: name, direction, value, isSystem: true };
        }
        return { name: key, baseName: key, direction: '+', value, isSystem: false };
    });
    const otherItems = sorted.slice(TOP_N);
    if (otherItems.length > 0) {
        processedData.push({
            name: '其它',
            baseName: '其它',
            direction: '+',
            value: otherItems.reduce((s, [, v]) => s + v, 0),
            isSystem: false
        });
    }

    const totalValue = processedData.reduce((s, d) => s + d.value, 0);
    if (totalValue <= 0) return '';

    // 3) 配色：按方向分别调用 buildTaskViewColorMap（earn/spend 各跑一遍）
    //    其它段用 OTHER_EARN_COLOR（蓝灰色，与构成分析一致）
    const otherEarnColor = (typeof OTHER_EARN_COLOR !== 'undefined' && OTHER_EARN_COLOR) || '#78909C';
    const otherSpendColor = (typeof OTHER_SPEND_COLOR !== 'undefined' && OTHER_SPEND_COLOR) || '#F48FB1';

    // [v9.25.0-fix] 系统任务（屏幕时间/睡眠等）的 category 在 buildTaskViewColorMap 内会被特殊处理
    // 但 v7.9.10 后 sleepData 任务标题已统一为"夜间睡眠时间"，buildTaskViewColorMap 不识别。
    // 这里手动给系统任务填上分类（与 buildTaskViewColorMap 的特殊分支语义对齐）：
    // 屏幕时间类 → screenTimeSettings.earnCategory / spendCategory
    // 睡眠类（睡眠时间管理 / 小睡 / 夜间睡眠时间） → sleepSettings.earnCategory / spendCategory
    function resolveSystemCategory(baseName, direction) {
        // [v9.26.0] 规范化后的名称匹配
        const isScreenTime = baseName === '屏幕时间' || baseName === '屏幕时间管理';
        const isSleep = baseName === '睡眠时间' || baseName === '小睡' ||
                        baseName === '睡眠时间管理' || baseName === '😴 睡眠时间管理' ||
                        baseName === '💤 小睡' || baseName === '夜间睡眠时间';
        if (isScreenTime && typeof screenTimeSettings !== 'undefined') {
            return direction === '+'
                ? (screenTimeSettings.earnCategory || (typeof SCREEN_TIME_CATEGORY !== 'undefined' ? SCREEN_TIME_CATEGORY : null))
                : (screenTimeSettings.spendCategory || (typeof SCREEN_TIME_CATEGORY !== 'undefined' ? SCREEN_TIME_CATEGORY : null));
        }
        if (isSleep && typeof sleepSettings !== 'undefined') {
            return direction === '+'
                ? (sleepSettings.earnCategory || (typeof SLEEP_CATEGORY !== 'undefined' ? SLEEP_CATEGORY : null))
                : (sleepSettings.spendCategory || (typeof SLEEP_CATEGORY !== 'undefined' ? SLEEP_CATEGORY : null));
        }
        return null;
    }

    // 收集 earn 段和 spend 段，分别查 taskColorMap
    const earnTaskItems = processedData.filter(d => d.name !== '其它' && d.direction === '+').map(d => {
        if (d.isSystem) {
            return { name: d.baseName, category: resolveSystemCategory(d.baseName, '+') };
        }
        const task = (typeof tasks !== 'undefined' && Array.isArray(tasks)) ? tasks.find(t => t.name === d.baseName) : null;
        return { name: d.baseName, category: task?.category || null };
    });
    const spendTaskItems = processedData.filter(d => d.name !== '其它' && d.direction === '-').map(d => {
        if (d.isSystem) {
            return { name: d.baseName, category: resolveSystemCategory(d.baseName, '-') };
        }
        const task = (typeof tasks !== 'undefined' && Array.isArray(tasks)) ? tasks.find(t => t.name === d.baseName) : null;
        return { name: d.baseName, category: task?.category || null };
    });
    const earnColorMap = (typeof buildTaskViewColorMap === 'function') ? buildTaskViewColorMap(earnTaskItems, 'earn') : new Map();
    const spendColorMap = (typeof buildTaskViewColorMap === 'function') ? buildTaskViewColorMap(spendTaskItems, 'spend') : new Map();

    processedData.forEach(d => {
        if (d.name === '其它') {
            d.color = otherEarnColor;
        } else if (PIE_FIXED_COLORS[d.baseName]) {
            // [v9.26.0] 利息段固定色
            d.color = PIE_FIXED_COLORS[d.baseName];
        } else if (d.direction === '-') {
            d.color = spendColorMap.get(d.baseName) || otherSpendColor;
        } else {
            d.color = earnColorMap.get(d.baseName) || otherEarnColor;
        }
    });

    // 4) conic-gradient 拼接（与构成分析一致）
    let currentAngle = 0;
    const gradientParts = processedData.map(d => {
        const percent = (d.value / totalValue) * 100;
        const startAngle = currentAngle;
        const endAngle = currentAngle + percent;
        currentAngle = endAngle;
        return `${d.color} ${startAngle}% ${endAngle}%`;
    });
    const conicGradient = `conic-gradient(from 0deg, ${gradientParts.join(', ')})`;

    // 5) 图例：[v9.25.0-fix] 已删除（任务名通过扇区内标签展示）

    // 6) 中心三行：总时长 / X小时 / Y分（与构成分析一致）
    const totalMinutes = Math.max(0, Math.round(totalValue / 60));
    const totalHoursPart = Math.floor(totalMinutes / 60);
    const totalMinutesPart = totalMinutes % 60;
    const centerHTML = `<div class="pie-chart-center">
            <div class="pie-center-title">总时长</div>
            <div class="pie-center-value">${totalHoursPart}小时</div>
            <div class="pie-center-value">${totalMinutesPart}分钟</div>
        </div>`;

    // 7) 容器（沿用 .pie-chart-container，复用 180px 视觉）
    const wrapper = `<div class="pie-chart-wrapper">
            <div class="pie-chart-container">
                <div class="pie-chart" style="background: ${conicGradient};"></div>
                <div class="pie-slice-labels"></div>
                ${centerHTML}
            </div>
        </div>`;

    // 8) 切片标签：构成分析风格的绝对定位百分比/时长/名称（≥5% 显示完整，否则只显示百分比）
    const container = `<div class="day-detail-pie-section">${wrapper}</div>`;

    // 标签需要在 DOM 就绪后定位，这里采用同步构造 label HTML 并通过占位选择
    // 直接插入到 .pie-slice-labels 容器中（labelRadiusFactor 与构成分析一致）
    setTimeout(() => {
        const modal = document.getElementById('dayDetailModal');
        if (!modal) return;
        const labelsContainer = modal.querySelector('.day-detail-pie-section .pie-slice-labels');
        const pieContainer = modal.querySelector('.day-detail-pie-section .pie-chart-container');
        if (!labelsContainer || !pieContainer) return;
        labelsContainer.innerHTML = '';
        // [v9.38.4] 补 SVG 扇区层（与报告页「构成分析」同一套渲染）：
        // 通透模式下 CSS 会把 .pie-chart 的 conic-gradient 强制透明，缺此层会导致饼图外圈整圈消失
        if (typeof buildPieHighlightSVG === 'function') {
            const stale = pieContainer.querySelector('.pie-highlight-layer');
            if (stale) stale.remove();
            const pieSlices = [];
            let accPercent = 0;
            processedData.forEach(item => {
                const percent = (item.value / totalValue) * 100;
                pieSlices.push({ name: item.name, start: accPercent, end: accPercent + percent, color: item.color });
                accPercent += percent;
            });
            pieContainer.insertAdjacentHTML('afterbegin', buildPieHighlightSVG(pieSlices, 180, 10));
        }
        let sAngle = -Math.PI / 2;
        processedData.forEach(item => {
            const percent = item.value / totalValue;
            const sliceAngle = 2 * Math.PI * percent;
            const midAngle = sAngle + sliceAngle / 2;
            const labelRadiusFactor = 0.725;
            const centerX = pieContainer.offsetWidth / 2;
            const centerY = pieContainer.offsetHeight / 2;
            const labelX = centerX + (centerX * labelRadiusFactor) * Math.cos(midAngle);
            const labelY = centerY + (centerY * labelRadiusFactor) * Math.sin(midAngle);
            const labelEl = document.createElement('div');
            labelEl.className = 'pie-slice-label';
            const percentText = `${(percent * 100).toFixed(0)}%`;
            // [v9.25.0-fix] ± 符号置于时长前；earn 段省略 + 号（增加余额），spend 段显示 -
            const sign = (item.direction === '-') ? '-' : '';
            if (percent < 0.05) {
                labelEl.innerHTML = `${percentText}`;
            } else {
                labelEl.innerHTML = `${escapeHtml(item.baseName)}<br><span class="time-value">${sign}${formatTimeForPie(item.value)}</span><br>${percentText}`;
            }
            labelEl.style.left = `${labelX}px`;
            labelEl.style.top = `${labelY}px`;
            labelsContainer.appendChild(labelEl);
            sAngle += sliceAngle;
        });
    }, 0);

    return container;
}

// [v5.8.0] 时间余额卡片的时间流图版每日详情
function showDayFlowChart(localDateStr) { 
    const modal = document.getElementById('dayDetailModal'); 
    modal.classList.add('flow-mode'); // [v6.3.3] 进入流图模式
    const title = document.getElementById('dayDetailModalTitle'); 
    const content = document.getElementById('dayDetailContent'); 
    
    // 初始化状态 - 默认显示3天（选中日期往前2天，往后到今天结束）
    const targetDate = new Date(localDateStr);
    const today = new Date();
    multiDayFlowState.currentDate = new Date(targetDate);
    // 设置newestDate为今天结束，确保加载今天的全部时间（包括未来时段）
    multiDayFlowState.newestDate = new Date(today);
    multiDayFlowState.newestDate.setHours(23, 59, 59, 999);
    multiDayFlowState.oldestDate = new Date(targetDate);
    multiDayFlowState.oldestDate.setDate(multiDayFlowState.oldestDate.getDate() - 2);
    multiDayFlowState.isLoading = false;
    
    // 设置标题：左侧"时间流图"，右侧单日日期导航
    updateFlowDetailTitle();
    
    // 渲染内容
    renderMultiDayFlowContent(content, multiDayFlowState.oldestDate, multiDayFlowState.newestDate);
    
    modal.classList.add('show');
    
    // 滚动到当前时间线位置，使其在视口底部1/3处
    setTimeout(() => {
        const timeIndicator = content.querySelector('.current-time-indicator');
        if (timeIndicator) {
            const topPx = parseInt(timeIndicator.style.getPropertyValue('--top-px')) || 0;
            const viewportHeight = content.clientHeight;
            // 让当前时间线在底部1/3位置，即滚动到 topPx - 2/3视口高度
            content.scrollTop = Math.max(0, topPx - viewportHeight * 2 / 3);
        } else {
            content.scrollTop = content.scrollHeight;
        }
    }, 100);
    
    // 添加滚动监听（滚动到顶部自动加载更早日期）
    content.onscroll = handleFlowDetailScroll;
}

// [v5.8.0] 处理滚动加载更早日期
function handleFlowDetailScroll() {
    const content = document.getElementById('dayDetailContent');
    if (!content || multiDayFlowState.isLoading) return;
    
    // 滚动到顶部附近时加载更早的3天
    if (content.scrollTop < 50) {
        multiDayFlowState.isLoading = true;
        
        const oldScrollHeight = content.scrollHeight;
        const oldScrollTop = content.scrollTop;
        
        // 往前扩展3天
        multiDayFlowState.oldestDate.setDate(multiDayFlowState.oldestDate.getDate() - 3);
        
        renderMultiDayFlowContent(content, multiDayFlowState.oldestDate, multiDayFlowState.newestDate);
        
        // 保持视觉位置
        requestAnimationFrame(() => {
            const newScrollHeight = content.scrollHeight;
            content.scrollTop = oldScrollTop + (newScrollHeight - oldScrollHeight);
            multiDayFlowState.isLoading = false;
        });
    }
}

// [v5.8.0] 更新时间流图详情标题（显示单日日期）
function updateFlowDetailTitle() {
    const title = document.getElementById('dayDetailModalTitle');
    const today = getLocalDateString(new Date());
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = getLocalDateString(yesterday);
    const currentStr = getLocalDateString(multiDayFlowState.currentDate);
    const isCurrentToday = currentStr === today;
    
    // 单日日期显示：今天、昨天、或MM-DD格式
    let displayDate;
    if (currentStr === today) {
        displayDate = '今天';
    } else if (currentStr === yesterdayStr) {
        displayDate = '昨天';
    } else {
        displayDate = currentStr.slice(5); // MM-DD格式
    }
    
    // 检查是否隐藏说明按钮
    const hideInfoBtn = localStorage.getItem('flowChartInfoHidden') === 'true';
    const infoBtnStyle = hideInfoBtn ? 'style="display:none"' : '';
    
    title.innerHTML = `
        <div class="flow-detail-header">
            <div class="flow-detail-title-group">
                <button class="view-switch-btn" onclick="event.stopPropagation();switchToListView()" title="切换到每日详情">⇄</button>
                <span class="flow-detail-title">时间流图</span>
            </div>
            <div class="flow-date-nav">
                <button onclick="navigateFlowDetail(-1)" title="前一天">&lt;</button>
                <span class="flow-detail-date">${displayDate}</span>
                <button onclick="navigateFlowDetail(1)" ${isCurrentToday ? 'disabled' : ''} title="后一天">&gt;</button>
            </div>
        </div>
    `;
}

// [v6.3.3] 切换到列表视图（今日详情）
function switchToListView() {
     const dateStr = getLocalDateString(multiDayFlowState.currentDate);
     showDayDetails(dateStr);
}

// [v7.16.0] 从时间流图切换到余额详情（v9.26.0 已改为返回每日详情）
function switchToBalanceDetail() {
    switchToListView();
}

// [v5.8.0] 日期导航（切换当前显示日期，同时调整加载范围）+ 滑动动画
function navigateFlowDetail(delta) {
    const content = document.getElementById('dayDetailContent');
    const wrapper = content.querySelector('.multi-day-flow-wrapper');
    const today = new Date();
    today.setHours(23, 59, 59, 999);
    
    // 滑动动画：先滑出
    if (wrapper) {
        wrapper.classList.add(delta > 0 ? 'slide-left' : 'slide-right');
    }
    
    setTimeout(() => {
        // 切换当前日期
        multiDayFlowState.currentDate.setDate(multiDayFlowState.currentDate.getDate() + delta);
        
        // 不能超过今天
        if (multiDayFlowState.currentDate > today) {
            multiDayFlowState.currentDate = new Date(today);
        }
        
        // 更新显示范围：以新的当前日期为基准，往前2天，往后到今天结束
        multiDayFlowState.newestDate = new Date(today);
        multiDayFlowState.newestDate.setHours(23, 59, 59, 999);
        multiDayFlowState.oldestDate = new Date(multiDayFlowState.currentDate);
        multiDayFlowState.oldestDate.setDate(multiDayFlowState.oldestDate.getDate() - 2);
        
        updateFlowDetailTitle();
        renderMultiDayFlowContent(content, multiDayFlowState.oldestDate, multiDayFlowState.newestDate);
        
        // 滑动动画：滑入（从反方向滑入）
        const newWrapper = content.querySelector('.multi-day-flow-wrapper');
        if (newWrapper) {
            newWrapper.classList.add(delta > 0 ? 'slide-right' : 'slide-left');
            // 强制reflow后移除class，触发过渡动画
            newWrapper.offsetHeight;
            newWrapper.classList.remove('slide-left', 'slide-right');
        }
        
        // 滚动到目标日期的0点位置
        setTimeout(() => {
            const targetDateStr = getLocalDateString(multiDayFlowState.currentDate);
            const targetLine = content.querySelector(`.hour-line[data-date="${targetDateStr}"]`);
            if (targetLine) {
                const topPx = parseInt(targetLine.style.getPropertyValue('--top-px')) || 0;
                content.scrollTop = topPx;
            } else {
                content.scrollTop = content.scrollHeight;
            }
        }, 50);
    }, 150); // 等待滑出动画完成
}

// [v5.8.0] 渲染多天时间流图内容
function renderMultiDayFlowContent(container, startDate, endDate) {
    const days = Math.ceil((endDate - startDate) / (24 * 60 * 60 * 1000)) + 1;
    const slots = getMultiDayFlowSlots(endDate, days);
    
    // 计算统计
    let earned = 0, spent = 0;
    const countedTransactions = new Set();
    slots.forEach(slot => {
        if (countedTransactions.has(slot.transactionId)) return;
        countedTransactions.add(slot.transactionId);
        if (slot.isSpend) spent += slot.durationSeconds;
        else earned += slot.durationSeconds;
    });
    
    // 空状态
    if (slots.length === 0) {
        container.innerHTML = `
            <div class="multi-day-flow-wrapper">
                <div class="empty-message" style="text-align:center;padding:40px;color:var(--text-color-light)">无活动记录</div>
            </div>
        `;
        return;
    }
    
    // 分配列
    assignFlowColumns(slots);
    
    // 找暂停连接
    const connections = findFlowPauseConnections(slots);
    
    // 计算时间范围（跨多天）
    const minTime = new Date(Math.min(...slots.map(s => s.start.getTime())));
    let maxTime = new Date(Math.max(...slots.map(s => s.end.getTime())));
    
    // [修复] 确保 maxTime 至少包含当前时间，这样才能显示今天的剩余时间和当前时间线
    const now = new Date();
    if (now > maxTime) {
        maxTime = now;
    }
    
    // 计算网格参数
    const PX_PER_HOUR = 51;
    const startHour = minTime.getHours();
    const startDay = new Date(minTime);
    startDay.setHours(0, 0, 0, 0);
    
    // 计算总小时数（从最早slot开始到最晚slot结束）
    const totalMs = maxTime - minTime;
    const totalHours = Math.ceil(totalMs / (60 * 60 * 1000)) + 2; // 加2小时边距
    
    // 基准时间点（网格起始）
    const gridStartTime = new Date(minTime);
    gridStartTime.setMinutes(0, 0, 0);
    gridStartTime.setHours(gridStartTime.getHours() - 1); // 提前1小时
    
    function timeToPx(date) {
        const diffMs = date.getTime() - gridStartTime.getTime();
        const diffHours = diffMs / (60 * 60 * 1000);
        return diffHours * PX_PER_HOUR;
    }
    
    const totalGridHeight = totalHours * PX_PER_HOUR;
    
    // [v5.8.0] 构建刻度小时列表：0-8点折叠为一行，8点后每小时一行
    const displayHours = [];
    let gridStartHour = gridStartTime.getHours();
    let currentTime = new Date(gridStartTime);
    let h = 0;
    while (h < totalHours) {
        const hourNum = (gridStartHour + h) % 24;
        const dayOffset = Math.floor((gridStartHour + h) / 24);
        const hourTime = new Date(gridStartTime.getTime() + h * 60 * 60 * 1000);
        
        if (hourNum < 8) {
            // 0-8点区间：折叠为一行
            const hoursUntil8 = 8 - hourNum;
            const spanHours = Math.min(hoursUntil8, totalHours - h);
            // 0点显示日期，其他显示00点
            const label = hourNum === 0 ? `${hourTime.getMonth()+1}/${hourTime.getDate()}` : '00:00';
            displayHours.push({ hour: hourNum, span: spanHours, label, time: hourTime, isNewDay: hourNum === 0 });
            h += spanHours;
        } else {
            // 8点及以后：每小时一行
            const label = hourNum.toString().padStart(2, '0') + ':00';
            displayHours.push({ hour: hourNum, span: 1, label, time: hourTime, isNewDay: false });
            h++;
        }
    }
    
    // 计算折叠后的总高度
    let foldedHeight = 0;
    displayHours.forEach(item => {
        if (item.hour < 8) {
            foldedHeight += PX_PER_HOUR; // 0-8点区间固定一行高度
        } else {
            foldedHeight += PX_PER_HOUR;
        }
    });
    
    // 构建小时到像素的映射
    function timeToPxFolded(date) {
        const targetMs = date.getTime();
        let accPx = 0;
        for (const item of displayHours) {
            const itemStartMs = item.time.getTime();
            const itemEndMs = itemStartMs + item.span * 60 * 60 * 1000;
            if (targetMs < itemStartMs) return accPx;
            if (targetMs <= itemEndMs) {
                const fraction = (targetMs - itemStartMs) / (item.span * 60 * 60 * 1000);
                return accPx + fraction * PX_PER_HOUR;
            }
            accPx += PX_PER_HOUR;
        }
        return accPx;
    }
    
    let html = `
        <div class="multi-day-flow-wrapper" id="multiDayFlowWrapper">
            <div class="multi-day-flow-grid" style="height:${foldedHeight}px">
    `;
    
    // 小时刻度线
    html += '<div class="hour-lines">';
    let currentPx = 0;
    for (const item of displayHours) {
        const classes = item.isNewDay ? 'new-day' : '';
        const dateAttr = item.isNewDay ? `data-date="${item.time.getFullYear()}-${String(item.time.getMonth()+1).padStart(2,'0')}-${String(item.time.getDate()).padStart(2,'0')}"` : '';
        html += `<div class="hour-line ${classes}" ${dateAttr} style="--top-px:${currentPx}px;--height-px:${PX_PER_HOUR}px"><span>${item.label}</span></div>`;
        currentPx += PX_PER_HOUR;
    }
    html += '</div>';
    
    // 当前时间指示线（now已在上面定义）
    if (now >= gridStartTime && now <= new Date(gridStartTime.getTime() + totalHours * 60 * 60 * 1000)) {
        const nowPx = timeToPxFolded(now);
        html += `<div class="current-time-indicator" style="--top-px:${nowPx}px"><div class="current-time-ball"></div><div class="current-time-line"></div></div>`;
    }
    
    // 暂停虚线连接
    // [v6.4.6] 修复：虚线应从色块的实际渲染底部开始，考虑最小高度28px
    html += '<div class="pause-connections">';
    connections.forEach(conn => {
        const fromTopPx = timeToPxFolded(conn.from.start);
        const fromEndPx = timeToPxFolded(conn.from.end);
        // 考虑最小高度28px，计算实际渲染的底部位置
        const fromBlockHeight = Math.max(28, fromEndPx - fromTopPx);
        const fromBlockBottomPx = fromTopPx + fromBlockHeight;
        
        const toStartPx = timeToPxFolded(conn.to.start);
        const heightPx = toStartPx - fromBlockBottomPx;
        if (heightPx > 0) {
            html += `<div class="pause-line" style="--col:${conn.from.column};--top-px:${fromBlockBottomPx}px;--height-px:${heightPx}px;--line-color:${conn.color}"></div>`;
        }
    });
    html += '</div>';
    
    // 任务条块
    html += '<div class="task-blocks">';
    slots.forEach(slot => {
        const topPx = timeToPxFolded(slot.start);
        const bottomPx = timeToPxFolded(slot.end);
        const heightPx = Math.max(28, bottomPx - topPx);
        const segType = slot.segmentType || 'only';
        const durationMins = slot.durationMinutes;
        
        // [v5.8.0] 时长判断：涉及0-8点压缩区间的任务需要更高时长要求
        const startHour = slot.start.getHours();
        const endHour = slot.end.getHours();
        const involvesCompressedZone = startHour < 8 || endHour < 8 || (startHour > endHour); // 跨午夜也算
        const showTimeThreshold = involvesCompressedZone ? 240 : 60; // 压缩区间4小时，普通1小时
        const showTime = durationMins >= showTimeThreshold;
        const allowWrap = durationMins >= 45;
        const showDuration = durationMins >= 180;
        const nameClass = allowWrap ? 'task-block-name allow-wrap' : 'task-block-name';
        const durationText = showDuration ? `<div class="task-block-duration">${formatTime(Math.round(slot.realDurationSeconds))}</div>` : '';
        
        let blockContent = '';
        if (segType === 'only') {
            if (showTime) {
                blockContent = `
                    <div class="task-block-time-top">${formatTimeHM(slot.start)}</div>
                    <div class="task-block-content"><div class="${nameClass}">${escapeHtml(slot.taskName)}</div>${durationText}</div>
                    <div class="task-block-time-bottom">${formatTimeHM(slot.end)}</div>
                `;
            } else {
                blockContent = `<div class="task-block-content"><div class="${nameClass}">${escapeHtml(slot.taskName)}</div>${durationText}</div>`;
            }
        } else if (segType === 'first') {
            if (showTime) {
                blockContent = `
                    <div class="task-block-time-top">${formatTimeHM(slot.start)}</div>
                    <div class="task-block-content"><div class="${nameClass}">${escapeHtml(slot.taskName)}</div>${durationText}</div>
                    <div class="task-block-time-bottom">${slot.pauseTime ? '暂停 ' + slot.pauseTime : formatTimeHM(slot.end)}</div>
                `;
            } else {
                blockContent = `<div class="task-block-content"><div class="${nameClass}">${escapeHtml(slot.taskName)}</div>${durationText}</div>`;
            }
        } else if (segType === 'middle') {
            if (showTime) {
                blockContent = `
                    <div class="task-block-time-top">${slot.resumeTime ? '继续 ' + slot.resumeTime : formatTimeHM(slot.start)}</div>
                    <div class="task-block-content">${durationText}</div>
                    <div class="task-block-time-bottom">${slot.pauseTime ? '暂停 ' + slot.pauseTime : formatTimeHM(slot.end)}</div>
                `;
            } else {
                blockContent = `<div class="task-block-content">${durationText}</div>`;
            }
        } else if (segType === 'last') {
            if (showTime) {
                blockContent = `
                    <div class="task-block-time-top">${slot.resumeTime ? '继续 ' + slot.resumeTime : formatTimeHM(slot.start)}</div>
                    <div class="task-block-content"><div class="${nameClass}">${escapeHtml(slot.taskName)}</div>${durationText}</div>
                    <div class="task-block-time-bottom">${formatTimeHM(slot.end)}</div>
                `;
            } else {
                blockContent = `<div class="task-block-content"><div class="${nameClass}">${escapeHtml(slot.taskName)}</div>${durationText}</div>`;
            }
        }
        
        html += `<div class="task-block segment-${segType}" style="--col:${slot.column};--top-px:${topPx}px;--height-px:${heightPx}px;--cat-color:${slot.color}">${blockContent}</div>`;
    });
    html += '</div>';
    
    html += '</div></div>';
    
    container.innerHTML = html;
}

// 从日历弹窗展开到详情页的动画版本
function showDayDetailsWithAnimation(localDateStr) {
    const modal = document.getElementById('dayDetailModal');
    // 添加特殊标记用于展开动画（只在关闭弹窗时移除，避免触发二次动画）
    modal.classList.add('from-tooltip');
    // 调用原始函数填充内容
    showDayDetails(localDateStr);
}
function hideDayDetailModal() { document.getElementById('dayDetailModal').classList.remove('show', 'from-tooltip'); }
function hideCategoryDetailModal() { document.getElementById('categoryDetailModal').classList.remove('show', 'from-pie'); }
// [v5.2.0] 通用信息弹窗函数
// [v9.39.1] 新增可选第 3 参 opts：{ icon, subtitle }
//   传入后抬头切换为「睡眠报告同款」：右上角悬浮关闭按钮 + 居中大图标 + 居中标题 + 灰色副标题
//   （目前仅「屏幕时间报告」使用；其他调用方不传 opts，抬头保持原有左标题/右关闭样式）
function showInfoModal(title, content, opts) { 
    const modal = document.getElementById('generalInfoModal');
    const header = modal ? modal.querySelector('.modal-header') : null;
    if (opts && (opts.icon || opts.subtitle) && header) {
        header.style.display = 'block';
        header.style.marginBottom = '0';
        // [v9.39.1] 关键：.modal-content 本身没有 text-align:center（睡眠报告是内联写死的），
        // 若不在 header 上补居中，📱/标题/副标题这些块级元素会全部贴左
        header.style.textAlign = 'center';
        header.innerHTML = `
            <button class="close-btn" style="position:absolute; top:10px; right:10px;" onclick="hideInfoModal()">×</button>
            ${opts.icon ? '<div class="info-modal-hero-icon"></div>' : ''}
            <h3 class="info-modal-hero-title" style="margin-bottom:6px;"></h3>
            ${opts.subtitle ? '<p class="text-muted info-modal-hero-sub" style="margin-bottom:10px;"></p>' : ''}
        `;
        const iconEl = header.querySelector('.info-modal-hero-icon');
        if (iconEl) iconEl.textContent = opts.icon;
        header.querySelector('.info-modal-hero-title').textContent = title;
        const subEl = header.querySelector('.info-modal-hero-sub');
        if (subEl) subEl.textContent = opts.subtitle;
        const box = modal.querySelector('.modal-content');
        if (box) box.style.position = 'relative';
    } else if (header) {
        // 还原标准抬头（保证其他调用方的外观完全不变）
        header.style.display = '';
        header.style.marginBottom = '';
        header.style.textAlign = '';
        header.innerHTML = '<div class="modal-title" id="generalInfoModalTitle"></div><button class="close-btn" onclick="hideInfoModal()">×</button>';
        document.getElementById('generalInfoModalTitle').textContent = title;
    }
    document.getElementById('generalInfoModalContent').innerHTML = content; 
    document.getElementById('generalInfoModal').classList.add('show'); 
}
function hideInfoModal() { document.getElementById('generalInfoModal').classList.remove('show'); }
// [v7.10.0] 新手导览（分步）
let onboardingStepIndex = 0;
let onboardingFlow = 'main';
let taskOnboardingStepIndex = 0;
let isTaskOnboardingActive = false;
let taskOnboardingDetailSteps = [];
let taskOnboardingDetailIndex = 0;
let taskOnboardingDetailType = null;
let onboardingEditTaskId = null;
let onboardingEditSpendTaskId = null;
const onboardingSteps = [
    {
id: 'balance',
selector: '#balanceCardFinance',
title: '时间余额一目了然',
text: '这里显示你的时间余额，以及今日获得/消费的快速汇总。'
    },
    {
id: 'earn-single',
title: '单次任务：一键获得',
text: '例如“写周报/整理房间”，点一次就立即获得时间。',
tab: 'earn',
getTarget: () => findOnboardingTaskCard(['reward'])
    },
    {
id: 'earn-timer',
title: '计时获得：按时长累积',
text: '例如“专注学习/跑步”，开始计时后按实际时长累计。',
tab: 'earn',
getTarget: () => findOnboardingTaskCard(['continuous'])
    },
    {
id: 'spend-nav',
selector: '.tab-button[data-tab="spend"]',
title: '切换到消费时间',
text: '点击底部的「消费时间」标签，用获得的时间兑换休闲娱乐。',
tab: 'earn'
    }
];

// [v7.10.1] 重新设计的任务引导流程 - 以「练吉他」为例
const taskOnboardingSteps = [
    {
id: 'fab',
selector: '#fabButton',
title: '创建入口',
text: '点击右下角「+」可以创建新任务。现在，我们先看看一个配置完善的示例。',
tab: 'earn'
    },
    {
id: 'pick-guitar-task',
title: '🎸 一起看看这个任务',
text: '「练吉他」是一个开启了「设置目标」的计时获得任务，让我们看看它的各项配置。任务卡左侧的色块代表分类颜色，名称旁的徽标表示任务类型。',
tab: 'earn',
// [v9.17.4-hotfix4] 重写为最简化版本：ensure 中同步滚动并 find target，getTarget 仅查 DOM
ensure: () => {
    // 1) 同步滚动到目标卡中央
    const card = findOnboardingTaskByName('练吉他')
        || document.querySelector('#recentEarnTasks .task-card')
        || document.querySelector('.task-card');
    if (card) {
        const scrollContainer = document.getElementById('appScrollContainer');
        if (scrollContainer) {
            const cardRect = card.getBoundingClientRect();
            const containerRect = scrollContainer.getBoundingClientRect();
            const cardCenterInContainer = cardRect.top + cardRect.height / 2 - containerRect.top + scrollContainer.scrollTop;
            const targetScrollTop = cardCenterInContainer - scrollContainer.clientHeight / 2;
            scrollContainer.scrollTop = Math.max(0, targetScrollTop);
        }
    }
},
getTarget: () => {
    // 1) 优先：精确名称匹配
    const byName = findOnboardingTaskByName('练吉他');
    if (byName) return byName;
    // 2) 降级：第一个 earn 任务卡
    const fallback1 = document.querySelector('#recentEarnTasks .task-card');
    if (fallback1) return fallback1;
    // 3) 再降级：任意任务卡
    return document.querySelector('.task-card');
},
scrollIntoView: false,
waitTime: 120
    },
    {
id: 'menu-edit',
title: '进入编辑',
text: '点击右上角「⋯」打开菜单，再点击「✏️ 编辑」进入任务配置界面。',
tab: 'earn',
// [v9.17.4-hotfix4] 重写为纯 DOM 元素：ensure 中同步滚动 + 同步开菜单
// getTarget 返回菜单整体（first menu item）的父节点
ensure: () => {
    const taskId = getOnboardingEditTaskId();
    if (!taskId) return;
    const card = document.querySelector(`.task-card[data-task-id="${taskId}"]`);
    if (!card) return;
    // 1) 关闭可能残留的菜单
    if (typeof closeGlobalTaskMenu === 'function') {
        closeGlobalTaskMenu();
    }
    // 2) 同步滚动到视口中央
    const scrollContainer = document.getElementById('appScrollContainer');
    if (scrollContainer) {
        const cardRect = card.getBoundingClientRect();
        const containerRect = scrollContainer.getBoundingClientRect();
        const cardCenterInContainer = cardRect.top + cardRect.height / 2 - containerRect.top + scrollContainer.scrollTop;
        const targetScrollTop = cardCenterInContainer - scrollContainer.clientHeight / 2;
        scrollContainer.scrollTop = Math.max(0, targetScrollTop);
    }
    // 3) 同步打开菜单
    openOnboardingMenuEdit(taskId);
},
getTarget: () => {
    // 返回菜单整体（纯 DOM 元素）
    const menu = document.getElementById('globalTaskMenu');
    if (!menu || !menu.classList.contains('show')) return null;
    return menu;
},
scrollIntoView: false,
waitTime: 200
    },
    {
id: 'edit-type',
title: '任务类型：四种类型直接展开',
text: '计次获得、计时获得、计次消费、计时消费直接列出；当前任务使用计时获得，按实际时长获得时间，可开启「设置目标」。',
// [内联改造] 圈选四型卡片整体
getTarget: () => document.getElementById('taskTypeInline'),
ensure: () => openOnboardingEditTask(getOnboardingEditTaskId()),
scrollIntoView: true
    },
    {
id: 'edit-category',
title: '任务分类',
text: '已有分类直接列出（按当前任务类型过滤），点选即可；也可以在输入框直接输入新分类。',
// [内联改造] 圈选分类列表 + 新建输入整体
getTarget: () => document.getElementById('taskCategoryField'),
ensure: () => openOnboardingEditTask(getOnboardingEditTaskId()),
scrollIntoView: true
    },
    {
id: 'edit-multiplier',
title: '获得倍率',
text: '倍率决定单位时间的收益。灵活调整倍率，可随时激励高价值行为或适度克制。',
getTarget: () => getVisibleElement('#multiplierGroup'),
ensure: () => openOnboardingEditTask(getOnboardingEditTaskId()),
scrollIntoView: true
    },
    {
id: 'edit-target-bonus',
title: '目标与奖励',
text: '开启「设置目标」后，填写目标时长与达标奖励；达到目标一次性获得额外奖励。',
getTarget: () => {
    const target = getVisibleElement('#targetTimeGroup');
    const bonus = getVisibleElement('#bonusRewardGroup');
    if (target && bonus) {
        // 返回一个虚拟矩形包含两者
        return { 
            _isComposite: true,
            elements: [target, bonus],
            getBoundingClientRect: () => getOnboardingCompositeRect([target, bonus])
        };
    }
    return getVisibleElement('#goalToggleContainer');
},
ensure: () => openOnboardingEditTask(getOnboardingEditTaskId()),
scrollIntoView: true
    },
    {
id: 'edit-habit-settings',
title: '习惯设置',
text: '设置打卡周期（每日/每周等）、目标次数和每日上限，构建你的习惯养成计划。',
getTarget: () => {
    // 高亮标题 + 周期选择 + habit-grid，不包含奖励规则
    const title = document.querySelector('#habitSettingsGroup .habit-settings-title');
    const habitGrid = document.querySelector('#habitSettingsGroup .habit-grid');
    const elements = [title, habitGrid].filter(Boolean);
    if (elements.length >= 2) {
        return {
            _isComposite: true,
            elements: elements,
            getBoundingClientRect: () => getOnboardingCompositeRect(elements)
        };
    }
    return title || habitGrid;
},
ensure: () => { openOnboardingEditTask(getOnboardingEditTaskId()); ensureOnboardingHabitEnabled(); },
scrollIntoView: true,
waitTime: 200
    },
    {
id: 'edit-reward-rules',
title: '连胜奖励规则',
text: '已设置好的奖励规则：连续 3 天额外奖励 5 分钟，7 天后每天递增 1 分钟。点击下方按钮可添加更多阶梯奖励！',
getTarget: () => {
    // 高亮标题(#habitRewardsLabel) + 奖励列表，不包含添加按钮
    const label = document.getElementById('habitRewardsLabel');
    const container = document.getElementById('habitRewardsContainer');
    const elements = [label, container].filter(Boolean);
    if (elements.length >= 2 && container.children.length > 0) {
        return {
            _isComposite: true,
            elements: elements,
            getBoundingClientRect: () => getOnboardingCompositeRect(elements)
        };
    }
    return label || container;
},
ensure: () => { openOnboardingEditTask(getOnboardingEditTaskId()); ensureOnboardingHabitEnabled(); },
scrollIntoView: true
    },
    {
id: 'edit-extras',
title: '更多实用功能',
text: '「设置提醒」定时通知，「关联应用」自动启动 App，「悬浮窗」实时显示进度；「备注」让 AI 伙伴更懂你，「背景图」让任务更生动。',
// [v9.17.4-hotfix] 圈选范围扩大：提醒/关联应用/悬浮窗/备注/背景图 全部纳入
getTarget: () => {
    const reminder = getVisibleElement('#reminderToggleContainer');
    const appLauncher = getVisibleElement('#appLauncherToggleContainer');
    const floating = getVisibleElement('#floatingTimerToggleContainer');
    const note = getVisibleElement('#isTaskNoteToggle')?.closest('.form-group');
    const bg = getVisibleElement('#isTaskBgToggle')?.closest('.form-group');
    const elements = [reminder, appLauncher, floating, note, bg].filter(Boolean);
    if (elements.length >= 1) {
        return {
            _isComposite: true,
            elements: elements,
            getBoundingClientRect: () => getOnboardingCompositeRect(elements)
        };
    }
    return reminder || null;
},
ensure: () => openOnboardingEditTask(getOnboardingEditTaskId()),
scrollIntoView: true
    },
    {
id: 'edit-save',
title: '保存任务',
text: '一切就绪！点击「保存」完成配置。基础引导到此结束，开始你的时间管理之旅吧！',
getTarget: () => getVisibleElement('#submitBtn'),
ensure: () => openOnboardingEditTask(getOnboardingEditTaskId()),
scrollIntoView: true,
waitTime: 260
    }
];

// [v7.11.0] 报告系统引导步骤 - 重点演示交互动画
// ============================================================
// [v7.11.0] 独立报告引导系统 - 完全重构
// ============================================================

// 报告引导步骤定义
const REPORT_ONBOARDING_STEPS = [
    // === 第一部分：活动日历 ===
    {
id: 'heatmap-intro',
selector: '[data-card-id="activityHeatmap"]',
title: '📅 活动日历',
text: '以热力图展示每日活跃度。<b>绿色</b>代表净赚时间，<b>红色</b>代表净消费，颜色越深数值越大。',
useHtml: true
    },
    {
id: 'heatmap-click',
title: '👆 点击查看详情',
text: '你可以<b>长按</b>或<b>点击</b>任意日期查看详情，也可以直接点击下一步继续。',
getTarget: () => findColoredHeatmapCell(),
useHtml: true
    },
    {
id: 'heatmap-longpress',
title: '✨ 长按拖动探索',
text: '<b>进阶技巧：</b>在日历上<b>长按并拖动</b>，tooltip 会跟随手指移动，快速预览每一天！<br><br><span style="opacity:0.7">当前为演示模式</span>',
selector: '[data-card-id="activityHeatmap"]',
useHtml: true,
onEnter: () => startHeatmapOnboardingPreview({ move: true, startFromSecondRow: true, speedMultiplier: 1.25 })
    },
    
    // === 第二部分：时间概览与饼图 ===
    {
id: 'dashboard-intro',
selector: '[data-card-id="kpiDashboard"]',
title: '📈 时间概览',
text: '展示关键指标（总获得/总消费/净余额）。',
scrollIntoView: true
    },
    {
id: 'pie-touch',
title: '🥧 触摸饼图试试',
text: '用手指<b>触摸饼图</b>的任意扇形——扇形会<b>向外弹出</b>并显示详情！<br><br><span style="opacity:0.7">演示完成后将自动打开详情页，关闭后继续</span>',
getTarget: () => document.querySelector('.pie-chart-container'),
scrollIntoView: true,
useHtml: true,
onEnter: () => startPieOnboardingDemo()
    },
    {
id: 'pie-longpress',
title: '👆 长按滑动探索',
text: '<b>进阶技巧：</b>在饼图上<b>长按并滑动</b>，悬浮窗会跟随手指在各个扇形间切换！<br><br><span style="opacity:0.7">当前为演示模式</span>',
getTarget: () => document.querySelector('.pie-chart-container'),
scrollIntoView: true,
useHtml: true,
onEnter: () => startPieTooltipSlideDemo()
    },
    
    // === 第三部分：详细数据 ===
    {
id: 'table-intro',
selector: '[data-card-id="dataTable"]',
title: '📋 详细数据',
text: '以表格形式展示累计时间和次数。<b>点击表头</b>可以按不同列排序！',
scrollIntoView: true,
useHtml: true
    },
    
    // === 第四部分：走势分析 ===
    {
id: 'trend-intro',
selector: '[data-card-id="trendChart"]',
title: '📉 走势分析',
text: '堆叠柱状图展示时间使用随日期的变化趋势，发现长期规律。',
scrollIntoView: true
    },
    {
id: 'trend-touch',
title: '👆 长按滑动查看',
text: '在折线图上<b>长按并滑动</b>，可以查看每个数据点的具体数值！<br><br><span style="opacity:0.7">当前为演示模式，点击下一步结束引导</span>',
selector: '[data-card-id="trendChart"]',
scrollIntoView: true,
useHtml: true,
onEnter: () => startTrendTooltipSlideDemo()
    }
];

// ============================================================
// 报告引导状态管理
// ============================================================
let reportOnboardingActive = false;
let reportOnboardingStepIndex = 0;
let reportOnboardingPausedByModal = false;
let reportOnboardingActiveTarget = null;
let reportOnboardingInteractionLockEnabled = false;
let reportOnboardingModalObserver = null;

// ============================================================
// 报告引导核心函数
// ============================================================

/**
 * 启动报告引导（完全独立流程）
 */
function startReportOnboarding() {
    console.log('[ReportOnboarding] start');
    
    // 暂停所有其他引导
    isMainOnboardingPaused = true;
    isSimpleOnboardingActive = false;
    onboardingFlow = 'report';
    
    // 隐藏可能存在的其他引导遮罩
    const overlay = document.getElementById('onboardingOverlay');
    if (overlay) overlay.classList.remove('show');
    
    // 确保在报告页面
    switchTab('report');
    
    // [v7.40.1] 等待页面布局稳定后再开始引导
    // 使用双重 rAF 确保卡片展开/收起动画完成，布局稳定
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            // 重置滚动位置
            const container = document.getElementById('appScrollContainer');
            if (container) {
                container.scrollTop = 0;
                container.scrollLeft = 0;
            }
            
            // 初始化状态
            reportOnboardingActive = true;
            reportOnboardingStepIndex = 0;
            reportOnboardingPausedByModal = false;
            reportOnboardingActiveTarget = null;
            
            // 启用交互锁
            enableReportOnboardingInteractionLock();
            
            // 设置弹窗监听（暂停/恢复机制）
            setupReportOnboardingModalWatch();
            
            // 显示第一步
            setTimeout(() => showReportOnboardingStep(0), 200);
        });
    });
}

/**
 * 显示报告引导的某一步
 */
function showReportOnboardingStep(stepIndex) {
    console.log('[ReportOnboarding] showStep called', stepIndex, {
active: reportOnboardingActive,
paused: reportOnboardingPausedByModal
    });
    
    if (!reportOnboardingActive) {
console.log('[ReportOnboarding] step blocked: not active');
return;
    }
    
    if (reportOnboardingPausedByModal) {
console.log('[ReportOnboarding] step blocked: paused by modal');
return;
    }
    
    const step = REPORT_ONBOARDING_STEPS[stepIndex];
    if (!step) {
console.log('[ReportOnboarding] no more steps, finishing');
finishReportOnboarding();
return;
    }
    
    console.log('[ReportOnboarding] step', stepIndex, step.id, {
hasSelector: !!step.selector,
hasGetTarget: !!step.getTarget,
scrollIntoView: !!step.scrollIntoView,
hasOnEnter: !!step.onEnter
    });
    
    // 停止上一步可能的演示动画
    stopHeatmapOnboardingPreview();
    stopPieOnboardingDemo();
    stopPieTooltipSlideDemo();
    stopTrendTooltipSlideDemo();
    
    // 确保在报告页面
    switchTab('report');
    
    // 获取目标元素
    setTimeout(() => {
let target = null;
if (step.getTarget) {
    target = step.getTarget();
} else if (step.selector) {
    target = document.querySelector(step.selector);
}

if (!target) {
    console.log('[ReportOnboarding] target NOT found:', step.id, {
        selector: step.selector || 'getTarget()',
        retryCount: step._retryCount || 0
    });
    
    // 重试机制
    const retryCount = step._retryCount || 0;
    if (retryCount < 3) {
        step._retryCount = retryCount + 1;
        console.log('[ReportOnboarding] retry', step._retryCount);
        setTimeout(() => showReportOnboardingStep(stepIndex), 300);
        return;
    }
    
    // 重试失败，跳过
    step._retryCount = 0;
    console.log('[ReportOnboarding] skip step after retries:', step.id);
    nextReportOnboardingStep();
    return;
}

// 清除重试计数
step._retryCount = 0;

console.log('[ReportOnboarding] target FOUND:', step.id, {
    tag: target.tagName,
    id: target.id || null,
    class: (target.className || '').slice(0, 50)
});

// 更新交互锁目标
reportOnboardingActiveTarget = target;

// 显示遮罩
const overlay = document.getElementById('onboardingOverlay');
if (overlay) overlay.classList.add('show');

// 滚动并定位
if (step.scrollIntoView) {
    reportOnboardingScrollToTarget(target, () => {
        positionReportOnboardingHighlight(target, step);
    });
} else {
    positionReportOnboardingHighlight(target, step);
}
    }, 150);
    // [v9.17.4] 同步"上一步"按钮状态
    updateOnboardingPrevBtn();
}

/**
 * 滚动到目标元素
 */
function reportOnboardingScrollToTarget(target, callback) {
    if (!target) {
if (callback) callback();
return;
    }
    
    const container = document.getElementById('appScrollContainer');
    if (!container) {
if (callback) callback();
return;
    }
    
    const rect = target.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const viewportHeight = containerRect.height;
    const center = rect.top + rect.height / 2;
    const viewportCenter = containerRect.top + viewportHeight / 2;
    const scrollOffset = center - viewportCenter;
    
    // 检查是否需要滚动
    const threshold = Math.min(140, viewportHeight * 0.2);
    const needsScroll = Math.abs(scrollOffset) > threshold;
    
    if (needsScroll) {
const targetScrollTop = container.scrollTop + scrollOffset;

console.log('[ReportOnboarding] scroll', {
    from: container.scrollTop,
    to: Math.max(0, targetScrollTop),
    offset: scrollOffset
});

// 监听滚动结束
let scrollEndTimer = null;
const onScrollEnd = () => {
    if (scrollEndTimer) clearTimeout(scrollEndTimer);
    scrollEndTimer = setTimeout(() => {
        container.removeEventListener('scroll', onScrollEnd);
        if (callback) callback();
    }, 100);
};

container.addEventListener('scroll', onScrollEnd);
container.scrollTo({
    top: Math.max(0, targetScrollTop),
    behavior: 'smooth'
});

// 安全超时
setTimeout(() => {
    container.removeEventListener('scroll', onScrollEnd);
    if (callback) callback();
}, 500);
    } else {
if (callback) callback();
    }
}

/**
 * 定位高亮框和气泡
 */
function positionReportOnboardingHighlight(target, step) {
    const overlay = document.getElementById('onboardingOverlay');
    if (!overlay) return;
    
    const highlight = overlay.querySelector('.onboarding-highlight');
    const bubble = overlay.querySelector('.onboarding-bubble');
    const titleEl = overlay.querySelector('.onboarding-title');
    const textEl = overlay.querySelector('.onboarding-text');
    const arrow = overlay.querySelector('.onboarding-arrow');
    
    if (!highlight || !bubble || !titleEl || !textEl || !arrow) return;
    
    // 更新文本
    titleEl.textContent = step.title;
    if (step.useHtml) {
textEl.innerHTML = step.text;
    } else {
textEl.textContent = step.text;
    }
    
    // 获取目标位置
    const rect = target.getBoundingClientRect();
    const padding = 8;
    
    // 计算高亮框位置
    const highlightRect = {
left: Math.max(8, rect.left - padding),
top: Math.max(8, rect.top - padding),
width: Math.min(window.innerWidth - 16, rect.width + padding * 2),
height: Math.min(window.innerHeight - 16, rect.height + padding * 2)
    };
    
    console.log('[ReportOnboarding] position highlight:', {
stepId: step.id,
rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
highlight: highlightRect
    });
    
    // 动画序列：先移除 visible
    const isFirstShow = !highlight.classList.contains('visible');
    bubble.classList.remove('visible');
    arrow.classList.remove('visible');
    if (isFirstShow) {
highlight.classList.remove('visible');
    }
    
    // 设置高亮框位置
    highlight.style.left = `${highlightRect.left}px`;
    highlight.style.top = `${highlightRect.top}px`;
    highlight.style.width = `${highlightRect.width}px`;
    highlight.style.height = `${highlightRect.height}px`;
    
    // 添加 visible
    requestAnimationFrame(() => {
highlight.classList.add('visible');
    });
    
    // [v7.40.1] 计算气泡位置，考虑滚动容器可视区域
    bubble.style.left = '0px';
    bubble.style.top = '0px';
    const bubbleRect = bubble.getBoundingClientRect();
    
    // 获取滚动容器的可视区域边界
    const scrollContainer = document.getElementById('appScrollContainer');
    let viewportTop = 0;
    let viewportBottom = window.innerHeight;
    if (scrollContainer) {
        const containerRect = scrollContainer.getBoundingClientRect();
        viewportTop = containerRect.top;
        viewportBottom = containerRect.bottom;
    }
    
    const placeBelow = rect.bottom + bubbleRect.height + 18 < viewportBottom;
    const bubbleLeft = Math.min(
Math.max(rect.left + rect.width / 2 - bubbleRect.width / 2, 12),
window.innerWidth - bubbleRect.width - 12
    );
    
    let bubbleTop, arrowTop, arrowClass;
    if (placeBelow) {
bubbleTop = rect.bottom + 16;
arrowTop = rect.bottom + 6;
arrowClass = 'onboarding-arrow up';
    } else {
bubbleTop = rect.top - bubbleRect.height - 16;
// [v7.40.1] 确保气泡不会超出可视区域顶部
if (bubbleTop < viewportTop + 8) {
    bubbleTop = viewportTop + 8;
}
arrowTop = bubbleTop + bubbleRect.height;
arrowClass = 'onboarding-arrow down';
    }
    
    bubble.style.left = `${bubbleLeft}px`;
    bubble.style.top = `${bubbleTop}px`;
    
    const arrowLeft = Math.min(
Math.max(rect.left + rect.width / 2 - 8, 12),
window.innerWidth - 24
    );
    arrow.className = arrowClass;
    arrow.style.left = `${arrowLeft}px`;
    arrow.style.top = `${arrowTop}px`;
    
    // 延迟显示气泡
    const bubbleDelay = isFirstShow ? 220 : 180;
    setTimeout(() => {
if (!reportOnboardingActive || reportOnboardingPausedByModal) return;

bubble.classList.add('visible');
arrow.classList.add('visible');

// 触发 onEnter 回调
if (step.onEnter) {
    console.log('[ReportOnboarding] will call onEnter for', step.id);
    setTimeout(() => {
        if (reportOnboardingActive && !reportOnboardingPausedByModal) {
            console.log('[ReportOnboarding] calling onEnter for', step.id);
            step.onEnter();
        } else {
            console.log('[ReportOnboarding] onEnter skipped', step.id, { active: reportOnboardingActive, paused: reportOnboardingPausedByModal });
        }
    }, 200);
}

// [v7.11.0] 设置等待弹窗关闭（用于 pie-detail 等步骤）
if (step.waitForClose) {
    setupReportOnboardingWaitForClose(step.waitForClose);
}
    }, bubbleDelay);
}

/**
 * [v7.11.0] 等待弹窗关闭后自动进入下一步
 */
let reportOnboardingWaitCloseObserver = null;

function setupReportOnboardingWaitForClose(modalId) {
    if (reportOnboardingWaitCloseObserver) {
reportOnboardingWaitCloseObserver.disconnect();
reportOnboardingWaitCloseObserver = null;
    }
    
    const modal = document.getElementById(modalId);
    if (!modal) {
console.log('[ReportOnboarding] waitForClose: modal not found', modalId);
return;
    }
    
    console.log('[ReportOnboarding] waitForClose: watching', modalId);
    
    reportOnboardingWaitCloseObserver = new MutationObserver(() => {
const isShowing = modal.classList.contains('show');
if (!isShowing && reportOnboardingActive) {
    console.log('[ReportOnboarding] waitForClose: modal closed, going next', modalId);
    reportOnboardingWaitCloseObserver.disconnect();
    reportOnboardingWaitCloseObserver = null;
    
    // 延迟后进入下一步
    setTimeout(() => {
        if (reportOnboardingActive) {
            nextReportOnboardingStep();
        }
    }, 300);
}
    });
    
    reportOnboardingWaitCloseObserver.observe(modal, {
attributes: true,
attributeFilter: ['class']
    });
}

/**
 * 进入下一步
 */
function nextReportOnboardingStep() {
    // 停止当前演示
    stopHeatmapOnboardingPreview();
    stopPieOnboardingDemo();
    stopPieTooltipSlideDemo();
    stopTrendTooltipSlideDemo();
    
    const prevIndex = reportOnboardingStepIndex;
    const prevStep = REPORT_ONBOARDING_STEPS[prevIndex];
    reportOnboardingStepIndex++;
    const nextStep = REPORT_ONBOARDING_STEPS[reportOnboardingStepIndex];
    
    console.log('[ReportOnboarding] nextStep:', prevStep?.id, '->', nextStep?.id, {
prevIndex,
nextIndex: reportOnboardingStepIndex,
total: REPORT_ONBOARDING_STEPS.length
    });
    
    showReportOnboardingStep(reportOnboardingStepIndex);
}

/**
 * 跳过/结束报告引导
 */
function finishReportOnboarding() {
    console.log('[ReportOnboarding] finish');
    
    // 隐藏遮罩
    const overlay = document.getElementById('onboardingOverlay');
    if (overlay) overlay.classList.remove('show');
    
    // 停止所有演示
    stopHeatmapOnboardingPreview();
    stopPieOnboardingDemo();
    stopPieTooltipSlideDemo();
    stopTrendTooltipSlideDemo();
    
    // 清理状态
    reportOnboardingActive = false;
    reportOnboardingStepIndex = 0;
    reportOnboardingPausedByModal = false;
    reportOnboardingActiveTarget = null;
    
    // 清理监听器
    cleanupReportOnboardingListeners();
    
    // 禁用交互锁
    disableReportOnboardingInteractionLock();
    
    // 恢复主引导状态
    isMainOnboardingPaused = false;
    onboardingFlow = 'none';
    
    // 显示完成提示
    showOnboardingFinishTip();
}

// ============================================================
// 报告引导交互锁
// ============================================================

function handleReportOnboardingInteraction(e) {
    if (!reportOnboardingInteractionLockEnabled) return;
    if (!reportOnboardingActive) return;
    if (reportOnboardingPausedByModal) return;
    
    const target = e.target;
    if (!target) return;
    
    // 允许气泡内交互
    if (target.closest('.onboarding-bubble')) return;
    
    // 允许高亮目标交互
    if (reportOnboardingActiveTarget && reportOnboardingActiveTarget.contains(target)) return;
    
    // 阻止其他交互
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
}

function enableReportOnboardingInteractionLock() {
    if (reportOnboardingInteractionLockEnabled) return;
    reportOnboardingInteractionLockEnabled = true;
    
    const opts = { passive: false, capture: true };
    window.addEventListener('pointerdown', handleReportOnboardingInteraction, opts);
    window.addEventListener('touchstart', handleReportOnboardingInteraction, opts);
    window.addEventListener('touchmove', handleReportOnboardingInteraction, opts);
    window.addEventListener('wheel', handleReportOnboardingInteraction, opts);
    window.addEventListener('click', handleReportOnboardingInteraction, opts);
    window.addEventListener('mousedown', handleReportOnboardingInteraction, opts);
    
    console.log('[ReportOnboarding] interaction lock ENABLED');
}

function disableReportOnboardingInteractionLock() {
    if (!reportOnboardingInteractionLockEnabled) return;
    reportOnboardingInteractionLockEnabled = false;
    
    const opts = { passive: false, capture: true };
    window.removeEventListener('pointerdown', handleReportOnboardingInteraction, opts);
    window.removeEventListener('touchstart', handleReportOnboardingInteraction, opts);
    window.removeEventListener('touchmove', handleReportOnboardingInteraction, opts);
    window.removeEventListener('wheel', handleReportOnboardingInteraction, opts);
    window.removeEventListener('click', handleReportOnboardingInteraction, opts);
    window.removeEventListener('mousedown', handleReportOnboardingInteraction, opts);
    
    console.log('[ReportOnboarding] interaction lock DISABLED');
}

// ============================================================
// 报告引导弹窗暂停机制
// ============================================================

let reportOnboardingModalObservers = []; // 多个弹窗的观察器
let reportOnboardingDemoTriggeredModal = false; // 是否由演示触发的弹窗

function setupReportOnboardingModalWatch() {
    cleanupReportOnboardingListeners();
    
    // 需要监听的弹窗列表
    const modalIds = ['dayDetailModal', 'categoryDetailModal'];
    
    modalIds.forEach(modalId => {
const modal = document.getElementById(modalId);
if (!modal) {
    console.log('[ReportOnboarding]', modalId, 'not found, skip watch');
    return;
}

const observer = new MutationObserver(() => {
    const isShowing = modal.classList.contains('show');
    
    if (isShowing && !reportOnboardingPausedByModal && reportOnboardingActive) {
        // 弹窗打开 → 暂停引导
        console.log('[ReportOnboarding] PAUSE by modal', modalId, {
            demoTriggered: reportOnboardingDemoTriggeredModal,
            currentStep: REPORT_ONBOARDING_STEPS[reportOnboardingStepIndex]?.id
        });
        reportOnboardingPausedByModal = true;
        
        const overlay = document.getElementById('onboardingOverlay');
        if (overlay) overlay.classList.remove('show');
        
        disableReportOnboardingInteractionLock();
        stopHeatmapOnboardingPreview();
        stopPieOnboardingDemo();
        stopPieTooltipSlideDemo();
        stopTrendTooltipSlideDemo();
        
    } else if (!isShowing && reportOnboardingPausedByModal && reportOnboardingActive) {
        // 检查是否还有其他弹窗打开
        const anyModalOpen = modalIds.some(id => {
            const m = document.getElementById(id);
            return m && m.classList.contains('show');
        });
        
        if (!anyModalOpen) {
            // 所有弹窗都关闭 → 进入下一步
            const currentStep = REPORT_ONBOARDING_STEPS[reportOnboardingStepIndex];
            
            console.log('[ReportOnboarding] modal closed, go next step', modalId, {
                currentStep: currentStep?.id
            });
            
            reportOnboardingPausedByModal = false;
            reportOnboardingDemoTriggeredModal = false;
            
            enableReportOnboardingInteractionLock();
            
            // 弹窗关闭后统一进入下一步
            setTimeout(() => {
                if (reportOnboardingActive) {
                    nextReportOnboardingStep();
                }
            }, 300);
        }
    }
});

observer.observe(modal, {
    attributes: true,
    attributeFilter: ['class']
});

reportOnboardingModalObservers.push(observer);
console.log('[ReportOnboarding] modal watch SETUP for', modalId);
    });
}

function cleanupReportOnboardingListeners() {
    reportOnboardingModalObservers.forEach(obs => obs.disconnect());
    reportOnboardingModalObservers = [];
    stopHeatmapOnboardingPreview();
    stopPieOnboardingDemo();
    stopPieTooltipSlideDemo();
    stopTrendTooltipSlideDemo();
}

// ============================================================
// 兼容旧版 API（供 nextOnboardingStep 调用）
// ============================================================
const reportOnboardingSteps = REPORT_ONBOARDING_STEPS;

// [v7.11.0] 查找有颜色的热力图格子（用于引导演示）
function findColoredHeatmapCell() {
    // 优先找有数据的格子
    const cells = document.querySelectorAll('.heatmap-day .heatmap-day-content[class*="net-"]');
    if (cells.length > 0) {
// 返回中间位置的格子，视觉效果更好
return cells[Math.floor(cells.length / 2)]?.parentElement || cells[0]?.parentElement;
    }
    // 如果没有有数据的格子，返回任意格子
    return document.querySelector('.heatmap-day');
}

// [v7.11.0] 自动演示饼图扇形外扩动画
function triggerPieSliceDemo() {
    const container = document.querySelector('.pie-chart-container');
    if (!container) return;
    
    const slices = container.querySelectorAll('.pie-highlight-slice');
    if (slices.length === 0) return;
    
    // 找一个较大的扇形演示（避免太小看不清）
    let targetSlice = slices[0];
    slices.forEach(slice => {
const baseD = slice.getAttribute('data-d-base') || '';
// 简单判断：路径字符串越长，扇形可能越大
if (baseD.length > (targetSlice.getAttribute('data-d-base') || '').length) {
    targetSlice = slice;
}
    });
    
    // 触发外扩动画
    targetSlice.classList.add('active');
    const expandedD = targetSlice.getAttribute('data-d-expanded');
    if (expandedD) targetSlice.setAttribute('d', expandedD);
    
    // 1.5秒后恢复
    setTimeout(() => {
targetSlice.classList.remove('active');
const baseD = targetSlice.getAttribute('data-d-base');
if (baseD) targetSlice.setAttribute('d', baseD);
    }, 1500);
}

// ============================================================
// [v7.11.0] 报告引导演示函数
// ============================================================

// 饼图演示状态
let pieOnboardingDemoActive = false;
let pieOnboardingDemoTimer = null;

// 停止饼图引导演示
function stopPieOnboardingDemo() {
    pieOnboardingDemoActive = false;
    if (pieOnboardingDemoTimer) {
clearTimeout(pieOnboardingDemoTimer);
pieOnboardingDemoTimer = null;
    }
    // 恢复所有扇形
    const slices = document.querySelectorAll('.pie-highlight-slice');
    slices.forEach(slice => {
slice.classList.remove('active');
const baseD = slice.getAttribute('data-d-base');
if (baseD) slice.setAttribute('d', baseD);
    });
}

// [v7.11.0] 饼图演示：外扩动画 + 自动打开详情
function startPieOnboardingDemo() {
    stopPieOnboardingDemo();
    pieOnboardingDemoActive = true;
    
    const container = document.querySelector('.pie-chart-container[data-pie-meta]');
    if (!container) {
console.log('[ReportOnboarding] startPieOnboardingDemo: no container');
return;
    }
    
    // 从 data-pie-meta 属性获取 meta 数据
    const metaStr = container.getAttribute('data-pie-meta');
    if (!metaStr) {
console.log('[ReportOnboarding] startPieOnboardingDemo: no meta attribute');
return;
    }
    
    let meta;
    try {
meta = JSON.parse(decodeURIComponent(metaStr));
    } catch(e) {
console.log('[ReportOnboarding] startPieOnboardingDemo: meta parse error', e);
return;
    }
    
    const slices = Array.from(container.querySelectorAll('.pie-highlight-slice'));
    if (slices.length === 0 || !meta || !meta.slices || meta.slices.length === 0) {
console.log('[ReportOnboarding] startPieOnboardingDemo: no slices or meta data');
return;
    }
    
    // 找一个较大的扇形
    let targetSlice = slices[0];
    let targetIndex = 0;
    slices.forEach((slice, idx) => {
const baseD = slice.getAttribute('data-d-base') || '';
if (baseD.length > (targetSlice.getAttribute('data-d-base') || '').length) {
    targetSlice = slice;
    targetIndex = idx;
}
    });
    
    const sliceData = meta.slices[targetIndex];
    console.log('[ReportOnboarding] startPieOnboardingDemo: target slice', targetIndex, sliceData?.name);
    
    // 触发外扩动画
    targetSlice.classList.add('active');
    const expandedD = targetSlice.getAttribute('data-d-expanded');
    if (expandedD) targetSlice.setAttribute('d', expandedD);
    
    // 2秒后打开详情页（弹窗监听会自动暂停引导）
    pieOnboardingDemoTimer = setTimeout(() => {
if (!pieOnboardingDemoActive) return;

// 恢复扇形
targetSlice.classList.remove('active');
const baseD = targetSlice.getAttribute('data-d-base');
if (baseD) targetSlice.setAttribute('d', baseD);

// 打开分类详情
if (sliceData && sliceData.name) {
    console.log('[ReportOnboarding] opening category detail:', sliceData.name, meta.typeKey);
    // 标记这是演示触发的弹窗，关闭后应该进入下一步
    reportOnboardingDemoTriggeredModal = true;
    // 使用正确的函数打开详情，fromPie=true 表示从饼图进入
    showCategoryDetail(sliceData.name, meta.typeKey || 'earn', true);
}

pieOnboardingDemoActive = false;
    }, 2000);
}

// [v7.11.0] 饼图悬浮窗滑动演示
let pieTooltipSlideDemoActive = false;
let pieTooltipSlideDemoTimer = null;

function stopPieTooltipSlideDemo() {
    pieTooltipSlideDemoActive = false;
    if (pieTooltipSlideDemoTimer) {
clearTimeout(pieTooltipSlideDemoTimer);
pieTooltipSlideDemoTimer = null;
    }
    // 隐藏 tooltip
    if (typeof hidePieTooltip === 'function') {
hidePieTooltip();
    }
    // 清除高亮
    if (typeof clearPieActiveHighlight === 'function') {
clearPieActiveHighlight();
    }
}

function startPieTooltipSlideDemo() {
    stopPieTooltipSlideDemo();
    pieTooltipSlideDemoActive = true;
    
    const container = document.querySelector('.pie-chart-container[data-pie-meta]');
    if (!container) {
console.log('[ReportOnboarding] pie tooltip demo: no container');
return;
    }
    
    // 从 data-pie-meta 属性获取 meta 数据
    const metaStr = container.getAttribute('data-pie-meta');
    if (!metaStr) {
console.log('[ReportOnboarding] pie tooltip demo: no meta attribute');
return;
    }
    
    let meta;
    try {
meta = JSON.parse(decodeURIComponent(metaStr));
    } catch(e) {
console.log('[ReportOnboarding] pie tooltip demo: meta parse error', e);
return;
    }
    
    if (!meta || !meta.slices || meta.slices.length === 0) {
console.log('[ReportOnboarding] pie tooltip demo: no slices in meta');
return;
    }
    
    console.log('[ReportOnboarding] pie tooltip demo START (circle mode), slices:', meta.slices.length);
    
    // 获取饼图中心和半径
    const svg = container.querySelector('svg');
    const svgRect = svg ? svg.getBoundingClientRect() : container.getBoundingClientRect();
    const cx = svgRect.left + svgRect.width / 2;
    const cy = svgRect.top + svgRect.height / 2;
    const radius = Math.min(svgRect.width, svgRect.height) / 2 * 0.6;
    
    // 模拟长按画圆圈：每帧移动一小步
    let angle = -90; // 从顶部开始
    const angleStep = 4; // 每步旋转角度（度）
    const frameInterval = 50; // 每帧间隔5ms，更流畅
    
    const animateCircle = () => {
if (!pieTooltipSlideDemoActive) return;

// 计算当前位置
const rad = angle * Math.PI / 180;
const x = cx + radius * Math.cos(rad);
const y = cy + radius * Math.sin(rad);

// 找到当前位置对应的扇形
const slice = getPieSliceAtPoint(container, meta, x, y);
if (slice) {
    // 设置高亮和显示tooltip
    setPieActiveHighlight(container, meta, slice);
    showPieTooltip(meta, slice, x, y, true);
}

// 更新角度
angle += angleStep;
if (angle >= 270) { // 完成一圈
    angle = -90;
}

pieTooltipSlideDemoTimer = setTimeout(animateCircle, frameInterval);
    };
    
    // 开始动画
    animateCircle();
}

// [v7.11.0] 走势分析悬浮窗滑动演示
let trendTooltipSlideDemoActive = false;
let trendTooltipSlideDemoTimer = null;
let trendTooltipSlideDemoRAF = null;
let trendTooltipSlideDemoStart = 0;
let trendTooltipSlideDemoLastIndex = -1;
let trendTooltipDemoCancelledByUser = false; // [v7.18.4] 标记演示是否被用户交互取消

function stopTrendTooltipSlideDemo() {
    trendTooltipSlideDemoActive = false;
    if (trendTooltipSlideDemoTimer) {
clearTimeout(trendTooltipSlideDemoTimer);
trendTooltipSlideDemoTimer = null;
    }
    if (trendTooltipSlideDemoRAF) {
cancelAnimationFrame(trendTooltipSlideDemoRAF);
trendTooltipSlideDemoRAF = null;
    }
    if (typeof hideTrendTooltip === 'function') {
hideTrendTooltip();
    }
    if (typeof clearTrendActiveBar === 'function') {
clearTrendActiveBar();
    }
}

// [v7.18.4] 停止演示并标记为用户交互取消
function stopTrendTooltipDemoByUser() {
    trendTooltipDemoCancelledByUser = true;
    stopTrendTooltipSlideDemo();
}

function startTrendTooltipSlideDemo() {
    stopTrendTooltipSlideDemo();
    trendTooltipSlideDemoActive = true;
    
    const bars = Array.from(document.querySelectorAll('.trend-day[data-tooltip]'));
    if (bars.length === 0) {
console.log('[ReportOnboarding] trend tooltip demo: no bars');
return;
    }
    
    console.log('[ReportOnboarding] trend tooltip demo START, bars:', bars.length);
    const barRects = bars.map(bar => bar.getBoundingClientRect());
    const minX = barRects[0].left;
    const maxX = barRects[barRects.length - 1].right;
    const midY = barRects[0].top + barRects[0].height / 2;
    const duration = 16640; // [v7.18.4] 动画速度降低60%（总计降低约70%）

    trendTooltipSlideDemoStart = performance.now();
    trendTooltipSlideDemoLastIndex = -1;

    const pickIndexByX = (x) => {
for (let i = 0; i < barRects.length; i++) {
    if (x <= barRects[i].right) return i;
}
return barRects.length - 1;
    };

    const frame = (now) => {
if (!trendTooltipSlideDemoActive) return;
const elapsed = now - trendTooltipSlideDemoStart;
const phase = (elapsed % (duration * 2)) / duration;
const t = phase <= 1 ? phase : 2 - phase; // ping-pong
const x = minX + (maxX - minX) * t;
const index = pickIndexByX(x);

if (index !== trendTooltipSlideDemoLastIndex) {
    trendTooltipSlideDemoLastIndex = index;
    const bar = bars[index];
    if (bar) {
        if (typeof clearTrendActiveBar === 'function') {
            clearTrendActiveBar();
        }
        bar.classList.add('active');
        if (typeof showTrendTooltip === 'function') {
            showTrendTooltip(bar, true);
        }
    }
} else {
    const bar = bars[index];
    if (bar && typeof showTrendTooltip === 'function') {
        showTrendTooltip(bar, true);
    }
}

trendTooltipSlideDemoRAF = requestAnimationFrame(frame);
    };

    trendTooltipSlideDemoRAF = requestAnimationFrame(frame);
}

// [v7.10.1] 设置系统引导步骤
const settingsOnboardingSteps = [
    {
id: 'settings-nav',
selector: '.tab-button[data-tab="settings"]',
title: '进入设置页面',
text: '点击底部「设置」标签，管理你的账户和偏好。',
tab: 'earn'
    },
    {
id: 'sync-section',
selector: '#syncSection',
title: '☁️ 数据同步',
text: '使用邮箱注册登录后，可以在多台设备间同步任务和记录。「快速开始」适合单设备用户。',
tab: 'settings'
    },
    {
id: 'appearance',
selector: '#accentSelector',
title: '🎨 外观设置',
text: '选择主题配色、上传自定义背景，还可以切换「经典」或「通透」卡片样式。',
tab: 'settings',
scrollIntoView: true
    },
    {
id: 'sleep-card',
selector: '#sleepSettingsCard',
title: '😴 睡眠时间管理',
text: '设置就寝/起床时间，系统会根据实际睡眠情况给予奖励或扣除时间。',
tab: 'settings',
scrollIntoView: true
    },
    {
id: 'screen-time-card',
selector: '#screenTimeSettingsCard',
title: '📱 屏幕时间管理',
text: '设置每日屏幕时间限额，超时消费、节省奖励，帮助控制手机使用。',
tab: 'settings',
scrollIntoView: true
    },
    {
id: 'balance-mode',
selector: '#balanceModeSection',
title: '⚖️ 均衡模式',
text: '开启后，余额越高获得倍率越低，鼓励及时使用余额，保持收支平衡。',
tab: 'settings',
scrollIntoView: true
    },
    {
id: 'data-management',
selector: '#data-btn-container',
title: '💾 数据管理',
text: '导出数据备份、导入恢复、或清空重新开始。定期备份是个好习惯！设置引导到此结束。',
tab: 'settings',
scrollIntoView: true
    }
];

// [v7.25.1] 通透模式专属引导：合并为单步，动态获取目标确保可见
const glassTuningOnboardingSteps = [
    {
id: 'glass-tuning',
getTarget: () => {
    const el = document.getElementById('glassStrengthSetting');
    if (!el || el.offsetParent === null) return null;
    return el;
},
title: '调节通透效果',
text: '左右拖动「通透强度」和「模糊强度」滑块，实时预览效果，找到最适合的视觉氛围。',
tab: 'settings',
scrollIntoView: true
    }
];

// [v7.10.1] 当前激活的引导模块
let currentOnboardingModule = 'task';
let isManualTaskOnboarding = false; // 从设置页手动启动的任务引导
let isMainOnboardingPaused = false;

// [v7.11.0] 引导启动时重置主滚动位置，避免跨页面滚动继承
function resetOnboardingScrollPosition() {
    const container = document.getElementById('appScrollContainer');
    if (!container) return;
    container.scrollTop = 0;
    container.scrollLeft = 0;
}

function getOnboardingStepsForModule(module) {
    switch (module) {
case 'report': return reportOnboardingSteps;
case 'settings': return settingsOnboardingSteps;
case 'glass-tuning': return glassTuningOnboardingSteps;
case 'task':
default: return onboardingSteps;
    }
}

// [v7.10.1] 启动指定模块的引导
async function startOnboardingModule(module) {
    currentOnboardingModule = module;
    console.log('[Onboarding] 启动引导模块:', module);
    
    if (module === 'task') {
isMainOnboardingPaused = false;
// 任务系统引导需要使用示例数据，已登录用户需先退出
if (isLoggedIn()) {
showConfirmModal(
    '需要退出登录',
    '为了展示完整的引导示例，需要先退出登录并使用示例数据。您的云端数据不会丢失，引导结束后可重新登录。',
    async () => {
        await handleLogout();
        // 退出后会自动清空数据，然后加载示例数据并启动引导
        setTimeout(async () => {
            isManualTaskOnboarding = true;
            await initDemoData();
            // [v9.17.4-hotfix4] 等 DOM 完全渲染后再启动任务引导
            switchTab('earn');
            setTimeout(() => startTaskOnboarding(), 600);
        }, 300);
    },
    '退出并开始',
    '取消'
);
return;
}

// 未登录状态：直接加载示例数据并启动引导
isManualTaskOnboarding = true;
await initDemoData();
// [v9.17.4-hotfix4] 等 DOM 完全渲染后再启动任务引导
// 之前的 setTimeout 150ms 不足以让 #recentEarnTasks 渲染，导致步骤 2 找不到任务卡
switchTab('earn');
setTimeout(() => startTaskOnboarding(), 600);
    } else if (module === 'report') {
// [v7.11.0] 使用独立的报告引导系统
console.log('[Onboarding] 启动独立报告引导');
startReportOnboarding();
    } else {
// 暂停主引导，避免与设置引导冲突
isMainOnboardingPaused = true;
const overlay = document.getElementById('onboardingOverlay');
if (overlay) overlay.classList.remove('show');
onboardingFlow = 'none';
// 设置系统使用简化引导
startSimpleOnboarding(module);
    }
}

// [v7.11.0] 简化引导（报告/设置系统）- 支持交互式步骤
function startSimpleOnboarding(module) {
    const steps = getOnboardingStepsForModule(module);
    if (!steps || steps.length === 0) return;
    
    simpleOnboardingStepIndex = 0;
    simpleOnboardingSteps = steps;
    simpleOnboardingWaitingFor = null;
    cleanupSimpleOnboardingListeners();
    isSimpleOnboardingActive = true;
    onboardingFlow = 'simple';
    enableSimpleOnboardingInteractionLock();
    setupSimpleOnboardingModalPause('dayDetailModal');
    showSimpleOnboardingStep(0);
}

let simpleOnboardingStepIndex = 0;
let simpleOnboardingSteps = [];
let simpleOnboardingWaitingFor = null; // 当前等待的弹窗ID
let simpleOnboardingModalObserver = null;
let simpleOnboardingPauseObserver = null;
let simpleOnboardingActiveTarget = null;
let simpleOnboardingPausedByModal = false;
let simpleOnboardingInteractionLockEnabled = false;
let isSimpleOnboardingActive = false;

// [v7.11.0] 引导交互锁：仅允许高亮区域与气泡交互
function setSimpleOnboardingActiveTarget(target) {
    simpleOnboardingActiveTarget = target || null;
}

function isSimpleOnboardingEventAllowed(eventTarget) {
    if (!eventTarget) return false;
    // 允许气泡内交互
    if (eventTarget.closest('.onboarding-bubble')) return true;
    // 允许高亮目标交互
    const target = simpleOnboardingActiveTarget;
    if (!target) return false;
    if (target._isComposite && Array.isArray(target.elements)) {
return target.elements.some(el => el && el.contains(eventTarget));
    }
    return target.contains(eventTarget);
}

function handleSimpleOnboardingInteraction(e) {
    if (!simpleOnboardingInteractionLockEnabled) return;
    if (isSimpleOnboardingEventAllowed(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
}

function enableSimpleOnboardingInteractionLock() {
    if (simpleOnboardingInteractionLockEnabled) return;
    simpleOnboardingInteractionLockEnabled = true;
    const opts = { passive: false, capture: true };
    window.addEventListener('pointerdown', handleSimpleOnboardingInteraction, opts);
    window.addEventListener('touchstart', handleSimpleOnboardingInteraction, opts);
    window.addEventListener('touchmove', handleSimpleOnboardingInteraction, opts);
    window.addEventListener('wheel', handleSimpleOnboardingInteraction, opts);
    window.addEventListener('click', handleSimpleOnboardingInteraction, opts);
    window.addEventListener('mousedown', handleSimpleOnboardingInteraction, opts);
}

function disableSimpleOnboardingInteractionLock() {
    if (!simpleOnboardingInteractionLockEnabled) return;
    simpleOnboardingInteractionLockEnabled = false;
    const opts = { passive: false, capture: true };
    window.removeEventListener('pointerdown', handleSimpleOnboardingInteraction, opts);
    window.removeEventListener('touchstart', handleSimpleOnboardingInteraction, opts);
    window.removeEventListener('touchmove', handleSimpleOnboardingInteraction, opts);
    window.removeEventListener('wheel', handleSimpleOnboardingInteraction, opts);
    window.removeEventListener('click', handleSimpleOnboardingInteraction, opts);
    window.removeEventListener('mousedown', handleSimpleOnboardingInteraction, opts);
}

// [v7.11.0] 弹窗出现时暂停遮罩，关闭后恢复
function setupSimpleOnboardingModalPause(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    if (simpleOnboardingPauseObserver) simpleOnboardingPauseObserver.disconnect();
    simpleOnboardingPauseObserver = new MutationObserver(() => {
const isShowing = modal.classList.contains('show');
const overlay = document.getElementById('onboardingOverlay');
if (isShowing && !simpleOnboardingPausedByModal && simpleOnboardingSteps.length > 0) {
    console.log('[Onboarding][Simple] paused by modal', modalId);
    simpleOnboardingPausedByModal = true;
    if (overlay) overlay.classList.remove('show');
    disableSimpleOnboardingInteractionLock();
    stopHeatmapOnboardingPreview();
} else if (!isShowing && simpleOnboardingPausedByModal) {
    console.log('[Onboarding][Simple] resume after modal', modalId);
    simpleOnboardingPausedByModal = false;
    if (overlay) overlay.classList.add('show');
    enableSimpleOnboardingInteractionLock();
    // 重新定位当前步骤
    showSimpleOnboardingStep(simpleOnboardingStepIndex);
}
    });
    simpleOnboardingPauseObserver.observe(modal, { attributes: true, attributeFilter: ['class'] });
}

function showSimpleOnboardingStep(stepIndex) {
    const step = simpleOnboardingSteps[stepIndex];
    if (!step) {
finishSimpleOnboarding();
return;
    }
    
    console.log('[Onboarding][Simple] step', stepIndex, step.id, {
active: isSimpleOnboardingActive,
stepsCount: simpleOnboardingSteps.length,
flow: onboardingFlow,
tab: step.tab || null
    });

    // [v7.11.0] 强制确保在正确的页面
    if (step.tab) {
switchTab(step.tab);
    }
    // [v9.17.4] 同步"上一步"按钮状态
    updateOnboardingPrevBtn();

    setTimeout(() => {
// 支持 getTarget 动态获取目标
let target = null;
if (step.getTarget) {
    target = step.getTarget();
} else if (step.selector) {
    target = document.querySelector(step.selector);
}

if (!target) {
    console.log('[Onboarding][Simple] target missing', step.selector || step.id, {
        retry: step._retryCount || 0,
        tab: step.tab || null
    });
    // [v7.11.0] 增加重试机制，最多重试3次
    const retryCount = step._retryCount || 0;
    if (retryCount < 3) {
        step._retryCount = retryCount + 1;
        console.log('[Onboarding] 重试第', step._retryCount, '次');
        setTimeout(() => showSimpleOnboardingStep(stepIndex), 300);
        return;
    }
    // 重试失败，清除重试计数并跳到下一步
    step._retryCount = 0;
    nextSimpleOnboardingStep();
    return;
}

// 找到目标，清除重试计数
step._retryCount = 0;
setSimpleOnboardingActiveTarget(target);
console.log('[Onboarding][Simple] target found', step.id, {
    selector: step.selector || null,
    targetTag: target.tagName,
    targetId: target.id || null,
    targetClass: target.className || null
});

continueWithTarget(target, step);
    }, 150);
}

function continueWithTarget(target, step) {
    // 切换步骤时停止上一步的演示
    stopHeatmapOnboardingPreview();
    // 用户实际操作时停止演示
    if (target) {
const stopHandler = () => stopHeatmapOnboardingPreview();
target.addEventListener('pointerdown', stopHandler, { once: true });
target.addEventListener('touchstart', stopHandler, { once: true, passive: true });
    }
    // [v7.11.0] 使用任务引导同款定位与滚动逻辑
    const overlay = document.getElementById('onboardingOverlay');
    if (overlay) {
overlay.classList.add('show');
    }
    if (step.scrollIntoView) {
maybeScrollIntoView(target, () => {
    positionOnboardingAfterScroll(target, step);
});
    } else {
positionOnboardingAfterScroll(target, step);
    }
}

// [v7.11.0] 设置监听弹窗打开/关闭
function setupWaitForModal(modalId, action) {
    simpleOnboardingWaitingFor = { modalId, action };
    
    const modal = document.getElementById(modalId);
    if (!modal) {
console.log('[Onboarding] 等待的弹窗不存在:', modalId);
return;
    }
    
    // 如果已经满足条件，直接进入下一步
    const isShowing = modal.classList.contains('show');
    if ((action === 'open' && isShowing) || (action === 'close' && !isShowing)) {
setTimeout(() => {
    simpleOnboardingWaitingFor = null;
    nextSimpleOnboardingStep();
}, 300);
return;
    }
    
    // 使用 MutationObserver 监听 class 变化
    if (simpleOnboardingModalObserver) {
simpleOnboardingModalObserver.disconnect();
    }
    
    simpleOnboardingModalObserver = new MutationObserver((mutations) => {
for (const mutation of mutations) {
    if (mutation.attributeName === 'class') {
        const isNowShowing = modal.classList.contains('show');
        if ((action === 'open' && isNowShowing) || (action === 'close' && !isNowShowing)) {
            console.log('[Onboarding] 弹窗状态变化，进入下一步:', modalId, action);
            simpleOnboardingModalObserver.disconnect();
            simpleOnboardingModalObserver = null;
            simpleOnboardingWaitingFor = null;
            setTimeout(() => nextSimpleOnboardingStep(), 300);
            break;
        }
    }
}
    });
    
    simpleOnboardingModalObserver.observe(modal, { attributes: true, attributeFilter: ['class'] });
    console.log('[Onboarding] 开始监听弹窗:', modalId, action);
}

function cleanupSimpleOnboardingListeners() {
    if (simpleOnboardingModalObserver) {
simpleOnboardingModalObserver.disconnect();
simpleOnboardingModalObserver = null;
    }
    if (simpleOnboardingPauseObserver) {
simpleOnboardingPauseObserver.disconnect();
simpleOnboardingPauseObserver = null;
    }
    simpleOnboardingWaitingFor = null;
    setSimpleOnboardingActiveTarget(null);
    disableSimpleOnboardingInteractionLock();
    stopHeatmapOnboardingPreview();
}

function nextSimpleOnboardingStep() {
    console.log('[Onboarding][Simple] next step', {
currentIndex: simpleOnboardingStepIndex,
stepsCount: simpleOnboardingSteps.length,
active: isSimpleOnboardingActive,
flow: onboardingFlow
    });
    simpleOnboardingStepIndex++;
    showSimpleOnboardingStep(simpleOnboardingStepIndex);
}

function finishSimpleOnboarding() {
    const overlay = document.getElementById('onboardingOverlay');
    if (overlay) {
overlay.classList.remove('show');
    }
    cleanupSimpleOnboardingListeners();
    simpleOnboardingStepIndex = 0;
    simpleOnboardingSteps = [];
    isSimpleOnboardingActive = false;
    if (onboardingFlow === 'simple') {
onboardingFlow = 'none';
    }
    console.log('[Onboarding][Simple] completed');
}

function getVisibleElement(selector) {
    const el = document.querySelector(selector);
    if (!el) {
console.log('[Onboarding] getVisibleElement:', selector, '→ 元素不存在');
return null;
    }
    if (el.classList.contains('hidden')) {
console.log('[Onboarding] getVisibleElement:', selector, '→ 有 hidden 类');
return null;
    }
    if (el.offsetParent === null && el.getClientRects().length === 0) {
console.log('[Onboarding] getVisibleElement:', selector, '→ 不可见(offsetParent=null)');
return null;
    }
    return el;
}

// [v7.10.1] 修复：只返回指定类型的任务卡片，不回退到任意卡片
function findOnboardingTaskCardInContainer(taskTypes, containerSelector) {
    if (!Array.isArray(taskTypes) || taskTypes.length === 0) {
console.log('[Onboarding] findOnboardingTaskCardInContainer: 无效的 taskTypes');
return null;
    }
    const candidates = tasks.filter(t => taskTypes.includes(t.type));
    console.log('[Onboarding] findOnboardingTaskCardInContainer: 找到', candidates.length, '个候选任务');
    const sorted = [...candidates].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    const pick = sorted[0];
    if (!pick) {
console.log('[Onboarding] findOnboardingTaskCardInContainer: 没有匹配类型的任务');
return null;
    }
    console.log('[Onboarding] findOnboardingTaskCardInContainer: 选择任务', pick.name, pick.id);
    const container = document.querySelector(containerSelector);
    if (container) {
const recentCard = container.querySelector(`.task-card[data-task-id="${pick.id}"]`);
if (recentCard) {
    console.log('[Onboarding] 在容器中找到卡片');
    return recentCard;
}
console.log('[Onboarding] 容器中未找到，尝试全局');
    }
    // 如果不在最近任务中，尝试全局查找
    const globalCard = document.querySelector(`.task-card[data-task-id="${pick.id}"]`);
    if (globalCard) {
console.log('[Onboarding] 全局找到卡片');
return globalCard;
    }
    console.log('[Onboarding] 全局也未找到卡片');
    return null;
}

// [v7.10.1] 修复：优先习惯任务，回退到同类型非习惯任务，但不回退到不同类型
function findOnboardingHabitTaskCard(taskTypes, containerSelector) {
    if (!Array.isArray(taskTypes) || taskTypes.length === 0) {
console.log('[Onboarding] findOnboardingHabitTaskCard: 无效的 taskTypes');
return null;
    }
    console.log('[Onboarding] findOnboardingHabitTaskCard: 查找类型', taskTypes, '容器', containerSelector);
    console.log('[Onboarding] 当前任务数量:', tasks.length);
    
    // 优先查找习惯任务
    const habitCandidates = tasks.filter(t => taskTypes.includes(t.type) && t.isHabit);
    console.log('[Onboarding] 习惯任务候选:', habitCandidates.map(t => ({ id: t.id, name: t.name, type: t.type, lastUsed: t.lastUsed })));
    
    const sortedHabit = [...habitCandidates].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    const habitPick = sortedHabit[0];
    if (habitPick) {
console.log('[Onboarding] 选择习惯任务:', habitPick.name, habitPick.id);
const container = document.querySelector(containerSelector);
if (container) {
    const card = container.querySelector(`.task-card[data-task-id="${habitPick.id}"]`);
    if (card) {
        console.log('[Onboarding] 在容器中找到卡片');
        return card;
    }
    console.log('[Onboarding] 容器中未找到卡片，尝试全局查找');
}
const globalCard = document.querySelector(`.task-card[data-task-id="${habitPick.id}"]`);
if (globalCard) {
    console.log('[Onboarding] 全局找到卡片');
    return globalCard;
}
console.log('[Onboarding] 全局也未找到卡片');
    }
    // 回退到同类型的非习惯任务
    console.log('[Onboarding] 回退到非习惯任务查找');
    return findOnboardingTaskCardInContainer(taskTypes, containerSelector);
}

// [v7.10.1] 按任务名称查找任务卡片（用于引导指定任务）
function findOnboardingTaskByName(nameKeyword) {
    console.log('[Onboarding] findOnboardingTaskByName:', nameKeyword);
    const task = tasks.find(t => t.name && t.name.includes(nameKeyword));
    if (!task) {
console.log('[Onboarding] 未找到包含关键词的任务:', nameKeyword);
return null;
    }
    console.log('[Onboarding] 找到任务:', task.name, task.id);
    // 优先在最近任务中查找
    const recentCard = document.querySelector(`#recentEarnTasks .task-card[data-task-id="${task.id}"]`);
    if (recentCard) {
console.log('[Onboarding] 在最近任务中找到卡片');
return recentCard;
    }
    // 全局查找
    const globalCard = document.querySelector(`.task-card[data-task-id="${task.id}"]`);
    if (globalCard) {
console.log('[Onboarding] 全局找到卡片');
return globalCard;
    }
    console.log('[Onboarding] 未找到任务卡片');
    return null;
}

// [v7.10.1] 获取引导用的获得任务卡片（优先练吉他）
function getOnboardingEditTaskCard() {
    // 优先查找「练吉他」
    const guitarCard = findOnboardingTaskByName('练吉他');
    if (guitarCard) return guitarCard;
    // 回退到原逻辑
    return findOnboardingHabitTaskCard(['continuous'], '#recentEarnTasks');
}

function getOnboardingSpendTaskCard() {
    return findOnboardingHabitTaskCard(['continuous_redeem', 'instant_redeem'], '#recentSpendTasks');
}

function getOnboardingEditTaskId() {
    if (onboardingEditTaskId && tasks.some(t => t.id === onboardingEditTaskId)) return onboardingEditTaskId;
    const card = getOnboardingEditTaskCard();
    onboardingEditTaskId = card?.dataset?.taskId || null;
    return onboardingEditTaskId;
}

function getOnboardingSpendTaskId() {
    if (onboardingEditSpendTaskId && tasks.some(t => t.id === onboardingEditSpendTaskId)) return onboardingEditSpendTaskId;
    const card = getOnboardingSpendTaskCard();
    onboardingEditSpendTaskId = card?.dataset?.taskId || null;
    return onboardingEditSpendTaskId;
}

// [v7.10.1] 引导期间菜单状态控制
let onboardingMenuLocked = false;

function openOnboardingTaskMenu(taskId) {
    if (!taskId) return;
    const card = document.querySelector(`.task-card[data-task-id="${taskId}"]`);
    const moreBtn = card?.querySelector('.more-btn');
    if (!card || !moreBtn) return;
    // 锁定菜单防止被意外关闭
    onboardingMenuLocked = true;
    toggleTaskMenu({ target: moreBtn, stopPropagation: () => {} });
}

// [v7.10.1] 引导时打开菜单并确保编辑可正常进入
function openOnboardingMenuEdit(taskId) {
    if (!taskId) return;
    openOnboardingTaskMenu(taskId);
    requestAnimationFrame(() => {
const item = getOnboardingEditMenuItem();
if (!item) return;
if (!item.dataset.onboardingEditBound) {
    item.dataset.onboardingEditBound = 'true';
    item.addEventListener('click', () => {
        openOnboardingEditTask(taskId);
    }, { once: true });
}
    });
}

// [v7.10.1] 关闭编辑弹窗（用于切换到下一个任务引导）
function closeOnboardingEditModal() {
    const modal = document.getElementById('taskModal');
    if (modal && modal.classList.contains('show')) {
hideTaskModal();
    }
}

function getOnboardingEditMenuItem() {
    const menu = document.getElementById('globalTaskMenu');
    if (!menu || !menu.classList.contains('show')) return null;
    const items = Array.from(menu.querySelectorAll('.global-task-menu-item'));
    return items.find(item => item.textContent && item.textContent.includes('编辑')) || items[0] || null;
}

// [v7.10.1] 避免重复打开编辑弹窗
function openOnboardingEditTask(taskId) {
    if (!taskId) return;
    const modal = document.getElementById('taskModal');
    // 如果弹窗已打开且是同一个任务，不重复打开
    if (modal && modal.classList.contains('show') && currentEditingTask?.id === taskId) {
return;
    }
    // 解锁菜单（从菜单步骤进入编辑）
    onboardingMenuLocked = false;
    closeGlobalTaskMenu();
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    editTask(task);
    // [v7.10.1] 引导时重置编辑弹窗滚动位置，避免停留在底部
    requestAnimationFrame(() => {
resetOnboardingEditModalScroll();
setTimeout(resetOnboardingEditModalScroll, 60);
    });
}

// [v7.10.1] 重置任务编辑弹窗滚动位置
function resetOnboardingEditModalScroll() {
    const modal = document.getElementById('taskModal');
    const content = modal?.querySelector('.modal-content');
    if (content) {
content.scrollTop = 0;
content.scrollLeft = 0;
    }
}

// [v7.10.1] 确保习惯开关打开并触发 UI 更新
function ensureOnboardingHabitEnabled() {
    console.log('[Onboarding] ensureOnboardingHabitEnabled 开始');
    const toggle = document.getElementById('isHabitToggle');
    if (!toggle) {
console.log('[Onboarding] 未找到 isHabitToggle');
return;
    }
    if (!toggle.checked) {
console.log('[Onboarding] 打开习惯开关');
toggle.checked = true;
toggleHabitSettings(true);
    }
    // 确保消费类型的戒除设置区域正确显示
    const taskType = document.getElementById('taskType')?.value;
    console.log('[Onboarding] 当前任务类型:', taskType);
    if (['continuous_redeem', 'instant_redeem'].includes(taskType)) {
// 触发类型 UI 更新以显示 planDurationGroup
console.log('[Onboarding] 调用 updateTaskTypeUI 显示戒除设置');
try {
    updateTaskTypeUI(taskType);
} catch (e) {
    console.error('[Onboarding] updateTaskTypeUI 异常:', e);
}
// 检查 planDurationGroup 状态
const pg = document.getElementById('planDurationGroup');
console.log('[Onboarding] planDurationGroup hidden?', pg?.classList.contains('hidden'));
    }
}

function buildTaskTypeOnboardingSteps(type) {
    const steps = [];
    const commonEnsureModal = () => {
const modal = document.getElementById('taskModal');
if (!modal || !modal.classList.contains('show')) {
    showTaskModal();
}
    };
    if (type === 'reward') {
steps.push({
    id: 'reward-fixed',
    title: '计次获得：设置获得时间',
    text: '完成一次即可获得固定时间，适合短任务。',
    getTarget: () => getVisibleElement('#fixedTimeGroup'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'reward-habit-toggle',
    title: '习惯系统：开启打卡与连胜',
    text: '打开“设置为习惯”，可设置周期目标与连胜奖励。',
    getTarget: () => getVisibleElement('#habitToggleContainer'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'reward-habit-settings',
    title: '习惯奖励更丰富',
    text: '在习惯设置里添加多层奖励规则，激励持续完成。',
    getTarget: () => getVisibleElement('#habitSettingsGroup'),
    ensure: commonEnsureModal
});
    } else if (type === 'continuous') {
steps.push({
    id: 'continuous-multiplier',
    title: '计时获得：倍率决定收益',
    text: '按实际时长 × 倍率获得时间，适合专注或运动。',
    getTarget: () => getVisibleElement('#multiplierGroup'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'continuous-goal-toggle',
    title: '可选：设置目标',
    text: '给计时获得任务设置目标时长，达到后获得额外奖励。',
    getTarget: () => getVisibleElement('#goalToggleContainer'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'continuous-floating',
    title: '悬浮窗计时器',
    text: '任务运行时显示计时/倒计时，方便随时查看。',
    getTarget: () => getVisibleElement('#floatingTimerToggleContainer'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'continuous-habit-toggle',
    title: '计时也可设为习惯',
    text: '开启习惯后，可设置周期目标并获得连胜奖励。',
    getTarget: () => getVisibleElement('#habitToggleContainer'),
    ensure: commonEnsureModal
});
    } else if (type === 'instant_redeem') {
steps.push({
    id: 'redeem-fixed',
    title: '计次消费：设置消耗时间',
    text: '一次消费固定时间，适合短时娱乐。',
    getTarget: () => getVisibleElement('#consumeTimeGroup'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'abstinence-toggle',
    title: '习惯戒除系统',
    text: '消费任务开启“习惯”后即进入戒除挑战，控制消费获取连胜奖励。',
    getTarget: () => getVisibleElement('#habitToggleContainer'),
    ensure: commonEnsureModal
});
    } else if (type === 'continuous_redeem') {
steps.push({
    id: 'redeem-multiplier',
    title: '计时消费：倍率决定扣减',
    text: '按实际时长 × 倍率消费时间，适合长时间娱乐。',
    getTarget: () => getVisibleElement('#multiplierGroup'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'redeem-floating',
    title: '悬浮窗计时器',
    text: '计时消费也支持悬浮窗，实时掌握消耗时长。',
    getTarget: () => getVisibleElement('#floatingTimerToggleContainer'),
    ensure: commonEnsureModal
});
steps.push({
    id: 'abstinence-toggle',
    title: '习惯戒除系统',
    text: '开启习惯后进入戒除挑战，周期内控制额度即视为达标。',
    getTarget: () => getVisibleElement('#habitToggleContainer'),
    ensure: commonEnsureModal
});
    }
    return steps;
}

function startOnboardingIfNeeded() {
    if (localStorage.getItem('tb_onboarding_done') === 'true') {
localStorage.removeItem('tb_onboarding_pending');
return;
    }
    if (localStorage.getItem('tb_onboarding_pending') !== 'true') return;
    startOnboarding();
}

function startOnboarding() {
    if (isMainOnboardingPaused) {
console.log('[Onboarding] startOnboarding blocked: main paused');
return;
    }
    const overlay = document.getElementById('onboardingOverlay');
    if (!overlay) return;
    overlay.classList.add('show');
    onboardingFlow = 'main';
    console.log('[Onboarding] startOnboarding: flow=main');
    isTaskOnboardingActive = false;
    onboardingStepIndex = 0;
    showOnboardingStep(onboardingStepIndex);
}

function showOnboardingStep(stepIndex) {
    if (isMainOnboardingPaused || currentOnboardingModule === 'report' || currentOnboardingModule === 'settings') {
console.log('[Onboarding] main step blocked', {
    stepIndex,
    module: currentOnboardingModule,
    paused: isMainOnboardingPaused
});
return;
    }
    const step = onboardingSteps[stepIndex];
    if (!step) {
finishOnboarding();
return;
    }

    console.log('[Onboarding] main step', stepIndex, step?.id || null, {
module: currentOnboardingModule,
flow: onboardingFlow
    });

    if (step.tab) {
switchTab(step.tab);
    }
    // [v9.17.4] 同步"上一步"按钮状态
    updateOnboardingPrevBtn();

    setTimeout(() => {
const target = getOnboardingTarget(step);
if (!target) {
    nextOnboardingStep();
    return;
}

positionOnboardingAfterScroll(target, step);
    }, 60);
}

function getOnboardingTarget(step) {
    if (typeof step.getTarget === 'function') {
return step.getTarget();
    }
    if (step.selector) {
return document.querySelector(step.selector);
    }
    return null;
}

// [v9.17.4-hotfix] 安全计算复合目标的包围矩形：过滤掉 0 尺寸或不可见的子元素，
// 避免一个不可见子元素把整个矩形拉到左上角
function getOnboardingCompositeRect(elements) {
    if (!Array.isArray(elements) || elements.length === 0) {
        return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
    }
    const rects = elements
        .map(el => el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null)
        .filter(r => r && r.width > 0 && r.height > 0);
    if (rects.length === 0) {
        return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
    }
    const top = Math.min(...rects.map(r => r.top));
    const left = Math.min(...rects.map(r => r.left));
    const bottom = Math.max(...rects.map(r => r.bottom));
    const right = Math.max(...rects.map(r => r.right));
    return {
        top,
        left,
        bottom,
        right,
        width: right - left,
        height: bottom - top
    };
}

function findOnboardingTaskCard(taskTypes) {
    return findOnboardingTaskCardInContainer(taskTypes, '#recentEarnTasks');
}

function positionOnboardingAfterScroll(target, step, attempts = 0) {
    const refreshedTarget = step ? getOnboardingTarget(step) : target;
    if (!refreshedTarget) return;
    if (attempts === 0) {
console.log('[Onboarding][Position] afterScroll start', {
    stepId: step?.id || null,
    attempts,
    flow: onboardingFlow,
    simpleActive: isSimpleOnboardingActive
});
    }

    // [v7.10.1] 使用双重 rAF 确保布局稳定
    requestAnimationFrame(() => {
requestAnimationFrame(() => {
    const rect = refreshedTarget.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
        if (attempts < 6) {
            setTimeout(() => positionOnboardingAfterScroll(refreshedTarget, step, attempts + 1), 80);
            return;
        }
        // [v9.17.4-hotfix] 连续 6 次仍拿不到有效尺寸：跳过该步骤，避免定位到左上角
        console.warn('[Onboarding][Position] target has zero size after retries, skipping step', step?.id);
        if (onboardingFlow === 'task') {
            nextTaskOnboardingStep();
        } else if (onboardingFlow === 'task-detail') {
            nextTaskDetailOnboardingStep();
        } else if (onboardingFlow === 'report' && reportOnboardingActive) {
            nextReportOnboardingStep();
        } else if (onboardingFlow === 'simple' || isSimpleOnboardingActive) {
            nextSimpleOnboardingStep();
        } else {
            nextOnboardingStep();
        }
        return;
    }
    // [v9.17.4] 复合目标：若所有子元素都不可见（0 尺寸），重试
    if (refreshedTarget._isComposite && Array.isArray(refreshedTarget.elements) && attempts < 4) {
        const allEmpty = refreshedTarget.elements.every(el => {
            const r = el.getBoundingClientRect();
            return r.width === 0 || r.height === 0;
        });
        if (allEmpty) {
            setTimeout(() => positionOnboardingAfterScroll(refreshedTarget, step, attempts + 1), 100);
            return;
        }
    }
    // [v9.17.4] 离屏检测：目标被键盘/弹窗完全遮挡时，尝试先滚到可视区
    if (attempts < 4) {
        const scrollContainer = document.getElementById('appScrollContainer');
        const viewport = scrollContainer ? scrollContainer.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
        const fullyOffscreen = rect.bottom < viewport.top + 8 || rect.top > viewport.bottom - 8;
        if (fullyOffscreen) {
            console.log('[Onboarding][Position] target off-screen, scroll & retry', { attempts, rect });
            if (typeof refreshedTarget.scrollIntoView === 'function') {
                refreshedTarget.scrollIntoView({ block: 'center', behavior: 'auto' });
            }
            setTimeout(() => positionOnboardingAfterScroll(refreshedTarget, step, attempts + 1), 120);
            return;
        }
    }
    console.log('[Onboarding][Position] rect', {
        stepId: step?.id || null,
        attempts,
        rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }
    });
    positionOnboardingForTarget(refreshedTarget, step);
});
    });
}

// [v7.10.1] 智能滚动：支持主页面滚动容器和弹窗内滚动容器
function maybeScrollIntoView(target, callback) {
    if (!target) {
if (callback) callback();
return;
    }

    // 查找目标元素所在的滚动容器
    const scrollContainer = findScrollContainer(target);
    // [v9.17.4-hotfix3] 复合对象：用 elements[0] 的 rect 决定滚动偏移
    // 否则复合 rect 的中心与 card 中心可能偏差较大，导致滚动不到位
    const scrollKey = target._isComposite && Array.isArray(target.elements) && target.elements[0]
        ? target.elements[0]
        : target;
    const rect = scrollKey.getBoundingClientRect();
    
    // 确定视口范围（如果在弹窗内，使用弹窗范围）
    let viewportTop = 0;
    let viewportHeight = window.innerHeight;
    
    if (scrollContainer && scrollContainer !== document.getElementById('appScrollContainer')) {
const containerRect = scrollContainer.getBoundingClientRect();
viewportTop = containerRect.top;
viewportHeight = containerRect.height;
    }
    
    const center = rect.top + rect.height / 2;
    const viewportCenter = viewportTop + viewportHeight / 2;
    const threshold = Math.min(140, viewportHeight * 0.2);
    const isOutOfCenterRange = Math.abs(center - viewportCenter) > threshold;
    
    // 检查是否在可视区域内
    const isAboveView = rect.bottom < viewportTop + 60;
    const isBelowView = rect.top > viewportTop + viewportHeight - 60;
    const needsScroll = isOutOfCenterRange || isAboveView || isBelowView;
    
    if (needsScroll && scrollContainer) {
// 计算需要滚动的距离
const scrollOffset = center - viewportCenter;
const targetScrollTop = scrollContainer.scrollTop + scrollOffset;

// 监听滚动结束
let scrollEndTimer = null;
const onScrollEnd = () => {
    if (scrollEndTimer) clearTimeout(scrollEndTimer);
    scrollEndTimer = setTimeout(() => {
        scrollContainer.removeEventListener('scroll', onScrollEnd);
        if (callback) callback();
    }, 80);
};

scrollContainer.addEventListener('scroll', onScrollEnd);

// 执行滚动
scrollContainer.scrollTo({
    top: Math.max(0, targetScrollTop),
    behavior: 'smooth'
});

// 安全超时：如果滚动没有触发（已经在位置），也要调用回调
setTimeout(() => {
    scrollContainer.removeEventListener('scroll', onScrollEnd);
    if (callback) callback();
}, 400);
    } else {
if (callback) callback();
    }
}

// [v7.10.1] 查找元素所在的滚动容器
function findScrollContainer(element) {
    if (!element) return null;
    
    // [v7.10.1] 支持复合元素
    const realElement = element._isComposite ? element.elements[0] : element;
    if (!realElement) return null;
    
    // 先检查是否在弹窗内
    const modal = realElement.closest('.modal.show');
    if (modal) {
const modalContent = modal.querySelector('.modal-content');
if (modalContent && modalContent.scrollHeight > modalContent.clientHeight) {
    return modalContent;
}
    }
    
    // 否则返回主滚动容器
    return document.getElementById('appScrollContainer');
}

function positionOnboardingForTarget(target, step) {
    const overlay = document.getElementById('onboardingOverlay');
    if (!overlay) return;
    const highlight = overlay.querySelector('.onboarding-highlight');
    const bubble = overlay.querySelector('.onboarding-bubble');
    const titleEl = overlay.querySelector('.onboarding-title');
    const textEl = overlay.querySelector('.onboarding-text');
    const arrow = overlay.querySelector('.onboarding-arrow');

    // 更新文本内容
    titleEl.textContent = step.title;
    if (step.useHtml) {
textEl.innerHTML = step.text;
    } else {
textEl.textContent = step.text;
    }

    const rect = target.getBoundingClientRect();
    
    // [v7.10.1] 检查目标是否在可视区域内（考虑滚动容器）
    const scrollContainer = findScrollContainer(target);
    let visibleRect = { ...rect };
    
    if (scrollContainer) {
const containerRect = scrollContainer.getBoundingClientRect();
visibleRect = {
    left: Math.max(rect.left, containerRect.left),
    top: Math.max(rect.top, containerRect.top),
    right: Math.min(rect.right, containerRect.right),
    bottom: Math.min(rect.bottom, containerRect.bottom),
    width: rect.width,
    height: rect.height
};
visibleRect.width = visibleRect.right - visibleRect.left;
visibleRect.height = visibleRect.bottom - visibleRect.top;

if (visibleRect.width <= 0 || visibleRect.height <= 0) {
    visibleRect = rect;
}
    }
    
    const viewportOffsetX = window.visualViewport ? window.visualViewport.offsetLeft : 0;
    const viewportOffsetY = window.visualViewport ? window.visualViewport.offsetTop : 0;
    const rectLeft = rect.left + viewportOffsetX;
    const rectTop = rect.top + viewportOffsetY;
    const rectRight = rect.right + viewportOffsetX;
    const rectBottom = rect.bottom + viewportOffsetY;
    const padding = 8;
    const highlightRect = {
left: Math.max(8, rectLeft - padding),
top: Math.max(8, rectTop - padding),
width: Math.min(window.innerWidth - 16, rect.width + padding * 2),
height: Math.min(window.innerHeight - 16, rect.height + padding * 2)
    };

    // [v7.10.1] 顺序动画优化：减少空白等待时间，使用 rAF 确保位置设置后再显示
    const isFirstShow = !highlight.classList.contains('visible');
    bubble.classList.remove('visible');
    arrow.classList.remove('visible');
    
    // [v7.10.1] 先移除 visible 让高亮框进入初始 scale 状态（仅首次）
    if (isFirstShow) {
highlight.classList.remove('visible');
    }
    
    // 设置高亮框位置
    highlight.style.left = `${highlightRect.left}px`;
    highlight.style.top = `${highlightRect.top}px`;
    highlight.style.width = `${highlightRect.width}px`;
    highlight.style.height = `${highlightRect.height}px`;
    
    // [v7.10.1] 使用 rAF 确保位置设置完成后再添加 visible，避免闪现
    requestAnimationFrame(() => {
highlight.classList.add('visible');
    });

    // 计算气泡位置（先隐藏计算）
    bubble.style.left = '0px';
    bubble.style.top = '0px';
    const bubbleRect = bubble.getBoundingClientRect();
    
    const placeBelow = rectBottom + bubbleRect.height + 18 < window.innerHeight;
    const bubbleLeft = Math.min(
Math.max(rectLeft + rect.width / 2 - bubbleRect.width / 2, 12),
window.innerWidth - bubbleRect.width - 12
    );

    let bubbleTop = rectBottom + 16;
    let arrowTop = rectBottom + 6;
    let arrowClass = 'onboarding-arrow up';

    if (!placeBelow) {
bubbleTop = rectTop - bubbleRect.height - 16;
arrowTop = bubbleTop + bubbleRect.height;
arrowClass = 'onboarding-arrow down';
    }

    // 设置气泡和箭头的最终位置
    bubble.style.left = `${bubbleLeft}px`;
    bubble.style.top = `${bubbleTop}px`;
    
    const arrowLeft = Math.min(
Math.max(rectLeft + rect.width / 2 - 8, 12),
window.innerWidth - 24
    );
    arrow.className = arrowClass;
    arrow.style.left = `${arrowLeft}px`;
    arrow.style.top = `${arrowTop}px`;

    // [v7.10.1] 优化时序：缩短等待时间，高亮框动画 280ms，气泡提前 60ms 开始淡入形成衔接
    const bubbleDelay = isFirstShow ? 220 : 180;
    setTimeout(() => {
bubble.classList.add('visible');
arrow.classList.add('visible');
// [v7.11.0] 触发 onEnter 回调（如自动演示动画）
if (step.onEnter) {
    setTimeout(() => step.onEnter(), 200);
}
// [v7.11.0] 设置等待弹窗打开/关闭
if (step.waitForAction) {
    setupWaitForModal(step.waitForAction, 'open');
} else if (step.waitForClose) {
    setupWaitForModal(step.waitForClose, 'close');
}
    }, bubbleDelay);
}

// [v9.17.4] 上一步支持：统一入口，按当前 flow 分发
function getOnboardingCurrentStepIndex() {
    if (onboardingFlow === 'task') return taskOnboardingStepIndex;
    if (onboardingFlow === 'task-detail') return taskOnboardingDetailIndex;
    if (onboardingFlow === 'report') return reportOnboardingStepIndex;
    if (onboardingFlow === 'simple') return simpleOnboardingStepIndex;
    return onboardingStepIndex;
}

// [v9.17.4] 报告引导上一步
function prevReportOnboardingStep() {
    if (reportOnboardingStepIndex > 0) {
        // 停止当前步骤的演示效果
        stopHeatmapOnboardingPreview();
        stopPieOnboardingDemo();
        stopPieTooltipSlideDemo();
        stopTrendTooltipSlideDemo();
        reportOnboardingStepIndex -= 1;
        showReportOnboardingStep(reportOnboardingStepIndex);
    }
}

// [v9.17.4] 简化引导上一步
function prevSimpleOnboardingStep() {
    if (simpleOnboardingStepIndex > 0) {
        simpleOnboardingStepIndex -= 1;
        showSimpleOnboardingStep(simpleOnboardingStepIndex);
    }
}

function prevOnboardingStep() {
    console.log('[Onboarding] prevOnboardingStep route', {
        flow: onboardingFlow,
        module: currentOnboardingModule,
        simpleActive: isSimpleOnboardingActive
    });
    // 独立报告引导
    if (onboardingFlow === 'report' && reportOnboardingActive) {
        prevReportOnboardingStep();
        return;
    }
    // 简化引导
    if (onboardingFlow === 'simple' || isSimpleOnboardingActive || currentOnboardingModule === 'settings' || currentOnboardingModule === 'glass-tuning') {
        prevSimpleOnboardingStep();
        return;
    }
    if (onboardingFlow === 'task-detail') {
        prevTaskDetailOnboardingStep();
        return;
    }
    if (onboardingFlow === 'task') {
        prevTaskOnboardingStep();
        return;
    }
    // 主引导
    if (onboardingStepIndex > 0) {
        onboardingStepIndex -= 1;
        showOnboardingStep(onboardingStepIndex);
    }
}

// [v9.17.4] 同步"上一步"按钮的 disabled 态
function updateOnboardingPrevBtn() {
    const btn = document.getElementById('onboardingPrevBtn');
    if (!btn) return;
    const idx = getOnboardingCurrentStepIndex();
    btn.disabled = idx <= 0;
}

function nextOnboardingStep() {
    console.log('[Onboarding] nextOnboardingStep route', {
simpleActive: isSimpleOnboardingActive,
simpleSteps: simpleOnboardingSteps.length,
flow: onboardingFlow,
module: currentOnboardingModule,
stepIndex: onboardingStepIndex,
reportActive: reportOnboardingActive
    });
    // [v9.17.4] 暴露状态：让按钮层判断是否可点"上一步"
    try { window.__onboardingCtx = { flow: onboardingFlow, stepIndex: getOnboardingCurrentStepIndex() }; } catch (e) { /* ignore */ }
    updateOnboardingPrevBtn();
    
    // [v7.11.0] 优先处理独立报告引导
    if (onboardingFlow === 'report' && reportOnboardingActive) {
console.log('[Onboarding] route to nextReportOnboardingStep');
nextReportOnboardingStep();
return;
    }
    
    if (isMainOnboardingPaused) {
console.log('[Onboarding] main next blocked: paused');
return;
    }
    if (currentOnboardingModule === 'report' || currentOnboardingModule === 'settings') {
if (simpleOnboardingSteps.length > 0) {
    nextSimpleOnboardingStep();
} else {
    console.log('[Onboarding] simple steps empty, ignore main routing', {
        module: currentOnboardingModule,
        flow: onboardingFlow
    });
}
return;
    }
    if (onboardingFlow === 'simple') {
if (simpleOnboardingSteps.length > 0) {
    nextSimpleOnboardingStep();
}
return;
    }
    // [v7.10.1] 支持简化引导模式
    if (isSimpleOnboardingActive || simpleOnboardingSteps.length > 0) {
nextSimpleOnboardingStep();
return;
    }
    if (onboardingFlow === 'task-detail') {
nextTaskDetailOnboardingStep();
return;
    }
    if (onboardingFlow === 'task') {
nextTaskOnboardingStep();
return;
    }
    onboardingStepIndex += 1;
    showOnboardingStep(onboardingStepIndex);
}

function skipOnboarding() {
    // [v7.11.0] 独立报告引导的跳过处理
    if (onboardingFlow === 'report' && reportOnboardingActive) {
console.log('[Onboarding] skip report onboarding');
finishReportOnboarding();
return;
    }
    
    // [v7.10.1] 支持简化引导模式
    if (simpleOnboardingSteps.length > 0) {
finishSimpleOnboarding();
return;
    }
    if (onboardingFlow === 'task-detail') {
finishTaskOnboarding();
return;
    }
    if (onboardingFlow === 'task') {
finishTaskOnboarding();
return;
    }
    // 跳过时完全结束，不继续到任务引导
    finishOnboarding(true);
}

function finishOnboarding(skipped = false) {
    const overlay = document.getElementById('onboardingOverlay');
    if (overlay) overlay.classList.remove('show');
    localStorage.setItem('tb_onboarding_done', 'true');
    localStorage.removeItem('tb_onboarding_pending');
    
    // 跳过时不继续到任务引导，但显示提示
    if (skipped) {
showOnboardingFinishTip();
isManualTaskOnboarding = false;
return;
    }
    
    // 从设置页手动启动时，无论之前状态如何都继续到任务引导
    if (isManualTaskOnboarding || localStorage.getItem('tb_task_onboarding_done') !== 'true') {
localStorage.setItem('tb_task_onboarding_pending', 'true');
setTimeout(() => {
    if (localStorage.getItem('tb_task_onboarding_pending') === 'true') {
        startTaskOnboarding();
    }
}, 260);
    }
}

function startTaskOnboarding() {
    const overlay = document.getElementById('onboardingOverlay');
    if (!overlay) return;
    overlay.classList.add('show');
    onboardingFlow = 'task';
    isTaskOnboardingActive = true;
    taskOnboardingDetailSteps = [];
    taskOnboardingDetailIndex = 0;
    taskOnboardingDetailType = null;
    onboardingEditTaskId = null;
    onboardingEditSpendTaskId = null;
    taskOnboardingStepIndex = 0;
    // [v9.17.4-hotfix4] 启动任务引导
    showTaskOnboardingStep(taskOnboardingStepIndex);
}

function showTaskOnboardingStep(stepIndex) {
    const step = taskOnboardingSteps[stepIndex];
    console.log('[Onboarding] showTaskOnboardingStep:', stepIndex, step?.id);
    if (!step) {
console.log('[Onboarding] 没有更多步骤，结束引导');
finishTaskOnboarding();
return;
    }

    // [v7.10.1] 切换步骤时先隐藏气泡和箭头（淡出效果）
    const overlay = document.getElementById('onboardingOverlay');
    if (overlay) {
const bubble = overlay.querySelector('.onboarding-bubble');
const arrow = overlay.querySelector('.onboarding-arrow');
if (bubble) bubble.classList.remove('visible');
if (arrow) arrow.classList.remove('visible');
    }

    if (step.tab) {
console.log('[Onboarding] 切换到 tab:', step.tab);
switchTab(step.tab);
    }
    // [v9.17.4] 同步"上一步"按钮状态
    updateOnboardingPrevBtn();

    if (typeof step.ensure === 'function') {
console.log('[Onboarding] 执行 ensure 函数');
try {
    step.ensure();
} catch (e) {
    console.error('[Onboarding] ensure 函数异常:', e);
}
    }

    // [v7.10.1] 增加延迟以等待 ensure 函数（如打开弹窗/菜单）完成渲染
    const waitTime = typeof step.waitTime === 'number' ? step.waitTime : (step.ensure ? 150 : 60);
    console.log('[Onboarding] 等待', waitTime, 'ms 后获取目标');

    setTimeout(() => {
console.log('[Onboarding] setTimeout 回调执行, step:', step.id);
const target = getOnboardingTarget(step);
console.log('[Onboarding] 第一次尝试获取目标:', target ? '成功' : '失败', '元素:', step.getTarget?.toString().slice(0, 80));
if (!target) {
    // [v9.17.4-hotfix4] 关键步骤（pick-guitar-task / menu-edit）轮询等待目标出现
    // 之前的逻辑是重试 1 次后跳过，但任务引导关键步骤跳过会导致整个引导错乱
    const isCriticalStep = step.id === 'pick-guitar-task' || step.id === 'menu-edit';
    if (isCriticalStep) {
        let pollCount = 0;
        const maxPoll = 12; // 12 * 100ms = 1.2s
        const pollInterval = setInterval(() => {
            pollCount++;
            const pollTarget = getOnboardingTarget(step);
            if (pollTarget) {
                clearInterval(pollInterval);
                console.log('[Onboarding] 关键步骤轮询成功 step:', step.id, '尝试次数:', pollCount);
                proceedWithTarget(pollTarget);
            } else if (pollCount >= maxPoll) {
                clearInterval(pollInterval);
                console.warn('[Onboarding] 关键步骤轮询超时，跳过 step:', step.id);
                nextTaskOnboardingStep();
            }
        }, 100);
        return;
    }
    // [v7.10.1] 如果目标不存在，再尝试一次
    setTimeout(() => {
        const retryTarget = getOnboardingTarget(step);
        console.log('[Onboarding] 重试获取目标:', retryTarget ? '成功' : '失败');
        if (!retryTarget) {
            console.log('[Onboarding] 跳过步骤', step.id);
            nextTaskOnboardingStep();
        } else {
            proceedWithTarget(retryTarget);
        }
    }, 100);
    return;
}
proceedWithTarget(target);
    }, waitTime);

    function proceedWithTarget(target) {
if (step.scrollIntoView) {
    // [v7.10.1] 使用回调确保滚动完成后再定位
    maybeScrollIntoView(target, () => {
        positionOnboardingAfterScroll(target, step);
    });
} else {
    positionOnboardingAfterScroll(target, step);
}
    }
}

function nextTaskOnboardingStep() {
    taskOnboardingStepIndex += 1;
    showTaskOnboardingStep(taskOnboardingStepIndex);
}

// [v9.17.4] 上一步支持：任务引导回退到上一步
function prevTaskOnboardingStep() {
    if (taskOnboardingStepIndex > 0) {
        taskOnboardingStepIndex -= 1;
        showTaskOnboardingStep(taskOnboardingStepIndex);
    }
}

function startTaskTypeDetailOnboarding(type) {
    const steps = buildTaskTypeOnboardingSteps(type);
    if (!steps || steps.length === 0) {
finishTaskOnboarding();
return;
    }
    taskOnboardingDetailSteps = steps;
    taskOnboardingDetailIndex = 0;
    taskOnboardingDetailType = type;
    onboardingFlow = 'task-detail';
    showTaskDetailOnboardingStep(taskOnboardingDetailIndex);
}

function showTaskDetailOnboardingStep(stepIndex) {
    const step = taskOnboardingDetailSteps[stepIndex];
    if (!step) {
finishTaskOnboarding();
return;
    }

    if (step.tab) {
switchTab(step.tab);
    }

    if (typeof step.ensure === 'function') {
step.ensure();
    }

    setTimeout(() => {
const target = getOnboardingTarget(step);
if (!target) {
    nextTaskDetailOnboardingStep();
    return;
}

positionOnboardingAfterScroll(target, step);
    }, 60);
}

function nextTaskDetailOnboardingStep() {
    taskOnboardingDetailIndex += 1;
    showTaskDetailOnboardingStep(taskOnboardingDetailIndex);
}

// [v9.17.4] 上一步支持：任务详情子引导回退
function prevTaskDetailOnboardingStep() {
    if (taskOnboardingDetailIndex > 0) {
        taskOnboardingDetailIndex -= 1;
        showTaskDetailOnboardingStep(taskOnboardingDetailIndex);
    }
}

// [v7.10.1] 引导结束时清理所有打开的弹窗和菜单
function finishTaskOnboarding() {
    const overlay = document.getElementById('onboardingOverlay');
    if (overlay) overlay.classList.remove('show');
    localStorage.setItem('tb_task_onboarding_done', 'true');
    localStorage.removeItem('tb_task_onboarding_pending');
    onboardingFlow = 'main';
    isTaskOnboardingActive = false;
    taskOnboardingDetailSteps = [];
    taskOnboardingDetailIndex = 0;
    taskOnboardingDetailType = null;
    
    // 清理状态
    onboardingMenuLocked = false;
    onboardingEditTaskId = null;
    onboardingEditSpendTaskId = null;
    
    // 关闭可能打开的菜单
    if (typeof closeGlobalTaskMenu === 'function') {
closeGlobalTaskMenu();
    }
    
    // 关闭可能打开的编辑弹窗
    const taskModal = document.getElementById('taskModal');
    if (taskModal && taskModal.classList.contains('show')) {
hideTaskModal();
    }
    
    // [v7.10.1] 显示引导结束提示
    showOnboardingFinishTip();
    
    isManualTaskOnboarding = false; // 重置手动启动标记
}

// [v7.10.1] 显示引导结束提示
function showOnboardingFinishTip() {
    setTimeout(() => {
showAlert('如需再次查看引导，可前往「设置 → 帮助与引导」重新开始。', '引导已结束');
    }, 300);
}

function getActiveOnboardingStep() {
    // [v7.11.0] 优先处理独立报告引导
    if (onboardingFlow === 'report' && reportOnboardingActive) {
return REPORT_ONBOARDING_STEPS[reportOnboardingStepIndex];
    }
    if (onboardingFlow === 'task-detail') {
return taskOnboardingDetailSteps[taskOnboardingDetailIndex];
    }
    if (onboardingFlow === 'task') {
return taskOnboardingSteps[taskOnboardingStepIndex];
    }
    return onboardingSteps[onboardingStepIndex];
}
// [v7.10.0] 导览窗口尺寸变更时重新定位
window.addEventListener('resize', () => {
    const overlay = document.getElementById('onboardingOverlay');
    if (!overlay || !overlay.classList.contains('show')) return;
    
    // [v7.11.0] 报告引导使用独立定位函数
    if (onboardingFlow === 'report' && reportOnboardingActive) {
const step = REPORT_ONBOARDING_STEPS[reportOnboardingStepIndex];
let target = null;
if (step?.getTarget) target = step.getTarget();
else if (step?.selector) target = document.querySelector(step.selector);
if (target && step) {
    positionReportOnboardingHighlight(target, step);
}
return;
    }
    
    const step = getActiveOnboardingStep();
    const target = step ? getOnboardingTarget(step) : null;
    if (target && step) {
positionOnboardingForTarget(target, step);
    }
});
let onboardingScrollTimer = null;
const onboardingScrollContainer = document.getElementById('appScrollContainer');
if (onboardingScrollContainer) {
    onboardingScrollContainer.addEventListener('scroll', () => {
const overlay = document.getElementById('onboardingOverlay');
if (!overlay || !overlay.classList.contains('show')) return;
if (onboardingScrollTimer) clearTimeout(onboardingScrollTimer);
onboardingScrollTimer = setTimeout(() => {
    // [v7.11.0] 报告引导使用独立定位函数
    if (onboardingFlow === 'report' && reportOnboardingActive) {
        const step = REPORT_ONBOARDING_STEPS[reportOnboardingStepIndex];
        let target = null;
        if (step?.getTarget) target = step.getTarget();
        else if (step?.selector) target = document.querySelector(step.selector);
        if (target && step) {
            positionReportOnboardingHighlight(target, step);
        }
        return;
    }
    
    const step = getActiveOnboardingStep();
    const target = step ? getOnboardingTarget(step) : null;
    if (target && step) {
        positionOnboardingForTarget(target, step);
    }
}, 60);
    });
}

// [v7.10.1] 监听弹窗内滚动，重新定位引导高亮
let onboardingModalScrollTimer = null;
document.addEventListener('scroll', (e) => {
    // 检查是否在 modal-content 内滚动
    if (!e.target.classList || !e.target.classList.contains('modal-content')) return;
    const overlay = document.getElementById('onboardingOverlay');
    if (!overlay || !overlay.classList.contains('show')) return;
    if (onboardingModalScrollTimer) clearTimeout(onboardingModalScrollTimer);
    onboardingModalScrollTimer = setTimeout(() => {
const step = getActiveOnboardingStep();
const target = step ? getOnboardingTarget(step) : null;
if (target && step) {
    positionOnboardingForTarget(target, step);
}
    }, 60);
}, true); // 使用捕获阶段监听

// [v5.2.1] 自定义 alert 替代函数，避免显示"网址为..."的丑陋标题
function showAlert(message, title = '提示') {
    // [v9.12.1] 防御性处理：防止对象被直接显示为 [object Object]
    if (message !== null && typeof message === 'object') {
        console.warn('[showAlert] 收到对象类型消息，已序列化。调用栈:', new Error().stack);
        const serializer = (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler._serializeErrorMessage)
            ? MutationFailureHandler._serializeErrorMessage.bind(MutationFailureHandler)
            : null;
        message = serializer?.(message)
            || (() => { try { return JSON.stringify(message); } catch (_) { return null; } })()
            || String(message)
            || '未知错误';
    } else if (message === undefined || message === null) {
        message = String(message ?? '');
    } else {
        message = String(message);
    }

    // 将换行符转换为 <br> 以便正确显示多行消息
    const htmlContent = message.replace(/\n/g, '<br>');
    showInfoModal(title, `<div style="white-space: pre-wrap;">${htmlContent}</div>`);
}
// [v5.2.1] 自定义 confirm 替代函数
let confirmResolve = null;
function showConfirm(message, title = '确认') {
    return new Promise((resolve) => {
confirmResolve = resolve;
document.getElementById('confirmModalTitle').textContent = title;
document.getElementById('confirmModalContent').textContent = message;
document.getElementById('confirmModal').classList.add('show');
    });
}

// [v7.4.0] 自定义确认弹窗 - 支持自定义按钮文本和回调
let confirmModalCallback = null;
function showConfirmModal(title, message, onConfirm, confirmText = '确定', cancelText = '取消') {
    confirmModalCallback = onConfirm;
    const modal = document.getElementById('confirmModal');
    document.getElementById('confirmModalTitle').textContent = title;
    document.getElementById('confirmModalContent').innerHTML = message;
    
    // 替换按钮文本
    const buttons = modal.querySelectorAll('.modal-content > div:last-child button');
    if (buttons.length >= 2) {
buttons[0].textContent = cancelText;
buttons[1].textContent = confirmText;
    }
    
    modal.classList.add('show');
}

let taskDeleteModeResolve = null;
function showTaskDeleteModeModal(taskName) {
    return new Promise((resolve) => {
taskDeleteModeResolve = resolve;
const contentEl = document.getElementById('taskDeleteModeContent');
if (contentEl) {
    contentEl.textContent = `已选择删除任务"${taskName}"。\n请选择删除方式：`;
}
document.getElementById('taskDeleteModeModal').classList.add('show');
    });
}

function resolveTaskDeleteMode(mode) {
    const modal = document.getElementById('taskDeleteModeModal');
    if (modal) {
modal.classList.remove('show');
    }
    if (taskDeleteModeResolve) {
taskDeleteModeResolve(mode);
taskDeleteModeResolve = null;
    }
}

function showTaskDeleteProgressModal(taskName, transactionCount = 0) {
    const modal = document.getElementById('taskDeleteProgressModal');
    const contentEl = document.getElementById('taskDeleteProgressContent');
    if (contentEl) {
const countText = transactionCount > 0 ? `共 ${transactionCount} 条历史记录。` : '';
contentEl.textContent = `正在删除任务"${taskName}"及相关交易记录。\n${countText}\n请勿关闭页面或重复点击。`;
    }
    if (modal) {
modal.classList.add('show');
    }
}

function hideTaskDeleteProgressModal() {
    const modal = document.getElementById('taskDeleteProgressModal');
    if (modal) {
modal.classList.remove('show');
    }
}

// [v7.4.0] 统一处理确认弹窗关闭 - 兼容 Promise 和 callback 两种方式
function resolveConfirm(result) {
    document.getElementById('confirmModal').classList.remove('show');
    
    // 处理 Promise 方式 (showConfirm)
    if (confirmResolve) {
confirmResolve(result);
confirmResolve = null;
    }
    
    // 处理 callback 方式 (showConfirmModal)
    if (result && confirmModalCallback) {
confirmModalCallback();
    }
    confirmModalCallback = null;
    
    // 恢复默认按钮文本
    const modal = document.getElementById('confirmModal');
    const buttons = modal.querySelectorAll('.modal-content > div:last-child button');
    if (buttons.length >= 2) {
buttons[0].textContent = '取消';
buttons[1].textContent = '确定';
    }
}

// [v6.4.1] 输入提示弹窗
function showPrompt(message, defaultValue = '', title = '输入') {
    return new Promise((resolve) => {
const isGlass = document.body.classList.contains('glass-mode');
const overlay = document.createElement('div');
overlay.id = 'prompt-overlay';
overlay.innerHTML = `
    <style>
        #prompt-overlay {
            position: fixed; top: 0; left: 0; right: 0; bottom: 0;
            background: rgba(0,0,0,0.5);
            backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
            z-index: 10001;
            display: flex; align-items: center; justify-content: center;
            animation: promptFadeIn 0.2s ease;
        }
        @keyframes promptFadeIn { from { opacity: 0; } to { opacity: 1; } }
        .prompt-card {
            background: ${isGlass ? 'rgba(30,30,35,0.95)' : 'var(--card-bg, #fff)'};
            backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
            border-radius: 16px; padding: 20px;
            width: 85%; max-width: 320px;
            box-shadow: 0 20px 60px rgba(0,0,0,0.4);
            border: 1px solid ${isGlass ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.05)'};
            color: ${isGlass ? 'rgba(255,255,255,0.95)' : 'var(--text-color, #333)'};
        }
        .prompt-card h4 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
        .prompt-card p { margin: 0 0 16px; font-size: 13px; opacity: 0.8; line-height: 1.5; }
        .prompt-card input {
            width: 100%; padding: 12px; border-radius: 10px;
            border: 1px solid ${isGlass ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.1)'};
            background: ${isGlass ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.03)'};
            color: inherit; font-size: 15px;
            margin-bottom: 16px; box-sizing: border-box;
        }
        .prompt-card input::placeholder { color: ${isGlass ? 'rgba(255,255,255,0.4)' : 'rgba(0,0,0,0.4)'}; }
        .prompt-card input:focus { outline: none; border-color: var(--color-primary, #007aff); }
        .prompt-btns { display: flex; gap: 8px; }
        .prompt-btn {
            flex: 1; padding: 12px; border: none; border-radius: 10px;
            font-size: 14px; font-weight: 500; cursor: pointer;
        }
        .prompt-btn-cancel {
            background: ${isGlass ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)'};
            color: ${isGlass ? 'rgba(255,255,255,0.7)' : 'var(--text-color)'};
        }
        .prompt-btn-ok {
            /* [v9.39.1] 通透模式：去掉渐变，改为主题色半透明纯色（随通透强度联动） */
            background: ${isGlass ? 'rgba(var(--color-primary-rgb), calc(0.9 * var(--g-strength)))' : 'linear-gradient(135deg, #007aff 0%, #0055cc 100%)'};
            color: white;
        }
    </style>
    <div class="prompt-card">
        <h4>${title}</h4>
        <p>${message}</p>
        <input type="text" id="promptInput" value="${defaultValue}" placeholder="请输入...">
        <div class="prompt-btns">
            <button class="prompt-btn prompt-btn-cancel" onclick="resolvePrompt(null)">取消</button>
            <button class="prompt-btn prompt-btn-ok" onclick="resolvePrompt(document.getElementById('promptInput').value)">确定</button>
        </div>
    </div>
`;
document.body.appendChild(overlay);

// 自动聚焦输入框
setTimeout(() => {
    const input = document.getElementById('promptInput');
    if (input) { input.focus(); input.select(); }
}, 100);

// 回车确认
overlay.querySelector('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') resolvePrompt(document.getElementById('promptInput').value);
    if (e.key === 'Escape') resolvePrompt(null);
});

window._promptResolve = resolve;
    });
}
function resolvePrompt(value) {
    const overlay = document.getElementById('prompt-overlay');
    if (overlay) overlay.remove();
    if (window._promptResolve) {
window._promptResolve(value);
window._promptResolve = null;
    }
}

function showAllTasksInfoModal() { document.getElementById('allTasksInfoModal').classList.add('show'); }
function hideAllTasksInfoModal() { document.getElementById('allTasksInfoModal').classList.remove('show'); }
function showFlowChartInfoModal() { document.getElementById('flowChartInfoModal').classList.add('show'); }
function hideFlowChartInfoModal() { document.getElementById('flowChartInfoModal').classList.remove('show'); }
function disableFlowChartInfoButton() { localStorage.setItem('flowChartInfoHidden', 'true'); const btn = document.getElementById('flowChartInfoButton'); if (btn) btn.style.display = 'none'; hideFlowChartInfoModal(); }
function disableAllTasksInfoButton() { 
    localStorage.setItem('allTasksInfoHidden', 'true'); 
    const btn1 = document.getElementById('allTasksInfoButton'); 
    const btn2 = document.getElementById('allTasksInfoButtonSpend'); 
    if (btn1) btn1.style.display = 'none'; 
    if (btn2) btn2.style.display = 'none'; 
    hideAllTasksInfoModal(); 
}
function showActivityHeatmapInfoModal() { document.getElementById('activityHeatmapInfoModal').classList.add('show'); }
function hideActivityHeatmapInfoModal() { document.getElementById('activityHeatmapInfoModal').classList.remove('show'); }
function showKpiDashboardInfoModal() { document.getElementById('kpiDashboardInfoModal').classList.add('show'); }
function hideKpiDashboardInfoModal() { document.getElementById('kpiDashboardInfoModal').classList.remove('show'); }
function showChartAnalysisInfoModal() { document.getElementById('chartAnalysisInfoModal').classList.add('show'); }
function hideChartAnalysisInfoModal() { document.getElementById('chartAnalysisInfoModal').classList.remove('show'); }
function showTableInfoModal() { document.getElementById('tableInfoModal').classList.add('show'); }
function hideTableInfoModal() { document.getElementById('tableInfoModal').classList.remove('show'); }
function showTrendInfoModal() { document.getElementById('trendInfoModal').classList.add('show'); }
function hideTrendInfoModal() { document.getElementById('trendInfoModal').classList.remove('show'); }
function disableActivityHeatmapInfoButton() { localStorage.setItem('activityHeatmapInfoHidden', 'true'); const btn = document.getElementById('activityHeatmapInfoButton'); if (btn) btn.style.display = 'none'; hideActivityHeatmapInfoModal(); }
function disableKpiDashboardInfoButton() { localStorage.setItem('kpiDashboardInfoHidden', 'true'); const btn = document.getElementById('kpiDashboardInfoButton'); if (btn) btn.style.display = 'none'; hideKpiDashboardInfoModal(); }
function disableChartAnalysisInfoButton() { localStorage.setItem('chartAnalysisInfoHidden', 'true'); const btn = document.getElementById('chartAnalysisInfoButton'); if (btn) btn.style.display = 'none'; hideChartAnalysisInfoModal(); }
function disableTableInfoButton() { localStorage.setItem('tableInfoHidden', 'true'); const btn = document.getElementById('tableInfoButton'); if (btn) btn.style.display = 'none'; hideTableInfoModal(); }
function disableTrendInfoButton() { localStorage.setItem('trendInfoHidden', 'true'); const btn = document.getElementById('trendInfoButton'); if (btn) btn.style.display = 'none'; hideTrendInfoModal(); }
function showAutoDetectInfoModal() { document.getElementById('autoDetectInfoModal').classList.add('show'); }
function hideAutoDetectInfoModal() { document.getElementById('autoDetectInfoModal').classList.remove('show'); }
function disableAutoDetectInfoButton() { localStorage.setItem('autoDetectInfoHidden', 'true'); const btn = document.getElementById('autoDetectInfoButton'); if (btn) btn.style.display = 'none'; hideAutoDetectInfoModal(); }
// [v5.10.0] 屏幕时间说明弹窗函数
function showScreenTimeInfoModal() { document.getElementById('screenTimeInfoModal').classList.add('show'); }
function hideScreenTimeInfoModal() { document.getElementById('screenTimeInfoModal').classList.remove('show'); }
function disableScreenTimeInfoButton() { localStorage.setItem('screenTimeInfoHidden', 'true'); const btn = document.getElementById('screenTimeInfoButton'); if (btn) btn.style.display = 'none'; hideScreenTimeInfoModal(); }

// [v7.13.0] 悬浮窗计时器说明弹窗函数
function showFloatingTimerInfoModal() { document.getElementById('floatingTimerInfoModal').classList.add('show'); }
function hideFloatingTimerInfoModal() { document.getElementById('floatingTimerInfoModal').classList.remove('show'); }
function disableFloatingTimerInfoButton() { localStorage.setItem('floatingTimerInfoHidden', 'true'); const btn = document.getElementById('floatingTimerInfoButton'); if (btn) btn.style.display = 'none'; hideFloatingTimerInfoModal(); }

// [v7.24.0] 习惯戒除说明弹窗
function showQuotaModeInfoModal() {
    showInfoModal('🛡️ 习惯戒除功能说明', `
<div style="text-align: left; font-size: 0.9rem; line-height: 1.8;">
    <p style="margin-bottom: 12px; color: var(--text-color-light);">
        习惯戒除帮助您控制娱乐/消费类任务的时间投入，通过「额度内低消耗、超出高消耗」的机制，实现柔性自律。
    </p>
    
    <p style="margin-bottom: 8px;"><strong>🎯 两种模式</strong></p>
    <div style="margin-bottom: 16px; padding-left: 8px; color: var(--text-color-light);">
        <div style="margin-bottom: 8px;">
            <strong style="color: var(--color-earn);">配额模式</strong><br>
            额度内按 <b>50%</b> 消耗，超出部分按 <b>200%</b> 消耗<br>
            <span style="font-size: 0.85rem; opacity: 0.8;">适合：有明确时间预算的场景（如每天游戏60分钟）</span>
        </div>
        <div>
            <strong style="color: var(--color-spend);">动态倍率</strong>（仅计时类）<br>
            倍率随使用时长<b>二次增长</b>：∝ (累计时长/额度)²<br>
            <span style="font-size: 0.85rem; opacity: 0.8;">适合：需要强力遏制超额使用的场景，越用越"贵"</span>
        </div>
    </div>
    
    <p style="margin-bottom: 8px;"><strong>📐 额度设置</strong></p>
    <ul style="margin-bottom: 16px; padding-left: 20px; color: var(--text-color-light);">
        <li>计时类任务：额度单位为<b>分钟</b>（如游戏每天限额60分钟）</li>
        <li>计次类任务：额度单位为<b>次数</b>（如每天限定兑换3次）</li>
    </ul>
    
    <p style="margin-bottom: 8px;"><strong>💡 使用技巧</strong></p>
    <ul style="margin-bottom: 12px; padding-left: 20px; color: var(--text-color-light);">
        <li>额度不必设得太紧，给自己留一些弹性空间</li>
        <li>动态倍率的遏制效果随时间指数级增强，适合重度依赖场景</li>
        <li>戒除周期支持每天/每周/每月/每年，灵活匹配不同需求</li>
    </ul>
    
    <p style="font-size: 0.85rem; color: var(--text-color-light); opacity: 0.8; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border-color);">
        提示：开启习惯戒除后，任务卡片会显示当前周期的额度使用情况（如"额度 45/60分钟"）。
    </p>
</div>
    `);
}

// [v7.24.0] 习惯养成说明弹窗
function showHabitModeInfoModal() {
    showInfoModal('🎯 习惯养成说明', `
<div style="text-align: left; font-size: 0.9rem; line-height: 1.8;">
    <p style="margin-bottom: 12px; color: var(--text-color-light);">
        将任务设置为习惯，开启连续打卡与奖励机制，帮助您坚持有价值的行为。
    </p>
    
    <p style="margin-bottom: 8px;"><strong>📅 周期设置</strong></p>
    <div style="margin-bottom: 16px; padding-left: 8px; color: var(--text-color-light);">
        <div style="margin-bottom: 8px;">
            <strong style="color: var(--color-earn);">每天</strong>：适合日常习惯（如早起、阅读）<br>
            <span style="font-size: 0.85rem; opacity: 0.8;">目标：每天完成一定次数或时长</span>
        </div>
        <div style="margin-bottom: 8px;">
            <strong style="color: var(--color-earn);">每周/每月/每年</strong>：适合中长期目标<br>
            <span style="font-size: 0.85rem; opacity: 0.8;">目标：在周期内达成累计次数</span>
        </div>
    </div>
    
    <p style="margin-bottom: 8px;"><strong>🎯 周期目标</strong></p>
    <ul style="margin-bottom: 16px; padding-left: 20px; color: var(--text-color-light);">
        <li>计次类任务：设置每周期需完成的次数（如每天3次）</li>
        <li>计时类任务：设置每周期的目标时长（如每天60分钟）</li>
    </ul>
    
    <p style="margin-bottom: 8px;"><strong>🎁 习惯奖励</strong></p>
    <ul style="margin-bottom: 16px; padding-left: 20px; color: var(--text-color-light);">
        <li>可设置多档奖励：如达标5次奖200分钟，达标10次奖500分钟</li>
        <li>连续达标连胜：每个周期都完成目标即算连胜</li>
        <li>连胜越长，习惯稳定性越高</li>
    </ul>
    
    <p style="margin-bottom: 8px;"><strong>📝 每日上限（计时类）</strong></p>
    <ul style="margin-bottom: 12px; padding-left: 20px; color: var(--text-color-light);">
        <li>限制单次任务的最长计时时间</li>
        <li>防止忘记结束导致超时累积</li>
    </ul>
    
    <p style="font-size: 0.85rem; color: var(--text-color-light); opacity: 0.8; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border-color);">
        提示：习惯任务卡片会显示当前周期进度和连胜状态，激励您保持节奏。
    </p>
</div>
    `);
}

// [v9.28.1] 5档固定通透强度（0%/30%/60%/90%/120%），防止滑动等操作导致强度漂移
const GLASS_LEVELS = [0, 30, 60, 90, 120];
function snapGlassLevel(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 90;
    let closest = GLASS_LEVELS[0];
    let minDist = Math.abs(n - closest);
    for (let i = 1; i < GLASS_LEVELS.length; i++) {
        const d = Math.abs(n - GLASS_LEVELS[i]);
        if (d < minDist) { minDist = d; closest = GLASS_LEVELS[i]; }
    }
    return closest;
}

// [v9.39.0] 通透强度**分层曲线表**：每层每个 token 给出 [lo, hi]
//   value = lo + (hi − lo) × 档位/1.2
//   分层原则：越靠上层越实（L1 卡片壳 < L2 卡上元素 < L3 浮层 < L4 浮层内元素）
//   lo 即该层的「下限」：背景 alpha 的 lo > 0 → 0% 档位卡片仍隐约在（不再整批归零）；
//   而【模糊的 lo 恒为 0】→ 0% 档位完全不模糊（模糊不能有保底，否则会留下一块糊斑）
//   调曲线只需改这张表；CSS 侧 260+ 处调用点全部引用 token，不再出现魔法数字
// [v9.39.0-fix] blur 的下限一律为 0：模糊不该有保底。
//   背景 alpha 的 lo 保底（避免卡片整个消失）与 blur 的 lo=0（0% 档位完全不模糊）
//   是两件独立的事——此前误把 blur 也给了下限，导致 0% 档位下卡片底色几乎透明、
//   但背后壁纸被模糊，呈现为「一块糊斑」。上限取「原基准 × 1.2」，使各档位模糊量与改造前一致。
const GLASS_LAYERS = {
    // L1 一级卡片壳（贴壁纸）
    g1: { bgFrom: [0.040, 0.100], bgTo: [0.010, 0.035], border: [0.160, 0.340], blur: [0, 24] },
    // [v9.39.0] L1.1「L1 卡片内的第一层容器」= L1 × 1.1（0.044 → 0.110）
    //   用途：报告卡里的图表容器 / 表格网格 / 日历网格 / 卡内凹槽与分隔线等「贴着卡片壳的内衬」。
    //   它比 L1 略实一点点，形成「卡片壳 → 内衬 → 功能按键」的递进，但又不跳到 L2 那么实。
    g1b: { bgFrom: [0.044, 0.110], bgTo: [0.011, 0.0385], border: [0.176, 0.374], blur: [0, 24] },
    // L2 功能按键（可交互元素）—— [v9.39.0] 按「L1 的 2 倍」提亮，与内衬拉开区分；
    //   [v9.39.0+] 再按用户要求整体 +50%：0.120 → 0.300（= L1 × 3）。
    //   按钮必须比它所在的卡片/内衬明显更"实"，用户才能一眼看出"这是能点的"。
    g2: { bg: [0.120, 0.300], border: [0.270, 0.600], blur: [0, 10] },
    // L3 浮层
    g3: { bgFrom: [0.100, 0.240], bgTo: [0.050, 0.130], border: [0.140, 0.320], blur: [0, 30] },
    // L4 浮层内元素
    g4: { bg: [0.140, 0.320], border: [0.180, 0.380], blur: [0, 18] }
};
const GLASS_DARK_ALPHA_FACTOR = 0.75; // 深色主题：各 alpha × 0.75（blur 不变）

// [v9.39.0] 计算并写入全部分层 token（供 applyGlassStrength 与主题切换监听共用）
function _applyGlassTokens(scale) {
    const root = document.documentElement;
    const isDark = (document.documentElement.getAttribute('data-theme') || document.body.getAttribute('data-theme')) === 'dark';
    const factor = isDark ? GLASS_DARK_ALPHA_FACTOR : 1;
    // [v9.42.1] 通透模式共用的强度引擎：模糊与透明度统一走五层 token，由「通透强度」滑块控制。
    const t = scale / 1.2;
    // [v9.39.0-fix] 无保底的强度因子（0 ~ 1），供「彩色 / 装饰元素」使用：
    //   按钮底、睡眠色条、类目标签、时间流条块、负余额红底等，在 0% 档位应彻底归零，
    //   不能像「容器背景」那样带 lo 保底——否则 0% 时会在透明卡片上残留一片色块。
    root.style.setProperty('--g-strength', t.toFixed(4));
    for (const layer of Object.keys(GLASS_LAYERS)) {
        const tokens = GLASS_LAYERS[layer];
        for (const name of Object.keys(tokens)) {
            const range = tokens[name];
            const v = range[0] + (range[1] - range[0]) * t;
            // bgFrom → --g1-bg-from
            const cssName = '--' + layer + '-' + name.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
            /* [v9.42.0 修复] 恢复「blur 带 px 单位 + alpha 乘主题因子」的原写法。
               v9.41.2 的「重做」把这一行改成了 `(v * factor * liquidAlpha)`，
               同时埋下两个缺陷、直接导致「通透强度」滑块失效：
                 ① `liquidAlpha` 这个变量已被删除、全库无定义 → 每次调用都抛
                    ReferenceError，循环在第一个 token（g1-bg-from）处就中断，
                    5 层 token 全部停止更新（卡片/底栏/FAB 的背景·边框·模糊被冻结）；
                 ② 丢掉 `name === 'blur' ? v + 'px'` 分支 → --g*-blur 被写成无单位
                    数字（如 18.0000），而 CSS 侧是 `blur(var(--g1-blur))`，
                    无单位非零长度不合法 → 整条 backdrop-filter 声明被丢弃，模糊全灭。
               后者必须带单位，且 blur 不参与深色 alpha 因子（与 GLASS_DARK_ALPHA_FACTOR 注释一致）。 */
            root.style.setProperty(cssName, name === 'blur' ? v.toFixed(1) + 'px' : (v * factor).toFixed(4));
        }
    }
}

// [v9.39.0] 主题切换时重算分层 token（深色系 alpha 需 × 0.75）。
// 用 MutationObserver 统一覆盖所有路径：手动切换 / 系统跟随 / Android UiMode 回调，
// 与 time-bot.js 监听 data-theme 的做法一致，避免在每个切换点各插一次调用。
(function observeThemeForGlass() {
    if (typeof MutationObserver !== 'function') return;
    const obs = new MutationObserver(() => {
        _applyGlassTokens(getGlassStrengthPercent() / 100);
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();

// [v9.42.0 修复] 读取当前档位：0% 是合法档位，不能用 `|| 90` 兜底
//   （`0 || 90` 会把 0% 变回 90%，表现为「拖到 0% 后切风格/重启又弹回 90%」）。
function getGlassStrengthPercent() {
    const v = screenTimeSettings.glassStrength;
    return (typeof v === 'number' && isFinite(v)) ? v : 90;
}

// [v9.28.1] 通透强度调节（合并：一个滑块同时控制透明度与模糊度）
function applyGlassStrength(percent = 100, persist = true) {
    const slider = document.getElementById('glassStrengthSlider');
    const label = document.getElementById('glassStrengthValue');
    const clamped = snapGlassLevel(percent);
    const scale = clamped / 100;
    if (slider) slider.value = clamped;
    if (label) label.textContent = `${clamped}%`;
    screenTimeSettings.glassStrength = clamped;
    screenTimeSettings.glassBlurStrength = clamped; // [v9.28.1] 合并后模糊与通透保持一致
    if (glassStrengthRaf) cancelAnimationFrame(glassStrengthRaf);
    glassStrengthRaf = requestAnimationFrame(() => {
        // [v9.39.0] 一次写入 4 层 token
        _applyGlassTokens(scale);
        // [v9.39.0] 兼容位：仅剩 3 处「非通透模式也要生效」的固定模糊仍用 --glass-blur-scale
        // （.task-card 基础样式 + 两处普通 tooltip）；透明度变量已全量迁移到分层 token，
        //  死变量 --glass-strength 已一并删除）
        document.documentElement.style.setProperty('--glass-blur-scale', scale);
if (persist) saveScreenTimeSettings();
glassStrengthRaf = null;
    });
}
function onGlassStrengthChange(val) { applyGlassStrength(val); }

// [v7.20.2] 同步三态卡片风格切换器状态
function syncCardVisualModeSwitcher(mode) {
    const switcher = document.getElementById('cardVisualModeSwitcher');
    if (!switcher) return;
    switcher.querySelectorAll('.style-btn').forEach(btn => {
btn.classList.toggle('active', btn.dataset.style === mode);
    });
}

// [v7.20.2] 获取当前卡片视觉模式
function getCurrentCardVisualMode() {
    if (screenTimeSettings.cardStyle === 'glass' || document.body.classList.contains('glass-mode')) {
return 'glass';
    }
    return getGradientStyle() === 'flat' ? 'flat' : 'gradient';
}

const GLASS_OIL_THEME_PROMPT_SHOWN_KEY = 'tb_glass_oil_theme_prompt_shown';
const OIL_PAINTING_ACCENTS = ['the-starry-night', 'woman-with-a-parasol', 'almond-blossoms'];

function isOilPaintingAccentTheme(accentName) {
    return OIL_PAINTING_ACCENTS.includes(accentName);
}

function pickRandomOilPaintingAccent() {
    const index = Math.floor(Math.random() * OIL_PAINTING_ACCENTS.length);
    return OIL_PAINTING_ACCENTS[index] || 'the-starry-night';
}

function maybeShowGlassOilThemePrompt(triggeredByUser) {
    if (!triggeredByUser) return;
    if (localStorage.getItem(GLASS_OIL_THEME_PROMPT_SHOWN_KEY) === 'true') return;

    const currentAccent = localStorage.getItem('accentTheme') || 'sky-blue';
    if (isOilPaintingAccentTheme(currentAccent)) return;

    localStorage.setItem(GLASS_OIL_THEME_PROMPT_SHOWN_KEY, 'true');

    const message = '通透模式与油画主题搭配更佳，视觉层次会更自然。<br><br>是否立即切换到一个油画主题？';
    showConfirmModal(
'通透模式搭配建议',
message,
() => {
        const nextAccent = pickRandomOilPaintingAccent();
        setAccentTheme(nextAccent);
    },
'立即切换',
'暂不切换'
    );
}

// [v6.0.0] 统一卡片样式切换（时间余额卡片 + 屏幕时间卡片 + 任务卡片 + 底部导航栏 + 全局通透模式）
function setCardStyle(style) {
    const elStyle = style;
    const isGlassLike = (elStyle === 'glass');
    // [v6.0.0] 应用全局通透模式到 body
    if (isGlassLike) {
document.body.classList.add('glass-mode');
    } else {
document.body.classList.remove('glass-mode');
    }
    // [v9.22.S] 仅应用到时间余额卡片（新版金融版）：经典版已删除
    const balanceCardFinance = document.getElementById('balanceCardFinance');
    if (balanceCardFinance) {
        balanceCardFinance.classList.remove('classic', 'glass');
        balanceCardFinance.classList.add(elStyle);
    }
    // 应用到屏幕时间卡片
    const screenTimeWrapper = document.getElementById('screenTimeWrapper');
    if (screenTimeWrapper) {
screenTimeWrapper.classList.remove('classic', 'glass');
screenTimeWrapper.classList.add(elStyle);
    }
    // 应用到所有任务卡片
    document.querySelectorAll('.task-card').forEach(card => {
card.classList.remove('classic', 'glass');
card.classList.add(elStyle);
    });
    // 应用到底部导航栏
    const bottomTabs = document.querySelector('.bottom-tabs');
    if (bottomTabs) {
bottomTabs.classList.remove('classic', 'glass');
bottomTabs.classList.add(elStyle);
    }
    // 通透强度控制条显隐
    const glassStrengthSetting = document.getElementById('glassStrengthSetting');
    if (glassStrengthSetting) {
glassStrengthSetting.style.display = isGlassLike ? 'flex' : 'none';
    }
    // [v9.39.0] 删除 #glassAffectList 死引用（index.html 中已无此元素）
    // 切换到通透时，应用当前强度
    if (isGlassLike) {
applyGlassStrength(getGlassStrengthPercent(), false);
    }
    // [v7.20.2] 同步开关状态
    syncCardVisualModeSwitcher(getCurrentCardVisualMode());
    // 保存设置到screenTimeSettings（兼容旧的保存机制；cardStyle 只存 classic/glass）
    screenTimeSettings.cardStyle = elStyle;
    saveScreenTimeSettings();
    // 刷新屏幕时间卡片颜色
    updateScreenTimeCard();
    // 刷新余额卡片（确保样式正确显示）
    if (typeof updateBalanceCard === 'function') updateBalanceCard();
}
// [v5.10.0] 兼容旧函数（内部调用统一函数）
function setScreenTimeCardStyle(style) {
    setCardStyle(style);
}

// [v7.20.1] 设置渐变风格（渐变色/纯色系）
function setGradientStyle(style) {
    localStorage.setItem('gradientStyle', style);
    
    // 添加/移除 body 类标记
    if (style === 'flat') {
document.body.classList.add('flat-style');
    } else {
document.body.classList.remove('flat-style');
    }
    
    // 刷新任务列表以应用新的颜色风格
    if (typeof updateTaskList === 'function') updateTaskList();
    // 刷新余额卡片（首页三大卡片）
    if (typeof updateBalanceCard === 'function') updateBalanceCard();
    if (typeof updateScreenTimeCard === 'function') updateScreenTimeCard();
    if (typeof updateSleepCard === 'function') updateSleepCard();

    // [v7.20.2] 同步三态开关状态
    syncCardVisualModeSwitcher(getCurrentCardVisualMode());
}

// [v7.20.2] 统一三态卡片风格入口：纯色 / 渐变 / 通透
function setCardVisualMode(mode, triggeredByUser = true) {
    if (mode === 'glass') {
setGradientStyle('gradient');
setCardStyle('glass');
    } else if (mode === 'flat') {
setCardStyle('classic');
setGradientStyle('flat');
    } else {
setCardStyle('classic');
setGradientStyle('gradient');
    }
    localStorage.setItem('cardVisualMode', mode);
    syncCardVisualModeSwitcher(mode);

    if (mode === 'glass') {
maybeShowGlassOilThemePrompt(triggeredByUser);
    }
}
// [v5.10.0] 通透模式进度条颜色计算
function getScreenTimeProgressColor(percent) {
    if (percent <= 60) {
return { gradient: 'linear-gradient(90deg, #22c55e 0%, #4ade80 100%)', color: '#22c55e' }; // 绿色
    } else if (percent <= 90) {
return { gradient: 'linear-gradient(90deg, #eab308 0%, #facc15 100%)', color: '#eab308' }; // 黄色
    } else if (percent <= 100) {
return { gradient: 'linear-gradient(90deg, #f97316 0%, #fb923c 100%)', color: '#f97316' }; // 橙色
    } else {
return { gradient: 'linear-gradient(90deg, #ef4444 0%, #f87171 100%)', color: '#ef4444' }; // 红色
    }
}

// --- Dashboard & Analysis ---
let cachedAnalysisFilteredTransactions = [];
let cachedAnalysisAggregatedData = []; // [v6.0.0] 缓存聚合数据供时间概览切换使用

function updateAnalysisDashboard() {
    renderAnalysisFilters();
    const filteredTransactions = getFilteredTransactions(reportState.analysisPeriod);
    cachedAnalysisFilteredTransactions = filteredTransactions;
    const { aggregatedData } = processDashboardData(filteredTransactions, reportState.analysisView, reportState.analysisPeriod);
    cachedAnalysisAggregatedData = aggregatedData; // 缓存
    renderKpiCards(filteredTransactions, aggregatedData, reportState.insightSubViewIndex || 0, true); // forceRender=true
}

function updateChartAnalysis() {
    renderChartAnalysisFilters();
    renderChartAnalysisViewSwitcher();
    const filteredTransactions = getFilteredTransactions(reportState.chartAnalysisPeriod);
    const { aggregatedData } = processDashboardData(filteredTransactions, reportState.chartAnalysisView, reportState.chartAnalysisPeriod);
    const pieContainer = document.getElementById('pieChartContainerWrapper');
    if (pieContainer) {
        pieContainer.className = reportState.chartAnalysisView === 'task' ? 'task-view-active' : 'category-view-active';
    }
    renderPieCharts(aggregatedData, filteredTransactions);
}

function renderAnalysisFilters() {
    const container = document.getElementById('kpiDashboardFilters');
    if (!container) return;
    container.innerHTML = `<button class="${reportState.analysisPeriod === '7d' ? 'active' : ''}" onclick="setAnalysisPeriod('7d')">7天内</button><button class="${reportState.analysisPeriod === '30d' ? 'active' : ''}" onclick="setAnalysisPeriod('30d')">30天内</button><button class="${reportState.analysisPeriod === 'all' ? 'active' : ''}" onclick="setAnalysisPeriod('all')">全部</button>`;
}

// [v9.19.0] 图表分析卡片独立的周期筛选按钮
function renderChartAnalysisFilters() {
    const container = document.getElementById('chartAnalysisFilters');
    if (!container) return;
    container.innerHTML = `<button class="${reportState.chartAnalysisPeriod === '7d' ? 'active' : ''}" onclick="setChartAnalysisPeriod('7d')">7天内</button><button class="${reportState.chartAnalysisPeriod === '30d' ? 'active' : ''}" onclick="setChartAnalysisPeriod('30d')">30天内</button><button class="${reportState.chartAnalysisPeriod === 'all' ? 'active' : ''}" onclick="setChartAnalysisPeriod('all')">全部</button>`;
}

// [v9.19.0] 图表分析卡片独立的分类/任务切换按钮
function renderChartAnalysisViewSwitcher() {
    const switcher = document.getElementById('analysisViewSwitcher');
    if (!switcher) return;
    switcher.querySelectorAll('button').forEach(btn => {
        const isCategory = btn.textContent === '分类';
        btn.classList.toggle('active', (isCategory && reportState.chartAnalysisView === 'category') || (!isCategory && reportState.chartAnalysisView === 'task'));
    });
}

// [v6.0.0] 记录上次时间概览渲染的状态，用于防止切换饼图时重复刷新
// [v9.19.0] 防止切换周期/视图时重复刷新
let lastKpiRenderState = { period: null, timestamp: 0 };

// [v9.19.0] 计算交易集合的时间概览指标
function computeKpiMetrics(transactions) {
    const uniqueDaysSet = new Set(transactions.map(t => getLocalDateString(t.timestamp)));
    const uniqueDays = uniqueDaysSet.size;
    const totalRecords = transactions.length;
    const avgDailyRecords = uniqueDays > 0 ? totalRecords / uniqueDays : 0;

    let totalEarned = 0, totalSpent = 0, totalNet = 0;
    // [v9.45.0] 时限统计：按时率分母只含 onTime=true/false；超时损失 = 被扣掉的那一半（≈ paidBase）
    let onTimeCount = 0, lateCount = 0, lateLossSeconds = 0;
    const dayMap = new Map();
    transactions.forEach(t => {
        if (t && t.onTime === true) onTimeCount++;
        else if (t && t.onTime === false) {
            lateCount++;
            lateLossSeconds += Math.max(0, Number(t.paidBase) || 0);
        }
        // [v9.19.0-fix] t.amount 始终是正数秒数；earn/spend 通过 t.type 区分
        const isEarn = t.type ? t.type === 'earn' : t.amount > 0;
        const amount = Math.abs(t.amount);
        if (isEarn) {
            totalEarned += amount;
            totalNet += amount;
        } else {
            totalSpent += amount;
            totalNet -= amount;
        }

        const d = getLocalDateString(t.timestamp);
        if (!dayMap.has(d)) dayMap.set(d, { earned: 0, spent: 0, net: 0 });
        const day = dayMap.get(d);
        if (isEarn) {
            day.earned += amount;
            day.net += amount;
        } else {
            day.spent += amount;
            day.net -= amount;
        }
    });

    const avgDailyEarned = uniqueDays > 0 ? totalEarned / uniqueDays : 0;
    const avgDailySpent = uniqueDays > 0 ? totalSpent / uniqueDays : 0;
    const avgDailyNet = uniqueDays > 0 ? totalNet / uniqueDays : 0;

    let maxDailyEarned = 0, maxDailySpent = 0;
    let maxEarnedDate = '', maxSpentDate = '';
    // [v9.19.0] 「最大单日变动」：当天净增绝对值最大的一天（含原符号）
    let maxAbsNet = 0, maxAbsNetDate = '';
    let maxAbsNetSigned = 0; // 保留符号，用于颜色与符号显示
    dayMap.forEach((d, date) => {
        if (d.earned > maxDailyEarned) { maxDailyEarned = d.earned; maxEarnedDate = date; }
        if (d.spent > maxDailySpent) { maxDailySpent = d.spent; maxSpentDate = date; }
        if (Math.abs(d.net) > Math.abs(maxAbsNetSigned)) {
            maxAbsNetSigned = d.net;
            maxAbsNet = Math.abs(d.net);
            maxAbsNetDate = date;
        }
    });

    return {
        uniqueDays, totalRecords, avgDailyRecords,
        totalEarned, totalSpent, totalNet,
        avgDailyEarned, avgDailySpent, avgDailyNet,
        maxDailyEarned, maxDailySpent,
        maxEarnedDate, maxSpentDate,
        maxAbsNet, maxAbsNetSigned, maxAbsNetDate,
        // [v9.45.0] 时限
        onTimeCount, lateCount, lateLossSeconds
    };
}

// [v9.19.0] 计算上一周期时间概览指标
function computeKpiPreviousPeriod(period) {
    if (period === 'all') return null;
    let currentDays;
    if (period === '1d') currentDays = 1;
    else if (period === '3d') currentDays = 3;
    else if (period === '7d') currentDays = 7;
    else if (period === '30d') currentDays = 30;
    else return null;

    // [v9.19.0] 用上海时区自然日构造 prevStart/prevEnd，与 getFilteredTransactions 窗口一致
    // 当前周期窗口：[todayShanghai - (days-1), todayShanghai + 1d)
    // 上一周期窗口：[todayShanghai - (2*days - 1), todayShanghai - (days-1))
    const prevEnd = getShanghaiStartOfDayNDaysAgo(currentDays - 1);
    const prevStart = getShanghaiStartOfDayNDaysAgo(currentDays * 2 - 1);
    const prevEndMs = prevEnd.getTime();
    const prevStartMs = prevStart.getTime();
    const prevTransactions = transactions.filter(t => {
        return !t.undone && getTs(t) >= prevStartMs && getTs(t) < prevEndMs;
    });
    return computeKpiMetrics(prevTransactions);
}

function renderKpiCards(transactions, _data, _pieIndex = 0, forceRender = false) {
    const container = document.getElementById('kpiGrid');
    if (!container) return;
    if (transactions.length === 0) { container.innerHTML = ''; lastKpiRenderState = { period: null, timestamp: 0 }; return; }

    const period = reportState.analysisPeriod;
    const now = Date.now();
    if (!forceRender && lastKpiRenderState.period === period && (now - lastKpiRenderState.timestamp) < 2000) {
        return;
    }
    lastKpiRenderState = { period, timestamp: now };

    const current = computeKpiMetrics(transactions);
    const previous = computeKpiPreviousPeriod(period);

    // [v9.39.1] 窄屏保护 · 第一道 + 单位统一：先按宽度估算「是否有任何一格放不下中文单位」，
    //   有则**整张表**统一降级为紧凑英文单位（同一片区域不允许中英文单位混用：
    //   数值格、以及第 2 行那些以「时长」为单位的变动值，都要一起降级）。
    //   9 个数值格即时间概览里的全部时长项。
    //   ⚠️ 必须放在 timeChange / timeCell 之前（它们都依赖这个判定）。
    const kpiForceCompact = [
        current.totalEarned, -current.totalSpent, current.totalNet,
        current.avgDailyEarned, -current.avgDailySpent, current.avgDailyNet,
        current.maxDailyEarned, -current.maxDailySpent, current.maxAbsNetSigned
    ].some(v => kpiTimeNeedsCompact(Math.round(v)));

    // 百分比变动（无加号，仅 ↑/↓ + 数值）
    function pctChange(cur, prev) {
        if (!previous || prev === 0) return null;
        const delta = ((cur - prev) / Math.abs(prev)) * 100;
        const sign = delta > 0 ? '↑' : (delta < 0 ? '↓' : '');
        return { sign, value: Math.abs(delta).toFixed(1) };
    }

    // 条数差值（无加号）：↑12条 / ↓5条 / ↑0.5条（保留一位小数）
    function countChange(cur, prev, decimals = 0) {
        if (!previous) return null;
        const delta = cur - prev;
        if (delta === 0) return null;
        const sign = delta > 0 ? '↑' : '↓';
        const value = decimals > 0 ? Math.abs(delta).toFixed(decimals) : Math.abs(delta).toString();
        return { sign, text: `${value}条` };
    }

    // 时长差值（绝对值）：↑30分 / ↓1小时
    // [v9.39.1] 单位统一：整表降级为紧凑英文单位时，变动值也必须跟着用英文单位（↑30m / ↓1h30m）
    function timeChange(cur, prev) {
        if (!previous || prev === 0) return null;
        const delta = cur - prev;
        if (delta === 0) return null;
        const sign = delta > 0 ? '↑' : '↓';
        const absSec = Math.abs(Math.round(delta));
        return { sign, text: kpiForceCompact ? formatKpiTimeCompact(absSec) : formatTime(absSec) };
    }

    // 时长值：[v9.29.1] 流量色系（方向定红绿，绝对值按周期缩放阈值分档）
    const periodScaleDays = period === '7d' ? 7 : period === '30d' ? 30 :
        (transactions.length > 0 ? Math.max(1, Math.ceil((Date.now() - Math.min(...transactions.map(t => typeof t.timestamp === 'number' ? t.timestamp : new Date(t.timestamp).getTime()))) / 86400000)) : 1);
    function timeCell(seconds) {
        const rounded = Math.round(seconds);
        // 带 data-seconds 供渲染后实测兜底（fixOverflowKpiTimeCells）
        const v = kpiForceCompact ? formatKpiTimeCompact(rounded) : formatTime(rounded);
        const color = getFlowColorScaled(seconds, periodScaleDays);
        // [v9.39.1] 通透模式改走「文字上色」：把提亮版色值注入 --kpi-glass-color，
        // 由 CSS（body.glass-mode .kpi-time）接管 → 切换通透模式无需重渲染即时生效。
        // 旧方案是把 class 打在 .kpi-cell 上做「背景色块」（v9.38.4 测试版），已回退。
        const glassColor = (typeof getFlowColorScaledGlass === 'function')
            ? getFlowColorScaledGlass(seconds, periodScaleDays) : color;
        return `<div class="kpi-cell-value kpi-time" data-seconds="${rounded}" style="color:${color};--kpi-glass-color:${glassColor}">${v}</div>`;
    }

    // 极值行无变动列
    function cell(label, valueHtml, changeHtml, showChange) {
        return `
            <div class="kpi-cell">
                <div class="kpi-cell-label">${label}</div>
                ${valueHtml}
                <div class="kpi-cell-change">${showChange ? (changeHtml || '<span class="kpi-cell-delta">-</span>') : ''}</div>
            </div>
        `;
    }

    // 活跃天数具体差值：↑1天 / ↓2天（仅显示天数，不合并条数）
    function activeDaysChange() {
        if (!previous) return null;
        const dayDelta = current.uniqueDays - previous.uniqueDays;
        if (dayDelta === 0) return null;
        const arrow = dayDelta > 0 ? '↑' : '↓';
        return { positive: dayDelta > 0, text: `${arrow}${Math.abs(dayDelta)}天` };
    }

    function deltaHtml(chg, isPositive) {
        if (!chg) return '';
        const cls = chg.sign === '↑' ? (isPositive ? 'up' : 'down') : (isPositive ? 'down' : 'up');
        return `<span class="kpi-cell-delta ${cls}">${chg.sign}${chg.text || chg.value + '%'}</span>`;
    }

    // 用占比差值表示"对净余额的优劣"：净增上升→up；最高单日不参与
    const totalEarnedChg = pctChange(current.totalEarned, previous ? previous.totalEarned : 0);
    const totalSpentChg = pctChange(current.totalSpent, previous ? previous.totalSpent : 0);
    const totalNetChg = pctChange(current.totalNet, previous ? previous.totalNet : 0);
    const avgEarnedChg = timeChange(current.avgDailyEarned, previous ? previous.avgDailyEarned : 0);
    const avgSpentChg = timeChange(current.avgDailySpent, previous ? previous.avgDailySpent : 0);
    const avgNetChg = timeChange(current.avgDailyNet, previous ? previous.avgDailyNet : 0);
    const totalRecordsChg = countChange(current.totalRecords, previous ? previous.totalRecords : 0);
    const avgRecordsChg = countChange(current.avgDailyRecords, previous ? previous.avgDailyRecords : 0, 1);
    const activeChg = activeDaysChange();

    // [v9.19.0] 第 3 行显示极值发生的日期
    function formatDateShort(dateStr) {
        if (!dateStr) return '-';
        // dateStr 形如 2026-07-14 → 07-14
        const parts = dateStr.split('-');
        return parts.length === 3 ? `${parts[1]}-${parts[2]}` : dateStr;
    }

    // 日均获得：上升为好（up）；日均消费：上升为坏（down）
    const netSignPositive = (chg) => chg ? (chg.sign === '↑' ? 'up' : 'down') : '';
    // [v9.39.1] 格子弹窗的上下文（统计周期 + 记录数），供 initKpiCellTooltips 读取
    const periodLabel = period === '7d' ? '近 7 天' : (period === '30d' ? '近 30 天' : '全部时间');
    // [v9.45.0] 按时率 = 按时 /（按时 + 超时）；无判定记录显示 -
    const __deadlineTotal = current.onTimeCount + current.lateCount;
    const __onTimeRateText = __deadlineTotal > 0
        ? (Math.round(current.onTimeCount / __deadlineTotal * 100) + '%')
        : '-';
    const html = `
        <div class="kpi-table-grid" data-period-label="${periodLabel}" data-record-count="${transactions.length}">
            <!-- 第1行：总获得组 -->
            ${cell('总获得', timeCell(current.totalEarned), deltaHtml(totalEarnedChg, true), true)}
            ${cell('总消费', timeCell(-current.totalSpent), deltaHtml(totalSpentChg, false), true)}
            ${cell('净余额', timeCell(current.totalNet), deltaHtml(totalNetChg, current.totalNet >= 0), true)}

            <!-- 第2行：日均获得组 -->
            ${cell('日均获得', timeCell(current.avgDailyEarned), deltaHtml(avgEarnedChg, true), true)}
            ${cell('日均消费', timeCell(-current.avgDailySpent), deltaHtml(avgSpentChg, false), true)}
            ${cell('日均净增', timeCell(current.avgDailyNet), deltaHtml(avgNetChg, current.avgDailyNet >= 0), true)}

            <!-- 第3行：最高单日组（无变动列） -->
            ${cell('最高单日获得', timeCell(current.maxDailyEarned), `<span class="kpi-cell-delta">${formatDateShort(current.maxEarnedDate)}</span>`, true)}
            ${cell('最高单日消费', timeCell(-current.maxDailySpent), `<span class="kpi-cell-delta">${formatDateShort(current.maxSpentDate)}</span>`, true)}
            ${cell('最大单日变动', timeCell(current.maxAbsNetSigned), `<span class="kpi-cell-delta">${formatDateShort(current.maxAbsNetDate)}</span>`, true)}

            <!-- 第4行：活跃天数组（计数类：无方向语义 → 通透模式保持白色文字） -->
            ${cell('活跃天数', `<div class="kpi-cell-value">${current.uniqueDays}天</div>`, activeChg ? `<span class="kpi-cell-delta ${activeChg.positive ? 'up' : 'down'}">${activeChg.text}</span>` : '', true)}
            ${cell('总记录数', `<div class="kpi-cell-value">${current.totalRecords}条</div>`, deltaHtml(totalRecordsChg, true), true)}
            ${cell('日均记录', `<div class="kpi-cell-value">${current.avgDailyRecords.toFixed(1)}条</div>`, deltaHtml(avgRecordsChg, true), true)}

            <!-- 第5行：时限（[v9.45.0]） -->
            ${cell('按时率', `<div class="kpi-cell-value">${__onTimeRateText}</div>`, '', false)}
            ${cell('超时次数', `<div class="kpi-cell-value">${current.lateCount}次</div>`, '', false)}
            ${cell('超时损失', timeCell(-current.lateLossSeconds), '', false)}
        </div>
    `;
    container.innerHTML = html;
    // [v9.39.1] 时间概览窄屏兜底：任一格实测溢出 → 整张表统一换成紧凑英文单位（12h30m），
    //   保证同一片区域单位一致（中英文不混用）
    fixOverflowKpiTimeCells(container);
    // [v9.39.1] 格子弹窗里的分布数据（统一口径：**前四大任务 + 其他**）：
    //   总获得 / 总消费 / 净余额 —— 整个周期；
    //   最高单日获得 / 最高单日消费 / 最大单日变动 —— 只取那一格指向的那一天。
    //   周期聚合走 processDashboardData（缓存友好）；按天聚合走 _computeDashboardData（绕过缓存，
    //   避免把"某一天的聚合"误写进 view|period 缓存）。
    const kpiTipDists = (() => {
        try {
            const TOP_N = 4;
            const pickFromAgg = (agg, key) => {
                const val = (it) => (key === 'involved' ? (it.earned + it.spent) : it[key]);
                const list = agg.map(it => ({ it, v: val(it) })).filter(x => x.v > 0).sort((a, b) => b.v - a.v);
                if (!list.length) return null;
                const total = list.reduce((sum, x) => sum + x.v, 0);
                const items = list.slice(0, TOP_N).map(x => ({
                    name: x.it.name, value: x.v, category: x.it.category,
                    net: x.it.earned - x.it.spent   // mixed（不分方向）取色用
                }));
                const restValue = list.slice(TOP_N).reduce((sum, x) => sum + x.v, 0);
                if (restValue > 0) items.push({ name: `其他 (${list.length - TOP_N}个)`, value: restValue, isOther: true });
                return { total, items };
            };
            const periodAgg = processDashboardData(transactions, 'task', period).aggregatedData;
            const dayAgg = (dateStr) => {
                if (!dateStr) return null;
                const dayTxs = transactions.filter(t => getLocalDateString(new Date(getTs(t))) === dateStr);
                if (!dayTxs.length) return null;
                return _computeDashboardData(dayTxs, 'task').aggregatedData;
            };
            return {
                totalEarn: pickFromAgg(periodAgg, 'earned'),
                totalSpend: pickFromAgg(periodAgg, 'spent'),
                net: pickFromAgg(periodAgg, 'involved'),          // 不分消费/获得
                maxEarnedDay: pickFromAgg(dayAgg(current.maxEarnedDate) || [], 'earned'),
                maxSpentDay: pickFromAgg(dayAgg(current.maxSpentDate) || [], 'spent'),
                maxNetDay: pickFromAgg(dayAgg(current.maxAbsNetDate) || [], 'involved')  // 不分方向
            };
        } catch (e) {
            console.warn('[KPI tip] 分布数据计算失败:', e && e.message);
            return null;
        }
    })();
    // [v9.39.1] 给每一格挂上「点按 / 长按滑动」弹窗（内容取自格子自身，参考活动日历的长按弹窗）
    //   极值格带上具体日期 → 支持「长按 3 秒打开当日详情」（对齐活动日历的 3 秒自动进详情）
    initKpiCellTooltips(container, kpiTipDists, {
        '最高单日获得': current.maxEarnedDate || '',
        '最高单日消费': current.maxSpentDate || '',
        '最大单日变动': current.maxAbsNetDate || ''
    });
    // 静默引用以保留意图
    void netSignPositive;
}

// ==================== [v9.39.1] 时间概览格子弹窗（点按 / 长按滑动） ====================
// 设计参考活动日历的长按弹窗：同款视觉（复用 .heatmap-tooltip 家族）、同款「格子高亮 + 气泡」、
// 同款交互（长按 250ms 激活 → **按住滑动可逐格浏览，气泡依次浮现并播放翻页动画**）。
// 弹窗内容 = 该格已渲染的标签 / 数值 / 变动（「弹窗所说 = 格子所见」）；
// 合计格与极值格（总获得 / 总消费 / 净余额 / 最高单日获得 / 最高单日消费 / 最大单日变动）
// 额外附一张「**前四大任务 + 其他**」分布饼图（净余额与最大单日变动不分获得/消费，
// 按各任务的时长流动总量排序、并按各自净方向取色）。
// 独立元素 #kpiCellTooltip：与活动日历的 #heatmapTooltip 互不干扰（显示时顺手收起日历那个）。
//
// ★ 与活动日历「逐条对齐」清单（v9.39.1 复核后补齐 4 项）：
//   1. 长按 250ms 激活（震动 15ms）→ 按住滑动逐格浏览（elementFromPoint 命中即切换，切换震动 10ms）
//   2. 切换格子：在旧位置克隆一个「影子气泡」播放 1s 翻出动画，新位置播 120ms 翻入动画（波浪效果）
//   3. 滑出所有格子 → 立即收起（对齐日历）
//   4. 抬手 / pointercancel → 收起（对齐日历；要"常驻阅读"请用点按，点按的气泡会留着）
//   5. 被选中格子加 .kpi-tip-active：放大 + 内圈高亮，0.15s 进 / 1s 退（对齐日期格子的 active）
//   6. 带日期的极值格：气泡内显示进度条 + 提示，长按满 3 秒自动打开该日「每日详情」（震动 20ms）
//   7. 长按激活期间拦 touchmove，阻断页面原生滚动（日历格子靠 touch-action: pan-y，同理）
const KPI_TIP_LONGPRESS_MS = 250;   // 与活动日历一致
const KPI_TIP_MOVE_PX = 10;         // 与活动日历的滑动取消阈值一致
let kpiTipLongPressTimer = null;
let kpiTipAutoOpenTimer = null;     // 长按满 3 秒打开当日详情（同活动日历）
let kpiTipActiveCell = null;
let kpiTipLastCell = null;
let kpiTipPointerId = null;
let kpiTipStartX = 0;
let kpiTipStartY = 0;
let kpiTipLongPressActive = false;  // 长按已激活（激活后可按住滑动逐格浏览）
let kpiTipJustLongPressedAt = 0;
let kpiTipGlobalBound = false;
let kpiTipMoveHandler = null;
let kpiTipEndHandler = null;
let kpiTipTouchMoveHandler = null;

function vibrateKpiTip(ms) {
    try {
        if (typeof Android !== 'undefined' && Android.vibrate) Android.vibrate(ms);
        else if (navigator.vibrate) navigator.vibrate(ms);
    } catch (e) {}
}

// 通用：饼图扇区标签落位（与「构成分析 · 任务视图」同一套算法：
//   半径系数 0.725、从 12 点方向顺时针、名字超 6 字截断、占比 < 5% 只显示名字 + 百分比）
function layoutPieSliceLabels(pieContainer, labels, radiusFactor = 0.725) {
    if (!pieContainer || !labels || !labels.length) return;
    const labelsContainer = pieContainer.querySelector('.pie-slice-labels');
    if (!labelsContainer) return;
    labelsContainer.innerHTML = '';
    const cx = pieContainer.offsetWidth / 2;
    const cy = pieContainer.offsetHeight / 2;
    let angle = -Math.PI / 2;
    labels.forEach(item => {
        const sliceAngle = 2 * Math.PI * item.percent;
        const midAngle = angle + sliceAngle / 2;
        const percentText = `${(item.percent * 100).toFixed(0)}%`;
        const shortName = item.name.length > 6 ? item.name.slice(0, 6) + '…' : item.name;
        const labelEl = document.createElement('div');
        labelEl.className = 'pie-slice-label';
        labelEl.innerHTML = item.percent < 0.05
            ? `${escapeHtml(shortName)}<br>${percentText}`
            : `${escapeHtml(shortName)}<br><span class="time-value">${escapeHtml(item.timeText)}</span><br>${percentText}`;
        labelEl.style.left = `${cx + cx * radiusFactor * Math.cos(midAngle)}px`;
        labelEl.style.top = `${cy + cy * radiusFactor * Math.sin(midAngle)}px`;
        labelsContainer.appendChild(labelEl);
        angle += sliceAngle;
    });
}

// 格子弹窗里的「前四大任务 + 其他」分布饼图（供 6 个格子共用）：配色与「构成分析 · 任务视图」同源
//   opts.centerTitle：中心标题（总获得 / 当日获得 / 净余额 …）
//   opts.tone：'earn' 整张偏获得（绿系，其他=蓝灰）
//              'spend' 整张偏消费（暖色系，其他=粉）
//              'mixed' 不分方向（净余额 / 最大单日变动）：每个任务按「自身净方向」取色
//                      （净赚走绿系、净花走暖色系），其他=浅灰；排序口径 = 时长流动总量（获得+消费）
function buildKpiTipPieHtml(dist, opts = {}, pieSize = 150) {
    if (!dist || !dist.items || dist.items.length === 0) return '';
    const total = dist.total || 1;
    const tone = opts.tone || 'earn';
    const centerTitle = opts.centerTitle || '分布';
    const taskItems = dist.items.filter(it => !it.isOther).map(it => ({ name: it.name, category: it.category }));
    const canMap = (typeof buildTaskViewColorMap === 'function');
    const primaryMap = canMap ? buildTaskViewColorMap(taskItems, tone === 'spend' ? 'spend' : 'earn') : new Map();
    const mixedSpendMap = (tone === 'mixed' && canMap) ? buildTaskViewColorMap(taskItems, 'spend') : null;
    const earnOther = (typeof OTHER_EARN_COLOR !== 'undefined' && OTHER_EARN_COLOR) || '#78909C';
    const spendOther = (typeof OTHER_SPEND_COLOR !== 'undefined' && OTHER_SPEND_COLOR) || '#F48FB1';
    const neutralOther = (typeof OTHER_COLOR !== 'undefined' && OTHER_COLOR) || '#BDBDBD';
    const colorOf = (it) => {
        if (it.isOther) return tone === 'spend' ? spendOther : (tone === 'mixed' ? neutralOther : earnOther);
        if (tone === 'mixed' && it.net < 0 && mixedSpendMap) return mixedSpendMap.get(it.name) || spendOther;
        return primaryMap.get(it.name) || (tone === 'spend' ? spendOther : earnOther);
    };
    let angle = 0;
    const slices = [];
    const labels = [];
    const gradientParts = dist.items.map(it => {
        const percent = it.value / total * 100;
        const color = colorOf(it);
        const start = angle;
        const end = angle + percent;
        angle = end;
        slices.push({ name: it.name, start, end, color });
        labels.push({ name: it.name, percent: percent / 100, timeText: formatTime(Math.round(it.value)) });
        return `${color} ${start}% ${end}%`;
    });
    const svg = (typeof buildPieHighlightSVG === 'function') ? buildPieHighlightSVG(slices, pieSize, 10) : '';
    const minutes = Math.max(0, Math.round(total / 60));
    return `
        <div class="kpi-tip-pie" data-labels="${encodeURIComponent(JSON.stringify(labels))}">
            <div class="pie-chart-container">
                ${svg}
                <div class="pie-chart" style="background: conic-gradient(from 0deg, ${gradientParts.join(', ')});"></div>
                <div class="pie-slice-labels"></div>
                <div class="pie-chart-center">
                    <div class="pie-center-title">${escapeHtml(centerTitle)}</div>
                    <div class="pie-center-value">${Math.floor(minutes / 60)}小时</div>
                    <div class="pie-center-value">${minutes % 60}分钟</div>
                </div>
            </div>
        </div>`;
}

// 气泡内饼图的标签落位（标签数据以 data-labels 存在元素上，避免闭包跨帧持有）
function layoutKpiTipPieLabels(tipEl) {
    if (!tipEl) return;
    const pieWrap = tipEl.querySelector('.kpi-tip-pie');
    if (!pieWrap) return;
    const pieContainer = pieWrap.querySelector('.pie-chart-container');
    if (!pieContainer) return;
    let labels = null;
    try { labels = JSON.parse(decodeURIComponent(pieWrap.getAttribute('data-labels') || '')); } catch (e) { labels = null; }
    if (labels && labels.length) layoutPieSliceLabels(pieContainer, labels);
}

function getKpiTipEl() { return document.getElementById('kpiCellTooltip'); }

// 影子气泡：在旧位置播放 1s 翻出动画（对齐活动日历 hideHeatmapTooltip / showHeatmapTooltip）
function spawnKpiTipShadow(el) {
    if (!el || !el.classList.contains('show')) return;
    const shadow = el.cloneNode(true);
    shadow.id = '';
    shadow.classList.remove('show', 'flipping');
    shadow.classList.add('heatmap-tooltip-shadow');
    const progressBar = shadow.querySelector('.heatmap-tooltip-progress');
    if (progressBar) progressBar.remove();
    document.body.appendChild(shadow);
    shadow.addEventListener('animationend', () => shadow.remove(), { once: true });
}

// 集中管理高亮格子的切换，避免遗漏清理（对齐 setHeatmapActiveCell / clearHeatmapActiveCell）
function clearKpiTipActiveCell() {
    const grid = document.getElementById('kpiGrid');
    if (grid) grid.querySelectorAll('.kpi-cell.kpi-tip-active').forEach(el => el.classList.remove('kpi-tip-active'));
    kpiTipActiveCell = null;
}

function setKpiTipActiveCell(cell) {
    clearKpiTipActiveCell();
    if (cell) {
        kpiTipActiveCell = cell;
        cell.classList.add('kpi-tip-active');
    }
}

function hideKpiCellTooltip() {
    clearTimeout(kpiTipLongPressTimer);
    clearTimeout(kpiTipAutoOpenTimer);
    kpiTipLongPressTimer = null;
    kpiTipAutoOpenTimer = null;
    kpiTipPointerId = null;
    const el = getKpiTipEl();
    if (el) {
        spawnKpiTipShadow(el);          // 旧位置翻出（1s）
        el.classList.remove('show', 'flipping');
        const progressBar = el.querySelector('.heatmap-tooltip-progress');
        if (progressBar) {
            progressBar.classList.remove('animating');
            progressBar.style.width = '0%';
        }
    }
    clearKpiTipActiveCell();
    kpiTipLastCell = null;
}

// 与活动日历的 startHeatmapAutoOpenTimer 同款：
//   带日期的极值格 → 进度条 3.25s 走满，长按满 3 秒自动打开该日「每日详情」（并震动 20ms）
function startKpiTipAutoOpenTimer(cell) {
    clearTimeout(kpiTipAutoOpenTimer);
    kpiTipAutoOpenTimer = null;
    const el = getKpiTipEl();
    const progressBar = el ? el.querySelector('.heatmap-tooltip-progress') : null;
    const date = cell ? cell.getAttribute('data-date') : null;
    if (!date) {
        if (progressBar) progressBar.style.display = 'none';
        return;
    }
    if (progressBar) {
        progressBar.style.display = '';
        progressBar.classList.remove('animating');
        progressBar.style.width = '0%';
        requestAnimationFrame(() => {
            progressBar.style.width = '';
            progressBar.classList.add('animating');
        });
    }
    kpiTipAutoOpenTimer = setTimeout(() => {
        if (!kpiTipLongPressActive || !cell) return;
        vibrateKpiTip(20);
        kpiTipLongPressActive = false;
        hideKpiCellTooltip();
        if (typeof showDayDetailsWithAnimation === 'function') showDayDetailsWithAnimation(date);
        else if (typeof showDayDetails === 'function') showDayDetails(date);
    }, 3250);
}

// 与活动日历的 positionHeatmapTooltip 同款：优先在格子上方，放不下则下方；水平夹在视口内
function positionKpiCellTooltip(cell, el) {
    const rect = cell.getBoundingClientRect();
    const tipRect = el.getBoundingClientRect();
    const margin = 8;
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - tipRect.width - margin));
    let top = rect.top - tipRect.height - 10;
    if (top < margin) top = rect.bottom + 10;
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
}

// 与活动日历的 showHeatmapTooltip 同款流程：
//   ① 换格时先在旧位置留影子（翻出）② 更新内容（含 has-pie 先定宽，避免定位用旧宽度）
//   ③ 首次显示先隐藏测量再定位（防止先在旧位置闪一下）④ 播 120ms 翻入
//   ⑤ 带日期的格子启动「3 秒自动打开当日详情」
function showKpiCellTooltip(cell, isMoving = false) {
    const el = getKpiTipEl();
    if (!el || !cell) return;
    const encoded = cell.getAttribute('data-tooltip');
    if (!encoded) return;
    if (typeof hideHeatmapTooltip === 'function') hideHeatmapTooltip(); // 同一时刻只留一个气泡
    const wasShown = el.classList.contains('show');
    const isNewCell = cell !== kpiTipLastCell;
    if (isMoving && wasShown && isNewCell) spawnKpiTipShadow(el);       // ① 旧位置翻出（波浪效果）
    el.innerHTML = decodeURIComponent(encoded);
    el.classList.toggle('has-pie', !!el.querySelector('.kpi-tip-pie')); // ② 先定宽再量
    if (!wasShown) {                                                    // ③ 首次显示：隐藏测量
        el.style.visibility = 'hidden';
        el.style.display = 'block';
    }
    el.classList.add('show');
    setKpiTipActiveCell(cell);
    positionKpiCellTooltip(cell, el);
    layoutKpiTipPieLabels(el);   // 饼图标签：同一帧落位，不会先空后填
    el.style.visibility = '';
    el.style.display = '';
    el.classList.remove('flipping');                                    // ④ 翻入动画（首次 / 换格都播）
    void el.offsetWidth;
    el.classList.add('flipping');
    kpiTipLastCell = cell;
    // ⑤ 只有「长按」才启动 3 秒自动打开详情；点按出来的气泡不跑进度条（避免误示"即将跳转"）
    if (kpiTipLongPressActive) {
        startKpiTipAutoOpenTimer(cell);
    } else {
        const pb = el.querySelector('.heatmap-tooltip-progress');
        if (pb) pb.style.display = 'none';
    }
}

// 全局收起：点空白处 / 滚动（只绑一次）
function bindKpiTipGlobalOnce() {
    if (kpiTipGlobalBound) return;
    kpiTipGlobalBound = true;
    document.addEventListener('pointerdown', (e) => {
        if (!kpiTipActiveCell) return;
        const el = getKpiTipEl();
        if (el && el.contains(e.target)) return;
        if (e.target && e.target.closest && e.target.closest('#kpiGrid .kpi-cell')) return;
        hideKpiCellTooltip();
    }, true);
    window.addEventListener('scroll', () => { if (kpiTipActiveCell) hideKpiCellTooltip(); }, true);
}

// 一次按压的生命周期：按下 → 250ms 内不移动即「长按激活」→ 激活后按住滑动逐格浏览 → 抬手结束
function startKpiTipPress(e, cell) {
    if (e.pointerType === 'mouse') return; // 桌面端走点按
    clearTimeout(kpiTipLongPressTimer);
    removeKpiTipWindowListeners();
    kpiTipPointerId = e.pointerId;
    kpiTipStartX = e.clientX;
    kpiTipStartY = e.clientY;
    kpiTipLongPressActive = false;

    const moveHandler = (evt) => {
        if (evt.pointerId !== kpiTipPointerId) return;
        if (kpiTipLongPressActive) {
            // 已激活：手指滑到哪一格就显示哪一格的弹窗（与活动日历同款）
            evt.preventDefault(); // 阻断页面滚动/选中
            const target = document.elementFromPoint(evt.clientX, evt.clientY);
            const newCell = (target && target.closest) ? target.closest('.kpi-cell[data-tooltip]') : null;
            if (newCell && newCell !== kpiTipActiveCell) {
                vibrateKpiTip(10);
                showKpiCellTooltip(newCell, true);
            } else if (!newCell && kpiTipActiveCell) {
                // 滑出所有格子 → 立即收起（对齐活动日历）
                hideKpiCellTooltip();
            }
        } else {
            const dx = Math.abs(evt.clientX - kpiTipStartX);
            const dy = Math.abs(evt.clientY - kpiTipStartY);
            if (dx > KPI_TIP_MOVE_PX || dy > KPI_TIP_MOVE_PX) {
                // 触发前就滑走了 → 视为滚动，取消长按
                clearTimeout(kpiTipLongPressTimer);
                kpiTipLongPressTimer = null;
                kpiTipPointerId = null;
                removeKpiTipWindowListeners();
            }
        }
    };
    const endHandler = (evt) => {
        if (kpiTipPointerId !== evt.pointerId && !kpiTipLongPressActive) { removeKpiTipWindowListeners(); return; }
        const wasLongPress = kpiTipLongPressActive;
        clearTimeout(kpiTipLongPressTimer);
        clearTimeout(kpiTipAutoOpenTimer);
        kpiTipLongPressTimer = null;
        kpiTipAutoOpenTimer = null;
        kpiTipPointerId = null;
        if (wasLongPress) {
            evt.preventDefault();
            evt.stopPropagation();
        }
        // [v9.39.1] 对齐活动日历：长按结束（抬手 / pointercancel）即收起气泡；
        //   想"常驻阅读"用点按（点按的气泡会保留到点空白处或再点一次）。
        //   注意：普通点按在这里**不收起**，否则会把上一次的气泡先关掉、再被 click 重新打开。
        if (wasLongPress || evt.type === 'pointercancel') {
            kpiTipLongPressActive = false;
            hideKpiCellTooltip();
        }
        removeKpiTipWindowListeners();
    };
    // [v9.39.1] 关键：长按激活后必须拦 touchmove，否则浏览器仍会按 .kpi-cell 的
    //   touch-action: pan-y 去滚动页面（pointermove 的 preventDefault 对原生滚动无效）。
    //   未激活时放行 → 从格子起手的普通滚动不受影响。
    const touchMoveHandler = (evt) => {
        if (kpiTipLongPressActive) evt.preventDefault();
    };

    kpiTipMoveHandler = moveHandler;
    kpiTipEndHandler = endHandler;
    kpiTipTouchMoveHandler = touchMoveHandler;
    window.addEventListener('pointermove', moveHandler, { passive: false, capture: true });
    window.addEventListener('pointerup', endHandler, true);
    window.addEventListener('pointercancel', endHandler, true);
    window.addEventListener('touchmove', touchMoveHandler, { passive: false, capture: true });

    kpiTipLongPressTimer = setTimeout(() => {
        kpiTipLongPressTimer = null;
        if (kpiTipPointerId !== e.pointerId) return;
        kpiTipLongPressActive = true;
        kpiTipJustLongPressedAt = Date.now();
        vibrateKpiTip(15);
        showKpiCellTooltip(cell);
    }, KPI_TIP_LONGPRESS_MS);
}

function removeKpiTipWindowListeners() {
    if (kpiTipMoveHandler) window.removeEventListener('pointermove', kpiTipMoveHandler, true);
    if (kpiTipEndHandler) {
        window.removeEventListener('pointerup', kpiTipEndHandler, true);
        window.removeEventListener('pointercancel', kpiTipEndHandler, true);
    }
    if (kpiTipTouchMoveHandler) window.removeEventListener('touchmove', kpiTipTouchMoveHandler, true);
    kpiTipMoveHandler = null;
    kpiTipEndHandler = null;
    kpiTipTouchMoveHandler = null;
}

// dists：六个格子（总获得/总消费/净余额/最高单日获得/最高单日消费/最大单日变动）的分布数据；
// dateMap：极值格 → 该极值日期（YYYY-MM-DD），用于「长按 3 秒打开当日详情」
function initKpiCellTooltips(container, dists, dateMap) {
    hideKpiCellTooltip();
    bindKpiTipGlobalOnce();
    const grid = container ? container.querySelector('.kpi-table-grid') : null;
    if (!grid) return;
    const periodLabel = grid.getAttribute('data-period-label') || '';
    const recordCount = grid.getAttribute('data-record-count') || '';
    const contextText = [periodLabel, recordCount ? `共 ${recordCount} 条记录` : ''].filter(Boolean).join(' · ');

    grid.querySelectorAll('.kpi-cell').forEach(cell => {
        const label = (cell.querySelector('.kpi-cell-label') ? cell.querySelector('.kpi-cell-label').textContent : '').trim();
        const valueEl = cell.querySelector('.kpi-cell-value');
        const valueText = valueEl ? valueEl.textContent.trim() : '';
        const rawChange = (cell.querySelector('.kpi-cell-change') ? cell.querySelector('.kpi-cell-change').textContent : '').trim();
        // 数值方向（仅时长格）：正=绿、负=红，与格内数字同义
        let tone = '';
        if (valueEl && valueEl.classList.contains('kpi-time')) {
            const sec = Number(valueEl.getAttribute('data-seconds'));
            if (Number.isFinite(sec)) tone = sec >= 0 ? 'positive' : 'negative';
        }
        // 第三行可能是「变动」（↑12.3% / ↑1天）也可能是「极值发生的日期」（07-14），分别措辞
        let changeLine;
        if (!rawChange || rawChange === '-') {
            changeLine = `<div class="heatmap-tooltip-stats" style="opacity:0.7">本期无对比数据</div>`;
        } else if (/^\d{2}-\d{2}$/.test(rawChange)) {
            changeLine = `<div class="heatmap-tooltip-stats">发生于 ${escapeHtml(rawChange)}</div>`;
        } else {
            changeLine = `<div class="heatmap-tooltip-stats">较上期 ${escapeHtml(rawChange)}</div>`;
        }
        // 分布情况（合计格 + 极值格，统一「前四大任务 + 其他」）
        let pieHtml = '';
        if (dists) {
            if (label === '总获得') pieHtml = buildKpiTipPieHtml(dists.totalEarn, { centerTitle: '总获得', tone: 'earn' });
            else if (label === '总消费') pieHtml = buildKpiTipPieHtml(dists.totalSpend, { centerTitle: '总消费', tone: 'spend' });
            else if (label === '净余额') pieHtml = buildKpiTipPieHtml(dists.net, { centerTitle: '流动总量', tone: 'mixed' });
            else if (label === '最高单日获得') pieHtml = buildKpiTipPieHtml(dists.maxEarnedDay, { centerTitle: '当日获得', tone: 'earn' });
            else if (label === '最高单日消费') pieHtml = buildKpiTipPieHtml(dists.maxSpentDay, { centerTitle: '当日消费', tone: 'spend' });
            else if (label === '最大单日变动') pieHtml = buildKpiTipPieHtml(dists.maxNetDay, { centerTitle: '当日流动', tone: 'mixed' });
        }
        // 极值格（有确切日期）→ 挂 data-date，并在气泡底部加「长按 3 秒打开当日详情」提示 + 进度条
        const dateStr = (dateMap && dateMap[label]) || '';
        if (dateStr) cell.setAttribute('data-date', dateStr);
        const hintHtml = dateStr
            ? `<div class="heatmap-tooltip-hint">长按 3 秒打开当日详情</div><div class="heatmap-tooltip-progress"></div>`
            : '';
        // 无饼图格子：标题 / 数值 / 变动 / 上下文 四行
        const textHtml = `<div class="heatmap-tooltip-date">${escapeHtml(label)}</div>` +
            `<div class="heatmap-tooltip-net ${tone}">${escapeHtml(valueText)}</div>` +
            changeLine +
            (contextText ? `<div class="heatmap-tooltip-stats" style="margin-top:6px;opacity:0.7">${escapeHtml(contextText)}</div>` : '');
        // [v9.39.1] 有饼图的格子：**删除饼图上方所有内容**，气泡只剩「左上角标题 + 饼图」
        //   （饼心已写"总获得 / 当日获得 / 流动总量…"，标题与合计信息不丢）
        const tip = pieHtml
            ? `<div class="kpi-tip-title">详情</div>` + pieHtml + hintHtml
            : textHtml + hintHtml;
        cell.setAttribute('data-tooltip', encodeURIComponent(tip));

        // —— 点按：开/关 ——
        cell.addEventListener('click', (e) => {
            if (Date.now() - kpiTipJustLongPressedAt < 600) return; // 长按后浏览器补发的 click 不处理
            e.stopPropagation();
            if (kpiTipActiveCell === cell) hideKpiCellTooltip();
            else showKpiCellTooltip(cell);
        });
        // —— 长按（250ms）→ 激活后可按住在格子上滑动逐格浏览 ——
        cell.addEventListener('pointerdown', (e) => startKpiTipPress(e, cell));
    });
}

function updateInteractiveAnalysisModule(aggregatedData, filteredTransactions) {
    const pieContainer = document.getElementById('pieChartContainerWrapper');
    pieContainer.className = reportState.analysisView === 'task' ? 'task-view-active' : 'category-view-active';
    renderPieCharts(aggregatedData, filteredTransactions);
}
function setInsightSubViewIndex(index) { reportState.insightSubViewIndex = index; }

function showCategoryDetail(categoryName, typeKey = 'earn', fromPie = false) {
    const modal = document.getElementById('categoryDetailModal');
    const title = document.getElementById('categoryDetailModalTitle');
    const content = document.getElementById('categoryDetailContent');
    if (!modal || !title || !content) return;
    
    // 长按饼图进入时添加展开动画（只在关闭弹窗时移除，避免触发二次动画）
    if (fromPie) {
        modal.classList.add('from-pie');
    }

    const periodLabelMap = { '7d': '7天内', '30d': '30天内', 'all': '全部' };
    const typeLabel = typeKey === 'earn' ? '获得' : '消费';
    const periodLabel = periodLabelMap[reportState.analysisPeriod] || '全部';

    const source = (cachedAnalysisFilteredTransactions && cachedAnalysisFilteredTransactions.length > 0)
        ? cachedAnalysisFilteredTransactions
        : getFilteredTransactions(reportState.analysisPeriod);

    const taskMap = new Map();
    source.forEach(t => {
        // [v5.10.0] 支持系统分类的自定义分类
        let category, taskName;
        if (t.isSystem) {
            category = getTransactionCategory(t); // 使用统一的分类获取函数
            // [v7.16.1] 去除任务名前的表情图标
            const rawName = t.taskName || '屏幕时间';
            taskName = rawName.replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\s*/u, '');
        } else {
            const task = tasks.find(tsk => tsk.id === t.taskId);
            category = getTransactionCategory(t);
            taskName = t.taskName || task?.name || '已删除任务';
        }
        if (category !== categoryName) return;
        const isEarn = t.type ? t.type === 'earn' : t.amount > 0;
        if (typeKey === 'earn' && !isEarn) return;
        if (typeKey === 'spend' && isEarn) return;
        const amount = Math.abs(t.amount);
        taskMap.set(taskName, (taskMap.get(taskName) || 0) + amount);
    });

    const tasksArr = Array.from(taskMap.entries()).map(([name, value]) => ({ name, value }))
        .sort((a, b) => b.value - a.value);
    const total = tasksArr.reduce((sum, item) => sum + item.value, 0);
    const maxVal = tasksArr.length > 0 ? tasksArr[0].value : 1;

    title.textContent = `${periodLabel} · ${categoryName} · 详情`;

    if (total === 0) {
        content.innerHTML = `<div class="empty-message">此周期该分类暂无${typeLabel}记录</div>`;
        modal.classList.add('show');
        return;
    }

    const colors = generateCategoryTaskColors(getCategoryColorSafe(categoryName), tasksArr.length);
    const slices = [];
    let accum = 0;
    tasksArr.forEach((item, idx) => {
        const percent = (item.value / total) * 100;
        slices.push({
            name: item.name,
            value: item.value,
            percent,
            start: accum,
            end: accum + percent,
            color: colors[idx] || '#7c4dff'
        });
        accum += percent;
    });
    const conicGradient = `conic-gradient(from 0deg, ${slices.map(s => `${s.color} ${s.start}% ${s.end}%`).join(', ')})`;
    const totalMinutes = Math.max(0, Math.round(total / 60));
    const totalHoursPart = Math.floor(totalMinutes / 60);
    const totalMinutesPart = totalMinutes % 60;
    const centerLine1 = `总${typeLabel}`;
    const centerLine2 = `${totalHoursPart}小时`;
    const centerLine3 = `${totalMinutesPart}分钟`;

    const listHtml = slices.map((s, idx) => {
        const percentText = `${s.percent.toFixed(0)}%`;
        const barPercent = maxVal > 0 ? Math.max(6, (s.value / maxVal) * 100) : 0; // 保持最短条可见
        return `<div class="leaderboard-item category-detail-item" title="${escapeHtml(s.name)}" style="gap: 10px; margin-bottom: 6px;">
                    <div class="leaderboard-label"><span class="color-dot" style="background:${s.color}"></span>${escapeHtml(s.name)}</div>
                    <div class="leaderboard-bar-wrapper" style="background: var(--border-color); height: 18px; border-radius: 4px;">
                        <div class="leaderboard-bar" style="width: ${barPercent}%; background-color: ${s.color}; height: 18px; border-radius: 4px;"></div>
                        <span class="leaderboard-bar-value">${formatTime(s.value)} · ${percentText}</span>
                    </div>
                </div>`;
    }).join('');

    content.innerHTML = `
        <div class="category-detail-summary" style="padding: 4px 4px 6px; border-bottom: 1px solid var(--border-color); margin-bottom: 6px;">
            <span class="category-detail-meta">${typeLabel}时长：${formatTime(total)}</span>
        </div>
        <div class="category-detail-list">${listHtml}</div>
    `;
    modal.classList.add('show');
}

// 分类视图中“其他”分类的详情（列出被合并的分类）
function showOtherCategoriesDetail(otherCategories, typeKey = 'earn', fromPie = false) {
    const modal = document.getElementById('categoryDetailModal');
    const title = document.getElementById('categoryDetailModalTitle');
    const content = document.getElementById('categoryDetailContent');
    if (!modal || !title || !content || !otherCategories || otherCategories.length === 0) return;
    
    // 长按饼图进入时添加展开动画（只在关闭弹窗时移除，避免触发二次动画）
    if (fromPie) {
        modal.classList.add('from-pie');
    }

    const periodLabelMap = { '7d': '7天内', '30d': '30天内', 'all': '全部' };
    const typeLabel = typeKey === 'earn' ? '获得' : '消费';
    const periodLabel = periodLabelMap[reportState.analysisPeriod] || '全部';

    // 确保按数值排序
    const sorted = [...otherCategories].sort((a, b) => (b.value || 0) - (a.value || 0));
    const total = sorted.reduce((sum, c) => sum + (c.value || 0), 0);
    const maxVal = sorted.length > 0 ? (sorted[0].value || 1) : 1;

    title.textContent = `${periodLabel} · 其他分类 · 详情`;

    if (total === 0) {
        content.innerHTML = `<div class="empty-message">此周期其他分类暂无${typeLabel}记录</div>`;
        modal.classList.add('show');
        return;
    }

    const listHtml = sorted.map((cat, idx) => {
        const percent = total > 0 ? (cat.value / total) * 100 : 0;
        const percentText = `${percent.toFixed(0)}%`;
        const barPercent = maxVal > 0 ? Math.max(6, (cat.value / maxVal) * 100) : 0;
        const color = cat.color || getCategoryColorSafe(cat.name);
        const encodedName = encodeURIComponent(cat.name);
        return `<div class="leaderboard-item category-detail-item other-category-row" data-cat-name="${encodedName}" style="gap: 10px; margin-bottom: 6px; cursor: pointer;">
                    <div class="leaderboard-label"><span class="color-dot" style="background:${color}"></span>${escapeHtml(cat.name)}</div>
                    <div class="leaderboard-bar-wrapper" style="background: var(--border-color); height: 18px; border-radius: 4px;">
                        <div class="leaderboard-bar" style="width: ${barPercent}%; background-color: ${color}; height: 18px; border-radius: 4px;"></div>
                        <span class="leaderboard-bar-value">${formatTime(cat.value)} · ${percentText}</span>
                    </div>
                </div>`;
    }).join('');

    content.innerHTML = `
        <div class="category-detail-summary" style="padding: 4px 4px 6px; border-bottom: 1px solid var(--border-color); margin-bottom: 6px;">
            <span class="category-detail-meta">${typeLabel}时长：${formatTime(total)}</span>
        </div>
        <div class="category-detail-list">${listHtml}</div>
    `;

    // 行点击可跳转到具体分类详情
    content.querySelectorAll('.other-category-row').forEach(row => {
        const encodedName = row.dataset.catName;
        if (!encodedName) return;
        const catName = decodeURIComponent(encodedName);
        row.addEventListener('click', () => showCategoryDetail(catName, typeKey));
    });

    modal.classList.add('show');
}

// [v5.1.0] 显示"其他"任务详情弹窗（任务视图）
function showOtherTasksDetail(otherTasks, typeKey = 'earn', fromPie = false) {
    const modal = document.getElementById('categoryDetailModal');
    const title = document.getElementById('categoryDetailModalTitle');
    const content = document.getElementById('categoryDetailContent');
    if (!modal || !title || !content || !otherTasks || otherTasks.length === 0) return;
    
    // 长按饼图进入时添加展开动画（只在关闭弹窗时移除，避免触发二次动画）
    if (fromPie) {
        modal.classList.add('from-pie');
    }

    const periodLabelMap = { '7d': '7天内', '30d': '30天内', 'all': '全部' };
    const typeLabel = typeKey === 'earn' ? '获得' : '消费';
    const periodLabel = periodLabelMap[reportState.analysisPeriod] || '全部';

    const total = otherTasks.reduce((sum, t) => sum + t.value, 0);
    const maxVal = otherTasks.length > 0 ? otherTasks[0].value : 1;

    title.textContent = `${periodLabel} · 其他任务 · 详情`;

    // [v5.1.0] 10级渐变色覆盖所有任务
    const earnGradient10 = ['#2E7D32', '#388E3C', '#43A047', '#4CAF50', '#66BB6A', '#81C784', '#A5D6A7', '#C8E6C9', '#E8F5E9', '#F1F8E9'];
    const spendGradient10 = ['#C62828', '#D32F2F', '#E53935', '#F44336', '#EF5350', '#E57373', '#EF9A9A', '#FFCDD2', '#FFEBEE', '#FFF3E0'];
    const colorPalette = typeKey === 'earn' ? earnGradient10 : spendGradient10;
    
    const listHtml = otherTasks.map((t, idx) => {
        const percent = total > 0 ? (t.value / total) * 100 : 0;
        const percentText = `${percent.toFixed(0)}%`;
        const barPercent = maxVal > 0 ? Math.max(6, (t.value / maxVal) * 100) : 0;
        const color = idx < colorPalette.length ? colorPalette[idx] : OTHER_COLOR;
        return `<div class="leaderboard-item category-detail-item" title="${escapeHtml(t.name)}" style="gap: 10px; margin-bottom: 6px; cursor: pointer;" onclick="showTaskHistory('${t.taskId}')">
                    <div class="leaderboard-label"><span class="color-dot" style="background:${color}"></span>${escapeHtml(t.name)}</div>
                    <div class="leaderboard-bar-wrapper" style="background: var(--border-color); height: 18px; border-radius: 4px;">
                        <div class="leaderboard-bar" style="width: ${barPercent}%; background-color: ${color}; height: 18px; border-radius: 4px;"></div>
                        <span class="leaderboard-bar-value">${formatTime(t.value)} · ${percentText}</span>
                    </div>
                </div>`;
    }).join('');

    content.innerHTML = `
        <div class="category-detail-summary" style="padding: 4px 4px 6px; border-bottom: 1px solid var(--border-color); margin-bottom: 6px;">
            <span class="category-detail-meta">${typeLabel}时长：${formatTime(total)}</span>
        </div>
        <div class="category-detail-list">${listHtml}</div>
    `;
    modal.classList.add('show');
}

// [v4.5.2] FIX: Removed setTimeout and added rAF + cAF
function renderPieCharts(data, filteredTransactions) {
    const container = document.getElementById('pieChartContainerWrapper');
    const earnData = data.filter(d => d.earned > 0).sort((a, b) => b.earned - a.earned);
    const spendData = data.filter(d => d.spent > 0).sort((a, b) => b.spent - a.spent);
    const createPieChartHTML = (type) => `<div class="pie-chart-wrapper" id="pieWrapper-${type}"></div>`;

    const buildCategoryTaskBreakdown = () => {
        if (!filteredTransactions || reportState.chartAnalysisView !== 'category') return null;
        const breakdown = new Map();
        filteredTransactions.forEach(t => {
            // [v5.2.0] 支持系统交易的分类细分
            // [v5.10.0] 修复：使用 getTransactionCategory 获取自定义分类
            let categoryName, taskName;
            if (t.isSystem) {
                categoryName = getTransactionCategory(t);
                // [v7.16.1] 去除任务名前的表情图标
                const rawName = t.taskName || '系统任务';
                taskName = rawName.replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\s*/u, '');
            } else {
                const task = tasks.find(tsk => tsk.id === t.taskId);
                categoryName = getTransactionCategory(t);
                if (!categoryName) return;
                taskName = t.taskName || task?.name || '已删除任务';
            }
            const isEarn = t.type ? t.type === 'earn' : t.amount > 0;
            const typeKey = isEarn ? 'earn' : 'spend';
            if (!breakdown.has(categoryName)) breakdown.set(categoryName, { earn: new Map(), spend: new Map() });
            const typeMap = breakdown.get(categoryName)[typeKey];
            typeMap.set(taskName, (typeMap.get(taskName) || 0) + Math.abs(t.amount));
        });
        const result = new Map();
        breakdown.forEach((value, categoryName) => {
            const earnArr = Array.from(value.earn.entries()).map(([name, val]) => ({ name, value: val })).sort((a, b) => b.value - a.value);
            const spendArr = Array.from(value.spend.entries()).map(([name, val]) => ({ name, value: val })).sort((a, b) => b.value - a.value);
            result.set(categoryName, { earn: earnArr, spend: spendArr });
        });
        return result;
    };

    const categoryTaskBreakdown = buildCategoryTaskBreakdown();
    
    // [v9.32.1] 取消宽屏双饼图并排，统一 swiper（新宽屏模式改为卡片两两组合）
    const wide = false;

    // 1. 同步清空 DOM
    container.innerHTML = wide
        ? `<div class="dual-chart-row"><div class="dual-chart-col">${createPieChartHTML('earn')}</div><div class="dual-chart-col">${createPieChartHTML('spend')}</div></div>`
        : `<div class="swiper-container" id="pieSwiperContainer"><div class="swiper-wrapper"><div class="swiper-slide">${createPieChartHTML('earn')}</div><div class="swiper-slide">${createPieChartHTML('spend')}</div></div></div><div class="swiper-pagination" id="pieSwiperPagination"></div>`;
    
    // 2. 同步强制回流
    container.getBoundingClientRect(); 

    // 3. (cAF 防护) 取消上一个待处理的帧
    if (pendingPieRender) {
        cancelAnimationFrame(pendingPieRender);
    }

    // 4. (rAF 优化) 请求下一帧绘制
    pendingPieRender = requestAnimationFrame(() => {
        renderSinglePie('earn', earnData, reportState.chartAnalysisView, categoryTaskBreakdown);
        renderSinglePie('spend', spendData, reportState.chartAnalysisView, categoryTaskBreakdown); 
        if (!wide) {
        setupSwiper('pieSwiperContainer', 'pieSwiperPagination', (index) => { 
            setInsightSubViewIndex(index); 
            // [v6.0.0] 切换饼图时更新时间概览卡片
            if (cachedAnalysisFilteredTransactions.length > 0 && cachedAnalysisAggregatedData.length > 0) {
                renderKpiCards(cachedAnalysisFilteredTransactions, cachedAnalysisAggregatedData, index);
            }
            // [v6.0.0] 切换饼图只保存本地，不触发云同步（避免同步回调导致二次刷新）
            try {
                // [v9.2.0] 改造 B: collapsedCategories 已独立存到 localStorage['collapsedCategories']，不再写入 timeBankData
                localStorage.setItem('timeBankData', JSON.stringify({
                    version: APP_VERSION, currentBalance, tasks, transactions,
                    categoryColors: [...categoryColors],
                    runningTasks: [...runningTasks], dailyChanges, notificationSettings, reportState,
                    deletedTaskCategoryMap
                }));
            } catch(e) {}
        }); 
        }
        initPieTooltips(); // [v5.1.0] 饼图长按弹窗
        pendingPieRender = null; // 完成后重置
    });
}

function renderSinglePie(type, sourceData, view, categoryTaskBreakdown) {
    const wrapper = document.getElementById(`pieWrapper-${type}`);
    if (!wrapper) return;
    const valueKey = type === 'earn' ? 'earned' : 'spent';
    const totalValue = sourceData.reduce((sum, item) => sum + item[valueKey], 0);
    if (totalValue === 0) { wrapper.innerHTML = `<div class="empty-message" style="padding: 20px 0; color: var(--text-color-light);">无${type === 'earn' ? '获得' : '消费'}数据</div>`; return; }
    let processedData = []; let otherValue = 0; let otherTasks = []; let otherCategories = []; const topN = view === 'task' ? 5 : 4; 
    // [v7.9.7] 系统任务名称列表（用于饼图识别，兼容历史数据）
    // [v9.29.3] 加入任务视图简称形式（数据源头已转简称）
    const systemTaskNames = ['屏幕时间管理', '屏幕时间', '睡眠时间管理', '睡眠时间', '小睡', '😴 睡眠时间管理', '💤 小睡'];
    sourceData.forEach((item, index) => {
        if (index < topN) {
            // 任务视图时查找taskId
            let taskId = null;
            let isSystem = false;
            if (view === 'task' && item.name !== '其他') {
                const task = tasks.find(t => t.name === item.name);
                if (task) {
                    taskId = task.id;
                } else if (systemTaskNames.includes(item.name)) {
                    isSystem = true; // [v7.9.6] 标记为系统任务
                }
            }
            processedData.push({ name: item.name, value: item[valueKey], taskId, isSystem, category: item.category || null });
        } else {
            otherValue += item[valueKey];
            // 任务视图时保存第6-15名任务详情
            if (view === 'task' && index < 15) {
                const task = tasks.find(t => t.name === item.name);
                otherTasks.push({ name: item.name, value: item[valueKey], taskId: task?.id || null });
            }
            // 分类视图：记录被合并的其他分类以便展示详情
            if (view === 'category') {
                otherCategories.push({ name: item.name, value: item[valueKey], color: getCategoryColorSafe(item.name) });
            }
        }
    });
    if (otherValue > 0) processedData.push({ name: '其他', value: otherValue, taskId: null, otherTasks, otherCategories });
    const isCategoryView = view === 'category';
    // [v6.0.0] 任务视图使用分类颜色+递减色阶；"其他"使用与饼图类型协调的颜色
    // [v7.2.2] 传递 type 参数以支持系统任务的动态分类
    const taskColorMap = !isCategoryView ? buildTaskViewColorMap(processedData, type) : null;
    const otherColor = type === 'earn' ? OTHER_EARN_COLOR : OTHER_SPEND_COLOR;
    let currentAngle = 0;
    const gradientParts = processedData.map((item, index) => { const percent = (item.value / totalValue) * 100; let color; if (item.name === '其他') { color = otherColor; } else if (!isCategoryView) { color = taskColorMap.get(item.name) || otherColor; } else { color = getCategoryColorSafe(item.name); } item.color = color; const startAngle = currentAngle; const endAngle = currentAngle + percent; currentAngle = endAngle; return `${color} ${startAngle}% ${endAngle}%`; });
    const conicGradient = `conic-gradient(from 0deg, ${gradientParts.join(', ')})`;
    // [v9.29.3] 图例已删除：任务名直接标注在扇区上
    const slices = []; let accum = 0;
    processedData.forEach(item => {
        const percent = (item.value / totalValue) * 100;
        const taskBreakdown = isCategoryView && categoryTaskBreakdown ? (type === 'earn' ? categoryTaskBreakdown.get(item.name)?.earn : categoryTaskBreakdown.get(item.name)?.spend) : null;
        slices.push({ name: item.name, value: item.value, percent, start: accum, end: accum + percent, tasks: taskBreakdown || [], typeKey: type, taskId: item.taskId || null, isSystem: item.isSystem || false, otherTasks: item.otherTasks || [], otherCategories: item.otherCategories || [], color: item.color });
        accum += percent;
    });
    const totalMinutes = Math.max(0, Math.round(totalValue / 60));
    const totalHoursPart = Math.floor(totalMinutes / 60);
    const totalMinutesPart = totalMinutes % 60;
    const centerLine1 = `总${type === 'earn' ? '获得' : '消费'}`;
    const centerLine2 = `${totalHoursPart}小时`;
    const centerLine3 = `${totalMinutesPart}分钟`;
    wrapper.innerHTML = `<div class="pie-chart-container" data-pie-meta="${encodeURIComponent(JSON.stringify({ typeLabel: type === 'earn' ? '获得' : '消费', typeKey: type, totalValue, view, slices }))}"><div class="pie-chart" style="background: ${conicGradient};"></div><div class="pie-slice-labels"></div><div class="pie-chart-center"><div class="pie-center-title">${centerLine1}</div><div class="pie-center-value">${centerLine2}</div><div class="pie-center-value">${centerLine3}</div></div></div>`;
    const labelsContainer = wrapper.querySelector('.pie-slice-labels'); const pieContainer = wrapper.querySelector('.pie-chart-container'); if (!pieContainer || !labelsContainer) return;
    // [v5.4.0] 生成底层 SVG 高亮层（预渲染 base 和 expanded 两套路径）
    // [v9.38.4] 已抽为公共函数 buildPieHighlightSVG（app-2.js），与每日详情饼图共用同一套渲染
    pieContainer.insertAdjacentHTML('afterbegin', buildPieHighlightSVG(slices, 180, 10));
    const centerX = pieContainer.offsetWidth / 2; const centerY = pieContainer.offsetHeight / 2; startAngle = -Math.PI / 2;
    processedData.forEach(item => {
        const percent = item.value / totalValue;
        const sliceAngle = 2 * Math.PI * percent;
        const midAngle = startAngle + sliceAngle / 2;
        const labelRadiusFactor = 0.725;
        const labelX = centerX + (centerX * labelRadiusFactor) * Math.cos(midAngle);
        const labelY = centerY + (centerY * labelRadiusFactor) * Math.sin(midAngle);
        const labelEl = document.createElement('div');
        labelEl.className = 'pie-slice-label';
        const percentText = `${(percent * 100).toFixed(0)}%`;
        if (isCategoryView) {
            // 低于5%也显示名称和占比，但不显示时长
            if (percent < 0.05) {
                labelEl.innerHTML = `${item.name}<br>${percentText}`;
            } else {
                labelEl.innerHTML = `${item.name}<br><span class="time-value">${formatTimeForPie(item.value)}</span><br>${percentText}`;
            }
        } else {
            // 任务视图：[v9.29.3] 图例已隐藏，任务名直接标注在扇区上
            // 系统任务使用简称（屏幕时间管理→屏幕时间，睡眠时间管理→睡眠时间），其余超长截断
            const taskViewAbbrev = { '屏幕时间管理': '屏幕时间', '睡眠时间管理': '睡眠时间', '😴 睡眠时间管理': '睡眠时间' };
            const baseName = taskViewAbbrev[item.name] || item.name;
            const shortName = baseName.length > 6 ? baseName.slice(0, 6) + '…' : baseName;
            if (percent < 0.05) {
                labelEl.innerHTML = `${shortName}<br>${percentText}`;
            } else {
                labelEl.innerHTML = `${shortName}<br><span class="time-value">${formatTime(item.value)}</span><br>${percentText}`;
            }
        }
        labelEl.style.left = `${labelX}px`;
        labelEl.style.top = `${labelY}px`;
        labelsContainer.appendChild(labelEl);
        startAngle += sliceAngle;
    });
}

function updateTrendChart() {
    const container = document.getElementById('trendChartContainerWrapper'); 
    const filtersHTML = `<div class="analysis-filters"> <div> <div class="analysis-view-switcher report-filters"> <button class="${reportState.trendView === 'category' ? 'active' : ''}" onclick="setTrendView('category')">分类</button> <button class="${reportState.trendView === 'task' ? 'active' : ''}" onclick="setTrendView('task')">任务</button> </div> </div> <div class="report-filters"> <button class="${reportState.trendPeriod === '7d' ? 'active' : ''}" onclick="setTrendPeriod('7d')">7天内</button> <button class="${reportState.trendPeriod === '30d' ? 'active' : ''}" onclick="setTrendPeriod('30d')">30天内</button> </div> </div>`; 
    // [v9.32.1] 取消宽屏双走势图并排，统一 swiper（新宽屏模式改为卡片两两组合）
    const wide = false;
    const chartsHTML = wide
        ? `<div class="dual-chart-row"><div class="dual-chart-col" id="trendEarnSlot"></div><div class="dual-chart-col" id="trendSpendSlot"></div></div>`
        : `<div class="swiper-container" id="trendSwiperContainer"><div class="swiper-wrapper" id="trendSwiperWrapper"></div></div><div class="swiper-pagination" id="trendSwiperPagination"></div>`;
    container.innerHTML = filtersHTML + chartsHTML; 
    const filteredTransactions = getFilteredTransactions(reportState.trendPeriod); 
    const { aggregatedData, trendData } = processDashboardData(filteredTransactions, reportState.trendView, reportState.trendPeriod); 
    const earnChartHTML = createSingleTrendChartHTML('earned', trendData, aggregatedData); 
    const spendChartHTML = createSingleTrendChartHTML('spent', trendData, aggregatedData); 
    if (wide) {
        document.getElementById('trendEarnSlot').innerHTML = earnChartHTML;
        document.getElementById('trendSpendSlot').innerHTML = spendChartHTML;
    } else {
        document.getElementById('trendSwiperWrapper').innerHTML = `<div class="swiper-slide">${earnChartHTML}</div><div class="swiper-slide">${spendChartHTML}</div>`; 
        setupSwiper('trendSwiperContainer', 'trendSwiperPagination');
    }
    initTrendTooltips();
}
function createSingleTrendChartHTML(type, trendData, allAggregatedData) {
    const valueKey = type;
    const title = valueKey === 'earned' ? '获得时间趋势' : '消费时间趋势';
    const daysCount = reportState.trendPeriod === '30d' ? 30 : 7;
    const fullDates = [];
    const today = new Date();
    for (let i = daysCount - 1; i >= 0; i--) {
const d = new Date(today);
d.setDate(today.getDate() - i);
fullDates.push(getLocalDateString(d));
    }

    const isTaskView = reportState.trendView === 'task';
    // 分类视图：显示全部分类；任务视图：显示前5个
    const topN = isTaskView ? 5 : 999;
    const topItemsData = allAggregatedData
.filter(d => d[valueKey] > 0)
.sort((a, b) => b[valueKey] - a[valueKey])
.slice(0, topN);
    const topItems = new Set(topItemsData.map(d => d.name));
    // [v6.0.0] 任务视图使用分类颜色+递减色阶；“其他”使用与图表类型协调的颜色
    const trendTypeKey = type === 'earned' ? 'earn' : 'spend';
    const colorMap = isTaskView ? buildTaskViewColorMap(topItemsData, trendTypeKey) : null;
    const otherColor = type === 'earned' ? OTHER_EARN_COLOR : OTHER_SPEND_COLOR;
    const maxDailyTotal = Math.max(
1,
...fullDates.map(date => {
    if (!trendData[date] || !trendData[date][type]) return 0;
    return Object.values(trendData[date][type]).reduce((sum, val) => sum + val, 0);
})
    );

    const daysHTML = fullDates
.map((date, index) => {
    const dayData = trendData[date] && trendData[date][type] ? trendData[date][type] : {};
    let dailyTotal = 0;
    let othersValue = 0;
    const segments = [];
    const tooltipEntries = {};

    for (const name in dayData) {
        const value = dayData[name];
        dailyTotal += value;
        tooltipEntries[name] = value;
        if (topItems.has(name)) {
            segments.push({ name, value });
        } else {
            othersValue += value;
        }
    }

    if (othersValue > 0) {
        segments.push({ name: '其他', value: othersValue });
        tooltipEntries['其他'] = othersValue;
    }

    const tooltipRowsHtml =
        dailyTotal > 0
            ? Object.entries(tooltipEntries)
                  .sort((a, b) => b[1] - a[1])
                  .map(
                      ([name, value]) =>
                          `<div class="trend-tooltip-row"><span>${escapeHtml(name)}</span><span>${formatTime(value)}</span></div>`
                  )
                  .join('')
            : '';

    const tooltipHtml =
        dailyTotal > 0
            ? `<span class="trend-tooltip-title">${date}</span><div class="trend-tooltip-list">${tooltipRowsHtml}</div><div class="trend-tooltip-total">总计: ${formatTime(dailyTotal)}</div><div class="trend-tooltip-hint">长按 3 秒查看详情</div><div class="trend-tooltip-progress"></div>`
            : '';

    const tooltipAttr = dailyTotal > 0 ? `data-tooltip="${encodeURIComponent(tooltipHtml)}"` : '';

    const segmentsHTML = segments
        .sort((a, b) => b.value - a.value)
        .map(item => {
            const height = dailyTotal > 0 ? (item.value / dailyTotal) * 100 : 0;
            let color;
            if (item.name === '其他') {
                color = otherColor;
            } else if (isTaskView) {
                color = colorMap.get(item.name);
            } else {
                color = getCategoryColorSafe(item.name);
            }
            return `<div class="trend-segment" style="height: ${height}%; background-color: ${color || '#ccc'}"></div>`;
        })
        .join('');

    const totalHeight = maxDailyTotal > 0 ? (dailyTotal / maxDailyTotal) * 100 : 0;
    const showLabel = daysCount <= 10 || index % 2 === 0;
    const dateLabel = showLabel ? new Date(date).getDate() : '';
    const interactionStyle = dailyTotal > 0 ? 'cursor: pointer;' : 'pointer-events: none;';

    return `<div> <div class="trend-day" data-date="${date}" style="height: 150px; ${interactionStyle}" ${tooltipAttr}> <div class="trend-total-bar" style="height:${totalHeight}%; width: 100%; display: flex; flex-direction: column; justify-content: flex-end; border-radius: 4px; overflow: hidden; background-color: rgba(0,0,0,0.05);"> ${segmentsHTML} </div> </div> <div class="trend-date-label">${dateLabel}</div> </div>`;
})
.join('');

    const legendItems = [...topItemsData];
    // 任务视图：显示"其他"图例；分类视图：已显示全部，无需"其他"
    if (isTaskView && allAggregatedData.filter(d => d[valueKey] > 0).length > topN) legendItems.push({ name: '其他' });

    const legendHTML = legendItems
.map((item, index) => {
    let color;
    if (item.name === '其他') {
        color = otherColor;
    } else if (isTaskView) {
        color = colorMap.get(item.name) || otherColor;
    } else {
        color = getCategoryColorSafe(item.name);
    }
    return `<div class="legend-item"> <div class="legend-color-box" style="background-color:${color || '#ccc'};"></div> <div class="legend-label">${item.name}</div> </div>`;
})
.join('');

    const gridGap = daysCount > 10 ? '1px' : '8px';
    const gridStyle = `display: grid; grid-template-columns: repeat(${daysCount}, minmax(0, 1fr)); gap: ${gridGap};`;

    return `<div class="chart-container"><div class="chart-title">${title}</div><div class="trend-chart" style="${gridStyle}">${daysHTML}</div><div class="chart-legend">${legendHTML}</div></div>`;
}

let trendTooltipLongPressTimer = null;
let trendTooltipGlobalListenersBound = false;
// ====== ⭐ CRITICAL: 走势分析防误触机制 - 修改前请仔细检查 ======
// 1. TREND_SWIPE_THRESHOLD: 滑动阈值(15px)，超过则取消长按
// 2. setPointerCapture: 长按激活后接管指针事件防止滚动
// 3. evt.preventDefault/stopPropagation: 长按状态下阻止默认行为
// 4. pointermove { passive: false, capture: true }: 确保能阻断事件
// 5. trendTooltipLongPressCooldown: 防止pointerup后touchend误触发滑动
// =============================================================
let trendTooltipPointerId = null;
let trendTooltipLongPressActive = false;
let trendTooltipLongPressCooldown = false; // [v5.3.0] 防止touchend误触发滑动
let trendTooltipActiveBar = null;
let trendTooltipMoveHandler = null;
let trendTooltipEndHandler = null;
let trendTooltipStartX = 0;
let trendTooltipStartY = 0;
let trendTooltipAutoOpenTimer = null; // 3秒自动打开详情
const TREND_SWIPE_THRESHOLD = 15; // pixels to cancel long-press and allow swipe

function hideTrendTooltip() {
    const tooltipEl = document.getElementById('trendTooltip');
    if (!tooltipEl) return;
    // [v9.7.2] 未显示时跳过 DOM 操作，避免每帧 scroll 开销
    if (!tooltipEl.classList.contains('show')) return;
    tooltipEl.classList.remove('show', 'moving');
    const progressBar = tooltipEl.querySelector('.trend-tooltip-progress');
    if (progressBar) {
progressBar.classList.remove('animating');
progressBar.style.width = '0%';
    }
    // 清理节流和RAF
    clearTimeout(trendTooltipContentUpdateTimer);
    clearTimeout(trendTooltipAutoOpenTimer);
    if (trendTooltipRAFId) cancelAnimationFrame(trendTooltipRAFId);
    if (trendTooltipMoveRAFId) cancelAnimationFrame(trendTooltipMoveRAFId);
    trendTooltipLastTarget = null;
    trendTooltipPos = null;
    trendTooltipTargetPos = null;
    tooltipEl.style.minHeight = '';
}

function clearTrendActiveBar() {
    document.querySelectorAll('.trend-day.active').forEach(el => el.classList.remove('active'));
    trendTooltipActiveBar = null;
}

function calcTrendTooltipPosition(target, tooltipEl) {
    const rect = target.getBoundingClientRect();
    const barEl = target.querySelector('.trend-total-bar');
    const barRect = barEl ? barEl.getBoundingClientRect() : rect;
    const tooltipRect = tooltipEl.getBoundingClientRect();
    const margin = 8;
    let left = rect.left + rect.width / 2 - tooltipRect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - tooltipRect.width - margin));
    // [v7.11.4] 统一定位在实际彩色柱子上方固定距离
    let top = barRect.top - tooltipRect.height - 10;
    if (top < margin) {
top = barRect.bottom + 10;
    }
    return { left, top };
}

function applyTrendTooltipPosition(pos, tooltipEl) {
    tooltipEl.style.left = `${pos.left}px`;
    tooltipEl.style.top = `${pos.top}px`;
}

let trendTooltipPos = null;
let trendTooltipTargetPos = null;
let trendTooltipMoveRAFId = null;

function updateTrendTooltipPosition(target, tooltipEl, immediate = false) {
    // 滑动时直接设置位置，让 CSS transition 处理动画
    const targetPos = calcTrendTooltipPosition(target, tooltipEl);
    trendTooltipPos = { ...targetPos };
    applyTrendTooltipPosition(trendTooltipPos, tooltipEl);
}

// 节流和RAF优化变量
let trendTooltipContentUpdateTimer = null;
let trendTooltipLastTarget = null;
let trendTooltipRAFId = null;

function showTrendTooltip(target, isMoving = false) {
    const tooltipEl = document.getElementById('trendTooltip');
    if (!tooltipEl) return;
    const encoded = target.getAttribute('data-tooltip');
    if (!encoded) return;
    
    const wasShown = tooltipEl.classList.contains('show');
    
    // 如果是滑动切换柱子
    if (isMoving && wasShown) {
tooltipEl.classList.add('moving');
// 锁定高度，减少内容变更导致的跳动
if (!tooltipEl.style.minHeight) {
    tooltipEl.style.minHeight = `${tooltipEl.offsetHeight}px`;
}
// 直接更新位置，CSS transition 处理平滑动画
updateTrendTooltipPosition(target, tooltipEl);

// 内容节流更新（避免闪烁）- 如果目标不同才更新
if (target !== trendTooltipLastTarget) {
    clearTimeout(trendTooltipContentUpdateTimer);
    trendTooltipContentUpdateTimer = setTimeout(() => {
        const contentEl = tooltipEl.querySelector('.trend-tooltip-content');
        if (contentEl) {
            contentEl.classList.add('updating');
            setTimeout(() => {
                contentEl.innerHTML = decodeURIComponent(encoded);
                contentEl.classList.remove('updating');
            }, 40);
        } else {
            tooltipEl.innerHTML = `<div class="trend-tooltip-content">${decodeURIComponent(encoded)}</div>`;
        }
        if (trendTooltipLongPressActive) startTrendAutoOpenTimer(target);
        setTimeout(() => { tooltipEl.style.minHeight = ''; }, 150);
    }, 60);
}
trendTooltipLastTarget = target;
    } else {
// 首次显示：先计算位置，再显示弹窗
tooltipEl.classList.remove('moving', 'show');
tooltipEl.style.minHeight = '';
// 先设置内容（隐藏状态下）
tooltipEl.innerHTML = `<div class="trend-tooltip-content">${decodeURIComponent(encoded)}</div>`;
// 强制布局计算，确保尺寸正确
void tooltipEl.offsetHeight;
// 先设置正确位置（仍然隐藏）
updateTrendTooltipPosition(target, tooltipEl);
// 再触发弹出动画
requestAnimationFrame(() => {
    tooltipEl.classList.add('show');
    if (trendTooltipLongPressActive) startTrendAutoOpenTimer(target);
});
trendTooltipLastTarget = target;
    }
}

function startTrendAutoOpenTimer(target) {
    clearTimeout(trendTooltipAutoOpenTimer);
    const tooltipEl = document.getElementById('trendTooltip');
    const progressBar = tooltipEl ? tooltipEl.querySelector('.trend-tooltip-progress') : null;
    if (progressBar) {
progressBar.classList.remove('animating');
progressBar.style.width = '0%';
requestAnimationFrame(() => {
    progressBar.style.width = '';
    progressBar.classList.add('animating');
});
    }
    trendTooltipAutoOpenTimer = setTimeout(() => {
if (trendTooltipLongPressActive && target) {
    const date = target.getAttribute('data-date');
    if (date) {
        if (typeof Android !== 'undefined' && Android.vibrate) {
            Android.vibrate(20);
        } else if (navigator.vibrate) {
            navigator.vibrate(20);
        }
        hideTrendTooltip();
        clearTrendActiveBar();
        trendTooltipLongPressActive = false;
        if (typeof showDayDetailsWithAnimation === 'function') {
            showDayDetailsWithAnimation(date);
        } else {
            showDayDetails(date);
        }
    }
}
    }, 3250);
}

function bindTrendTooltipGlobalListeners() {
    if (trendTooltipGlobalListenersBound) return;
    window.addEventListener('scroll', hideTrendTooltip, { capture: true, passive: true });
    window.addEventListener('resize', hideTrendTooltip);
    trendTooltipGlobalListenersBound = true;
}

function initTrendTooltips() {
    const tooltipEl = document.getElementById('trendTooltip');
    if (!tooltipEl) return;
    hideTrendTooltip();
    bindTrendTooltipGlobalListeners();

    const bars = document.querySelectorAll('.trend-day[data-tooltip]');
    bars.forEach(bar => {
const showHandler = () => {
    if (trendTooltipLongPressActive) return;
    clearTrendActiveBar();
    // [v7.2.4] 鼠标悬停时添加高亮效果
    bar.classList.add('active');
    trendTooltipActiveBar = bar;
    showTrendTooltip(bar);
};
const hideHandler = () => {
    if (trendTooltipLongPressActive) return;
    hideTrendTooltip();
    clearTrendActiveBar();
};

bar.addEventListener('mouseenter', showHandler);
bar.addEventListener('mouseleave', hideHandler);
bar.addEventListener('focus', showHandler);
bar.addEventListener('blur', hideHandler);
bar.addEventListener('click', (e) => {
    if (trendTooltipLongPressActive || trendTooltipLongPressCooldown) {
        e.stopPropagation();
        return;
    }
    const date = bar.getAttribute('data-date');
    if (date) {
        if (typeof showDayDetailsWithAnimation === 'function') {
            showDayDetailsWithAnimation(date);
        } else {
            showDayDetails(date);
        }
    }
});
bar.addEventListener('pointerdown', e => {
    // [v7.18.4] 演示期间用户交互检测 - 交互开始时停止演示（标记为用户取消）
    if (trendTooltipSlideDemoActive && reportOnboardingActive) {
        stopTrendTooltipDemoByUser();
    }
    if (e.pointerType === 'mouse') return; // 长按仅针对触控/触笔
    clearTimeout(trendTooltipLongPressTimer);
    clearTimeout(trendTooltipAutoOpenTimer);
    trendTooltipPointerId = e.pointerId;
    trendTooltipLongPressActive = false;
    trendTooltipActiveBar = bar;
    trendTooltipStartX = e.clientX;
    trendTooltipStartY = e.clientY;

    const moveHandler = evt => {
        if (evt.pointerId !== trendTooltipPointerId) return;

        // 长按已激活：处理柱子切换
        if (trendTooltipLongPressActive) {
            evt.preventDefault();
            evt.stopPropagation();
            const target = document.elementFromPoint(evt.clientX, evt.clientY);
            const newBar = target ? target.closest('.trend-day[data-tooltip]') : null;
            if (newBar && newBar !== trendTooltipActiveBar) {
                trendTooltipActiveBar = newBar;
                clearTrendActiveBar();
                newBar.classList.add('active');
                showTrendTooltip(newBar, true); // isMoving=true 实现流畅位置过渡
                startTrendAutoOpenTimer(newBar);
            }
        } else {
            // 长按未激活：检测是否为滑动意图
            const dx = Math.abs(evt.clientX - trendTooltipStartX);
            const dy = Math.abs(evt.clientY - trendTooltipStartY);
            if (dx > TREND_SWIPE_THRESHOLD || dy > TREND_SWIPE_THRESHOLD) {
                // 用户意图是滑动，取消长按
                clearTimeout(trendTooltipLongPressTimer);
                trendTooltipPointerId = null;
                trendTooltipActiveBar = null;
                window.removeEventListener('pointermove', trendTooltipMoveHandler, true);
                window.removeEventListener('pointerup', trendTooltipEndHandler, true);
                window.removeEventListener('pointercancel', trendTooltipEndHandler, true);
                trendTooltipMoveHandler = null;
                trendTooltipEndHandler = null;
            }
        }
    };

    const endHandler = evt => {
        if (trendTooltipPointerId !== null && evt.pointerId !== trendTooltipPointerId) return;
        clearTimeout(trendTooltipLongPressTimer);
        // [v5.3.0] 设置 cooldown 防止 touchend 误触发滑动切换
        const wasLongPressActive = trendTooltipLongPressActive;
        if (wasLongPressActive) {
            trendTooltipLongPressCooldown = true;
            setTimeout(() => { trendTooltipLongPressCooldown = false; }, 100);
        }
        if (trendTooltipLongPressActive && trendTooltipActiveBar) {
            // 释放 pointer capture
            try { trendTooltipActiveBar.releasePointerCapture(evt.pointerId); } catch(e) {}
        }
        trendTooltipPointerId = null;
        trendTooltipLongPressActive = false;
        trendTooltipActiveBar = null;
        hideTrendTooltip();
        clearTrendActiveBar();
        window.removeEventListener('pointermove', trendTooltipMoveHandler, true);
        window.removeEventListener('pointerup', trendTooltipEndHandler, true);
        window.removeEventListener('pointercancel', trendTooltipEndHandler, true);
        trendTooltipMoveHandler = null;
        trendTooltipEndHandler = null;
        // [v7.18.4] 用户交互结束后，如果演示被取消则进入下一步
        if (trendTooltipDemoCancelledByUser && reportOnboardingActive) {
            trendTooltipDemoCancelledByUser = false;
            setTimeout(() => nextReportOnboardingStep(), 300);
        }
    };

    trendTooltipMoveHandler = moveHandler;
    trendTooltipEndHandler = endHandler;
    window.addEventListener('pointermove', trendTooltipMoveHandler, { passive: false, capture: true });
    window.addEventListener('pointerup', trendTooltipEndHandler, true);
    window.addEventListener('pointercancel', trendTooltipEndHandler, true);

    trendTooltipLongPressTimer = setTimeout(() => {
        trendTooltipLongPressActive = true;
        // 使用 setPointerCapture 接管所有指针事件，防止页面滚动
        try { bar.setPointerCapture(trendTooltipPointerId); } catch(e) {}
        clearTrendActiveBar();
        bar.classList.add('active');
        showTrendTooltip(bar);
        startTrendAutoOpenTimer(bar);
    }, 250);
});
    });
}

// ========== 活动日历 Tooltip 交互 ==========
// ====== ⭐ CRITICAL: 活动日历防误触机制 - 修改前请仔细检查 ======
// 1. HEATMAP_SWIPE_THRESHOLD: 滑动阈值(10px)，超过则取消长按
// 2. setPointerCapture: 长按激活后接管指针事件防止滚动
// 3. setTimeout延迟清除长按状态: 确保touchend处理时状态仍为true
// 4. evt.preventDefault/stopPropagation/stopImmediatePropagation: 全面阻断
// 5. pointermove { passive: false, capture: true }: 确保能阻断事件
// =============================================================
let heatmapTooltipLongPressTimer = null;
let heatmapTooltipAutoOpenTimer = null; // 3秒自动打开详情
let heatmapTooltipPointerId = null;
let heatmapTooltipLongPressActive = false;
let heatmapTooltipActiveCell = null;
let heatmapTooltipMoveHandler = null;
let heatmapTooltipEndHandler = null;
let heatmapTooltipStartX = 0;
let heatmapTooltipStartY = 0;
let heatmapTooltipContentUpdateTimer = null;
let heatmapTooltipLastTarget = null;
let heatmapTooltipRAFId = null;
let heatmapTouchInteractionActive = false; // 触摸交互进行中，阻止mouseenter
const HEATMAP_SWIPE_THRESHOLD = 10; // 日历格子较小，阈值更低

// [v7.11.0] 引导演示：禁用自动打开详情
let onboardingHeatmapSuppressAutoOpen = false;
let onboardingHeatmapPreviewTimer = null;
let onboardingHeatmapPreviewActive = false;

function stopHeatmapOnboardingPreview() {
    onboardingHeatmapPreviewActive = false;
    onboardingHeatmapSuppressAutoOpen = false;
    if (onboardingHeatmapPreviewTimer) {
clearTimeout(onboardingHeatmapPreviewTimer);
onboardingHeatmapPreviewTimer = null;
    }
    heatmapTouchInteractionActive = false;
    heatmapTooltipLongPressActive = false;
    hideHeatmapTooltip();
    clearHeatmapActiveCell();
}

function startHeatmapOnboardingPreview({ move = false, startFromSecondRow = false, speedMultiplier = 1 } = {}) {
    stopHeatmapOnboardingPreview();
    onboardingHeatmapPreviewActive = true;
    onboardingHeatmapSuppressAutoOpen = true;

    const cells = Array.from(document.querySelectorAll('.heatmap-day[data-tooltip]'));
    if (cells.length === 0) return;
    
    // [v7.11.0] 支持从第二行开始
    let startIndex = Math.floor(cells.length / 2);
    if (startFromSecondRow && cells.length > 7) {
// 假设每行7个格子，从第8个开始（第二行第一个）
startIndex = 7;
    }
    let index = startIndex;

    const showAt = (cell, isMoving) => {
heatmapTouchInteractionActive = true;
heatmapTooltipLongPressActive = true;
setHeatmapActiveCell(cell);
showHeatmapTooltip(cell, !!isMoving);
    };

    // [v7.11.0] 支持速度倍率（speedMultiplier > 1 表示加快）
    const baseInterval = move ? 720 : 1200;
    const interval = Math.round(baseInterval / speedMultiplier);
    
    const loop = () => {
if (!onboardingHeatmapPreviewActive) return;
const cell = cells[index];
showAt(cell, move);
if (move) {
    index = (index + 1) % cells.length;
}
onboardingHeatmapPreviewTimer = setTimeout(loop, interval);
    };

    loop();
}

function hideHeatmapTooltip() {
    const tooltipEl = document.getElementById('heatmapTooltip');
    if (!tooltipEl) return;
    
    // [v5.8.0] 如果tooltip正在显示，创建影子元素播放退出动画
    if (tooltipEl.classList.contains('show')) {
const shadow = tooltipEl.cloneNode(true);
shadow.id = '';
shadow.classList.remove('show', 'flipping');
shadow.classList.add('heatmap-tooltip-shadow');
// 移除进度条，避免干扰
const progressBar = shadow.querySelector('.heatmap-tooltip-progress');
if (progressBar) progressBar.remove();
document.body.appendChild(shadow);
// 动画结束后移除影子
shadow.addEventListener('animationend', () => shadow.remove(), { once: true });
    }
    
    tooltipEl.classList.remove('show', 'flipping');
    // 停止进度条动画并重置样式
    const progressBar = tooltipEl.querySelector('.heatmap-tooltip-progress');
    if (progressBar) {
progressBar.classList.remove('animating');
progressBar.style.display = ''; // 重置 display 样式
progressBar.style.width = '0%';
    }
    clearTimeout(heatmapTooltipContentUpdateTimer);
    clearTimeout(heatmapTooltipAutoOpenTimer);
    if (heatmapTooltipRAFId) cancelAnimationFrame(heatmapTooltipRAFId);
    heatmapTooltipLastTarget = null;
}

function clearHeatmapActiveCell() {
    document.querySelectorAll('.heatmap-day.active').forEach(el => el.classList.remove('active'));
    heatmapTooltipActiveCell = null;
}

// 集中管理日历格子的 active 切换，避免遗漏清理
function setHeatmapActiveCell(cell) {
    clearHeatmapActiveCell();
    if (cell) {
heatmapTooltipActiveCell = cell;
cell.classList.add('active');
    }
}

function positionHeatmapTooltip(target, tooltipEl) {
    const rect = target.getBoundingClientRect();
    const tooltipRect = tooltipEl.getBoundingClientRect();
    const margin = 8;
    let left = rect.left + rect.width / 2 - tooltipRect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - tooltipRect.width - margin));
    let top = rect.top - tooltipRect.height - 10;
    if (top < margin) {
top = rect.bottom + 10;
    }
    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.top = `${top}px`;
}

function showHeatmapTooltip(target, isMoving = false) {
    const tooltipEl = document.getElementById('heatmapTooltip');
    if (!tooltipEl) return;
    const encoded = target.getAttribute('data-tooltip');
    if (!encoded) return;
    
    const wasShown = tooltipEl.classList.contains('show');
    
    if (isMoving && wasShown) {
// [v5.8.0] 波浪翻页效果：旧位置播放退出动画，新位置播放进入动画
if (target !== heatmapTooltipLastTarget) {
    // 创建影子元素在旧位置播放退出动画
    const shadow = tooltipEl.cloneNode(true);
    shadow.id = '';
    shadow.classList.remove('show', 'flipping');
    shadow.classList.add('heatmap-tooltip-shadow');
    // 移除进度条，避免干扰
    const progressBar = shadow.querySelector('.heatmap-tooltip-progress');
    if (progressBar) progressBar.remove();
    document.body.appendChild(shadow);
    // 动画结束后移除影子
    shadow.addEventListener('animationend', () => shadow.remove(), { once: true });
    
    // 将原 tooltip 移动到新位置并更新内容
    tooltipEl.innerHTML = decodeURIComponent(encoded);
    positionHeatmapTooltip(target, tooltipEl);
    
    // 触发翻页进入动画
    tooltipEl.classList.remove('flipping');
    void tooltipEl.offsetWidth;
    tooltipEl.classList.add('flipping');
    
    // 重置进度条
    startHeatmapAutoOpenTimer(target);
}
heatmapTooltipLastTarget = target;
    } else {
// [v5.8.0] 首次显示也播放翻页动画
tooltipEl.classList.remove('flipping');
tooltipEl.innerHTML = decodeURIComponent(encoded);
// 先使弹窗可测量但不可见，定位后再显示
tooltipEl.style.visibility = 'hidden';
tooltipEl.style.display = 'block';
positionHeatmapTooltip(target, tooltipEl);
tooltipEl.style.visibility = '';
tooltipEl.style.display = '';
tooltipEl.classList.add('show');
// 触发翻页进入动画
void tooltipEl.offsetWidth;
tooltipEl.classList.add('flipping');
heatmapTooltipLastTarget = target;
// 启动3秒自动打开定时器
startHeatmapAutoOpenTimer(target);
    }
}

// 启动3秒自动打开详情的定时器和进度条
function startHeatmapAutoOpenTimer(target) {
    if (onboardingHeatmapSuppressAutoOpen) {
const tooltipEl = document.getElementById('heatmapTooltip');
const progressBar = tooltipEl ? tooltipEl.querySelector('.heatmap-tooltip-progress') : null;
if (progressBar) progressBar.style.display = 'none';
return;
    }
    clearTimeout(heatmapTooltipAutoOpenTimer);
    const tooltipEl = document.getElementById('heatmapTooltip');
    const progressBar = tooltipEl ? tooltipEl.querySelector('.heatmap-tooltip-progress') : null;
    
    if (progressBar) {
// 重置进度条：先移除动画类和内联样式，然后用 RAF 添加动画类
progressBar.classList.remove('animating');
progressBar.style.width = '0%';
progressBar.style.display = ''; // 确保可见
requestAnimationFrame(() => {
    progressBar.style.width = ''; // 清除内联样式，让 CSS 类生效
    progressBar.classList.add('animating');
});
    }
    
    // 3秒后自动打开详情（250ms激活 + 2750ms = 3秒总计）
    heatmapTooltipAutoOpenTimer = setTimeout(() => {
if (heatmapTooltipLongPressActive && target) {
    const date = target.getAttribute('data-date');
    if (date) {
        // [v5.8.0] 进入详情页震动反馈
        if (typeof Android !== 'undefined' && Android.vibrate) {
            Android.vibrate(20);
        } else if (navigator.vibrate) {
            navigator.vibrate(20);
        }
        hideHeatmapTooltip();
        clearHeatmapActiveCell();
        heatmapTooltipLongPressActive = false;
        showDayDetailsWithAnimation(date);
    }
}
    }, 3250);
}

// [v7.4.1] 热力图日期格子点击处理 - 直接通过onclick属性调用，绕过复杂的触摸事件逻辑
function handleHeatmapDayClick(e, dateStr) {
    // 如果长按已激活（正在显示tooltip），不处理点击
    if (heatmapTooltipLongPressActive) {
e.stopPropagation();
return;
    }
    // 直接打开日期详情
    showDayDetails(dateStr);
}

function initHeatmapTooltips() {
    const tooltipEl = document.getElementById('heatmapTooltip');
    if (!tooltipEl) return;
    // [v5.4.0] 初始化前彻底清理旧状态，防止残留
    clearTimeout(heatmapTooltipLongPressTimer);
    clearTimeout(heatmapTooltipAutoOpenTimer);
    if (heatmapTooltipMoveHandler) {
window.removeEventListener('pointermove', heatmapTooltipMoveHandler, true);
    }
    if (heatmapTooltipEndHandler) {
window.removeEventListener('pointerup', heatmapTooltipEndHandler, true);
window.removeEventListener('pointercancel', heatmapTooltipEndHandler, true);
    }
    heatmapTooltipMoveHandler = null;
    heatmapTooltipEndHandler = null;
    heatmapTooltipPointerId = null;
    heatmapTooltipLongPressActive = false;
    heatmapTouchInteractionActive = false;
    clearHeatmapActiveCell();
    hideHeatmapTooltip();

    const cells = document.querySelectorAll('.heatmap-day[data-tooltip]');
    cells.forEach(cell => {
// 桌面端：hover显示tooltip（桌面端不启动自动打开计时器）
cell.addEventListener('mouseenter', () => {
    if (heatmapTooltipLongPressActive || heatmapTouchInteractionActive) return;
    clearHeatmapActiveCell();
    // 桌面端hover时清除自动打开计时器
    clearTimeout(heatmapTooltipAutoOpenTimer);
    const tooltipEl = document.getElementById('heatmapTooltip');
    tooltipEl.classList.remove('moving');
    const encoded = cell.getAttribute('data-tooltip');
    if (!encoded) return;
    tooltipEl.innerHTML = decodeURIComponent(encoded);
    tooltipEl.classList.add('show');
    positionHeatmapTooltip(cell, tooltipEl);
    // 桌面端不显示进度条
    const progressBar = tooltipEl.querySelector('.heatmap-tooltip-progress');
    if (progressBar) progressBar.style.display = 'none';
});
cell.addEventListener('mouseleave', () => {
    if (heatmapTooltipLongPressActive) return;
    hideHeatmapTooltip();
    clearHeatmapActiveCell();
});
// 桌面端点击直接打开详情
cell.addEventListener('click', (e) => {
    if (heatmapTooltipLongPressActive) return;
    const date = cell.getAttribute('data-date');
    if (date) showDayDetails(date);
});

// 移动端：长按拖动
cell.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return;
    // [v5.4.0] 新的 pointerdown 开始前，先清理之前可能残留的状态
    clearTimeout(heatmapTooltipLongPressTimer);
    clearTimeout(heatmapTooltipAutoOpenTimer);
    if (heatmapTooltipMoveHandler) {
        window.removeEventListener('pointermove', heatmapTooltipMoveHandler, true);
    }
    if (heatmapTooltipEndHandler) {
        window.removeEventListener('pointerup', heatmapTooltipEndHandler, true);
        window.removeEventListener('pointercancel', heatmapTooltipEndHandler, true);
    }
    clearHeatmapActiveCell();
    hideHeatmapTooltip();
    
    heatmapTouchInteractionActive = true;
    heatmapTooltipPointerId = e.pointerId;
    heatmapTooltipLongPressActive = false;
    heatmapTooltipStartX = e.clientX;
    heatmapTooltipStartY = e.clientY;

    const moveHandler = evt => {
        if (evt.pointerId !== heatmapTooltipPointerId) return;

        if (heatmapTooltipLongPressActive) {
            evt.preventDefault();
            evt.stopPropagation();
            const target = document.elementFromPoint(evt.clientX, evt.clientY);
            const newCell = target ? target.closest('.heatmap-day[data-tooltip]') : null;
            if (newCell && newCell !== heatmapTooltipActiveCell) {
                // [v5.8.0] 切换日期时震动反馈
                if (typeof Android !== 'undefined' && Android.vibrate) {
                    Android.vibrate(10);
                } else if (navigator.vibrate) {
                    navigator.vibrate(10);
                }
                // [v5.4.0] 统一通过 setHeatmapActiveCell 切换状态，防止遗留
                setHeatmapActiveCell(newCell);
                showHeatmapTooltip(newCell, true);
            } else if (!newCell && heatmapTooltipActiveCell) {
                // [v5.4.0] 移出日历区域时清除 active 状态并隐藏 tooltip
                clearTimeout(heatmapTooltipAutoOpenTimer);
                clearHeatmapActiveCell();
                hideHeatmapTooltip();
            }
        } else {
            const dx = Math.abs(evt.clientX - heatmapTooltipStartX);
            const dy = Math.abs(evt.clientY - heatmapTooltipStartY);
            if (dx > HEATMAP_SWIPE_THRESHOLD || dy > HEATMAP_SWIPE_THRESHOLD) {
                clearTimeout(heatmapTooltipLongPressTimer);
                clearTimeout(heatmapTooltipAutoOpenTimer);
                heatmapTooltipPointerId = null;
                heatmapTooltipLongPressActive = false;
                // [v5.4.0] 确保清除所有可能的 active 状态
                clearHeatmapActiveCell();
                hideHeatmapTooltip();
                setTimeout(() => { heatmapTouchInteractionActive = false; }, 100);
                window.removeEventListener('pointermove', heatmapTooltipMoveHandler, true);
                window.removeEventListener('pointerup', heatmapTooltipEndHandler, true);
                window.removeEventListener('pointercancel', heatmapTooltipEndHandler, true);
                heatmapTooltipMoveHandler = null;
                heatmapTooltipEndHandler = null;
            }
        }
    };

    // [v7.4.0] 移动端点击处理 - 使用 touchend 直接检测
    cell.addEventListener('touchend', touchEvt => {
        // 如果长按已激活，不处理（由 endHandler 处理）
        if (heatmapTooltipLongPressActive) return;
        // 如果事件监听器已被移除（滑动取消），也要检测点击
        const touchDuration = Date.now() - (touchEvt.timeStamp - (touchEvt.timeStamp % 1000) > 0 ? touchEvt.timeStamp : 0);
        const touch = touchEvt.changedTouches[0];
        if (touch) {
            const dx = Math.abs(touch.clientX - heatmapTooltipStartX);
            const dy = Math.abs(touch.clientY - heatmapTooltipStartY);
            // 如果移动距离小且时间短，视为点击
            if (dx < 30 && dy < 30) {
                const date = cell.getAttribute('data-date');
                if (date) {
                    setTimeout(() => showDayDetails(date), 10);
                }
            }
        }
    }, { passive: true });

    const endHandler = evt => {
        const pointerMatches = heatmapTooltipPointerId === null || evt.pointerId === heatmapTooltipPointerId;
        // 如果出现指针ID异常但长按仍为激活状态，也要强制清理，避免残留 active
        if (!pointerMatches && !heatmapTooltipLongPressActive) return;
        clearTimeout(heatmapTooltipLongPressTimer);
        clearTimeout(heatmapTooltipAutoOpenTimer);
        const wasLongPressActive = heatmapTooltipLongPressActive;
        
        // [v7.9.8] 长按取消时不进入详情，只关闭tooltip
        // 自动进入详情由 heatmapTooltipAutoOpenTimer 定时器控制
        // 短按进入详情由 click 事件处理
        
        if (wasLongPressActive) {
            // 阻止事件传播，防止触发页面滑动和click事件
            evt.preventDefault();
            evt.stopPropagation();
            evt.stopImmediatePropagation();
        }
        heatmapTooltipPointerId = null;
        // [v5.0.0] 延迟清除长按状态，确保后续事件处理时状态仍为 true
        if (wasLongPressActive) {
            setTimeout(() => { heatmapTooltipLongPressActive = false; }, 50);
        } else {
            heatmapTooltipLongPressActive = false;
        }
        // 延迟清除触摸交互标志，防止mouseenter在pointerup后立即触发
        setTimeout(() => { heatmapTouchInteractionActive = false; }, 100);
        heatmapTooltipActiveCell = null;
        hideHeatmapTooltip();
        clearHeatmapActiveCell();
        window.removeEventListener('pointermove', heatmapTooltipMoveHandler, true);
        window.removeEventListener('pointerup', heatmapTooltipEndHandler, true);
        window.removeEventListener('pointercancel', heatmapTooltipEndHandler, true);
        heatmapTooltipMoveHandler = null;
        heatmapTooltipEndHandler = null;
    };

    heatmapTooltipMoveHandler = moveHandler;
    heatmapTooltipEndHandler = endHandler;
    window.addEventListener('pointermove', heatmapTooltipMoveHandler, { passive: false, capture: true });
    window.addEventListener('pointerup', heatmapTooltipEndHandler, true);
    window.addEventListener('pointercancel', heatmapTooltipEndHandler, true);

    heatmapTooltipLongPressTimer = setTimeout(() => {
        heatmapTooltipLongPressActive = true;
        // [v5.8.0] 长按激活震动反馈
        if (typeof Android !== 'undefined' && Android.vibrate) {
            Android.vibrate(15);
        } else if (navigator.vibrate) {
            navigator.vibrate(15);
        }
        // [v5.4.0] 不再使用 setPointerCapture，因为它会影响 elementFromPoint 的结果
        // 导致移动时无法正确检测到新的日期格子
        setHeatmapActiveCell(cell);
        showHeatmapTooltip(cell);
    }, 250);
});
    });
}

function setupSwiper(containerId, paginationId, onSlideChangeCallback) {
    const container = document.getElementById(containerId); if (!container) return;
    const wrapper = container.querySelector('.swiper-wrapper'); if (!wrapper) return; 
    const totalSlides = wrapper.children.length; if (totalSlides === 0) return;

    let paginationEl = null; let paginationBullets = [];
    if (paginationId) {
        paginationEl = document.getElementById(paginationId);
        if (paginationEl) {
            paginationEl.innerHTML = ''; 
            for (let i = 0; i < totalSlides; i++) {
                const bullet = document.createElement('span');
                bullet.className = 'swiper-pagination-bullet';
                bullet.onclick = () => goToSlide(i);
                paginationEl.appendChild(bullet);
                paginationBullets.push(bullet);
            }
        }
    }

    let initialIndex = (containerId === 'pieSwiperContainer') ? (reportState.insightSubViewIndex || 0) : 0;
    let currentIndex = -1; 
    const slideWidthPercentage = 100 / totalSlides;
    
    function updatePagination() {
        if (!paginationEl) return;
        paginationBullets.forEach((bullet, index) => {
            bullet.classList.toggle('swiper-pagination-bullet-active', index === currentIndex);
        });
    }

    function goToSlide(index, isInitialization = false) { // [v4.5.4] 修复: 增加标志
        if (index < 0 || index >= totalSlides || index === currentIndex) return; 
        wrapper.style.transform = `translateX(-${index * slideWidthPercentage}%)`; 
        currentIndex = index; 
        updatePagination();
        if (containerId === 'trendSwiperContainer') hideTrendTooltip();
        // [v4.5.4] 修复: 只有在非初始化时才触发回调，防止死循环
        if (!isInitialization && onSlideChangeCallback) {
            onSlideChangeCallback(index);
        }
    }
    
    wrapper.style.transition = 'none'; 
    goToSlide(initialIndex, true); // [v4.5.4] 修复: 传入 true
    setTimeout(() => { wrapper.style.transition = 'transform 0.4s cubic-bezier(0.4, 0, 0.2, 1)'; }, 50);

    let touchstartX = 0; let touchstartY = 0; 
    container.addEventListener('touchstart', e => {
        if ((containerId === 'trendSwiperContainer' && (trendTooltipLongPressActive || trendTooltipLongPressCooldown)) || (containerId === 'pieSwiperContainer' && (pieTooltipLongPressActive || pieTooltipLongPressCooldown))) return;
        touchstartX = e.changedTouches[0].screenX; touchstartY = e.changedTouches[0].screenY;
    }, { passive: true });
    container.addEventListener('touchend', e => {
        if ((containerId === 'trendSwiperContainer' && (trendTooltipLongPressActive || trendTooltipLongPressCooldown)) || (containerId === 'pieSwiperContainer' && (pieTooltipLongPressActive || pieTooltipLongPressCooldown))) return;
        const touchendX = e.changedTouches[0].screenX; const touchendY = e.changedTouches[0].screenY; const deltaX = touchendX - touchstartX; const deltaY = touchendY - touchstartY; const absDeltaX = Math.abs(deltaX); const absDeltaY = Math.abs(deltaY); const swipeThreshold = 50; if (absDeltaX > swipeThreshold && absDeltaX > absDeltaY) { if (deltaX < 0 && currentIndex < totalSlides - 1) { goToSlide(currentIndex + 1); } else if (deltaX > 0 && currentIndex > 0) { goToSlide(currentIndex - 1); } } touchstartX = 0; touchstartY = 0; });
}

function updateDetailedDataTable() { const container = document.getElementById('tableContainerWrapper'); const isTaskView = reportState.tableView === 'task'; const filtersHTML = `<div class="analysis-filters"> <div> <div class="analysis-view-switcher report-filters"> <button class="${reportState.tableView === 'category' ? 'active' : ''}" onclick="setTableView('category')">分类</button> <button class="${isTaskView ? 'active' : ''}" onclick="setTableView('task')">任务</button> </div> </div> <div class="report-filters"> <button class="${reportState.tablePeriod === '7d' ? 'active' : ''}" onclick="setTablePeriod('7d')">7天内</button> <button class="${reportState.tablePeriod === '30d' ? 'active' : ''}" onclick="setTablePeriod('30d')">30天内</button> <button class="${reportState.tablePeriod === 'all' ? 'active' : ''}" onclick="setTablePeriod('all')">全部</button> </div> </div>`; const tableHTML = `<div class="analysis-table-container"> <table class="analysis-table${isTaskView ? ' task-view' : ''}" id="analysisTable"> <thead></thead> <tbody></tbody> <tfoot></tfoot> </table> </div>`; container.innerHTML = filtersHTML + tableHTML; const filteredTransactions = getFilteredTransactions(reportState.tablePeriod); const { aggregatedData } = processDashboardData(filteredTransactions, reportState.tableView, reportState.tablePeriod); aggregatedData.forEach(row => { const bidirectional = isBidirectionalCategory(row.category); row.avgTime = row.count > 0 ? (bidirectional ? (row.earned + row.spent) : Math.abs(row.net)) / row.count : 0; }); renderDetailedDataTable(aggregatedData); }
function setTableSort(key) { const currentSort = reportState.tableSortKey; if (key === 'amount') { if (currentSort === 'amount_desc') reportState.tableSortKey = 'amount_asc'; else if (currentSort === 'amount_asc') reportState.tableSortKey = 'amount_abs_desc'; else reportState.tableSortKey = 'amount_desc'; } else if (key === 'count') { if (currentSort === 'count_desc') reportState.tableSortKey = 'count_asc'; else reportState.tableSortKey = 'count_desc'; } else if (key === 'avg_time') { if (currentSort === 'avg_time_desc') reportState.tableSortKey = 'avg_time_asc'; else reportState.tableSortKey = 'avg_time_desc'; } updateDetailedDataTable(); }

function renderDetailedDataTable(data) {
    const table = document.getElementById('analysisTable'); const thead = table.querySelector('thead'); const tbody = table.querySelector('tbody'); const tfoot = table.querySelector('tfoot');
    const sortKey = reportState.tableSortKey; const sortedData = [...data].sort((a, b) => { switch (sortKey) { case 'amount_desc': return b.net - a.net; case 'amount_asc': return a.net - b.net; case 'amount_abs_desc': return Math.abs(b.net) - Math.abs(a.net); case 'count_desc': return b.count - a.count; case 'count_asc': return a.count - b.count; case 'avg_time_desc': return b.avgTime - a.avgTime; case 'avg_time_asc': return a.avgTime - b.avgTime; default: return Math.abs(b.net) - Math.abs(a.net); } });
    const defaultVisibleRows = getTableDefaultVisibleRows(); // [v9.28.0-perf] 默认5行；[v9.30.0] 宽屏 8 行
    const visibleRows = reportState.tableVisibleRows || defaultVisibleRows; const visibleData = sortedData.slice(0, visibleRows);
    const getSortIndicator = (key) => { const placeholder = '<span style="visibility:hidden"> ▼</span>'; const amountPlaceholder = '<span style="visibility:hidden"> |▼|</span>'; if (key === 'amount') { if (sortKey === 'amount_desc') return ' ▼'; if (sortKey === 'amount_asc') return ' ▲'; if (sortKey === 'amount_abs_desc') return ' |▼|'; return amountPlaceholder; } if (key === 'count') { if (sortKey === 'count_desc') return ' ▼'; if (sortKey === 'count_asc') return ' ▲'; return placeholder; } if (key === 'avg_time') { if (sortKey === 'avg_time_desc') return ' ▼'; if (sortKey === 'avg_time_asc') return ' ▲'; return placeholder; } return ''; };
    const isTaskView = reportState.tableView === 'task'; const headers = isTaskView ? { name: '任务', amount: '时间', avg_time: '平均', count: '次' } : { name: '分类', amount: '时间', count: '次' };
    const headerKeys = Object.keys(headers); thead.innerHTML = `<tr>${headerKeys.map(key => { const sortable = (key === 'amount' || key === 'count' || (isTaskView && key === 'avg_time')); const onClick = sortable ? `onclick="setTableSort('${key}')"` : ''; return `<th ${onClick} style="${sortable ? 'cursor: pointer;' : ''}">${headers[key]}${getSortIndicator(key)}</th>`; }).join('')}</tr>`;
    tbody.innerHTML = visibleData.length > 0 ? visibleData.map(row => {
        const bidirectional = isBidirectionalCategory(row.category);
        let amountText, amountClass;
        // [v9.13.0] 仅天然双向分类显示收益/消耗明细，其余使用抵消后的净额
        if (bidirectional && row.earned > 0 && row.spent > 0) {
            amountText = `<span class="text-positive">+${formatTimeHoursDecimal(row.earned)}</span><br><span class="text-negative">-${formatTimeHoursDecimal(row.spent)}</span>`;
        } else if (row.net > 0) {
            amountText = `+${formatTimeHoursDecimal(row.net)}`; amountClass = 'text-positive';
        } else if (row.net < 0) {
            amountText = `-${formatTimeHoursDecimal(Math.abs(row.net))}`; amountClass = 'text-negative';
        } else {
            amountText = formatTimeHoursDecimal(0); amountClass = 'text-neutral';
        }
        const nameCell = `<td><div class="task-name-scrollable" tabindex="0" title="${row.name}">${row.name}</div></td>`;
        const amountCell = `<td class="${amountClass || ''}">${amountText}</td>`;
        const countCell = `<td>${row.count}</td>`;
        const avgTimeCell = isTaskView ? `<td>${formatTimeHoursDecimal(row.avgTime)}</td>` : '';
        if (isTaskView) return `<tr>${nameCell}${amountCell}${avgTimeCell}${countCell}</tr>`;
        else { const categoryNameCell = `<td><div class="task-name-scrollable" title="${row.name}">${row.name}</div></td>`; return `<tr>${categoryNameCell}${amountCell}${countCell}</tr>`; }
    }).join('') : `<tr><td colspan="${headerKeys.length}" class="empty-message" style="color:var(--text-color);">无匹配数据</td></tr>`;
    tfoot.innerHTML = '';
    if (sortedData.length > visibleRows) {
        const remaining = sortedData.length - visibleRows;
        tfoot.innerHTML = `<tr class="table-footer-row"><td colspan="${headerKeys.length}"><button class="show-more-btn" onclick="showMoreTableRows()">显示更多 (${remaining} 条)</button></td></tr>`;
    } else if (sortedData.length > defaultVisibleRows && visibleRows >= sortedData.length) {
        tfoot.innerHTML = `<tr class="table-footer-row"><td colspan="${headerKeys.length}"><button class="show-more-btn" onclick="collapseTableRows()">收起</button></td></tr>`;
    }
}
// [v9.32.1] 取消宽屏8行，统一5行（新宽屏模式改为卡片两两组合）
function getTableDefaultVisibleRows() {
    return 5;
}
function showMoreTableRows() { reportState.tableVisibleRows = (reportState.tableVisibleRows || getTableDefaultVisibleRows()) + 10; preserveAppScroll(() => { updateDetailedDataTable(); refreshReportCardLayout(); }); }
function collapseTableRows() { reportState.tableVisibleRows = getTableDefaultVisibleRows(); preserveAppScroll(() => { updateDetailedDataTable(); refreshReportCardLayout(); }); }
// [v9.28.0-perf] processDashboardData 聚合缓存
// [v9.29.3-fix] 缓存 key 必须包含 period：原 key 仅 dataVersion+view，切换 7天/30天 时 key 不变会返回上一周期陈旧数据（构成分析偶发不刷新的根因）
// [v9.29.3-perf] 升级为多键 Map 缓存：dataVersion 变化时整体失效，四个报告卡片同周期同视图共享命中，避免单槽缓存互相覆盖
const _dashboardCache = { version: '', map: new Map() };
function processDashboardData(transactionsToProcess, view, period) {
    if (_dashboardCache.version !== dataVersion) {
        _dashboardCache.version = dataVersion;
        _dashboardCache.map.clear();
    }
    const cacheKey = view + '|' + period;
    if (_dashboardCache.map.has(cacheKey)) {
        return _dashboardCache.map.get(cacheKey);
    }
    const result = _computeDashboardData(transactionsToProcess, view);
    _dashboardCache.map.set(cacheKey, result);
    return result;
}
function _computeDashboardData(transactionsToProcess, view) { 
    const dataMap = new Map(); 
    const trendData = {}; 
    const chronoSortedTransactions = [...transactionsToProcess].sort((a, b) => getTs(a) - getTs(b)); 
    
    // [v5.2.0] 支持系统任务的分类和名称获取
    // [v5.10.0] 修复：系统任务使用 getTransactionCategory 获取自定义分类
    const getItemNameAndCategory = (t) => { 
        // 系统任务特殊处理
        if (t.isSystem) {
            const category = getTransactionCategory(t); // [v5.10.0] 使用统一的分类获取函数
            if (view === 'category') {
                return { name: category, category };
            }
            // [v7.16.1] 去除任务名前的表情图标
            const rawName = t.taskName || '系统任务';
            const cleanName = rawName.replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\s*/u, '');
            // [v9.29.3] 任务视图下系统任务使用简称（屏幕时间管理→屏幕时间，睡眠时间管理→睡眠时间）
            const SYSTEM_TASK_ABBREV = { '屏幕时间管理': '屏幕时间', '睡眠时间管理': '睡眠时间' };
            return { name: SYSTEM_TASK_ABBREV[cleanName] || cleanName, category: category };
        }
        // 普通任务
        const task = tasks.find(tsk => tsk.id === t.taskId);
        const resolvedCategory = getTransactionCategory(t);
        if (view === 'category') {
            return { name: resolvedCategory || '未知', category: resolvedCategory || '未知' };
        } 
        return { name: t.taskName || task?.name || '未知任务', category: resolvedCategory || null }; 
    };
    
    chronoSortedTransactions.forEach(t => { 
        const { name, category } = getItemNameAndCategory(t); 
        if (!name) return; 
        if (!dataMap.has(name)) { 
            dataMap.set(name, { name, category, earned: 0, spent: 0, net: 0, count: 0 }); 
        } 
        const item = dataMap.get(name); 
        
        // [v5.7.0] 修正交易特殊处理：抵消原先的错误记录而非产生反向收支
        const isCorrection = t.autoDetectType === 'correction';
        const isEarn = t.type ? t.type === 'earn' : t.amount > 0; 
        const amount = Math.abs(t.amount); 
        
        if (isCorrection) {
            // 修正交易：type='earn'表示返还（应减少spent），type='spend'表示扣减（应减少earned）
            if (isEarn) {
                // 消耗类多记录返还 → 减少消耗
                item.spent = Math.max(0, item.spent - amount);
                item.net += amount;
            } else {
                // 获得类多记录扣减 → 减少获得
                item.earned = Math.max(0, item.earned - amount);
                item.net -= amount;
            }
            // 修正不增加次数
        } else {
            if (isEarn) { item.earned += amount; item.net += amount; } 
            else { item.spent += amount; item.net -= amount; } 
            item.count++; 
        }
        
        const dateStr = getLocalDateString(t.timestamp); 
        if (!trendData[dateStr]) trendData[dateStr] = { earned: {}, spent: {} }; 
        // 更正交易不应把消费分类计入“获得”趋势：改为抵扣对应方向
        if (isCorrection) {
            if (isEarn) {
                // 返还消费 -> 从消费趋势中扣减
                const prev = trendData[dateStr].spent[name] || 0;
                trendData[dateStr].spent[name] = Math.max(0, prev - amount);
            } else {
                // 扣减获得 -> 从获得趋势中扣减
                const prev = trendData[dateStr].earned[name] || 0;
                trendData[dateStr].earned[name] = Math.max(0, prev - amount);
            }
        } else {
            const trendType = isEarn ? 'earned' : 'spent'; 
            trendData[dateStr][trendType][name] = (trendData[dateStr][trendType][name] || 0) + amount; 
        }
    }); 
    return { aggregatedData: Array.from(dataMap.values()), trendData }; 
}

function loadReportStateLocal() {
    try {
        const saved = localStorage.getItem(REPORT_STATE_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            setReportState({ ...reportState, ...parsed });
        }
    } catch (e) {
        console.warn('[reportState] local load failed:', e);
    }
}

function saveReportStateLocal() {
    try {
        localStorage.setItem(REPORT_STATE_KEY, JSON.stringify({
            analysisPeriod: reportState.analysisPeriod,
            analysisView: reportState.analysisView,
            chartAnalysisPeriod: reportState.chartAnalysisPeriod,
            chartAnalysisView: reportState.chartAnalysisView,
            trendPeriod: reportState.trendPeriod,
            trendView: reportState.trendView,
            tablePeriod: reportState.tablePeriod,
            tableView: reportState.tableView,
            tableSortKey: reportState.tableSortKey,
            tableVisibleRows: reportState.tableVisibleRows,
            insightView: reportState.insightView,
            insightSubViewIndex: reportState.insightSubViewIndex
        }));
    } catch (e) {
        console.warn('[reportState] local save failed:', e);
    }
}

// [v9.13.0] 切换报告卡片标签时保持主滚动容器位置，避免 innerHTML 重建导致回滚到顶部
function preserveAppScroll(updateFn) {
    const container = document.getElementById('appScrollContainer');
    const scrollTop = container ? container.scrollTop : 0;
    updateFn();
    if (container) {
        requestAnimationFrame(() => {
            container.scrollTop = scrollTop;
        });
    }
}

function refreshReportCardLayout() {
    if (typeof applyMasonryLayout === 'function') applyMasonryLayout('reportTab');
}

// --- Report State Changers ---
function setAnalysisPeriod(period) { reportState.analysisPeriod = period; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateAnalysisDashboard(); refreshReportCardLayout(); }); }
function setAnalysisView(view) { reportState.analysisView = view; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateAnalysisDashboard(); refreshReportCardLayout(); }); }
function setChartAnalysisPeriod(period) { reportState.chartAnalysisPeriod = period; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateChartAnalysis(); refreshReportCardLayout(); }); }
function setChartAnalysisView(view) { reportState.chartAnalysisView = view; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateChartAnalysis(); refreshReportCardLayout(); }); }
function setTrendPeriod(period) { reportState.trendPeriod = period; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateTrendChart(); refreshReportCardLayout(); }); }
function setTrendView(view) { reportState.trendView = view; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateTrendChart(); refreshReportCardLayout(); }); }
function setTablePeriod(period) { reportState.tableVisibleRows = getTableDefaultVisibleRows(); reportState.tablePeriod = period; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateDetailedDataTable(); refreshReportCardLayout(); }); }
function setTableView(view) { reportState.tableVisibleRows = getTableDefaultVisibleRows(); reportState.tableView = view; saveReportStateLocal(); saveLocalCache(); preserveAppScroll(() => { updateDetailedDataTable(); refreshReportCardLayout(); }); }

// --- Utilities & Helpers ---
// [v8.2.13] 统一使用东八区（Asia/Shanghai）进行日期格式化，避免时区偏移问题
// [v8.2.13-fix] 缓存 formatter 实例，优化性能
const shanghaiDateFormatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
});

function getLocalDateString(date) {
    const d = new Date(date);
    const parts = shanghaiDateFormatter.formatToParts(d);
    const year = parts.find(p => p.type === 'year').value;
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;
    return `${year}-${month}-${day}`;
}

// [v9.19.0] 获取上海时区下「当日 00:00」的 UTC Date 对象
// 注意：必须返回 UTC Date，传给 new Date(timestamp) 比较时使用同一时区基准
function getShanghaiStartOfDay(date) {
    const d = date || new Date();
    const parts = shanghaiDateFormatter.formatToParts(d);
    const year = parseInt(parts.find(p => p.type === 'year').value, 10);
    const month = parseInt(parts.find(p => p.type === 'month').value, 10) - 1;
    const day = parseInt(parts.find(p => p.type === 'day').value, 10);
    // 用 Date.UTC 构造，再转回 Date 对象（值为 UTC 时刻）
    return new Date(Date.UTC(year, month, day, -8)); // 上海 00:00 = UTC 前一天 16:00
}

// [v9.19.0] 用上海时区计算 days 天前对应日期的「上海 00:00」UTC Date
function getShanghaiStartOfDayNDaysAgo(days) {
    const todayShanghai = getShanghaiStartOfDay(new Date());
    // 减去 days 天（按毫秒偏移，避免跨月时区计算误差）
    return new Date(todayShanghai.getTime() - days * 86400000);
}
function getHeatmapColorClass(net) { if (net === 0) return ''; const absNet = Math.abs(net); if (net > 0) { if (absNet < 3600) return 'net-surplus-1'; if (absNet < 10800) return 'net-surplus-2'; return 'net-surplus-3'; } else { if (absNet < 3600) return 'net-deficit-1'; if (absNet < 10800) return 'net-deficit-2'; return 'net-deficit-3'; } }
function escapeHtml(str) { if (str === undefined || str === null) return ''; return String(str).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function generateId() { if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') { return crypto.randomUUID(); } return `id_${Date.now()}_${Math.random().toString(16).slice(2)}`; }

// [v4.1.0] New helper function for balance card click
// [v5.8.0] 改为调用时间流图版 [v7.3.4] 默认显示每日详情
function showTodayDetails() {
    const todayStr = getLocalDateString(new Date());
    showDayDetails(todayStr);
}
function selectCategory(category) {
    /* [内联改造] 选中已有标签时收起自定义输入 */
    if (typeof closeCustomCategoryInput === 'function') closeCustomCategoryInput();
    document.getElementById('taskCategory').value = category;
    /* [v7.16.1] 自动匹配分类颜色并解除该颜色的禁用 */
    const existingColor = categoryColors.get(category);
    if (existingColor) { currentSelectedColor = existingColor; }
    renderColorSelectors(existingColor || (currentEditingTask ? categoryColors.get(currentEditingTask.category) : null));
    /* [内联改造] 同步分类 chip 选中态 */
    if (typeof syncTaskCategoryInlineSelection === 'function') syncTaskCategoryInlineSelection();
}

// [v7.22.1] 备注 textarea 自适应高度
function autoResizeTextarea(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = textarea.scrollHeight + 'px';
}
// [v7.22.1] 键盘弹出时确保输入框可见
function scrollInputIntoView(el) {
    setTimeout(() => {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 300);
}
// [v7.22.1] 初始化备注 textarea 行为
(function initTaskNoteTextarea() {
    document.addEventListener('DOMContentLoaded', () => {
        const noteEl = document.getElementById('taskNote');
        if (!noteEl) return;
        noteEl.addEventListener('input', () => autoResizeTextarea(noteEl));
        noteEl.addEventListener('focus', () => scrollInputIntoView(noteEl));
    });
})();
function formatTime(seconds) { if (seconds === null || isNaN(seconds)) return '0分钟'; if (seconds < 0) return '-' + formatTime(-seconds); if (seconds === 0) return '0分钟'; seconds = Math.round(seconds); const h = Math.floor(seconds / 3600); const m = Math.floor((seconds % 3600) / 60); const s = seconds % 60; const parts = []; if (h > 0) parts.push(`${h}小时`); if (m > 0) parts.push(`${m}分钟`); if (s > 0 && h === 0) parts.push(`${s}秒`); return parts.length > 0 ? parts.join('') : '0分钟'; }
// [v9.18.0] 迷你卡片计时格式：仅保留一个时间单位
function formatTimeMini(seconds) { if (seconds === null || isNaN(seconds) || seconds < 0) return '0秒'; seconds = Math.round(seconds); if (seconds < 60) return `${seconds}秒`; if (seconds < 3600) return `${Math.floor(seconds / 60)}分钟`; return `${Math.floor(seconds / 3600)}小时`; }
// [v7.13.0] 格式化时间（历史记录详情专用）：超过1小时不显示秒，确保统一体验
function formatTimeNoSeconds(seconds) { if (seconds === null || isNaN(seconds)) return '0分钟'; if (seconds < 0) return '-' + formatTimeNoSeconds(-seconds); if (seconds === 0) return '0分钟'; seconds = Math.round(seconds); const h = Math.floor(seconds / 3600); const m = Math.floor((seconds % 3600) / 60); const parts = []; if (h > 0) parts.push(`${h}小时`); if (m > 0 || (h > 0 && m === 0)) parts.push(`${m}分钟`); else if (h === 0) parts.push(`${seconds % 60}秒`); return parts.length > 0 ? parts.join('') : '0分钟'; }
// [v9.44.0] 饼图扇区标签为极窄位：沿用「数值+单位缩写」h/m，避免与「小时」混写
function formatTimeForPie(seconds) { if (seconds === null || isNaN(seconds)) return '0m'; if (seconds < 0) return '-' + formatTimeForPie(-seconds); const totalMinutes = Math.round(seconds / 60); if (totalMinutes < 1) return '0m'; if (totalMinutes < 60) return `${totalMinutes}m`; const h = Math.floor(totalMinutes / 60); const m = totalMinutes % 60; return `${h}h${m > 0 ? m + 'm' : ''}`; }
// [v9.39.1] 时间概览专用「紧凑英文单位」格式：中文「xx小时xx分」在窄屏 3 列网格里
// 一旦多出一位（如 -8小时30分 = 7 个字）就会被 ellipsis 截断，此时改用 12h30m。
// 例：-8小时30分 → -8h30m；1234小时30分 → 1234h30m；45分 → 45m；30秒 → 30s（不足 1 分钟才带秒）
// [计时徽章] 可选 opts.keepSecondsUnderHour：不足 1 小时时保留秒（5m30s / 59s），有小时仍省略秒（1h30m）。
//   默认不传 = 原行为（时间概览 KPI 等既有调用方完全不受影响）。
function formatKpiTimeCompact(seconds, opts) {
    if (seconds === null || isNaN(seconds)) return '0m';
    const keepSecondsUnderHour = !!(opts && opts.keepSecondsUnderHour);
    const sign = seconds < 0 ? '-' : '';
    const abs = Math.abs(Math.round(seconds));
    const h = Math.floor(abs / 3600);
    const m = Math.floor((abs % 3600) / 60);
    const s = abs % 60;
    const parts = [];
    if (h > 0) parts.push(h + 'h');
    if (m > 0) parts.push(m + 'm');
    // 默认：仅当没有任何 h/m 时才补秒；徽章模式：只要不足 1 小时就补秒
    if (h === 0 && s > 0 && (keepSecondsUnderHour || parts.length === 0)) {
        parts.push(s + 's');
    }
    if (parts.length === 0) parts.push('0m');
    return sign + parts.join('');
}
// [v9.39.1] 时间概览数值的「显示宽度」估算：中文记 1.0，数字/字母/负号记 0.55。
//   预算：3 列网格在窄屏上内容宽约 90px、字号 0.95rem ≈ 5.6 个字宽（比例字体近似值）。
function kpiTimeWidthUnits(text) {
    let width = 0;
    for (const ch of text) width += /[\u3400-\u9fff]/.test(ch) ? 1 : 0.55;
    return width;
}
// [v9.39.1] 该数值用中文单位是否会超出窄屏预算（超出 → 整表降级为紧凑英文单位）
function kpiTimeNeedsCompact(roundedSeconds) {
    return kpiTimeWidthUnits(formatTime(roundedSeconds)) > 5.6;
}
// [v9.39.1] 窄屏保护 · 第二道（渲染后实测）：估算可能因机型 / 系统字体缩放而失准，
// 这里在渲染完成的同一帧量一次真实宽度。
// ★ 单位统一铁律：**同一片区域（同一张时间概览表格）不允许中英文单位混用** ——
//   只要有一格溢出，整张表的数值格一起切换为紧凑英文单位（不会闪一下，同一帧完成）。
function fixOverflowKpiTimeCells(container) {
    if (!container || !container.querySelectorAll) return;
    const cells = Array.prototype.slice.call(container.querySelectorAll('.kpi-cell-value.kpi-time'));
    if (cells.length === 0) return;
    const anyOverflow = cells.some(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1);
    if (!anyOverflow) return;
    cells.forEach(el => {
        const sec = Number(el.dataset.seconds);
        if (Number.isFinite(sec)) el.textContent = formatKpiTimeCompact(sec);
    });
}
function formatTimeHoursDecimal(seconds) { if (seconds === null || isNaN(seconds)) return '0.0小时'; const sign = seconds < 0 ? '-' : ''; const absSeconds = Math.abs(seconds); if (absSeconds === 0) return '0.0小时'; const hours = absSeconds / 3600; return `${sign}${hours.toFixed(1)}小时`; }
// [v7.15.1] 格式化为 x.xh 缩写形式（用于走势分析）
function formatHoursShort(seconds) { if (seconds === null || isNaN(seconds)) return '0h'; const sign = seconds < 0 ? '-' : ''; const absSeconds = Math.abs(seconds); if (absSeconds === 0) return '0h'; const hours = absSeconds / 3600; return `${sign}${hours.toFixed(1)}h`; }
function formatDateTime(timestamp) { const d = new Date(timestamp), n = new Date(); const diff = (new Date(n.toDateString()) - new Date(d.toDateString())) / 86400000; if (diff === 0) return formatTimeHM(d); if (diff === 1) return '昨天 ' + formatTimeHM(d); if (diff < 7) return `${diff}天前`; return d.toLocaleDateString('zh-CN'); }

// [v9.38.0]「时刻未知」可见化：可信发生时刻缺失时，**时间部分显示 —:—**，
// 不再显示入账占位值（补录历史 12:00 / 日终系统类 23:00 / 利息 23:59:59 —— 那些都是假的）。
// 判定与时间流图**共用同一个** getReliableOccurredMs，保证「导出说什么，界面就显示什么」。
function formatRecordTimeHM(t) {
    const ms = getReliableOccurredMs(t);
    if (ms === null) return '—:—';
    return formatTimeHM(new Date(ms));
}

function formatRecordTime(t) {
    const ms = getReliableOccurredMs(t);
    if (ms === null) {
        // 只保留「日期」信息（归属日仍可信），时间用 —:— 占位
        const tsMs = (t && t.timestamp) ? new Date(t.timestamp).getTime() : NaN;
        if (!Number.isFinite(tsMs)) return '—:—';
        const d = new Date(tsMs), n = new Date();
        const diff = (new Date(n.toDateString()) - new Date(d.toDateString())) / 86400000;
        if (diff === 0) return '—:—';
        if (diff === 1) return '昨天 —:—';
        if (diff < 7) return `${diff}天前`;
        return d.toLocaleDateString('zh-CN');
    }
    return formatDateTime(new Date(ms));
}

// [v9.38.0] 展示用「发生时刻」：优先 `occurredAt`（用户填的真实发生时刻），缺失时回退 `timestamp`。
// 背景：`timestamp` 是**入账时刻**，历史补录会被写成"所选日期的 12:00"占位值 →
//       界面直接显示它会把 10:00 补录显示成 12:00，与记录里的真实时刻不一致。
// ⚠️ 仅用于**界面展示**。排序 / 每日归日 / 交易索引 / 去重 / 云同步增量游标必须继续用 `timestamp`。
function getDisplayTime(t) {
    if (!t) return null;
    return t.occurredAt || t.timestamp || null;
}

// [v5.10.0] 更新桌面小组件
function updateWidgets() {
    if (typeof Android !== 'undefined' && Android.updateWidgets) {
        try {
            const balance = Math.round(currentBalance || 0);
            const dailyLimit = screenTimeSettings?.dailyLimitMinutes || 120;
            const whitelist = JSON.stringify(screenTimeSettings?.whitelistApps || []);
            console.log('[Widget] Updating widgets: balance=' + balance + ', limit=' + dailyLimit);
            Android.updateWidgets(balance, dailyLimit, whitelist);
        } catch (e) { console.error('Widget update failed:', e); }
    }
}

// --- Settings & Notifications ---
function requestNotificationPermission() { if ('Notification' in window) Notification.requestPermission(); }

// [通知治理] 允许的通知类型白名单：task（任务通知）/ system（系统通知）/ habitNudge（习惯提醒）/ reminder（失败与异常，常开）。
// 白名单之外的 type（历史上大量 info/warning/error/success 调用）在旧 gate 下从未生效，现显式拒绝并告警，防止"死调用"再次积累。
const TB_NOTIFY_TYPES = new Set(['task', 'system', 'habitNudge', 'reminder']);

// [v4.5.6-Android] 混合开发适配版通知函数
async function showNotification(title, body, type) {
    // [v9.12.1] 防御性处理：防止对象被直接显示为 [object Object]
    if (title !== null && typeof title === 'object') {
        console.warn('[showNotification] 收到对象类型 title，已序列化。调用栈:', new Error().stack);
        const serializer = (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler._serializeErrorMessage)
            ? MutationFailureHandler._serializeErrorMessage.bind(MutationFailureHandler)
            : null;
        title = serializer?.(title)
            || (() => { try { return JSON.stringify(title); } catch (_) { return null; } })()
            || String(title)
            || '通知';
    } else {
        title = String(title ?? '通知');
    }
    if (body !== null && typeof body === 'object') {
        console.warn('[showNotification] 收到对象类型 body，已序列化。调用栈:', new Error().stack);
        const serializer = (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler._serializeErrorMessage)
            ? MutationFailureHandler._serializeErrorMessage.bind(MutationFailureHandler)
            : null;
        body = serializer?.(body)
            || (() => { try { return JSON.stringify(body); } catch (_) { return null; } })()
            || String(body)
            || '';
    } else {
        body = String(body ?? '');
    }

    const isTestNotification = title === '✅ 测试通知';

    // 1. 检查应用内设置开关（[通知治理] 白名单 gate：task/system 受两个新开关控制，habitNudge 受习惯提醒开关控制，reminder 常开）
    if (!isTestNotification) {
        if (!TB_NOTIFY_TYPES.has(type)) {
            console.warn(`[showNotification] 未知通知类型 "${type}"，已丢弃（允许：task/system/habitNudge/reminder）：${title}`);
            return;
        }
        if (type === 'task' && !notificationSettings.taskNotifyEnabled) {
            return;
        }
        if (type === 'system' && !notificationSettings.systemNotifyEnabled) {
            return;
        }
        if (type === 'habitNudge' && !notificationSettings.habitNudgeEnabled) {
            return;
        }
        // reminder（失败/同步异常类）不受任何开关控制，常开
    }
    
    // 2. 核心修改：检查是否存在 Android 原生接口
    if (window.Android && window.Android.showNotification) {
        console.log('Calling Android Native Notification');
        // 直接调用 Java 定义的接口
        window.Android.showNotification(title, body);
        return;
    }
    
    // 3. 降级回退：如果是浏览器环境，继续使用 Service Worker
    if (!('Notification' in window) || !('serviceWorker' in navigator) || Notification.permission !== 'granted') {
        return; 
    }
    
    try {
        const registration = await navigator.serviceWorker.ready;
        await registration.showNotification(title, { body: body, icon: 'icon-192.png' });
    } catch (error) {
        console.error(`Failed to show notification "${title}". Error:`, error);
    }
}

async function sendTestNotification() {
    // [v4.5.6-Android] 核心适配：优先检查是否在安卓 App 中
    if (window.Android && window.Android.showNotification) {
        // 如果是安卓环境，直接发送，跳过后面的 PWA 检查
        console.log('Triggering Android Test Notification');
        // 直接调用之前改好的 showNotification 函数
        showNotification('✅ 测试通知', '如果看到此消息，说明您的通知功能工作正常！', 'system');
        showAlert('指令已发送至 Android 系统！\n若未收到通知请授予相关权限。', '测试通知');
        return;
    }

    // === 以下是原本的 PWA 网页版逻辑 (保持不变作为后备) ===
    if (!('Notification' in window) || !('serviceWorker' in navigator)) { showAlert('此浏览器不支持 PWA 通知功能。'); return; }
    if (Notification.permission === 'denied') { showAlert('通知权限已被拒绝。请在您的浏览器或系统设置中为本站重新开启通知权限。'); return; }
    if (Notification.permission === 'default') { const permission = await Notification.requestPermission(); if (permission !== 'granted') { showAlert('您拒绝了通知权限。请在浏览器设置中手动开启。'); return; } }
    try { await showNotification('✅ 测试通知', '如果看到此消息，说明您的通知功能工作正常！', 'system'); showAlert('测试通知已成功发送！请检查您的系统通知。', '测试通知'); } catch (error) { showAlert(`发送通知时出错：\n${error.message}\n\n请检查浏览器控制台获取详细信息。`, '错误'); }
}
	// [v4.6.1] 悬浮窗开关逻辑
// [v7.1.7] 通知设置改为纯本地存储，不再同步到云端
// [v9.17.6] 悬浮窗全局开关已删除：仅保留任务级别独立设置，全局变量 floatingTimer 同步移除
// [通知治理] 「常规通知」拆分为两个独立开关：任务通知 / 系统通知（纯本地存储，仅本机生效）
function toggleTaskNotifications() { 
    notificationSettings.taskNotifyEnabled = document.getElementById('taskNotifyToggle').checked; 
    if (notificationSettings.taskNotifyEnabled && Notification.permission === 'default') requestNotificationPermission(); 
    saveNotificationSettings(); 
}
function toggleSystemNotifications() { 
    notificationSettings.systemNotifyEnabled = document.getElementById('systemNotifyToggle').checked; 
    if (notificationSettings.systemNotifyEnabled && Notification.permission === 'default') requestNotificationPermission(); 
    saveNotificationSettings(); 
}

// [v9.42.1] 功能设置 · TimeBot 总开关（与外观配置同存 tb_bot_config.enabled，默认开）
function toggleTimeBotEnabled() {
    const el = document.getElementById('timeBotEnabledToggle');
    const on = !!(el && el.checked);
    if (typeof TimeBot !== 'undefined' && TimeBot.setEnabled) TimeBot.setEnabled(on);
}

function updateTimeBotToggleUI() {
    const el = document.getElementById('timeBotEnabledToggle');
    if (!el) return;
    let enabled = true;
    try {
        const raw = localStorage.getItem('tb_bot_config');
        if (raw) {
            const cfg = JSON.parse(raw);
            if (cfg && cfg.enabled === false) enabled = false;
        }
    } catch (e) {}
    el.checked = enabled;
}
function toggleHabitNudge() { 
    notificationSettings.habitNudgeEnabled = document.getElementById('habitNudgeToggle').checked; 
    if (notificationSettings.habitNudgeEnabled && Notification.permission === 'default') requestNotificationPermission(); 
    saveNotificationSettings(); 
}
function updateHabitNudgeTime() { 
    notificationSettings.habitNudgeTime = document.getElementById('habitNudgeTime').value; 
    saveNotificationSettings(); 
}

// [v4.5.3] FIX: This function now correctly reflects the loaded state
// [v7.1.6] 已删除长时间运行提醒相关 UI 更新
// [v7.11.2] 添加空值检查，防止 DOM 未就绪时异常中断后续初始化
// [v9.17.6] 移除悬浮窗全局开关（floatingTimer）与保活服务开关（keepAliveServiceToggle）的 UI 同步
function updateNotificationSettingsUI() { 
    const taskToggle = document.getElementById('taskNotifyToggle');
    if (taskToggle) taskToggle.checked = notificationSettings.taskNotifyEnabled;

    const systemToggle = document.getElementById('systemNotifyToggle');
    if (systemToggle) systemToggle.checked = notificationSettings.systemNotifyEnabled;
    
    const habitNudgeToggle = document.getElementById('habitNudgeToggle');
    if (habitNudgeToggle) habitNudgeToggle.checked = notificationSettings.habitNudgeEnabled;
    
    const habitNudgeTime = document.getElementById('habitNudgeTime');
    if (habitNudgeTime) habitNudgeTime.value = notificationSettings.habitNudgeTime;
    // [dt-wheel] 回填后同步滚轮显示
    if (typeof __dtwRefresh === 'function') __dtwRefresh('habitNudgeTime');
    
    updateTimeBotToggleUI();
    updatePermissionStatusUI();
}

function updateStartupBackgroundSettingsUI() {
    const toggle = document.getElementById('bootAutoStartToggle');
    const enabled = !!startupBackgroundSettings.bootAutoStartEnabled;

    if (toggle) toggle.checked = enabled;

    updateSettingsSectionOrder();
}

function toggleBootAutoStart() {
    const toggle = document.getElementById('bootAutoStartToggle');
    startupBackgroundSettings.bootAutoStartEnabled = !!(toggle && toggle.checked);
    saveStartupBackgroundSettings();
    // [权限管理调查] 写后回读校验：SharedPreferences 为唯一权威源；
    // 写入失败（或原生层未生效）时显示提示并把开关拨回真实值，避免"显示开、实际关"。
    if (window.Android?.isBootAutoStartEnabled) {
        try {
            const actual = !!Android.isBootAutoStartEnabled();
            if (actual !== startupBackgroundSettings.bootAutoStartEnabled) {
                startupBackgroundSettings.bootAutoStartEnabled = actual;
                showToast('开机自启设置保存失败，已恢复原状态');
            }
        } catch (e) {}
    }
    if (startupBackgroundSettings.bootAutoStartEnabled) {
        requestBootAutoStartAccess();
    }
    updateStartupBackgroundSettingsUI();
    updatePermissionStatusUI();
}

// [v9.17.6] 前台通知保活：复用 Android bridge（toggleKeepAliveService）并触发权限页刷新
// [前台通知保活] 与通知权限共用授权：通知不可用时准入拦截，不开启服务；
// 跳转复用通知权限的「去授权」入口（requestAppNotificationPermission），不另造一套。
function toggleKeepAlivePermission() {
    const toggle = document.getElementById('keepAlivePermissionToggle');
    const enabled = !!(toggle && toggle.checked);
    if (enabled) {
        // 通知状态取自原生真实查询（与通知权限行同一判定）；桥缺失/异常时不拦截，避免误伤
        let notifOk = true;
        try {
            if (typeof Android !== 'undefined' && typeof Android.hasPostNotificationPermission === 'function') {
                notifOk = !!Android.hasPostNotificationPermission();
            }
        } catch (e) { notifOk = true; }
        if (!notifOk) {
            if (toggle) toggle.checked = false;
            showToast('通知权限未开启，前台通知保活无法生效');
            requestAppNotificationPermission();
            setTimeout(updatePermissionStatusUI, 800);
            return;
        }
    }
    if (window.Android && typeof Android.toggleKeepAliveService === 'function') {
        Android.toggleKeepAliveService(enabled);
    } else {
        console.warn('[toggleKeepAlivePermission] Android bridge not available');
    }
    // 立即刷新一次，等待原生层异步通知后再次刷新
    setTimeout(updatePermissionStatusUI, 600);
}

function updatePermissionStatusUI() {
    const section = document.getElementById('permissionSection');
    if (!section) return;

    const setStatus = (id, text, color) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = text;
        el.style.color = color || '';
    };

    const setPermissionItemStatus = (key, granted) => {
        const item = section.querySelector(`[data-permission-item][data-permission-key="${key}"]`);
        const pendingList = document.getElementById('permissionPendingList');
        const grantedList = document.getElementById('permissionGrantedList');
        if (!item || !pendingList || !grantedList) return;
        item.style.display = '';
        const target = granted ? grantedList : pendingList;
        if (item.parentElement !== target) {
            target.appendChild(item);
        }
    };
    // [权限对账] 查不到/原生方法缺失时，绝不把该项塞进「已授予权限」——留在待办区显示"未知"
    const markPermissionUnknown = (key) => {
        const item = section.querySelector(`[data-permission-item][data-permission-key="${key}"]`);
        if (!item) return;
        item.style.display = '';
        const pendingList = document.getElementById('permissionPendingList');
        if (pendingList && item.parentElement !== pendingList) pendingList.appendChild(item);
    };
    // [权限对账] PWA 没有这些 Android 能力，整行隐藏，避免出现无意义的"不适用"
    const hidePermissionItem = (key) => {
        const item = section.querySelector(`[data-permission-item][data-permission-key="${key}"]`);
        if (item) item.style.display = 'none';
    };

    const isAndroid = typeof Android !== 'undefined';
    const C_POS = 'var(--color-positive)', C_NEG = 'var(--color-spend)', C_MUTED = 'var(--text-color-light)';
    // [权限对账] 单个检测函数抛异常时只影响本项（显示"未知"），不得中断后续项刷新——
    // 否则后面的项会保留上一次的旧值，旧值可能就是"已授权"，形成假报。
    const probe = (fn) => {
        try { return { ok: !!fn(), known: true }; }
        catch (e) { console.warn('[permission] 检测异常:', e); return { ok: false, known: false }; }
    };

    if (isAndroid && Android.hasUsageStatsPermission) {
        const r = probe(() => Android.hasUsageStatsPermission());
        if (r.known) {
            setStatus('usageAccessStatus', r.ok ? '已授权' : '未授权', r.ok ? C_POS : C_NEG);
            setPermissionItemStatus('usage', r.ok);
        } else {
            setStatus('usageAccessStatus', '未知', C_MUTED);
            markPermissionUnknown('usage');
        }
    } else if (isAndroid) {
        setStatus('usageAccessStatus', '未知', C_MUTED);
        markPermissionUnknown('usage');
    } else {
        setStatus('usageAccessStatus', '不适用', C_MUTED);
        hidePermissionItem('usage');
    }

    if (isAndroid && Android.canDrawOverlays) {
        const r = probe(() => Android.canDrawOverlays());
        if (r.known) {
            setStatus('overlayPermissionStatus', r.ok ? '已授权' : '未授权', r.ok ? C_POS : C_NEG);
            setPermissionItemStatus('overlay', r.ok);
        } else {
            setStatus('overlayPermissionStatus', '未知', C_MUTED);
            markPermissionUnknown('overlay');
        }
    } else if (isAndroid) {
        setStatus('overlayPermissionStatus', '未知', C_MUTED);
        markPermissionUnknown('overlay');
    } else {
        setStatus('overlayPermissionStatus', '不适用', C_MUTED);
        hidePermissionItem('overlay');
    }

    if (isAndroid && Android.hasPostNotificationPermission) {
        // [权限管理调查] 原生层已同时检查 13+ 运行时权限与「通知总开关」，
        // 关掉总开关时这里会显示未启用，避免"已授权却收不到通知"的误导。
        const r = probe(() => Android.hasPostNotificationPermission());
        if (r.known) {
            setStatus('notificationPermissionStatus', r.ok ? '已授权' : '未启用', r.ok ? C_POS : C_NEG);
            setPermissionItemStatus('notification', r.ok);
        } else {
            setStatus('notificationPermissionStatus', '未知', C_MUTED);
            markPermissionUnknown('notification');
        }
    } else if (isAndroid) {
        // [权限对账] Android 端桥接方法缺失时，绝不退回 JS 的 Notification.permission——
        // WebView 里该值不等价于系统真实通知开关，会形成第二套判定 → 显示"未知"。
        setStatus('notificationPermissionStatus', '未知', C_MUTED);
        markPermissionUnknown('notification');
    } else if ('Notification' in window) {
        const ok = Notification.permission === 'granted';
        const status = Notification.permission === 'default' ? '未询问' : (ok ? '已授权' : '被拒绝');
        setStatus('notificationPermissionStatus', status, ok ? C_POS : C_NEG);
        setPermissionItemStatus('notification', ok);
    } else {
        setStatus('notificationPermissionStatus', '不适用', C_MUTED);
        hidePermissionItem('notification');
    }

    if (isAndroid && Android.canScheduleExactAlarms) {
        const r = probe(() => Android.canScheduleExactAlarms());
        if (r.known) {
            // [精准闹钟对账] Android 13+ 本应用声明了 USE_EXACT_ALARM（安装即授予），
            // 系统里没有可操作的开关，但功能确实可用 → 文案不能只说"已授权"，并隐藏无效的"去授权"。
            const alwaysGranted = (typeof Android.hasUseExactAlarmPermission === 'function')
                && probe(() => Android.hasUseExactAlarmPermission()).ok;
            setStatus('exactAlarmStatus',
                alwaysGranted ? '系统默认允许' : (r.ok ? '已授权' : '未授权'),
                r.ok ? C_POS : C_NEG);
            setPermissionItemStatus('exact-alarm', r.ok);
            const authBtn = document.getElementById('exactAlarmAuthBtn');
            if (authBtn) {
                authBtn.style.display = alwaysGranted ? 'none' : '';
                authBtn.disabled = !!alwaysGranted;
            }
        } else {
            setStatus('exactAlarmStatus', '未知', C_MUTED);
            markPermissionUnknown('exact-alarm');
        }
    } else if (isAndroid) {
        setStatus('exactAlarmStatus', '未知', C_MUTED);
        markPermissionUnknown('exact-alarm');
    } else {
        setStatus('exactAlarmStatus', '不适用', C_MUTED);
        hidePermissionItem('exact-alarm');
    }

    // [批次5] 勿扰访问权限（闹钟穿透勿扰依赖）
    if (isAndroid && Android.isNotificationPolicyAccessGranted) {
        const r = probe(() => Android.isNotificationPolicyAccessGranted());
        if (r.known) {
            setStatus('dndAccessStatus', r.ok ? '已授权' : '未授权', r.ok ? C_POS : C_NEG);
            setPermissionItemStatus('dnd', r.ok);
            // [权限管理调查] 渠道的 setBypassDnd 在建渠道时落定，补授权不追溯生效 →
            // 授权状态下让原生层自愈一次（已生效时是 no-op，可安全重复调用）
            if (r.ok) {
                try { Android.ensureAlarmChannelDndBypass?.(); } catch (e) {}
            }
        } else {
            setStatus('dndAccessStatus', '未知', C_MUTED);
            markPermissionUnknown('dnd');
        }
    } else if (isAndroid) {
        setStatus('dndAccessStatus', '未知', C_MUTED);
        markPermissionUnknown('dnd');
    } else {
        setStatus('dndAccessStatus', '不适用', C_MUTED);
        hidePermissionItem('dnd');
    }

    if (isAndroid && Android.isIgnoringBatteryOptimizations) {
        const r = probe(() => Android.isIgnoringBatteryOptimizations());
        if (r.known) {
            setStatus('batteryOptStatus', r.ok ? '已加入白名单' : '未加入', r.ok ? C_POS : C_NEG);
            setPermissionItemStatus('battery', r.ok);
        } else {
            setStatus('batteryOptStatus', '未知', C_MUTED);
            markPermissionUnknown('battery');
        }
    } else if (isAndroid) {
        setStatus('batteryOptStatus', '未知', C_MUTED);
        markPermissionUnknown('battery');
    } else {
        setStatus('batteryOptStatus', '不适用', C_MUTED);
        hidePermissionItem('battery');
    }

    // [v7.14.1] 桌面小组件：能力检测（桌面是否支持一键添加），不是权限，不参与归类
    if (isAndroid && Android.canAddWidget) {
        const ok = Android.canAddWidget();
        setStatus('widgetPermissionStatus', ok ? '支持' : '不支持', ok ? 'var(--color-positive)' : 'var(--text-color-light)');
    } else {
        setStatus('widgetPermissionStatus', isAndroid ? '不支持' : '不适用', 'var(--text-color-light)');
    }

    // 开机自启动：本 App 的设置开关，不是系统权限，不参与归类
    if (isAndroid) {
        const enabled = !!startupBackgroundSettings.bootAutoStartEnabled;
        // [品牌适配层] 有厂商自启管理页 → 提示需在系统里再允许一次；无（原生 ROM）→ 无需设置并隐藏按钮
        const hasMgr = (typeof Android.hasVendorStartupManager === 'function')
            && probe(() => Android.hasVendorStartupManager()).ok;
        const bootBtn = document.getElementById('bootAutoStartBtn');
        if (bootBtn) bootBtn.style.display = hasMgr ? '' : 'none';
        setStatus('bootAutoStartStatus',
            enabled ? (hasMgr ? '已开启 · 需在系统允许' : '已开启 · 系统无需设置') : '已关闭',
            enabled ? 'var(--color-positive)' : 'var(--color-spend)');
    } else {
        setStatus('bootAutoStartStatus', '不适用', 'var(--text-color-light)');
    }

    // [v9.17.6] 前台通知保活：检查原生服务状态，并与通知权限联动
    // [权限管理调查] 本行已无 data-permission-key（固定行，不进折叠区），删除两处失效的归类调用
    if (isAndroid && Android.isKeepAliveServiceEnabled) {
        const kaEnabled = !!Android.isKeepAliveServiceEnabled();
        // 通知不可用时前台服务名不副实：不静默停服务，但状态必须明确"不生效"
        let notifOk = true;
        if (typeof Android.hasPostNotificationPermission === 'function') {
            const rn = probe(() => Android.hasPostNotificationPermission());
            notifOk = rn.known ? rn.ok : true;
        }
        let kaText, kaColor;
        if (kaEnabled && !notifOk) { kaText = '通知关·不生效'; kaColor = 'var(--color-warning)'; }
        else if (kaEnabled) { kaText = '已开启'; kaColor = 'var(--color-positive)'; }
        else { kaText = '未开启'; kaColor = 'var(--color-spend)'; }
        setStatus('keepAliveStatus', kaText, kaColor);
        const kaToggle = document.getElementById('keepAlivePermissionToggle');
        if (kaToggle) kaToggle.checked = kaEnabled;
    } else {
        setStatus('keepAliveStatus', '不适用', 'var(--text-color-light)');
    }

    const grantedSection = document.getElementById('permissionGrantedSection');
    const grantedList = document.getElementById('permissionGrantedList');
    if (grantedSection && grantedList) {
        const hasGranted = grantedList.children.length > 0;
        grantedSection.style.display = hasGranted ? '' : 'none';
    }

    updateSettingsSectionOrder();
}

// [v7.11.3] 设置页模块顺序（权限全授权 + 均衡模式开启时下移）
const settingsSectionOrderState = {
    permission: null,
    balance: null
};

function rememberSettingsSectionPosition(key, element) {
    if (!element || settingsSectionOrderState[key]) return;
    settingsSectionOrderState[key] = {
        parent: element.parentElement,
        next: element.nextElementSibling
    };
}

function restoreSettingsSectionPosition(key, element) {
    const state = settingsSectionOrderState[key];
    if (!element || !state || !state.parent) return;
    state.parent.insertBefore(element, state.next || null);
}

function areAllPermissionsGranted() {
    const pendingList = document.getElementById('permissionPendingList');
    if (!pendingList) return false;
    return pendingList.children.length === 0;
}

function updateSettingsSectionOrder() {
    const permissionSection = document.getElementById('permissionSection');
    const balanceSection = document.getElementById('balanceModeSection');
    const helpSection = document.getElementById('helpSection');
    const aboutSection = document.querySelector('.about-section');
    if (!permissionSection || !balanceSection || !helpSection || !aboutSection) return;

    rememberSettingsSectionPosition('permission', permissionSection);
    rememberSettingsSectionPosition('balance', balanceSection);

    const parent = aboutSection.parentElement;
    if (!parent) return;

    if (areAllPermissionsGranted()) {
        parent.insertBefore(permissionSection, aboutSection);
        if (balanceMode.enabled || (typeof turboMode !== 'undefined' && turboMode.enabled)) {
            parent.insertBefore(balanceSection, aboutSection);
        } else {
            restoreSettingsSectionPosition('balance', balanceSection);
        }
    } else {
        restoreSettingsSectionPosition('permission', permissionSection);
        restoreSettingsSectionPosition('balance', balanceSection);
    }
}

// [v9.36.3] Shizuku 极速授权助手
// 两手准备：Shizuku Server 运行且已授权应用时，一键下发对应 appops 权限并自查确认；
// 任一环节不可用/失败 → 返回 false，由调用方降级到原有普通设置引导。
// opName: appops 操作名；checkFn: 返回是否已具备该权限。
function tryShizukuFastGrant(opName, checkFn) {
    try {
        if (typeof window.Android === 'undefined') return Promise.resolve(false);
        if (typeof Android.isShizukuRunning !== 'function') return Promise.resolve(false);
        if (!Android.isShizukuRunning()) return Promise.resolve(false);
        if (!Android.isShizukuPermissionGranted()) {
            // 首次使用：先在 Shizuku 中授权本应用（一次性），用户允许后再次触发即可下发
            Android.requestShizukuPermission();
            return Promise.resolve(false);
        }
        Android.tryGrantViaShizuku(opName);
        return new Promise((resolve) => {
            let tries = 0;
            const timer = setInterval(() => {
                tries++;
                if (tries > 20) { clearInterval(timer); resolve(false); }
                else if (checkFn()) { clearInterval(timer); resolve(true); }
            }, 150);
        });
    } catch (e) {
        return Promise.resolve(false);
    }
}

function requestBootAutoStartAccess() {
    // [权限对账] 该行已改为固定行（不再带 data-permission-item），选择器只按 key 定位
    const startupItem = document.querySelector('[data-permission-key="startup-background"]');
    if (startupItem) {
        startupItem.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (window.Android?.openBootAutoStartSettings) {
        const r = Android.openBootAutoStartSettings(); // "manager" | "details" | "none"
        if (r === 'none') {
            showToast('当前系统无自启动管控，无需设置');
        } else {
            // Java 侧已在 details 分支打开应用信息页，这里只给该品牌的路径指引
            const guide = (typeof Android.getBootAutoStartGuide === 'function')
                ? Android.getBootAutoStartGuide() : '请在系统设置中允许自启动';
            showToast(guide);
        }
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    if (window.Android?.openAppDetailsSettings) {
        Android.openAppDetailsSettings();
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    showAlert('该功能仅在 Android 应用中可用。');
}

async function requestUsageAccessPermission() {
    if (await tryShizukuFastGrant('GET_USAGE_STATS', () => window.Android?.hasUsageStatsPermission?.())) {
        updatePermissionStatusUI(); return;
    }
    if (window.Android?.openUsageAccessSettings) {
        Android.openUsageAccessSettings();
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    showAlert('该功能仅在 Android 应用中可用。');
}

async function requestOverlayPermission() {
    if (await tryShizukuFastGrant('SYSTEM_ALERT_WINDOW', () => window.Android?.canDrawOverlays?.())) {
        updatePermissionStatusUI(); return;
    }
    if (window.Android?.openOverlaySettings) {
        Android.openOverlaySettings();
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    showAlert('该功能仅在 Android 应用中可用。');
}

async function requestAppNotificationPermission() {
    if (await tryShizukuFastGrant('POST_NOTIFICATION', () => window.Android?.hasPostNotificationPermission?.())) {
        updatePermissionStatusUI(); return;
    }
    if (window.Android?.openAppNotificationSettings) {
        Android.openAppNotificationSettings();
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    if ('Notification' in window) {
        Notification.requestPermission().finally(() => setTimeout(updatePermissionStatusUI, 500));
        return;
    }
    showAlert('当前环境不支持通知权限设置。');
}

async function requestExactAlarmPermission() {
    if (await tryShizukuFastGrant('SCHEDULE_EXACT_ALARM', () => window.Android?.canScheduleExactAlarms?.())) {
        updatePermissionStatusUI(); return;
    }
    if (window.Android?.openExactAlarmSettings) {
        Android.openExactAlarmSettings();
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    showAlert('该功能仅在 Android 应用中可用。');
}

// [批次5] 跳转勿扰访问设置
function requestDndAccessPermission() {
    if (window.Android?.openNotificationPolicySettings) {
        Android.openNotificationPolicySettings();
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    showAlert('该功能仅在 Android 应用中可用。');
}

function requestBatteryOptimizationPermission() {
    if (window.Android?.requestIgnoreBatteryOptimizations) {
        Android.requestIgnoreBatteryOptimizations();
        setTimeout(updatePermissionStatusUI, 1200);
        return;
    }
    showAlert('该功能仅在 Android 应用中可用。');
}

// [v7.14.1] 请求桌面小组件权限（显示引导）
function requestWidgetPermission() {
    showWidgetPermissionModal();
}

// ========== [v5.10.0] 卡片堆叠系统 ==========

const CARD_STACK_STATE_KEY = 'cardStackExpanded';

// [v7.3.4] 手势滑动状态
let cardStackSwipe = {
    startY: 0,
    startX: 0,
    active: false,
    startTime: 0,
    handled: false
};

// [v7.4.0] 余额卡片触摸点击处理 - 修复移动端点击无响应问题
function handleBalanceCardTap(e) {
    // 如果卡片滑动手势被处理了，不触发点击
    if (cardStackSwipe.handled) return;
    // 检查是否是短触摸（点击），而不是滑动
    const deltaTime = Date.now() - cardStackSwipe.startTime;
    if (deltaTime < 300 && Math.abs(cardStackSwipe.startY - e.changedTouches[0].clientY) < 15) {
        showTodayDetails();
    }
}

// [v7.3.4] 内联事件处理函数 - 卡片堆叠手势
function handleCardStackTouchStart(e) {
    if (e.touches.length !== 1) return;
    cardStackSwipe.startY = e.touches[0].clientY;
    cardStackSwipe.startX = e.touches[0].clientX;
    cardStackSwipe.startTime = Date.now();
    cardStackSwipe.active = true;
    cardStackSwipe.handled = false;
}

function handleCardStackTouchMove(e) {
    if (!cardStackSwipe.active || cardStackSwipe.handled) return;
    if (e.touches.length !== 1) return;
    
    const deltaY = e.touches[0].clientY - cardStackSwipe.startY;
    const deltaX = e.touches[0].clientX - cardStackSwipe.startX;
    
    if (Math.abs(deltaY) > 25 && Math.abs(deltaY) > Math.abs(deltaX) * 1.2) {
        // 检查是否有任意卡片处于展开状态
        const hasAnyExpanded = isAnyCardExpanded();
        
        if (deltaY < -25 && hasAnyExpanded) {
            setAllCardsState(false);
            cardStackSwipe.handled = true;
            cardStackSwipe.active = false;
        } else if (deltaY > 25 && !isAllCardsExpanded()) {
            // [v7.16.0] 修复：只要有未展开的卡片就展开全部（原条件 !hasAnyExpanded 导致部分展开时无法下滑展开）
            setAllCardsState(true);
            cardStackSwipe.handled = true;
            cardStackSwipe.active = false;
        }
    }
}

function handleCardStackTouchEnd(e) {
    if (!cardStackSwipe.active || cardStackSwipe.handled) {
        cardStackSwipe.active = false;
        return;
    }
    
    const endY = e.changedTouches[0].clientY;
    const endX = e.changedTouches[0].clientX;
    const deltaY = endY - cardStackSwipe.startY;
    const deltaX = endX - cardStackSwipe.startX;
    const deltaTime = Date.now() - cardStackSwipe.startTime;
    
    if (Math.abs(deltaY) > 20 && Math.abs(deltaY) > Math.abs(deltaX) && deltaTime < 500) {
        const hasAnyExpanded = isAnyCardExpanded();
        
        if (deltaY < 0 && hasAnyExpanded) {
            setAllCardsState(false);
            cardStackSwipe.handled = true;
        } else if (deltaY > 0 && !isAllCardsExpanded()) {
            // [v7.16.0] 修复：同上，部分展开时也允许下滑展开全部
            setAllCardsState(true);
            cardStackSwipe.handled = true;
        }
    }
    
    cardStackSwipe.active = false;
}

// 初始化卡片堆叠 - [v7.4.0] 独立展开状态
function initCardStack() {
    const cardStack = document.getElementById('cardStack');
    const container = document.getElementById('stackedCardsContainer');
    if (!cardStack) return;
    
    // [v7.4.0] 读取各卡片独立的展开状态，默认展开
    const savedStates = JSON.parse(localStorage.getItem('cardExpandedStates') || '{}');
    
    // 屏幕时间卡片
    const screenTimeWrapper = document.getElementById('screenTimeWrapper');
    const stExpanded = savedStates.screenTime === true; // [v9.29.1] 默认收起
    if (screenTimeWrapper) {
        screenTimeWrapper.classList.toggle('expanded', stExpanded);
    }
    // 容器的margin只由屏幕时间卡片状态决定
    if (container) {
        container.classList.toggle('st-expanded', stExpanded);
    }
    
    // 睡眠卡片
    const sleepWrapper = document.getElementById('sleepCardWrapper');
    if (sleepWrapper) {
        const sleepExpanded = savedStates.sleep === true; // [v9.29.1] 默认收起
        sleepWrapper.classList.toggle('expanded', sleepExpanded);
    }
    
    // [v9.29.1] 初始化展开状态后，同步容器的 st-expanded 和 first-visible-card
    // 修复：首次启动时 initCardStack 在 updateStackedContainerVisibility 之后执行，
    // 导致容器状态未反映实际卡片展开状态（屏幕时间隐藏+睡眠展开时缺少 st-expanded）
    if (typeof updateStackedContainerVisibility === 'function') {
        updateStackedContainerVisibility();
    }
    
    // [v7.18.0] 初始化时更新卡片交错渐变方向
    updateCardGradientDirections();
}

// [v7.4.0] 保存单个卡片的展开状态
function saveCardExpandedState(cardKey, expanded) {
    const savedStates = JSON.parse(localStorage.getItem('cardExpandedStates') || '{}');
    savedStates[cardKey] = expanded;
    localStorage.setItem('cardExpandedStates', JSON.stringify(savedStates));
}

// [v7.4.0] 检查是否有任意卡片处于展开状态
function isAnyCardExpanded() {
    const screenTimeWrapper = document.getElementById('screenTimeWrapper');
    const sleepWrapper = document.getElementById('sleepCardWrapper');
    // [v7.15.0] 添加新时间余额卡片检查
    const balanceCardFinance = document.getElementById('balanceCardFinance');
    
    const stExpanded = screenTimeWrapper && screenTimeWrapper.classList.contains('expanded');
    const sleepExpanded = sleepWrapper && sleepWrapper.style.display !== 'none' && sleepWrapper.classList.contains('expanded');
    // [v7.15.0] 新时间余额卡片仅在金融系统开启时检查
    const balanceExpanded = balanceCardFinance && 
                           !balanceCardFinance.classList.contains('hidden') && 
                           balanceCardFinance.classList.contains('expanded');
    
    return stExpanded || sleepExpanded || balanceExpanded;
}

// [v7.16.0] 检查是否所有可见卡片都已展开
function isAllCardsExpanded() {
    const screenTimeWrapper = document.getElementById('screenTimeWrapper');
    const sleepWrapper = document.getElementById('sleepCardWrapper');
    const balanceCardFinance = document.getElementById('balanceCardFinance');
    
    // 收集所有可见卡片的展开状态
    const cards = [];
    if (screenTimeWrapper) cards.push(screenTimeWrapper.classList.contains('expanded'));
    if (sleepWrapper && sleepWrapper.style.display !== 'none') cards.push(sleepWrapper.classList.contains('expanded'));
    if (balanceCardFinance && !balanceCardFinance.classList.contains('hidden')) cards.push(balanceCardFinance.classList.contains('expanded'));
    
    // 没有可见卡片时视为全部展开（无需展开操作）
    if (cards.length === 0) return true;
    return cards.every(expanded => expanded);
}

// [v7.4.0] 手势滑动时控制所有卡片
function setAllCardsState(expanded) {
    const screenTimeWrapper = document.getElementById('screenTimeWrapper');
    const sleepWrapper = document.getElementById('sleepCardWrapper');
    const container = document.getElementById('stackedCardsContainer');
    // [v7.15.0] 新时间余额卡片
    const balanceCardFinance = document.getElementById('balanceCardFinance');
    
    if (screenTimeWrapper) {
        screenTimeWrapper.classList.toggle('expanded', expanded);
    }
    if (sleepWrapper && sleepWrapper.style.display !== 'none') {
        sleepWrapper.classList.toggle('expanded', expanded);
    }
    // [v7.15.0] 控制新时间余额卡片
    if (balanceCardFinance && !balanceCardFinance.classList.contains('hidden')) {
        balanceCardFinance.classList.toggle('expanded', expanded);
        // [v7.15.0] 同步更新全局展开状态变量
        isBalanceCardFinanceExpanded = expanded;
        localStorage.setItem('balanceCardFinanceExpanded', expanded);
    }
    // 容器的margin只由屏幕时间卡片状态决定
    if (container) {
        container.classList.toggle('st-expanded', expanded);
    }
    
    // 保存状态
    const savedStates = { screenTime: expanded, sleep: expanded };
    localStorage.setItem('cardExpandedStates', JSON.stringify(savedStates));
}

// 设置堆叠状态 (保留用于兼容)
function setCardStackState(expanded) {
    setAllCardsState(expanded);
}

// [v5.10.0] 屏幕时间卡片点击处理 - [v7.4.0] 独立展开/收起
function handleScreenTimeCardClick(event) {
    event.stopPropagation();
    const wrapper = document.getElementById('screenTimeWrapper');
    const container = document.getElementById('stackedCardsContainer');
    if (!wrapper) return;
    
    const isExpanded = wrapper.classList.contains('expanded');
    const header = document.getElementById('screenTimeHeader');
    const clickedHeader = header && header.contains(event.target);
    
    // 如果是收起状态，点击任何位置都展开
    // 如果是展开状态，点击header收起，点击body跳转详情
    if (!isExpanded) {
        // 收起状态，点击展开
        wrapper.classList.add('expanded');
        if (container) container.classList.add('st-expanded');
        saveCardExpandedState('screenTime', true);
    } else if (clickedHeader) {
        // 展开状态，点击header收起
        wrapper.classList.remove('expanded');
        if (container) container.classList.remove('st-expanded');
        saveCardExpandedState('screenTime', false);
    } else {
        // 点击body，跳转详情
        showScreenTimeDetails();
    }
}

// ========== [v7.4.0] 睡眠时间管理系统 ==========

let sleepDurationTimer = null; // 睡眠/午睡时长更新定时器

let sleepSettings = {
    enabled: true,                   // [v7.33.8] 默认开启睡眠追踪
    plannedBedtime: '23:00',         // [v9.8.0] 计划入睡时间
    plannedWakeTime: '08:00',        // [v9.8.0] 计划起床时间
    napPlanStart: '12:00',           // [v9.36.5] 小睡计划时段开始（仅条形图展示用）
    napPlanEnd: '14:00',             // [v9.36.5] 小睡计划时段结束（仅条形图展示用）
    targetDurationMinutes: 495,      // [v9.8.0] 目标睡眠时长(分钟) = 8h15m
    durationTolerance: 45,           // 时长容差(分钟)
    toleranceReward: 45,             // [v7.33.8] 容差内固定奖励(分钟)
    countdownSeconds: 30,            // [v7.11.3] 入睡倒计时(秒) - 固定值
    // [v7.33.9] showCard 已废弃，卡片可见性由 enabled 直接控制
    autoDetectWake: true,            // [v7.4.0] 自动检测解锁结束睡眠
    wakeDetectThreshold: 5,          // [v7.4.0] 解锁检测阈值(分钟)，超过此时长的解锁认为是起床
    // 奖惩倍率（默认1:1）
    earlyBedtimeRate: 0.5,           // [v7.33.8] 早睡奖励倍率
    lateBedtimeRate: 1,              // [v9.8.0] 晚睡惩罚倍率（1:1，不奖不罚）
    earlyWakeRate: 1,                // 早起奖励倍率
    lateWakeRate: 0.5,               // [v7.33.8] 晚起惩罚倍率
    durationDeviationRate: 1,        // 总时长偏离惩罚倍率
    // [v7.16.0] 统一睡眠模式 - 保留午睡参数（用于小睡检测后的结算）
    napDurationMinutes: 30,          // 小睡判定阈值(分钟)：低于此时长默认判定为小睡
    napMinDurationMinutes: 240,      // [v7.16.0] 夜间睡眠最小时长(分钟)：>=此值或入睡时段20:00-06:00判定为夜间
    napReward: 15,                   // 完成小睡奖励（分钟）
    napAlarmEnabled: true,           // [v7.8.1] 闹钟开关（小睡时使用）
    napVibrateEnabled: true,         // [v7.8.1] 振动开关
    nightAlarmMode: 'wakeTime',      // [v7.33.8] 夜间闹钟模式: 'none'关闭 / 'duration'按目标时长 / 'wakeTime'按计划起床时间
    // [v9.45.0] 闹钟三选一（互斥唯一入口）：'inapp' 应用内响铃 / 'system' 系统时钟闹钟 / 'off' 不启用
    alarmMode: 'inapp',
    sleepAlarmEnabled: true,         // 兼容旧字段：由 alarmMode 派生（!== 'off'）
    autoSyncSystemAlarm: false,      // 兼容旧字段：由 alarmMode 派生（=== 'system'）
    // [v9.41.0] 实际睡眠数据：接收外部设备实测的入睡/醒来时刻。默认关闭 → 关闭时睡眠卡片与弹窗完全保持原状
    preciseSleepEnabled: false,
    // [v9.41.0] 睡眠「奖励依据」：同一夜同时有 记录睡眠 与 实际睡眠 时，按哪一条结算奖惩与统计。
    //   'record'（默认）= 记录睡眠（用户给的时刻）；'actual' = 实际睡眠（设备给的时刻）。
    //   依据那条不存在时回退用另一条。改动只影响之后的结算，不重算历史。
    sleepRewardBasis: 'record',
    // [v7.9.3] 分类标签
    earnCategory: null,              // 奖励分类，null 表示"系统"
    spendCategory: null,             // 惩罚分类，null 表示"系统"
    // [v7.7.0] 已废弃字段（保留以兼容旧数据加载）
    cardMode: 'auto',
    napEnabled: true,
    napMaxDurationMinutes: 60,
};

let sleepState = {
    isSleeping: false,             // [v7.16.0] 是否正在睡眠中（统一，不再区分午睡/夜间）
    sleepStartTime: null,          // 入睡开始时间
    lastSleepRecord: null,         // 上次睡眠记录
    missedPenaltyDates: [],        // [v7.5.3] 已废弃，保留兼容
    lastPenaltyCheckDate: null,    // [v7.7.0] 上次检查未操作惩罚的日期
    lastUpdated: 0,                // [v7.9.7] 状态更新时间戳，用于云端同步冲突解决
    // [v9.42.x-sync] 跨设备状态收敛字段（旧数据缺失时按兼容规则处理）
    sessionId: null,               // 本次睡眠会话唯一ID（结算幂等键）
    stateRev: 0,                   // 状态修订号：替代设备本地时钟做先后判定（D）
    lastSettledSessionId: null,    // 最近一次已结算会话（写云端，供其他端跳过重复结算）
    lastSettledAt: 0,              // 最近结算时间（毫秒）
    lastSettledStartTime: 0,       // 最近结算会话的入睡时刻（跨会话近似判重）
    pendingSleep: null,            // 倒计时中的"计划入睡"（跨设备可见 + 可被其他在线端做状态接管，F）
    // [v9.42.x-sync] 本机是否为"非发起端"：true = 该睡眠是其他设备的会话，本机只做状态接管。
    // 仅本地使用、不上传云端；非发起端接管期间的睡眠相关提示音一律静音（系统闹钟另由原生层兜底拦截）。
    remoteAdopted: false,
    // [v9.42.x-sync] 会话发起者 clientId（写云端、接管端透传），用于判定本机是否该发声
    initiatorClientId: null,
    // [v7.7.0] 已废弃字段（保留以兼容旧状态加载）
    isNapping: false,
    napStartTime: null,
    napTargetMinutes: null,
};

// 保存睡眠设置（本地 + 云端统一存储，不分设备）

// [v7.35.0] 自动结算通知系统 - 解析交易记录生成报告

// ========== [v9.5.x] AI 助手统一 UI ==========

// [v9.36.0] 旧时光对话窗口已彻底移除；AI 对话改由 Time Bot 对话浮窗承载（见 time-bot.js 的 openChat）


/**
 * 打开 AI 设置弹窗
 */
function showAIAssistantSettings() {
    if (!window.AI_ASSISTANT_SERVICE) {
        showToast('AI 助手服务未加载');
        return;
    }
    const settings = AI_ASSISTANT_SERVICE.getSettings();
    // [v9.37.2] 模型清单：仅保留套餐内混元 hy3（默认、免费、无需 Key）
    // 自费直连（MiniMax / Kimi）仅在本机已填 Key 时才出现，避免展示点不了的无效选项
    const modelOptions = [
        {
            value: 'hy3',
            provider: 'cloudbase',
            icon: '☁️',
            name: '混元 hy3',
            badge: '默认',
            desc: '套餐内免费 · 对话 / 报告主力'
        }
    ];
    try {
        if (AI_ASSISTANT_SERVICE.API_KEYS.minimax) {
            modelOptions.push({ value: 'MiniMax-M3', provider: 'minimax', icon: '🚀', name: 'MiniMax M3', badge: '自费', desc: '自填 Key · 百万上下文' });
        }
        if (AI_ASSISTANT_SERVICE.API_KEYS.kimi) {
            modelOptions.push({ value: 'kimi-k2.6', provider: 'kimi', icon: '🌙', name: 'Kimi K2.6', badge: '自费', desc: '自填 Key · 长文理解' });
        }
    } catch (e) { /* 读取本机 Key 失败时仅保留混元通道 */ }

    // [v9.37.1] 状态文案精简：已建立 → 只报同步时间；未建立 → 一句话引导
    const inited = !!settings.initStatus;
    const statusText = inited
        ? (settings.lastSyncAt ? '✅ 已记住你的习惯 · 上次同步 ' + formatAIReportDate(settings.lastSyncAt) : '✅ 已记住你的习惯')
        : '⚠️ 还没有记忆，初始化后 AI 才能懂你';

    const modal = document.createElement('div');
    modal.className = 'modal show';
    modal.style.zIndex = '10001';
    modal.dataset.aiSettingsModal = '1';
    modal.innerHTML = `
        <div class="modal-content ai-assistant-settings-modal">
            <div class="modal-header">
                <div class="modal-title">⚙️ AI 助手设置</div>
                <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
            </div>
            <div class="modal-body ai-assistant-settings-body">
                <div class="ai-settings-section">
                    <div class="ai-settings-head">
                        <span class="ai-settings-section-title">模型</span>
                        <span class="ai-settings-head-note">混元通道免费，建议保持</span>
                    </div>
                    <div class="ai-model-list" id="aiModelCards">
                        ${modelOptions.map(m => `
                            <div class="ai-model-row ${settings.model === m.value ? 'selected' : ''}" data-value="${m.value}" data-provider="${m.provider}">
                                <span class="ai-model-row-icon">${m.icon}</span>
                                <span class="ai-model-row-main">
                                    <span class="ai-model-row-name">${m.name}${m.badge ? `<span class="ai-model-badge">${m.badge}</span>` : ''}</span>
                                    <span class="ai-model-row-desc">${m.desc}</span>
                                </span>
                                <span class="ai-model-row-check">✓</span>
                            </div>
                        `).join('')}
                    </div>
                </div>

                <div class="ai-settings-section">
                    <div class="ai-settings-head">
                        <span class="ai-settings-section-title">记忆</span>
                        <span class="ai-memory-badge ${inited ? 'ok' : ''}">${inited ? '已建立' : '未建立'}</span>
                    </div>
                    <div class="ai-memory-status" id="aiMemoryStatus">${statusText}</div>
                    <div class="ai-settings-actions">
                        ${inited
                            ? `<button class="btn" id="aiViewBrainBtn" onclick="viewAIBrainProfile()">👁️ 查看画像</button>
                               <button class="btn btn-primary" id="aiRebuildBrainBtn" onclick="rebuildAIBrainPortrait()">🌱 重新认识我</button>`
                            : `<button class="btn btn-primary" id="aiInitBrainBtn" onclick="initAIAssistantBrain()">🧠 初始化 AI 大脑</button>`}
                    </div>
                    <div class="ai-memory-hint">${inited
                        ? '“重新认识我”会重新分析全部数据并更新画像，约 1-3 分钟。'
                        : '初始化会分析你的全部数据并长期记住你的习惯，约 1-3 分钟。'}</div>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

    // [v9.37.1] 模型选择只绑定模型行
    document.querySelectorAll('#aiModelCards .ai-model-row').forEach(row => {
        row.onclick = () => {
            document.querySelectorAll('#aiModelCards .ai-model-row').forEach(r => r.classList.remove('selected'));
            row.classList.add('selected');
            const opt = modelOptions.find(m => m.value === row.dataset.value);
            AI_ASSISTANT_SERVICE.saveSettings({ model: row.dataset.value, provider: row.dataset.provider });
            showToast(`已切换到 ${opt ? opt.name : row.dataset.value}`);
        };
    });
}

/**
 * [v9.37.1] 收起 AI 设置弹窗：动作成功后再弹出结果弹窗，避免两层弹窗叠在一起
 */
function closeAISettingsModal() {
    try {
        const el = document.querySelector('.modal[data-ai-settings-modal]');
        if (el) el.remove();
    } catch (e) { /* 忽略 */ }
}

async function initAIAssistantBrain() {
    console.log('[AI_ASSISTANT_UI] 点击初始化 AI 大脑');
    if (!window.AI_ASSISTANT_SERVICE || !AI_ASSISTANT_SERVICE.initBrain) {
        showToast('AI 助手服务未加载');
        return;
    }
    const btn = document.getElementById('aiInitBrainBtn');
    // [v9.36.0] 初始化期间禁用按钮并在按钮上显示进度提示，避免重复点击
    const prevText = btn ? btn.textContent : '';
    const startT = Date.now();
    const ticker = setInterval(() => {
        const secs = Math.round((Date.now() - startT) / 1000);
        if (btn) { btn.disabled = true; btn.textContent = `⏳ 正在分析数据 ${secs}s...`; }
    }, 1000);
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在收集数据...'; }

    const finish = (ok, msg) => {
        clearInterval(ticker);
        if (btn) { btn.disabled = false; btn.textContent = prevText || '🧠 初始化 AI 大脑'; }
        showToast((ok ? '✅ ' : '❌ ') + msg, ok ? 3000 : 5000);
    };

    try {
        showToast('🧠 开始初始化 AI 大脑...', 3000);
        const result = await AI_ASSISTANT_SERVICE.initBrain(true);
        console.log('[AI_ASSISTANT_UI] 初始化结果:', result);
        finish(true, result?.message || 'AI 大脑初始化成功');
        // [v9.37.1] 先收起设置弹窗，再展示画像结果，避免两层弹窗叠层
        closeAISettingsModal();
        // [v9.36.0] 初始化成功后展示画像结果，让用户直观看到 AI 记住了什么
        showBrainResultModal(result);
    } catch (error) {
        console.error('[AI_ASSISTANT_UI] 初始化失败:', error);
        finish(false, '初始化失败: ' + (error?.message || '未知错误'));
        // 失败时给出可操作指引
        setTimeout(() => showToast('若多次失败，请检查网络或稍后再试', 3000), 1800);
    }
}

/**
 * [v9.37.0] 重新认识我：生成双层画像（core 稳定层 / state 状态层）+ 语言证据
 * 与旧「初始化 AI 大脑」的区别：输入不只统计总量，还包含行为轨迹、任务命名、跨维度、矛盾与用户原话
 */
async function rebuildAIBrainPortrait() {
    console.log('[AI_ASSISTANT_UI] 点击生成双层画像');
    if (!window.AI_BRAIN || !AI_BRAIN.generate) { showToast('AI 认知层未加载'); return; }
    const btn = document.getElementById('aiRebuildBrainBtn');
    const prevText = btn ? btn.textContent : '';
    const startT = Date.now();
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在收集数据...'; }
    const ticker = setInterval(() => {
        const secs = Math.round((Date.now() - startT) / 1000);
        if (btn) { btn.disabled = true; btn.textContent = `⏳ 正在重新认识你 ${secs}s...`; }
    }, 1000);
    const restore = () => {
        clearInterval(ticker);
        if (btn) { btn.disabled = false; btn.textContent = prevText || '🌱 重新认识我（双层画像）'; }
    };
    try {
        const r = await AI_BRAIN.generate(true);
        restore();
        if (r && r.ok) {
            // [v9.37.1] 先收起设置弹窗，再展示画像，避免两层弹窗叠层
            closeAISettingsModal();
            showPortraitModalV2(r.portrait);
        } else if (r && r.skipped) {
            showToast('暂无可分析数据（先在首页记录几笔再试）', 3500);
        } else {
            showToast('❌ 画像生成失败：' + ((r && r.error) || '未知错误'), 4000);
        }
    } catch (e) {
        restore();
        showToast('❌ 画像生成失败: ' + (e && e.message ? e.message : '未知错误'), 4000);
    }
}

/**
 * [v9.37.0] 双层画像弹窗：每条结论带依据、可逐条删除、可整体重置（可解释/可纠正）
 */
function showPortraitModalV2(portrait) {
    try {
        const p = portrait || (window.AI_BRAIN && AI_BRAIN._readCache ? AI_BRAIN._readCache() : null);
        if (!p) { showToast('⚠️ 暂无画像，请先点“重新认识我”', 3500); return; }
        const html = (window.AI_BRAIN && AI_BRAIN.renderPortraitHtml)
            ? AI_BRAIN.renderPortraitHtml(p)
            : '<div class="brain-empty">画像渲染不可用</div>';
        const modal = document.createElement('div');
        modal.className = 'modal show';
        modal.style.zIndex = '10002';
        modal.dataset.portraitModal = '1';
        modal.innerHTML = `
            <div class="modal-content ai-assistant-settings-modal">
                <div class="modal-header">
                    <div class="modal-title">🧠 我的画像 · 双层认知</div>
                    <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
                </div>
                <div class="modal-body ai-assistant-settings-body" id="aiPortraitBody">${html}</div>
                <div class="ai-portrait-footer">
                    <button class="btn" onclick="rebuildAIBrainPortrait()">🔄 重新生成</button>
                    <button class="btn btn-danger" onclick="resetAIBrainPortrait()">🗑 重置画像</button>
                </div>
            </div>`;
        document.body.appendChild(modal);
        modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
        _bindPortraitDelete(modal);
    } catch (e) {
        console.error('[AI_ASSISTANT_UI] 展示双层画像失败:', e);
    }
}

// 逐条删除结论的事件绑定（重渲染后需重新调用）
function _bindPortraitDelete(modal) {
    if (!window.AI_BRAIN) return;
    modal.querySelectorAll('[data-brain-del]').forEach(btn => {
        btn.onclick = async () => {
            const ok = await AI_BRAIN.removeItem(btn.dataset.brainDel);
            if (ok) {
                const body = modal.querySelector('#aiPortraitBody');
                if (body) body.innerHTML = AI_BRAIN.renderPortraitHtml(AI_BRAIN._readCache());
                _bindPortraitDelete(modal);
            }
        };
    });
}

async function resetAIBrainPortrait() {
    if (!window.AI_BRAIN || !AI_BRAIN.reset) return;
    try {
        if (typeof confirm === 'function' && !confirm('重置后 AI 会忘掉当前画像（随时可重新生成），确定吗？')) return;
        const ok = await AI_BRAIN.reset();
        if (ok) {
            document.querySelectorAll('[data-portrait-modal]').forEach(m => m.remove());
        }
    } catch (e) {
        console.warn('[AI_ASSISTANT_UI] 重置画像失败:', e && e.message);
    }
}

/**
 * [v9.36.0] 查看已生成的 AI 画像（不触发重新分析，秒开）
 */
async function viewAIBrainProfile() {
    console.log('[AI_ASSISTANT_UI] 点击查看 AI 画像');
    if (!window.AI_ASSISTANT_SERVICE || !AI_ASSISTANT_SERVICE.getBrain) {
        showToast('AI 助手服务未加载');
        return;
    }
    showToast('⏳ 正在读取画像...', 2000);
    try {
        const brain = await AI_ASSISTANT_SERVICE.getBrain();
        // [v9.37.0] 优先展示双层画像（core/state + 依据 + 可逐条删除），旧结构作回退
        const v2 = (brain && brain.brainV2) || (window.AI_BRAIN && AI_BRAIN._readCache ? AI_BRAIN._readCache() : null);
        if (v2) {
            closeAISettingsModal(); // [v9.37.1] 先收起设置弹窗，避免叠层
            showPortraitModalV2(v2);
            return;
        }
        if (!brain || !brain.profile) {
            showToast('⚠️ 尚无画像，请先点“重新认识我”', 3500);
            return;
        }
        closeAISettingsModal(); // [v9.37.1] 先收起设置弹窗，避免叠层
        showBrainResultModal({ summary: brain.summary || '', profile: brain.profile || {} });
    } catch (error) {
        console.error('[AI_ASSISTANT_UI] 读取画像失败:', error);
        showToast('❌ 读取画像失败: ' + (error?.message || '未知错误'), 4000);
    }
}

/**
 * [v9.36.0] 展示 AI 大脑画像结果弹窗
 * @param {object} result - initBrain() 返回 { summary, profile }
 */
function showBrainResultModal(result) {
    try {
        // [v9.37.0] 若已有双层画像，直接走新结构展示（避免旧版把画像显示成"死照片"）
        const v2 = (result && result.brainV2) || (window.AI_BRAIN && AI_BRAIN._readCache ? AI_BRAIN._readCache() : null);
        if (v2) { showPortraitModalV2(v2); return; }
        const summary = stringSafe(result?.summary);
        const profile = result?.profile || {};
        const habits = profile.habits || {};
        const patterns = profile.patterns || {};
        const insights = Array.isArray(profile.insights) ? profile.insights : [];

        const strong = Array.isArray(habits.strong) ? habits.strong : [];
        const weak = Array.isArray(habits.weak) ? habits.weak : [];
        const peak = Array.isArray(patterns.peakHours) ? patterns.peakHours : [];
        const low = Array.isArray(patterns.lowHours) ? patterns.lowHours : [];

        const strongHtml = strong.length
            ? strong.map(s => `<span class="brain-tag brain-tag-strong">${stringSafe(s)}</span>`).join('')
            : '<span class="brain-empty">暂无</span>';
        const weakHtml = weak.length
            ? weak.map(s => `<span class="brain-tag brain-tag-weak">${stringSafe(s)}</span>`).join('')
            : '<span class="brain-empty">暂无</span>';
        const peakHtml = peak.length ? peak.join(' · ') : '未识别';
        const lowHtml = low.length ? low.join(' · ') : '未识别';
        const insightsHtml = insights.length
            ? `<div class="brain-insights">${insights.map(i => `<div class="brain-insight">💡 ${stringSafe(i)}</div>`).join('')}</div>`
            : '';

        const consistency = patterns.consistency ? stringSafe(patterns.consistency) : '未识别';
        const weekend = patterns.weekendDifference ? stringSafe(patterns.weekendDifference) : '未识别';

        const modal = document.createElement('div');
        modal.className = 'modal show';
        modal.style.zIndex = '10002';
        modal.innerHTML = `
            <div class="modal-content ai-assistant-settings-modal">
                <div class="modal-header">
                    <div class="modal-title">🧠 AI 大脑 · 已建立你的画像</div>
                    <button class="close-btn" onclick="this.closest('.modal').remove()">×</button>
                </div>
                <div class="modal-body ai-assistant-settings-body">
                    <div class="ai-settings-section">
                        <div class="ai-settings-section-title">一句话认识你</div>
                        <div class="brain-summary">${summary ? stringSafe(summary) : '<span class="brain-empty">AI 暂时难以概括，可继续多使用后再试</span>'}</div>
                    </div>
                    <div class="ai-settings-section">
                        <div class="ai-settings-section-title">强习惯（坚持得好）</div>
                        <div class="brain-tags">${strongHtml}</div>
                    </div>
                    <div class="ai-settings-section">
                        <div class="ai-settings-section-title">弱习惯（容易漏坚持）</div>
                        <div class="brain-tags">${weakHtml}</div>
                    </div>
                    <div class="ai-settings-section">
                        <div class="ai-settings-section-title">作息规律</div>
                        <div class="brain-grid">
                            <div class="brain-grid-item"><div class="brain-grid-label">效率高峰</div><div class="brain-grid-value">${stringSafe(peakHtml)}</div></div>
                            <div class="brain-grid-item"><div class="brain-grid-label">精力低谷</div><div class="brain-grid-value">${stringSafe(lowHtml)}</div></div>
                            <div class="brain-grid-item"><div class="brain-grid-label">坚持稳定性</div><div class="brain-grid-value">${stringSafe(consistency)}</div></div>
                            <div class="brain-grid-item"><div class="brain-grid-label">周末差异</div><div class="brain-grid-value">${stringSafe(weekend)}</div></div>
                        </div>
                    </div>
                    ${insightsHtml ? `<div class="ai-settings-section"><div class="ai-settings-section-title">AI 给你的建议</div>${insightsHtml}</div>` : ''}
                    <div style="margin-top: 12px; color: var(--text-secondary, #888); font-size: 12px;">画像已保存，AI 将在后续对话中参考它更懂你。</div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
        modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
    } catch (e) {
        console.error('[AI_ASSISTANT_UI] 展示画像结果失败:', e);
    }
}

// [v9.36.0] 安全字符串化
function stringSafe(v, fallback = '') {
    try {
        if (v === null || v === undefined) return fallback;
        return String(v);
    } catch (e) {
        return fallback;
    }
}

function formatAIReportDate(timestamp) {
    if (!timestamp) return '';
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * [v8.0.0] 简单的 Markdown 渲染器
 * [v8.1.0-fix] 支持标题/列表/粗体/斜体；表格去 | 避免残缺显示
 */
function renderMarkdown(md) {
    if (!md) return '';

    let html = md
        // [v8.1.0-fix] 先将 Markdown 表格语法中的 | 替换为空格分隔，避免显示为残缺表格
        .replace(/^\|.*\|$/gim, (match) => {
            return match.replace(/\|/g, ' ').replace(/\s+/g, ' ').trim();
        })
        // 转义 HTML
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        // 标题
        .replace(/^### (.*$)/gim, '<h3>$1</h3>')
        .replace(/^## (.*$)/gim, '<h2>$1</h2>')
        .replace(/^# (.*$)/gim, '<h1>$1</h1>')
        // 粗体
        .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
        // 斜体
        .replace(/\*(.*?)\*/g, '<em>$1</em>')
        // 列表项
        .replace(/^- (.*$)/gim, '<li>$1</li>')
        // 换行
        .replace(/\n/g, '<br>');

    // 包装列表项
    html = html.replace(/(<li>.*<\/li>)/g, '<ul>$1</ul>');

    return html;
}
