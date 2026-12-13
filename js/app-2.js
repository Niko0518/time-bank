// [v4.5.4] Updated renderTaskCards (修复达标文本, 修复计时器UI, 增加高亮 class)
// [v9.3.1] 架构重构：悬浮窗定时器状态以原生 Service 为唯一事实来源（见 __onFloatingTimerAction、startTask、stopTask、cancelTask）

// [v9.23.0] 习惯基础奖励兜底函数：始终返回 0（占位，禁止使用 streak 反算基础奖励）
// 原因：9.22.0 灾难期间曾设想用 streak 反算奖励以补偿固定奖励字段丢失，会引发双倍计入。
// 本函数作为安全占位，被调用即触发警告，禁止生产路径使用。
function computeHabitBaseRewardFromStreak(task) {
    console.warn('[v9.23.0] [computeHabitBaseRewardFromStreak] 禁止调用此函数！task=', task?.name);
    return 0;
}

// ==================== [v9.45.0] 「时限」唯一判定与奖励计算入口 ====================
// 功能名「时限」；编辑开关「限时完成」；状态词「按时 / 超时」。
// 数据：任务 deadline { enabled, time:"HH:mm" }；记录 onTime(boolean|null) / deadlineSnapshot / paidBase / paidHabit。
// 口径：judgeTime ≤ 当日时限 即按时（等于截止时刻算按时）；跨零点先归入所属业务日再比较；
//       计时类用开始时刻、计次类用完成时刻、补录用用户填写的发生时刻（不是补录当下）。
// 本块只放纯逻辑（无 DOM），便于独立用例直接验证；界面/文案辅助函数在本块之后。
// ==================== TB_DEADLINE_PURE_BEGIN ====================
const LATE_BASE_RATIO = 0.5; // 全项目唯一「超时基础折扣」常量

function tbDeadlineConfig(task) {
    const d = task && task.deadline;
    if (!d || d.enabled !== true) return null;
    const t = (typeof d.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(d.time)) ? d.time : '09:00';
    return { time: t };
}
// 显示用时限：9:00（小时不补零，分钟两位）
function tbDeadlineTimeLabel(timeStr) {
    const t = (typeof timeStr === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(timeStr)) ? timeStr : '09:00';
    const parts = t.split(':');
    return parseInt(parts[0], 10) + ':' + parts[1];
}
// 业务日 + 时限 → 当日截止毫秒（设备本地时区，秒=00）
function tbDeadlineSnapshotMs(businessDateStr, timeStr) {
    if (!businessDateStr || !timeStr) return NaN;
    const dp = String(businessDateStr).split('-').map(Number);
    const tp = String(timeStr).split(':').map(Number);
    if (dp.length !== 3 || tp.length !== 2 || dp.some(isNaN) || tp.some(isNaN)) return NaN;
    return new Date(dp[0], dp[1] - 1, dp[2], tp[0], tp[1], 0, 0).getTime();
}
function tbDeadlineSnapshotText(businessDateStr, timeStr) {
    return businessDateStr + 'T' + timeStr + ':00';
}
// 判定：返回 { enabled, onTime(true/false/null), deadlineSnapshot, judgeMs, businessDate, deadlineTime }
// judgeMs 缺失/非法 → onTime=null（不计统计分母、不显示徽标、不影响发放）
// businessDateStr 可选：记录「所属业务日」。跨零点计时任务先归入业务日（结束日），再与该日时限比较；
// 不传则回退到 judgeMs 的本地日期（计次完成 / 补录 / 未填时刻场景）。
function tbDeadlineEvaluate(task, judgeMs, businessDateStr) {
    const cfg = tbDeadlineConfig(task);
    const hasJudge = (typeof judgeMs === 'number' && Number.isFinite(judgeMs) && judgeMs > 0);
    if (!cfg) {
        return { enabled: false, onTime: null, deadlineSnapshot: null, judgeMs: hasJudge ? judgeMs : null, businessDate: null, deadlineTime: null };
    }
    if (!hasJudge) {
        return { enabled: true, onTime: null, deadlineSnapshot: null, judgeMs: null, businessDate: null, deadlineTime: cfg.time };
    }
    const judgeDate = new Date(judgeMs);
    const hasBiz = (typeof businessDateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(businessDateStr));
    const businessDate = hasBiz ? businessDateStr : getLocalDateString(judgeDate);
    const snapMs = tbDeadlineSnapshotMs(businessDate, cfg.time);
    const onTime = Number.isFinite(snapMs) ? (judgeMs <= snapMs) : null;
    return { enabled: true, onTime, deadlineSnapshot: tbDeadlineSnapshotText(businessDate, cfg.time), judgeMs, businessDate, deadlineTime: cfg.time };
}
// 奖励结算（唯一入口）：
//   fullAmount = 全额基础（已含任务倍率与均衡/Turbo 倍率，含目标加成）
//   fullBase   = 其中「基础」部分（不含目标加成），超时只对这部分打五折
// 返回 { ...evaluation, late, amount, paidBase, paidHabit }
// 未开时限 / 按时 → amount = fullAmount（与升级前完全一致）
function tbDeadlineSettle(task, judgeMs, fullBase, fullAmount, businessDateStr) {
    const ev = tbDeadlineEvaluate(task, judgeMs, businessDateStr);
    const safeBase = Math.max(0, Math.round(Number(fullBase) || 0));
    const safeFull = Math.max(0, Math.round(Number(fullAmount) || 0));
    if (ev.onTime === false) {
        const paidBase = Math.max(0, Math.floor(safeBase * LATE_BASE_RATIO));
        return Object.assign({}, ev, { late: true, amount: paidBase, paidBase, paidHabit: 0 });
    }
    return Object.assign({}, ev, { late: false, amount: safeFull, paidBase: safeBase, paidHabit: 0 });
}
// 把判定与实发金额写入记录（四个字段一起落库）
function tbDeadlineStampTransaction(tx, settled) {
    if (!tx || !settled) return tx;
    tx.onTime = (settled.onTime === true || settled.onTime === false) ? settled.onTime : null;
    tx.deadlineSnapshot = settled.deadlineSnapshot || null;
    tx.paidBase = Math.max(0, Math.round(Number(settled.paidBase) || 0));
    tx.paidHabit = Math.max(0, Math.round(Number(settled.paidHabit) || 0));
    return tx;
}
// ==================== TB_DEADLINE_PURE_END ====================

// ---------------- [v9.45.0] 时限 · 界面/文案辅助（非纯逻辑） ----------------
// 编辑弹窗取值：隐藏 input #deadlineTime 仍是唯一数据源，格式 "HH:mm"
function tbDeadlineReadFormTime() {
    const el = document.getElementById('deadlineTime');
    const v = el ? String(el.value || '') : '';
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : '09:00';
}
function tbDeadlineWriteFormTime(timeStr) {
    const t = /^([01]\d|2[0-3]):[0-5]\d$/.test(timeStr) ? timeStr : '09:00';
    const el = document.getElementById('deadlineTime');
    if (el) el.value = t;
    tbDeadlinePaintFormTime();
}
function tbDeadlinePaintFormTime() {
    const t = tbDeadlineReadFormTime();
    const parts = t.split(':');
    document.querySelectorAll('.sdp-field[data-sdp-scene="taskDeadline"] .sdp-num[data-sdp-unit="h"]').forEach((el) => {
        if (el.textContent !== parts[0]) el.textContent = parts[0];
    });
    document.querySelectorAll('.sdp-field[data-sdp-scene="taskDeadline"] .sdp-num[data-sdp-unit="m"]').forEach((el) => {
        if (el.textContent !== parts[1]) el.textContent = parts[1];
    });
}
// 说明文案（按任务类型二选一，逐字使用）
function tbDeadlineRefreshHint() {
    const hint = document.getElementById('deadlineHint');
    const zero = document.getElementById('deadlineZeroHint');
    if (!hint) return;
    const type = document.getElementById('taskType')?.value || '';
    const label = tbDeadlineTimeLabel(tbDeadlineReadFormTime());
    const isTimer = type === 'continuous';
    hint.textContent = isTimer
        ? `${label} 前开始才算按时`
        : `${label} 前完成才算按时`;
    if (zero) zero.classList.toggle('hidden', tbDeadlineReadFormTime() !== '00:00');
}
// 任务是否已有超时记录（用于编辑弹窗「修改时限只影响之后的记录」提示）
function tbDeadlineTaskHasLateRecord(taskId) {
    if (!taskId || typeof transactions === 'undefined' || !transactions) return false;
    return transactions.some(t => t && t.taskId === taskId && !t.undone && t.onTime === false);
}
// 开关：关闭时时间槽与说明一起消失，不留空行
function toggleDeadlineSettings(forceState) {
    const toggle = document.getElementById('isDeadlineToggle');
    const isEnabled = typeof forceState === 'boolean' ? forceState : !!toggle?.checked;
    if (toggle) toggle.checked = isEnabled;
    const group = document.getElementById('deadlineSettingsGroup');
    if (group) group.classList.toggle('hidden', !isEnabled);
    const editHint = document.getElementById('deadlineEditHint');
    if (editHint) {
        const showEditHint = isEnabled && currentEditingTask && tbDeadlineTaskHasLateRecord(currentEditingTask.id);
        editHint.classList.toggle('hidden', !showEditHint);
    }
    if (!isEnabled) return;
    tbDeadlinePaintFormTime();
    tbDeadlineRefreshHint();
    // 开时限时默认建议「提前 30 分钟」提醒，但不覆盖用户已设置的提醒
    if (typeof forceState !== 'boolean') tbDeadlineSuggestReminder();
}
// 按任务类型显示/隐藏整块（消费类任务整块隐藏）
function tbDeadlineRefreshForType() {
    const type = document.getElementById('taskType')?.value || '';
    const group = document.getElementById('taskDeadlineGroup');
    const canUse = (type === 'reward' || type === 'continuous');
    if (group) group.classList.toggle('hidden', !canUse);
    if (!canUse) {
        const toggle = document.getElementById('isDeadlineToggle');
        if (toggle) toggle.checked = false;
        const settings = document.getElementById('deadlineSettingsGroup');
        if (settings) settings.classList.add('hidden');
        return;
    }
    tbDeadlineRefreshHint();
}
// 提前 30 分钟提醒建议：仅在用户当前没有设置提醒时写入，绝不覆盖已有提醒
function tbDeadlineSuggestReminder() {
    const reminderToggle = document.getElementById('isReminderToggle');
    if (!reminderToggle || reminderToggle.checked) return;
    if (currentEditingTask && currentEditingTask.reminderDetails && currentEditingTask.reminderDetails.status === 'pending') return;
    const parts = tbDeadlineReadFormTime().split(':').map(Number);
    const d = new Date();
    d.setHours(parts[0], parts[1], 0, 0);
    d.setMinutes(d.getMinutes() - 30);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    const pad = (n) => (n < 10 ? '0' + n : String(n));
    const value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (typeof switchReminderMode === 'function') switchReminderMode('absolute');
    const dt = document.getElementById('reminderDateTime');
    if (dt) dt.value = value;
    reminderToggle.checked = true;
    if (typeof toggleReminderSettings === 'function') toggleReminderSettings(true);
    if (typeof __dtwRefresh === 'function') __dtwRefresh('reminderDateTime');
}
// 卡片徽标：常态「9:00 前」；当天已有超时记录不再显示任何超时文字标签；按时完成后当天不再显示
// 性能：整张卡片列表共用一次扫描（按 dataVersion + 记录数缓存），避免每张卡遍历全部交易
let __tbDeadlineBadgeCache = { key: '', map: null };
function tbDeadlineTodayStatusMap() {
    const key = (typeof dataVersion !== 'undefined' ? dataVersion : -1) + ':' +
        ((typeof transactions !== 'undefined' && transactions) ? transactions.length : 0);
    if (__tbDeadlineBadgeCache.key === key && __tbDeadlineBadgeCache.map) return __tbDeadlineBadgeCache.map;
    const todayStr = getLocalDateString(new Date());
    const map = new Map();
    const list = (typeof transactions !== 'undefined' && transactions) ? transactions : [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || t.undone) continue;
        if (t.onTime !== true && t.onTime !== false) continue;
        // 「当天」按判定所依据的时限日（deadlineSnapshot 的日期部分）计算，跨零点也正确
        if (String(t.deadlineSnapshot || '').slice(0, 10) !== todayStr) continue;
        const cur = map.get(t.taskId) || { onTime: false, late: false };
        if (t.onTime === true) cur.onTime = true; else cur.late = true;
        map.set(t.taskId, cur);
    }
    __tbDeadlineBadgeCache = { key, map };
    return map;
}
function tbDeadlineCardBadge(task) {
    const cfg = tbDeadlineConfig(task);
    if (!cfg) return '';
    const status = tbDeadlineTodayStatusMap().get(task.id);
    // [v9.45.1] 超时不再显示任何文字标签（仅迷你卡标题浅灰表达）
    if (status && (status.onTime || status.late)) return '';
    return `<span class="task-deadline-badge">${tbDeadlineTimeLabel(cfg.time)} 前</span>`;
}
// [v9.45.1] 迷你卡超时态：不显示徽标，改用标题变浅灰表示（标准卡超时则不显示徽标）
function tbDeadlineMiniLate(task) {
    const cfg = tbDeadlineConfig(task);
    if (!cfg) return false;
    const status = tbDeadlineTodayStatusMap().get(task.id);
    return !!(status && status.late && !status.onTime);
}
// 完成提示（逐字使用）
function tbDeadlineCompletionPrompt(task, tx) {
    if (!task || !tx) return;
    if (tx.onTime !== true && tx.onTime !== false) return;
    // 文案要求「+8 分钟」：数字与中文单位之间保留一个空格
    const amountText = ((typeof formatTime === 'function')
        ? formatTime(Math.abs(tx.amount || 0))
        : String(Math.abs(tx.amount || 0))).replace(/(\d)(小时|分钟|秒)/g, '$1 $2');
    if (tx.onTime === false) {
        showToast(`${task.name} · 超时完成  基础奖励减半，+${amountText}`, 3600, { sub: '不计习惯、连胜与周期额度' });
    } else {
        showToast(`${task.name} · 按时完成  +${amountText}`, 3000);
    }
}
// 补录超时确认：标题/正文/按钮逐字使用
function tbDeadlineConfirmLate(filledTimeStr, deadlineLabel) {
    return new Promise((resolve) => {
        const modal = document.getElementById('confirmModal');
        if (!modal) { resolve(true); return; }
        document.getElementById('confirmModalTitle').textContent = '这次记为超时完成';
        document.getElementById('confirmModalContent').textContent =
            `填写时间 ${filledTimeStr} 晚于时限 ${deadlineLabel}。本次只记录并发放基础奖励的 50%，不计入习惯、连胜与周期额度。`;
        const buttons = modal.querySelectorAll('.modal-content > div:last-child button');
        if (buttons.length >= 2) {
            buttons[0].textContent = '取消';
            buttons[1].textContent = '继续记录';
        }
        // 复用全局确认弹窗的 Promise 通道；清掉可能残留的 callback 模式回调
        confirmModalCallback = null;
        confirmResolve = resolve;
        modal.classList.add('show');
    });
}

// [v9.0.10 完善] 时间参数规整工具：把任意输入规整为 Date 对象或 null
// 修 Bug ①：`getPreviousPeriodEnd` / `stepToNextPeriodEnd` 等函数被传入 null/0/字符串时
// 调用 `.getDay()` / `.setDate()` 会抛 TypeError: baseDate.getDay is not a function
// 用法：const baseDate = __normalizeDate(input, 'getPreviousPeriodEnd');
//       if (!baseDate) return null;
function __normalizeDate(input, contextLabel) {
    if (input == null) return null; // null / undefined → 静默 null
    if (input instanceof Date) {
        return Number.isNaN(input.getTime()) ? null : input;
    }
    if (typeof input === 'number') {
        if (!Number.isFinite(input) || input <= 0) {
            if (contextLabel) console.warn(`[__normalizeDate] ${contextLabel}: 无效数字 (${input})`);
            return null;
        }
        const d = new Date(input);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    if (typeof input === 'string') {
        const s = input.trim();
        if (!s) return null;
        const d = new Date(s);
        if (Number.isNaN(d.getTime())) {
            if (contextLabel) console.warn(`[__normalizeDate] ${contextLabel}: 无效字符串 (${s})`);
            return null;
        }
        return d;
    }
    if (contextLabel) console.warn(`[__normalizeDate] ${contextLabel}: 不支持的类型 ${typeof input}`);
    return null;
}

const clampChannel = (v) => Math.min(255, Math.max(0, v));
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const hexToRgb = (hex) => {
    if (!hex) return null;
    let h = hex.trim();
    if (h.startsWith('#')) h = h.slice(1);
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    if (h.length !== 6) return null;
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    if ([r, g, b].some(n => Number.isNaN(n))) return null;
    return { r, g, b };
};
const channelToHex = (v) => clampChannel(Math.round(v)).toString(16).padStart(2, '0');
const adjustColor = (hex, percent) => {
    const rgb = hexToRgb(hex);
    if (!rgb) return hex;
    const factor = percent / 100;
    const r = factor >= 0 ? rgb.r + (255 - rgb.r) * factor : rgb.r * (1 + factor);
    const g = factor >= 0 ? rgb.g + (255 - rgb.g) * factor : rgb.g * (1 + factor);
    const b = factor >= 0 ? rgb.b + (255 - rgb.b) * factor : rgb.b * (1 + factor);
    return `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}`;
};
const hexToHsl = (hex) => {
    const rgb = hexToRgb(hex);
    if (!rgb) return null;
    const r = rgb.r / 255; const g = rgb.g / 255; const b = rgb.b / 255;
    const max = Math.max(r, g, b); const min = Math.min(r, g, b);
    let h; let s; const l = (max + min) / 2;
    if (max === min) { h = 0; s = 0; }
    else {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case r: h = (g - b) / d + (g < b ? 6 : 0); break;
            case g: h = (b - r) / d + 2; break;
            default: h = (r - g) / d + 4; break;
        }
        h /= 6;
    }
    return { h, s, l };
};
const hslToHex = (h, s, l) => {
    const hue2rgb = (p, q, t) => {
        if (t < 0) t += 1; if (t > 1) t -= 1;
        if (t < 1/6) return p + (q - p) * 6 * t;
        if (t < 1/2) return q;
        if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
        return p;
    };
    let r; let g; let b;
    if (s === 0) {
        r = g = b = l; // achromatic
    } else {
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r = hue2rgb(p, q, h + 1/3);
        g = hue2rgb(p, q, h);
        b = hue2rgb(p, q, h - 1/3);
    }
    return `#${channelToHex(r * 255)}${channelToHex(g * 255)}${channelToHex(b * 255)}`;
};
// [v7.20.1] 获取当前渐变风格设置
const getGradientStyle = () => localStorage.getItem('gradientStyle') || 'gradient';

// [v9.39.1] 通透模式判定（彩色装饰元素的单一判定点）
// 背景：setCardVisualMode('glass') 内部会写入 gradientStyle='gradient'，
//   于是所有「只判断 getGradientStyle()==='flat'」的彩色元素（徽章/分类标签/图表条）
//   在通透模式下都会误走渐变分支 → 通透界面里残留渐变痕迹。
//   此类元素在通透模式下的最终外观由 CSS 的 body.glass-mode 规则接管（半透明纯色 + 磨砂），
//   本函数用于让 JS 侧同样返回纯色，避免非 CSS 路径（内联样式）漏出渐变。
const isGlassVisualMode = () => document.body.classList.contains('glass-mode');

// [v7.20.1] 徽章/标签渐变色生成（徽章左浅右深）
const getBadgeGradient = (baseColor) => {
    const color = baseColor || '#7c4dff';
    // [v9.39.1] 通透模式：返回纯色（渐变痕迹清除）
    if (isGlassVisualMode()) return color;
    // [v7.20.1] 纯色系模式直接返回纯色
    if (getGradientStyle() === 'flat') return color;
    const hsl = hexToHsl(color);
    if (!hsl) return 'var(--accent-gradient)';
    const s = clamp01(Math.max(0.45, Math.min(0.9, hsl.s + 0.05)));
    let startL; let endL;
    if (hsl.l >= 0.7) {
        // 亮色（如黄）：徽章左浅右深
        startL = clamp01(hsl.l - 0.02);
        endL = clamp01(hsl.l - 0.14);
    } else {
        // 深色：徽章左浅右深
        startL = clamp01(hsl.l + 0.14);
        endL = clamp01(hsl.l - 0.02);
    }
    const left = hslToHex(hsl.h, s, startL);
    const right = hslToHex(hsl.h, s, endL);
    return `linear-gradient(135deg, ${left}, ${right})`;
};

// [v7.20.1] 分类标签渐变（左深右浅）
const getCategoryGradient = (baseColor) => {
    const color = baseColor || '#7c4dff';
    // [v9.39.1] 通透模式：返回纯色（CSS 负责把它渲染成半透明毛玻璃胶囊）
    if (isGlassVisualMode()) return color;
    // [v7.20.1] 纯色系模式直接返回纯色
    if (getGradientStyle() === 'flat') return color;
    const hsl = hexToHsl(color);
    if (!hsl) return 'var(--accent-gradient)';
    const s = clamp01(Math.max(0.45, Math.min(0.9, hsl.s + 0.05)));
    let startL; let endL;
    if (hsl.l >= 0.7) {
        // 亮色：左深右浅
        startL = clamp01(hsl.l - 0.16);
        endL = clamp01(hsl.l - 0.04);
    } else {
        // 深色：左深右浅
        startL = clamp01(hsl.l - 0.06);
        endL = clamp01(hsl.l + 0.10);
    }
    const left = hslToHex(hsl.h, s, startL);
    const right = hslToHex(hsl.h, s, endL);
    return `linear-gradient(135deg, ${left}, ${right})`;
};

// [v7.20.1] 暂停徽章背景获取（支持纯色/渐变切换）
const getPausedBadgeBg = () => {
    // [v9.39.1] 通透模式：纯灰（实际外观由 CSS 的 body.glass-mode .task-timer-badge.paused 接管）
    if (isGlassVisualMode()) return '#9e9e9e';
    if (getGradientStyle() === 'flat') return '#9e9e9e';
    return 'linear-gradient(135deg, #b5b5b5, #8a8a8a)';
};

// [v5.1.x] 基于分类色生成任务切片梯度色组
const generateCategoryTaskColors = (baseColor, count) => {
    const fallback = ['#7c4dff', '#6a48d7', '#8c6ae3', '#a88eeb', '#c8b8f4'];
    const hsl = hexToHsl(baseColor || '#7c4dff');
    if (!hsl) return fallback.slice(0, count);
    const s = clamp01(Math.max(0.35, Math.min(0.9, hsl.s + 0.02)));
    const colors = [];
    const baseL = clamp01(hsl.l); // 以第二名为基准色
    const darkL = clamp01(baseL - 0.07); // 第一名略深
    const lightStep = 0.08;

    if (count === 1) {
        colors.push(hslToHex(hsl.h, s, baseL));
        return colors;
    }

    // 第一名：最深；第二名：基准色；第3-4名逐步变浅；第5名及以后不再变浅
    colors.push(hslToHex(hsl.h, s, darkL));
    colors.push(hslToHex(hsl.h, s, baseL));
    const maxLightIdx = 4; // 第5名(idx=4)及以后固定亮度
    for (let i = 2; i < count; i++) {
        const stepIdx = Math.min(i - 1, maxLightIdx - 1);
        const l = clamp01(baseL + lightStep * stepIdx);
        colors.push(hslToHex(hsl.h, s, l));
    }
    return colors;
};

// [v6.0.0] 为任务视图生成基于分类的颜色映射
// 按任务所属分类分组，同分类下多任务使用递减色阶
// [v7.2.2] 支持系统任务（屏幕时间管理）的自定义分类颜色
function buildTaskViewColorMap(taskItems, typeKey = 'earn') {
    const colorMap = new Map();
    // 1. 按分类分组任务
    const categoryGroups = new Map();
    taskItems.forEach(item => {
        if (item.name === '其他') return;
        
        let category;
        // [v7.2.2] 系统任务特殊处理
        if (item.name === '屏幕时间管理') {
            // 根据传入的 typeKey 决定使用哪个分类
            category = typeKey === 'earn' 
                ? (screenTimeSettings.earnCategory || SCREEN_TIME_CATEGORY)
                : (screenTimeSettings.spendCategory || SCREEN_TIME_CATEGORY);
        // [v7.20.3-fix] 睡眠系统任务在任务视图中与分类视图保持一致：
        // 优先使用用户在睡眠设置中选择的分类（如“健康/娱乐”），回退到“睡眠”默认分类
        } else if (item.name === '睡眠时间管理' || item.name === '小睡') {
            category = typeKey === 'earn'
                ? (sleepSettings.earnCategory || SLEEP_CATEGORY)
                : (sleepSettings.spendCategory || SLEEP_CATEGORY);
        } else {
            // 查找任务获取分类
            const task = tasks.find(t => t.name === item.name);
            // [v7.20.3-fix] item.category 来自聚合阶段（含系统任务），优先使用以避免误落到“未分类”
            category = item.category || task?.category || '未分类';
        }
        
        if (!categoryGroups.has(category)) {
            categoryGroups.set(category, []);
        }
        categoryGroups.get(category).push(item.name);
    });
    // 2. 为每个分类组生成颜色
    categoryGroups.forEach((taskNames, category) => {
        const baseColor = getCategoryColorSafe(category);
        const colors = generateCategoryTaskColors(baseColor, taskNames.length);
        taskNames.forEach((name, idx) => {
            colorMap.set(name, colors[idx]);
        });
    });
    // 注意："其他"颜色由调用方根据 earn/spend 类型决定
    return colorMap;
}

// [v5.1.0] 饼图长按弹窗（防误触：移动阈值+触控专用）
// ====== ⭐ CRITICAL: 防误触机制 - 修改前请仔细检查 ======
// 1. PIE_SWIPE_THRESHOLD: 滑动阈值，超过则取消长按
// 2. pieTooltipTouchMoveBlocker: 长按激活后阻断页面滚动
// 3. setPointerCapture: 接管指针事件防止滚动
// 4. evt.preventDefault/stopPropagation: 长按状态下阻止默认行为
// ========================================================
let pieTooltipLongPressTimer = null;
let pieTooltipPointerId = null;
let pieTooltipLongPressActive = false;
let pieTooltipLongPressCooldown = false;
let pieTooltipStartX = 0;
let pieTooltipStartY = 0;
let pieTooltipMoveHandler = null;
let pieTooltipEndHandler = null;
let pieTooltipGlobalListenersBound = false;
let pieTooltipRAFId = null;
let pieDetailLongPressTimer = null;
let pieDetailProgressPlanned = false;
let pieTooltipCurrentSliceName = null; // 跟踪当前显示的slice名称
let pieTooltipCurrentMeta = null; // 跟踪当前显示slice对应的meta
let pieTooltipTouchMoveBlocker = null; // 长按激活后阻断touchmove滚动
let pieActiveSliceName = null; // 当前高亮的扇形名称
const PIE_SWIPE_THRESHOLD = 20; // 滑动取消阈值（像素），适当放宽以支持饼图上的弧形滑动

function startPieDetailProgress() {
    const tooltipEl = document.getElementById('pieTooltip');
    if (!tooltipEl) return;
    const bar = tooltipEl.querySelector('.pie-tooltip-progress');
    if (!bar) return;
    bar.classList.remove('animating');
    void bar.offsetWidth; // 强制重绘
    bar.classList.add('animating');
}

function stopPieDetailProgress() {
    const tooltipEl = document.getElementById('pieTooltip');
    if (!tooltipEl) return;
    const bar = tooltipEl.querySelector('.pie-tooltip-progress');
    if (bar) {
        bar.classList.remove('animating');
    }
}

function hidePieTooltip() {
    const tooltipEl = document.getElementById('pieTooltip');
    if (!tooltipEl) return;
    // [v9.7.2] 未显示时跳过 DOM 操作，避免每帧 scroll 开销
    if (!tooltipEl.classList.contains('show')) return;
    tooltipEl.classList.remove('show', 'moving');
    tooltipEl.style.transition = '';
    stopPieDetailProgress();
    if (pieTooltipRAFId) cancelAnimationFrame(pieTooltipRAFId);
    pieTooltipRAFId = null;
    pieTooltipCurrentSliceName = null;
    pieTooltipCurrentMeta = null;
    clearPieActiveHighlight();
    // 清理长按状态，防止进入详情后再次触发
    clearTimeout(pieTooltipLongPressTimer);
    clearTimeout(pieDetailLongPressTimer);
    pieTooltipLongPressActive = false;
    // 注意：不在这里设置 pieTooltipLongPressCooldown，由 endHandler 控制
    pieDetailProgressPlanned = false;
    pieTooltipPointerId = null;
    // 移除touchmove阻断器
    if (pieTooltipTouchMoveBlocker) {
        window.removeEventListener('touchmove', pieTooltipTouchMoveBlocker, { passive: false, capture: true });
        pieTooltipTouchMoveBlocker = null;
    }
    // 移除pointer事件监听
    if (pieTooltipMoveHandler) {
        window.removeEventListener('pointermove', pieTooltipMoveHandler, { passive: false, capture: true });
        pieTooltipMoveHandler = null;
    }
    if (pieTooltipEndHandler) {
        window.removeEventListener('pointerup', pieTooltipEndHandler, true);
        window.removeEventListener('pointercancel', pieTooltipEndHandler, true);
        pieTooltipEndHandler = null;
    }
}

function bindPieTooltipGlobalListeners() {
    if (pieTooltipGlobalListenersBound) return;
    window.addEventListener('scroll', hidePieTooltip, { capture: true, passive: true });
    window.addEventListener('resize', hidePieTooltip);
    pieTooltipGlobalListenersBound = true;
}

// [v9.38.4] 饼图 SVG 扇区层（唯一实现）：报告页「构成分析」与「每日详情」共用
// 背景：通透模式下 CSS 会把 .pie-chart 的 conic-gradient 强制透明，改由本 SVG 层显示扇区；
//       每日详情饼图此前漏生成该层 → 通透模式下外圈整圈消失。
// 返回 SVG 字符串；调用方 insertAdjacentHTML('afterbegin', ...) 插入 .pie-chart-container。
// slices: [{ name, start(百分比), end(百分比), color }]
function buildPieHighlightSVG(slices, pieSize = 180, expand = 10) {
    if (!Array.isArray(slices) || slices.length === 0) return '';
    const svgSize = pieSize + expand * 2;
    const cx = svgSize / 2;
    const cy = svgSize / 2;
    const r0Base = pieSize * 0.195;      // 内圈（与中心圆 39% 直径对齐）
    const r1Base = pieSize / 2;          // 外圈
    const r1Expanded = r1Base + expand;  // 长按外扩后的外圈
    const toRad = deg => (deg - 90) * Math.PI / 180;
    const buildWedge = (r0, r1, startDeg, endDeg) => {
        let angleDiff = endDeg - startDeg;
        if (angleDiff <= 0 || angleDiff > 360) return '';
        if (angleDiff > 359.9) angleDiff = 359.9;
        const actualEndDeg = startDeg + angleDiff;
        const largeArc = angleDiff > 180 ? 1 : 0;
        const p1 = { x: cx + r1 * Math.cos(toRad(actualEndDeg)), y: cy + r1 * Math.sin(toRad(actualEndDeg)) };
        const p2 = { x: cx + r1 * Math.cos(toRad(startDeg)), y: cy + r1 * Math.sin(toRad(startDeg)) };
        const p3 = { x: cx + r0 * Math.cos(toRad(startDeg)), y: cy + r0 * Math.sin(toRad(startDeg)) };
        const p4 = { x: cx + r0 * Math.cos(toRad(actualEndDeg)), y: cy + r0 * Math.sin(toRad(actualEndDeg)) };
        return `M ${p1.x} ${p1.y} A ${r1} ${r1} 0 ${largeArc} 0 ${p2.x} ${p2.y} L ${p3.x} ${p3.y} A ${r0} ${r0} 0 ${largeArc} 1 ${p4.x} ${p4.y} Z`;
    };
    let paths = '';
    slices.forEach(slice => {
        const startDeg = (slice.start / 100) * 360;
        const endDeg = (slice.end / 100) * 360;
        const dBase = buildWedge(r0Base, r1Base, startDeg, endDeg);
        if (!dBase) return;
        const dExpanded = buildWedge(r0Base, r1Expanded, startDeg, endDeg);
        paths += `<path class="pie-highlight-slice" data-slice-name="${slice.name}" data-d-base="${dBase}" data-d-expanded="${dExpanded}" fill="${slice.color}" d="${dBase}"/>`;
    });
    return `<svg class="pie-highlight-layer" width="${svgSize}" height="${svgSize}" viewBox="0 0 ${svgSize} ${svgSize}">${paths}</svg>`;
}

// ===== 饼图扇形外扩动画（CSS d 属性过渡） =====
// 预先计算 base 和 expanded 两套路径，长按时切换 d 属性

function setPieActiveHighlight(container, meta, slice) {
    if (!container || !slice) return;
    // 清除所有其他高亮（还原到 base）
    document.querySelectorAll('.pie-highlight-slice.active').forEach(el => {
        el.classList.remove('active');
        const baseD = el.getAttribute('data-d-base');
        if (baseD) el.setAttribute('d', baseD);
    });
    // 找到对应的扇形并激活
    const highlightPath = container.querySelector(`.pie-highlight-slice[data-slice-name="${CSS.escape(slice.name)}"]`);
    if (highlightPath) {
        highlightPath.classList.add('active');
        const expandedD = highlightPath.getAttribute('data-d-expanded');
        if (expandedD) highlightPath.setAttribute('d', expandedD);
    }
    pieActiveSliceName = slice.name;
}

function clearPieActiveHighlight() {
    document.querySelectorAll('.pie-highlight-slice.active').forEach(el => {
        el.classList.remove('active');
        const baseD = el.getAttribute('data-d-base');
        if (baseD) el.setAttribute('d', baseD);
    });
    pieActiveSliceName = null;
}

function getPieSliceAtPoint(container, meta, clientX, clientY) {
    if (!container || !meta || !meta.slices || meta.slices.length === 0) return null;
    const rect = container.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = clientX - cx;
    const dy = clientY - cy;
    const radius = Math.sqrt(dx * dx + dy * dy);
    const maxR = rect.width / 2;
    // 忽略中心空白与外圈外（增加内圈容差避免快速移动时丢失）
    if (radius > maxR * 1.05 || radius < maxR * 0.20) return null;
    let angle = Math.atan2(dy, dx); // [-pi, pi]
    angle = angle < -Math.PI / 2 ? angle + 2 * Math.PI : angle; // 从 12 点方向开始
    const deg = ((angle + Math.PI / 2) * 180) / Math.PI; // 0deg 在顶部，顺时针
    let percent = (deg / 360) * 100;
    // 规范化百分比到 [0, 100) 范围
    if (percent < 0) percent += 100;
    if (percent >= 100) percent -= 100;
    
    // 优先精确匹配
    let matchedSlice = meta.slices.find(slice => percent >= slice.start && percent < slice.end);
    if (matchedSlice) return matchedSlice;
    
    // 12点边界特殊处理：处理跨越0点的扇形
    const firstSlice = meta.slices[0];
    const lastSlice = meta.slices[meta.slices.length - 1];
    // 如果第一个扇形从0开始，percent接近100时应该匹配最后一个扇形
    if (firstSlice && firstSlice.start === 0 && percent > 99) {
        if (lastSlice && percent < lastSlice.end + 1) return lastSlice;
    }
    // 如果percent接近0，应该匹配第一个扇形
    if (percent < 1 && firstSlice && firstSlice.start === 0) {
        return firstSlice;
    }
    
    // 容差匹配（处理边界间隙）
    const tolerance = 1.0; // 1% 容差（约3.6度）
    matchedSlice = meta.slices.find(slice => {
        // 检查是否在扇形范围的容差内
        if (percent >= slice.start - tolerance && percent < slice.end + tolerance) return true;
        // 处理跨越0点的情况
        if (slice.end >= 99 && percent < tolerance) return true;
        if (slice.start <= 1 && percent > 100 - tolerance) return true;
        return false;
    });
    
    return matchedSlice || null;
}

function showPieTooltip(meta, slice, clientX, clientY, isMoving = false) {
    const tooltipEl = document.getElementById('pieTooltip');
    if (!tooltipEl || !slice) return;
    const percentText = `${slice.percent.toFixed(0)}%`;
    let detailHtml = '';
    
    // 辅助函数：截断名称（限制4个字符）
    const truncateName = (name, maxLen = 4) => name.length > maxLen ? name.slice(0, maxLen) + '...' : name;
    const maxDetailRows = 4; // 统一显示数量上限
    
    // 分类视图"其他"：显示被合并的分类列表
    if (meta.view === 'category' && slice.name === '其他' && slice.otherCategories && slice.otherCategories.length > 0) {
        const otherRows = slice.otherCategories.slice(0, maxDetailRows).map(cat => `<div class="trend-tooltip-row" style="padding-left: 8px; opacity: 0.85;"><span style="font-size: 0.75rem;" title="${escapeHtml(cat.name)}">${escapeHtml(truncateName(cat.name))}</span><span style="font-size: 0.75rem;">${formatTime(cat.value)}</span></div>`).join('');
        detailHtml = `<div style="border-top: 1px solid rgba(255,255,255,0.15); padding-top: 2px;"><div class="trend-tooltip-row" style="opacity: 0.7; font-size: 0.7rem;"><span>包含分类</span><span></span></div>${otherRows}</div>`;
    }
    // 分类视图：显示任务明细
    else if (meta.view === 'category' && slice.tasks && slice.tasks.length > 0) {
        const taskRows = slice.tasks.slice(0, maxDetailRows).map(task => `<div class="trend-tooltip-row" style="padding-left: 8px; opacity: 0.85;"><span style="font-size: 0.75rem;" title="${escapeHtml(task.name)}">${escapeHtml(truncateName(task.name))}</span><span style="font-size: 0.75rem;">${formatTime(task.value)}</span></div>`).join('');
        detailHtml = `<div style="border-top: 1px solid rgba(255,255,255,0.15); padding-top: 2px;"><div class="trend-tooltip-row" style="opacity: 0.7; font-size: 0.7rem;"><span>任务明细</span><span></span></div>${taskRows}</div>`;
    }
    // 任务视图"其他"：显示第6-15名任务
    else if (meta.view === 'task' && slice.name === '其他' && slice.otherTasks && slice.otherTasks.length > 0) {
        const otherRows = slice.otherTasks.slice(0, maxDetailRows).map(task => `<div class="trend-tooltip-row" style="padding-left: 8px; opacity: 0.85;"><span style="font-size: 0.75rem;" title="${escapeHtml(task.name)}">${escapeHtml(truncateName(task.name))}</span><span style="font-size: 0.75rem;">${formatTime(task.value)}</span></div>`).join('');
        detailHtml = `<div style="border-top: 1px solid rgba(255,255,255,0.15); padding-top: 2px;"><div class="trend-tooltip-row" style="opacity: 0.7; font-size: 0.7rem;"><span>包含任务</span><span></span></div>${otherRows}</div>`;
    }
    // 任务视图：显示最近记录（包括系统任务如屏幕时间管理）
    else if (meta.view === 'task') {
        let taskTransactions = [];
        const filterType = meta.typeKey;
        const matchesType = (t) => {
            if (!filterType) return true;
            if (t.type) return t.type === filterType;
            return filterType === 'earn' ? t.amount > 0 : t.amount < 0;
        };
        if (slice.taskId) {
            // 普通任务：按taskId查询
            taskTransactions = (cachedAnalysisFilteredTransactions || [])
                .filter(t => t.taskId === slice.taskId && matchesType(t))
                .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
                .slice(0, maxDetailRows);
        } else if (slice.isSystem || slice.name === '屏幕时间管理' || slice.name === '睡眠时间管理' || slice.name === '小睡') {
            // [v7.9.7] 系统任务：按isSystem和taskName查询
            const systemNameVariants = {
                '屏幕时间管理': ['屏幕时间管理'],
                '睡眠时间管理': ['睡眠时间管理'],
                '小睡': ['小睡']
            };
            const matchNames = systemNameVariants[slice.name] || [slice.name];
            taskTransactions = (cachedAnalysisFilteredTransactions || [])
                .filter(t => t.isSystem && matchNames.some(n => t.taskName === n || t.taskName?.includes(n)) && matchesType(t))
                .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
                .slice(0, maxDetailRows);
        }
        if (taskTransactions.length > 0) {
            const recordRows = taskTransactions.map(t => {
                // [v9.38.0] 展示用真实发生时刻（排序仍用 timestamp，见上方 sort）
                const dateStr = new Date(getDisplayTime(t)).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
                return `<div class="trend-tooltip-row" style="padding-left: 8px; opacity: 0.85;"><span style="font-size: 0.75rem;">· ${dateStr}</span><span style="font-size: 0.75rem;">${formatTime(Math.abs(t.amount))}</span></div>`;
            }).join('');
            detailHtml = `<div style="border-top: 1px solid rgba(255,255,255,0.15); padding-top: 2px;"><div class="trend-tooltip-row" style="opacity: 0.7; font-size: 0.7rem;"><span>最近记录</span><span></span></div>${recordRows}</div>`;
        }
    }
    
    // 提示文字：分类视图、任务视图（含"其他"和系统任务）都支持长按3秒
    const isCategoryOther = meta.view === 'category' && slice.name === '其他' && slice.otherCategories && slice.otherCategories.length > 0;
    const isSystemTask = slice.isSystem || slice.name === '屏幕时间管理' || slice.name === '睡眠时间管理' || slice.name === '小睡';
    const canShowDetail = isCategoryOther || (meta.view === 'category') || (meta.view === 'task' && (slice.taskId || isSystemTask || (slice.name === '其他' && slice.otherTasks && slice.otherTasks.length > 0)));
    const hintText = meta.view === 'category' ? (isCategoryOther ? '其他分类' : '分类') : (slice.name === '其他' ? '更多任务' : '任务');
    const hintHtml = canShowDetail ? `<div class="heatmap-tooltip-hint">长按 3 秒查看${hintText}详情</div>` : '';
    
    let displaySliceName = slice.name;
    
    const html = `<span class="trend-tooltip-title">${escapeHtml(displaySliceName)}</span>
        <div class="trend-tooltip-list">
            <div class="trend-tooltip-row"><span>占比</span><span>${percentText}</span></div>
            <div class="trend-tooltip-row"><span>${meta.typeLabel}</span><span>${formatTime(slice.value)}</span></div>
            ${detailHtml}
        </div>
        ${hintHtml}`;
    
    // 移动时如果slice变化则更新内容，否则只更新位置
    const sliceChanged = pieTooltipCurrentSliceName !== slice.name;
    if (!isMoving || sliceChanged) {
        tooltipEl.innerHTML = `<div class="trend-tooltip-content">${html}</div><div class="pie-tooltip-progress"></div>`;
        pieTooltipCurrentSliceName = slice.name;
        // slice变化后恢复进度条动画状态
        if (isMoving && pieDetailProgressPlanned) {
            const progressBar = tooltipEl.querySelector('.pie-tooltip-progress');
            if (progressBar) {
                progressBar.classList.remove('animating');
                void progressBar.offsetWidth; // 强制重绘
                progressBar.classList.add('animating');
            }
        }
    }
    tooltipEl.classList.add('show');
    tooltipEl.classList.toggle('moving', !!isMoving);

    const applyPosition = () => {
        const margin = 8;
        const rect = tooltipEl.getBoundingClientRect();
        let left = clientX - rect.width / 2;
        let top = clientY - rect.height - 12;
        if (left + rect.width + margin > window.innerWidth) left = window.innerWidth - rect.width - margin;
        if (left < margin) left = margin;
        if (top < margin) top = clientY + 12;
        tooltipEl.style.left = `${left}px`;
        tooltipEl.style.top = `${top}px`;
    };

    if (isMoving) {
        if (pieTooltipRAFId) cancelAnimationFrame(pieTooltipRAFId);
        pieTooltipRAFId = requestAnimationFrame(() => {
            applyPosition();
            pieTooltipRAFId = null;
        });
    } else {
        applyPosition();
    }

    // 只在首次显示时启动进度条，移动时不重启（分类视图和任务视图都支持）
    if (!isMoving && pieDetailProgressPlanned) {
        startPieDetailProgress();
    }
}

function initPieTooltips() {
    const tooltipEl = document.getElementById('pieTooltip');
    if (!tooltipEl) return;
    hidePieTooltip();
    bindPieTooltipGlobalListeners();

    const containers = document.querySelectorAll('.pie-chart-container[data-pie-meta]');
    containers.forEach(container => {
        const metaStr = container.getAttribute('data-pie-meta');
        if (!metaStr) return;
        let meta;
        try { meta = JSON.parse(decodeURIComponent(metaStr)); } catch(e) { return; }

        // [v7.2.4] 桌面端鼠标悬停：显示tooltip和扇形外扩效果
        container.addEventListener('mousemove', (e) => {
            if (pieTooltipLongPressActive) return;
            const slice = getPieSliceAtPoint(container, meta, e.clientX, e.clientY);
            if (slice) {
                // 只有当slice变化时才更新
                if (slice.name !== pieActiveSliceName) {
                    setPieActiveHighlight(container, meta, slice);
                    showPieTooltip(meta, slice, e.clientX, e.clientY, false);
                }
            } else {
                // 移出扇形区域（中心或外部）
                if (pieActiveSliceName) {
                    clearPieActiveHighlight();
                    hidePieTooltip();
                }
            }
        });
        
        container.addEventListener('mouseleave', () => {
            if (pieTooltipLongPressActive) return;
            clearPieActiveHighlight();
            hidePieTooltip();
        });
        
        // [v7.2.4] 点击扇形：进入详情（桌面端和触摸端统一处理）
        container.addEventListener('click', (e) => {
            // [v7.9.8] 如果长按激活或处于冷却期（触摸端长按取消后），不处理点击
            if (pieTooltipLongPressActive || pieTooltipLongPressCooldown) return;
            const slice = getPieSliceAtPoint(container, meta, e.clientX, e.clientY);
            if (!slice) return;
            
            // 分类视图"其他"：进入其他分类详情
            if (meta.view === 'category' && slice.name === '其他' && slice.otherCategories && slice.otherCategories.length > 0) {
                hidePieTooltip();
                clearPieActiveHighlight();
                showOtherCategoriesDetail(slice.otherCategories, meta.typeKey || 'earn', true);
            }
            // 分类视图：进入分类详情
            else if (meta.view === 'category' && slice.name !== '其他') {
                hidePieTooltip();
                clearPieActiveHighlight();
                showCategoryDetail(slice.name, meta.typeKey || 'earn', true);
            }
            // 任务视图：进入任务历史（非"其他"且有taskId）
            else if (meta.view === 'task' && slice.taskId && slice.name !== '其他') {
                hidePieTooltip();
                clearPieActiveHighlight();
                showTaskHistory(slice.taskId);
            }
            // [v7.9.6] 任务视图：系统任务进入专用详情页
            else if (meta.view === 'task' && (slice.isSystem || slice.name === '屏幕时间管理' || slice.name === '睡眠时间管理' || slice.name === '小睡')) {
                hidePieTooltip();
                clearPieActiveHighlight();
                showSystemTaskHistory(slice.name, meta.typeKey || 'earn', true);
            }
            // 任务视图"其他"：进入其他任务详情
            else if (meta.view === 'task' && slice.name === '其他' && slice.otherTasks && slice.otherTasks.length > 0) {
                hidePieTooltip();
                clearPieActiveHighlight();
                showOtherTasksDetail(slice.otherTasks, meta.typeKey || 'earn', true);
            }
        });

        const pointerDownHandler = (e) => {
            if (e.pointerType === 'mouse') return; // 仅触控/触笔
            clearTimeout(pieTooltipLongPressTimer);
            clearTimeout(pieDetailLongPressTimer);
            clearPieActiveHighlight();
            pieTooltipPointerId = e.pointerId;
            pieTooltipLongPressActive = false;
            pieTooltipLongPressCooldown = false;
            // 分类视图和任务视图都支持进度条（任务视图需要有taskId且非"其他"）
            pieDetailProgressPlanned = true;
            pieTooltipStartX = e.clientX;
            pieTooltipStartY = e.clientY;
            // [v5.1.1] 立即添加touchmove阻断器，防止等待期间触发页面滚动
            if (pieTooltipTouchMoveBlocker) {
                window.removeEventListener('touchmove', pieTooltipTouchMoveBlocker, { passive: false, capture: true });
            }
            pieTooltipTouchMoveBlocker = (ev) => { ev.preventDefault(); };
            window.addEventListener('touchmove', pieTooltipTouchMoveBlocker, { passive: false, capture: true });

            const moveHandler = (evt) => {
                if (evt.pointerId !== pieTooltipPointerId) return;
                if (pieTooltipLongPressActive) {
                    evt.preventDefault();
                    evt.stopPropagation();
                    // 尝试在所有饼图容器中查找当前位置对应的扇形
                    let foundSlice = null;
                    let foundMeta = null;
                    let foundContainer = null;
                    const allContainers = document.querySelectorAll('.pie-chart-container[data-pie-meta]');
                    for (const c of allContainers) {
                        const mStr = c.getAttribute('data-pie-meta');
                        if (!mStr) continue;
                        try {
                            const m = JSON.parse(decodeURIComponent(mStr));
                            const s = getPieSliceAtPoint(c, m, evt.clientX, evt.clientY);
                            if (s) { foundSlice = s; foundMeta = m; foundContainer = c; break; }
                        } catch(e) {}
                    }
                    if (foundSlice && foundMeta) {
                        // 如果slice变化（包括从null变为有效slice），重置3秒详情定时器
                        if (foundSlice.name !== pieTooltipCurrentSliceName || pieTooltipCurrentSliceName === null) {
                            // [v5.8.0] 切换扇形时震动反馈
                            if (typeof Android !== 'undefined' && Android.vibrate) {
                                Android.vibrate(10);
                            } else if (navigator.vibrate) {
                                navigator.vibrate(10);
                            }
                            clearTimeout(pieDetailLongPressTimer);
                            pieTooltipCurrentMeta = foundMeta;
                            // 分类视图"其他"：进入其他分类详情
                            if (foundMeta.view === 'category' && foundSlice.name === '其他' && foundSlice.otherCategories && foundSlice.otherCategories.length > 0) {
                                pieDetailLongPressTimer = setTimeout(() => {
                                    // [v5.8.0] 进入详情页震动反馈
                                    if (typeof Android !== 'undefined' && Android.vibrate) {
                                        Android.vibrate(20);
                                    } else if (navigator.vibrate) {
                                        navigator.vibrate(20);
                                    }
                                    hidePieTooltip();
                                    showOtherCategoriesDetail(foundSlice.otherCategories, foundMeta.typeKey || 'earn', true);
                                }, 3250);
                            }
                            // 分类视图：进入分类详情
                            else if (foundMeta.view === 'category') {
                                pieDetailLongPressTimer = setTimeout(() => {
                                    // [v5.8.0] 进入详情页震动反馈
                                    if (typeof Android !== 'undefined' && Android.vibrate) {
                                        Android.vibrate(20);
                                    } else if (navigator.vibrate) {
                                        navigator.vibrate(20);
                                    }
                                    hidePieTooltip();
                                    showCategoryDetail(foundSlice.name, foundMeta.typeKey || 'earn', true);
                                }, 3250);
                            }
                            // 任务视图：进入任务历史（非"其他"且有taskId）
                            else if (foundMeta.view === 'task' && foundSlice.taskId && foundSlice.name !== '其他') {
                                pieDetailLongPressTimer = setTimeout(() => {
                                    // [v5.8.0] 进入详情页震动反馈
                                    if (typeof Android !== 'undefined' && Android.vibrate) {
                                        Android.vibrate(20);
                                    } else if (navigator.vibrate) {
                                        navigator.vibrate(20);
                                    }
                                    hidePieTooltip();
                                    showTaskHistory(foundSlice.taskId);
                                }, 3250);
                            }
                            // [v7.9.6] 任务视图：系统任务进入专用详情页
                            else if (foundMeta.view === 'task' && (foundSlice.isSystem || foundSlice.name === '屏幕时间管理' || foundSlice.name === '睡眠时间管理' || foundSlice.name === '小睡')) {
                                pieDetailLongPressTimer = setTimeout(() => {
                                    if (typeof Android !== 'undefined' && Android.vibrate) {
                                        Android.vibrate(20);
                                    } else if (navigator.vibrate) {
                                        navigator.vibrate(20);
                                    }
                                    hidePieTooltip();
                                    showSystemTaskHistory(foundSlice.name, foundMeta.typeKey || 'earn', true);
                                }, 3250);
                            }
                            // 任务视图"其他"：进入其他任务详情
                            else if (foundMeta.view === 'task' && foundSlice.name === '其他' && foundSlice.otherTasks && foundSlice.otherTasks.length > 0) {
                                pieDetailLongPressTimer = setTimeout(() => {
                                    // [v5.8.0] 进入详情页震动反馈
                                    if (typeof Android !== 'undefined' && Android.vibrate) {
                                        Android.vibrate(20);
                                    } else if (navigator.vibrate) {
                                        navigator.vibrate(20);
                                    }
                                    hidePieTooltip();
                                    showOtherTasksDetail(foundSlice.otherTasks, foundMeta.typeKey || 'earn', true);
                                }, 3250);
                            }
                        }
                        setPieActiveHighlight(foundContainer, foundMeta, foundSlice);
                        showPieTooltip(foundMeta, foundSlice, evt.clientX, evt.clientY, true);
                        setPieActiveHighlight(foundContainer, foundMeta, foundSlice);
                        showPieTooltip(foundMeta, foundSlice, evt.clientX, evt.clientY, true);
                        pieTooltipCurrentSliceName = foundSlice.name;
                    } else {
                        // 进入中心空白或饼图外部区域
                        clearPieActiveHighlight();
                        pieTooltipCurrentSliceName = null; // 重置当前slice名称
                        // [v5.1.1] 即使在中心白色区域也更新tooltip位置（保持之前的内容，逐渐淡出）
                        const tooltipEl = document.getElementById('pieTooltip');
                        if (tooltipEl && tooltipEl.classList.contains('show')) {
                            tooltipEl.classList.add('moving');
                            if (pieTooltipRAFId) cancelAnimationFrame(pieTooltipRAFId);
                            pieTooltipRAFId = requestAnimationFrame(() => {
                                const margin = 8;
                                const rect = tooltipEl.getBoundingClientRect();
                                let left = evt.clientX - rect.width / 2;
                                let top = evt.clientY - rect.height - 12;
                                if (left + rect.width + margin > window.innerWidth) left = window.innerWidth - rect.width - margin;
                                if (left < margin) left = margin;
                                if (top < margin) top = evt.clientY + 12;
                                tooltipEl.style.left = `${left}px`;
                                tooltipEl.style.top = `${top}px`;
                                pieTooltipRAFId = null;
                            });
                        }
                    }
                } else {
                    const dx = Math.abs(evt.clientX - pieTooltipStartX);
                    const dy = Math.abs(evt.clientY - pieTooltipStartY);
                    if (dx > PIE_SWIPE_THRESHOLD || dy > PIE_SWIPE_THRESHOLD) {
                        clearTimeout(pieTooltipLongPressTimer);
                        clearTimeout(pieDetailLongPressTimer);
                        pieTooltipPointerId = null;
                        pieDetailProgressPlanned = false;
                        stopPieDetailProgress();
                        clearPieActiveHighlight();
                        if (pieTooltipRAFId) cancelAnimationFrame(pieTooltipRAFId);
                        pieTooltipRAFId = null;
                        // [v5.1.1] 滑动取消时移除touchmove阻断器，恢复正常滚动
                        if (pieTooltipTouchMoveBlocker) {
                            window.removeEventListener('touchmove', pieTooltipTouchMoveBlocker, { passive: false, capture: true });
                            pieTooltipTouchMoveBlocker = null;
                        }
                        window.removeEventListener('pointermove', pieTooltipMoveHandler, true);
                        window.removeEventListener('pointerup', pieTooltipEndHandler, true);
                        window.removeEventListener('pointercancel', pieTooltipEndHandler, true);
                        pieTooltipMoveHandler = null;
                        pieTooltipEndHandler = null;
                    }
                }
            };

            const endHandler = (evt) => {
                if (pieTooltipPointerId !== null && evt.pointerId !== pieTooltipPointerId) return;
                const wasLongPress = pieTooltipLongPressActive || pieTooltipLongPressCooldown;
                clearTimeout(pieTooltipLongPressTimer);
                clearTimeout(pieDetailLongPressTimer);
                pieTooltipPointerId = null;
                pieTooltipLongPressActive = false;
                pieDetailProgressPlanned = false;
                clearPieActiveHighlight();
                // 移除touchmove阻断器
                if (pieTooltipTouchMoveBlocker) {
                    window.removeEventListener('touchmove', pieTooltipTouchMoveBlocker, { passive: false, capture: true });
                    pieTooltipTouchMoveBlocker = null;
                }
                if (pieTooltipRAFId) cancelAnimationFrame(pieTooltipRAFId);
                pieTooltipRAFId = null;
                hidePieTooltip();
                window.removeEventListener('pointermove', pieTooltipMoveHandler, true);
                window.removeEventListener('pointerup', pieTooltipEndHandler, true);
                window.removeEventListener('pointercancel', pieTooltipEndHandler, true);
                pieTooltipMoveHandler = null;
                pieTooltipEndHandler = null;
                // [v7.9.8] 触摸设备：只有当长按tooltip激活过时才设置冷却期
                // 短按（未显示tooltip）时不设置冷却期，让click事件正常进入详情
                // 长按取消时设置冷却期，阻止click进入详情
                if (wasLongPress) {
                    pieTooltipLongPressCooldown = true;
                    setTimeout(() => { pieTooltipLongPressCooldown = false; }, 100);
                }
                stopPieDetailProgress();
            };

            pieTooltipMoveHandler = moveHandler;
            pieTooltipEndHandler = endHandler;
            window.addEventListener('pointermove', pieTooltipMoveHandler, { passive: false, capture: true });
            window.addEventListener('pointerup', pieTooltipEndHandler, true);
            window.addEventListener('pointercancel', pieTooltipEndHandler, true);

            pieTooltipLongPressTimer = setTimeout(() => {
                pieTooltipLongPressActive = true;
                pieTooltipLongPressCooldown = true;
                // [v5.8.0] 长按激活震动反馈
                if (typeof Android !== 'undefined' && Android.vibrate) {
                    Android.vibrate(15);
                } else if (navigator.vibrate) {
                    navigator.vibrate(15);
                }
                // touchmove阻断器已在pointerdown时添加，此处无需重复添加
                try { container.setPointerCapture(pieTooltipPointerId); } catch(e) {}
                const slice = getPieSliceAtPoint(container, meta, pieTooltipStartX, pieTooltipStartY);
                if (slice) {
                    pieTooltipCurrentSliceName = slice.name; // [v5.7.0] 初始化当前slice名称
                    setPieActiveHighlight(container, meta, slice);
                    showPieTooltip(meta, slice, pieTooltipStartX, pieTooltipStartY, false);
                    // [v7.9.6] 分类视图、任务视图（有taskId、系统任务或"其他"有otherTasks）都启动进度条
                    const isSystemTask = slice.isSystem || slice.name === '屏幕时间管理' || slice.name === '睡眠时间管理' || slice.name === '小睡';
                    const canShowDetail = (meta.view === 'category' && (slice.name !== '其他' || (slice.otherCategories && slice.otherCategories.length > 0))) || 
                        (meta.view === 'task' && slice.taskId) || 
                        (meta.view === 'task' && isSystemTask) ||
                        (meta.view === 'task' && slice.name === '其他' && slice.otherTasks && slice.otherTasks.length > 0);
                    if (canShowDetail && pieDetailProgressPlanned) {
                        startPieDetailProgress();
                    }
                }
            }, 250);

            // 3.5秒长按进入详情（分类、任务历史或"其他"详情）
            const initialSlice = getPieSliceAtPoint(container, meta, e.clientX, e.clientY);
            if (initialSlice) {
                if (meta.view === 'category' && initialSlice.name === '其他' && initialSlice.otherCategories && initialSlice.otherCategories.length > 0) {
                    pieDetailLongPressTimer = setTimeout(() => {
                        // [v5.8.0] 进入详情页震动反馈
                        if (typeof Android !== 'undefined' && Android.vibrate) {
                            Android.vibrate(20);
                        } else if (navigator.vibrate) {
                            navigator.vibrate(20);
                        }
                        hidePieTooltip();
                        showOtherCategoriesDetail(initialSlice.otherCategories, meta.typeKey || 'earn', true);
                    }, 3500);
                } else if (meta.view === 'category') {
                    pieDetailLongPressTimer = setTimeout(() => {
                        // [v5.8.0] 进入详情页震动反馈
                        if (typeof Android !== 'undefined' && Android.vibrate) {
                            Android.vibrate(20);
                        } else if (navigator.vibrate) {
                            navigator.vibrate(20);
                        }
                        hidePieTooltip();
                        showCategoryDetail(initialSlice.name, meta.typeKey || 'earn', true);
                    }, 3500);
                } else if (meta.view === 'task' && initialSlice.taskId && initialSlice.name !== '其他') {
                    pieDetailLongPressTimer = setTimeout(() => {
                        // [v5.8.0] 进入详情页震动反馈
                        if (typeof Android !== 'undefined' && Android.vibrate) {
                            Android.vibrate(20);
                        } else if (navigator.vibrate) {
                            navigator.vibrate(20);
                        }
                        hidePieTooltip();
                        showTaskHistory(initialSlice.taskId);
                    }, 3500);
                // [v7.9.6] 任务视图：系统任务进入专用详情页
                } else if (meta.view === 'task' && (initialSlice.isSystem || initialSlice.name === '屏幕时间管理' || initialSlice.name === '睡眠时间管理' || initialSlice.name === '小睡')) {
                    pieDetailLongPressTimer = setTimeout(() => {
                        if (typeof Android !== 'undefined' && Android.vibrate) {
                            Android.vibrate(20);
                        } else if (navigator.vibrate) {
                            navigator.vibrate(20);
                        }
                        hidePieTooltip();
                        showSystemTaskHistory(initialSlice.name, meta.typeKey || 'earn', true);
                    }, 3500);
                } else if (meta.view === 'task' && initialSlice.name === '其他' && initialSlice.otherTasks && initialSlice.otherTasks.length > 0) {
                    pieDetailLongPressTimer = setTimeout(() => {
                        // [v5.8.0] 进入详情页震动反馈
                        if (typeof Android !== 'undefined' && Android.vibrate) {
                            Android.vibrate(20);
                        } else if (navigator.vibrate) {
                            navigator.vibrate(20);
                        }
                        hidePieTooltip();
                        showOtherTasksDetail(initialSlice.otherTasks, meta.typeKey || 'earn', true);
                    }, 3500);
                }
            }
        };

        container.addEventListener('pointerdown', pointerDownHandler);
    });
}

// [v7.9.6] 系统任务历史详情弹窗（屏幕时间、睡眠、小睡）
// 重新设计：使用与普通任务相同的 historyModal，保持一致性
let currentSystemTaskName = null; // 当前查看的系统任务名称
let currentSystemTaskCalendarDate = new Date(); // 系统任务日历当前月份

function showSystemTaskHistory(taskName, typeKey = 'earn', fromPie = false) {
    // 设置当前系统任务
    currentSystemTaskName = taskName;
    currentHistoryTask = null; // 清除普通任务引用
    currentHistoryView = 'list';
    currentHistoryCalendarDate = new Date();
    currentSystemTaskCalendarDate = new Date();
    currentHistorySelectedDate = null;
    
    // [v7.9.7] 系统任务名称映射（历史数据兼容）
    const nameVariants = {
        '屏幕时间管理': ['屏幕时间管理'],
        '睡眠时间管理': ['睡眠时间管理', '😴 睡眠时间管理'],
        '小睡': ['小睡', '💤 小睡']
    };
    const matchNames = nameVariants[taskName] || [taskName];
    
    // 设置弹窗标题
    document.getElementById('historyModalTitle').textContent = `${taskName} - 历史记录`;
    // [v9.29.3] 重置筛选行（从日期筛选返回全部时恢复默认文本）
    const listHeader = document.querySelector('.history-list-header');
    if (listHeader) listHeader.innerHTML = '历史记录';
    
    // 保存用于日期筛选的原始任务名
    currentSystemTaskName = taskName;
    
    // 获取所有该系统任务的交易（不限制类型，用于日历）
    const allSystemTransactions = transactions.filter(t => {
        if (!t.isSystem || t.undone) return false;
        return matchNames.some(n => t.taskName === n || t.taskName?.includes(n));
    }).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    
    // 渲染列表
    const listContainer = document.getElementById('historyContentList');
    
    // [v7.9.7] 睡眠时间管理添加手动录入按钮
    let headerHtml = '';
    if (taskName === '睡眠时间管理') {
        headerHtml = `<div class="system-task-header" style="padding: 12px 0; border-bottom: 1px solid var(--border-color); margin-bottom: 8px;">
            <button class="btn btn-primary btn-sm" onclick="showManualSleepModal()" style="width: 100%;">
                <span style="margin-right: 6px;">📝</span>手动添加睡眠记录
            </button>
        </div>`;
    }
    
    if (allSystemTransactions.length === 0) {
        listContainer.innerHTML = headerHtml + '<div class="empty-message">暂无历史记录</div>';
    } else {
        listContainer.innerHTML = headerHtml + allSystemTransactions.map(transaction => {
            const isPositive = transaction.type === 'earn' || (!transaction.type && transaction.amount > 0);
            const amount = Math.abs(transaction.amount);
            
            // 解析描述
            let title = '';
            let detail = '';
            
            // [v7.16.0] 睡眠记录特殊处理（统一处理夜间睡眠和小睡）
            if (transaction.sleepData) {
                const sd = transaction.sleepData;
                if (sd.sleepType === 'nap') {
                    const durationMins = sd.durationMinutes || sd.duration;
                    const bedtimeMs = sd.startTime || sd.bedtime;
                    const wakeTimeMs = sd.wakeTime;
                    if (bedtimeMs && wakeTimeMs) {
                        const bedDate = new Date(bedtimeMs);
                        const wakeDate = new Date(wakeTimeMs);
                        title = `💤 ${formatTimeHM(bedDate)} ~ ${formatTimeHM(wakeDate)}`;
                    } else {
                        title = durationMins ? `💤 小睡 ${durationMins}分钟` : '💤 小睡';
                    }
                    if (durationMins) detail = `小睡 ${durationMins}分钟`;
                } else {
                    const bedtimeMs = sd.startTime || sd.bedtime;
                    const wakeTimeMs = sd.wakeTime;
                    if (bedtimeMs && wakeTimeMs) {
                        const bedDate = new Date(bedtimeMs);
                        const wakeDate = new Date(wakeTimeMs);
                        title = `${formatTimeHM(bedDate)} ~ ${formatTimeHM(wakeDate)}`;
                    } else {
                        title = '睡眠结算';
                    }
                    const durationMins = sd.durationMinutes || sd.duration;
                    if (durationMins) {
                        const hours = Math.floor(durationMins / 60);
                        const mins = durationMins % 60;
                        detail = `睡眠 ${hours}小时${mins > 0 ? mins + '分钟' : ''}`;
                    }
                }
            }
            // 屏幕时间特殊处理：解析 description 获取使用时间/限制时间
            else if (taskName === '屏幕时间管理' || transaction.taskName === '屏幕时间管理') {
                const desc = transaction.description || '';
                const match = desc.match(/📱\s*屏幕时间:\s*(.+?)\/(.+?)\s*\((奖励|超出)/);
                // [v9.15.2-fix] 多端区分：标题末尾追加设备名（统一工具函数，老新数据都支持）
                const stDeviceSuffix = getScreenTimeDeviceSuffix(transaction);
                if (match) {
                    title = (isPositive ? '节省奖励' : '超出惩罚') + stDeviceSuffix;
                    detail = `${match[1].trim()} / ${match[2].trim()}`;
                } else {
                    title = (isPositive ? '屏幕时间节省奖励' : '屏幕时间超出惩罚') + stDeviceSuffix;
                }
            }
            // 默认
            else {
                title = transaction.note || transaction.description || taskName;
            }
            
            // [v9.38.0] 展示用真实发生时刻；时刻未知则显示 —:—
            const dateTimeStr = formatRecordTime(transaction);

            return `<div class="history-item" id="history-item-${transaction.id}">
                        <div class="history-info" title="${escapeHtml(transaction.description || '')}">
                            <div class="history-description">
                                <div class="desc-line-1">${escapeHtml(title)}</div>
                                ${detail ? `<div class="desc-line-2">${escapeHtml(detail)}</div>` : ''}
                            </div>
                            <div class="history-time">${dateTimeStr}</div>
                        </div>
                        <div class="history-amount-wrapper">
                            <div class="history-amount ${isPositive ? 'positive' : 'negative'}">${isPositive ? '+' : '-'}${formatTime(amount)}</div>
                        </div>
                        <button class="undo-btn" onclick="undoSystemTransaction('${transaction.id}')" title="撤回此条记录">撤回</button>
                    </div>`;
        }).join('');
    }
    
    // 渲染日历
    renderSystemTaskCalendar(taskName, matchNames, allSystemTransactions);
    
    document.getElementById('historyModal').classList.add('show');
}

// [v7.9.6] 渲染系统任务日历
function renderSystemTaskCalendar(taskName, matchNames, taskTransactions) {
    const container = document.getElementById('historyContentCalendar');
    if (!container) return;
    
    // 聚合每日数据
    const dailyData = new Map();
    taskTransactions.forEach(t => {
        const localDateStr = getLocalDateString(t.timestamp);
        if (!dailyData.has(localDateStr)) {
            dailyData.set(localDateStr, { earnCount: 0, spendCount: 0, earnAmount: 0, spendAmount: 0 });
        }
        const dayData = dailyData.get(localDateStr);
        const isEarn = t.type === 'earn' || (!t.type && t.amount > 0);
        if (isEarn) {
            dayData.earnCount++;
            dayData.earnAmount += Math.abs(t.amount);
        } else {
            dayData.spendCount++;
            dayData.spendAmount += Math.abs(t.amount);
        }
    });
    
    // 准备日历
    const year = currentSystemTaskCalendarDate.getFullYear();
    const month = currentSystemTaskCalendarDate.getMonth();
    const firstDayOfMonth = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    
    // 渲染导航
    let navHTML = `<div class="report-header" style="margin-bottom: var(--space-lg);">
        <h2 class="report-title" style="font-size: 1rem;">${year}年 ${month + 1}月</h2>
        <div class="heatmap-nav">
            <button onclick="navigateSystemTaskCalendar(-1)">&lt;</button>
            <button onclick="navigateSystemTaskCalendar(1)">&gt;</button>
        </div>
    </div>`;
    
    // 渲染网格
    let gridHTML = `<div class="heatmap-grid-wrapper">
        <div class="heatmap-weekdays">
            <span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span>
        </div>
        <div class="heatmap-grid">`;
    
    for (let i = 0; i < firstDayOfMonth; i++) {
        gridHTML += `<div class="heatmap-spacer"></div>`;
    }
    
    for (let day = 1; day <= daysInMonth; day++) {
        const currentDate = new Date(year, month, day);
        const localDateStr = getLocalDateString(currentDate);
        const data = dailyData.get(localDateStr);
        
        let colorClass = '';
        let title = `${localDateStr}`;
        
        if (data) {
            const netAmount = data.earnAmount - data.spendAmount;
            if (netAmount > 0) {
                // 净获得：绿色
                if (netAmount < 3600) colorClass = 'task-cal-green-1';
                else if (netAmount <= 10800) colorClass = 'task-cal-green-2';
                else colorClass = 'task-cal-green-3';
            } else if (netAmount < 0) {
                // 净消费：红色
                const absNet = Math.abs(netAmount);
                if (absNet < 3600) colorClass = 'task-cal-red-1';
                else if (absNet <= 10800) colorClass = 'task-cal-red-2';
                else colorClass = 'task-cal-red-3';
            }
            title += `: 获得 ${formatTime(data.earnAmount)}, 消费 ${formatTime(data.spendAmount)}`;
        }
        
        gridHTML += `<div class="heatmap-day" title="${title}" onclick="filterSystemHistoryByDate('${localDateStr}')" style="cursor: pointer;">
                        <div class="heatmap-day-content ${colorClass}">${day}</div>
                     </div>`;
    }
    gridHTML += `</div></div>`;
    
    // 渲染图例
    let legendHTML = `<div class="heatmap-legend">
        <span>净消费</span>
        <div class="heatmap-legend-scale">
            <div class="task-cal-red-3"></div>
            <div class="task-cal-red-2"></div>
            <div class="task-cal-red-1"></div>
            <div style="background: var(--card-bg); border: 1px solid var(--border-color);"></div>
            <div class="task-cal-green-1"></div>
            <div class="task-cal-green-2"></div>
            <div class="task-cal-green-3"></div>
        </div>
        <span>净获得</span>
    </div>`;
    
    container.innerHTML = navHTML + gridHTML + legendHTML;
}

// [v7.9.6] 导航系统任务日历
function navigateSystemTaskCalendar(delta) {
    currentSystemTaskCalendarDate.setMonth(currentSystemTaskCalendarDate.getMonth() + delta);
    if (currentSystemTaskName) {
        // [v7.9.7] 系统任务名称映射（历史数据兼容）
        const nameVariants = {
            '屏幕时间管理': ['屏幕时间管理'],
            '睡眠时间管理': ['睡眠时间管理', '😴 睡眠时间管理'],
            '小睡': ['小睡', '💤 小睡']
        };
        const matchNames = nameVariants[currentSystemTaskName] || [currentSystemTaskName];
        const allSystemTransactions = transactions.filter(t => {
            if (!t.isSystem || t.undone) return false;
            return matchNames.some(n => t.taskName === n || t.taskName?.includes(n));
        });
        renderSystemTaskCalendar(currentSystemTaskName, matchNames, allSystemTransactions);
    }
}

// [v7.9.6] 按日期筛选系统任务历史
function filterSystemHistoryByDate(dateStr) {
    if (!currentSystemTaskName) return;
    
    // [v7.9.7] 系统任务名称映射（历史数据兼容）
    const nameVariants = {
        '屏幕时间管理': ['屏幕时间管理'],
        '睡眠时间管理': ['睡眠时间管理', '😴 睡眠时间管理'],
        '小睡': ['小睡', '💤 小睡']
    };
    const matchNames = nameVariants[currentSystemTaskName] || [currentSystemTaskName];
    
    // 获取该日期的交易
    const dayTransactions = transactions.filter(t => {
        if (!t.isSystem || t.undone) return false;
        if (!matchNames.some(n => t.taskName === n || t.taskName?.includes(n))) return false;
        return getLocalDateString(t.timestamp) === dateStr;
    }).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    
    const listContainer = document.getElementById('historyContentList');
    const listHeader = document.querySelector('.history-list-header');
    
    // 更新标题显示筛选状态
    document.getElementById('historyModalTitle').textContent = `${currentSystemTaskName} - ${dateStr}`;
    // [v9.29.3] 利用已有的 .history-list-header 行显示筛选信息（与普通任务历史一致）
    if (listHeader) listHeader.innerHTML = `历史记录 <span style="font-weight: normal; font-size: 0.8rem; color: var(--text-color-light);">(筛选: ${dateStr}) <span onclick="showSystemTaskHistory('${currentSystemTaskName}')" style="cursor: pointer; color: var(--color-primary);">[查看全部]</span></span>`;
    
    if (dayTransactions.length === 0) {
        listContainer.innerHTML = `<div class="empty-message">${dateStr} 暂无记录</div>`;
    } else {
        listContainer.innerHTML = dayTransactions.map(transaction => {
            const isPositive = transaction.type === 'earn' || (!transaction.type && transaction.amount > 0);
            const amount = Math.abs(transaction.amount);
            
            let title = '';
            let detail = '';
            
            // [v7.16.0] 睡眠记录特殊处理（统一处理夜间睡眠和小睡）
            if (transaction.sleepData) {
                const sd = transaction.sleepData;
                if (sd.sleepType === 'nap') {
                    const durationMins = sd.durationMinutes || sd.duration;
                    const bedtimeMs = sd.startTime || sd.bedtime;
                    const wakeTimeMs = sd.wakeTime;
                    if (bedtimeMs && wakeTimeMs) {
                        const bedDate = new Date(bedtimeMs);
                        const wakeDate = new Date(wakeTimeMs);
                        title = `💤 ${formatTimeHM(bedDate)} ~ ${formatTimeHM(wakeDate)}`;
                    } else {
                        title = durationMins ? `💤 小睡 ${durationMins}分钟` : '💤 小睡';
                    }
                    if (durationMins) detail = `小睡 ${durationMins}分钟`;
                } else {
                    const bedtimeMs = sd.startTime || sd.bedtime;
                    const wakeTimeMs = sd.wakeTime;
                    if (bedtimeMs && wakeTimeMs) {
                        const bedDate = new Date(bedtimeMs);
                        const wakeDate = new Date(wakeTimeMs);
                        title = `${formatTimeHM(bedDate)} ~ ${formatTimeHM(wakeDate)}`;
                    } else {
                        title = '睡眠结算';
                    }
                    const durationMins = sd.durationMinutes || sd.duration;
                    if (durationMins) {
                        const hours = Math.floor(durationMins / 60);
                        const mins = durationMins % 60;
                        detail = `睡眠 ${hours}小时${mins > 0 ? mins + '分钟' : ''}`;
                    }
                }
            }
            // 屏幕时间特殊处理：解析 description 获取使用时间/限制时间
            // [v9.29.3-fix] displayName 在此函数未定义，改用 currentSystemTaskName
            else if (currentSystemTaskName === '屏幕时间管理' || transaction.taskName === '屏幕时间管理') {
                const desc = transaction.description || '';
                const match = desc.match(/📱\s*屏幕时间:\s*(.+?)\/(.+?)\s*\((奖励|超出)/);
                // [v9.15.2-fix] 多端区分：日历视图的屏幕时间明细也要加设备名后缀
                // 优先级：1) taskNameDisplay（新数据）；2) screenTimeData.deviceId 重建（老数据）
                let stDeviceSuffix2 = '';
                const tnd2 = transaction.taskNameDisplay || '';
                const tndMatch2 = tnd2.match(/^屏幕时间管理\s*·\s*(.+)$/);
                if (tndMatch2) {
                    stDeviceSuffix2 = ` · ${tndMatch2[1]}`;
                } else if (transaction.screenTimeData?.deviceId && typeof getDeviceNameById === 'function') {
                    const devName = getDeviceNameById(transaction.screenTimeData.deviceId);
                    if (devName) stDeviceSuffix2 = ` · ${devName}`;
                }
                if (match) {
                    title = (isPositive ? '节省奖励' : '超出惩罚') + stDeviceSuffix2;
                    detail = `${match[1].trim()} / ${match[2].trim()}`;
                } else {
                    title = (isPositive ? '屏幕时间节省奖励' : '屏幕时间超出惩罚') + stDeviceSuffix2;
                }
            }
            // 默认
            else {
                title = transaction.note || transaction.description || currentSystemTaskName;
            }

            // [v9.38.0] 展示用真实发生时刻；时刻未知则显示 —:—
            const timeStr = formatRecordTimeHM(transaction);
            
            return `<div class="history-item">
                        <div class="history-info">
                            <div class="history-description">
                                <div class="desc-line-1">${escapeHtml(title)}</div>
                                ${detail ? `<div class="desc-line-2">${escapeHtml(detail)}</div>` : ''}
                            </div>
                            <div class="history-time">${timeStr}</div>
                        </div>
                        <div class="history-amount-wrapper">
                            <div class="history-amount ${isPositive ? 'positive' : 'negative'}">${isPositive ? '+' : '-'}${formatTime(amount)}</div>
                        </div>
                    </div>`;
        }).join('');
    }
}

// [v5.1.1] 时间流图长按弹窗交互（仅7天周期内生效）
let flowTooltipPointerId = null;
let flowTooltipLongPressTimer = null;
let flowTooltipLongPressActive = false;
let flowTooltipLongPressCooldown = false;
let flowTooltipTouchMoveBlocker = null;
let flowTooltipMoveHandler = null;
let flowTooltipEndHandler = null;
let flowTooltipRAFId = null;
let flowTooltipCurrentCategory = null;
const FLOW_SWIPE_THRESHOLD = 12;

function hideFlowTooltip() {
    const tooltipEl = document.getElementById('flowTooltip');
    if (!tooltipEl) return;
    tooltipEl.classList.remove('show', 'moving');
    if (flowTooltipRAFId) cancelAnimationFrame(flowTooltipRAFId);
    flowTooltipRAFId = null;
    flowTooltipCurrentCategory = null;
}

function showFlowTooltip(meta, clientX, clientY, isMoving) {
    const tooltipEl = document.getElementById('flowTooltip');
    if (!tooltipEl) return;

    // [v5.8.0] 显示任务明细和日期
    const taskDetailsHtml = meta.taskDetails && meta.taskDetails.length > 0 
        ? meta.taskDetails.map(td => 
            `<div class="trend-tooltip-row" style="font-size:0.8rem;">
                <span style="max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(td.name)}${td.count > 1 ? ` ×${td.count}` : ''}</span>
                <span>${formatTime(td.duration)}</span>
            </div>`
        ).join('') 
        : '';
    
    const datesHtml = meta.dates && meta.dates.length > 0
        ? `<div style="font-size:0.75rem;opacity:0.7;margin-top:6px;padding-top:6px;border-top:1px solid rgba(128,128,128,0.2);">
            📅 ${meta.dates.map(d => {
                const [y, m, day] = d.split('-');
                return `${parseInt(m)}/${parseInt(day)}`;
            }).join('、')}
        </div>`
        : '';

    const html = `<span class="trend-tooltip-title" style="display:flex;align-items:center;gap:6px;">
            <span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${meta.color};"></span>
            ${escapeHtml(meta.category)}
        </span>
        <div class="trend-tooltip-list">
            <div class="trend-tooltip-row"><span>占比</span><span>${meta.percent}%</span></div>
            <div class="trend-tooltip-row"><span>${meta.typeLabel}</span><span>${formatTime(meta.duration)}</span></div>
        </div>
        ${taskDetailsHtml ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(128,128,128,0.2);">${taskDetailsHtml}</div>` : ''}
        ${datesHtml}`;

    const categoryChanged = flowTooltipCurrentCategory !== meta.category;
    if (!isMoving || categoryChanged) {
        tooltipEl.innerHTML = `<div class="trend-tooltip-content">${html}</div>`;
        flowTooltipCurrentCategory = meta.category;
    }
    tooltipEl.classList.add('show');
    tooltipEl.classList.toggle('moving', !!isMoving);

    const applyPosition = () => {
        const margin = 8;
        const rect = tooltipEl.getBoundingClientRect();
        let left = clientX - rect.width / 2;
        let top = clientY - rect.height - 12;
        if (left + rect.width + margin > window.innerWidth) left = window.innerWidth - rect.width - margin;
        if (left < margin) left = margin;
        if (top < margin) top = clientY + 12;
        tooltipEl.style.left = `${left}px`;
        tooltipEl.style.top = `${top}px`;
    };

    if (isMoving) {
        if (flowTooltipRAFId) cancelAnimationFrame(flowTooltipRAFId);
        flowTooltipRAFId = requestAnimationFrame(() => {
            applyPosition();
            flowTooltipRAFId = null;
        });
    } else {
        applyPosition();
    }
}

function getFlowSegmentAtPoint(clientX, clientY) {
    const segments = document.querySelectorAll('.flow-bar-segment[data-flow-meta]');
    for (const seg of segments) {
        const rect = seg.getBoundingClientRect();
        if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
            try {
                return JSON.parse(decodeURIComponent(seg.getAttribute('data-flow-meta')));
            } catch(e) {}
        }
    }
    return null;
}

function initFlowTooltips() {
    const tooltipEl = document.getElementById('flowTooltip');
    if (!tooltipEl) return;
    hideFlowTooltip();

    const segments = document.querySelectorAll('.flow-bar-segment[data-flow-meta]');
    segments.forEach(segment => {
        const pointerDownHandler = (e) => {
            if (e.pointerType === 'mouse') return;
            clearTimeout(flowTooltipLongPressTimer);
            flowTooltipPointerId = e.pointerId;
            flowTooltipLongPressActive = false;
            flowTooltipLongPressCooldown = false;
            const startX = e.clientX;
            const startY = e.clientY;

            // 立即添加touchmove阻断器
            if (flowTooltipTouchMoveBlocker) {
                window.removeEventListener('touchmove', flowTooltipTouchMoveBlocker, { passive: false, capture: true });
            }
            flowTooltipTouchMoveBlocker = (ev) => { ev.preventDefault(); };
            window.addEventListener('touchmove', flowTooltipTouchMoveBlocker, { passive: false, capture: true });

            const moveHandler = (evt) => {
                if (evt.pointerId !== flowTooltipPointerId) return;
                if (flowTooltipLongPressActive) {
                    evt.preventDefault();
                    evt.stopPropagation();
                    const foundMeta = getFlowSegmentAtPoint(evt.clientX, evt.clientY);
                    if (foundMeta) {
                        showFlowTooltip(foundMeta, evt.clientX, evt.clientY, true);
                    } else {
                        // 在空白区域也更新位置
                        if (tooltipEl.classList.contains('show')) {
                            tooltipEl.classList.add('moving');
                            if (flowTooltipRAFId) cancelAnimationFrame(flowTooltipRAFId);
                            flowTooltipRAFId = requestAnimationFrame(() => {
                                const margin = 8;
                                const rect = tooltipEl.getBoundingClientRect();
                                let left = evt.clientX - rect.width / 2;
                                let top = evt.clientY - rect.height - 12;
                                if (left + rect.width + margin > window.innerWidth) left = window.innerWidth - rect.width - margin;
                                if (left < margin) left = margin;
                                if (top < margin) top = evt.clientY + 12;
                                tooltipEl.style.left = `${left}px`;
                                tooltipEl.style.top = `${top}px`;
                                flowTooltipRAFId = null;
                            });
                        }
                    }
                } else {
                    const dx = Math.abs(evt.clientX - startX);
                    const dy = Math.abs(evt.clientY - startY);
                    if (dx > FLOW_SWIPE_THRESHOLD || dy > FLOW_SWIPE_THRESHOLD) {
                        clearTimeout(flowTooltipLongPressTimer);
                        flowTooltipPointerId = null;
                        if (flowTooltipRAFId) cancelAnimationFrame(flowTooltipRAFId);
                        flowTooltipRAFId = null;
                        if (flowTooltipTouchMoveBlocker) {
                            window.removeEventListener('touchmove', flowTooltipTouchMoveBlocker, { passive: false, capture: true });
                            flowTooltipTouchMoveBlocker = null;
                        }
                        window.removeEventListener('pointermove', flowTooltipMoveHandler, true);
                        window.removeEventListener('pointerup', flowTooltipEndHandler, true);
                        window.removeEventListener('pointercancel', flowTooltipEndHandler, true);
                        flowTooltipMoveHandler = null;
                        flowTooltipEndHandler = null;
                    }
                }
            };

            const endHandler = (evt) => {
                if (flowTooltipPointerId !== null && evt.pointerId !== flowTooltipPointerId) return;
                const wasLongPress = flowTooltipLongPressActive || flowTooltipLongPressCooldown;
                clearTimeout(flowTooltipLongPressTimer);
                flowTooltipPointerId = null;
                flowTooltipLongPressActive = false;
                if (flowTooltipTouchMoveBlocker) {
                    window.removeEventListener('touchmove', flowTooltipTouchMoveBlocker, { passive: false, capture: true });
                    flowTooltipTouchMoveBlocker = null;
                }
                if (flowTooltipRAFId) cancelAnimationFrame(flowTooltipRAFId);
                flowTooltipRAFId = null;
                hideFlowTooltip();
                window.removeEventListener('pointermove', flowTooltipMoveHandler, true);
                window.removeEventListener('pointerup', flowTooltipEndHandler, true);
                window.removeEventListener('pointercancel', flowTooltipEndHandler, true);
                flowTooltipMoveHandler = null;
                flowTooltipEndHandler = null;
                if (wasLongPress) {
                    setTimeout(() => { flowTooltipLongPressCooldown = false; }, 80);
                } else {
                    flowTooltipLongPressCooldown = false;
                }
            };

            flowTooltipMoveHandler = moveHandler;
            flowTooltipEndHandler = endHandler;
            window.addEventListener('pointermove', flowTooltipMoveHandler, { passive: false, capture: true });
            window.addEventListener('pointerup', flowTooltipEndHandler, true);
            window.addEventListener('pointercancel', flowTooltipEndHandler, true);

            flowTooltipLongPressTimer = setTimeout(() => {
                flowTooltipLongPressActive = true;
                flowTooltipLongPressCooldown = true;
                try { segment.setPointerCapture(flowTooltipPointerId); } catch(e) {}
                const meta = getFlowSegmentAtPoint(startX, startY);
                if (meta) {
                    showFlowTooltip(meta, startX, startY, false);
                }
            }, 250);
        };

        segment.addEventListener('pointerdown', pointerDownHandler);
    });
}

// [v7.17.0] 支持展开/收起标签的任务卡片渲染
// options: { isLastVisible: boolean, hiddenCount: number, isExpanded: boolean, category: string }

function renderTaskCards(taskList, options = {}) {
    const todayStr = getLocalDateString(new Date());
    const { isLastVisible, hiddenCount, isExpanded, category, miniForNotRunning, weightView } = options;
    // [v9.31.0] pinScope 标识当前渲染区域：'recent'（最近任务）或 'category'（分类任务）
    const pinScope = options.pinScope || 'recent';

    return taskList.map((task, index) => {
        const isLastCard = index === taskList.length - 1;
        const safeTaskName = escapeHtml(task.name);
        const safeCategory = escapeHtml(task.category);
        const runningTask = runningTasks.get(task.id);
        const isRunning = !!runningTask;
        const color = categoryColors.get(task.category) || '#666';
        const badgeGradient = getBadgeGradient(color);
        const habitClass = task.isHabit ? 'is-habit' : '';
        // [v9.29.4] 不再在卡片上写 --spring-i（原来的是死值，无 CSS 读取）：
        // 分类卡片需继承 .category-tasks 容器上的 --spring-i（分类序号）来实现“块级错峰”，若卡片自带会覆盖继承值。
        const habitStyle = task.isHabit ? `style="--habit-color: ${color}"` : '';
        // [v9.37.2] 迷你卡片：本周期习惯已达标 → 任务名加 .habit-met（CSS 变金色），不新增任何元素
        const habitMetNameClass = (task.isHabit && typeof isHabitPeriodMet === 'function' && isHabitPeriodMet(task))
            ? ' habit-met' : '';
        // [v9.45.0] 时限徽标：常态「9:00 前」；当天已有超时记录时不显示任何超时文字标签；按时完成后当天不显示
        const deadlineBadge = tbDeadlineCardBadge(task);
        // [v9.45.1] 迷你卡超时不显示徽标，改为标题变浅灰
        const miniDeadlineLate = tbDeadlineMiniLate(task);

        // [v9.18.2] 迷你卡片模式：1行（色条+任务名+按钮）；运行中任务渲染为标准卡并跳出 grid
        // [v9.20.4] 长按升格的迷你卡也走标准卡模板（停留 10 秒后自动退回）
        // [v9.31.0] 按 pinScope 查对应作用域的升格集合，避免跨区域联动
        const isPinnedMini = miniForNotRunning && PINNED_MINI_CARDS[pinScope].has(task.id);
        if (miniForNotRunning && !isRunning && !isPinnedMini) {
            const cardStyleClass = screenTimeSettings.cardStyle || 'classic';
            const hasBgClass = task.backgroundImage ? 'has-bg' : '';
            const _perfTier = (typeof window !== 'undefined' && window.__perfTier) || 'high';
            const bgUrl = escapeHtml(task.backgroundImage);
            const bgHtml = task.backgroundImage
                ? (_perfTier === 'low'
                    ? `<div class="task-card-bg"><div class="task-card-bg-clear" style="background-image:url('${bgUrl}')"></div><div class="task-card-bg-overlay"></div></div>`
                    : `<div class="task-card-bg"><div class="task-card-bg-blur" style="background-image:url('${bgUrl}')"></div><div class="task-card-bg-clear" style="background-image:url('${bgUrl}')"></div><div class="task-card-bg-overlay"></div></div>`)
                : '';

            // [v9.18.2] 未运行：单行迷你卡（色条+名+按钮）
            // [v9.20.4] 在根 div 加 pointer 事件属性：pointerdown 起 375ms 计时器，到时震动 + 锁定；松开/离开/滚动取消
            // [v9.20.5] weightView 模式下：操作按钮替换为 finalScore 数字
            let actionButton = '';
            if (weightView && typeof _lastRecommendBreakdown !== 'undefined' && _lastRecommendBreakdown.size > 0) {
                const bd = _lastRecommendBreakdown.get(task.id);
                const score = (bd && typeof bd.finalScore === 'number') ? bd.finalScore.toFixed(1) : '—';
                actionButton = `<button class="task-btn weight-view-btn" onclick="showScoreBreakdown('${task.id}')" title="点击查看分数明细">${score}</button>`;
            } else {
                switch (task.type) {
                    case 'reward': actionButton = `<button class="task-btn success solo" onclick="completeTask('${task.id}')">完成</button>`; break;
                    case 'instant_redeem': actionButton = `<button class="task-btn danger solo" onclick="redeemTask('${task.id}')">兑换</button>`; break;
                    default: actionButton = `<button class="task-btn primary solo" onclick="startTask(event, '${task.id}')">开始</button>`; break;
                }
            }
            const miniSingleRow = `<div class="task-row mini-single-row"><div class="task-category mini-category-label" style="--category-gradient: ${getCategoryGradient(color)}; --cat-rgb: ${(() => { const rgb = hexToRgb(color); return rgb ? `${rgb.r}, ${rgb.g}, ${rgb.b}` : '124, 77, 255'; })()}; background: ${getCategoryGradient(color)};">${safeCategory.charAt(0)}</div><div class="task-name${habitMetNameClass}${miniDeadlineLate ? ' deadline-late' : ''}" title="${safeTaskName}">${safeTaskName}</div>${deadlineBadge}<div class="mini-actions-inline">${actionButton}</div></div>`;
            return `<div class="task-card task-card-mini ${cardStyleClass} ${habitClass} ${hasBgClass}" ${habitStyle} data-task-id="${task.id}" oncontextmenu="return false" onpointerdown="window.__pinMiniStart &amp;&amp; window.__pinMiniStart('${task.id}', event)" onpointerup="window.__pinMiniCancel &amp;&amp; window.__pinMiniCancel('${task.id}')" onpointerleave="window.__pinMiniCancel &amp;&amp; window.__pinMiniCancel('${task.id}')" ontouchmove="window.__pinMiniCancel &amp;&amp; window.__pinMiniCancel('${task.id}')">${bgHtml}${miniSingleRow}</div>`;
        }

        // [v9.18.2] 运行中的迷你卡：标记 running-in-grid（CSS 会用 position:absolute 跳出 grid），结构走标准卡
        if (miniForNotRunning && isRunning) {
            // 标记：渲染完标准卡后用 CSS 跳出 grid 防止拉高同 row 兄弟
            // 这里通过在外层加 class 实现，但本函数返回的是 div，故在下方注入
        }
        
        // [v5.6.0] 开启自动补录的任务禁用手动补录
        const canBackdate = ['continuous', 'continuous_redeem', 'reward', 'instant_redeem'].includes(task.type);
        // [v5.6.0] 根据是否开启自动补录显示不同菜单项
        // [v9.36.5] 网页端无 UsageStats 采集能力，开启自动补录的任务降级为普通手动补录
        const hasAutoDetect = task.appPackage && task.autoDetect && isAutoDetectAvailable();
        let backdateMenuItem = '';
        if (canBackdate) {
            if (hasAutoDetect) {
                // 开启自动补录：显示手动触发按钮
                backdateMenuItem = `<div class="task-card-menu-item" onclick="event.stopPropagation(); runAutoDetectForTask('${task.id}')">🤖 补录</div>`;
            } else {
                // 未开启自动补录：显示手动补录按钮
                backdateMenuItem = `<div class="task-card-menu-item" onclick="event.stopPropagation(); showBackdateModal('${task.id}')">📆 补录</div>`;
            }
        }

        const isMenuOpen = task.id === activeMenuTaskId;
        const menuClass = isMenuOpen ? 'task-card-menu show' : 'task-card-menu';
        const menuDiv = `<div class="${menuClass}"> 
                            <div class="task-card-menu-item" onclick="editTask(tasks.find(t => t.id === '${task.id}'))">✏️ 编辑</div>
                            <div class="task-card-menu-item" onclick="showTaskHistory('${task.id}')">📋 历史</div>
                            ${backdateMenuItem}
                        </div>`;
        // [v7.25.6] 备注图标：有备注时显示，点击 toast 展示内容
        const noteIcon = (task.note && task.note.trim())
            ? `<span class="task-note-icon" onclick="event.stopPropagation(); showTaskNote('${task.id}')" title="${escapeHtml(task.note.trim())}">📝</span>`
            : '';
        const titleRow = `<div class="task-row title-row">
                            <div class="task-name-wrap">
                                <div class="task-name" title="${safeTaskName}">${safeTaskName}</div>
                                ${deadlineBadge}
                                ${noteIcon}
                            </div>
                            <!-- [v6.2.4-Fix] 改用 div 替代 button 以彻底根除原生样式干扰 -->
                            <div class="more-btn" role="button" tabindex="0" onclick="toggleTaskMenu(event)">...</div>
                            ${menuDiv}
                        </div>`;
                        
        // [v5.1.0] 分类标签渐变（左深右浅）
        const categoryGradient = getCategoryGradient(color); // 标签：左深右浅
        const catRgb = hexToRgb(color);
        const catRgbStr = catRgb ? `${catRgb.r}, ${catRgb.g}, ${catRgb.b}` : '124, 77, 255';
        let statusDetails = `<span class="task-category" style="--category-gradient: ${categoryGradient}; --cat-rgb: ${catRgbStr}; background: ${categoryGradient};">${safeCategory}</span>`; 
        
        if (task.isHabit) {
            const periodInfoToday = getHabitPeriodInfo(task, transactions, new Date());
            const targetCount = periodInfoToday.targetCount || 1; 
            const dailyLimit = task.habitDetails.dailyLimit || Infinity;
            // [v9.44.0] 设置目标的计时获得任务仅统计真正达标的记录
            const completionsToday = transactions.filter(t => {
                const isSameTask = t.taskId === task.id;
                const isToday = getLocalDateString(t.timestamp) === todayStr;
                const isEarn = t.type === 'earn';
                if (!isSameTask || !isToday || !isEarn) return false;
                // [v9.44.0] 设置目标的计时获得任务，仅统计达标记录
                if (hasGoal(task)) {
                    if (typeof t.targetMet === 'boolean') return t.targetMet;
                    const raw = (typeof getRawUsageSecondsFromTransaction === 'function')
                        ? getRawUsageSecondsFromTransaction(t)
                        : (t.amount || 0);
                    return raw >= task.goal.value;
                }
                return true;
            }).length;
            
            const isTargetAchieved = periodInfoToday.currentCount >= targetCount;
            const isDailyLimitReached = completionsToday >= dailyLimit;
            const hasValidTodayCompletion = hasHabitValidCompletionOnDate(task, transactions, todayStr);
            
            const unitMap = { daily: '天', weekly: '周', monthly: '月', yearly: '年' };
            const periodText = unitMap[task.habitDetails.period] || '次';
            const isDailyPeriod = task.habitDetails.period === 'daily';
            const periodPrefixMap = { daily: '今日', weekly: '本周', monthly: '本月', yearly: '本年度' };
            const periodPrefix = periodPrefixMap[task.habitDetails.period] || '本期';
            
            // [v7.24.0] 戒除模式卡片状态显示
            const isAbstinence = task.habitDetails.type === 'abstinence';
            const quotaMode = task.habitDetails.quotaMode || 'none';
            
            if (isAbstinence && quotaMode !== 'none') {
                // 戒除/动态倍率模式：显示额度使用量
                const usedRaw = getQuotaPeriodUsage(task);
                const quota = targetCount; // targetCountInPeriod = 额度
                let usedDisplay, quotaDisplay, unit;
                if (task.type === 'continuous_redeem') {
                    usedDisplay = Math.round(usedRaw / 60);
                    quotaDisplay = quota;
                    unit = '分钟';
                } else {
                    usedDisplay = usedRaw;
                    quotaDisplay = quota;
                    unit = '次';
                }
                const ratio = quotaDisplay > 0 ? usedDisplay / quotaDisplay : 0;
                if (ratio > 1) {
                    statusDetails += ` <span class="task-completion-count task-completion-count--quota status-red">超额 ${usedDisplay}/${quotaDisplay}${unit}</span>`;
                } else if (ratio >= 0.8) {
                    statusDetails += ` <span class="task-completion-count task-completion-count--quota status-orange">额度 ${usedDisplay}/${quotaDisplay}${unit}</span>`;
                } else {
                    statusDetails += ` <span class="task-completion-count task-completion-count--quota status-blue">额度 ${usedDisplay}/${quotaDisplay}${unit}</span>`;
                }
            } else if (isAbstinence) {
                const used = periodInfoToday.currentCount;
                const limit = targetCount;

                if (isDailyPeriod && used > limit) {
                    statusDetails += ` <span class="task-completion-count status-red">超额 ${used}/${limit}</span>`;
                } else if (isDailyPeriod && used === limit) {
                    statusDetails += ` <span class="task-completion-count status-orange">今日待坚持</span>`;
                } else {
                    statusDetails += ` <span class="task-completion-count status-blue">${periodPrefix}${used}/${limit}</span>`;
                }
            } else {
                // [v7.25.1] 精细化习惯任务状态显示
                const streak = task.habitDetails.streak || 0;
                const currentPeriodCount = periodInfoToday.currentCount;

                if (isTargetAchieved) {
                    // 本期已达标：优先显示连续周期数
                    if (streak > 0) {
                        statusDetails += ` <span class="task-completion-count status-green">已连续${streak}${periodText}</span>`;
                    } else if (isDailyPeriod) {
                        statusDetails += ` <span class="task-completion-count status-green">今日已完成</span>`;
                    } else {
                        statusDetails += ` <span class="task-completion-count status-green">${periodPrefix}已达标</span>`;
                    }
                } else if (isDailyPeriod) {
                    // daily 周期：多目标显示进度，单目标或尚未开始显示待完成
                    if (targetCount > 1 && currentPeriodCount > 0) {
                        statusDetails += ` <span class="task-completion-count status-orange">今日${currentPeriodCount}/${targetCount}次</span>`;
                    } else {
                        statusDetails += ` <span class="task-completion-count status-orange">今日待完成</span>`;
                    }
                } else {
                    // 非 daily 周期：今日有贡献显蓝，否则显橙
                    const hasProgressToday = hasValidTodayCompletion || isDailyLimitReached;
                    const progressColor = hasProgressToday ? 'status-blue' : 'status-orange';
                    statusDetails += ` <span class="task-completion-count ${progressColor}">${periodPrefix}${currentPeriodCount}/${targetCount}次</span>`;
                }
            }

        } else {
            const txCount = transactions.filter(t => t.taskId === task.id).length;
            if (txCount > 0) {
                statusDetails += ` <span class="task-completion-count status-blue">累计${txCount}次</span>`;
            } else if ((task.completionCount || 0) > 0) {
                statusDetails += ` <span class="task-completion-count status-blue">累计${task.completionCount}次</span>`;
            }
        }
        

        const statusRow = `<div class="task-row"><div class="task-details">${statusDetails}</div></div>`;
        // [第三行文案统一] emoji 在数字前；时长沿用数据区紧凑英文口径（如 8h15m）
        const __fmtShort = (sec) => (typeof formatKpiTimeCompact === 'function' ? formatKpiTimeCompact(sec) : formatTime(sec));
        const __multTxt = `⚡${Number(task.multiplier) || 1}x`;
        // 临时目标不做特殊显示：与任务自带目标同样按「倍率 目标 达标奖励」呈现
        const __runTargetSec = isRunning ? getRunTargetSeconds(task, runningTask) : 0;
        const __targetSec = __runTargetSec > 0 ? __runTargetSec : getTaskGoalSeconds(task);
        let paramsText = '';
        // 运行中且带目标（即第三行有计时徽章）时：只显示目标一项，倍率与奖励都不显示
        if (isRunning && __runTargetSec > 0) {
            paramsText = `🎯${__fmtShort(__runTargetSec)}`;
        } else if (__targetSec > 0) {
            const __parts = [__multTxt, `🎯${__fmtShort(__targetSec)}`];
            if (hasGoal(task) && task.goal.bonus > 0) {
                __parts.push(`🎁${__fmtShort(task.goal.bonus)}`);
            }
            paramsText = __parts.join('&nbsp;&nbsp;');
        } else {
            switch (task.type) {
                case 'reward': paramsText = `🎁${__fmtShort(task.fixedTime)}`; break;
                case 'instant_redeem': paramsText = `💳${__fmtShort(task.consumeTime)}`; break;
                case 'continuous': case 'continuous_redeem': paramsText = __multTxt; break;
            }
        }
        let paramsRow = `<div class="task-row task-parameters"><span>${paramsText}</span></div>`;
        let actionRow = '';
        let timerBadge = '';
        if (isRunning) {
            const isPaused = runningTask.isPaused;
            const totalSeconds = Math.floor((runningTask.elapsedTime + (isPaused ? 0 : Date.now() - runningTask.startTime)) / 1000);
            const pauseResumeBtn = isPaused
                ? `<button class="task-btn primary" onclick="resumeTask('${task.id}')">继续</button>`
                : `<button class="task-btn warning" onclick="pauseTask('${task.id}')">暂停</button>`;
            actionRow = `<div class="task-row task-actions">${pauseResumeBtn}<button class="task-btn secondary" onclick="cancelTask('${task.id}')">取消</button><button class="task-btn danger" onclick="stopTask('${task.id}')">结束</button></div>`;

                // [v5.1.0] 运行中徽章放置在参数行，移除进度百分比
                // [计时徽章] 不足 1 小时保留秒（5m30s），有小时才省略秒（1h30m）
                let timerText = formatKpiTimeCompact(totalSeconds, { keepSecondsUnderHour: true }); 
                let timerClass = 'task-timer-badge';
                if (__runTargetSec > 0 && runningTask.achieved) {
                    timerText += `✅`; 
                }
                const pausedBadgeBg = getPausedBadgeBg(); // [v7.20.1] 使用统一函数获取暂停徽章背景
                const badgeBg = isPaused ? pausedBadgeBg : badgeGradient;
                // [v9.39.1] 通透模式：不注入渐变内联样式（改由 CSS 的半透明毛玻璃胶囊接管），
                //   但仍注入 --cat-rgb 供 CSS 派生分类色；暂停态额外加 .paused 类。
                const __badgeStyle = `--cat-rgb: ${catRgbStr};` + (isGlassVisualMode() ? '' : ` background:${badgeBg};`);
                timerBadge = `<span class="${timerClass}${isPaused ? ' paused' : ''}" style="${__badgeStyle}">${timerText}</span>`; 
            paramsRow = `<div class="task-row task-parameters has-timer-badge"><span>${paramsText}</span><span>${timerBadge}</span></div>`;
        
            } else { let actionButton = ''; switch (task.type) { case 'reward': actionButton = `<button class="task-btn success solo" onclick="completeTask('${task.id}')">完成</button>`; break; case 'instant_redeem': actionButton = `<button class="task-btn danger solo" onclick="redeemTask('${task.id}')">兑换</button>`; break; default: actionButton = (task.type === 'continuous')
                        ? `<button class="task-btn primary solo tgt-start" data-start-task="${task.id}" oncontextmenu="return false" onclick="startTask(event, '${task.id}')"><span class="tgt-br l"></span>开始<span class="tgt-br r"></span></button>`
                        : `<button class="task-btn primary solo" onclick="startTask(event, '${task.id}')">开始</button>`; break; } actionRow = `<div class="task-row task-actions">${actionButton}</div>`; } 
    
            // [v5.1.0] 运行中徽章嵌入参数行; [v6.0.0] 添加卡片样式类
            const cardStyleClass = screenTimeSettings.cardStyle || 'classic';

            // [v9.14.0] 任务卡片自定义背景图
            // [v9.17.0-fix] 性能分层：低端机跳过 blur 层（最大渲染优化）
            const hasBgClass = task.backgroundImage ? 'has-bg' : '';
            const _perfTier = (typeof window !== 'undefined' && window.__perfTier) || 'high';
            const bgUrl = escapeHtml(task.backgroundImage);
            const bgHtml = task.backgroundImage
                ? (_perfTier === 'low'
                    // 低端机：跳过 blur 层，只渲染中心清晰 + overlay（mask 渐隐边缘）
                    ? `<div class="task-card-bg"><div class="task-card-bg-clear" style="background-image:url('${bgUrl}')"></div><div class="task-card-bg-overlay"></div></div>`
                    // 中高端机：完整 3 层（blur + clear + overlay）
                    : `<div class="task-card-bg"><div class="task-card-bg-blur" style="background-image:url('${bgUrl}')"></div><div class="task-card-bg-clear" style="background-image:url('${bgUrl}')"></div><div class="task-card-bg-overlay"></div></div>`)
                : '';

            // [v7.17.0] 展开/收起标签
            let expandTag = '';
            if (isLastCard && isLastVisible && hiddenCount > 0 && !isExpanded) {
                // 收起状态：显示 +x 标签
                expandTag = `<div class="task-expand-tag" onclick="event.stopPropagation(); toggleCategoryTaskExpand('${escapeHtml(category)}', event)">+${hiddenCount}</div>`;
            } else if (isLastCard && isExpanded) {
                // 展开状态：显示收起标签
                expandTag = `<div class="task-expand-tag expanded" onclick="event.stopPropagation(); toggleCategoryTaskExpand('${escapeHtml(category)}', event)">收起</div>`;
            }

            // [v9.18.2] 运行中迷你卡：加 running-in-grid class + data-grid-index（CSS 高亮边框）
            // [v9.20.4] 长按升格卡加 mini-pinned-promote class（渲染为标准卡模板）
            // [v9.29.4] 扁平化布局：不再需要 _wrapCardsInRegions 识别，class 仅用于 CSS 样式
            const runningInGridAttrs = (miniForNotRunning && isRunning) ? ' running-in-grid' : '';
            const runningInGridIndex = (miniForNotRunning && isRunning) ? ` data-grid-index="${index}"` : '';
            const pinnedPromoteClass = isPinnedMini ? ' mini-pinned-promote' : '';
            return `<div class="task-card ${cardStyleClass} ${habitClass} ${hasBgClass}${runningInGridAttrs}${pinnedPromoteClass}" ${habitStyle} data-task-id="${task.id}"${runningInGridIndex}>${bgHtml}${titleRow}${statusRow}${paramsRow}${actionRow}${expandTag}</div>`;
    
    }).join(''); 
}

// [v6.4.6] 全局菜单相关
const globalTaskMenu = document.getElementById('globalTaskMenu');

// [v7.25.6] 显示任务备注
function showTaskNote(taskId) {
    const task = tasks.find(t => t.id === taskId);
    if (task && task.note && task.note.trim()) {
        showToast('📝 ' + task.note.trim(), 3000);
    }
}

function toggleTaskMenu(event) {
    event.stopPropagation(); 
    const card = event.target.closest('.task-card');
    if (!card) return;
    const taskId = card.dataset.taskId;
    if (!taskId) return;

    // 切换状态变量
    if (activeMenuTaskId === taskId) {
        closeGlobalTaskMenu();
        return;
    }
    
    activeMenuTaskId = taskId;
    
    // [v6.4.6] 填充并定位全局菜单
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    
    // 构建菜单内容 - 与旧菜单保持一致，点击后关闭菜单
    const menuItems = [
        `<div class="global-task-menu-item" onclick="closeGlobalTaskMenu(); editTask(tasks.find(t => t.id === '${taskId}'))">✏️ 编辑</div>`,
        `<div class="global-task-menu-item" onclick="closeGlobalTaskMenu(); showTaskHistory('${taskId}')">📋 历史</div>`
    ];
    
    // 补录按钮 - 与旧版一致，支持按次任务/按次消费
    const canBackdate = ['continuous', 'continuous_redeem', 'reward', 'instant_redeem'].includes(task.type);
    if (canBackdate) {
        // [v7.3.4] 修复：task.autoDetect 是布尔值，不是对象
        // [v9.36.5] 网页端降级为普通手动补录（同任务卡菜单逻辑）
        if (task.appPackage && task.autoDetect && isAutoDetectAvailable()) {
            menuItems.push(`<div class="global-task-menu-item" onclick="closeGlobalTaskMenu(); runAutoDetectForTask('${taskId}')">🤖 补录</div>`);
        } else {
            menuItems.push(`<div class="global-task-menu-item" onclick="closeGlobalTaskMenu(); showBackdateModal('${taskId}')">📆 补录</div>`);
        }
    }
    
    globalTaskMenu.innerHTML = menuItems.join('');
    
    // 定位菜单
    const moreBtn = card.querySelector('.more-btn');
    const btnRect = moreBtn.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    
    // 菜单位置：按钮下方，右对齐
    let menuTop = btnRect.bottom + 4;
    let menuRight = window.innerWidth - btnRect.right;
    
    // 计算可用高度：卡片底部 - 按钮底部 - 边距
    const maxHeight = cardRect.bottom - btnRect.bottom - 8;
    
    globalTaskMenu.style.top = menuTop + 'px';
    globalTaskMenu.style.right = menuRight + 'px';
    globalTaskMenu.style.left = 'auto';
    globalTaskMenu.style.maxHeight = Math.max(maxHeight, 100) + 'px';
    globalTaskMenu.classList.add('show');
}

function closeGlobalTaskMenu() {
    globalTaskMenu.classList.remove('show');
    activeMenuTaskId = null;
}

document.addEventListener('click', (event) => { 
    // [v6.4.6] 处理全局菜单关闭
    // [v7.10.1] 引导期间不自动关闭菜单
    if (typeof onboardingMenuLocked !== 'undefined' && onboardingMenuLocked) {
        return;
    }
    if (!event.target.closest('.more-btn') && !event.target.closest('.global-task-menu')) {
        closeGlobalTaskMenu();
    }
});

// [v6.4.6] 滚动时关闭全局菜单 - 监听主滚动容器
const appScrollContainer = document.querySelector('.app-scroll-container');
if (appScrollContainer) {
    appScrollContainer.addEventListener('scroll', () => {
        // [v7.10.1] 引导期间不自动关闭菜单
        if (typeof onboardingMenuLocked !== 'undefined' && onboardingMenuLocked) {
            return;
        }
        if (activeMenuTaskId) {
            closeGlobalTaskMenu();
        }
    }, { passive: true });
}

// [v9.28.1] 移除滚动降级机制：用户要求通透效果在滑动时保持一致，不允许临时降低 blur
// 原 v9.28.0-perf 的 initGlassScrollPerf 会在滚动中将 --glass-blur-scale 降至 0.25，
// 导致通透效果可见地变弱再恢复，已删除。

// [v9.24.1] 从外部权威源应用 elapsedTime，保证 startTime 对齐
// 防止"已计入 elapsedTime 的时长 + Date.now()-startTime 的当前段"被重复计入（徽章双倍）
// 契约：徽章公式 = elapsedTime + (isPaused ? 0 : Date.now() - startTime)
//      任何写入 elapsedTime 的代码，running 态下必须同时把 startTime 对齐到 Date.now()
function applyElapsedFromSource(r, sourceElapsedMs, opts) {
    const alignStartTime = !opts || opts.alignStartTime !== false;
    if (!r || typeof sourceElapsedMs !== 'number' || sourceElapsedMs < 0) {
        return r ? (r.elapsedTime || 0) : 0;
    }
    r.elapsedTime = sourceElapsedMs;
    // 关键：只有 running 态下徽章公式才会读 startTime；暂停态不需要对齐
    if (alignStartTime && !r.isPaused) {
        r.startTime = Date.now();
    }
    return r.elapsedTime;
}

// [v9.44.0] 目标能力：仅计时获得任务可设置目标
function hasGoal(task) {
    return !!(task && task.type === 'continuous' && task.goal && Number(task.goal.value) > 0);
}
function getTaskGoalSeconds(task) {
    return hasGoal(task) ? Math.floor(Number(task.goal.value)) : 0;
}
// [v9.44.0] 本次运行的目标时长（全库唯一读取点）
// 优先级：本次运行的临时目标 > 任务级目标
// 注意：临时目标只影响进度/提示/闹钟，不参与金额与习惯计数
function getRunTargetSeconds(task, running) {
    if (!task) return 0;
    const temp = running && running.tempTargetSeconds;
    if (temp > 0) return Math.floor(temp);
    return getTaskGoalSeconds(task);
}

// [v4.3.8] 修复: Habit Nudge 逻辑移至此
function updateRunningTimers() { 
    runningTasks.forEach((runningTask, taskId) => { 
        if (runningTask.isPaused) return; 
        const task = tasks.find(t => t.id === taskId); 
        if (task) { 
            const totalSeconds = Math.floor((runningTask.elapsedTime + Date.now() - runningTask.startTime) / 1000); 
            
            // [v4.7.0] 重构达标提醒逻辑：首次达标检测
            const __runTargetSec = getRunTargetSeconds(task, runningTask);
            if (__runTargetSec > 0 && !runningTask.achieved && totalSeconds >= __runTargetSec) { 
                runningTask.achieved = true; 
                runningTask.achievedTime = Date.now();
                saveLocalCache();
                // [v9.41.2 通知格式改造] 标题带任务名 + 正文时间点，消除长句
                showNotification(`🎯 已达标 · ${task.name}`, `${formatNotifyClock(Date.now())} · 完成今日目标`, 'task');
            }
            
            // [v4.7.0] 10分钟超时提醒
            
            const timerElements = document.querySelectorAll(`.task-card[data-task-id="${taskId}"] .task-timer-badge`);
            if (timerElements.length > 0) {
                const colorHex = categoryColors.get(task.category) || '#666';
                const badgeGradient = getBadgeGradient(colorHex);
                // [v9.39.1] 通透模式：清空内联渐变、补注入 --cat-rgb，实际外观由 CSS 半透明胶囊接管
                const __glassBadge = isGlassVisualMode();
                const __rgb = hexToRgb(colorHex);
                const __catRgb = __rgb ? `${__rgb.r}, ${__rgb.g}, ${__rgb.b}` : '124, 77, 255';
                timerElements.forEach(timerElement => {
                    // [第三行文案统一] 迷你卡与标准卡统一使用紧凑英文时长
                    // [计时徽章] 不足 1 小时保留秒，有小时才省略秒（与初次渲染保持一致）
                    let timerText = formatKpiTimeCompact(totalSeconds, { keepSecondsUnderHour: true });
                    let timerClass = 'task-timer-badge';
                    if (__runTargetSec > 0 && runningTask.achieved) {
                        timerText += `✅`;
                    }
                    timerElement.textContent = timerText;
                    timerElement.className = timerClass;
                    if (__glassBadge) {
                        timerElement.style.background = '';
                        timerElement.style.setProperty('--cat-rgb', __catRgb);
                    } else {
                        timerElement.style.background = badgeGradient;
                    }
                });
            }
        } 
    });
    
    // [v3.15.0] Daily Habit Nudge Check
    if (!notificationSettings.habitNudgeEnabled) return;
    const now = new Date();
    const todayStr = getLocalDateString(now);
    if (notificationSettings.lastNudgeDate === todayStr) return; // 已检查过
    
    const [nudgeHours, nudgeMinutes] = notificationSettings.habitNudgeTime.split(':').map(Number);
    // [批次4] 跨设备错峰（仅本地错峰，非真去重）：阈值 = habitNudgeTime + hash(deviceId)%10 分钟
    let __nudgeOffsetMin = 0;
    try {
        const __devId = (typeof initDeviceId === 'function' && initDeviceId()) || (typeof currentDeviceId === 'string' && currentDeviceId) || '';
        let __h = 0;
        for (let __i = 0; __i < __devId.length; __i++) { __h = (__h * 31 + __devId.charCodeAt(__i)) >>> 0; }
        __nudgeOffsetMin = __h % 10;
    } catch (e) { /* 错峰计算失败则退回原时间 */ }
    let __nudgeTotalMin = nudgeHours * 60 + nudgeMinutes + __nudgeOffsetMin;
    if (__nudgeTotalMin >= 1440) __nudgeTotalMin = 1439; // 临近午夜封顶 23:59，避免当天永不触发
    const __nowMin = now.getHours() * 60 + now.getMinutes();
    if (__nowMin < __nudgeTotalMin) {
        return; // 没到时间（含跨设备错峰偏移）
    }

    // [v4.3.8] 关键修复：使用锁防止异步 saveData 循环
    if (isProcessingNudge) return; // 正在处理，跳过

    isProcessingNudge = true; // 设置锁
    notificationSettings.lastNudgeDate = todayStr; // 立即更新内存

    // 保存更改，并在保存完成后（无论成功/失败）释放锁
    saveLocalCache().finally(() => {
        isProcessingNudge = false;
    });

    // [v7.20.3-fix] 未完成习惯提醒统一为“今日至少一次”口径
    const uncompletedHabits = tasks.filter(t =>
        t.isHabit &&
        t.habitDetails &&
        t.habitDetails.type !== 'abstinence' &&
        ['reward', 'continuous'].includes(t.type) &&
        !hasHabitValidCompletionOnDate(t, transactions, todayStr)
    );

    if (uncompletedHabits.length > 0) {
        const title = '🌙 每日习惯提醒';
        const body = `今天还有 ${uncompletedHabits.length} 个习惯未完成（若今天不完成，本周期将无法达成），例如：${uncompletedHabits[0].name}...`;
        showNotification(title, body, 'habitNudge'); 
    }
    
    // [v4.3.8] 已移除末尾多余的 saveLocalCache()
} 

// 分类展开/收起（无动画，直接切换）
function toggleCategory(category) {
    const isCollapsing = !collapsedCategories.has(category);
    const categoryEl = document.querySelector(`.category-tasks[data-category="${CSS.escape(category)}"]`);
    const listEl = categoryEl?.querySelector('.category-tasks-list');
    const headerEl = categoryEl?.querySelector('.category-header');
    if (!listEl) return;
    
    if (isCollapsing) {
        collapsedCategories.add(category);
        headerEl?.classList.add('collapsed');
        listEl.classList.add('collapsed');
    } else {
        collapsedCategories.delete(category);
        headerEl?.classList.remove('collapsed');
        listEl.classList.remove('collapsed');
    }
    saveCollapsedCategories(); // [v9.2.0] 改造 B: 本端持久化（不再依赖 saveLocalCache）
    saveLocalCache();
}

// [v5.0.0] 切换分类内任务的展开/收起状态
function toggleCategoryTaskExpand(category, event) {
    event.stopPropagation();
    if (expandedTaskCategories.has(category)) {
        expandedTaskCategories.delete(category);
    } else {
        expandedTaskCategories.add(category);
    }
    updateCategoryTasks();
}
function initRecommendWeightSettings() {
    if (typeof updateRecommendWeightUI === 'function') updateRecommendWeightUI();
}

function updateRecommendWeightUI() {
    if (typeof _getNormalizedRecommendWeights !== 'function') return;
    const normalized = _getNormalizedRecommendWeights();
    ['w1', 'w2', 'w3', 'w4'].forEach(key => {
        const upper = key.toUpperCase();
        const slider = document.getElementById(`recommendWeightModal${upper}`);
        const value = document.getElementById(`recommendWeightModal${upper}Value`);
        const percent = Math.round(normalized[key] * 100);
        if (slider && typeof recommendWeights !== 'undefined') slider.value = recommendWeights[key];
        if (value) value.textContent = `${percent}%`;
    });
}

function openRecommendWeightModal() {
    if (typeof updateRecommendWeightUI === 'function') updateRecommendWeightUI();
    const modal = document.getElementById('recommendWeightModal');
    if (modal) modal.classList.remove('hidden');
}

function closeRecommendWeightModal() {
    const modal = document.getElementById('recommendWeightModal');
    if (modal) modal.classList.add('hidden');
}

function resetRecommendWeights() {
    if (typeof _RECOMMEND_WEIGHT_DEFAULT === 'undefined') return;
    recommendWeights = { ..._RECOMMEND_WEIGHT_DEFAULT };
    try { localStorage.setItem(_RECOMMEND_WEIGHT_KEY, JSON.stringify(recommendWeights)); } catch (e) {}
    if (typeof updateRecommendWeightUI === 'function') updateRecommendWeightUI();
    if (typeof _syncRecommendWeightsToCloud === 'function') _syncRecommendWeightsToCloud();
    if (typeof recomputeRecommendations === 'function') {
        try { recomputeRecommendations(); } catch (e) { console.warn('[recommendWeights] recompute 失败:', e); }
    }
    if (recommendMode && (recommendMode.earn === 'recommend' || recommendMode.spend === 'recommend')) {
        if (typeof renderRecommendedTasks === 'function') {
            try { renderRecommendedTasks(); } catch (e) { console.warn('[recommendWeights] 渲染失败:', e); }
        }
    }
}

// [v7.16.2] 任务显示数量设置 → [v9.18.0] 改为"最近任务行数"，只控制最近/推荐任务
// [v9.18.2] 扩展：现在同时控制「全部任务」分类列表的默认上限（行数 × 列数），
//   与最近/推荐任务共用同一开关；分类独立覆盖（toggleCategoryTaskLimit）仍优先。
function setRecentTaskRows(val) {
    val = parseInt(val) || 2;
    RECENT_TASK_ROWS = val;
    localStorage.setItem('recentTaskRows', val);
    // 更新按钮状态
    document.querySelectorAll('#recentRowsSwitcher .style-btn').forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.rows) === val);
    });
    updateRecentTasks();
    updateCategoryTasks(); // [v9.18.2] 同步刷新全部任务列表
}
// [v9.18.0] 迷你卡片开关
// [v9.31.0] 重构为 4 档模式切换 + 悬浮指示器滑动动效
function setMiniCardMode(mode) {
    if (!['off', 'recent', 'category', 'all'].includes(mode)) return;
    MINI_CARD_MODE = mode;
    localStorage.setItem('miniCardMode', mode);
    // [v9.31.0] 关闭档位时清空所有「长按升格」状态，避免下次开启时残留
    if (mode === 'off' && typeof _clearAllPinnedMiniCards === 'function') {
        _clearAllPinnedMiniCards();
    }
    // [v9.31.0] 同步分段选择器高亮（复用 .style-switcher + .style-btn 风格）
    syncMiniCardModeSwitcher(mode);
    // [v9.31.0] 重渲两区：最近任务区 + 分类任务区（任一受影响档位都需刷新）
    updateRecentTasks();
    if (recommendMode.earn === 'recommend' || recommendMode.spend === 'recommend') {
        renderRecommendedTasks();
    }
    if (typeof updateCategoryTasks === 'function') {
        updateCategoryTasks();
    }
}
// [v9.31.0] 同步迷你卡片范围选择器高亮状态（与 syncCardVisualModeSwitcher 同款）
function syncMiniCardModeSwitcher(mode) {
    const switcher = document.getElementById('miniCardModeSwitcher');
    if (!switcher) return;
    switcher.querySelectorAll('.style-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === mode);
    });
}
// [v9.18.0] 初始化迷你卡片开关UI状态
// [v9.31.0] 重构为 .style-btn 高亮初始化（与卡片风格选择器一致）
function initMiniCardModeSelector() {
    syncMiniCardModeSwitcher(MINI_CARD_MODE);
}
// [v8.2.0] 切换单个分类的任务显示数量（2→4→6/8→2）
// [v9.18.2] 改为「行数」循环 1→2→3→4→默认：与全局 RECENT_TASK_ROWS 语义统一
//   - 数值本身就是「行数」，渲染时由 updateCategoryTasks 自动 × 列数得到任务数
//   - 切回与全局 RECENT_TASK_ROWS 相同的值时，删除独立覆盖，恢复跟随全局
function toggleCategoryTaskLimit(category, event) {
    if (event) event.stopPropagation();
    const rowOptions = [1, 2, 3, 4];
    const current = categoryTaskLimits[category] || RECENT_TASK_ROWS;
    const idx = rowOptions.indexOf(current);
    const next = idx === -1 ? rowOptions[0] : rowOptions[(idx + 1) % rowOptions.length];
    if (next === RECENT_TASK_ROWS) {
        delete categoryTaskLimits[category];
    } else {
        categoryTaskLimits[category] = next;
    }
    localStorage.setItem('tb_category_task_limits', JSON.stringify(categoryTaskLimits));
    expandedTaskCategories.delete(category);
    updateCategoryTasks();
}
function initTaskDisplaySettings() {
    const rows = RECENT_TASK_ROWS;
    document.querySelectorAll('#recentRowsSwitcher .style-btn').forEach(btn => {
        btn.classList.toggle('active', parseInt(btn.dataset.rows) === rows);
    });
}
// [v7.15.0] 金融系统余额卡片更新
// [v7.18.0] 新增：经典模式使用动态渐变颜色
// [v9.23.0] 移除经典版 updateClassicBalanceCard（已删除 #balanceCard HTML）
function updateFinanceBalanceCard() {
    const card = document.getElementById('balanceCardFinance');
    const amount = document.getElementById('balanceFinanceAmount');
    const expectedInterest = document.getElementById('financeExpectedInterest');
    
    // 更新余额
    amount.textContent = formatTime(currentBalance);
    card.classList.toggle('negative', currentBalance < 0);
    
    // 更新预计利息
    const interest = getExpectedTodayInterest();
    expectedInterest.textContent = (interest >= 0 ? '+' : '') + formatTime(interest);
    expectedInterest.className = 'interest-value ' + (interest > 0 ? 'positive' : interest < 0 ? 'negative' : '');
    
    // [v7.18.0] 经典模式：使用CSS变量设置动态渐变颜色
    if (!document.body.classList.contains('glass-mode')) {
        const balanceHours = currentBalance / 3600;
        const colors = getBalanceGradientColors(balanceHours);
        card.style.setProperty('--card-gradient-start', colors.start);
        card.style.setProperty('--card-gradient-end', colors.end);
        // 添加方向类（由updateCardGradientDirections统一控制）
        updateCardGradientDirections();
    }
}

// [v7.15.1] 金融系统卡片展开/收起 - 参考屏幕时间卡片交互
let isBalanceCardFinanceExpanded = false;

function toggleBalanceCardFinance(event) {
    // 如果没有事件对象（直接调用），简单切换展开状态
    if (!event) {
        const card = document.getElementById('balanceCardFinance');
        isBalanceCardFinanceExpanded = !isBalanceCardFinanceExpanded;
        card.classList.toggle('expanded', isBalanceCardFinanceExpanded);
        localStorage.setItem('balanceCardFinanceExpanded', isBalanceCardFinanceExpanded);
        return;
    }
    
    event.stopPropagation();
    const card = document.getElementById('balanceCardFinance');
    if (!card) return;
    
    const isExpanded = card.classList.contains('expanded');
    const header = document.getElementById('balanceFinanceHeader');
    const clickedHeader = header && header.contains(event.target);
    
    if (!isExpanded) {
        // 收起状态，点击任何位置都展开
        card.classList.add('expanded');
        isBalanceCardFinanceExpanded = true;
        localStorage.setItem('balanceCardFinanceExpanded', true);
    } else if (clickedHeader) {
        // 展开状态，点击header收起
        card.classList.remove('expanded');
        isBalanceCardFinanceExpanded = false;
        localStorage.setItem('balanceCardFinanceExpanded', false);
    }
    // [v7.16.2] body 区域的点击由子元素各自处理（stats→每日详情, interest→余额详情）
}

// [v7.15.0] 初始化金融系统卡片展开状态
function initBalanceCardFinanceState() {
    const saved = localStorage.getItem('balanceCardFinanceExpanded');
    isBalanceCardFinanceExpanded = saved === 'true';
    
    const card = document.getElementById('balanceCardFinance');
    if (card && isBalanceCardFinanceExpanded) {
        card.classList.add('expanded');
    }
}

// [v9.26.0] 余额详情入口（利息行点击）→ 与收支统计区一致，均打开每日详情弹窗
function showFinanceDetailCombinedModal() {
    showTodayDetails();
}

// [v9.29.1] 双色系数据可视化规范
// 存量色系（4色）：表示“某一时刻有多少”——余额水位 → 天蓝/翠绿/琥珀/砖红
function getStockColor(balanceSeconds) {
    const h = balanceSeconds / 3600;
    if (h > 24) return '#3498db';   // 充裕 - 天蓝
    if (h >= 0) return '#27ae60';   // 正常 - 翠绿
    if (h >= -24) return '#f39c12'; // 紧张 - 琥珀
    return '#e74c3c';               // 透支 - 砖红
}
// 流量色系（6色）：表示“一段时间内流进/流出多少”——方向定红绿，绝对值定档位
function getFlowColor(netSeconds) {
    const absH = Math.abs(netSeconds) / 3600;
    if (netSeconds >= 0) {
        if (absH < 1) return '#9be9a8';  // 轻度净赚 - 薄荷
        if (absH < 3) return '#40c463';  // 中度净赚 - 草绿
        return '#216e39';                // 强度净赚 - 松绿
    } else {
        if (absH < 1) return '#e57373';  // 轻度净消费 - 珊瑚（浅粉#ffcdd2在白底上对比度不足，从2档起用）
        if (absH < 3) return '#e57373';  // 中度净消费 - 珊瑚
        return '#f44336';                // 强度净消费 - 正红
    }
}
// 流量色按周期缩放阈值（7天→×7，30天→×30）
function getFlowColorScaled(amountSeconds, scaleDays) {
    const scale = Math.max(1, scaleDays);
    const absH = Math.abs(amountSeconds) / 3600;
    if (amountSeconds >= 0) {
        if (absH < 1 * scale) return '#9be9a8';
        if (absH < 3 * scale) return '#40c463';
        return '#216e39';
    } else {
        if (absH < 1 * scale) return '#e57373';
        if (absH < 3 * scale) return '#e57373';
        return '#f44336';
    }
}

// [v9.39.1] 时间概览「通透模式文字色」：阈值与方向同 getFlowColorScaled，
// 但整体提亮（同色相、高亮度）——通透模式格子底是半透明深底，
// 普通模式那套深绿(#216e39)/正红(#f44336)会看不清。
// 由 renderKpiCards 注入到 --kpi-glass-color，CSS 在 body.glass-mode 下接管
// （v9.38.4 的「热力图色块」方案已回退，见 main.css）
function getFlowColorScaledGlass(amountSeconds, scaleDays) {
    const scale = Math.max(1, scaleDays);
    const absH = Math.abs(amountSeconds) / 3600;
    if (amountSeconds >= 0) {
        if (absH < 1 * scale) return '#b9f6c4';   // 轻度净赚 - 亮浅绿
        if (absH < 3 * scale) return '#82ef95';   // 中度净赚 - 亮绿
        return '#4ade6e';                         // 强度净赚 - 亮松绿
    }
    if (absH < 1 * scale) return '#ffc9c4';       // 轻度净消费 - 亮浅粉
    if (absH < 3 * scale) return '#ff9d94';       // 中度净消费 - 亮珊瑚
    return '#ff8a80';                             // 强度净消费 - 亮红（与通透模式负值同色）
}

// [v9.29.1] 近期余额卡片：支持 7日/30日/90日/全部 切换
let balanceTrendPeriod = 7;
function setBalanceTrendPeriod(days) {
    balanceTrendPeriod = days;
    const btns = document.querySelectorAll('#balanceTrendFilters button');
    const labelMap = { 7: '7', 30: '30', 90: '90', 0: '全部' };
    btns.forEach(btn => btn.classList.toggle('active', btn.textContent.includes(labelMap[days] || String(days))));
    updateBalanceTrendCard();
}

// [v9.29.1] 通用余额序列计算（近 N 天每日结束时的余额）
// [v9.29.3] days=0 表示“全部”：从最早交易日起
// [v9.30.0-perf] 升级为全量序列缓存：仅扫描一次交易（O(N)），各周期从尾部截取，
// 宽屏 2×2 四周期同屏渲染时避免 4×O(N) 重复扫描
let _balanceSeriesCache = { key: null, series: null };
function getFullBalanceSeries() {
    // [v9.30.0] 缓存键含 dataVersion + currentBalance：利息等非交易路径也会改余额，双重保险防陈旧
    const cacheVersion = (typeof dataVersion !== 'undefined') ? dataVersion : -1;
    const cacheKey = cacheVersion + '|' + currentBalance;
    if (_balanceSeriesCache.key === cacheKey && _balanceSeriesCache.series) {
        return _balanceSeriesCache.series;
    }
    // 预计算每日净变动，避免 O(N²) 重复过滤
    // [v9.29.1-fix] 使用 Math.abs 与时间概览卡片保持一致（兼容旧版负数 amount 数据）
    const dailyNet = {};
    let earliestTs = Infinity;
    transactions.forEach(t => {
        if (t.undone) return;
        const amt = Math.abs(t.amount || 0);
        const ts = typeof t.timestamp === 'string' ? new Date(t.timestamp).getTime() : t.timestamp;
        const ds = getLocalDateString(new Date(ts));
        if (!dailyNet[ds]) dailyNet[ds] = 0;
        dailyNet[ds] += (t.type === 'earn' ? amt : -amt);
        if (ts < earliestTs) earliestTs = ts;
    });
    // “全部”模式：从最早交易日到今天（无交易时回退 7 天）
    let totalDays = 7;
    if (earliestTs !== Infinity) {
        const earliestDate = new Date(earliestTs);
        const today = new Date(); today.setHours(0,0,0,0);
        earliestDate.setHours(0,0,0,0);
        totalDays = Math.max(7, Math.round((today - earliestDate) / 86400000) + 1);
    }
    // 从今天往前累加
    const data = [];
    let runningBalance = currentBalance;
    for (let i = 0; i < totalDays; i++) {
        const date = new Date();
        date.setDate(date.getDate() - i);
        const dateStr = getLocalDateString(date);
        data.unshift({ date: dateStr, dateObj: date, balance: runningBalance });
        runningBalance -= (dailyNet[dateStr] || 0);
    }
    _balanceSeriesCache = { key: cacheKey, series: data };
    return data;
}

function getBalanceDataForPeriod(days) {
    const full = getFullBalanceSeries();
    if (days === 0) return full;
    return full.slice(-days);
}

// [v9.29.1] 关键时间点提取：首日、末日、极值点 + 均匀补充
// [v9.29.3] 新增 minGap 约束：相邻标注点间隔不小于 minGap 天，防止标注重叠
function getBalanceKeyPoints(data, targetCount = 7, minGap = 2) {
    if (data.length <= targetCount) return data.map((d, i) => ({ ...d, idx: i }));
    // 候选点带优先级：首末 > 极值 > 均匀补充
    const candidates = [];
    candidates.push({ idx: 0, pri: 3 });
    candidates.push({ idx: data.length - 1, pri: 3 });
    let maxI = 0, minI = 0;
    data.forEach((d, i) => {
        if (d.balance > data[maxI].balance) maxI = i;
        if (d.balance < data[minI].balance) minI = i;
    });
    candidates.push({ idx: maxI, pri: 2 }, { idx: minI, pri: 2 });
    const step = Math.floor(data.length / (targetCount - 1));
    for (let i = step; i < data.length - 1; i += step) candidates.push({ idx: i, pri: 1 });
    // 按优先级降序、位置升序排列，贪心选取满足 minGap 的点
    candidates.sort((a, b) => b.pri - a.pri || a.idx - b.idx);
    const chosen = [];
    for (const c of candidates) {
        if (chosen.length >= targetCount + 2) break;
        if (chosen.every(s => Math.abs(s.idx - c.idx) >= minGap)) chosen.push(c);
    }
    chosen.sort((a, b) => a.idx - b.idx);
    return chosen.map(c => ({ ...data[c.idx], idx: c.idx }));
}

// [v9.29.1] 构建近期余额图表（三段式渐变：数据点=存量色，线段中心=流量色，30:70 过渡）
// [v9.29.3] 新增 90日/全部周期：长周期用简化渲染（单色曲线+整体渐变）+ 关键点标注防重叠
// [v9.32.1] 删除 compact 模式（宽屏 2×2 已移除），统一单周期渲染；pad.right=28 防止右端 -xxx.xh 截断
function buildBalanceTrendChart(period) {
    const allData = getBalanceDataForPeriod(period);
    const total = allData.length;
    const isLong = total > 45; // 90日/全部：简化渲染模式
    // 标注点选取：7日全标，30日关键点(minGap≥2)，90日/全部关键点(最小间距1天)
    let displayData;
    if (period === 7 && total <= 10) {
        displayData = allData.map((d, i) => ({ ...d, idx: i }));
    } else if (isLong) {
        // [v9.32.1] 最小间距固定为1天，让所有关键点都标注，避免图表空白过大
        displayData = getBalanceKeyPoints(allData, 8, 1);
    } else {
        displayData = getBalanceKeyPoints(allData, 7, 2);
    }

    const balances = allData.map(d => d.balance);
    const minB = Math.min(...balances), maxB = Math.max(...balances);
    const range = maxB - minB || 1;
    const padY = range * 0.18;
    const yMin = minB - padY, yMax = maxB + padY, yRange = yMax - yMin;

    const W = 320, H = 150;
    // [v9.32.1] pad.right=28：修复折线图最右端 -xxx.xh 标注的 h 被截断
    const pad = { top: 30, right: 28, bottom: 20, left: 12 };
    const plotW = W - pad.left - pad.right, plotH = H - pad.top - pad.bottom;

    const toX = idx => pad.left + (idx / (total - 1)) * plotW;
    const toY = val => pad.top + (1 - (val - yMin) / yRange) * plotH;

    const currentBal = allData[allData.length - 1].balance;
    const stockColor = getStockColor(currentBal);
    const first = allData[0].balance, last = allData[allData.length - 1].balance;
    const net = last - first;

    // 全量数据坐标
    const curvePoints = allData.map((d, i) => ({ x: toX(i), y: toY(d.balance) }));
    const bottomY = H - pad.bottom;

    let svg = `<svg class="balance-trend-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;

    if (isLong) {
        // === 简化渲染模式（90日/全部）：单色曲线 + 整体面积渐变，突出大趋势 ===
        const trendColor = getFlowColor(net);
        svg += '<defs>';
        svg += `<linearGradient id="btAreaAll" x1="0" y1="0" x2="0" y2="1">`;
        svg += `<stop offset="0%" stop-color="${trendColor}" stop-opacity="0.13"/>`;
        svg += `<stop offset="100%" stop-color="${trendColor}" stop-opacity="0.01"/>`;
        svg += `</linearGradient></defs>`;
        // 平滑曲线路径（Catmull-Rom 转 Bezier）
        let pathD = `M ${curvePoints[0].x} ${curvePoints[0].y}`;
        for (let i = 1; i < curvePoints.length; i++) {
            const p0 = curvePoints[Math.max(0, i - 2)], p1 = curvePoints[i - 1], p2 = curvePoints[i], p3 = curvePoints[Math.min(curvePoints.length - 1, i + 1)];
            const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
            const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
            pathD += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}`;
        }
        svg += `<path d="${pathD} L ${curvePoints[curvePoints.length-1].x} ${bottomY} L ${curvePoints[0].x} ${bottomY} Z" fill="url(#btAreaAll)"/>`;
        svg += `<path d="${pathD}" fill="none" stroke="${trendColor}" stroke-width="2" stroke-linecap="round"/>`;
    } else {
        // === 精细渲染模式（7日/30日）：逐段流量色渐变 ===
        svg += '<defs>';
        for (let i = 1; i < curvePoints.length; i++) {
            const segFlow = getFlowColor(allData[i].balance - allData[i - 1].balance);
            svg += `<linearGradient id="btArea${i}" x1="0" y1="0" x2="0" y2="1">`;
            svg += `<stop offset="0%" stop-color="${segFlow}" stop-opacity="0.14"/>`;
            svg += `<stop offset="100%" stop-color="${segFlow}" stop-opacity="0.01"/>`;
            svg += `</linearGradient>`;
        }
        svg += '</defs>';
        for (let i = 1; i < curvePoints.length; i++) {
            const prev = curvePoints[i - 1], curr = curvePoints[i];
            const cx1 = prev.x + (curr.x - prev.x) * 0.35, cy1 = prev.y;
            const cx2 = prev.x + (curr.x - prev.x) * 0.65, cy2 = curr.y;
            svg += `<path d="M ${prev.x} ${prev.y} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${curr.x} ${curr.y} L ${curr.x} ${bottomY} L ${prev.x} ${bottomY} Z" fill="url(#btArea${i})"/>`;
        }
        for (let i = 1; i < curvePoints.length; i++) {
            const prev = curvePoints[i - 1], curr = curvePoints[i];
            const segFlow = getFlowColor(allData[i].balance - allData[i - 1].balance);
            const cx1 = prev.x + (curr.x - prev.x) * 0.35, cy1 = prev.y;
            const cx2 = prev.x + (curr.x - prev.x) * 0.65, cy2 = curr.y;
            svg += `<path d="M ${prev.x} ${prev.y} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${curr.x} ${curr.y}" fill="none" stroke="${segFlow}" stroke-width="2.2" stroke-linecap="round"/>`;
        }
    }

    // 数据点标注（存量色：表示“那一天有多少”）
    // [v9.29.3] 相邻标注点交替上下 placement，且长周期只显示关键点
    displayData.forEach((p, pi) => {
        const x = toX(p.idx), y = toY(p.balance);
        const isLast = p.idx === total - 1;
        const ptStock = getStockColor(p.balance);
        if (isLast) {
            svg += `<circle cx="${x}" cy="${y}" r="6.5" fill="${ptStock}" opacity="0.18"/>`;
            svg += `<circle cx="${x}" cy="${y}" r="3.5" fill="${ptStock}" stroke="#fff" stroke-width="1.5"/>`;
        } else {
            svg += `<circle cx="${x}" cy="${y}" r="3" fill="${ptStock}" stroke="#fff" stroke-width="1.2"/>`;
        }
        const labelY = pi % 2 === 0 ? y - 9 : y + 15;
        svg += `<text x="${x}" y="${labelY}" font-size="8.5" fill="${ptStock}" text-anchor="middle" font-weight="600">${formatHoursShort(p.balance)}</text>`;
        const d = p.dateObj || new Date(p.date);
        const dayLabel = isLast ? '今天' : `${d.getMonth() + 1}/${d.getDate()}`;
        svg += `<text x="${x}" y="${H - 5}" font-size="8" fill="var(--text-color-light)" text-anchor="middle">${dayLabel}</text>`;
    });
    svg += '</svg>';

    // 摘要行：当前余额（存量色）+ 区间净变动（流量色）
    const netSign = net >= 0 ? '+' : '';
    const netColor = getFlowColor(net);
    const periodLabel = period === 0 ? '全部' : `近${period}日`;
    let html = `<div class="balance-trend-summary">`;
    html += `<div class="balance-trend-current"><span class="balance-trend-value" style="color:${stockColor}">${formatHoursShort(last)}</span><span class="balance-trend-label">当前余额</span></div>`;
    html += `<div class="balance-trend-net" style="color:${netColor}">${netSign}${formatHoursShort(net)}<span class="balance-trend-label">${periodLabel}净变动</span></div>`;
    html += `</div>`;
    html += `<div class="balance-trend-chart-wrap">${svg}</div>`;
    return html;
}

// [v9.29.1] 报告页近期余额卡片渲染
// [v9.32.1] 删除宽屏 2×2 四周期同屏模式：减少纵向空间，让宽屏页面更紧凑
function updateBalanceTrendCard() {
    const container = document.getElementById('balanceTrendChart');
    if (!container) return;
    container.innerHTML = buildBalanceTrendChart(balanceTrendPeriod);
}

// [v9.26.0] 已废弃（balanceDetailModal DOM 已删除）
function hideBalanceDetailModal() {}

// [v7.15.0] 获取最近7天的余额数据
function getLast7DaysBalanceData() {
    const data = [];
    for (let i = 6; i >= 0; i--) {
        const date = new Date();
        date.setDate(date.getDate() - i);
        const dateStr = getLocalDateString(date);
        
        // 获取该日期的交易
        const dayTransactions = transactions.filter(t => 
            !t.undone && getLocalDateString(new Date(t.timestamp)) === dateStr
        );
        
        const earned = dayTransactions.reduce((sum, t) => 
            sum + (t.type === 'earn' ? t.amount : 0), 0);
        const spent = dayTransactions.reduce((sum, t) => 
            sum + (t.type === 'spend' ? t.amount : 0), 0);
        
        // 计算该日结束时的余额
        let balanceAtEnd = currentBalance;
        for (let j = 0; j < i; j++) {
            const futureDate = new Date();
            futureDate.setDate(futureDate.getDate() - j);
            const futureDateStr = getLocalDateString(futureDate);
            const futureTransactions = transactions.filter(t => 
                !t.undone && getLocalDateString(new Date(t.timestamp)) === futureDateStr
            );
            const futureEarned = futureTransactions.reduce((sum, t) => 
                sum + (t.type === 'earn' ? t.amount : 0), 0);
            const futureSpent = futureTransactions.reduce((sum, t) => 
                sum + (t.type === 'spend' ? t.amount : 0), 0);
            balanceAtEnd -= (futureEarned - futureSpent);
        }
        
        data.push({
            date: dateStr,
            balance: balanceAtEnd,
            earned: earned,
            spent: spent,
            net: earned - spent
        });
    }
    return data;
}

// [v7.15.1] 添加走势分析样式 - 方案一：双向垂直条形图（零轴在中间）
const balanceTrendStyles = document.createElement('style');
balanceTrendStyles.textContent = `
    /* === 方案一：双向垂直条形图（当前使用）=== */
    .balance-trend-chart {
        display: flex;
        justify-content: space-between;
        align-items: center;
        height: 130px;
        padding: 5px 0;
        position: relative;
    }
    /* 零轴线 */
    .balance-trend-chart::before {
        content: '';
        position: absolute;
        left: 4px;
        right: 4px;
        top: 50%;
        height: 1px;
        background: rgba(128, 128, 128, 0.3);
        z-index: 0;
    }
    .trend-bar-wrapper {
        flex: 1;
        min-width: 0; /* 防止flex item溢出 */
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        height: 100%;
        position: relative;
        z-index: 1;
        margin: 0 2px;
    }
    .trend-bar-area {
        width: 100%;
        height: 50%;
        display: flex;
        align-items: flex-end;
        justify-content: center;
    }
    .trend-bar-area.negative {
        align-items: flex-start;
    }
    .trend-bar {
        width: 85%;
        max-width: 24px;
        min-height: 3px;
        border-radius: 3px;
        transition: all 0.3s ease;
    }
    .trend-bar.positive {
        background: linear-gradient(to top, #4CAF50, #81C784);
        border-radius: 3px 3px 0 0;
    }
    .trend-bar.negative {
        background: linear-gradient(to bottom, #f44336, #e57373);
        border-radius: 0 0 3px 3px;
    }
    .trend-value {
        font-size: 0.65rem;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 100%;
    }
    .trend-value.positive {
        color: #4CAF50;
        margin-bottom: 2px;
    }
    .trend-value.negative {
        color: #f44336;
        margin-top: 2px;
    }
    .trend-label {
        font-size: 0.7rem;
        color: var(--text-color-light);
        margin-top: 3px;
    }
    
    /* === 方案二：水平条形图（备用）=== */
    .balance-trend-horizontal {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    .trend-h-item {
        display: flex;
        align-items: center;
        height: 24px;
    }
    .trend-h-label {
        width: 30px;
        font-size: 0.75rem;
        color: var(--text-color-light);
        text-align: center;
    }
    .trend-h-bar-area {
        flex: 1;
        height: 100%;
        display: flex;
        align-items: center;
        position: relative;
    }
    /* 零轴竖线 */
    .trend-h-bar-area::before {
        content: '';
        position: absolute;
        left: 50%;
        top: 0;
        bottom: 0;
        width: 1px;
        background: rgba(128, 128, 128, 0.3);
    }
    .trend-h-bar {
        height: 16px;
        border-radius: 3px;
        transition: all 0.3s ease;
    }
    .trend-h-bar.positive {
        background: linear-gradient(to right, #4CAF50, #81C784);
        margin-left: 50%;
    }
    .trend-h-bar.negative {
        background: linear-gradient(to left, #f44336, #e57373);
        margin-right: 50%;
    }
    .trend-h-value {
        width: 40px;
        font-size: 0.7rem;
        font-weight: 600;
        text-align: right;
        padding-left: 6px;
    }
    
    /* === 方案三：简化垂直图（所有柱子向上，颜色区分）=== */
    .balance-trend-simple {
        display: flex;
        justify-content: space-between;
        align-items: flex-end;
        height: 100px;
        padding: 10px 4px 0;
    }
    .trend-s-item {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: flex-end;
        min-width: 0;
        margin: 0 2px;
    }
    .trend-s-value {
        font-size: 0.65rem;
        font-weight: 600;
        margin-bottom: 3px;
        white-space: nowrap;
    }
    .trend-s-bar {
        width: 85%;
        max-width: 20px;
        min-height: 4px;
        border-radius: 3px 3px 0 0;
        transition: all 0.3s ease;
    }
    .trend-s-bar.positive {
        background: linear-gradient(to top, #4CAF50, #81C784);
    }
    .trend-s-bar.negative {
        background: linear-gradient(to top, #f44336, #e57373);
    }
    .trend-s-label {
        font-size: 0.7rem;
        color: var(--text-color-light);
        margin-top: 4px;
    }
    /* [v9.39.1] 通透模式：走势分析正/负色条去掉渐变，改为半透明纯色
       （贴合通透模式"保留色相辨识度、去渐变"的规范，并随通透强度联动） */
    body.glass-mode .trend-bar.positive,
    body.glass-mode .trend-h-bar.positive,
    body.glass-mode .trend-s-bar.positive {
        background: rgba(76, 175, 80, calc(0.8 * var(--g-strength))) !important;
    }
    body.glass-mode .trend-bar.negative,
    body.glass-mode .trend-h-bar.negative,
    body.glass-mode .trend-s-bar.negative {
        background: rgba(244, 67, 54, calc(0.8 * var(--g-strength))) !important;
    }
`;
document.head.appendChild(balanceTrendStyles);

// [v7.15.1] 余额详情弹窗样式 - 参考屏幕/睡眠时间卡片风格
const financeDetailStyles = document.createElement('style');
financeDetailStyles.textContent = `
    /* 弹窗区块 */
    .finance-detail-section {
        margin-bottom: 16px;
    }
    .finance-detail-section:last-child {
        margin-bottom: 0;
    }
    .finance-detail-title {
        font-size: 0.9rem;
        font-weight: 600;
        color: var(--text-color);
        margin-bottom: 10px;
    }
    
    /* 水平条形图 */
    .finance-bar-chart {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    .finance-bar-row {
        display: flex;
        align-items: center;
        height: 28px;
    }
    .finance-bar-label {
        width: 44px;
        font-size: 0.75rem;
        color: var(--text-color-light);
        flex-shrink: 0;
    }
    .finance-bar-container {
        flex: 1;
        height: 100%;
        display: flex;
        align-items: center;
    }
    .finance-bar {
        height: 20px;
        min-width: 4px;
        border-radius: 4px;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        padding-right: 8px;
        transition: all 0.3s ease;
    }
    .finance-bar.positive {
        background: linear-gradient(to right, #4CAF50, #81C784);
    }
    .finance-bar.negative {
        background: linear-gradient(to right, #f44336, #e57373);
    }
    .finance-bar-text {
        font-size: 0.7rem;
        font-weight: 600;
        color: white;
        white-space: nowrap;
    }
    
    /* 利息统计卡片 - 2×2布局 */
    .finance-stats-grid-2x2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
    }
    .finance-stat-card {
        background: var(--btn-secondary-bg);
        border-radius: 10px;
        padding: 12px 8px;
        text-align: center;
    }
    .finance-stat-card.positive {
        background: rgba(76, 175, 80, 0.1);
    }
    .finance-stat-card.negative {
        background: rgba(244, 67, 54, 0.1);
    }
    .finance-stat-label {
        font-size: 0.7rem;
        color: var(--text-color-light);
        margin-bottom: 4px;
    }
    .finance-stat-value {
        font-size: 0.9rem;
        font-weight: 600;
    }
    .finance-stat-card.positive .finance-stat-value {
        color: var(--color-positive);
    }
    .finance-stat-card.negative .finance-stat-value {
        color: var(--color-negative);
    }
    
    /* 利率设置 - 紧凑并排布局（复用设置页风格） */
    .finance-rate-compact {
        display: flex;
        gap: 12px;
    }
    .finance-rate-box {
        flex: 1;
        padding: 12px;
        border-radius: 10px;
        text-align: left;
    }
    .finance-rate-box.positive {
        background: rgba(76, 175, 80, 0.1);
    }
    .finance-rate-box.negative {
        background: rgba(244, 67, 54, 0.1);
    }
    .finance-rate-box-label {
        font-size: 0.75rem;
        color: var(--text-color-light);
        margin-bottom: 6px;
    }
    .finance-rate-box-value {
        font-size: 1.1rem;
        font-weight: 600;
    }
    .finance-rate-box.positive .finance-rate-box-value {
        color: var(--color-positive);
    }
    .finance-rate-box.negative .finance-rate-box-value {
        color: var(--color-negative);
    }
    /* 利率控制按钮区域 */
    .finance-rate-controls {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-top: 6px;
    }
    .finance-rate-controls .rate-btn {
        flex: 0 0 auto;
        min-width: 24px;
    }
    .finance-rate-controls .finance-rate-box-value {
        flex: 1;
        text-align: center;
        font-size: 1rem;
        font-weight: 600;
    }
    /* [v9.39.1] 通透模式：收支条形图去掉渐变，改为半透明纯色（同走势分析口径） */
    body.glass-mode .finance-bar.positive {
        background: rgba(76, 175, 80, calc(0.8 * var(--g-strength))) !important;
    }
    body.glass-mode .finance-bar.negative {
        background: rgba(244, 67, 54, calc(0.8 * var(--g-strength))) !important;
    }
`;
document.head.appendChild(financeDetailStyles);

// [v7.15.1] 自适应折线图样式 - 方案2：带数值标签
const adaptiveLineStyles = document.createElement('style');
adaptiveLineStyles.textContent = `
    .finance-adaptive-line-chart {
        height: 140px;
        padding: 5px 0;
    }
    .finance-adaptive-line-chart .finance-line-svg {
        width: 100%;
        height: 100%;
        overflow: visible;
    }
`;
document.head.appendChild(adaptiveLineStyles);

function updateBalance() {
    // [v9.23.0] 只剩新版（金融版）卡片：直接更新，无需双方案切换
    const financeCard = document.getElementById('balanceCardFinance');
    updateFinanceBalanceCard();
    // [v9.13.0] 余额卡片切换后重新计算宽屏横向布局
    if (typeof updateCardStackWideLayout === 'function') updateCardStackWideLayout();

    // [v7.4.0] 使用与今日详情相同的实时计算方法
    const todayStr = getLocalDateString(new Date());
    const todayTransactions = transactions.filter(t => !t.undone && getLocalDateString(t.timestamp) === todayStr);
    const todayEarned = todayTransactions.reduce((sum, t) => sum + (t.type === 'earn' ? t.amount : (!t.type && t.amount > 0 ? t.amount : 0)), 0);
    const todaySpent = todayTransactions.reduce((sum, t) => sum + (t.type === 'spend' ? t.amount : (!t.type && t.amount < 0 ? Math.abs(t.amount) : 0)), 0);

    // [v9.23.0] 只更新金融卡片的今日统计（经典卡片已删除）
    const financeDailyEarnedEl = document.getElementById('financeDailyEarned');
    const financeDailySpentEl = document.getElementById('financeDailySpent');
    if (financeDailyEarnedEl) financeDailyEarnedEl.textContent = formatTime(todayEarned);
    if (financeDailySpentEl) financeDailySpentEl.textContent = formatTime(todaySpent); 
    
    if (notificationSettings.lowBalance && currentBalance >= 0 && currentBalance < notificationSettings.lowBalanceThreshold) { 
        const todayKey = getLocalDateString(new Date()); 
        if (notificationSettings.lastLowBalanceAlertDate !== todayKey) { 
 
            notificationSettings.lastLowBalanceAlertDate = todayKey;
            saveLocalCache();
        }
    } 
}
// --- Task Creation/Editing Modals ---
function shouldStartTaskOnboarding() {
    return localStorage.getItem('tb_task_onboarding_pending') === 'true'
        && localStorage.getItem('tb_task_onboarding_done') !== 'true';
}
function handleFabClick() {
    if (shouldStartTaskOnboarding() && !isTaskOnboardingActive) {
        startTaskOnboarding();
        return;
    }
    showTaskModal();
}
function showTaskModal() { 
    currentEditingTask = null; 
    currentSelectedColor = null; 
    document.getElementById('modalTitle').textContent = '创建新任务'; 
    document.getElementById('submitBtn').textContent = '创建'; 
    document.getElementById('deleteBtn').classList.add('hidden'); 
    document.getElementById('taskForm').reset(); 
    // [内联改造] 重置任务类型选择器
    document.getElementById('taskType').value = '';
    document.getElementById('taskNote').value = '';
    // [v7.22.1] 重置备注 textarea 高度
    const noteEl = document.getElementById('taskNote');
    if (noteEl) { noteEl.style.height = 'auto'; }
    // [v7.24.0] 重置备注开关为关闭状态
    const noteToggle = document.getElementById('isTaskNoteToggle');
    if (noteToggle) { noteToggle.checked = false; toggleTaskNoteInput(false); }
    // [v9.14.0] 重置背景图开关与预览
    const bgToggle = document.getElementById('isTaskBgToggle');
    if (bgToggle) { bgToggle.checked = false; toggleTaskBgInput(false, { scroll: false }); }
    // [v9.45.0] 重置时限（默认关闭、09:00）
    const deadlineToggle = document.getElementById('isDeadlineToggle');
    if (deadlineToggle) deadlineToggle.checked = false;
    tbDeadlineWriteFormTime('09:00');
    toggleDeadlineSettings(false);

    populateAppSuggestions();
    const appInput = document.getElementById('taskAppPackage');
    if (appInput) {
        appInput.value = '';
        delete appInput.dataset.selectedPackage; // [v5.2.0] 清除选中包名
    }
    // [v9.17.2] 重置 PWA URL Scheme 输入
    const schemeInputReset = document.getElementById('taskAppScheme');
    if (schemeInputReset) schemeInputReset.value = '';
    const appToggle = document.getElementById('isAppLauncherToggle');
    if (appToggle) { appToggle.checked = false; toggleAppLauncherSettings(false); }
    // [v5.3.0] 重置自动检测补录开关
    const autoDetectToggle = document.getElementById('isAutoDetectToggle');
    if (autoDetectToggle) { autoDetectToggle.checked = false; }
    const floatingTimerToggle = document.getElementById('isFloatingTimerToggle');
    if (floatingTimerToggle) floatingTimerToggle.checked = false;
    // [v3.18.0] Reset target count
    document.getElementById('targetCountInPeriod').value = 1; 
    document.getElementById('habitDailyLimit').value = '';
    document.getElementById('habitPlanDuration').value = ''; 
    // [v6.4.0] 重置自定义下拉菜单
    selectHabitPeriod('daily');
    // [v7.24.0] 重置戒除模式
    selectQuotaMode('quota');
    updateFormForTaskType(); 
    toggleHabitSettings(false); 
    toggleReminderSettings(false); 
    toggleRecurringReminderVisibility(); 
    document.getElementById('habitRewardsContainer').innerHTML = ''; 
    // [dt-wheel] 表单重置后同步「提醒时间」滚轮显示
    if (typeof __dtwRefresh === 'function') __dtwRefresh('reminderDateTime');
    document.getElementById('taskModal').classList.add('show'); 
    __taskWheelInstall();
    __tbApplyTaskBgStyleChips();
    __tbRenderTaskBgJob();
}
function hideTaskModal() { document.getElementById('taskModal').classList.remove('show'); __taskWheelRelease(); clearFormErrors(); }
function editTask(task) { 
    if (!task) return;
    currentEditingTask = task; 
    currentSelectedColor = categoryColors.get(task.category); 
    document.getElementById('modalTitle').textContent = '编辑任务'; 
    document.getElementById('submitBtn').textContent = '保存'; 
    document.getElementById('deleteBtn').classList.remove('hidden'); 
    const form = document.getElementById('taskForm'); 
    form.taskName.value = task.name; 
    form.taskCategory.value = task.category; 
    // [内联改造] 任务类型回填 - 由 updateFormForTaskType 同步内联卡片选中态
    document.getElementById('taskType').value = task.type;
    
    populateAppSuggestions();
    const appToggle = document.getElementById('isAppLauncherToggle');
    const appInput = document.getElementById('taskAppPackage');
    const hasApp = !!task.appPackage;
    if (appToggle) appToggle.checked = hasApp;
    if (appInput) {
        appInput.value = resolveAppInputValue(task.appPackage);
        // [v5.2.0] 保存原始包名用于提交
        if (task.appPackage) {
            appInput.dataset.selectedPackage = task.appPackage;
        } else {
            delete appInput.dataset.selectedPackage;
        }
    }
    // [v9.17.2] 回填 PWA URL Scheme 字段
    const schemeInput = document.getElementById('taskAppScheme');
    if (schemeInput) schemeInput.value = task.appScheme || '';
    // PWA 下若仅有 appScheme、没有 appPackage，也要打开"关联应用"开关
    const launchOn = hasApp || !!(task.appScheme && (typeof Android === 'undefined'));
    if (appToggle) appToggle.checked = launchOn;
    toggleAppLauncherSettings(launchOn);
    // [v5.3.0] 加载自动检测补录状态
    const autoDetectToggle = document.getElementById('isAutoDetectToggle');
    if (autoDetectToggle) {
        autoDetectToggle.checked = task.autoDetect || false;
    }

    // [v4.11.0] 悬浮窗计时器兼容逻辑
    const floatingTimerToggle = document.getElementById('isFloatingTimerToggle');
    if (floatingTimerToggle) {
        let floatEnabled = false;
        if (task.enableFloatingTimer !== undefined) {
            floatEnabled = task.enableFloatingTimer;
        } else {
            floatEnabled = hasGoal(task);
        }
        floatingTimerToggle.checked = floatEnabled;
    }
    // [v4.8.2] 读取时将秒转换为分钟
    if (task.fixedTime) form.fixedTime.value = parseFloat((task.fixedTime / 60).toFixed(2)); 
    if (task.consumeTime) form.consumeTime.value = parseFloat((task.consumeTime / 60).toFixed(2)); 
    if (task.multiplier) form.multiplier.value = task.multiplier; 
    // [v9.44.0] 目标配置（仅计时获得）
    const goalToggle = document.getElementById('isGoalToggle');
    if (goalToggle) goalToggle.checked = hasGoal(task);
    if (hasGoal(task)) {
        if (form.targetTime) form.targetTime.value = parseFloat((task.goal.value / 60).toFixed(2));
        if (form.bonusReward) form.bonusReward.value = parseFloat(((task.goal.bonus || 0) / 60).toFixed(2));
    }
    // [v9.45.0] 回填时限（老任务无 deadline → 默认关闭 09:00）
    const deadlineToggle = document.getElementById('isDeadlineToggle');
    const dl = task.deadline;
    if (deadlineToggle) deadlineToggle.checked = !!(dl && dl.enabled);
    tbDeadlineWriteFormTime((dl && dl.time) || '09:00');
    toggleDeadlineSettings(!!(dl && dl.enabled));
    // [v7.24.0] 编辑时根据是否有备注设置开关状态
    const hasNote = !!(task.note && task.note.trim());
    const noteToggle = document.getElementById('isTaskNoteToggle');
    if (noteToggle) { noteToggle.checked = hasNote; toggleTaskNoteInput(hasNote); }
    document.getElementById('taskNote').value = task.note || '';
    // [v9.14.0] 编辑时回填背景图
    const hasBg = !!(task.backgroundImage);
    const bgToggle = document.getElementById('isTaskBgToggle');
    if (bgToggle) { bgToggle.checked = hasBg; toggleTaskBgInput(hasBg, { scroll: false }); }
    updateTaskBgPreview(task.backgroundImage || '');
    // [v7.22.1] 编辑时自适应备注高度
    const noteEl = document.getElementById('taskNote');
    if (noteEl && hasNote) { setTimeout(() => autoResizeTextarea(noteEl), 0); }
    document.getElementById('isHabitToggle').checked = task.isHabit || false; 
    if (task.isHabit && task.habitDetails) { 
        const periodValue = task.habitDetails.period || 'daily';
        selectHabitPeriod(periodValue);
        
        // [v7.24.0] 恢复戒除模式
        if (task.habitDetails.quotaMode && task.habitDetails.quotaMode !== 'none') {
            selectQuotaMode(task.habitDetails.quotaMode);
        } else {
            selectQuotaMode('quota');
        }
        
        // [v3.18.0] Load new target count
        document.getElementById('targetCountInPeriod').value = task.habitDetails.targetCountInPeriod || 1; 
        document.getElementById('habitDailyLimit').value = task.habitDetails.dailyLimit || '';
        document.getElementById('habitPlanDuration').value = task.habitDetails.planDuration || ''; 
        const rewardsContainer = document.getElementById('habitRewardsContainer'); 
        rewardsContainer.innerHTML = ''; 
        (task.habitDetails.rewards || []).forEach(rule => addHabitRewardRule(rule)); 
    } else { 
        document.getElementById('habitRewardsContainer').innerHTML = ''; 
        // [v3.18.0] Reset to default values
        document.getElementById('targetCountInPeriod').value = 1; 
        document.getElementById('habitDailyLimit').value = '';
        document.getElementById('habitPlanDuration').value = '';
    }
    
    const hasReminder = task.reminderDetails && task.reminderDetails.status === 'pending';
    document.getElementById('isReminderToggle').checked = hasReminder;
    if (hasReminder) {
        const { mode, time, isRecurring } = task.reminderDetails;
        switchReminderMode(mode);
        if (mode === 'absolute') {
            document.getElementById('reminderDateTime').value = time;
            document.getElementById('isRecurringReminderToggle').checked = isRecurring || false; 
        } else { // relative
            document.getElementById('reminderHours').value = Math.floor(time / 3600);
            document.getElementById('reminderMinutes').value = Math.floor((time % 3600) / 60);
        }
    } else {
        switchReminderMode('absolute'); 
    }

    updateFormForTaskType(); 
    toggleHabitSettings(task.isHabit);
    toggleReminderSettings(hasReminder);
    toggleRecurringReminderVisibility(); 
    
    // [dt-wheel] 回填后同步「提醒时间」滚轮显示
    if (typeof __dtwRefresh === 'function') __dtwRefresh('reminderDateTime');
    document.getElementById('taskModal').classList.add('show'); 
    __taskWheelInstall();
    __tbApplyTaskBgStyleChips();
    __tbRenderTaskBgJob();
}

/**
 * 删除任务
 * [v5.9.0] 支持事件驱动写入模式
 */
async function deleteTask() {
    if (!currentEditingTask) return;
    const confirmed = await showConfirm(`确定要删除任务"${currentEditingTask.name}"吗？`, '删除任务');
    if (!confirmed) return;

    const deleteMode = await showTaskDeleteModeModal(currentEditingTask.name);
    if (!deleteMode) return;
    const shouldDeleteTransactions = deleteMode === 'task-and-transactions';
    
    const taskId = currentEditingTask.id;
    const taskName = currentEditingTask.name;
    const relatedTransactions = transactions.filter(t => t.taskId === taskId);
    // [v9.37.2] 真实删除条数：本地已加载 + 云端补删的合计（原实现只报本地条数，会少报）
    let __deletedTxTotal = relatedTransactions.length;

    if (shouldDeleteTransactions) {
        showTaskDeleteProgressModal(taskName, relatedTransactions.length);
    }

    try {
        rememberDeletedTaskCategory(currentEditingTask);

        if (shouldDeleteTransactions) {
            const relatedTxIds = relatedTransactions.map(t => t.id).filter(Boolean);
            transactions = transactions.filter(t => t.taskId !== taskId);
            markTransactionsDirty(); // [v9.28.0-perf]
            // [v9.1.0] 删除交易走 deleteTransaction 时云端已同步更新 dailyChanges，本地无需重算
            // [v9.1.0] 余额云端权威化：不再本地重算（云端 tb_profile.cachedBalance 在 deleteTransaction 时已原子更新）
            delete deletedTaskCategoryMap[String(taskId)];

            if (isLoggedIn()) {
                // 1) 本地已加载的交易：直接提交删除（无需查询，最快路径）
                if (relatedTxIds.length > 0) {
                    const BATCH_SIZE = 20;
                    for (let i = 0; i < relatedTxIds.length; i += BATCH_SIZE) {
                        const batch = relatedTxIds.slice(i, i + BATCH_SIZE);
                        await Promise.allSettled(batch.map(txId => DAL.deleteTransaction(txId)));
                    }
                }
                // 2) [v9.37.2] ★ 云端兜底删除：按 taskId 枚举云端全部交易并删除
                //    原实现只删「本地已加载」的部分，未加载的历史交易会残留成孤儿记录
                //    （统计/余额继续计入，下次冷启动又以历史记录形式出现 → 用户视角"删了又回来"）
                if (typeof DAL.deleteTransactionsByTaskId === 'function') {
                    try {
                        const __cloudDeleted = await DAL.deleteTransactionsByTaskId(taskId);
                        if (typeof __cloudDeleted === 'number' && __cloudDeleted > __deletedTxTotal) {
                            __deletedTxTotal = __cloudDeleted;
                        }
                    } catch (e) {
                        console.warn('[v9.37.2] [deleteTask] 云端按 taskId 补删失败（本地删除已生效）:', e?.message || e);
                    }
                }
            }
        } else if (currentEditingTask.category) {
            transactions.forEach(tx => {
                if (tx.taskId === taskId && !tx.category) {
                    tx.category = currentEditingTask.category;
                }
            });
        }

        // [v7.1.1] 同步删除到云端
        if (isLoggedIn()) {
            try {
                await DAL.deleteTask(taskId);
            } catch (err) {
                console.error('[deleteTask] DAL.deleteTask failed:', err.message);
            }
        }

        // [v7.1.4] 传统模式
        runningTasks.delete(taskId);
        tasks = tasks.filter(t => t.id !== taskId);
        
        // [v5.8.1] 旁听记录事件
        logEvent(EVENT_TYPES.TASK_DELETED, { taskId, taskName, deleteMode, removedTransactions: shouldDeleteTransactions ? relatedTransactions.length : 0 });

        saveLocalCache();
        updateAllUI();

        // [v9.41.2 通知格式改造] 标题补回任务名；时间点=操作当下
        if (shouldDeleteTransactions) {
            showNotification(`🗑️ 已删除 · ${taskName}`, `${formatNotifyClock(Date.now())} · 清除 ${__deletedTxTotal} 条记录`, 'task');
        } else {
            showNotification(`🗑️ 已删除 · ${taskName}`, `${formatNotifyClock(Date.now())} · 记录按原分类保留`, 'task');
        }
        
        hideTaskModal();
    } catch (err) {
        console.error('[deleteTask] 删除任务失败:', err);
        showAlert(`删除失败：${err?.message || '未知错误'}`, '删除失败');
    } finally {
        if (shouldDeleteTransactions) {
            hideTaskDeleteProgressModal();
        }
    }
}
function updateFormForTaskType() { 
    const taskType = document.getElementById('taskType').value; 
    const earnTypes = ['reward', 'continuous']; 
    const isContinuous = ['continuous', 'continuous_redeem'].includes(taskType);
    const colorSelectorContainer = document.getElementById('colorSelectorContainer'); 
    const earnColorSelector = document.getElementById('earnColorSelector'); 
    const spendColorSelector = document.getElementById('spendColorSelector'); 
    const floatingTimerToggle = document.getElementById('floatingTimerToggleContainer');
    
    // 1. 隐藏所有特定类型设置组
    document.querySelectorAll('#taskForm .form-group[id$="Group"]').forEach(el => el.classList.add('hidden')); 
    if (floatingTimerToggle) floatingTimerToggle.classList.toggle('hidden', !isContinuous);
    
    // 2. 颜色选择器逻辑
    if (taskType) { 
        colorSelectorContainer.classList.remove('hidden'); 
        const isEarn = earnTypes.includes(taskType); 
        earnColorSelector.classList.toggle('hidden', !isEarn); 
        spendColorSelector.classList.toggle('hidden', isEarn); 
        renderColorSelectors(currentEditingTask ? categoryColors.get(currentEditingTask.category) : null); 
    } else { 
        colorSelectorContainer.classList.add('hidden'); 
    } 
    
    // 3. 习惯/戒除 开关逻辑
    const habitToggle = document.getElementById('habitToggleContainer'); 
    const canBeHabit = ['reward', 'continuous', 'instant_redeem', 'continuous_redeem'].includes(taskType);
    
    if (canBeHabit) { 
        habitToggle.classList.remove('hidden'); 
        
        // === [v4.8.6] 文案与布局动态切换的核心逻辑 ===
        const isSpendType = ['instant_redeem', 'continuous_redeem'].includes(taskType);
        
        // 获取 DOM 元素 (使用 ID，绝对安全)
        const toggleTitleText = document.getElementById('habitToggleTitleText');
        const toggleDesc = document.getElementById('habitToggleDesc');
        const settingsTitle = document.getElementById('habitSettingsTitle');
        const targetLabel = document.getElementById('targetCountLabel');
        const rewardsLabel = document.getElementById('habitRewardsLabel');
        
        // 获取需要隐藏/显示的容器
        const dailyLimitGroup = document.getElementById('habitDailyLimit')?.closest('.form-group');
        const planDurationGroup = document.getElementById('planDurationGroup');
        const planDurationLabel = document.getElementById('planDurationLabel');
        const planDurationInput = document.getElementById('habitPlanDuration');
        const targetCountInput = document.getElementById('targetCountInPeriod');
        
        // 获取当前周期
        const currentPeriod = document.getElementById('habitPeriod')?.value || 'daily';
        const periodUnitMap = { daily: '天数', weekly: '周数', monthly: '月数', yearly: '年数' };
        
        // [v7.24.0] 戒除模式选择器：仅消费任务显示
        const quotaModeGroup = document.getElementById('quotaModeGroup');
        if (quotaModeGroup) {
            quotaModeGroup.classList.toggle('hidden', !isSpendType);
            if (isSpendType) {
                // 如果当前未选择戒除模式，默认选"配额"
                const currentQM = document.getElementById('quotaMode')?.value;
                if (!currentQM || currentQM === '') selectQuotaMode('quota');
                // 动态倍率仅计时消费可用
                const dynBtn = quotaModeGroup.querySelector('[data-quota-mode="dynamic"]');
                if (dynBtn) {
                    dynBtn.disabled = taskType !== 'continuous_redeem';
                    dynBtn.style.opacity = taskType !== 'continuous_redeem' ? '0.4' : '1';
                }
            }
        }
        
        // [v7.24.0] 控制习惯说明按钮显示
        const quotaInfoBtn = document.getElementById('quotaModeInfoButton');
        const habitInfoBtn = document.getElementById('habitModeInfoButton');
        
        if (isSpendType) {
            // === 习惯戒除模式 ===
            if (toggleTitleText) toggleTitleText.textContent = '开启习惯戒除';
            if (settingsTitle) settingsTitle.textContent = '习惯戒除设置';
            if (targetLabel) {
                targetLabel.textContent = taskType === 'continuous_redeem' 
                    ? '周期时长额度*' 
                    : '周期次数额度*';
            }
            // 计时类用 placeholder 提示分钟单位
            if (targetCountInput) {
                targetCountInput.placeholder = taskType === 'continuous_redeem' ? '额度，分钟' : '额度，次';
            }
            // [v7.24.0] 习惯戒除不显示奖励和计划持续周期
            if (dailyLimitGroup) dailyLimitGroup.classList.add('hidden');
            if (planDurationGroup) planDurationGroup.classList.add('hidden');
            const rewardsGroup = document.getElementById('habitRewardsGroup');
            if (rewardsGroup) rewardsGroup.classList.add('hidden');
            // [v7.24.0] 显示习惯戒除说明按钮，隐藏习惯养成说明按钮
            if (quotaInfoBtn) quotaInfoBtn.classList.remove('hidden');
            if (habitInfoBtn) habitInfoBtn.classList.add('hidden');
        } else {
            // === 养成模式 ===
            if (toggleTitleText) toggleTitleText.textContent = '设置为习惯';
            if (settingsTitle) settingsTitle.textContent = '习惯设置';
            if (targetLabel) targetLabel.textContent = '周期目标次数 *';
            if (rewardsLabel) rewardsLabel.textContent = '习惯奖励 (可添加多个)';
            if (targetCountInput) targetCountInput.placeholder = '';
            // 恢复显示每日上限和奖励，隐藏计划持续周期
            if (dailyLimitGroup) dailyLimitGroup.classList.remove('hidden');
            if (planDurationGroup) planDurationGroup.classList.add('hidden');
            const rewardsGroupRestore = document.getElementById('habitRewardsGroup');
            if (rewardsGroupRestore) rewardsGroupRestore.classList.remove('hidden');
            // [v7.24.0] 隐藏习惯戒除说明按钮，显示习惯养成说明按钮
            if (quotaInfoBtn) quotaInfoBtn.classList.add('hidden');
            if (habitInfoBtn) habitInfoBtn.classList.remove('hidden');
        }
    } else { 
        habitToggle.classList.add('hidden'); 
        document.getElementById('isHabitToggle').checked = false; 
        toggleHabitSettings(false); 
    } 
    
    // 4. 显示特定类型的时间输入框
    switch (taskType) { 
        case 'reward': 
            document.getElementById('fixedTimeGroup').classList.remove('hidden'); 
            break; 
        case 'continuous': 
            document.getElementById('multiplierGroup').classList.remove('hidden'); 
            break; 
        case 'instant_redeem': 
            document.getElementById('consumeTimeGroup').classList.remove('hidden'); 
            break; 
        case 'continuous_redeem': 
            document.getElementById('multiplierGroup').classList.remove('hidden'); 
            break; 
    } 

    // [v9.44.0] 目标开关仅对计时获得开放；不适用时强制关闭并隐藏设置
    const goalToggleContainer = document.getElementById('goalToggleContainer');
    if (goalToggleContainer) {
        const canHaveGoal = taskType === 'continuous';
        goalToggleContainer.classList.toggle('hidden', !canHaveGoal);
        if (!canHaveGoal) {
            const goalToggle = document.getElementById('isGoalToggle');
            if (goalToggle) goalToggle.checked = false;
        }
        toggleGoalSettings();
    }
    // [v9.45.0] 时限整块：仅获得类任务显示（消费类任务整块隐藏）
    tbDeadlineRefreshForType();

    // 5. 动态修改时间倍率标签
    const multiplierLabel = document.querySelector('#multiplierGroup .form-label');
    if (multiplierLabel) {
        if (taskType === 'continuous_redeem') {
            multiplierLabel.textContent = '消费倍率 *';
        } else {
            multiplierLabel.textContent = '获得倍率 *';
        }
    }
    
    // [内联改造] 同步四型卡片选中态，并按当前类型刷新分类列表
    syncTaskTypeInlineSelection(taskType);
    renderTaskCategoryInline();
    // [v7.25.6] 恢复备注输入框状态（上面的 *Group 全隐藏会误伤它）
    const noteToggleState = document.getElementById('isTaskNoteToggle');
    if (noteToggleState && noteToggleState.checked) {
        document.getElementById('taskNoteInputGroup').classList.remove('hidden');
    }
    // [v9.14.0] 恢复背景图输入框状态（同样会被上面的 *Group 全隐藏误伤）
    const bgToggleState = document.getElementById('isTaskBgToggle');
    if (bgToggleState && bgToggleState.checked) {
        document.getElementById('taskBgInputGroup').classList.remove('hidden');
    }
}
// [内联改造] 任务分类内联列表：按获得/消费组过滤已有分类
function getTaskCategoriesForType(taskType) {
    const isEarnType = ['reward', 'continuous'].includes(taskType);
    const relevantTasks = taskType
        ? tasks.filter(t => ['reward', 'continuous'].includes(t.type) === isEarnType)
        : tasks;
    return [...new Set(relevantTasks.map(t => t.category).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'zh-Hans'));
}
let __categoryCustomPrevValue = '';
let __categoryCustomCommitTimer = null;
function isExistingCategory(value) {
    return !!value && (categoryColors.has(value) || tasks.some(t => t.category === value));
}
function renderTaskCategoryInline() {
    const list = document.getElementById('taskCategoryInlineList');
    if (!list) return;
    cancelCustomCategoryCommit();
    const taskType = document.getElementById('taskType').value;
    const categories = getTaskCategoriesForType(taskType);
    const chips = categories.map(cat => {
        const color = categoryColors.get(cat) || '#888';
        return `<button type="button" class="category-chip" data-value="${escapeHtml(cat)}" onclick="selectCategory(this.dataset.value)">
            <span class="category-chip-color" style="background:${color};"></span>
            <span>${escapeHtml(cat)}</span>
        </button>`;
    }).join('');
    list.innerHTML = `${chips}
        <button type="button" class="category-chip category-chip-custom" id="taskCategoryCustomChip" onclick="openCustomCategoryInput()">
            <span class="category-chip-plus">+</span><span id="taskCategoryCustomChipText">自定义</span>
        </button>
        <input type="text" id="taskCategoryCustomInput" class="category-chip-input hidden" placeholder="输入新分类" oninput="onCustomCategoryInput()" onkeydown="onCustomCategoryKeydown(event)" onblur="onCustomCategoryBlur()">
    `;
    syncTaskCategoryInlineSelection();
}
function syncTaskCategoryInlineSelection() {
    const value = (document.getElementById('taskCategory')?.value || '').trim();
    let matched = false;
    document.querySelectorAll('#taskCategoryInlineList .category-chip[data-value]').forEach(chip => {
        const selected = chip.dataset.value === value;
        chip.classList.toggle('selected', selected);
        if (selected) matched = true;
    });
    const customChip = document.getElementById('taskCategoryCustomChip');
    const customText = document.getElementById('taskCategoryCustomChipText');
    if (customChip && customText) {
        const isCustom = !!value && !matched;
        customChip.classList.toggle('selected', isCustom);
        customText.textContent = isCustom ? value : '自定义';
    }
    const customInput = document.getElementById('taskCategoryCustomInput');
    if (customInput) {
        customInput.classList.toggle('selected', !customInput.classList.contains('hidden') && !!value && !matched);
    }
}
function openCustomCategoryInput() {
    const chip = document.getElementById('taskCategoryCustomChip');
    const input = document.getElementById('taskCategoryCustomInput');
    if (!chip || !input) return;
    cancelCustomCategoryCommit();
    __categoryCustomPrevValue = (document.getElementById('taskCategory').value || '').trim();
    chip.classList.add('hidden');
    input.classList.remove('hidden');
    input.value = __categoryCustomPrevValue && !isExistingCategory(__categoryCustomPrevValue)
        ? __categoryCustomPrevValue
        : '';
    /* 必须在点击手势内同步 focus，安卓 WebView 才会弹出软键盘 */
    input.focus();
    setTimeout(() => { if (document.activeElement !== input) input.focus(); }, 80);
}
function onCustomCategoryInput() {
    const input = document.getElementById('taskCategoryCustomInput');
    if (!input) return;
    const value = input.value.trim();
    document.getElementById('taskCategory').value = value;
    const existingColor = value ? categoryColors.get(value) : null;
    if (existingColor) {
        currentSelectedColor = existingColor;
        renderColorSelectors(existingColor);
    }
    syncTaskCategoryInlineSelection();
}
function onCustomCategoryKeydown(event) {
    if (event.key === 'Enter') {
        event.preventDefault();
        commitCustomCategory();
    } else if (event.key === 'Escape') {
        event.preventDefault();
        document.getElementById('taskCategory').value = __categoryCustomPrevValue || '';
        closeCustomCategoryInput();
        syncTaskCategoryInlineSelection();
    }
}
function onCustomCategoryBlur() {
    cancelCustomCategoryCommit();
    __categoryCustomCommitTimer = setTimeout(commitCustomCategory, 120);
}
function cancelCustomCategoryCommit() {
    if (__categoryCustomCommitTimer) {
        clearTimeout(__categoryCustomCommitTimer);
        __categoryCustomCommitTimer = null;
    }
}
function closeCustomCategoryInput() {
    cancelCustomCategoryCommit();
    const chip = document.getElementById('taskCategoryCustomChip');
    const input = document.getElementById('taskCategoryCustomInput');
    if (input) input.classList.add('hidden');
    if (chip) chip.classList.remove('hidden');
}
function commitCustomCategory() {
    cancelCustomCategoryCommit();
    const input = document.getElementById('taskCategoryCustomInput');
    if (!input || input.classList.contains('hidden')) return;
    const value = input.value.trim();
    document.getElementById('taskCategory').value = value || __categoryCustomPrevValue || '';
    closeCustomCategoryInput();
    syncTaskCategoryInlineSelection();
}
// [v9.44.0] 计时获得「设置目标」开关
function toggleGoalSettings(forceState) {
    const isEnabled = typeof forceState === 'boolean'
        ? forceState
        : !!document.getElementById('isGoalToggle')?.checked;
    const targetGroup = document.getElementById('targetTimeGroup');
    const bonusGroup = document.getElementById('bonusRewardGroup');
    if (targetGroup) targetGroup.classList.toggle('hidden', !isEnabled);
    if (bonusGroup) bonusGroup.classList.toggle('hidden', !isEnabled);
    if (!isEnabled) {
        const targetInput = document.getElementById('targetTime');
        const bonusInput = document.getElementById('bonusReward');
        if (targetInput) targetInput.value = '';
        if (bonusInput) bonusInput.value = '';
        __taskTimePaint();
    }
}

// [v9.44.0] 任务时长数字滚轮（复用 app-sleep.js 的 sdp 长按滚轮）
// 值仍以「分钟」写回原有 hidden input，保存 / 校验链路不变；滚轮只负责小时与分钟的读写与显示。
const __TASK_TIME_FIELDS = {
    taskFixed: 'fixedTime',
    taskConsume: 'consumeTime',
    taskTarget: 'targetTime',
    taskBonus: 'bonusReward'
};
function __taskTimeTotal(scene) {
    const input = document.getElementById(__TASK_TIME_FIELDS[scene]);
    const v = input ? parseFloat(input.value) : 0;
    return isNaN(v) ? 0 : Math.max(0, Math.round(v));
}
function __taskTimePaint() {
    // [v9.45.0] 时限时间槽（HH:mm）与分钟总量无关，单独绘制
    tbDeadlinePaintFormTime();
    Object.keys(__TASK_TIME_FIELDS).forEach((scene) => {
        const total = __taskTimeTotal(scene);
        const h = Math.floor(total / 60);
        const m = total % 60;
        document.querySelectorAll('.sdp-field[data-sdp-scene="' + scene + '"] .sdp-num[data-sdp-unit="h"]').forEach((el) => {
            const t = String(h);
            if (el.textContent !== t) el.textContent = t;
        });
        document.querySelectorAll('.sdp-field[data-sdp-scene="' + scene + '"] .sdp-num[data-sdp-unit="m"]').forEach((el) => {
            const t = String(m);
            if (el.textContent !== t) el.textContent = t;
        });
    });
}
const __TASK_WHEEL_CTX = {
    spec(mode, scene, unit) {
        // [v9.45.0] 时限：小时 0–23 / 分钟 0–59，均为 1 分钟/小时步长（循环由 mode=time 决定）
        return unit === 'h' ? { min: 0, max: 23, step: 1 } : { min: 0, max: 59, step: 1 };
    },
    value(mode, scene, unit) {
        if (scene === 'taskDeadline') {
            const p = tbDeadlineReadFormTime().split(':').map(Number);
            return unit === 'h' ? p[0] : p[1];
        }
        const total = __taskTimeTotal(scene);
        return unit === 'h' ? Math.floor(total / 60) : total % 60;
    },
    write(mode, scene, unit, v) {
        if (scene === 'taskDeadline') {
            const p = tbDeadlineReadFormTime().split(':').map(Number);
            let h = p[0];
            let m = p[1];
            if (unit === 'h') h = v; else m = v;
            const pad = (n) => (n < 10 ? '0' + n : String(n));
            tbDeadlineWriteFormTime(pad(h) + ':' + pad(m));
            tbDeadlineRefreshHint();
            return;
        }
        const total = __taskTimeTotal(scene);
        let h = Math.floor(total / 60);
        let m = total % 60;
        if (unit === 'h') h = v; else m = v;
        const input = document.getElementById(__TASK_TIME_FIELDS[scene]);
        if (input) input.value = String(h * 60 + m);
        __taskTimePaint();
    },
    paint() { __taskTimePaint(); },
    // [v9.44.1] 点按路径使用数字菜单；长按仍走数字滚轮
    tapPick(mode, scene, unit) {
        // [v9.45.0] 时限：小时显示「时」、分钟显示「分钟」
        if (scene === 'taskDeadline') return { label: unit === 'h' ? '时' : '分钟' };
        return { label: unit === 'h' ? '小时' : '分钟' };
    }
};
function __taskWheelInstall() {
    if (typeof __sdpUseContext !== 'function' || typeof __sdpBindDigits !== 'function') return;
    __sdpUseContext(__TASK_WHEEL_CTX);
    const host = document.getElementById('taskModal');
    if (host) __sdpBindDigits(host, __TASK_WHEEL_CTX);
    __taskTimePaint();
}
function __taskWheelRelease() {
    if (typeof __sdpAbort === 'function') __sdpAbort();
    if (typeof __sdpUseContext === 'function') __sdpUseContext(null);
}
// [v7.24.0] 任务备注开关切换
function toggleTaskNoteInput(forceState) {
    const isEnabled = typeof forceState === 'boolean' ? forceState : document.getElementById('isTaskNoteToggle').checked;
    document.getElementById('taskNoteInputGroup').classList.toggle('hidden', !isEnabled);
    if (!isEnabled) {
        document.getElementById('taskNote').value = '';
        const noteEl = document.getElementById('taskNote');
        if (noteEl) { noteEl.style.height = 'auto'; }
    }
}

// [v9.14.0] 任务卡片背景图开关切换
// [v9.44.1] 打开时自动滚动到 AI 生成按钮，省掉"开关后还要手动上滑"的一步
function toggleTaskBgInput(forceState, opts = {}) {
    const isEnabled = typeof forceState === 'boolean' ? forceState : document.getElementById('isTaskBgToggle').checked;
    const group = document.getElementById('taskBgInputGroup');
    group.classList.toggle('hidden', !isEnabled);
    if (!isEnabled) {
        document.getElementById('taskBackgroundImage').value = '';
        updateTaskBgPreview('');
        return;
    }
    if (opts && opts.scroll === false) return;
    requestAnimationFrame(() => {
        const anchor = document.getElementById('taskBgAiBtn') || group;
        if (!anchor || typeof anchor.scrollIntoView !== 'function') return;
        try { anchor.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        catch (e) { anchor.scrollIntoView(); }
    });
}

// [v9.14.0] 更新背景图预览
function updateTaskBgPreview(url) {
    const preview = document.getElementById('taskBgPreview');
    const empty = document.getElementById('taskBgEmpty');
    const removeBtn = document.getElementById('taskBgRemoveBtn');
    const hiddenInput = document.getElementById('taskBackgroundImage');
    if (url) {
        preview.style.backgroundImage = `url('${url}')`;
        preview.style.display = 'block';
        empty.style.display = 'none';
        removeBtn.disabled = false;
        hiddenInput.value = url;
    } else {
        preview.style.backgroundImage = '';
        preview.style.display = 'none';
        empty.style.display = 'flex';
        removeBtn.disabled = true;
        hiddenInput.value = '';
    }
}

// [v9.14.0] 调用 Android 原生相册选择背景图
// [v9.17.0] 增加 PWA/Web 端 fallback：调隐藏的 file input
function pickTaskBackgroundImage() {
    if (!window.Android || typeof window.Android.pickTaskBackgroundImage !== 'function') {
        // [v9.17.0] PWA/Web 端 fallback
        const fileInput = document.getElementById('taskBgFileInput');
        if (fileInput) {
            fileInput.click();
        } else {
            showAlert('当前环境不支持选择图片。', '提示');
        }
        return;
    }
    const pickBtn = document.getElementById('taskBgPickBtn');
    if (pickBtn) {
        pickBtn.disabled = true;
        pickBtn.textContent = '读取中...';
    }
    const callbackId = 'taskBg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    window.__pendingTaskBgCallbacks = window.__pendingTaskBgCallbacks || {};
    console.log('[pickTaskBackgroundImage] 发起选择 callbackId=', callbackId);
    window.__pendingTaskBgCallbacks[callbackId] = {
        taskId: currentEditingTask ? currentEditingTask.id : null,
        resolve: (url) => {
            console.log('[pickTaskBackgroundImage] resolve url长度=', url ? url.length : 0);
            updateTaskBgPreview(url);
            if (pickBtn) {
                pickBtn.disabled = false;
                pickBtn.textContent = '📷 选择图片';
            }
        },
        reject: (err) => {
            console.log('[pickTaskBackgroundImage] reject err=', err);
            if (err) showAlert(err, '提示');
            if (pickBtn) {
                pickBtn.disabled = false;
                pickBtn.textContent = '📷 选择图片';
            }
        }
    };
    // 30 秒超时保护：若 Android 未回调则自动恢复按钮
    setTimeout(() => {
        if (window.__pendingTaskBgCallbacks && window.__pendingTaskBgCallbacks[callbackId]) {
            console.warn('[pickTaskBackgroundImage] 超时未收到回调 callbackId=', callbackId);
            delete window.__pendingTaskBgCallbacks[callbackId];
            if (pickBtn) {
                pickBtn.disabled = false;
                pickBtn.textContent = '📷 选择图片';
            }
            showToast('选择图片超时，请重试', 3000);
        }
    }, 30000);
    try {
        window.Android.pickTaskBackgroundImage(callbackId);
    } catch (e) {
        console.error('[pickTaskBackgroundImage] bridge 调用失败:', e);
        delete window.__pendingTaskBgCallbacks[callbackId];
        if (pickBtn) {
            pickBtn.disabled = false;
            pickBtn.textContent = '📷 选择图片';
        }
        showAlert('调用相册失败：' + e.message, '错误');
    }
}

// [v9.14.0] 删除背景图
function removeTaskBackgroundImage() {
    updateTaskBgPreview('');
}

// [v9.14.0] Android 相册选择结果回调
window.__onTaskBackgroundImagePicked = function(callbackId, dataUrl, error) {
    console.log('[__onTaskBackgroundImagePicked] 回调触发 callbackId=', callbackId, 'error=', error, 'dataUrl长度=', dataUrl ? dataUrl.length : 0);
    try {
        const callbacks = window.__pendingTaskBgCallbacks || {};
        const callback = callbacks[callbackId];
        if (!callback) {
            console.warn('[__onTaskBackgroundImagePicked] 未找到 callbackId:', callbackId, '当前待处理:', Object.keys(callbacks));
            return;
        }
        delete window.__pendingTaskBgCallbacks[callbackId];
        if (error) {
            callback.reject(error === '用户取消' ? null : error);
            return;
        }
        if (!dataUrl) {
            callback.reject('未获取到图片');
            return;
        }
        // 未登录时直接存 base64（不同步），登录后上传云端
        if (typeof isLoggedIn !== 'function' || !isLoggedIn()) {
            callback.resolve(dataUrl);
            showToast('未登录：背景图仅保存在本地，登录后将自动同步', 3000);
            return;
        }
        uploadTaskBackgroundImage(callback.taskId, dataUrl)
            .then(url => callback.resolve(url))
            .catch(err => {
                console.error('[__onTaskBackgroundImagePicked] 上传失败:', err);
                // 上传失败也允许本地保存 base64，避免用户丢失选择
                callback.resolve(dataUrl);
                showToast('云端上传失败，已临时保存到本地', 3000);
            });
    } catch (e) {
        console.error('[__onTaskBackgroundImagePicked] 回调处理异常:', e);
        // 尽力恢复按钮状态
        const pickBtn = document.getElementById('taskBgPickBtn');
        if (pickBtn) {
            pickBtn.disabled = false;
            pickBtn.textContent = '📷 选择图片';
        }
    }
};

// [v9.14.0] 将 base64 数据上传至 CloudBase 云存储（通过云函数，避免 WebView SDK 上传空文件）
async function uploadTaskBackgroundImage(taskId, dataUrl) {
    if (!app) throw new Error('CloudBase 未初始化');
    const match = dataUrl.match(/^data:(.+);base64,(.+)$/);
    if (!match) throw new Error('无效的图片数据');
    const mimeType = match[1];

    console.log('[uploadTaskBackgroundImage] 通过云函数上传 taskId=', taskId, 'mime=', mimeType, 'dataUrl长度=', dataUrl.length);
    const res = await callMutation('uploadTaskBackgroundImage', {
        _openid: getCachedUid(),
        taskId: taskId || 'new',
        base64: dataUrl,
        mimeType
    });

    console.log('[uploadTaskBackgroundImage] 云函数返回:', JSON.stringify(res));
    if (!res || res.code !== 0 || !res.downloadUrl) {
        throw new Error('上传失败: ' + (res && res.message ? res.message : JSON.stringify(res)));
    }
    return res.downloadUrl;
}

// [v9.44.1] 任务卡片 AI 生图：全局任务 + 可离开页面 + 右下角悬浮进度
// 画风 / 任务状态 / 预览图都挂在页面级对象上，不再依赖任务弹窗是否打开。
const TB_TASK_BG_JOB_KEY = 'tb_taskBgGenJobV1';
const TB_TASK_BG_JOB_TTL = 30 * 60 * 1000;
const TB_TASK_BG_STYLES = ['watercolor', 'minimal', 'ink', 'film', 'sketch', 'cyber'];

let __taskBgGenJob = null;
let __taskBgGenAbortController = null;
let __taskBgGenTicker = null;
let __taskBgGenStyle = 'watercolor';

function getTaskBgStyle() {
    return __taskBgGenStyle;
}

function selectTaskBgStyle(el) {
    const style = el && el.dataset ? el.dataset.style : '';
    if (!style || TB_TASK_BG_STYLES.indexOf(style) < 0) return;
    __taskBgGenStyle = style;
    __tbApplyTaskBgStyleChips();
}

function __tbApplyTaskBgStyleChips() {
    const row = document.getElementById('taskBgStyleRow');
    if (!row) return;
    row.querySelectorAll('.task-bg-style-chip').forEach(btn => {
        const on = btn.dataset.style === __taskBgGenStyle;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
}

function __tbNewTaskBgJobId() {
    return 'bg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function __tbSaveTaskBgJob() {
    try {
        if (!__taskBgGenJob) {
            localStorage.removeItem(TB_TASK_BG_JOB_KEY);
            return;
        }
        const j = __taskBgGenJob;
        localStorage.setItem(TB_TASK_BG_JOB_KEY, JSON.stringify({
            id: j.id,
            status: j.status,
            startedAt: j.startedAt,
            endedAt: j.endedAt,
            taskId: j.taskId || null,
            taskName: j.taskName || '',
            style: j.style || 'watercolor',
            previewUrl: j.previewUrl || '',
            error: j.error || '',
            snapshot: j.snapshot || null
        }));
    } catch (e) { /* 配额不足时静默降级：仅丢失重进恢复能力 */ }
}

function __tbLoadSavedTaskBgJob() {
    try {
        const raw = localStorage.getItem(TB_TASK_BG_JOB_KEY);
        if (!raw) return null;
        const j = JSON.parse(raw);
        if (!j || !j.startedAt) return null;
        if (Date.now() - j.startedAt > TB_TASK_BG_JOB_TTL) {
            localStorage.removeItem(TB_TASK_BG_JOB_KEY);
            return null;
        }
        return j;
    } catch (e) {
        return null;
    }
}

function __tbTaskBgJobTargetsForm(formData) {
    const job = __taskBgGenJob;
    if (!job || job.status !== 'running') return false;
    if (job.taskId) return !!(currentEditingTask && currentEditingTask.id === job.taskId);
    return !currentEditingTask && ((formData && formData.name) || '').trim() === job.taskName;
}

function __tbJobMatchesCurrentForm() {
    const job = __taskBgGenJob;
    if (!job) return false;
    if (job.taskId) return !!(currentEditingTask && currentEditingTask.id === job.taskId);
    const name = (document.getElementById('taskName')?.value || '').trim();
    return !currentEditingTask && !!name && name === job.taskName;
}

function __tbPreloadTaskBgImage(url, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        if (!url) { reject(new Error('缺少图片地址')); return; }
        const img = new Image();
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('图片加载超时'));
        }, timeoutMs);
        img.onload = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(url);
        };
        img.onerror = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new Error('图片加载失败'));
        };
        img.src = url;
    });
}

function __tbEnsureTaskBgFloat() {
    let el = document.getElementById('taskBgGenFloat');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'taskBgGenFloat';
    el.className = 'task-bg-gen-float';
    el.style.display = 'none';
    el.innerHTML = `
        <div class="tbgf-spinner" id="taskBgGenFloatSpinner"></div>
        <div class="tbgf-body">
            <div class="tbgf-title" id="taskBgGenFloatTitle">正在生成任务背景图</div>
            <div class="tbgf-sub" id="taskBgGenFloatSub">已用 0 秒</div>
        </div>
        <button type="button" class="tbgf-action" id="taskBgGenFloatOpen" onclick="__tbOpenTaskBgJob()">查看</button>
        <button type="button" class="tbgf-secondary" id="taskBgGenFloatSecondary" onclick="__tbTaskBgFloatSecondary()">取消</button>
    `;
    document.body.appendChild(el);
    return el;
}

function __tbRenderTaskBgJob() {
    const job = __taskBgGenJob;
    const el = __tbEnsureTaskBgFloat();
    const aiBtn = document.getElementById('taskBgAiBtn');
    const pickBtn = document.getElementById('taskBgPickBtn');
    const removeBtn = document.getElementById('taskBgRemoveBtn');
    const statusEl = document.getElementById('taskBgStatus');
    const matches = __tbJobMatchesCurrentForm();
    const running = !!(job && job.status === 'running');

    if (!job) {
        el.style.display = 'none';
        if (aiBtn) {
            aiBtn.disabled = false;
            aiBtn.classList.remove('is-cancel');
            aiBtn.textContent = 'AI 生成';
            aiBtn.title = 'AI 生成任务背景图';
        }
        if (pickBtn) pickBtn.disabled = false;
        if (removeBtn) removeBtn.disabled = !(document.getElementById('taskBackgroundImage')?.value || '');
        if (statusEl) statusEl.textContent = '';
        return;
    }

    const elapsed = Math.max(0, Math.floor(((job.endedAt || Date.now()) - job.startedAt) / 1000));
    el.style.display = 'flex';
    el.classList.toggle('is-done', job.status === 'done');
    el.classList.toggle('is-error', job.status === 'error' || job.status === 'interrupted' || job.status === 'cancelled');

    const spinner = document.getElementById('taskBgGenFloatSpinner');
    const title = document.getElementById('taskBgGenFloatTitle');
    const sub = document.getElementById('taskBgGenFloatSub');
    const action = document.getElementById('taskBgGenFloatOpen');
    const secondary = document.getElementById('taskBgGenFloatSecondary');
    if (spinner) spinner.textContent = job.status === 'done' ? '✓' : (running ? '' : '!');
    if (title) {
        title.textContent = running
            ? '正在生成任务背景图'
            : (job.status === 'done' ? '背景图已生成' : (job.status === 'cancelled' ? '已取消生图' : '生成背景图失败'));
    }
    if (sub) {
        sub.textContent = running
            ? ('已用 ' + elapsed + ' 秒 · 预计 20-30 秒')
            : (job.status === 'done' ? '点击查看并保存到任务' : (job.error || '点击查看后重试'));
    }
    if (action) action.textContent = '查看';
    if (secondary) secondary.textContent = running ? '取消' : '×';

    const mine = running && matches;
    const hasImage = !!(document.getElementById('taskBackgroundImage')?.value || '');

    if (statusEl) {
        statusEl.textContent = !matches ? ''
            : (mine ? '生成中'
            : (job.status === 'done' ? '已生成'
            : (job.status === 'error' || job.status === 'interrupted' ? '生成失败'
            : (job.status === 'cancelled' ? '已取消' : ''))));
    }

    if (aiBtn) {
        if (mine) {
            aiBtn.disabled = false;
            aiBtn.classList.add('is-cancel');
            aiBtn.textContent = '取消 ' + elapsed + 's';
            aiBtn.title = '点击取消生成';
        } else {
            aiBtn.disabled = false;
            aiBtn.classList.remove('is-cancel');
            aiBtn.textContent = job.status === 'done' && hasImage ? '重新生成'
                : (job.status === 'error' || job.status === 'interrupted' ? '重试' : 'AI 生成');
            aiBtn.title = 'AI 生成任务背景图';
        }
    }
    if (pickBtn) pickBtn.disabled = mine;
    if (removeBtn) removeBtn.disabled = mine || !hasImage;
}

function __tbStartTaskBgTicker() {
    __tbStopTaskBgTicker();
    __taskBgGenTicker = setInterval(() => {
        if (!__taskBgGenJob || __taskBgGenJob.status !== 'running') return;
        __tbRenderTaskBgJob();
    }, 1000);
}

function __tbStopTaskBgTicker() {
    if (__taskBgGenTicker) {
        clearInterval(__taskBgGenTicker);
        __taskBgGenTicker = null;
    }
}

function __tbClearTaskBgJob() {
    __tbStopTaskBgTicker();
    __taskBgGenJob = null;
    try { localStorage.removeItem(TB_TASK_BG_JOB_KEY); } catch (e) {}
    __tbRenderTaskBgJob();
}

function __tbDismissTaskBgJob() {
    const job = __taskBgGenJob;
    if (job && job.status === 'running') {
        showToast('生图进行中，请先取消', 1500);
        return;
    }
    __tbClearTaskBgJob();
}

function __tbTaskBgFloatSecondary() {
    const job = __taskBgGenJob;
    if (job && job.status === 'running') {
        cancelTaskBgGen();
        return;
    }
    __tbDismissTaskBgJob();
}

function __tbRestoreTaskBgSnapshot(job) {
    const s = (job && job.snapshot) || {};
    const nameEl = document.getElementById('taskName');
    if (nameEl && s.name) nameEl.value = s.name;
    if (s.category && typeof selectCategory === 'function') selectCategory(s.category);
    if (s.type) {
        document.getElementById('taskType').value = s.type;
        updateFormForTaskType();
    }
    if (s.note) {
        const noteToggle = document.getElementById('isTaskNoteToggle');
        if (noteToggle) { noteToggle.checked = true; toggleTaskNoteInput(true); }
        const noteEl = document.getElementById('taskNote');
        if (noteEl) noteEl.value = s.note;
    }
    if (job.style) __taskBgGenStyle = job.style;
    __tbApplyTaskBgStyleChips();
}

function __tbAfterOpenTaskBgJob(job) {
    __tbApplyTaskBgStyleChips();
    const bgToggle = document.getElementById('isTaskBgToggle');
    if (bgToggle && !bgToggle.checked) {
        bgToggle.checked = true;
        toggleTaskBgInput(true, { scroll: false });
    }
    if (job.previewUrl) updateTaskBgPreview(job.previewUrl);
    __tbRenderTaskBgJob();
    setTimeout(() => {
        const anchor = document.getElementById('taskBgAiBtn') || document.getElementById('taskBgInputGroup');
        if (anchor && typeof anchor.scrollIntoView === 'function') {
            try { anchor.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
            catch (e) { anchor.scrollIntoView(); }
        }
    }, 80);
}

function __tbOpenTaskBgJob() {
    const job = __taskBgGenJob;
    if (!job) return;
    const modalOpen = !!document.getElementById('taskModal')?.classList.contains('show');
    const sameForm = __tbJobMatchesCurrentForm();
    if (!modalOpen || !sameForm) {
        if (job.taskId) {
            const t = (typeof tasks !== 'undefined' ? tasks : []).find(x => x.id === job.taskId);
            if (t) {
                editTask(t);
            } else {
                showTaskModal();
                __tbRestoreTaskBgSnapshot(job);
            }
        } else {
            showTaskModal();
            __tbRestoreTaskBgSnapshot(job);
        }
    }
    __tbAfterOpenTaskBgJob(job);
}

function __tbRestoreTaskBgGenJob() {
    const saved = __tbLoadSavedTaskBgJob();
    if (!saved) return;
    if (saved.status === 'running') {
        saved.status = 'interrupted';
        saved.endedAt = Date.now();
        saved.error = '上次生图已中断，点击查看后重试';
    }
    __taskBgGenJob = saved;
    if (saved.style) __taskBgGenStyle = saved.style;
    __tbRenderTaskBgJob();
    if (saved.status === 'done' && saved.previewUrl) {
        showToast('上次生成的背景图已就绪，点击右下角查看', 3000);
    }
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', __tbRestoreTaskBgGenJob);
} else {
    setTimeout(__tbRestoreTaskBgGenJob, 0);
}

/**
 * [v9.44.1] 用户点击"AI 生成"：创建全局任务，允许离开任务弹窗
 */
async function generateTaskBackgroundImage() {
    // [v9.44.2] 同一任务生成中时，这个按钮就是「取消」，不受任务名输入影响
    if (__taskBgGenJob && __taskBgGenJob.status === 'running') {
        if (__tbJobMatchesCurrentForm()) {
            cancelTaskBgGen();
            return;
        }
        showAlert('已有生图任务进行中，请稍候或先取消', '提示');
        return;
    }

    const taskNameInput = document.getElementById('taskName');
    const taskName = (taskNameInput?.value || '').trim();
    if (!taskName) {
        showAlert('请先填写任务名，再生成 AI 背景图', '提示');
        taskNameInput?.focus();
        return;
    }
    if (__taskBgGenJob) __tbClearTaskBgJob();

    // 收集任务信息，让 AI 生图与任务强相关
    const noteEl = document.getElementById('taskNote');
    const note = (noteEl?.value || '').trim();
    const categoryEl = document.getElementById('taskCategory');
    const category = (categoryEl?.value || '').trim();
    let colorHex = '';
    if (currentEditingTask && currentEditingTask.color) {
        colorHex = currentEditingTask.color;
    } else if (typeof getCategoryColorSafe === 'function' && category) {
        try { colorHex = getCategoryColorSafe(category) || ''; } catch (e) {}
    }
    const type = (currentEditingTask && currentEditingTask.type) || '';

    const style = __taskBgGenStyle;
    const snapshot = { name: taskName, note, category, colorHex, type, style };
    const job = {
        id: __tbNewTaskBgJobId(),
        status: 'running',
        startedAt: Date.now(),
        endedAt: 0,
        taskId: currentEditingTask ? currentEditingTask.id : null,
        taskName,
        style,
        stage: '正在生成背景图...',
        previewUrl: '',
        error: '',
        snapshot
    };
    __taskBgGenJob = job;
    __taskBgGenAbortController = new AbortController();
    const abortSignal = __taskBgGenAbortController.signal;
    __tbSaveTaskBgJob();
    __tbStartTaskBgTicker();
    __tbRenderTaskBgJob();

    try {
        const result = await AI_ASSISTANT_SERVICE.generateTaskBackgroundImage(
            { name: taskName, note, category, colorHex, type },
            {
                aspectRatio: '3:2',
                style,
                abortSignal,
                onProgress: (stage) => {
                    if (__taskBgGenJob !== job) return;
                    job.stage = stage;
                    __tbRenderTaskBgJob();
                }
            }
        );

        if (abortSignal.aborted || job.status === 'cancelled') return;

        // 先预加载图片，避免"弹窗关闭后预览空白"的闪白
        job.stage = '正在载入图片...';
        __tbRenderTaskBgJob();
        const url = result.downloadUrl;
        await __tbPreloadTaskBgImage(url, 8000).catch(() => {});
        if (abortSignal.aborted || job.status === 'cancelled') return;

        job.status = 'done';
        job.endedAt = Date.now();
        job.previewUrl = url;
        __tbStopTaskBgTicker();
        __tbSaveTaskBgJob();

        if (__tbJobMatchesCurrentForm()) {
            const bgToggle = document.getElementById('isTaskBgToggle');
            if (bgToggle && !bgToggle.checked) {
                bgToggle.checked = true;
                toggleTaskBgInput(true, { scroll: false });
            }
            updateTaskBgPreview(url);
        }
        __tbRenderTaskBgJob();
        showToast('背景图已生成，可在右下角查看', 2500);
    } catch (err) {
        if (job.status === 'cancelled') {
            __tbRenderTaskBgJob();
            return;
        }
        const aborted = abortSignal.aborted || (err && (err.message === '生图已取消' || err.message === '已取消'));
        job.endedAt = Date.now();
        if (aborted) {
            job.status = 'cancelled';
            __tbStopTaskBgTicker();
            __tbSaveTaskBgJob();
            __tbRenderTaskBgJob();
            showToast('已取消生图', 1500);
            setTimeout(() => {
                if (__taskBgGenJob === job && job.status === 'cancelled') __tbClearTaskBgJob();
            }, 1200);
            return;
        }
        console.error('[generateTaskBackgroundImage] 生图失败:', err);
        job.status = 'error';
        job.error = (err && err.message) ? String(err.message).slice(0, 60) : '未知错误';
        __tbStopTaskBgTicker();
        __tbSaveTaskBgJob();
        __tbRenderTaskBgJob();
        showAlert('AI 生图失败：' + (err && err.message ? err.message : '未知错误'), '错误');
    } finally {
        if (__taskBgGenAbortController && __taskBgGenAbortController.signal === abortSignal) {
            __taskBgGenAbortController = null;
        }
    }
}

/**
 * [v9.44.1] 用户点击"取消生图"：立即中断请求并收起进度
 */
function cancelTaskBgGen() {
    const job = __taskBgGenJob;
    if (!job || job.status !== 'running') return;
    job.status = 'cancelled';
    job.endedAt = Date.now();
    if (__taskBgGenAbortController) {
        try { __taskBgGenAbortController.abort(); } catch (e) {}
    }
    __tbStopTaskBgTicker();
    __tbSaveTaskBgJob();
    __tbRenderTaskBgJob();
    showToast('已取消生图', 1500);
    setTimeout(() => {
        if (__taskBgGenJob === job && job.status === 'cancelled') __tbClearTaskBgJob();
    }, 1200);
}

/**
 * [v9.17.0] PWA/Web 端：用户选择本地图片后回调
 * 与 Android 原生相册走相同的 uploadTaskBackgroundImage 流程
 */
async function onTaskBgFileSelected(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
        showAlert('请选择图片文件', '提示');
        event.target.value = '';
        return;
    }
    if (file.size > 10 * 1024 * 1024) {
        showAlert('图片不能超过 10MB', '提示');
        event.target.value = '';
        return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
        try {
            const rawDataUrl = e.target.result;
            // canvas 压缩到 512px（与 Android 端一致）
            const compressed = await compressImageToDataUrl(rawDataUrl, 512).catch(() => rawDataUrl);

            const taskId = currentEditingTask ? currentEditingTask.id : null;
            if (typeof isLoggedIn === 'function' && isLoggedIn()) {
                try {
                    const url = await uploadTaskBackgroundImage(taskId, compressed);
                    updateTaskBgPreview(url);
                } catch (uploadErr) {
                    console.error('[onTaskBgFileSelected] 上传失败:', uploadErr);
                    updateTaskBgPreview(compressed);
                    showToast('云端上传失败，已临时保存到本地', 3000);
                }
            } else {
                updateTaskBgPreview(compressed);
                showToast('未登录：背景图仅保存在本地', 3000);
            }

            // 自动打开背景图开关
            const bgToggle = document.getElementById('isTaskBgToggle');
            if (bgToggle && !bgToggle.checked) {
                bgToggle.checked = true;
                toggleTaskBgInput(true, { scroll: false });
            }
        } catch (err) {
            console.error('[onTaskBgFileSelected] 处理失败:', err);
            showAlert('处理图片失败：' + (err.message || '未知错误'), '错误');
        }
    };
    reader.onerror = () => showAlert('读取图片失败', '错误');
    reader.readAsDataURL(file);
    // 重置 file input（允许再次选择同一文件）
    event.target.value = '';
}

/**
 * [v9.17.0] canvas 压缩图片到最大边 N px，返回 jpeg dataURL
 */
function compressImageToDataUrl(dataUrl, maxSize) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            let { width, height } = img;
            if (width > maxSize || height > maxSize) {
                if (width > height) {
                    height = Math.round((height * maxSize) / width);
                    width = maxSize;
                } else {
                    width = Math.round((width * maxSize) / height);
                    height = maxSize;
                }
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) { resolve(dataUrl); return; }
            ctx.drawImage(img, 0, 0, width, height);
            try {
                resolve(canvas.toDataURL('image/jpeg', 0.85));
            } catch (e) {
                resolve(dataUrl);
            }
        };
        img.onerror = () => reject(new Error('图片解析失败'));
        img.src = dataUrl;
    });
}

function toggleHabitSettings(forceState) { 
    const isHabit = typeof forceState === 'boolean' ? forceState : document.getElementById('isHabitToggle').checked; 
    document.getElementById('habitSettingsGroup').classList.toggle('hidden', !isHabit); 
    document.getElementById('habitSettingsGroup').style.marginBottom = isHabit ? '24px' : '0';
    const fixedTimeLabel = document.getElementById('fixedTimeLabel'); 
    if(fixedTimeLabel) fixedTimeLabel.textContent = isHabit ? '基础奖励 *' : '获得时间 *'; 
    toggleRecurringReminderVisibility(); 
}
function toggleReminderSettings(forceState) { 
    const isReminder = typeof forceState === 'boolean' ? forceState : document.getElementById('isReminderToggle').checked; 
    document.getElementById('reminderSettingsGroup').classList.toggle('hidden', !isReminder); 
    toggleRecurringReminderVisibility(); 
}
function toggleRecurringReminderVisibility() {
    const container = document.getElementById('recurringReminderToggleContainer');
    const isHabit = document.getElementById('isHabitToggle').checked;
    const isReminder = document.getElementById('isReminderToggle').checked;
    const isAbsoluteMode = document.querySelector('#reminderModeSwitch .active').dataset.mode === 'absolute';
    
    const show = isHabit && isReminder && isAbsoluteMode;
    container.classList.toggle('hidden', !show);
    if (!show) {
        document.getElementById('isRecurringReminderToggle').checked = false;
    }
}

// [内联改造] 任务类型直接选择 + 说明弹窗
function selectTaskTypeInline(optionEl) {
    const value = optionEl.dataset.value;
    document.getElementById('taskType').value = value;
    syncTaskTypeInlineSelection(value);
    updateFormForTaskType();
}
function syncTaskTypeInlineSelection(value) {
    document.querySelectorAll('#taskTypeInline .task-type-option').forEach(opt => {
        const selected = opt.dataset.value === value;
        opt.classList.toggle('selected', selected);
        opt.setAttribute('aria-checked', selected ? 'true' : 'false');
    });
}
function showTaskTypeInfoModal() {
    showInfoModal('🧩 任务类型说明', `
<div style="text-align: left; font-size: 0.875rem; line-height: 1.75; color: var(--text-color);">
    <p style="font-size: 0.78rem; color: var(--text-color-light); margin-bottom: 12px;">
        任务类型只决定「怎么计时、怎么结算」；习惯与目标是叠加能力，不改变类型。
    </p>

    <p style="font-weight: 700; margin-bottom: 6px;">🟢 获得任务</p>
    <p style="margin-bottom: 4px;"><b>🎯 计次获得</b></p>
    <p style="color: var(--text-color-light); margin-bottom: 4px;">完成一次获得固定时间，适合喝水、刷牙、打电话等短动作。</p>
    <p style="font-size: 0.78rem; color: var(--text-color-light); margin-bottom: 12px;">没有单次目标；可开习惯，按周期完成次数打卡。</p>
    <p style="margin-bottom: 4px;"><b>⏱️ 计时获得</b></p>
    <p style="color: var(--text-color-light); margin-bottom: 4px;">按实际时长 × 倍率获得时间，适合学习、工作、运动等持续动作。</p>
    <p style="font-size: 0.78rem; color: var(--text-color-light); margin-bottom: 14px;">可开「设置目标」，达到目标再拿额外奖励；可开习惯；长按开始可设本次目标，但只影响进度/提示/闹钟，不影响奖励与习惯。</p>

    <p style="font-weight: 700; margin-bottom: 6px;">🔴 消费任务</p>
    <p style="margin-bottom: 4px;"><b>💳 计次消费</b></p>
    <p style="color: var(--text-color-light); margin-bottom: 4px;">兑换一次扣除固定时间，适合一杯奶茶、一集剧等按次消费。</p>
    <p style="font-size: 0.78rem; color: var(--text-color-light); margin-bottom: 12px;">可开习惯戒除，按配额控制周期次数。</p>
    <p style="margin-bottom: 4px;"><b>⏳ 计时消费</b></p>
    <p style="color: var(--text-color-light); margin-bottom: 4px;">按实际时长 × 倍率扣除时间，适合游戏、刷视频等持续消费。</p>
    <p style="font-size: 0.78rem; color: var(--text-color-light); margin-bottom: 14px;">可开习惯戒除，支持配额或动态倍率。</p>

    <p style="font-weight: 700; margin-bottom: 6px;">📌 怎么选</p>
    <p style="color: var(--text-color-light); margin-bottom: 2px;">一次动作、收益固定 → 计次获得</p>
    <p style="color: var(--text-color-light); margin-bottom: 2px;">持续投入、按时长结算 → 计时获得</p>
    <p style="color: var(--text-color-light); margin-bottom: 2px;">一次兑换、消耗固定 → 计次消费</p>
    <p style="color: var(--text-color-light); margin-bottom: 12px;">持续娱乐、按时长扣减 → 计时消费</p>

    <p style="font-size: 0.78rem; color: var(--text-color-light);">
        提示：修改任务类型会清空不适用的配置；「设置目标」只属于计时获得，习惯是独立能力。
    </p>
</div>
    `);
}

// [v6.5.0] 习惯周期滑块切换（替代下拉框）
function selectHabitPeriod(periodValue) {
    const periodInput = document.getElementById('habitPeriod');
    if (periodInput) periodInput.value = periodValue;
    document.querySelectorAll('.habit-period-switch button').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.period === periodValue);
    });
    

}

// [v7.24.0] 戒除模式选择
function selectQuotaMode(mode) {
    const input = document.getElementById('quotaMode');
    if (input) input.value = mode;
    document.querySelectorAll('#quotaModeGroup .habit-period-switch button').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.quotaMode === mode);
    });
    const desc = document.getElementById('quotaModeDesc');
    const taskType = document.getElementById('taskType')?.value;
    if (desc) {
        if (mode === 'quota') {
            desc.textContent = '额度内50%消耗，超出200%消耗';
        } else if (mode === 'dynamic') {
            if (taskType === 'continuous_redeem') {
                desc.textContent = '超出配额后，倍率随使用时长指数增长';
            } else {
                desc.textContent = '动态倍率仅适用于计时消费任务';
            }
        } else {
            desc.textContent = '不使用额度机制，按原始倍率消耗';
        }
    }
    // 动态倍率仅限计时消费，按次消费强制回退到额度模式
    if (mode === 'dynamic' && taskType === 'instant_redeem') {
        selectQuotaMode('quota');
        return;
    }
}

// [v7.24.1] 解析 yyyy-mm-dd 为本地零点时间
function parseLocalDateKey(dateKey) {
    if (!dateKey || typeof dateKey !== 'string') return null;
    const parts = dateKey.split('-').map(Number);
    if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return null;
    return new Date(parts[0], parts[1] - 1, parts[2]);
}

// [v7.24.1] 交易是否属于某个习惯周期（支持 autoDetectData.originalDate 对齐）
function isTransactionInHabitPeriod(transaction, periodStart, periodEnd) {
    if (!transaction || !periodStart || !periodEnd) return false;

    const startMs = periodStart.getTime();
    const endMs = periodEnd.getTime();
    const txMs = new Date(transaction.timestamp).getTime();
    if (txMs >= startMs && txMs < endMs) return true;

    const originalDate = transaction.autoDetectData?.originalDate;
    if (transaction.isAutoDetected && originalDate) {
        const originalDateStart = parseLocalDateKey(originalDate);
        if (originalDateStart) {
            const originalMs = originalDateStart.getTime();
            if (originalMs >= startMs && originalMs < endMs) return true;
        }
    }
    return false;
}

// [v7.24.1] 提取交易对应的“原始使用秒数”（不含倍率与惩罚）
function getRawUsageSecondsFromTransaction(transaction) {
    if (!transaction) return 0;
    if (typeof transaction.rawSeconds === 'number' && transaction.rawSeconds > 0) {
        return transaction.rawSeconds;
    }

    const ad = transaction.autoDetectData;
    if (ad) {
        if (typeof ad.makeupSecondsRaw === 'number' && ad.makeupSecondsRaw > 0) return ad.makeupSecondsRaw;
        if (typeof ad.correctionSecondsRaw === 'number' && ad.correctionSecondsRaw > 0) return ad.correctionSecondsRaw;
        if (typeof ad.makeupMinutes === 'number' && ad.makeupMinutes > 0) return ad.makeupMinutes * 60;
        if (typeof ad.correctionMinutes === 'number' && ad.correctionMinutes > 0) return ad.correctionMinutes * 60;
        if (typeof ad.actualMinutes === 'number' && ad.actualMinutes > 0) return ad.actualMinutes * 60;
    }

    const parsed = parseTimeFromDescription(transaction.description);
    if (typeof parsed === 'number' && parsed > 0) return parsed;

    return Math.max(0, Math.round(Math.abs(transaction.amount || 0)));
}

// [v7.24.1] 由原始时长估算按次消费次数（用于自动修正回冲）
function estimateUsageCountFromSeconds(task, rawSeconds) {
    const baseCost = Math.max(1, Math.round(task?.consumeTime || 60));
    const safeSeconds = Math.max(0, Math.round(rawSeconds || 0));
    return Math.max(1, Math.round(safeSeconds / baseCost));
}

// [v7.24.1] 获取任务在指定周期的净使用量（秒/次数，已回冲自动修正）
function getQuotaPeriodUsage(task, referenceDate = new Date()) {
    if (!task?.isHabit || !task?.habitDetails) return 0;

    const { periodStart, periodEnd } = getHabitPeriodInfo(task, transactions, referenceDate);
    const periodTxs = transactions.filter(t => {
        if (t.taskId !== task.id) return false;
        if (t.undone) return false;
        return isTransactionInHabitPeriod(t, periodStart, periodEnd);
    });

    const spendTxs = periodTxs.filter(t => (t.type || (t.amount > 0 ? 'earn' : 'spend')) === 'spend');
    const correctionTxs = periodTxs.filter(t =>
        t.isAutoDetected &&
        t.autoDetectType === 'correction' &&
        (t.type || (t.amount > 0 ? 'earn' : 'spend')) === 'earn'
    );

    if (task.type === 'continuous_redeem') {
        const spentSeconds = spendTxs.reduce((sum, t) => sum + getRawUsageSecondsFromTransaction(t), 0);
        const correctionSeconds = correctionTxs.reduce((sum, t) => sum + getRawUsageSecondsFromTransaction(t), 0);
        return Math.max(0, spentSeconds - correctionSeconds);
    }

    const spentCount = spendTxs.length;
    const correctionCount = correctionTxs.reduce((sum, t) => {
        const rawCount = t.autoDetectData?.correctionCount;
        if (typeof rawCount === 'number' && rawCount > 0) {
            return sum + Math.max(1, Math.round(rawCount));
        }
        return sum + estimateUsageCountFromSeconds(task, getRawUsageSecondsFromTransaction(t));
    }, 0);
    return Math.max(0, spentCount - correctionCount);
}

// [v7.24.0] 模式A - 戒除额度模式计算（计时消费任务）
// quotaSeconds: 周期额度（秒），usedSeconds: 已用（秒），rawSeconds: 本次原始时长（秒），multiplier: 任务倍率
// 返回: 最终扣除的秒数
function calculateQuotaSpendTimed(quotaSeconds, usedSeconds, rawSeconds, multiplier) {
    const remaining = Math.max(0, quotaSeconds - usedSeconds);
    if (rawSeconds <= remaining) {
        // 全部在额度内：50%
        return Math.floor(rawSeconds * multiplier * 0.5);
    } else {
        // 分段：额度内50% + 超出200%
        const withinQuota = remaining;
        const overQuota = rawSeconds - remaining;
        return Math.floor(withinQuota * multiplier * 0.5 + overQuota * multiplier * 2.0);
    }
}

// [v7.24.0] 模式A - 戒除额度模式计算（按次消费任务）
// quotaCount: 周期额度（次），usedCount: 已用（次），baseCost: 单次消耗秒数
// 返回: 最终扣除的秒数
function calculateQuotaSpendInstant(quotaCount, usedCount, baseCost) {
    if (usedCount < quotaCount) {
        // 在额度内：50%
        return Math.floor(baseCost * 0.5);
    } else {
        // 超出额度：200%
        return Math.floor(baseCost * 2.0);
    }
}

// [v7.24.0] 模式B - 动态倍率计算（仅计时消费任务）
// 动态倍率 = (累计使用时长 / 额度)²
// 使用积分确保连续性：∫[a,b] (x/Q)² dx = (b³-a³)/(3Q²)
// 最终消耗 = multiplier × ∫[usedSeconds, usedSeconds+rawSeconds] (x/Q)² dx
function calculateDynamicMultiplierSpend(quotaSeconds, usedSeconds, rawSeconds, multiplier) {
    if (quotaSeconds <= 0) return Math.floor(rawSeconds * multiplier); // 无额度退化为原始
    const Q = quotaSeconds;
    const a = usedSeconds;
    const b = usedSeconds + rawSeconds;
    // ∫[a,b] (x/Q)² dx = (b³ - a³) / (3 × Q²)
    const integral = (Math.pow(b, 3) - Math.pow(a, 3)) / (3 * Math.pow(Q, 2));
    // 设定最低消耗：即使积分值很小，至少以 10% 基础倍率计费
    const minSpend = rawSeconds * multiplier * 0.1;
    return Math.max(Math.floor(multiplier * integral), Math.floor(minSpend));
}


// [v5.2.1] 开启关联应用时申请使用情况访问权限
async function toggleAppLauncherSettings(forceState) {
    const toggle = document.getElementById('isAppLauncherToggle');
    const isOn = typeof forceState === 'boolean' ? forceState : toggle.checked;
    const group = document.getElementById('appLauncherSettingsGroup');
    
    // 仅在用户手动开启时检查权限（forceState 为布尔值时是程序调用，跳过权限检查）
    if (isOn && typeof forceState !== 'boolean') {
        // 检查权限
        if (typeof Android !== 'undefined' && Android.hasUsageStatsPermission) {
            if (!Android.hasUsageStatsPermission()) {
                // 显示权限引导
                const confirmed = await showConfirm(
                    '关联应用功能需要"使用情况访问权限"来检测应用使用状态。\n\n' +
                    '点击"确定"后，请在列表中找到"时间银行"并开启权限，然后返回应用。',
                    '需要权限'
                );
                
                if (confirmed) {
                    Android.openUsageAccessSettings();
                }
                toggle.checked = false;
                return;
            }
        }

    }
    
    if (group) group.classList.toggle('hidden', !isOn);

    // [v9.17.2] 按平台切换关联应用输入方式
    //   - Android：保持包名输入（走原生 launchApp）
    //   - PWA：显示 URL Scheme 输入（走 location.href）
    const isAndroid = typeof Android !== 'undefined';
    const packageField = document.querySelector('#appLauncherSettingsGroup #taskAppPackage')?.parentElement?.parentElement; // .form-group
    const schemeField = document.getElementById('appSchemeField');
    if (isAndroid) {
        if (schemeField) schemeField.style.display = 'none';
    } else {
        if (packageField) packageField.style.display = 'none';
        if (schemeField) schemeField.style.display = isOn ? '' : 'none';
    }
}

// [v5.3.0] 开启自动检测补录时，自动开启屏幕时间管理
// [v5.5.2] 增强权限检查，无论屏幕时间管理是否开启都要检查权限
async function toggleAutoDetect() {
    const toggle = document.getElementById('isAutoDetectToggle');
    if (toggle.checked) {
        // [v5.5.2] 首先检查权限（无论屏幕时间管理是否开启）
        if (typeof Android !== 'undefined' && Android.hasUsageStatsPermission) {
            if (!Android.hasUsageStatsPermission()) {
                // 未授权：显示引导并跳转授权页面
                const confirmed = await showConfirm(
                    '自动检测补录功能需要"使用情况访问权限"来检测应用使用时长。\n\n' +
                    '点击"确定"后，请在列表中找到"时间银行"并开启权限，然后返回应用。',
                    '需要权限'
                );
                
                if (confirmed && typeof Android !== 'undefined' && Android.openUsageAccessSettings) {
                    Android.openUsageAccessSettings();
                }
                toggle.checked = false;
                return;
            }
        }
        
        // 检查屏幕时间管理是否已开启
        if (!screenTimeSettings.enabled) {
            const confirmed = await showConfirm(
                '自动检测补录功能需要开启"屏幕时间管理"。\n\n是否立即开启？',
                '需要开启屏幕时间管理'
            );
            
            if (confirmed) {
                // 开启屏幕时间管理
                screenTimeSettings.enabled = true;
                if (!screenTimeSettings.enabledDate) {
                    screenTimeSettings.enabledDate = getLocalDateString(new Date());
                }
                if (!screenTimeSettings.settledDates) {
                    screenTimeSettings.settledDates = {};
                }
                saveScreenTimeSettings();
                updateScreenTimeCardVisibility();
                // 更新设置页面的开关状态（如果存在）
                const screenTimeToggle = document.getElementById('screenTimeToggle');
                if (screenTimeToggle) {
                    screenTimeToggle.checked = true;
                    document.getElementById('screenTimeSettings').classList.remove('hidden');
                    document.getElementById('screenTimeStatus').textContent = '已启用';
                }
                showToast('已开启屏幕时间管理');
            } else {
                toggle.checked = false;
            }
        }
    }
}

function switchReminderMode(mode) { 
    document.getElementById('reminderAbsoluteMode').classList.toggle('hidden', mode !== 'absolute'); 
    document.getElementById('reminderRelativeMode').classList.toggle('hidden', mode !== 'relative'); 
    document.querySelectorAll('#reminderModeSwitch button').forEach(btn => { btn.classList.toggle('active', btn.dataset.mode === mode); }); 
    toggleRecurringReminderVisibility(); 
}
// [v6.4.0] 自定义下拉菜单控制函数
function toggleDropdown(dropdownId) {
    const dropdown = document.getElementById(dropdownId);
    const isShowing = dropdown.classList.contains('show');
    // 先关闭所有其他下拉菜单
    document.querySelectorAll('.dropdown-menu.show').forEach(d => d.classList.remove('show'));
    // 切换当前下拉菜单
    if (!isShowing) {
        dropdown.classList.add('show');
    }
}

function selectDropdownItem(item, hiddenInputId, triggerId, dropdownId) {
    const value = item.dataset.value;
    const text = item.textContent;
    // 更新隐藏字段
    document.getElementById(hiddenInputId).value = value;
    // 更新触发器显示文本
    document.getElementById(triggerId).textContent = text;
    // 更新选中状态
    item.closest('.dropdown-menu').querySelectorAll('.dropdown-menu-item').forEach(i => i.classList.remove('selected'));
    item.classList.add('selected');
    // 关闭下拉菜单
    document.getElementById(dropdownId).classList.remove('show');
}

// 点击外部关闭下拉菜单
document.addEventListener('click', function(e) {
    if (!e.target.closest('.custom-select-wrapper')) {
        document.querySelectorAll('.dropdown-menu.show').forEach(d => d.classList.remove('show'));
    }
});

// [v4.8.2] 重写：单位改为"分"，支持递增上限设定
function addHabitRewardRule(rule = null) {
    const container = document.getElementById('habitRewardsContainer');
    const card = document.createElement('div');
    card.className = 'habit-reward-card';
    
    // [v6.4.0] 确保 type 始终有有效值
    const type = (rule && rule.type && (rule.type === 'fixed' || rule.type === 'incremental')) ? rule.type : 'fixed';
    const start = rule ? rule.start : 1;
    // [v4.8.2] 数据转换：如果是旧数据(秒)，显示时转为分。这里假设传入的rule.value已经是秒，需转分。
    // 新建时 rule 为 null，value 为 ''。
    let displayValue = '';
    if (rule && rule.value) displayValue = parseFloat((rule.value / 60).toFixed(2));
    
    // 上限处理
    const limit = (rule && rule.limit) ? parseFloat((rule.limit / 60).toFixed(2)) : '';
    const hasLimit = !!limit;
    
    card.innerHTML = `
        <div style="margin-bottom: 10px;">
            <label class="form-label-small">奖励模式</label>
            <div class="mode-switch reward-type-switch" style="margin-top: 4px;">
                <button type="button" class="${type === 'fixed' ? 'active' : ''}" data-value="fixed" onclick="switchRewardType(this)">固定奖励</button>
                <button type="button" class="${type === 'incremental' ? 'active' : ''}" data-value="incremental" onclick="switchRewardType(this)">递增奖励</button>
            </div>
            <input type="hidden" class="reward-type" value="${type}">
        </div>
        <div class="reward-grid-row">
            <div>
                <label class="form-label-small">🚪 生效门槛</label>
                <div class="input-with-suffix">
                    <input type="number" class="form-input reward-start" value="${start}" min="1" oninput="updateRewardCardDesc(this)">
                    <span class="input-suffix-text">期</span>
                </div>
            </div>
            <div>
                <label class="form-label-small">⭐ 奖励时长</label>
                <div class="input-with-suffix">
                    <input type="number" class="form-input reward-value" placeholder="0" value="${displayValue}" oninput="updateRewardCardDesc(this)">
                    <span class="input-suffix-text">分钟</span>
                </div>
            </div>
        </div>
        <div class="reward-limit-container ${type === 'fixed' ? 'hidden' : ''}" style="margin-top: 8px; background: rgba(0,0,0,0.03); padding: 8px; border-radius: 4px;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
                <label class="form-label-small" style="margin:0;">📈 设定递增上限</label>
                <label class="switch">
                    <input type="checkbox" class="reward-limit-toggle" ${hasLimit ? 'checked' : ''} onchange="toggleRewardLimitInput(this)">
                    <span class="slider"></span>
                </label>
            </div>
            <div class="limit-input-wrapper ${hasLimit ? '' : 'hidden'}">
                <div class="input-with-suffix">
                    <input type="number" class="form-input reward-limit-value" placeholder="封顶时长" value="${limit}">
                    <span class="input-suffix-text">分钟</span>
                </div>
            </div>
        </div>
        <div class="reward-card-footer">
            <span class="reward-desc-text"></span>
            <button type="button" class="btn-text-danger" onclick="this.closest('.habit-reward-card').remove()">
                删除
            </button>
        </div>
    `;
    
    container.appendChild(card);
    
    // 初始化描述文本
    updateRewardCardDesc(card.querySelector('.reward-type'));
}

// [v6.4.0] 奖励模式滑块切换
function switchRewardType(btn) {
    const card = btn.closest('.habit-reward-card');
    const switchContainer = btn.closest('.reward-type-switch');
    const hiddenInput = card.querySelector('input.reward-type');
    const value = btn.dataset.value;
    
    // 更新按钮状态
    switchContainer.querySelectorAll('button').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    
    // 更新隐藏字段值
    hiddenInput.value = value;
    
    // 控制上限容器显示
    const limitContainer = card.querySelector('.reward-limit-container');
    if (value === 'incremental') {
        limitContainer.classList.remove('hidden');
    } else {
        limitContainer.classList.add('hidden');
    }
    
    // 更新描述
    updateRewardCardDesc(hiddenInput);
}

// [v4.8.2] 新增辅助函数：控制上限输入框显示（兼容旧调用）
function toggleRewardLimit(element) {
    const card = element.closest('.habit-reward-card');
    const limitContainer = card.querySelector('.reward-limit-container');
    const type = card.querySelector('.reward-type').value;
    if (type === 'incremental') {
        limitContainer.classList.remove('hidden');
    } else {
        limitContainer.classList.add('hidden');
    }
    updateRewardCardDesc(element);
}

function toggleRewardLimitInput(checkbox) {
    const wrapper = checkbox.closest('.reward-limit-container').querySelector('.limit-input-wrapper');
    if (checkbox.checked) wrapper.classList.remove('hidden');
    else wrapper.classList.add('hidden');
}

// [v4.8.2] 重写：单位改为"分"
function updateRewardCardDesc(element) {
    const card = element.closest('.habit-reward-card');
    if (!card) return;
    const type = card.querySelector('.reward-type').value;
    const start = card.querySelector('.reward-start').value || 'N';
    const value = card.querySelector('.reward-value').value || 'X';
    const descEl = card.querySelector('.reward-desc-text');
    
    if (type === 'fixed') {
        descEl.textContent = `第 ${start} 期起获得 ${value} 分钟`;
    } else {
        descEl.textContent = `第 ${start} 期起获得 期数 × ${value} 分钟`;
    }
}
function setTimePreset(fieldId, seconds) { const el = document.getElementById(fieldId); if (el) el.value = seconds; if (typeof __taskTimePaint === 'function') __taskTimePaint(); }
function setMultiplierPreset(value) { document.getElementById('multiplier').value = value; }

// [v3.18.0] Updated saveTask to include targetCountInPeriod
async function saveTask(event) {
    event.preventDefault();
    clearFormErrors();
    let shouldRemindFloatingPermission = false;
    
    const formData = {
        name: document.getElementById('taskName').value.trim(),
        category: document.getElementById('taskCategory').value.trim(),
        type: document.getElementById('taskType').value,
        isHabit: document.getElementById('isHabitToggle').checked,
        enableFloatingTimer: document.getElementById('isFloatingTimerToggle').checked,
        note: (document.getElementById('taskNote')?.value || '').trim(),
        // [v9.14.0] 任务卡片背景图 URL
        backgroundImage: (document.getElementById('taskBackgroundImage')?.value || '').trim() || null,
    };

    const enableAppLaunch = document.getElementById('isAppLauncherToggle')?.checked || false;
    const appInputRaw = (document.getElementById('taskAppPackage')?.value || '').trim();
    // [v9.17.2] PWA 端的 URL Scheme 字段
    const schemeRaw = (document.getElementById('taskAppScheme')?.value || '').trim();
    if (enableAppLaunch && appInputRaw) {
        // [v5.2.0] 使用新的 resolveAppPackage 支持动态应用列表
        formData.appPackage = resolveAppPackage(appInputRaw);
        // [v5.3.0] 自动检测补录开关
        formData.autoDetect = document.getElementById('isAutoDetectToggle')?.checked || false;
    } else {
        formData.appPackage = null;
        formData.autoDetect = false;
    }
    // [v9.17.2] appScheme 仅在 PWA 有效；保存即生效（即使未填包名），便于无原生安装的应用也能拉起
    formData.appScheme = schemeRaw || null;

    // [v9.44.1] 同一任务的背景图还在生成时，避免保存出"没有背景图"的半成品
    const __bgToggleOn = document.getElementById('isTaskBgToggle')?.checked;
    if (__bgToggleOn && typeof __tbTaskBgJobTargetsForm === 'function' && __tbTaskBgJobTargetsForm(formData)) {
        showToast('背景图生成中，请稍候或先取消', 2000);
        return;
    }

    let hasError = !formData.name || !formData.category || !formData.type;
    if (!formData.name) showFieldError('taskName', '请输入任务名称');
    if (!formData.category) showFieldError('taskCategory', '请输入任务分类');
    if (!formData.type) showFieldError('taskType', '请选择任务类型');
    
    // [v4.8.2] parseAndValidate允许浮点数，用于分钟单位
    const parseAndValidate = (id, fieldName, isFloat = false) => { const input = document.getElementById(id); const value = isFloat ? parseFloat(input.value) : parseInt(input.value); if (isNaN(value) || value <= 0) { showFieldError(id, `请输入有效的${fieldName}`); hasError = true; } return value; };
    const parseAndValidateOptional = (id, fieldName, isFloat = false) => { const input = document.getElementById(id); if (!input.value) return 0; const value = isFloat ? parseFloat(input.value) : parseInt(input.value); if (isNaN(value) || value < 0) { showFieldError(id, `请输入有效的${fieldName}`); hasError = true; } return value; }
    const getMultiplierOrDefault = () => { const input = document.getElementById('multiplier'); if (!input) return 1; const value = parseFloat(input.value); if (isNaN(value) || value <= 0) { return 1; } return value; };
    
    // [v4.8.2] 保存时将分钟乘以60转换为秒
    // [v9.44.0] 目标统一存 goal 对象；非计时获得一律清空
    formData.goal = null;
    switch (formData.type) {
        case 'reward':
            formData.fixedTime = Math.round(parseAndValidate('fixedTime', '获得时间', true) * 60);
            break;
        case 'instant_redeem':
            formData.consumeTime = Math.round(parseAndValidate('consumeTime', '消费时间', true) * 60);
            break;
        case 'continuous':
            formData.multiplier = getMultiplierOrDefault();
            if (document.getElementById('isGoalToggle')?.checked) {
                formData.goal = {
                    value: Math.round(parseAndValidate('targetTime', '目标时长', true) * 60),
                    bonus: Math.round(parseAndValidateOptional('bonusReward', '额外奖励', true) * 60)
                };
            }
            break;
        case 'continuous_redeem':
            formData.multiplier = getMultiplierOrDefault();
            break;
    }
    // [v9.45.0] 时限：仅获得类任务保存 deadline；消费类不保存（老任务无此字段 → 默认关闭）
    if (formData.type === 'reward' || formData.type === 'continuous') {
        formData.deadline = {
            enabled: !!document.getElementById('isDeadlineToggle')?.checked,
            time: tbDeadlineReadFormTime()
        };
    } else {
        formData.deadline = null;
    }
    
    if (formData.isHabit) {
        // [v3.18.0] New field: targetCountInPeriod
        const targetCountInPeriod = parseInt(document.getElementById('targetCountInPeriod').value);
        const dailyLimit = parseInt(document.getElementById('habitDailyLimit').value);
        
        // [v3.18.0] Validation
        if (isNaN(targetCountInPeriod) || targetCountInPeriod < 1) {
            // [v4.0.2] Fix: Use correct ID for error
            showFieldError('targetCountInPeriod', '周期目标次数必须大于等于1');
            hasError = true;
        }
        
        formData.habitDetails = { 
            period: document.getElementById('habitPeriod').value, 
            // [v3.18.0] Save new field
            targetCountInPeriod: isNaN(targetCountInPeriod) || targetCountInPeriod < 1 ? 1 : targetCountInPeriod,
            dailyLimit: isNaN(dailyLimit) || dailyLimit < 1 ? null : dailyLimit, // [v7.1.0] null = 无限制
            // [v4.9.0] Mark habit type: 'positive' for earning tasks, 'abstinence' for spending tasks
            type: ['instant_redeem', 'continuous_redeem'].includes(formData.type) ? 'abstinence' : 'positive',
            // [v7.24.0] 习惯戒除配额模式
            quotaMode: ['instant_redeem', 'continuous_redeem'].includes(formData.type) ? (document.getElementById('quotaMode')?.value || 'none') : undefined,
            // [v4.9.0] Initialize lastSettledDate to prevent duplicate reward settlement
            lastSettledDate: currentEditingTask?.habitDetails?.lastSettledDate || null,
            rewards: [] 
        };
        
        // [v7.24.0] 保留已有的 planDuration（向后兼容），不再从表单读取
        if (['instant_redeem', 'continuous_redeem'].includes(formData.type) && currentEditingTask?.habitDetails?.planDuration) {
            formData.habitDetails.planDuration = currentEditingTask.habitDetails.planDuration;
            formData.habitDetails.planStartDate = currentEditingTask.habitDetails.planStartDate;
        }
        // [v4.8.2] 习惯奖励：将分钟乘以60转换为秒，支持上限设定
        document.querySelectorAll('.habit-reward-card').forEach(ruleEl => { 
            const type = ruleEl.querySelector('.reward-type').value; 
            const start = parseInt(ruleEl.querySelector('.reward-start').value); 
            const valueInMinutes = parseFloat(ruleEl.querySelector('.reward-value').value); 
            const value = Math.round(valueInMinutes * 60); 
            
            // 处理上限
            let limit = null;
            if (type === 'incremental') {
                const limitToggle = ruleEl.querySelector('.reward-limit-toggle');
                if (limitToggle && limitToggle.checked) {
                    const limitInput = ruleEl.querySelector('.reward-limit-value');
                    if (limitInput && limitInput.value) {
                        limit = Math.round(parseFloat(limitInput.value) * 60);
                    }
                }
            }
            
            if (!isNaN(start) && start > 0 && !isNaN(value) && value > 0) { 
                const rule = { type, start, value };
                if (limit !== null) rule.limit = limit;
                formData.habitDetails.rewards.push(rule); 
            } else { 
                showAlert('习惯奖励规则填写不完整或无效'); 
                hasError = true; 
            } 
        });
    }

    if (document.getElementById('isReminderToggle').checked) {
        const mode = document.querySelector('#reminderModeSwitch .active').dataset.mode;
        let timeValue;
        let isRecurring = false; 
        
        if (mode === 'absolute') {
            timeValue = document.getElementById('reminderDateTime').value;
            if (!timeValue || new Date(timeValue) <= new Date()) {
                showAlert('提醒时间必须是未来的一个时间点'); hasError = true;
            }
            isRecurring = document.getElementById('isRecurringReminderToggle').checked; 
        } else { // relative
            const hours = parseInt(document.getElementById('reminderHours').value || '0');
            const minutes = parseInt(document.getElementById('reminderMinutes').value || '0');
            timeValue = (hours * 3600) + (minutes * 60);
            if (timeValue <= 0) {
                showAlert('倒计时时长必须大于0'); hasError = true;
            }
        }
        if (!hasError) {
            formData.reminderDetails = {
                mode: mode,
                time: mode === 'absolute' ? timeValue : timeValue,
                isRecurring: isRecurring, 
                creationTimestamp: mode === 'relative' ? Date.now() : null,
                status: 'pending'
            };
        }
    } else {
        formData.reminderDetails = null;
    }

    if (hasError) return;
    
    let colorToSet = currentSelectedColor; if (currentEditingTask) { const oldCategory = currentEditingTask.category; if (oldCategory !== formData.category) { if (categoryColors.has(formData.category)) { colorToSet = categoryColors.get(formData.category); } else if (!colorToSet) { colorToSet = getRandomAvailableColor(formData.type); } const oldCategoryInUse = tasks.some(t => t.id !== currentEditingTask.id && t.category === oldCategory); if (!oldCategoryInUse) categoryColors.delete(oldCategory); } } else { if (categoryColors.has(formData.category)) { colorToSet = categoryColors.get(formData.category); } else if (!colorToSet) { colorToSet = getRandomAvailableColor(formData.type); } }
    categoryColors.set(formData.category, colorToSet); 
    
    if (currentEditingTask) { 
        // 保存旧名称以便在需要时更新历史记录
        const _oldTaskName = currentEditingTask.name;
        const renameChanged = formData.name && formData.name !== _oldTaskName;

        if (renameChanged) {
            const doMerge = await showConfirm('检测到任务名称变更。点击【确定】将同步修改所有历史记录；点击【取消】将放弃保存并返回。', '任务名称变更');
            if (!doMerge) {
                // 取消：不保存，保持在编辑界面
                return;
            }
        }

        if (currentEditingTask.isHabit && !formData.isHabit) delete currentEditingTask.habitDetails; 
        else if (!currentEditingTask.isHabit && formData.isHabit) { 
            formData.habitDetails.streak = 0; 
            formData.habitDetails.lastCompletionDate = null;
        } else if (currentEditingTask.isHabit && formData.isHabit) {
            // [v7.39.0] Habit System 3.0: 检测习惯设置变更（period / targetCountInPeriod）
            const oldHabit = currentEditingTask.habitDetails;
            const newHabit = formData.habitDetails;
            const periodChanged = oldHabit?.period !== newHabit?.period;
            const targetChanged = oldHabit?.targetCountInPeriod !== newHabit?.targetCountInPeriod;

            if (periodChanged) {
                // 周期变更：重置状态，由 rebuildHabitStreak 按新周期标准重算
                formData.habitDetails.streak = 0;
                formData.habitDetails.lastSettledDate = null;
                formData.habitDetails.lastCompletionDate = null;
                console.log(`[saveTask] Period changed from ${oldHabit.period} to ${newHabit.period}, will rebuild streak`);
            } else {
                // 沿用旧 streak，rebuildHabitStreak 会按新标准重算
                formData.habitDetails.streak = oldHabit.streak || 0;
                formData.habitDetails.lastCompletionDate = oldHabit.lastCompletionDate || null;
            }
            // [v7.39.0] 标记需要 rebuild（异步执行，不阻塞保存流程）
            formData._needsHabitRebuild = periodChanged || targetChanged;
        } 
        
        // [v5.9.0] Phase 4: 记录变更前后的差异
        const changes = {};
        Object.keys(formData).forEach(key => {
            if (JSON.stringify(currentEditingTask[key]) !== JSON.stringify(formData[key])) {
                changes[key] = { from: currentEditingTask[key], to: formData[key] };
            }
        });
        
        Object.assign(currentEditingTask, formData); 

        // 如果任务名称发生变化且已确认，遍历历史记录同步名称
        if (renameChanged) {
            try {
                transactions.forEach(tx => {
                    if (tx.taskId === currentEditingTask.id) {
                        tx.taskName = formData.name;
                        if (tx.description && typeof tx.description === 'string') {
                            tx.description = tx.description.split(_oldTaskName).join(formData.name);
                        }
                    }
                });
            } catch (e) {
                console.error('Rename merge failed', e);
            }
            // [v7.26.2] 批量同步 taskName 到云端，防止 Watch 重新覆盖旧名称
            if (isLoggedIn()) {
                DAL.renameTransactionTaskName(currentEditingTask.id, formData.name).catch(e =>
                    console.error('[rename] 云端 taskName 同步失败:', e.message)
                );
            }
        }
        
        // [v7.1.4] 旁听记录任务更新事件
        logEvent(EVENT_TYPES.TASK_UPDATED, {
            taskId: currentEditingTask.id,
            taskName: currentEditingTask.name,
            changes: changes,
            renamed: renameChanged ? { from: _oldTaskName, to: formData.name } : null
        });
    } else { 
        const newTask = { id: generateId(), ...formData, completionCount: 0, lastUsed: 0 }; 
        if (newTask.isHabit) { 
            newTask.habitDetails.streak = 0; 
            newTask.habitDetails.lastCompletionDate = null; 
        } 
        
        // [v7.1.4] 传统模式创建任务
        tasks.push(newTask);
        
        // [v5.8.1] 旁听记录任务创建事件
        logEvent(EVENT_TYPES.TASK_CREATED, {
            taskId: newTask.id,
            task: newTask
        });
        
        if (newTask.enableFloatingTimer && !notificationSettings.floatingTimerPermissionPrompted && window.Android && window.Android.startFloatingTimer) {
            notificationSettings.floatingTimerPermissionPrompted = true;
            shouldRemindFloatingPermission = true;
        }
        maybeCleanupDemoDataOnFirstUse();
        
        // [v7.1.1] 新任务同步到云端
        if (isLoggedIn()) {
            DAL.saveTask(newTask).catch(err => {
                console.error('[saveTask] 新任务云端同步失败:', err.message);
                // [v8.2.7] 弱网提示：任务已保存本地，云端将在网络恢复后自动重试
                showToast(`任务已保存到本地，云端同步失败（${err.message}），将在网络恢复后自动重试`, 4000);
            });
        }
    }
    
    // [v7.1.1] 编辑任务同步到云端
    if (currentEditingTask && isLoggedIn()) {
        DAL.saveTask(currentEditingTask).catch(err => {
            console.error('[saveTask] 任务编辑云端同步失败:', err.message);
            // [v8.2.7] 弱网提示：编辑已保存本地，云端将在网络恢复后自动重试
            showToast(`编辑已保存到本地，云端同步失败（${err.message}），将在网络恢复后自动重试`, 4000);
        });
    }
    
    saveLocalCache(); updateAllUI(); hideTaskModal();

    // [v7.39.0] Habit System 3.0: 如果习惯设置变更，异步触发 streak 重算
    if (formData._needsHabitRebuild && currentEditingTask && currentEditingTask.isHabit) {
        setTimeout(() => {
            const task = tasks.find(t => t.id === currentEditingTask.id);
            if (task && typeof rebuildHabitStreak === 'function') {
                rebuildHabitStreak(task);
            }
        }, 100);
    }

    if (shouldRemindFloatingPermission) {
        showAlert('首次使用悬浮窗计时器需要系统悬浮窗权限，请在系统设置中为本应用开启悬浮窗/画中画权限后再试。');
    }
}

// [v4.8.5 Fix] 全周期戒除习惯结算核心函数 (修复奖励发放逻辑)
// [v7.8.0] 返回结算结果用于启动报告
function checkAbstinenceHabits() {
    // [v7.29.2] 防护：云端数据未加载完成时跳过，避免在旧/空数据上误判并锁定已结算周期
    // [v7.30.1] 增强：同时检查写入门禁状态，防止在门禁激活时误结算
    if (!hasCompletedFirstCloudSync && isLoggedIn()) {
        console.warn('[checkAbstinenceHabits] 云端数据未就绪，跳过本次检查');
        return [];
    }
    
    // [v7.30.1] 防止频繁调用：增加执行间隔控制（5 分钟内只运行一次）
    const LAST_AUTODETECT_KEY = 'tb_lastAbstinenceCheck';
    const lastCheck = parseInt(localStorage.getItem(LAST_AUTODETECT_KEY) || '0');
    const now = Date.now();
    if (now - lastCheck < 5 * 60 * 1000) {
        console.log('[checkAbstinenceHabits] 5 分钟内已运行过，跳过预补录');
        return [];
    }
    localStorage.setItem(LAST_AUTODETECT_KEY, now);
    
    const nowDate = new Date();
    let hasUpdates = false; // 标记是否有数据变更
    const abstinenceResults = []; // [v7.8.0] 收集结算结果
    
    // [v7.2.3] 预处理：为所有戒除类习惯任务先运行自动补录
    // 确保在判定成功/失败之前，所有自动补录记录已创建
    const abstinenceTasks = tasks.filter(t => 
        t.isHabit && t.habitDetails && t.habitDetails.type === 'abstinence' &&
        t.appPackage && t.autoDetect
    );
    if (abstinenceTasks.length > 0 && typeof Android !== 'undefined' && Android.getAppScreenTimeForDate) {
        console.log('[checkAbstinenceHabits] Pre-running auto-detect for', abstinenceTasks.length, 'tasks');
        // 生成需要检查的日期列表（最近7天）
        const datesToCheck = [];
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        for (let i = 1; i <= 7; i++) {
            const d = new Date(today);
            d.setDate(d.getDate() - i);
            datesToCheck.push(getLocalDateString(d));
        }
        
        let totalMakeups = 0;
        abstinenceTasks.forEach(task => {
            const results = runSilentAutoDetectForTask(task, datesToCheck);
            totalMakeups += results.length;
        });
        if (totalMakeups > 0) {
            console.log('[checkAbstinenceHabits] Auto-detect completed, created', totalMakeups, 'records');
            // 补录已在 runSilentAutoDetectForTask 中更新了 transactions，无需额外操作
        }
    }

    const getPreviousPeriodEnd = (baseDate, period) => {
        // [v9.0.10 完善] 入口守卫：无效输入直接返回 null，不抛 TypeError
        const normDate = __normalizeDate(baseDate, 'getPreviousPeriodEnd');
        if (!normDate) return null;
        if (period === 'daily') {
            const yest = new Date(normDate);
            yest.setDate(yest.getDate() - 1);
            return yest;
        } else if (period === 'weekly') {
            const day = normDate.getDay();
            const diffToLastSun = day === 0 ? 7 : day;
            const lastSun = new Date(normDate);
            lastSun.setDate(normDate.getDate() - diffToLastSun);
            lastSun.setHours(23, 59, 59, 999);
            return lastSun;
        } else if (period === 'monthly') {
            const firstOfThis = new Date(normDate.getFullYear(), normDate.getMonth(), 1);
            return new Date(firstOfThis.getTime() - 1); // 上个月最后一天
        }
        return null;
    };

    const stepToNextPeriodEnd = (endDate, period) => {
        // [v9.0.10 完善] 入口守卫：无效输入直接返回 null，不抛 TypeError
        const normDate = __normalizeDate(endDate, 'stepToNextPeriodEnd');
        if (!normDate) return null;
        const next = new Date(normDate);
        if (period === 'daily') {
            next.setDate(next.getDate() + 1);
        } else if (period === 'weekly') {
            next.setDate(next.getDate() + 7);
        } else if (period === 'monthly') {
            next.setMonth(next.getMonth() + 1);
            next.setDate(0); // 设为下个月的第 0 天即本月最后一天
        }
        return next;
    };

    const updatedTasks = []; // [v7.1.1] 收集被更新的任务
    tasks.forEach(task => {
        // 1. 筛选戒除类习惯
        if (!task.isHabit || !task.habitDetails || task.habitDetails.type !== 'abstinence') return;
        const period = task.habitDetails.period;

        // 2. 计算最新可结算周期的结束日（昨天/上周末/上月末）
        const latestEndDate = getPreviousPeriodEnd(now, period);
        if (!latestEndDate) return;
        const latestKey = getLocalDateString(latestEndDate);

        // 首次初始化：只记录结算点，避免错误补发
        if (!task.habitDetails.lastSettledDate) {
            task.habitDetails.lastSettledDate = latestKey;
            hasUpdates = true;
            if (!updatedTasks.includes(task)) updatedTasks.push(task); // [v7.16.2] 确保初始化也同步到云端
            return;
        }
        // 已经结算到最新周期则跳过
        if (task.habitDetails.lastSettledDate === latestKey) return;

        // 从上次结算之后的下一个周期开始逐个补算，避免漏开 App 导致连胜丢失
        let cursorEndDate = stepToNextPeriodEnd(new Date(task.habitDetails.lastSettledDate), period);
        while (cursorEndDate.getTime() <= latestEndDate.getTime()) {
            const settlementKey = getLocalDateString(cursorEndDate);

            // 4. 统计该周期净消费（含自动修正回冲）
            const limit = task.habitDetails.targetCountInPeriod || 0;
            const { periodStart, periodEnd } = getHabitPeriodInfo(task, transactions, cursorEndDate);
            const periodTxs = transactions.filter(t => {
                if (t.taskId !== task.id) return false;
                if (t.undone) return false;
                return isTransactionInHabitPeriod(t, periodStart, periodEnd);
            });

            const spendRecords = periodTxs.filter(t => (t.type || (t.amount > 0 ? 'earn' : 'spend')) === 'spend');
            const autoDetectRecords = spendRecords.filter(r => r.isAutoDetected && r.autoDetectType !== 'correction');
            const correctionRecords = periodTxs.filter(t =>
                t.isAutoDetected &&
                t.autoDetectType === 'correction' &&
                (t.type || (t.amount > 0 ? 'earn' : 'spend')) === 'earn'
            );
            const normalRecords = spendRecords.filter(r => !r.isAutoDetected);

            const usageRaw = getQuotaPeriodUsage(task, cursorEndDate);
            const totalConsumed = task.type === 'continuous_redeem'
                ? Math.floor(usageRaw / 60)
                : usageRaw;

            // [v7.24.1] 增加日志：显示净口径统计（含修正回冲）
            const unitLabel = task.type === 'continuous_redeem' ? '分钟' : '次';
            console.log(`[checkAbstinenceHabits] ${task.name} ${settlementKey}: ` +
                        `总计 ${Math.round(totalConsumed)}${unitLabel}, ` +
                        `额度 ${limit}${unitLabel}, ` +
                        `普通记录 ${normalRecords.length}条, ` +
                        `补录记录 ${autoDetectRecords.length}条, ` +
                        `修正回冲 ${correctionRecords.length}条`);

            // 5. 判定结果

            if (totalConsumed <= limit) {
                // [v7.24.0] 额度内：连胜 +1，不再创建 earn 交易
                task.habitDetails.streak = (task.habitDetails.streak || 0) + 1;

                // [v7.8.0] 收集结果用于启动报告
                abstinenceResults.push({
                    type: 'abstinence',
                    taskName: task.name,
                    success: true,
                    streak: task.habitDetails.streak,
                    amount: 0,
                    period: task.habitDetails.period
                });
            } else {
                // === 失败逻辑 ===
                task.habitDetails.streak = 0;
                // [v7.8.0] 收集失败结果
                abstinenceResults.push({
                    type: 'abstinence',
                    taskName: task.name,
                    success: false,
                    streak: 0,
                    amount: 0,
                    period: task.habitDetails.period
                });
            }

            // 6. 标记已结算当前周期并继续补算
            task.habitDetails.lastSettledDate = settlementKey;
            hasUpdates = true;
            if (!updatedTasks.includes(task)) updatedTasks.push(task); // [v7.1.1] 记录更新的任务

            // 如已结算到最新周期则停止
            if (settlementKey === latestKey) break;
            cursorEndDate = stepToNextPeriodEnd(cursorEndDate, period);
        }
    });

    if (hasUpdates) {
        saveLocalCache();
        // [v7.1.1] 同步更新的任务到云端
        if (isLoggedIn()) {
            updatedTasks.forEach(task => {
                DAL.saveTask(task).catch(err => console.error('[checkAbstinenceHabits] Task sync failed:', err.message));
            });
        }
        updateAllUI();
    }
    
    return abstinenceResults; // [v7.8.0] 返回结果
}

// [v7.1.0] 检查戒除计划是否到期
async function checkAbstinencePlanExpiry() {
    const now = new Date();
    const todayStr = getLocalDateString(now);
    
    for (const task of tasks) {
        // 只处理有计划周期的戒除任务
        if (!task.isHabit || !task.habitDetails || task.habitDetails.type !== 'abstinence') continue;
        const { planDuration, planStartDate } = task.habitDetails;
        if (!planDuration || !planStartDate) continue;
        
        // 计算计划结束日期
        const startDate = new Date(planStartDate);
        const period = task.habitDetails.period || 'daily';
        let expiryDate;
        
        if (period === 'daily') {
            expiryDate = new Date(startDate);
            expiryDate.setDate(startDate.getDate() + planDuration);
        } else if (period === 'weekly') {
            expiryDate = new Date(startDate);
            expiryDate.setDate(startDate.getDate() + planDuration * 7);
        } else if (period === 'monthly') {
            expiryDate = new Date(startDate);
            expiryDate.setMonth(startDate.getMonth() + planDuration);
        } else if (period === 'yearly') {
            expiryDate = new Date(startDate);
            expiryDate.setFullYear(startDate.getFullYear() + planDuration);
        }
        
        const expiryStr = getLocalDateString(expiryDate);
        
        // 检查是否到期（今天或之前）
        if (todayStr >= expiryStr) {
            const periodUnitMap = { daily: '天', weekly: '周', monthly: '月', yearly: '年' };
            const periodUnit = periodUnitMap[period] || '个周期';
            const streak = task.habitDetails.streak || 0;
            
            const result = await showConfirm(
                `🎉 "${task.name}" 的 ${planDuration}${periodUnit} 戒除计划已完成！\n\n` +
                `连续达标: ${streak}${periodUnit}\n\n` +
                `选择您的下一步：\n` +
                `• 确定 = 继续保持当前计划（重新计时 ${planDuration}${periodUnit}）\n` +
                `• 取消 = 结束计划（保留习惯，不再追踪周期）`,
                '戒除计划完成'
            );
            
            if (result) {
                // 继续：重置开始日期
                task.habitDetails.planStartDate = todayStr;
                // [v9.41.2 通知格式改造] 标题带任务名 + 正文时间点
                showNotification(`🔄 新周期 · ${task.name}`, `${formatNotifyClock(Date.now())} · 开始 ${planDuration}${periodUnit} 计划`, 'task');
            } else {
                // 结束：清除计划周期设置
                task.habitDetails.planDuration = null;
                task.habitDetails.planStartDate = null;
                // [v9.41.2 通知格式改造] 标题带任务名 + 正文时间点
                showNotification(`✅ 计划完成 · ${task.name}`, `${formatNotifyClock(Date.now())} · 转为永久习惯`, 'task');
            }
            
            // [v7.1.1] 同步任务更改到云端
            if (isLoggedIn()) {
                DAL.saveTask(task).catch(err => console.error('[checkAbstinencePlanExpiry] Task sync failed:', err.message));
            }
            
            await saveLocalCache();
            updateAllUI();
        }
    }
}

function clearFormErrors() { document.querySelectorAll('.form-input.error, .form-select.error').forEach(el => el.classList.remove('error')); document.querySelectorAll('.error-message.show').forEach(el => el.classList.remove('show')); }

// [v9.38.0] 修复历史遗留缺陷：showFieldError 的实现曾在早期重构中被删除，但 13 处调用仍在，
// 导致任何表单校验失败时抛 ReferenceError → 提示不显示、弹窗卡住（静默失败）。
// 与 clearFormErrors 配对：输入框加 .error，<id>Error 提示元素加 .show（.error-message 默认隐藏，.show 才显示）。
function showFieldError(id, message) {
    const input = document.getElementById(id);
    if (input) input.classList.add('error');
    const msgEl = document.getElementById(id + 'Error');
    if (msgEl) {
        msgEl.textContent = message || '';
        msgEl.classList.add('show');
    }
}

// --- Task Actions ---
async function completeTask(taskId, fromVoice = false) {
    lastLocalActionTime = Date.now();
    const taskIndex = tasks.findIndex(t => t.id === taskId);
    if (taskIndex === -1) return;
    const task = tasks[taskIndex];
    if (runningTasks.has(taskId) && window.Android && window.Android.stopFloatingTimer) {
        try {
            window.Android.stopFloatingTimer(task.name || "");
        } catch (e) {
            console.error("Float stop failed", e);
        }
    }
    task.lastUsed = Date.now();
    if (task.isHabit) {
        const todayStr = getLocalDateString(new Date());
        const completionsToday = transactions.filter(t => t.taskId === taskId && getLocalDateString(t.timestamp) === todayStr).length;
        if (completionsToday >= (task.habitDetails.dailyLimit || Infinity)) {
            showAlert('已达到此习惯的每日完成上限');
            return;
        }
        // [v9.23.0] NaN 兜底：fixedTime 缺失或非数字时降级为 0，避免 baseReward 传入 NaN
        const safeFixedTime = (typeof task.fixedTime === 'number' && !isNaN(task.fixedTime)) ? task.fixedTime : 0;
        if (safeFixedTime !== task.fixedTime) {
            console.warn(`[v9.23.0] [completeTask] 习惯任务 fixedTime 异常 (${task.fixedTime}) → 0，task=${task.name}`);
        }
        await processHabitCompletion(task, safeFixedTime, new Date());
    } else {
        await processNormalCompletion(task);
    }
    if (task.reminderDetails && task.reminderDetails.status === 'pending' && !task.reminderDetails.isRecurring) {
        task.reminderDetails.status = 'triggered';
    }

    // [v9.30.0] 任务完成庆祝动画（按卡片类型分流，卡片均不消失）：
    // 迷你卡→破碎粒子四散；标准卡→幽灵弹性脉冲+分类色光晕+奖励徽章。
    // 必须在 updateAllUI() 之前调用：此时卡片 DOM 仍在原位，可准确取到 rect 与配色。
    if (typeof _celebrateTaskCompletion === 'function') {
        _celebrateTaskCompletion(taskId);
    }

    // [v9.36.0] Time Bot 完成反馈：S/A 分级动画+气泡（逻辑在 time-bot.js 的 onComplete）
    // [v9.36.3] fromVoice 区分来源：仅语音"完成指令"时弹气泡；手动按钮完成只保留视觉反馈
    if (window.TimeBot && typeof window.TimeBot.onComplete === 'function') {
        try { window.TimeBot.onComplete(task, fromVoice); } catch (e) { console.error('[TimeBot] complete hook failed:', e); }
    }

    // [v9.29.4] 乐观更新：本地数据（transactions / currentBalance / completionCount）在上方
    // process*Completion 内已同步提交，立即刷新 UI 播放动画，做到「点完即跟手」。
    // 云端写入与本地缓存改为后台异步，不再阻塞动画——此前 await DAL.saveTask（几百毫秒网络往返）
    // + await saveLocalCache 排在 updateAllUI 之前，是用户感知「卡零点几秒」的根因。
    // 失败兜底：saveTask 失败仅记录日志，Watch 回推会自动对账；saveLocalCache 失败有既有降级逻辑。
    updateAllUI();

    if (isLoggedIn()) {
        DAL.saveTask(task).catch(err => {
            console.error('[completeTask] Task sync failed:', err.message);
        });
    }
    saveLocalCache();
}

// [通知格式改造] 任务结束类通知统一文案工具：时间点(24h HH:MM) + 持续时长 + ±入账量，
// 不展示倍率/均衡/Turbo 等杂项说明；只改展示，不动 addTransaction 金额计算。
function formatNotifyClock(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '—:—';
    const d = new Date(ms);
    // [v9.43.2] 时间点统一 24h HH:MM
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
// 持续类计时信息：由结束时刻 + 实际计时秒数 + 暂停历史反推墙钟起始时刻（start~end 含暂停区间）
function buildRunTiming(endMs, rawSeconds, pauseHistory) {
    let pausedMs = 0;
    (pauseHistory || []).forEach(p => {
        if (p && typeof p.pauseStart === 'number') pausedMs += (p.pauseEnd || endMs) - p.pauseStart;
    });
    return { startMs: endMs - Math.max(0, rawSeconds) * 1000 - Math.max(0, pausedMs), endMs: endMs, rawSeconds: Math.max(0, rawSeconds) };
}
// 持续类通知正文：HH:MM~HH:MM · 用时 X · ±Y（金额=入账量，与结算徽章同一口径）
function buildContinuousNotifyBody(timing, amountSec, isSpend) {
    const amt = (isSpend ? '-' : '+') + formatTime(Math.abs(Math.round(amountSec || 0)));
    return formatNotifyClock(timing.startMs) + '~' + formatNotifyClock(timing.endMs)
        + ' · 用时 ' + formatTime(Math.round(timing.rawSeconds || 0)) + ' · ' + amt;
}

async function processNormalCompletion(task, earnedTime = task.fixedTime, descriptionDetails = '', referenceDate = new Date(), pauseHistory = [], options = {}) {
    const isBackdate = descriptionDetails.includes('补录');
    const isTargetNotMet = options.isTargetNotMet || false;

    const multiplier = getEarnMultiplier();
    // [v9.45.0] 时限结算：fullTotal 为全额基础（含目标加成），fullBase 为其中不含目标加成的部分；
    // 超时只对基础打五折（LATE_BASE_RATIO），目标加成归 0。未开时限 / 按时 → 金额与升级前完全一致。
    const goalBonusRaw = Math.max(0, Number(options.goalBonus) || 0);
    const fullTotal = Math.round(earnedTime * multiplier);
    const fullBase = Math.round((earnedTime - goalBonusRaw) * multiplier);
    // 计次类默认用完成时刻判定（计时类由 stopTask 显式传入开始时刻）
    const __judgeMs = (typeof options.judgeMs === 'number' && Number.isFinite(options.judgeMs))
        ? options.judgeMs : referenceDate.getTime();
    // 所属业务日 = 记录的 businessDate（计时任务跨零点时取结束日），再与该日时限比较
    const settled = tbDeadlineSettle(task, __judgeMs, fullBase, fullTotal, getLocalDateString(referenceDate));
    const adjustedTime = settled.amount;
    const hasBalanceAdjust = (balanceMode.enabled && multiplier !== 1.0);
    const hasTurboAdjust = (typeof turboMode !== 'undefined' && turboMode.enabled && multiplier !== 1.0);

    let description = isTargetNotMet
        ? `任务未达标: ${task.name}${descriptionDetails}`
        : `完成任务: ${task.name}${descriptionDetails}`;
    // [v9.34.x-fix] earnedTime 可能含达标奖励（stopTask 已拼入），描述明确提示，避免用户误以为全是任务时间
    const includesBonusHint = descriptionDetails.includes('达标奖励') ? '含达标奖励' : '';
    if (hasBalanceAdjust) {
        description += ` (原${formatTime(earnedTime)}${includesBonusHint} ×${multiplier} 均衡调整)`;
    } else if (hasTurboAdjust) {
        description += ` (原${formatTime(earnedTime)}${includesBonusHint} ×${multiplier} Turbo)`;
    }
    // [v9.45.0] 超时：描述与详情统一用倍率样式 ×0.5，不再写中文说明
    if (settled.late) description += ` ×${LATE_BASE_RATIO}`;

    const transaction = {
        id: generateId(),
        type: 'earn',
        taskId: task.id,
        taskName: task.name,
        amount: adjustedTime,
        description: description,
        timestamp: referenceDate.toISOString(),
        pauseHistory: pauseHistory,
        clientId: clientId, // [v7.37.5] 添加设备标识，使Watch去重生效
        balanceAdjust: hasBalanceAdjust ? { multiplier, originalAmount: earnedTime } : undefined
    };
    // [v9.45.0] 判定与实发金额四字段一起落库（onTime / deadlineSnapshot / paidBase / paidHabit）
    tbDeadlineStampTransaction(transaction, settled);

    task.completionCount = (task.completionCount || 0) + 1;
    addTransaction(transaction);

    logEvent(EVENT_TYPES.TASK_COMPLETED, {
        taskId: task.id,
        taskName: task.name,
        transaction: transaction,
        isHabit: false,
        isBackdate: isBackdate
    });

    if (getLocalDateString(referenceDate) === getLocalDateString(new Date())) {
        // [通知格式改造] 持续类（options.timing 由 stopTask 传入）：起止时刻 · 用时 · ±入账量；
        // 按次类无计时信息：完成时刻 · +入账量。不再展示倍率/均衡/Turbo 说明。
        const __timing = options.timing;
        const notifyTitle = (isTargetNotMet ? '⏱️ 任务未达标 · ' : '🎉 任务完成 · ') + task.name;
        const notifyMsg = __timing
            ? buildContinuousNotifyBody(__timing, adjustedTime, false)
            : `${formatNotifyClock(referenceDate.getTime())} 完成 · +${formatTime(adjustedTime)}`;
        showNotification(notifyTitle, notifyMsg, 'task');
    }
    // [v9.45.0] 完成提示：按时 / 超时两种文案（超时第二行小字）
    tbDeadlineCompletionPrompt(task, transaction);
}

// [v4.8.7 Fix] 获取习惯周期数据 (修复：计时戒除任务应统计时长而非次数)
function getHabitPeriodInfo(task, transactionList, referenceDate = new Date()) {
    const period = task.habitDetails.period;
    const targetCount = task.habitDetails.targetCountInPeriod || 1; 
    
    const refDate = new Date(referenceDate);
    refDate.setHours(0, 0, 0, 0); 
    let periodStart, periodEnd;
    if (period === 'daily') {
        periodStart = refDate;
        periodEnd = new Date(refDate);
        periodEnd.setDate(periodEnd.getDate() + 1);
    } else if (period === 'weekly') {
        const day = refDate.getDay(); 
        const diff = day === 0 ? 6 : day - 1; 
        periodStart = new Date(refDate.getTime() - diff * 86400000); 
        periodEnd = new Date(periodStart.getTime() + 7 * 86400000); 
    } else if (period === 'monthly') {
        periodStart = new Date(refDate.getFullYear(), refDate.getMonth(), 1); 
        periodEnd = new Date(refDate.getFullYear(), refDate.getMonth() + 1, 1); 
    } else if (period === 'yearly') {
        periodStart = new Date(refDate.getFullYear(), 0, 1);
        periodEnd = new Date(refDate.getFullYear() + 1, 0, 1);
    } else {
        periodStart = refDate;
        periodEnd = new Date(refDate);
        periodEnd.setDate(periodEnd.getDate() + 1);
    }

const isSpendTask = ['instant_redeem', 'continuous_redeem'].includes(task.type);
const targetType = isSpendTask ? 'spend' : 'earn';
// 筛选周期内的有效记录
const transactionsInPeriod = transactionList.filter(t => {
    if (t.taskId !== task.id) return false;
    if (t.undone) return false;
    const txType = t.type || (t.amount > 0 ? 'earn' : 'spend');
    if (txType !== targetType) return false;
    // [v9.45.0] 超时记录不计入习惯周期完成次数（周期额度/目标进度）
    if (t.onTime === false) return false;
    return isTransactionInHabitPeriod(t, periodStart, periodEnd);
});

let currentCount = 0;

// [v4.8.7] 核心修复：根据任务类型决定统计方式
// [v7.24.1] 统一使用原始时长提取函数，避免自动补录按 actualMinutes 整日误计
if (task.type === 'continuous_redeem' || task.type === 'continuous') {
    // 计时类任务：累加实际使用时长（秒），并转换为分钟
    const totalSeconds = transactionsInPeriod.reduce((sum, t) => sum + getRawUsageSecondsFromTransaction(t), 0);

    // [v7.24.1] 戒除消费习惯需要扣除自动修正返还，保持净使用量一致
    if (task.type === 'continuous_redeem') {
        const correctionSeconds = transactionList.reduce((sum, t) => {
            if (t.taskId !== task.id) return sum;
            if (t.undone) return sum;
            if (!t.isAutoDetected || t.autoDetectType !== 'correction') return sum;
            const txType = t.type || (t.amount > 0 ? 'earn' : 'spend');
            if (txType !== 'earn') return sum;
            if (!isTransactionInHabitPeriod(t, periodStart, periodEnd)) return sum;
            return sum + getRawUsageSecondsFromTransaction(t);
        }, 0);
        currentCount = Math.max(0, Math.floor((totalSeconds - correctionSeconds) / 60));
    } else {
        currentCount = Math.floor(totalSeconds / 60);
    }
} else {
    // 其他（按次消费、普通习惯）：统计次数
    if (task.type === 'instant_redeem') {
        const correctionCount = transactionList.reduce((sum, t) => {
            if (t.taskId !== task.id) return sum;
            if (t.undone) return sum;
            if (!t.isAutoDetected || t.autoDetectType !== 'correction') return sum;
            const txType = t.type || (t.amount > 0 ? 'earn' : 'spend');
            if (txType !== 'earn') return sum;
            if (!isTransactionInHabitPeriod(t, periodStart, periodEnd)) return sum;
            const correctionRawCount = t.autoDetectData?.correctionCount;
            if (typeof correctionRawCount === 'number' && correctionRawCount > 0) {
                return sum + Math.max(1, Math.round(correctionRawCount));
            }
            return sum + estimateUsageCountFromSeconds(task, getRawUsageSecondsFromTransaction(t));
        }, 0);
        currentCount = Math.max(0, transactionsInPeriod.length - correctionCount);
    } else {
        currentCount = transactionsInPeriod.length;
    }
}

return { periodStart, periodEnd, currentCount, targetCount };
    }

// [v7.20.3-fix] 习惯有效完成判定：按“每天至少一次”口径统一计算
function hasHabitValidCompletionOnDate(task, transactionList, dateStr) {
    if (!task || !task.isHabit || !task.habitDetails) return false;
    if (!['reward', 'continuous'].includes(task.type)) return false;

    return transactionList.some(t => {
        if (t.taskId !== task.id) return false;
        if ((t.type || (t.amount > 0 ? 'earn' : 'spend')) !== 'earn') return false;
        // [v9.45.0] 超时完成不算习惯打卡
        if (t.onTime === false) return false;
        if (getLocalDateString(t.timestamp) !== dateStr) return false;
        if (hasGoal(task)) {
            if (typeof t.targetMet === 'boolean') return t.targetMet;
            const raw = (typeof getRawUsageSecondsFromTransaction === 'function')
                ? getRawUsageSecondsFromTransaction(t)
                : (t.amount || 0);
            return raw >= task.goal.value;
        }
        return true;
    });
}

// [v7.20.3-fix] 周期内断签判定：从周期起始到昨天，任意一天未完成则本周期不可达成
function hasMissedHabitDayInCurrentPeriod(task, transactionList, referenceDate = new Date()) {
    if (!task || !task.isHabit || !task.habitDetails) return false;
    if (!['reward', 'continuous'].includes(task.type)) return false;

    const { periodStart } = getHabitPeriodInfo(task, transactionList, referenceDate);
    const todayStart = new Date(referenceDate);
    todayStart.setHours(0, 0, 0, 0);

    let cursor = new Date(periodStart);
    cursor.setHours(0, 0, 0, 0);
    while (cursor < todayStart) {
        const dayStr = getLocalDateString(cursor);
        if (!hasHabitValidCompletionOnDate(task, transactionList, dayStr)) {
            return true;
        }
        cursor.setDate(cursor.getDate() + 1);
    }
    return false;
}

// [v7.39.0] Habit System 3.0 - 简化 processHabitCompletion
// 核心原则：1) 只添加基础交易 2) trigger rebuildHabitStreak 3) 只有streak增加时才发放奖励
async function processHabitCompletion(task, baseReward, referenceDate, descriptionDetails = '', pauseHistory = [], extra = {}) {
    // [v9.37.2] 取消交易全量门控：交易在冷启动阶段一次性拉全，不存在"部分数据窗口"
    // [v9.23.0] NaN 兜底：baseReward 非数字时降级为 0，避免后续计算产生 NaN
    if (typeof baseReward !== 'number' || isNaN(baseReward)) {
        console.warn(`[v9.23.0] [processHabitCompletion] baseReward 异常 (${baseReward}) → 0，task=${task?.name}`);
        baseReward = 0;
    }
    const refDateStr = getLocalDateString(referenceDate);

    // 1. 检查当前周期是否已达标（用于判断这次完成是否让周期达标）
    const { currentCount, targetCount, periodStart, periodEnd } = getHabitPeriodInfo(task, transactions, referenceDate);
    const willReachTarget = (currentCount + 1) >= targetCount;

    // 2. 立即添加基础交易，让 streak 在重建时能感知到这笔新记录
    const isBackdate = descriptionDetails.includes('补录');
    const multiplier = getEarnMultiplier();
    // [v9.45.0] 时限结算（唯一入口）：超时只对基础打五折，目标加成/习惯奖励归 0
    const goalBonusRaw = Math.max(0, Number(extra.goalBonus) || 0);
    const fullTotal = Math.round(baseReward * multiplier);
    const fullBase = Math.round((baseReward - goalBonusRaw) * multiplier);
    // 计次类默认用完成时刻判定（计时类由 stopTask 显式传入开始时刻）
    const __judgeMs = (typeof extra.judgeMs === 'number' && Number.isFinite(extra.judgeMs))
        ? extra.judgeMs : referenceDate.getTime();
    const settled = tbDeadlineSettle(task, __judgeMs, fullBase, fullTotal, getLocalDateString(referenceDate));
    const adjustedReward = settled.amount;
    // [v9.45.0] 超时：描述统一用倍率样式 ×0.5，不再写中文说明
    const lateSuffix = settled.late ? ` ×${LATE_BASE_RATIO}` : '';
    const hasBalanceAdjust = (typeof balanceMode !== 'undefined' && balanceMode.enabled && multiplier !== 1);
    const hasTurboAdjust = (typeof turboMode !== 'undefined' && turboMode.enabled && multiplier !== 1);
    // [v9.34.x-fix] baseReward 可能含达标奖励（stopTask 已拼入），描述明确提示，避免用户误以为全是任务时间
    const bonusHint = descriptionDetails.includes('达标奖励') ? '含达标奖励' : '';
    const balanceModeSuffix = hasBalanceAdjust ? ` ×${multiplier} (均衡调整${bonusHint})` : (hasTurboAdjust ? ` ×${multiplier} (Turbo${bonusHint})` : '');

    const transaction = {
        id: generateId(),
        type: 'earn',
        taskId: task.id,
        taskName: task.name,
        amount: adjustedReward,
        description: `${isBackdate ? '' : '完成习惯: '}${task.name}${descriptionDetails}${balanceModeSuffix}${lateSuffix}`,
        // [v7.39.0] 不再标记 isStreakAdvancement，由 rebuildHabitStreak 计算streak
        isStreakAdvancement: false,
        timestamp: referenceDate.toISOString(),
        isBackdate: isBackdate,
        pauseHistory: pauseHistory,
        clientId: clientId,
        balanceAdjust: hasBalanceAdjust ? { multiplier, originalAmount: baseReward } : undefined
    };
    // [v9.37.2] 落两个字段供习惯「达标才计次」判定使用：
    //   rawSeconds = 本次实际时长（不含倍率/奖励）；targetMet = 本次是否达标（仅设置目标的计时获得任务才有）
    if (typeof extra.rawSeconds === 'number' && extra.rawSeconds > 0) {
        transaction.rawSeconds = Math.floor(extra.rawSeconds);
    }
    if (typeof extra.targetMet === 'boolean') {
        transaction.targetMet = extra.targetMet;
    }
    // [v9.45.0] 判定与实发金额四字段落库
    tbDeadlineStampTransaction(transaction, settled);

    addTransaction(transaction);
    task.completionCount = (task.completionCount || 0) + 1;

    // 3. [v9.0.7] 一次 rebuildHabitStreak 调用，同时获得 prev/new streak
    // 之前两次读：先读 task.habitDetails.streak = oldStreak，再调 rebuildHabitStreak
    // 两次读之间可能因 onRollback/异步操作漂移，导致 oldStreak != prevStreak
    // 现在：rebuildHabitStreak 返回 {prevStreak, newStreak}，单一数据源，杜绝漂移
    const result = rebuildHabitStreak(task);
    if (!result) {
        console.error('[processHabitCompletion] rebuildHabitStreak 返回 null，任务不是 habit');
        return;
    }
    // [通知格式改造] 持续类习惯（stopTask 传入 rawSeconds）可反推起止时刻；按次类习惯无计时信息
    const __habitTiming = (typeof extra.rawSeconds === 'number' && extra.rawSeconds > 0)
        ? buildRunTiming(referenceDate.getTime(), Math.floor(extra.rawSeconds), pauseHistory)
        : null;
    return finishHabitCompletionForResult(task, transaction, result, multiplier, willReachTarget, currentCount, targetCount, baseReward, adjustedReward, isBackdate, descriptionDetails, balanceModeSuffix, referenceDate, __habitTiming);
}

// [v9.34.2] 统一出口：包装 finishHabitCompletionReward
function finishHabitCompletionForResult(task, transaction, result, multiplier, willReachTarget, currentCount, targetCount, baseReward, adjustedReward, isBackdate, descriptionDetails, balanceModeSuffix, referenceDate, timing) {
    finishHabitCompletionReward(task, transaction, result, {
        multiplier, willReachTarget, currentCount, targetCount,
        baseReward, adjustedReward, isBackdate, descriptionDetails,
        balanceModeSuffix, referenceDate, timing
    });
}

// [v9.34.2] 习惯完成结算：streak 结果解读 + 奖励发放 + 通知（从 processHabitCompletion 抽取）
// ctx: { multiplier, willReachTarget, currentCount, targetCount, baseReward, adjustedReward,
//        isBackdate, descriptionDetails, balanceModeSuffix, referenceDate }
function finishHabitCompletionReward(task, transaction, result, ctx) {
    const { prevStreak: oldStreak, newStreak, lastCompletionDate } = result;
    const { multiplier, willReachTarget, currentCount, targetCount,
        baseReward, adjustedReward, isBackdate, descriptionDetails,
        balanceModeSuffix, referenceDate, timing } = ctx;

    // 4. [v9.34.x-fix] 发放条件与补录路径（triggerHabitRewardCheck）统一为单条件：
    // streak 只在"新周期达标"时增长，同周期内重复完成不会增长 → 不会重复发放；
    // 原有的 (thisCompletionStartsNewStreak || willReachTarget) 双条件会误杀部分正常达标场景
    // [v9.45.0] 超时完成不计习惯奖励（即便连胜口径被外部改写，这里也强制为 0）
    const shouldAwardBonus = newStreak > oldStreak && transaction.onTime !== false;

    // 5. 通知与奖励发放
    // [9.34.0] 精简通知：始终携带任务名 + 当前状态/结果，避免"习惯积累中/连胜计算中"占位
    const _unitMap = { daily: '天', weekly: '周', monthly: '月' };
    const _periodText = _unitMap[task.habitDetails.period] || '次';
    const _rewardText = formatTime(adjustedReward); // 本次基础奖励（含均衡调整）
    // [通知格式改造] 时间段前缀：持续类=起止时刻·用时；按次类=完成时刻。不展示倍率说明。
    const __timeSeg = timing
        ? `${formatNotifyClock(timing.startMs)}~${formatNotifyClock(timing.endMs)} · 用时 ${formatTime(Math.round(timing.rawSeconds || 0))} · `
        : `${formatNotifyClock(referenceDate.getTime())} 完成 · `;
    let notificationTitle = '';
    let notificationBody = '';
    if (shouldAwardBonus) {
        // 计算基于新 streak 的习惯奖励
        let habitBonusReward = 0;
        if (task.habitDetails.rewards && task.habitDetails.rewards.length > 0) {
            task.habitDetails.rewards.forEach(rule => {
                if (newStreak >= rule.start) {
                    let ruleReward = (rule.type === 'fixed') ? rule.value : (rule.value * newStreak);
                    if (rule.limit && ruleReward > rule.limit) {
                        ruleReward = rule.limit;
                    }
                    habitBonusReward += ruleReward;
                }
            });
        }

        if (habitBonusReward > 0) {
            // [v7.39.6] addTransaction 已处理 base 的余额入账，bonus 只需追加金额字段
            const bonusAdjusted = Math.round(habitBonusReward * multiplier);

            // [v9.23.0] NaN 兜底：合并前确保 transaction.amount 是有效数字
            const safeBase = (typeof transaction.amount === 'number' && !isNaN(transaction.amount)) ? transaction.amount : 0;
            // [P0-fix] 余额补偿：addTransaction 时只入账了基础奖励，合并的习惯奖励需同步计入余额
            // （与补录路径 addHabitRewardToTransaction 的 currentBalance 处理对称，否则本地余额与明细不符）
            currentBalance += bonusAdjusted;
            // 找到刚添加的基础交易，在内存中合并奖励信息
            transaction.amount = safeBase + bonusAdjusted;
            // [v9.45.0] 实发习惯奖励（按时才有；超时已在 shouldAwardBonus 处强制为 0）
            transaction.paidHabit = Math.max(0, Math.round(bonusAdjusted));
            // [v9.34.x-fix] 描述显示实际入账的奖励金额（原显示未乘倍率的原值，与入账金额不一致）
            transaction.description = `${isBackdate ? '' : '完成习惯: '}${task.name}${descriptionDetails} (含习惯奖励 ${formatTime(bonusAdjusted)})${balanceModeSuffix}`;
            transaction.isStreakAdvancement = true;
            transaction.balanceAdjust = {
                multiplier,
                originalAmount: baseReward + habitBonusReward,
                baseReward: baseReward,
                habitBonus: habitBonusReward
            };
            // 标记为需要重新同步到云端
            transaction._needsCloudUpdate = true;

            // 立即将合并后的完整交易同步到云端
            DAL.updateTransaction(transaction).catch(err => {
                console.error('[processHabitCompletion] ❌ 习惯奖励合并写入云端失败:', err.code, err.message);
            });

            notificationTitle = `⭐ ${task.name} 已达标`;
            // [v9.34.x-fix] 通知显示实际入账金额（transaction.amount 已含倍率）
            notificationBody = `${__timeSeg}+${formatTime(transaction.amount)} · 连续${newStreak}${_periodText}`;
        } else {
            // 没有配置奖励规则的情况
            notificationTitle = newStreak === 1 ? `🌟 ${task.name}` : `🔥 ${task.name}`;
            notificationBody = `${__timeSeg}+${_rewardText} · 连续${newStreak}${_periodText}`;
        }
    } else if (!willReachTarget) {
        // 未达标：显示周期进度 + 本次结果
        notificationTitle = `✅ ${task.name}`;
        notificationBody = `${__timeSeg}+${_rewardText} · 周期进度 ${currentCount + 1}/${targetCount}`;
    } else {
        // 周期内重复完成（streak 未增加）：精简显示当前连胜与本次结果，不再用占位文案
        notificationTitle = `✅ ${task.name}`;
        notificationBody = `${__timeSeg}+${_rewardText} · 连续${newStreak}${_periodText}`;
    }

    // 6. 记录事件
    logEvent(EVENT_TYPES.TASK_COMPLETED, {
        taskId: task.id,
        taskName: task.name,
        transaction: transaction,
        isHabit: true,
        isBackdate: isBackdate,
        habitStreak: {
            oldStreak: oldStreak,
            newStreak: newStreak,
            period: task.habitDetails.period
        }
    });

    // 7. 只在当天显示通知（避免补录时重复通知）
    if (getLocalDateString(referenceDate) === getLocalDateString(new Date())) {
        showNotification(notificationTitle, notificationBody, 'task');
    }
    // [v9.45.0] 完成提示：按时 / 超时两种文案（用最终入账金额）
    tbDeadlineCompletionPrompt(task, transaction);
}
// [v7.39.5] 已移除 checkHabitStreak 函数：isBroken 状态已移除，streak=0 直接表示断签，无需额外状态同步

// [v9.17.2] 拉起关联应用：Android 端继续走原生 launchApp；PWA 端走 URL Scheme（appScheme）
//  - 行为完全隔离：Android 端忽略 appScheme，PWA 端忽略 appPackage
//  - 失败静默：不打扰用户任务流程
function launchAssociatedApp(task) {
    if (!task) return;
    try {
        if (typeof Android !== 'undefined' && Android && typeof Android.launchApp === 'function' && task.appPackage) {
            // Android 原生路径：保持与 v9.3.1 一致（恢复时已被外层 !recoveredFromNative 拦截）
            Android.launchApp(task.appPackage);
            return;
        }
        // PWA 路径：使用 appScheme（URL Scheme / Universal Link）
        const scheme = (task.appScheme || '').trim();
        if (!scheme) return;
        // 安全校验：只允许 http(s) / 自定义 scheme，禁止 javascript: 等危险伪协议
        if (/^(javascript|data|vbscript):/i.test(scheme)) {
            console.warn('[launchAssociatedApp] 拒绝危险伪协议:', scheme);
            return;
        }
        // 用隐藏 iframe 触发跳转，避免直接 location.href 切走当前 PWA
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        iframe.style.width = '0';
        iframe.style.height = '0';
        iframe.setAttribute('aria-hidden', 'true');
        iframe.src = scheme;
        document.body.appendChild(iframe);
        // 部分浏览器需要兜底 location.href（如 Safari 拦截 iframe scheme）
        setTimeout(() => {
            try { window.location.href = scheme; } catch (_) {}
        }, 50);
        // 兜底后清理 iframe（不影响跳转）
        setTimeout(() => { try { document.body.removeChild(iframe); } catch (_) {} }, 4000);
    } catch (e) {
        console.error('[launchAssociatedApp] failed', e);
    }
}

function startTask(event, taskId, tempTargetSeconds) { 
    lastLocalActionTime = Date.now();
    // [v9.44.0] 兜底：任何一次正常开始都先收起目标面板，避免手势中断后面板残留
    if (typeof __tgtSession !== 'undefined' && __tgtSession) __tgtClose();
    // [v9.44.0] 本次运行的临时目标（0 = 无目标，只存在 runningData，不写回任务）
    const __tempTarget = Math.max(0, Math.floor(Number(tempTargetSeconds) || 0));
    const task = tasks.find(t => t.id === taskId); 
    if (!task) return; 
    // [v7.33.5] 始终更新 lastUsed，确保跨设备同步时任务出现在最近任务列表
    task.lastUsed = Date.now();
    
    // [v9.3.1] 关键修复：先查询原生 Service 是否有同名 timer 残留
    // 根因：旧版 startFloatingTimer 在同名 timer 存在时会直接 removeTimer 并重置 startTime，
    //       导致用户已计时的时长被静默丢弃。改为先复用，未找到才新建。
    let recoveredFromNative = null;
    if (window.Android && window.Android.getAllActiveFloatingTimers) {
        try {
            const nativeJson = window.Android.getAllActiveFloatingTimers();
            const nativeTimers = JSON.parse(nativeJson);
            const existing = nativeTimers.find(t => t.taskName === task.name);
            if (existing && existing.elapsed > 0) {
                console.log('[v9.3.1 startTask] Found existing native timer for', task.name, 
                            'with', existing.elapsed, 'ms elapsed, recovering');
                recoveredFromNative = existing;
            }
        } catch (e) {
            console.error('[v9.3.1 startTask] Failed to query native timers:', e);
        }
    }
    
    let runningData;
    if (recoveredFromNative) {
        // [v9.3.1] 复用原生层状态，绝不 reset
        // [v9.24.1] startTime 公式已正确对齐（Date.now() - elapsed），
        //           暂停态下徽章不读 startTime，running 态下二者也满足 elapsedTime + (Date.now() - startTime) ≈ elapsedTime
        runningData = {
            startTime: Date.now() - recoveredFromNative.elapsed,
            elapsedTime: recoveredFromNative.elapsed,
            isPaused: recoveredFromNative.isPaused,
            // [v9.44.0] 达标判定统一走 getRunTargetSeconds（临时目标 > 任务级目标），不再直接读 task.targetTime
            achieved: (function () {
                const __recT = getRunTargetSeconds(task, { tempTargetSeconds: __tempTarget });
                return !!recoveredFromNative.isTargetMet || (__recT > 0 && recoveredFromNative.elapsed >= __recT);
            })(),
            achievedTime: 0,
            tenMinReminderSent: false,
            pauseHistory: recoveredFromNative.isPaused ? [{ pauseStart: Date.now() }] : [],
            clientId: clientId,
            tempTargetSeconds: __tempTarget,
            recoveredFromNative: true // 标记来源，便于排查
        };
    } else {
        runningData = { 
            startTime: Date.now(), 
            elapsedTime: 0, 
            isPaused: false, 
            achieved: false, 
            achievedTime: 0, 
            tenMinReminderSent: false, 
            pauseHistory: [], 
            clientId: clientId,
            tempTargetSeconds: __tempTarget
        };
    }
    
    runningTasks.set(taskId, runningData);
    
    // [v6.5.0] 多表模式：同步到云端 RunningTask 表
    console.log('[startTask] 检查云端同步条件:', isLoggedIn());
    if (isLoggedIn()) {
        console.log('[startTask] 调用 DAL.startTask...');
        DAL.startTask(taskId, runningData).catch(e => {
            console.error('[startTask] DAL.startTask failed:', e);
        });
    }
    
    // [v7.1.4] 旁听记录任务开始事件
    logEvent(EVENT_TYPES.TASK_STARTED, {
        taskId: taskId,
        taskName: task.name,
        taskType: task.type
    });
        
    saveLocalCache();
    updateAllUI();
    // [v9.41.2 通知格式改造] 标题「动作 · 任务名」，正文时间点=操作当下；恢复态带已计时时长
    if (recoveredFromNative) {
        showNotification(`🔄 已恢复 · ${task.name}`, `${formatNotifyClock(Date.now())} · 已计时 ${formatDuration(recoveredFromNative.elapsed)}`, 'task'); 
    } else {
        showNotification(`▶️ 已开始 · ${task.name}`, `${formatNotifyClock(Date.now())} 开始计时`, 'task'); 
    }

    // [v9.36.0] Time Bot 开始反馈：书写场景播一遍（铅笔写字 overlay，自动回归待机）；任务完成/结束后由反馈动作接管
    // 恢复路径不触发（不算新开始）；点按与语音开始同一套
    if (!recoveredFromNative && window.TimeBot) {
        try { window.TimeBot.writeOnce(); } catch (e) { /* Time Bot 失败不阻断任务 */ }
    }

    if (task.appPackage && window.Android && window.Android.launchApp && !recoveredFromNative) {
        // [v9.3.1] 恢复时不再重拉游戏，避免把用户从游戏里拽出来
        try { window.Android.launchApp(task.appPackage); } catch (e) { console.error('launchApp failed', e); }
    }
    
    // [v9.17.6] 启动悬浮窗：仅由任务的 enableFloatingTimer 决定（全局开关已移除）
    let enableFloatingTimer = false;
    if (task.enableFloatingTimer !== undefined) {
        enableFloatingTimer = task.enableFloatingTimer;
    } else {
        enableFloatingTimer = hasGoal(task);
    }

    if (enableFloatingTimer && window.Android && window.Android.startFloatingTimer) {
        // [v9.44.0] 目标来自本次运行（任务级目标或临时目标）；都没有则正计时
        const __targetSec = getRunTargetSeconds(task, runningData);
        let duration = __targetSec > 0 ? __targetSec : 0;

        const colorHex = categoryColors.get(task.category) || '#3498db';
        const appPackage = task.appPackage || '';

        try {
            // [v9.3.1] 显式传 taskId 给原生层（用于拉回时精确匹配）
            // [v9.28.1-fix] 传 'earn'/'spend'（而非原始 task.type），点击悬浮窗回 app 时按类型跳转对应 tab
            const navType = ['instant_redeem', 'continuous_redeem'].includes(task.type) ? 'spend' : 'earn';
            window.Android.startFloatingTimer(task.name, taskId, duration, colorHex, appPackage, navType);
        } catch(e) { console.error(e); }
    }

    // [v4.8.8] 调用安卓原生闹钟 (严格校验版)
    // [v9.36.3] 改用带 ID 的闹钟(ALARM_ID_TASK=1)，便于暂停/结束时可定向取消并立即关铃
    if (window.Android && window.Android.scheduleAlarmWithId) {
        let duration = 0;
        
        // [Fix] 严格根据任务类型读取时间，防止脏数据(如fixedTime:1)干扰设置目标的任务
        if (task.type === 'reward' || task.type === 'instant_redeem') {
            duration = task.fixedTime || task.consumeTime || 0;
        } else if (['continuous', 'continuous_redeem'].includes(task.type)) {
            // [v9.44.0] 统一读本次运行目标（任务级目标或临时目标）；无目标则不响铃
            duration = getRunTargetSeconds(task, runningData);
        }
        
        // 仅针对有明确目标时长的任务设置闹钟
        if (duration > 0) {
            const alarmTitle = "⏰ 任务完成";
            const alarmBody = `任务 "${task.name}" 目标时间已达成！`;
            window.Android.scheduleAlarmWithId(ALARM_ID_TASK, alarmTitle, alarmBody, duration * 1000);
        }
    }
}

// [v7.18.3-fix] 暂停任务 - 强同步方案，优先使用悬浮窗时间
function pauseTask(taskId) {
    lastLocalActionTime = Date.now();
    const r = runningTasks.get(taskId); 
    if (!r || r.isPaused) return; 
    
    const task = tasks.find(t => t.id === taskId);
    
    // [v7.18.3-fix] 先暂停悬浮窗计时器
    if (task && window.Android && window.Android.pauseFloatingTimer) {
        try { window.Android.pauseFloatingTimer(task.name); } catch(e) { console.error(e); }
    }

    // [v9.36.3] 暂停即取消达标闹钟并关闭已响铃声，防止暂停后仍在原定达标时间误响铃
    if (task && window.Android && window.Android.cancelTaskAlarm) {
        try { window.Android.cancelTaskAlarm(); } catch(e) { console.error('[pauseTask] cancelTaskAlarm failed:', e); }
    }

    // [v7.18.3-fix] 等待悬浮窗更新状态，然后获取其时间
    setTimeout(() => {
        let syncedElapsed = null;
        
        // 尝试获取悬浮窗同步状态
        if (window.Android && window.Android.getFloatingTimerSyncState) {
            try {
                const syncJson = window.Android.getFloatingTimerSyncState();
                if (syncJson) {
                    const sync = JSON.parse(syncJson);
                    if (sync.taskName === task?.name && sync.action === 'pause') {
                        syncedElapsed = sync.elapsedTime;
                        console.log('[pauseTask] Got sync time from floating timer:', syncedElapsed);
                    }
                }
            } catch (e) {
                console.error('[pauseTask] Failed to get sync state:', e);
            }
        }
        
        // [v7.18.3-fix] 强同步：如果有悬浮窗时间，完全以其为准
        if (syncedElapsed !== null && syncedElapsed > 0) {
            // [v9.24.1] 走公共函数：暂停态下 startTime 不参与徽章计算，但仍对齐 startTime 防止未来恢复后漂移
            applyElapsedFromSource(r, syncedElapsed);
            console.log('[pauseTask] Using floating timer time:', syncedElapsed);
        } else {
            // 没有悬浮窗，使用前端计算
            r.elapsedTime += Date.now() - r.startTime;
            // [v9.24.1] 暂停态：徽章公式在 paused 时不读 startTime，故无需对齐 startTime
            console.log('[pauseTask] Using frontend time:', r.elapsedTime);
        }

        r.isPaused = true; 
        if (!r.pauseHistory) r.pauseHistory = []; 
        r.pauseHistory.push({ pauseStart: Date.now() }); 
        
        // [v7.1.4] 旁听记录暂停事件
        logEvent(EVENT_TYPES.TASK_PAUSED, {
            taskId: taskId,
            taskName: task?.name,
            elapsedTime: r.elapsedTime
        });
        
        // [v6.5.0] 多表模式：同步暂停状态到云端
        if (isLoggedIn()) {
            DAL.updateRunningTask(taskId, r).catch(e => {
                console.error('[pauseTask] DAL.updateRunningTask failed:', e);
            });
        }
        
        saveLocalCache(); 
        updateRecentTasks(); 
        updateCategoryTasks();
    }, 50); // 50ms 延迟，等待悬浮窗更新
}

// [v7.18.3-fix] 恢复任务 - 强同步方案
function resumeTask(taskId) {
    lastLocalActionTime = Date.now();
    const r = runningTasks.get(taskId); 
    if (!r || !r.isPaused) return; 
    
    const task = tasks.find(t => t.id === taskId);
    
    // [v7.18.3-fix] 先恢复悬浮窗计时器
    if (task && window.Android && window.Android.resumeFloatingTimer) {
        try { window.Android.resumeFloatingTimer(task.name); } catch(e) { console.error(e); }
    }
    
    // [v7.18.3-fix] 等待悬浮窗更新状态
    setTimeout(() => {
        let syncedElapsed = null;
        
        // 尝试获取悬浮窗同步状态
        if (window.Android && window.Android.getFloatingTimerSyncState) {
            try {
                const syncJson = window.Android.getFloatingTimerSyncState();
                if (syncJson) {
                    const sync = JSON.parse(syncJson);
                    if (sync.taskName === task?.name && sync.action === 'resume') {
                        syncedElapsed = sync.elapsedTime;
                        console.log('[resumeTask] Got sync time from floating timer:', syncedElapsed);
                    }
                }
            } catch (e) {
                console.error('[resumeTask] Failed to get sync state:', e);
            }
        }
        
        // [v7.18.3-fix] 强同步：更新暂停历史
        if (r.pauseHistory && r.pauseHistory.length > 0) { 
            const last = r.pauseHistory[r.pauseHistory.length - 1]; 
            if (!last.pauseEnd) last.pauseEnd = Date.now(); 
        }
        
        // 如果有悬浮窗时间，更新 elapsedTime
        if (syncedElapsed !== null && syncedElapsed > 0) {
            // [v9.24.1] alignStartTime:false 因为下面会自己设 startTime = Date.now()
            applyElapsedFromSource(r, syncedElapsed, { alignStartTime: false });
            console.log('[resumeTask] Using floating timer time:', syncedElapsed);
        }

        r.startTime = Date.now();
        r.isPaused = false; 
        
        // [v9.36.3] 恢复后按剩余目标时长重新安排达标闹钟（暂停期间已取消，需重新计时）
        if (task && window.Android && window.Android.scheduleAlarmWithId) {
            let remainingMs = 0;
            // [v9.44.0] 目标统一从本次运行读取（含临时目标）
            const __targetSec = getRunTargetSeconds(task, r);
            if (__targetSec > 0) {
                remainingMs = Math.max(0, __targetSec * 1000 - (r.elapsedTime || 0));
            }
            if (remainingMs > 0) {
                try {
                    window.Android.scheduleAlarmWithId(ALARM_ID_TASK, "⏰ 任务完成", `任务 "${task.name}" 目标时间已达成！`, remainingMs);
                } catch(e) { console.error('[resumeTask] scheduleAlarmWithId failed:', e); }
            }
        } 
        
        // [v7.1.4] 旁听记录恢复事件
        logEvent(EVENT_TYPES.TASK_RESUMED, {
            taskId: taskId,
            taskName: task?.name,
            elapsedTime: r.elapsedTime
        });
        
        // [v6.5.0] 多表模式：同步恢复状态到云端
        if (isLoggedIn()) {
            DAL.updateRunningTask(taskId, r).catch(e => {
                console.error('[resumeTask] DAL.updateRunningTask failed:', e);
            });
        }
        
        saveLocalCache(); 
        updateRecentTasks(); 
        updateCategoryTasks();
    }, 50);
}

// [v9.3.2] Bug 1 修复：stopTask 静默期追踪
// 背景：v9.3.1 的"找不到 runningTask → 从原生 Service 拉回"恢复逻辑在以下场景导致任务复活：
//   1. 用户从悬浮窗进入 TimeBank 后，悬浮窗 pause 事件被 queue 在 EVENT_PREFS 中
//   2. MainActivity.checkPendingFloatingTimerAction 启动 scheduleRetry 重试
//   3. 用户在 1~3 秒窗口期内点"结束" → stopTask 在本地删除 runningTask 并请求云端删除
//   4. scheduleRetry 触发新一次 __onFloatingTimerAction('pause', ...)
//   5. runningTask 已被 stopTask 删除 → v9.3.1 恢复逻辑从原生 Service 拉回 → 任务复活
// 修复：stopTask / cancelTask 入口记录 5 秒"静默期"，期间对悬浮窗 pause/resume 事件一律 ack + 丢弃；
//      即使静默期外，恢复逻辑也改为优先查云端（云端是唯一权威源），云端无记录则丢弃。
const __STOP_TASK_SILENCE_MS = 30000;         // [v9.9.0] stopTask 后 30 秒内忽略 pause/resume 事件
const __MAX_ELAPSED_RECORD_TTL_MS = 60000;    // maxElapsed 记录保留 60 秒（防止陈旧记录持续拒绝恢复）
const __stopTaskSilenceUntil = new Map();     // taskId -> timestamp (ms) 静默期截止时间
const __recentlyStoppedMaxElapsed = new Map(); // taskId -> 累计 maxElapsed (ms)

function markStopTaskSilence(taskId, maxElapsed) {
    if (!taskId) return;
    const now = Date.now();
    __stopTaskSilenceUntil.set(taskId, now + __STOP_TASK_SILENCE_MS);
    if (typeof maxElapsed === 'number' && maxElapsed > 0) {
        __recentlyStoppedMaxElapsed.set(taskId, maxElapsed);
        setTimeout(() => {
            // 仅当 key 仍指向同一次记录时再删除（避免覆盖更新）
            if (__recentlyStoppedMaxElapsed.get(taskId) === maxElapsed) {
                __recentlyStoppedMaxElapsed.delete(taskId);
            }
        }, __MAX_ELAPSED_RECORD_TTL_MS);
    }
    setTimeout(() => {
        if (__stopTaskSilenceUntil.get(taskId) <= now + __STOP_TASK_SILENCE_MS) {
            __stopTaskSilenceUntil.delete(taskId);
        }
    }, __STOP_TASK_SILENCE_MS + 1000);
}

// [v9.17.11-fix] 主动从原生悬浮窗服务恢复 runningTasks
// 根因：WebView 重建/启动后 runningTasks 可能为空，而原生 Service 在后台持有最新状态。
//       仅依赖云端恢复太慢且可能为空（mutation queue 未 flush），必须主动从原生 Service 拉取。
async function recoverRunningTasksFromNativeService() {
    if (!window.Android || !window.Android.getAllActiveFloatingTimers) return;
    if (!tasks || !Array.isArray(tasks) || tasks.length === 0) {
        console.warn('[v9.17.11 FloatingTimer] tasks not loaded, skip native recovery');
        return;
    }
    try {
        const nativeJson = window.Android.getAllActiveFloatingTimers();
        const nativeTimers = JSON.parse(nativeJson || '[]');
        if (!Array.isArray(nativeTimers) || nativeTimers.length === 0) return;

        let changed = false;
        for (const nativeTimer of nativeTimers) {
            if (!nativeTimer.taskName) continue;
            const task = tasks.find(t => t.id === nativeTimer.taskId) || tasks.find(t => t.name === nativeTimer.taskName);
            if (!task) {
                console.warn('[v9.17.11 FloatingTimer] Native timer task not found:', nativeTimer.taskName);
                continue;
            }
            if (runningTasks.has(task.id)) {
                // [v9.17.11-fix] 已有 runningTask 时也要同步 elapsed 和 isPaused，防止状态漂移
                // [v9.24.1] 改走 applyElapsedFromSource：running 态下自动对齐 startTime，避免徽章双倍
                const localTask = runningTasks.get(task.id);
                const nativeElapsed = parseInt(nativeTimer.elapsed) || 0;
                const isPausedChanged = localTask.isPaused !== !!nativeTimer.isPaused;
                const elapsedChanged = Math.abs((localTask.elapsedTime || 0) - nativeElapsed) > 2000;
                if (elapsedChanged || isPausedChanged) {
                    if (elapsedChanged) {
                        applyElapsedFromSource(localTask, nativeElapsed);
                    }
                    localTask.isPaused = !!nativeTimer.isPaused;
                    // isPaused 变化后，可能需要重新对齐 startTime（pause → resume 场景）
                    if (!localTask.isPaused && isPausedChanged) {
                        localTask.startTime = Date.now();
                    }
                    changed = true;
                    console.log('[v9.17.11 FloatingTimer] Synced existing task from native:', task.id, 'elapsed:', nativeElapsed, 'isPaused:', localTask.isPaused);
                }
                continue;
            }

            // [v9.24.2] 防复活保护 1：stopTask/cancelTask 静默期内跳过恢复
            // 根因：stopFloatingTimer 是异步 IPC（startService），Service 中 timerMap 可能尚未移除该 timer，
            //       此时若 recoverRunningTasksFromNativeService 被 visibilitychange/onPageFinished 触发，
            //       会无条件复活已被 stopTask 删除的任务。与 __onFloatingTimerAction L5504 同源防护。
            if (__stopTaskSilenceUntil.has(task.id)) {
                const silenceUntil = __stopTaskSilenceUntil.get(task.id);
                if (Date.now() < silenceUntil) {
                    console.log('[v9.24.2 FloatingTimer] Skip recovery (silence window):', task.id);
                    continue;
                }
                __stopTaskSilenceUntil.delete(task.id);
            }

            // [v9.24.2] 防复活保护 2：原生 elapsed 未超过 stopTask 记录的 maxElapsed → 陈旧残留 timer，跳过
            // 根因：stopFloatingTimer 异常被 catch 吞掉时 timer 永远留在 Service 中，
            //       其 elapsed 不会超过 stopTask 时刻的 maxElapsed（暂停态）或仅微增（运行态）。
            const recentMax = __recentlyStoppedMaxElapsed.get(task.id) || 0;
            const nativeElapsedForCheck = parseInt(nativeTimer.elapsed) || 0;
            if (recentMax > 0 && nativeElapsedForCheck <= recentMax + 5000) {
                console.log('[v9.24.2 FloatingTimer] Skip recovery (stale timer, elapsed <= maxElapsed):', task.id,
                    'native=', nativeElapsedForCheck, 'maxElapsed=', recentMax);
                continue;
            }

            // [v9.17.11-fix] 首次恢复：从原生 Service 构建 runningTask
            const __recElapsed = parseInt(nativeTimer.elapsed) || 0;
            // [v9.44.0] 目标统一走 getRunTargetSeconds；原生状态不含临时目标秒数，
            //           纯离线恢复时该值为 0（登录态由云端 runningData 带回）
            const __recTarget = getRunTargetSeconds(task, null);
            const recovered = {
                startTime: Date.now() - __recElapsed,
                elapsedTime: __recElapsed,
                isPaused: !!nativeTimer.isPaused,
                achieved: !!nativeTimer.isTargetMet || (__recTarget > 0 && __recElapsed >= __recTarget * 1000),
                achievedTime: 0,
                tenMinReminderSent: false,
                pauseHistory: nativeTimer.isPaused ? [{ pauseStart: Date.now() }] : [],
                clientId: clientId,
                tempTargetSeconds: 0,
                nativeTimerActive: true
            };
            runningTasks.set(task.id, recovered);
            changed = true;
            console.log('[v9.17.11 FloatingTimer] Recovered from native service:', task.id, recovered);
        }
        if (changed) {
            saveLocalCache();
            updateRecentTasks();
            updateCategoryTasks();
        }
    } catch (e) {
        console.error('[v9.17.11 FloatingTimer] recoverRunningTasksFromNativeService error:', e);
    }
}

// [v9.3.1] 接收悬浮窗状态变化通知（架构重构版）
// [v9.3.2] Bug 1 修复：恢复逻辑增加静默期 + 云端权威判断
// 关键改造：
//   1. 静默期内（stopTask 后 5 秒）的事件一律 ack + 丢弃，不再触发恢复
//   2. 找不到 runningTask 时，恢复逻辑改为优先查云端（唯一权威源）
//   3. 云端无记录 → 视为"用户已停止"，丢弃事件 + ack，不再走原生 Service 兜底恢复
//   4. tasks 未加载时进入等待模式，配合 Java 侧 scheduleRetry
//   5. 完成后通过 ack 机制让原生层清理事件
//   6. 返回值："applied"=已应用 / "waiting"=等待依赖 / "ok"=已处理（ack 丢弃）
window.__onFloatingTimerAction = async function(action, taskName, elapsedMillisFromService, eventId) {
    console.log('[v9.3.2 FloatingTimer] Received action:', action, 'for task:', taskName, 'elapsed:', elapsedMillisFromService, 'eventId:', eventId);

    // 1. tasks 必须已加载
    if (!tasks || !Array.isArray(tasks) || tasks.length === 0) {
        console.warn('[v9.3.2 FloatingTimer] tasks not loaded, returning waiting');
        return 'waiting';
    }

    // 2. runningTasks 必须已初始化
    if (!runningTasks) {
        console.warn('[v9.3.1 FloatingTimer] runningTasks not initialized, returning waiting');
        return 'waiting';
    }

    // 3. 根据任务名称找到 taskId
    let task = tasks.find(t => t.name === taskName);
    if (!task) {
        // [v9.3.1] 任务名称可能因云端修改导致不匹配，尝试按近似名称匹配
        task = tasks.find(t => t.name && taskName && t.name.indexOf(taskName) >= 0);
        if (!task) {
            console.warn('[v9.3.1 FloatingTimer] Task not found by name:', taskName);
            // 即便任务不存在也要 ack，避免事件卡住
            if (eventId && window.Android.ackFloatingTimerEvent) {
                window.Android.ackFloatingTimerEvent(eventId);
            }
            return 'ok';
        }
    }

    // 3.5. [v9.3.2] Bug 1 修复：stopTask 静默期内的事件一律 ack + 丢弃
    // 防止"晚到悬浮窗事件"复活已被 stopTask 删除的任务
    if (__stopTaskSilenceUntil.has(task.id)) {
        const silenceUntil = __stopTaskSilenceUntil.get(task.id);
        if (Date.now() < silenceUntil) {
            console.log('[v9.3.2 FloatingTimer] In stopTask silence window, drop event:', action, task.id);
            if (eventId && window.Android.ackFloatingTimerEvent) {
                try {
                    window.Android.ackFloatingTimerEvent(eventId);
                } catch (e) {
                    console.error('[v9.3.2 FloatingTimer] ack failed:', e);
                }
            }
            return 'ok';
        }
        __stopTaskSilenceUntil.delete(task.id);
    }

    // 4. [v9.3.2] 重构恢复逻辑：云端是唯一权威源
    let runningTask = runningTasks.get(task.id);
    if (!runningTask) {
        console.warn('[v9.3.2 FloatingTimer] runningTask missing for', task.id, '- attempting cloud-first recovery');

        // 优先级 1：[v9.3.2] 从云端拉取（权威源，区分于 v9.3.1 误把原生 Service 当权威源导致任务复活）
        if (isLoggedIn()) {
            try {
                const cloudMap = await DAL.loadRunningTasks();
                if (cloudMap && cloudMap.has(task.id)) {
                    console.log('[v9.3.2 FloatingTimer] Recovered from cloud');
                    const cloudData = cloudMap.get(task.id);
                    runningTasks.set(task.id, cloudData);
                    runningTask = cloudData;
                    saveLocalCache();
                    // [v9.17.2] 修复：恢复路径必须刷新 UI，否则任务卡片仍显示"开始"按钮
                    // 根因：原代码只更新了 runningTasks Map 和 localStorage，但未触发 renderTaskCards
                    // 用户现象：从其他 app 通过悬浮窗回到 TimeBank 时，需要等几十秒才看到计时器
                    updateRecentTasks();
                    updateCategoryTasks();
                    // [v9.17.11-fix] WebView evaluateJavascript 不会等待 async 完成；返回 waiting 让 Java 侧 scheduleRetry 继续兜底，
                    // 同时安排 self-call 确保恢复完成后立即应用 action 并 ack，避免首次点击"任务不在运行中"。
                    setTimeout(() => __onFloatingTimerAction(action, taskName, elapsedMillisFromService, eventId), 0);
                    return 'waiting';
                } else {
                    // [v9.3.2] 关键修复：云端无记录 = 用户已停止任务 → 丢弃事件 + ack
                    // 不再走原生 Service 兜底恢复（原生 Service 仍持有已暂停的 timer 会导致任务复活）
                    console.log('[v9.3.2 FloatingTimer] Cloud has no running task for', task.id, '- user already stopped, dropping event');
                    if (eventId && window.Android.ackFloatingTimerEvent) {
                        try {
                            window.Android.ackFloatingTimerEvent(eventId);
                        } catch (e) {
                            console.error('[v9.3.2 FloatingTimer] ack failed:', e);
                        }
                    }
                    return 'ok';
                }
            } catch (e) {
                console.error('[v9.3.2 FloatingTimer] Cloud load failed, fall back to native:', e);
            }
        }

        // 优先级 2：[v9.3.2] 仅在云端查询失败（离线场景）时回退到原生 Service
        // 双重防护：原生 elapsed 必须 > maxElapsed（说明原生持有的是最新状态而非陈旧暂停）
        if (!runningTask && window.Android && window.Android.getAllActiveFloatingTimers) {
            try {
                const nativeJson = window.Android.getAllActiveFloatingTimers();
                const nativeTimers = JSON.parse(nativeJson);
                let nativeTimer = nativeTimers.find(t => t.taskId === task.id);
                if (!nativeTimer) nativeTimer = nativeTimers.find(t => t.taskName === taskName);
                if (nativeTimer && nativeTimer.elapsed > 0) {
                    // [v9.3.2] 关键检查：原生 elapsed 是否合理？
                    // 如果 maxElapsed 已记录（说明用户调用过 stopTask/cancelTask），原生 elapsed 不应 <= maxElapsed
                    const recentMax = __recentlyStoppedMaxElapsed.get(task.id) || 0;
                    if (nativeTimer.elapsed <= recentMax + 5000) { // 5 秒容差
                        console.log('[v9.3.2 FloatingTimer] Native elapsed <= maxElapsed, likely stale paused timer, drop:', task.id, 'native=', nativeTimer.elapsed, 'recentMax=', recentMax);
                        if (eventId && window.Android.ackFloatingTimerEvent) {
                            try {
                                window.Android.ackFloatingTimerEvent(eventId);
                            } catch (e) {
                                console.error('[v9.3.2 FloatingTimer] ack failed:', e);
                            }
                        }
                        return 'ok';
                    }
                    console.log('[v9.3.2 FloatingTimer] Recovered from native (offline fallback):', nativeTimer);
                    const __recTarget2 = getRunTargetSeconds(task, null);
                    const recovered = {
                        startTime: Date.now() - nativeTimer.elapsed,
                        elapsedTime: nativeTimer.elapsed,
                        isPaused: nativeTimer.isPaused,
                        achieved: nativeTimer.isTargetMet || (__recTarget2 > 0 && nativeTimer.elapsed >= __recTarget2 * 1000),
                        achievedTime: 0,
                        tenMinReminderSent: false,
                        pauseHistory: nativeTimer.isPaused ? [{ pauseStart: Date.now() }] : [],
                        clientId: clientId,
                        tempTargetSeconds: 0,
                        nativeTimerActive: true
                    };
                    runningTasks.set(task.id, recovered);
                    runningTask = recovered;
                    saveLocalCache();
                    // [v9.17.2] 修复：原生层兜底恢复路径同样必须刷新 UI（见 cloud-first 分支注释）
                    updateRecentTasks();
                    updateCategoryTasks();
                    // [v9.17.11-fix] 同 cloud-first 分支：返回 waiting + 安排 self-call，确保 action 被应用并 ack
                    setTimeout(() => __onFloatingTimerAction(action, taskName, elapsedMillisFromService, eventId), 0);
                    return 'waiting';
                }
            } catch (e) {
                console.error('[v9.3.2 FloatingTimer] getAllActiveFloatingTimers error:', e);
            }
        }

        // 如果还是找不到，标记为"waiting"让 Java 侧重试，避免事件丢失
        if (!runningTask) {
            console.warn('[v9.3.2 FloatingTimer] Recovery failed, still waiting for data sources');
            return 'waiting';
        }
    }

    console.log('[v9.3.1 FloatingTimer] Found task:', task.id, 'isPaused:', runningTask.isPaused, 'elapsed:', runningTask.elapsedTime);

    // 5. 强同步：直接使用原生层的权威时长
    if (elapsedMillisFromService && elapsedMillisFromService > 0) {
        const serviceElapsed = parseInt(elapsedMillisFromService);
        console.log('[v9.3.1 FloatingTimer] Strong sync from native:', serviceElapsed);
        // [v9.24.1] 走 applyElapsedFromSource：running 态下自动对齐 startTime，避免徽章双倍
        applyElapsedFromSource(runningTask, serviceElapsed);
    }

    // 6. 执行动作（不调用 pauseTask/resumeTask 以避免循环）
    if (action === 'pause' && !runningTask.isPaused) {
        console.log('[v9.3.1 FloatingTimer] Auto-pausing task from floating timer');
        lastLocalActionTime = Date.now();
        runningTask.isPaused = true;
        if (!runningTask.pauseHistory) runningTask.pauseHistory = [];
        runningTask.pauseHistory.push({ pauseStart: Date.now() });

        logEvent(EVENT_TYPES.TASK_PAUSED, {
            taskId: task.id,
            taskName: task.name,
            elapsedTime: runningTask.elapsedTime
        });

        if (isLoggedIn()) {
            DAL.updateRunningTask(task.id, runningTask).catch(e => {
                console.error('[v9.3.1 FloatingTimer] DAL.updateRunningTask failed:', e);
            });
        }
        saveLocalCache();
        updateRecentTasks();
        updateCategoryTasks();
    } else if (action === 'resume' && runningTask.isPaused) {
        console.log('[v9.3.1 FloatingTimer] Auto-resuming task from floating timer');
        lastLocalActionTime = Date.now();

        if (runningTask.pauseHistory && runningTask.pauseHistory.length > 0) {
            const last = runningTask.pauseHistory[runningTask.pauseHistory.length - 1];
            if (!last.pauseEnd) last.pauseEnd = Date.now();
        }
        runningTask.startTime = Date.now();
        runningTask.isPaused = false;

        logEvent(EVENT_TYPES.TASK_RESUMED, {
            taskId: task.id,
            taskName: task.name,
            elapsedTime: runningTask.elapsedTime
        });

        if (isLoggedIn()) {
            DAL.updateRunningTask(task.id, runningTask).catch(e => {
                console.error('[v9.3.1 FloatingTimer] DAL.updateRunningTask failed:', e);
            });
        }
        saveLocalCache();
        updateRecentTasks();
        updateCategoryTasks();
    } else if (action === 'stop') {
        // [v9.3.1] 显式 stop 事件：原生层主动停了 timer
        console.log('[v9.3.1 FloatingTimer] Auto-stopping task from floating timer');
        runningTask._nativeStopSignal = Date.now();
    } else {
        console.log('[v9.3.1 FloatingTimer] No action needed. action:', action, 'isPaused:', runningTask.isPaused);
    }

    // 7. [v9.3.1] 完成后回传 ack，让原生层清理该事件
    if (eventId && window.Android && window.Android.ackFloatingTimerEvent) {
        try {
            window.Android.ackFloatingTimerEvent(eventId);
        } catch (e) {
            console.error('[v9.3.1 FloatingTimer] ack failed:', e);
        }
    }
    return 'applied';
};

// [v9.3.1] 检查待处理的悬浮窗操作（应用从后台恢复时）
// 拉模型：直接调原生层 getAllPendingFloatingTimerEvents()，替代旧的 getPendingFloatingTimerAction()
async function checkPendingFloatingTimerAction() {
    if (!window.Android) {
        console.log('[v9.3.1 FloatingTimer] Native bridge not available');
        return;
    }

    try {
        // [v9.17.11-fix] 先主动从原生 Service 恢复 runningTasks，确保后续事件处理有状态可依赖
        await recoverRunningTasksFromNativeService();

        let events = [];

        // 优先用新接口
        if (window.Android.getAllPendingFloatingTimerEvents) {
            const json = window.Android.getAllPendingFloatingTimerEvents();
            if (json && json.trim() !== '') {
                events = JSON.parse(json);
            }
        }
        // 兜底用旧接口（兼容老版本原生层）
        else if (window.Android.getPendingFloatingTimerAction) {
            const json = window.Android.getPendingFloatingTimerAction();
            if (json && json.trim() !== '') {
                const pending = JSON.parse(json);
                events = [pending];
            }
        }

        console.log('[v9.3.1 FloatingTimer] Found', events.length, 'pending event(s)');

        // 逐条处理（await 保证顺序）
        for (const evt of events) {
            if (evt.action && evt.taskName) {
                try {
                    await window.__onFloatingTimerAction(evt.action, evt.taskName, evt.elapsed || 0, evt.eventId || '');
                } catch (e) {
                    console.error('[v9.3.1 FloatingTimer] Error processing event:', e);
                }
            }
        }
    } catch (e) {
        console.error('[v9.3.1 FloatingTimer] checkPendingFloatingTimerAction error:', e);
    }
}

async function cancelTask(taskId) {
    const task = tasks.find(t => t.id === taskId);
    const r = runningTasks.get(taskId);

    // [v9.3.2] Bug 1 修复：cancelTask 入口记录静默期与 maxElapsed
    // 防止"晚到悬浮窗事件"复活已被 cancel 的任务（v9.3.1 已知问题）
    if (r) {
        const maxElapsed = (r.elapsedTime || 0) + (r.isPaused ? 0 : Date.now() - r.startTime);
        markStopTaskSilence(taskId, maxElapsed);
    }

    // [v9.3.1] 关键修复：优先用原生 Service 的权威时长（解决 JS 时钟漂移 / WebView 暂停期间时长不准）
    let elapsedTime;
    let usedNativeTime = false;
    if (task && window.Android && window.Android.getTimerElapsedByName) {
        try {
            const nativeElapsed = window.Android.getTimerElapsedByName(task.name);
            if (nativeElapsed >= 0) {
                elapsedTime = nativeElapsed;
                usedNativeTime = true;
                console.log('[v9.3.1 cancelTask] Using native elapsed time:', elapsedTime);
            }
        } catch(e) {
            console.error('[v9.3.1 cancelTask] getTimerElapsedByName failed:', e);
        }
    }
    // 兜底：用 JS 自己算的
    if (!usedNativeTime && r) {
        elapsedTime = r.elapsedTime + (r.isPaused ? 0 : Date.now() - r.startTime);
    } else if (!usedNativeTime) {
        elapsedTime = 0;
    }
    const totalSeconds = Math.floor(elapsedTime / 1000);

    logEvent(EVENT_TYPES.TASK_CANCELLED, {
        taskId: taskId,
        taskName: task?.name,
        elapsedTime: elapsedTime
    });

    if (task && window.Android && window.Android.stopFloatingTimer) {
        try {
            window.Android.stopFloatingTimer(task.name);
        } catch(e) { console.error(e); }
    }

    // [v7.30.6] 删除：取消任务不创建任何交易记录（符合"取消=关闭任务无记录"原则）
    
    // [v7.37.0] 修复：取消任务时清除 achieved 状态，防止后续可能的提醒触发
    if (r) {
        r.achieved = false;
        r.achievedTime = 0;
        r.tenMinReminderSent = false;
    }

    // [v7.37.0] 修复：取消Android端已设置的定时闹钟，防止取消后仍在原定时间发出提醒
    // [v9.36.3] 改用统一接口：同时取消 ID 闹钟并关闭已响铃声
    if (window.Android && window.Android.cancelTaskAlarm) {
        try {
            window.Android.cancelTaskAlarm();
        } catch(e) { console.error('[cancelTask] cancelTaskAlarm failed:', e); }
    }

    runningTasks.delete(taskId);

    // [v9.0.9] 关键修复：在调用云端 stopTask 前先保存本地缓存，防止杀进程后任务复活
    await saveLocalCache();

    if (isLoggedIn()) {
        DAL.stopTask(taskId).catch(e => {
            console.error('[cancelTask] DAL.stopTask failed:', e);
        });
    }
    updateRecentTasks();
    updateCategoryTasks();
}

async function stopTask(taskId, fromVoice = false) {
    // [v9.36.2] fromVoice：语音指令结束=true（需气泡反馈确认执行）；手动按钮结束=false（界面已有反馈，弹气泡反而冗余）
    console.log('[stopTask] called with taskId:', taskId, 'fromVoice:', fromVoice);
    lastLocalActionTime = Date.now(); // [v8.2.17] 记录用户操作，保护窗口
    const taskIndex = tasks.findIndex(t => t.id === taskId);
    const runningTask = runningTasks.get(taskId);
    console.log('[stopTask] taskIndex:', taskIndex, 'runningTask:', runningTask);
    if (taskIndex === -1 || !runningTask) return;
    console.log('[stopTask] continuing...');
    const task = tasks[taskIndex];

    // [v9.3.2] Bug 1 修复：stopTask 入口记录静默期与 maxElapsed
    // 防止"晚到悬浮窗事件"在 1~3 秒重试窗口期内复活已被停止的任务（v9.3.1 已知问题）
    // 优先用原生 Service 权威时长作为 maxElapsed（更精确），失败时回退到 JS 计算
    let silenceMaxElapsed = (runningTask.elapsedTime || 0) + (runningTask.isPaused ? 0 : Date.now() - runningTask.startTime);
    if (window.Android && window.Android.getTimerElapsedByName) {
        try {
            const nativeElapsed = window.Android.getTimerElapsedByName(task.name);
            if (typeof nativeElapsed === 'number' && nativeElapsed >= 0) {
                silenceMaxElapsed = nativeElapsed;
            }
        } catch(e) { /* 取不到就走 JS 计算 */ }
    }
    markStopTaskSilence(taskId, silenceMaxElapsed);

    const stopEventTime = new Date();
    if (window.Android && window.Android.stopFloatingTimer) {
        try {
            window.Android.stopFloatingTimer(task.name);
        } catch(e) { console.error("Float stop failed", e); }
    }

    // [v9.36.3] 结束任务：立即取消达标闹钟并关闭正在响的铃声，实现"结束后铃声立即关闭"
    if (window.Android && window.Android.cancelTaskAlarm) {
        try {
            window.Android.cancelTaskAlarm();
        } catch(e) { console.error('[stopTask] cancelTaskAlarm failed:', e); }
    }

    // [v9.3.1] 关键修复：优先用原生 Service 的权威时长（解决 JS 时钟漂移）
    let totalSeconds;
    let usedNativeTime = false;
    if (window.Android && window.Android.getTimerElapsedByName) {
        try {
            const nativeElapsed = window.Android.getTimerElapsedByName(task.name);
            // 只在原生返回有效值（>0 或任务本身刚开始 == 0）时采用，否则走 JS 兜底
            if (nativeElapsed >= 0) {
                totalSeconds = Math.floor(nativeElapsed / 1000);
                usedNativeTime = true;
                console.log('[v9.3.1 stopTask] Using native elapsed time:', nativeElapsed, 'ms =', totalSeconds, 's');
            }
        } catch(e) {
            console.error('[v9.3.1 stopTask] getTimerElapsedByName failed:', e);
        }
    }
    // 兜底：用 JS 自己算的（如果原生未拿到或抛错）
    if (!usedNativeTime) {
        totalSeconds = Math.floor((runningTask.elapsedTime + (runningTask.isPaused ? 0 : Date.now() - runningTask.startTime)) / 1000);
    }
    const pauseHistory = runningTask.pauseHistory || [];

    console.log('[stopTask] deleting from runningTasks, totalSeconds:', totalSeconds);
    runningTasks.delete(taskId);
    console.log('[stopTask] runningTasks.has(taskId) after delete:', runningTasks.has(taskId));
    task.lastUsed = Date.now();

    // [v9.0.9] 关键修复：在调用云端 stopTask 前先保存本地缓存
    // 根因：长时间运行的计时任务结束后，如果用户在 saveLocalCache 完成前杀进程/切后台，
    // 本地缓存中的 runningTasks 仍包含已结束的任务。下次启动时 applyDataState 从本地缓存恢复，
    // 该任务被"复活"。用户再次点击取消时，DAL.stopTask 发现云端已不存在，报 1003 错误。
    await saveLocalCache();

    if (isLoggedIn()) {
        // [v9.0.5] 传入 taskData 快照用于 onRollback 恢复（之前用 _id 字符串导致任务"复活"时数据损坏）
        await DAL.stopTask(taskId, runningTask).catch(e => {
            console.error('[stopTask] DAL.stopTask cloud delete failed:', e);
        });
    }

    if (totalSeconds > 0) {
        if (task.type === 'continuous') {
            let baseEarnedTime = Math.floor(totalSeconds * task.multiplier);
            const hours = Math.floor(totalSeconds / 3600);
            const minutes = Math.floor((totalSeconds % 3600) / 60);
            const seconds = totalSeconds % 60;
            let timeStr = '';
            if (hours > 0) timeStr += `${hours}小时`;
            if (minutes > 0) timeStr += `${minutes}分钟`;
            if (seconds > 0 || timeStr === '') timeStr += `${seconds}秒`;
            if (timeStr === '0秒') timeStr = '0分钟';
            let earnedTimeDescription = ` (${timeStr} × ${task.multiplier})`;
            // [v9.44.0] 本次临时目标：只写描述与达标提示，金额/习惯判定一律不变
            const __tempTargetSec = (task.type === 'continuous' && (runningTask.tempTargetSeconds || 0) > 0)
                ? Math.floor(runningTask.tempTargetSeconds) : 0;
            if (__tempTargetSec > 0) {
                const __tempMet = runningTask.achieved || totalSeconds >= __tempTargetSec;
                earnedTimeDescription += ` · 临时目标${formatTime(__tempTargetSec, false).replace(/0秒$/, '').trim()} · ${__tempMet ? '达标' : '未达标'}`;
            }
            // [v9.45.0] 计时类用开始时刻判时限（含暂停区间反推的真实起点）
            const __runTiming = buildRunTiming(stopEventTime.getTime(), totalSeconds, pauseHistory);
            const __judgeMs = __runTiming.startMs;
            const __deadlineLate = tbDeadlineEvaluate(task, __judgeMs, getLocalDateString(stopEventTime)).onTime === false;
            // [v9.44.0] 奖励判定只看任务级目标，临时目标不影响金额
            const targetMet = hasGoal(task) && totalSeconds >= task.goal.value;
            // [v9.45.0] 目标加成单独记账：超时只对基础打五折，加成归 0
            let __goalBonusRaw = 0;

            if (targetMet) {
                const goalBonus = Number(task.goal.bonus) || 0;
                __goalBonusRaw = goalBonus;
                baseEarnedTime += goalBonus;
                // 超时不发目标加成 → 描述里也不出现「达标奖励」
                if (goalBonus > 0 && !__deadlineLate) earnedTimeDescription += ` + ${formatTime(goalBonus)} 达标奖励`;
            }

            if (task.isHabit) {
                const todayStr = getLocalDateString(new Date());
                const completionsToday = transactions.filter(t => t.taskId === taskId && getLocalDateString(t.timestamp) === todayStr).length;
                if (completionsToday >= (task.habitDetails.dailyLimit || Infinity)) {
                    showAlert('已达到此习惯的每日完成上限');
                } else {
                    // [v7.39.7] 习惯任务必须走 processHabitCompletion（包含连胜重建+奖励判定），不受 targetMet 影响
                    // [v9.37.2] 但要把「本次是否达标 / 实际时长」写进交易，供 rebuildHabitStreak 判定是否计入习惯次数
                    await processHabitCompletion(task, baseEarnedTime, stopEventTime, earnedTimeDescription, pauseHistory, {
                        rawSeconds: Math.floor(totalSeconds),
                        targetMet: hasGoal(task) ? !!targetMet : undefined,
                        goalBonus: __goalBonusRaw,
                        judgeMs: __judgeMs
                    });
                }
            } else {
                const isTargetNotMet = hasGoal(task) && !targetMet;
                // [通知格式改造] 透传计时信息，通知展示 起止时刻 · 用时 · ±入账量
                await processNormalCompletion(task, baseEarnedTime, earnedTimeDescription, stopEventTime, pauseHistory, {
                    isTargetNotMet,
                    timing: __runTiming,
                    goalBonus: __goalBonusRaw,
                    judgeMs: __judgeMs
                });
            }
        } else if (task.type === 'continuous_redeem') {
            const isNegativeBalance = currentBalance < 0;
            const multiplier = task.multiplier || 1;

            // [v7.31.1] 修复：使用本地日期而非UTC日期进行配额计算
            const localDateStr = getLocalDateString(new Date());
            const spendCalc = calculateAutoDetectSpendByHabitMode(task, totalSeconds, localDateStr, 'stop');
            const baseAdjustedSeconds = Math.max(0, Math.round(spendCalc?.baseSeconds || 0));
            // [v9.34.0] 负余额惩罚已全面取消，直接用统一消费倍率
            const prePenaltySeconds = Math.floor(baseAdjustedSeconds * getSpendMultiplier());
            const finalCost = prePenaltySeconds;

            // [v7.31.1] 修复：格式化时长为可读格式（xx分xx秒）
            const formattedDuration = formatTimeNoSeconds(totalSeconds).replace(/小时0分钟$/, '小时');

            // 构建描述文本
            let timeDesc = '';
            if (spendCalc.mode === 'quota') {
                const withinMins = Math.round((spendCalc.quotaWithinSeconds || 0) / 60);
                const overMins = Math.round((spendCalc.quotaOverSeconds || 0) / 60);
                // [v7.30.5] 修复：正确处理三种额度情况
                if (overMins > 0 && withinMins > 0) {
                    // 情况2：部分额度内，部分额度外
                    const withinPercent = Math.round((spendCalc.quotaWithinSeconds || 0) / totalSeconds * 100);
                    timeDesc = ` (额度内${withinMins}分钟×50% + 超出${overMins}分钟×200%)`;
                } else if (overMins > 0) {
                    // 情况3：完全额度外
                    timeDesc = ` (超出${overMins}分钟×200%)`;
                } else {
                    // 情况1：完全额度内
                    timeDesc = ` (额度内${withinMins}分钟×50%)`;
                }
            } else if (spendCalc.mode === 'dynamic') {
                const dynPct = Math.round(spendCalc.dynamicRatePercent || 0);
                timeDesc = ` (动态倍率≈${dynPct}%)`;
            }
            const penaltyDesc = isNegativeBalance ? ' (负余额预警)' : '';

            // [v9.38.0-fix] 修复余额重复计账：扣费由下方 addTransaction(type:'spend') 统一处理，此处不再重复扣减
            task.completionCount = (task.completionCount || 0) + 1;
            task.lastUsed = Date.now();
            addTransaction({
                type: 'spend',
                taskId: task.id,
                taskName: task.name,
                amount: finalCost,
                description: `连续消费: ${task.name} (${formattedDuration} × ${multiplier})${timeDesc}${getSpendMultiplier() !== 1.0 ? ` ×${getSpendMultiplier()} (${getSpendMultiplierTag()})` : ''}`,
                // [v9.34.x-fix] 记录原始使用时长：amount 含配额折扣/翻倍效果，
                // 展示层与配额用量统计必须基于原始时长，而非从 amount 反推
                rawSeconds: totalSeconds,
                // [v9.41.2] 持久化暂停历史：每日详情第三行要展示「开始~结束」区间，
                // 有暂停时必须把暂停时长加回才能还原真实起点（与计时奖励类记录一致）
                pauseHistory: pauseHistory,
                negativeBalanceWarning: isNegativeBalance,
                negativeBalancePenaltyApplied: false,
                clientId: clientId // [v7.37.5] 添加设备标识
            });
            // [v9.1.0] dailyChanges 由云端 tb_daily 推送，删除本地写入
            // [v7.33.1] 同步任务到云端，防止 Watch update 覆盖本地 completionCount
            if (isLoggedIn() && typeof DAL?.saveTask === 'function') {
                DAL.saveTask(task).catch(err => console.error('[stopTask.continuous_redeem] 任务同步失败:', err));
            }
            // [通知格式改造] 起止时刻 · 用时 · -消费入账量（额度/倍率说明不再进通知，仍保留在交易描述里）
            showNotification(`⏹️ 已结束 · ${task.name}`, buildContinuousNotifyBody(buildRunTiming(stopEventTime.getTime(), totalSeconds, pauseHistory), finalCost, true), 'task');
        }
    } else {
        logEvent(EVENT_TYPES.TASK_STOPPED, {
            taskId: task.id,
            taskName: task.name,
            taskType: task.type,
            elapsedSeconds: totalSeconds,
            earnedAmount: 0,
            targetMet: false,
            pauseHistory: pauseHistory
        });
        recordLocalEvent(EVENT_TYPES.TASK_STOPPED, {
            taskId: task.id,
            taskName: task.name,
            taskType: task.type,
            elapsedSeconds: totalSeconds,
            earnedAmount: 0,
            targetMet: false
        }, stopEventTime.toISOString());
    }

    if (task.reminderDetails && task.reminderDetails.status === 'pending' && !task.reminderDetails.isRecurring) {
        task.reminderDetails.status = 'triggered';
    }

    // [v8.2.3] 修复：补偿同步改为后台异步，不再阻塞 UI 刷新
    // 根因：后台返回后 Watch 断连时，await checkAndRebuildWatchers 会阻塞数秒，
    // 导致用户看到"计时器已停但任务未结束、余额未更新"的僵死状态
    // [v9.0.9] 注意：saveLocalCache 已在 stopTask 开头调用，此处保留是为了确保
    // addTransaction 等后续操作后的状态也被持久化
    await saveLocalCache();

    // [v9.30.0] 结束任务动画（运行中卡必为标准卡）：中性收敛脉冲 + 「⏹ 结束 · 实测时长 · ±入账」徽章。
    // 必须在 updateAllUI() 之前调用（此时运行卡 DOM 仍在原位）；入账/扣费金额取本次新交易（transactions[0] 为最新）。
    if (typeof _celebrateTaskStop === 'function') {
        let animAmount = 0;
        const lastTx = (typeof transactions !== 'undefined' && transactions.length) ? transactions[0] : null;
        if (lastTx && lastTx.taskId === taskId && !lastTx.undone) {
            animAmount = (lastTx.type === 'earn') ? (lastTx.amount || 0) : -(lastTx.amount || 0);
        }
        _celebrateTaskStop(taskId, totalSeconds, animAmount);
    }

    updateAllUI(); // 立即刷新 UI，让用户看到任务已结束、余额已更新

    // [v9.36.0] Time Bot 结束反馈：S/A 分级
    // [v9.36.2] fromVoice 区分来源：仅语音结束时弹气泡确认执行；手动按钮结束只保留视觉反馈
    // S 级（圆满收工）= 兴奋+转圈+粒子；A 级 = 轻鸣。逻辑在 time-bot.js 的 onStop
    if (window.TimeBot && typeof window.TimeBot.onStop === 'function') {
        try { window.TimeBot.onStop(task, totalSeconds, fromVoice); } catch (e) { /* 忽略 */ }
    }

    // [v7.33.10] 任务结束后检查 Watch 状态，如有断连则后台触发补偿同步
    // [v8.2.3] 改为异步执行，不阻塞主流程和交互反馈
    // [v8.2.6] 如果正在从休眠恢复，跳过补偿同步（恢复流程已包含重建）
    if (isLoggedIn() && typeof watchConnected === 'object' && !isRecoveringFromHibernate) {
        const hasDisconnected = Object.values(watchConnected).some(v => !v);
        if (hasDisconnected) {
            console.log('[stopTask] 检测到 Watch 断连，后台触发补偿同步以确保数据一致');
            // [v9.10.1] 如果 mutation 队列有 pending 数据，跳过 checkAndRebuildWatchers 的 loadAll
            //           全量加载会覆盖本地的乐观更新（runningTasks 删除、交易新增、余额变更），
            //           只重建 Watch + 增量同步，让 flushMutationQueue / Watch onChange 后续收敛
            const hasPending = typeof mutationQueue !== 'undefined'
                && Array.isArray(mutationQueue) && mutationQueue.length > 0;
            const syncFn = hasPending
                ? (DAL.subscribeAll().then(() => reconcileCloudAfterWatch('stopTask')))
                : checkAndRebuildWatchers(true).then(() => reconcileCloudAfterWatch('stopTask'));
            if (hasPending) {
                console.log('[v9.10.1] mutation 队列待处理，跳过全量加载，仅增量同步');
            }
            syncFn.then(() => {
                console.log('[stopTask] 后台补偿同步完成');
                updateAllUI();
            }).catch(e => {
                console.warn('[stopTask] 后台补偿同步失败:', e?.message || e);
            });
        }
    }
}

async function redeemTask(taskId) {
    try {
        lastLocalActionTime = Date.now();
        const taskIndex = tasks.findIndex(t => t.id === taskId);
        if (taskIndex === -1) return;
        const task = tasks[taskIndex];

        const isNegativeBalance = currentBalance < 0;
        const baseCost = task.consumeTime;
        // [v7.24.0] 习惯戒除额度模式计算
        const quotaMode = task.isHabit && task.habitDetails ? (task.habitDetails.quotaMode || 'none') : 'none';
        const quotaCount = task.isHabit && task.habitDetails ? (task.habitDetails.targetCountInPeriod || 0) : 0;
        const usedCount = (quotaMode === 'quota' && quotaCount > 0) ? getQuotaPeriodUsage(task) : 0;
        let quotaCost = baseCost;
        let quotaDesc = '';
        if (quotaMode === 'quota' && quotaCount > 0) {
            quotaCost = calculateQuotaSpendInstant(quotaCount, usedCount, baseCost);
            if (usedCount < quotaCount) {
                quotaDesc = ' (额度内50%)';
            } else {
                quotaDesc = ' (超出额度200%)';
            }
        }
        // [v9.34.0] 统一消费倍率：turbo 下 ×1.5（负余额惩罚已全面取消）
        const spendMult = getSpendMultiplier(); // turbo=1.5，否则 1.0
        const preHolidayCost = Math.floor(quotaCost * spendMult);
        const finalCost = preHolidayCost;
        const penaltyDesc = isNegativeBalance ? ' (负余额预警)' : '';
        let description = `兑换项目: ${task.name} (${formatTimeNoSeconds(baseCost).replace(/小时0分钟$/, '小时')})${quotaDesc}`;

        // [v9.17.2] 拉起关联应用：PWA 走 appScheme，Android 走原生 launchApp
        launchAssociatedApp(task);

        if (spendMult !== 1.0) {
            description += ` ×${spendMult} (${getSpendMultiplierTag()})`;
        }

        task.completionCount = (task.completionCount || 0) + 1;
        task.lastUsed = Date.now();
        addTransaction({
            type: 'spend',
            taskId: task.id,
            taskName: task.name,
            amount: finalCost,
            description: description,
            negativeBalanceWarning: isNegativeBalance,
            negativeBalancePenaltyApplied: false,
            // [导出格式 v2] 原始量 = 任务配置的基础消耗（不含额度定价与倍率）；
            // amount 为计价结果，倍率/额度信息见 description 与 balanceAdjust
            quantitySeconds: baseCost,
            durationSource: 'user',
            clientId: clientId // [v7.37.5] 添加设备标识
        });

        if (task.reminderDetails && task.reminderDetails.status === 'pending' && !task.reminderDetails.isRecurring) {
            task.reminderDetails.status = 'triggered';
        }

        await saveLocalCache();
        // [v7.33.1] 同步任务到云端，防止 Watch update 事件覆盖本地 completionCount 变更
        if (typeof DAL?.saveTask === 'function') {
            DAL.saveTask(task).catch(err => {
                console.error('[redeemTask] 任务云端同步失败:', err);
            });
        }
        // [v9.32.0] 消费任务兑换结算动画：在 updateAllUI() 之前调用，此时卡片 DOM 仍在原位
        if (typeof _celebrateTaskRedeem === 'function') {
            _celebrateTaskRedeem(taskId);
        }

        updateAllUI();
        // [通知格式改造] 按次类：完成时刻 · -消费入账量（额度/预警说明不再进通知，仍保留在交易描述里）
        showNotification(`🎁 兑换成功 · ${task.name}`, `${formatNotifyClock(Date.now())} 兑换 · -${formatTime(finalCost)}`, 'task');
    } catch (e) {
        console.error('[redeemTask] error:', e);
    }
}

// --- History Modal and Undo ---

// [v5.5.2] 获取补录类型信息（图标和标签）
// 🤖 自动补录：系统自动检测并补录漏记录
// 🔧 自动修正：系统自动检测并修正多记录
// 📆 手动补录：用户手动补录过往记录
function getBackdateTypeInfo(transaction) {
    if (!transaction.isBackdate && !transaction.isAutoDetected) {
        return { icon: '', label: '' };
    }
    if (transaction.isAutoDetected) {
        if (transaction.autoDetectType === 'correction') {
            // 系统自动修正多记录
            return { icon: '🔧', label: '自动修正' };
        } else {
            // 系统自动补录漏记录
            return { icon: '🤖', label: '自动补录' };
        }
    }
    // 用户手动补录
    return { icon: '📆', label: '手动补录' };
}

// [v4.5.1] Reworked showTaskHistory to initialize views
function showTaskHistory(taskId) { 
    const task = tasks.find(t => t.id === taskId); 
    if (!task) return; 
    currentHistoryTask = task; 
    
    // [v4.5.0] Reset states
    currentHistoryView = 'list';
    currentHistoryCalendarDate = new Date();
    currentHistorySelectedDate = null; // [v5.1.0] Reset selected date filter
    
    document.getElementById('historyModalTitle').textContent = `${task.name} - 历史记录`; 
    
    // Render list view by default
    const listContainer = document.getElementById('historyContentList'); 
    const taskTransactions = transactions
        .filter(t => t.taskId === taskId && !t.undone)
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)); 

    // 屏幕时间有独立卡片，不在任务历史中展示
    if (task.type === 'screen_time') {
        listContainer.innerHTML = '<div class="empty-message">屏幕时间使用专属卡片展示，不在任务历史中显示</div>';
    } else if (taskTransactions.length === 0) {
        listContainer.innerHTML = '<div class="empty-message">暂无历史记录</div>'; 
    } else { 
        listContainer.innerHTML = taskTransactions.map(transaction => { 
            const isPositive = transaction.type === 'earn' || (!transaction.type && transaction.amount > 0);
            const amount = Math.abs(transaction.amount);

            // 使用统一解析规则，分离标题与详情
            const parsed = parseTransactionDescription(transaction);
            let title = parsed.title;
            const detail = parsed.detail;
            const hasWarning = parsed.warning;

            // [v5.8.0] 新图标组合逻辑：
            // ⚠️ 警告（余额不足）> ⭐ 习惯奖励 > 🎯 达标 > 🤖/🔧/📆 补录类型
            // 自动补录用🤖，自动修正用🔧，手动补录用📆
            let iconPrefix = '';
            if (hasWarning) iconPrefix += '⚠️';
            if (parsed.hasHabitBonus) iconPrefix += '⭐';
            if (parsed.isTarget && parsed.icon === '🎯') iconPrefix += '🎯';
            // 使用 parsed.icon 来区分自动补录(🤖)、自动修正(🔧)、手动补录(📆)
            if (parsed.icon === '🤖' || parsed.icon === '🔧') {
                iconPrefix += parsed.icon;
            } else if (parsed.isBackdate) {
                iconPrefix += '📆';
            }
            if (iconPrefix) iconPrefix += ' ';
            title = iconPrefix + title;

            // [v9.38.0] 展示用真实发生时刻；时刻未知则显示 —:—
            const dateTimeStr = formatRecordTime(transaction);

            return `<div class="history-item" id="history-item-${transaction.id}">
                        <div class="history-info" title="${transaction.description}">
                            <div class="history-description">
                                <div class="desc-line-1">${title}</div>
                                ${detail ? `<div class="desc-line-2">${detail}</div>` : ''}
                            </div>
                            <div class="history-time">${dateTimeStr}</div>
                        </div>
                        <div class="history-amount-wrapper">
                            <div class="history-amount ${isPositive ? 'positive' : 'negative'}">${isPositive ? '+' : '-'}${formatTime(amount)}</div>
                        </div>
                        <button class="undo-btn" onclick="undoTransaction('${transaction.id}')" title="撤回此条记录">撤回</button>
                    </div>`; 
        }).join(''); 
    }
    
    // [v5.1.0] Render both calendar and list views (combined view)
    renderTaskActivityCalendar();
    
    document.getElementById('historyModal').classList.add('show'); 
}

// [v4.5.1] New function to render the task-specific activity calendar
function renderTaskActivityCalendar() {
    const container = document.getElementById('historyContentCalendar');
    if (!currentHistoryTask) {
        container.innerHTML = '<div class="empty-message">错误：未找到任务</div>';
        return;
    }

    const task = currentHistoryTask;
    
    // [v4.5.0] 性能优化: 仅筛选一次
    const taskTransactions = transactions.filter(t => t.taskId === task.id && !t.undone);

    // 1. 聚合数据
    const dailyData = new Map();
    const isCountBased = ['reward', 'instant_redeem'].includes(task.type);
    const isEarn = ['reward', 'continuous'].includes(task.type);
    
    taskTransactions.forEach(t => {
        const localDateStr = getLocalDateString(t.timestamp);
        if (!dailyData.has(localDateStr)) {
            dailyData.set(localDateStr, { count: 0, amount: 0 });
        }
        const dayData = dailyData.get(localDateStr);
        dayData.count++;
        dayData.amount += t.amount;
    });

    // 2. 准备日历
    const year = currentHistoryCalendarDate.getFullYear();
    const month = currentHistoryCalendarDate.getMonth();
    const firstDayOfMonth = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    // 3. 渲染导航
    let navHTML = `<div class="report-header" style="margin-bottom: var(--space-lg);">
        <h2 class="report-title" style="font-size: 1rem;">${year}年 ${month + 1}月</h2>
        <div class="heatmap-nav">
            <button id="taskCalPrevMonth" onclick="navigateTaskCalendar(-1)">&lt;</button>
            <button id="taskCalNextMonth" onclick="navigateTaskCalendar(1)">&gt;</button>
        </div>
    </div>`;
    
    // 4. 渲染网格
    let gridHTML = `<div class="heatmap-grid-wrapper">
        <div class="heatmap-weekdays">
            <span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span>
        </div>
        <div class="heatmap-grid">`;
    
    for (let i = 0; i < firstDayOfMonth; i++) {
        gridHTML += `<div class="heatmap-spacer"></div>`;
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const currentDate = new Date(year, month, day);
        const localDateStr = getLocalDateString(currentDate);
        const data = dailyData.get(localDateStr);
        
        let colorClass = '';
        let title = `${localDateStr}`;

        if (data) {
            if (isCountBased) {
                // 阈值: 1, 2, 3+
                if (isEarn) {
                    if (data.count === 1) colorClass = 'task-cal-green-1';
                    else if (data.count === 2) colorClass = 'task-cal-green-2';
                    else if (data.count >= 3) colorClass = 'task-cal-green-3';
                } else {
                    if (data.count === 1) colorClass = 'task-cal-red-1';
                    else if (data.count === 2) colorClass = 'task-cal-red-2';
                    else if (data.count >= 3) colorClass = 'task-cal-red-3';
                }
                title += `: 完成 ${data.count} 次`;
            } else {
                // 阈值: <1h (0-3599s), 1-3h (3600-10800s), >3h (10801s+)
                if (isEarn) {
                    if (data.amount > 0 && data.amount < 3600) colorClass = 'task-cal-green-1';
                    else if (data.amount >= 3600 && data.amount <= 10800) colorClass = 'task-cal-green-2';
                    else if (data.amount > 10800) colorClass = 'task-cal-green-3';
                } else {
                    if (data.amount > 0 && data.amount < 3600) colorClass = 'task-cal-red-1';
                    else if (data.amount >= 3600 && data.amount <= 10800) colorClass = 'task-cal-red-2';
                    else if (data.amount > 10800) colorClass = 'task-cal-red-3';
                }
                title += `: 累计 ${formatTime(data.amount)}`;
            }
        }

        gridHTML += `<div class="heatmap-day" title="${title}" onclick="filterHistoryByDate('${localDateStr}')" style="cursor: pointer;">
                        <div class="heatmap-day-content ${colorClass}">${day}</div>
                     </div>`;
    }
    gridHTML += `</div></div>`;
    
    // 5. 渲染动态图例
    let legendHTML = `<div class="heatmap-legend">`;
    const colorPrefix = isEarn ? 'task-cal-green' : 'task-cal-red';
    const labels = isCountBased 
        ? ['1次', '2次', '3+次'] 
        : ['<1小时', '1-3小时', '>3小时'];
    
    legendHTML += `<div class="legend-item"><div class="legend-box ${colorPrefix}-1"></div> <span>${labels[0]}</span></div>`;
    legendHTML += `<div class="legend-item"><div class="legend-box ${colorPrefix}-2"></div> <span>${labels[1]}</span></div>`;
    legendHTML += `<div class="legend-item"><div class="legend-box ${colorPrefix}-3"></div> <span>${labels[2]}</span></div>`;
    legendHTML += `</div>`;
    
    // 组合并渲染
    container.innerHTML = navHTML + gridHTML + legendHTML;
    
    // 禁用 "Next" 按钮（如果是在当月）
    const nextMonth = new Date(year, month + 1, 1);
    document.getElementById('taskCalNextMonth').disabled = nextMonth > new Date();
}

// [v4.5.0] New function to navigate the task calendar
function navigateTaskCalendar(offset) {
    currentHistoryCalendarDate.setMonth(currentHistoryCalendarDate.getMonth() + offset);
    renderTaskActivityCalendar();
}

// [v5.1.0] State for selected date filter
let currentHistorySelectedDate = null;

// [v5.1.0] Filter history list by clicked date
function filterHistoryByDate(dateStr) {
    if (!currentHistoryTask) return;
    const listContainer = document.getElementById('historyContentList');
    const listHeader = document.querySelector('.history-list-header');
    
    // Toggle: click same date again to show all
    if (currentHistorySelectedDate === dateStr) {
        currentHistorySelectedDate = null;
        if (listHeader) listHeader.innerHTML = '历史记录';
    } else {
        currentHistorySelectedDate = dateStr;
        if (listHeader) listHeader.innerHTML = `历史记录 <span style="font-weight: normal; font-size: 0.8rem; color: var(--text-color-light);">(筛选: ${dateStr}) <span onclick="filterHistoryByDate('${dateStr}')" style="cursor: pointer; color: var(--color-primary);">[显示全部]</span></span>`;
    }
    
    // Re-render list with filter
    const taskId = currentHistoryTask.id;
    let taskTransactions = transactions
        .filter(t => t.taskId === taskId && !t.undone)
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    
    if (currentHistorySelectedDate) {
        taskTransactions = taskTransactions.filter(t => getLocalDateString(t.timestamp) === currentHistorySelectedDate);
    }
    
    if (taskTransactions.length === 0) {
        listContainer.innerHTML = '<div class="empty-message">当天无记录</div>';
    } else {
        listContainer.innerHTML = taskTransactions.map(transaction => {
            const isPositive = transaction.type === 'earn' || (!transaction.type && transaction.amount > 0);
            const amount = Math.abs(transaction.amount);

            // 使用统一解析规则，分离标题与详情
            const parsed = parseTransactionDescription(transaction);
            let title = parsed.title;
            const detail = parsed.detail;
            const hasWarning = parsed.warning;

            // [v5.8.0] 图标逻辑修复：自动补录用🤖，自动修正用🔧，手动补录用📆
            let iconPrefix = '';
            if (hasWarning) iconPrefix += '⚠️';
            if (parsed.hasHabitBonus) iconPrefix += '⭐';
            if (parsed.isTarget && parsed.icon === '🎯') iconPrefix += '🎯';
            if (parsed.icon === '🤖' || parsed.icon === '🔧') {
                iconPrefix += parsed.icon;
            } else if (parsed.isBackdate) {
                iconPrefix += '📆';
            }
            if (iconPrefix) iconPrefix += ' ';
            title = iconPrefix + title;

            // [v9.29.3] 日期筛选激活时，详情行只显示具体时间（HH:MM）
            // 原因：筛选本身已标明日期，再显示"x天前"或日期是无效重复
            // [v9.38.0] 展示用真实发生时刻；时刻未知则显示 —:—
            const dateTimeStr = currentHistorySelectedDate
                ? formatRecordTimeHM(transaction)
                : formatRecordTime(transaction);
            
            return `<div class="history-item" id="history-item-${transaction.id}">
                        <div class="history-info" title="${transaction.description}">
                            <div class="history-description">
                                <div class="desc-line-1">${title}</div>
                                ${detail ? `<div class="desc-line-2">${detail}</div>` : ''}
                            </div>
                            <div class="history-time">${dateTimeStr}</div>
                        </div>
                        <div class="history-amount-wrapper">
                            <div class="history-amount ${isPositive ? 'positive' : 'negative'}">${isPositive ? '+' : '-'}${formatTime(amount)}</div>
                        </div>
                        <button class="undo-btn" onclick="undoTransaction('${transaction.id}')" title="撤回此条记录">撤回</button>
                    </div>`;
        }).join('');
    }
    
    // Highlight selected day in calendar
    document.querySelectorAll('#historyContentCalendar .heatmap-day').forEach(el => {
        el.classList.remove('selected');
    });
    if (currentHistorySelectedDate) {
        document.querySelectorAll('#historyContentCalendar .heatmap-day').forEach(el => {
            if (el.getAttribute('title')?.startsWith(currentHistorySelectedDate)) {
                el.classList.add('selected');
            }
        });
    }
}

// [v4.3.0] Modified undoTransaction to call rebuildHabitStreak
// [v7.1.4] 简化：移除 USE_EVENT_SOURCING 分支
async function undoTransaction(transactionId) { 
    const transactionIndex = transactions.findIndex(t => t.id === transactionId); 
    if (transactionIndex === -1) return; 
    const transaction = transactions[transactionIndex];
    // [v9.43.x] 睡眠/小睡记录使用专属提示：参考轨不计入余额，不能说"影响余额和任务完成次数"
    const __sleepLabel = (typeof getSleepTxIdentityLabel === 'function') ? getSleepTxIdentityLabel(transaction) : null;
    let __confirmText;
    if (__sleepLabel) {
        const __amt = Math.abs(Number(transaction.amount) || 0);
        const __isRef = (typeof isSleepReferenceTx === 'function') && isSleepReferenceTx(transaction);
        __confirmText = `确定要撤回这条睡眠记录吗？\n\n类型: ${__sleepLabel}\n描述: ${transaction.description}\n金额: ${__isRef ? '不计入余额（仅对照）' : (transaction.type === 'earn' ? '+' : '-') + formatTime(__amt)}\n\n` +
            (__isRef
                ? '这条是参考记录，撤回不会影响总余额与统计。'
                : `撤回后将${transaction.type === 'earn' ? '退回' : '返还'} ${formatTime(__amt)}；若同夜还有另一条睡眠记录，会按「奖励依据」自动接替计奖。`) +
            '\n此操作无法恢复。';
    } else {
        __confirmText = `确定要撤回这条记录吗？\n\n描述: ${transaction.description}\n金额: ${transaction.type === 'earn' ? '+' : '-'}${formatTime(transaction.amount)}\n\n此操作将影响总余额、每日统计和任务完成次数，且无法恢复。`;
    }
    if (!await showConfirm(__confirmText, '撤回记录')) return; 
    
    const task = tasks.find(t => t.id === transaction.taskId);
    
    // [v7.1.4] 旁听记录撤回事件
    logEvent(EVENT_TYPES.TRANSACTION_UNDONE, {
targetTransactionId: transactionId,
taskId: transaction.taskId,
taskName: transaction.taskName,
amount: transaction.amount,
type: transaction.type,
originalTimestamp: transaction.timestamp
    });
    
    // [v7.22.0] 已移除：撤回触发利息重算机制

    await performLegacyUndo(transaction, transactionIndex, task);
    
    // [v4.5.0] Refresh history view if it's open
    if (task && currentHistoryTask && currentHistoryTask.id === task.id) {
if (currentHistoryView === 'list') {
    const historyItemElement = document.getElementById(`history-item-${transactionId}`); 
    if (historyItemElement) { 
        historyItemElement.style.transition = 'opacity 0.3s ease, transform 0.3s ease'; 
        historyItemElement.style.opacity = '0'; 
        historyItemElement.style.transform = 'translateX(20px)'; 
        setTimeout(() => { 
            historyItemElement.remove(); 
            if (!document.getElementById('historyContentList').querySelector('.history-item')) {
                document.getElementById('historyContentList').innerHTML = '<div class="empty-message">暂无历史记录</div>'; 
            }
        }, 300); 
    }
} else {
    // Refresh calendar view
    renderTaskActivityCalendar();
}
    }
    
    // [v9.41.2 通知格式改造] 补回金额；时间点取该记录可信发生时刻（formatRecordTimeHM，时刻不可信显示 —:—，不回退占位值）
    showNotification(`↩️ 已撤回 · ${transaction.taskName}`, `${formatRecordTimeHM(transaction)} · ${transaction.type === 'earn' ? '退回' : '返还'} ${formatTime(transaction.amount)}`, 'task'); 
}

// [v5.9.0] 传统撤回逻辑提取为独立函数
// [v7.37.5] 修复：撤回操作改为同步等待，防止云端删除失败导致"假撤回"
async function performLegacyUndo(transaction, transactionIndex, task) {
    // [v7.37.5] 先保存回滚数据，云端删除成功后再执行本地回滚
    const rollbackData = {
        transaction: transaction,
        originalBalanceDelta: transaction.type === 'earn' ? -transaction.amount : transaction.amount,
        originalCompletionCount: task ? task.completionCount : undefined
    };

    // [v6.6.0] CloudBase: 同步删除云端交易，等待成功后再执行本地回滚
    if (isLoggedIn()) {
        try {
            await DAL.deleteTransaction(transaction.id);
            console.log('[undoTransaction] ✅ 云端删除成功:', transaction.id);
        } catch (err) {
            console.error('[undoTransaction] ❌ 云端删除失败:', err.code, err.message);
            // [v7.37.5] 云端删除失败时，不执行本地回滚，保持数据一致
            // [通知治理] 撤回失败是"唯一提示渠道"场景（删了用户会误以为撤回成功），转应用内弹窗
            showAlert(`云端删除失败: ${err.message}，本地未撤回`, '⚠️ 撤回失败');
            return; // 不继续执行本地删除
        }
    }

    // [v7.37.5] 云端删除成功后，执行本地回滚（dailyChanges 由云端 tb_daily 推送，删除本地反向写入）
    if (rollbackData.transaction.type === 'earn') {
        currentBalance -= rollbackData.transaction.amount;
    } else {
        currentBalance += rollbackData.transaction.amount;
    }

    if (task) {
        if (task.completionCount > 0) task.completionCount--;
        // [v7.33.1] 同步任务到云端，防止 Watch update 覆盖本地 completionCount 变更
        if (isLoggedIn() && typeof DAL?.saveTask === 'function') {
            DAL.saveTask(task).catch(err => console.error('[undoTransaction] 任务同步失败:', err));
        }
    }

    transactions.splice(transactionIndex, 1);
    markTransactionsDirty(); // [v9.28.0-perf]

    // [v4.3.0] If it was a habit, trigger a full rebuild
    // [v7.2.3] 修复：所有类型的习惯任务撤回都需要重建连胜
    if (task && task.isHabit) {
        rebuildHabitStreak(task);
    }

    // [v9.1.0] dailyChanges 由云端 tb_daily 权威管理，撤销操作时云端已自动反向更新
    // 不再需要本地 recalculateDailyStats

    // [v9.43.x] 睡眠记录撤回后的统一后处理（该夜奖惩归位 + 睡眠缓存/卡片刷新）
    // 必须在 splice 之后调用：归位只看 transactions，若之前调用会把刚删的记录重新算进去
    if (typeof __afterSleepRecordRemoved === 'function') {
        await __afterSleepRecordRemoved(transaction);
    }

    saveLocalCache();
    updateAllUI();
}
function hideHistoryModal() { document.getElementById('historyModal').classList.remove('show'); currentHistoryTask = null; }

// [v7.39.2] 统一连胜奖励检测函数：补录和正常记录都使用此函数
// 逻辑：添加交易 → rebuildHabitStreak → 比较 oldStreak vs newStreak → 若增加则发放奖励
// [v7.39.x-revert] 合并习惯奖励到基础交易，保持单条交易
// 找到最近添加的对应任务的交易，在内存中合并奖励信息
function addHabitRewardToTransaction(tx, habitBonusReward, newStreak, multiplier, referenceDate, isBackdate) {
    const bonusAdjusted = Math.round(habitBonusReward * multiplier);
    currentBalance += bonusAdjusted;
    // [v9.1.0] dailyChanges 由云端 tb_daily 推送，删除本地写入（基础交易走 addTransaction 时云端已同步）

    // 找到刚添加的基础交易
    const txInList = transactions.find(t => t.id === tx.id);
    if (!txInList) return;

    // [v7.39.x-revert] 恢复旧格式字段
    txInList.amount += bonusAdjusted;
    // [v9.45.0] 实发习惯奖励入库（超时记录不会走到这里）
    txInList.paidHabit = Math.max(0, Math.round(bonusAdjusted));
    // [v9.34.x-fix] 描述显示实际入账的奖励金额（与正常完成路径 processHabitCompletion 对称，
    // 原显示未乘倍率的原值，与入账金额不一致）
    txInList.description = `完成习惯: ${txInList.taskName} (含习惯奖励 ${formatTime(bonusAdjusted)})${multiplier !== 1 ? ` ×${multiplier} (均衡调整)` : ''}`;
    txInList.isStreakAdvancement = true;
    txInList.balanceAdjust = {
        multiplier,
        originalAmount: (txInList.balanceAdjust?.originalAmount ?? txInList.amount - bonusAdjusted) + habitBonusReward,
        baseReward: txInList.balanceAdjust?.originalAmount ?? (txInList.amount - bonusAdjusted),
        habitBonus: habitBonusReward
    };

    // 立即同步到云端
    DAL.updateTransaction(txInList).catch(err => {
        console.error('[addHabitRewardToTransaction] ❌ 云端更新失败:', err.code, err.message);
    });
}

// [v7.39.3] prevStreak: the streak value BEFORE the transaction that triggered this check was added.
// This replaces the old approach of reading task.habitDetails.streak inside the function,
// which was already the post-rebuild value (making newStreak > oldStreak always false).
function triggerHabitRewardCheck(task, referenceDate, isBackdate = false, prevStreak, justAddedTxId) {
    if (!task || !task.isHabit) return;

    // 1. oldStreak is passed in from caller (caller captured it before addTransaction)
    const oldStreak = (prevStreak !== undefined && prevStreak !== null) ? prevStreak : (task.habitDetails?.streak || 0);

    // 2. [v7.39.3] No longer call rebuildHabitStreak here — it was already called by the caller
    // (saveBackdate calls rebuildHabitStreak BEFORE calling this function)
    // rebuildHabitStreak(task);

    // 3. Get the current streak (already updated by caller's rebuild)
    const newStreak = task.habitDetails?.streak || 0;

    // [v9.45.0] 超时完成不发习惯奖励（B 方案：习惯奖励只认 onTime !== false）
    const __justAddedTx = justAddedTxId ? transactions.find(t => t.id === justAddedTxId) : null;
    if (__justAddedTx && __justAddedTx.onTime === false) return;

    // 4. [v7.39.3] Compare oldStreak (pre-add) vs newStreak (post-add): if increased → award bonus
    if (newStreak > oldStreak) {
        const multiplier = getEarnMultiplier();
        const habitBonusReward = calculateHabitReward(task, newStreak);
        if (habitBonusReward > 0) {
            // [v7.39.x-revert] 合并到基础交易，不再单独创建 bonusTx
            // 找到刚添加的基础交易（通过 justAddedTxId 或最近一笔同 taskId 的交易）
            let baseTx = justAddedTxId
                ? transactions.find(t => t.id === justAddedTxId)
                : transactions.find(t => t.taskId === task.id && t.type === 'earn');

            if (baseTx) {
                addHabitRewardToTransaction(baseTx, habitBonusReward, newStreak, multiplier, referenceDate, isBackdate);

                // 5. 仅当天显示通知
                const todayStr = getLocalDateString(new Date());
                const refDateStr = referenceDate instanceof Date
                    ? getLocalDateString(referenceDate)
                    : (typeof referenceDate === 'string' ? referenceDate : getLocalDateString(new Date()));
                if (refDateStr === todayStr) {
                    // [v9.34.2] 修复：显示实际入账金额 bonusAdjusted（原显示未乘倍率的 habitBonusReward 原值，与入账不符）
                    const bonusAdjustedNotify = Math.round(habitBonusReward * multiplier);
                    // [通知格式改造] 补录触发无精确时刻：日期口径 + 习惯奖励入账量
                    const __streakUnit = { daily: '天', weekly: '周', monthly: '月' }[task.habitDetails?.period] || '天';
                    showNotification(`⭐ 习惯已达标 · ${task.name}`, `${isBackdate ? '补录达标' : formatNotifyClock(Date.now()) + ' 达标'} · +${formatTime(bonusAdjustedNotify)} · 连续${newStreak}${__streakUnit}`, 'task');
                }
            }
        }
    }
}

// [v7.39.2] 辅助函数：计算指定 streak 对应的习惯奖励
function calculateHabitReward(task, streak) {
    if (!task.habitDetails?.rewards || task.habitDetails.rewards.length === 0) return 0;
    let total = 0;
    task.habitDetails.rewards.forEach(rule => {
        if (streak >= rule.start) {
            let reward = rule.type === 'fixed' ? rule.value : rule.value * streak;
            if (rule.limit && reward > rule.limit) reward = rule.limit;
            total += reward;
        }
    });
    return total;
}

// --- Backdate Modal ---
// [v9.44.1] 补录弹窗 · 长按数字滚轮（两种录入方式同屏 + 睡眠闹钟式联动）
// 复用 app-sleep.js 的 SleepDurationWheel / sdp 长按引擎（同一 420ms 阈值、8px 容差、
// 闭合竖线→半包括号 240ms 形变、10ms 振动与齿轮音效），这里只提供「字段读写 + 刷新 + 联动」适配层。
// 原则：滚轮不改变任何落库口径 —— 值仍写回原有 input，
//       时刻仍以 HH:MM 交给 saveBackdate 的原解析，时长仍按「小时 + 分钟」写入。
const __BD_PAD2 = (v) => (v < 10 ? '0' + v : String(v));

// [v9.44.1] 两栏同屏后，用「最后一次被用户拖动的那一侧」判断提交口径：
// 拖过时长＝按时长；拖过开始/结束＝按起止时间。打开弹窗默认按时长（与改造前一致）。
let __bdTouchedSide = 'duration';

function __bdParseHM(str) {
    const m = /^(\d{1,2}):(\d{2})/.exec((str || '').trim());
    if (!m) return null;
    return {
        h: Math.min(23, Math.max(0, parseInt(m[1], 10) || 0)),
        m: Math.min(59, Math.max(0, parseInt(m[2], 10) || 0))
    };
}

function __bdInputFor(scene, unit) {
    if (scene === 'bdDur') return document.getElementById(unit === 'h' ? 'backdateHours' : 'backdateMinutes');
    if (scene === 'bdStart') return document.getElementById('backdateStartTime');
    if (scene === 'bdEnd') return document.getElementById('backdateEndTime');
    return null;
}

function __bdGetInt(id) {
    const el = document.getElementById(id);
    const v = parseInt(el && el.value, 10);
    return isNaN(v) ? 0 : v;
}

// [v9.44.1] 补录次数（无严格上限，选择器给 1–99 的实用软上限）
function __bdGetCount() {
    const el = document.getElementById('backdateCount');
    const v = parseInt(el && el.value, 10);
    return isNaN(v) ? 1 : Math.max(1, v);
}

// 时长的唯一换算（0–1439 分钟）
function __bdGetDurMin() {
    return Math.max(0, Math.min(1439, __bdGetInt('backdateHours') * 60 + __bdGetInt('backdateMinutes')));
}
function __bdSetDurMin(total) {
    const v = ((Math.round(total) % 1440) + 1440) % 1440;
    document.getElementById('backdateHours').value = String(Math.floor(v / 60));
    document.getElementById('backdateMinutes').value = String(v % 60);
}

// 时刻的唯一换算（0–1439 分钟，跨零点按 24 小时循环）
function __bdGetTimeMin(id) {
    const parts = __bdParseHM((document.getElementById(id) || {}).value || '');
    return parts ? parts.h * 60 + parts.m : 0;
}
function __bdSetTimeMin(id, total) {
    const v = ((Math.round(total) % 1440) + 1440) % 1440;
    document.getElementById(id).value = __BD_PAD2(Math.floor(v / 60)) + ':' + __BD_PAD2(v % 60);
}

// [v9.44.1] 补录日期（年 / 月 / 日）：原 #backdateDate 仍是唯一取值来源
function __bdGetDateParts() {
    const v = (document.getElementById('backdateDate') || {}).value || '';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (m) return { y: parseInt(m[1], 10), m: parseInt(m[2], 10), d: parseInt(m[3], 10) };
    const n = new Date();
    return { y: n.getFullYear(), m: n.getMonth() + 1, d: n.getDate() };
}
function __bdSetDateParts(p) {
    document.getElementById('backdateDate').value = p.y + '-' + __BD_PAD2(p.m) + '-' + __BD_PAD2(p.d);
}
// 当月实际天数（2 月按闰年 28/29 返回）
function __bdDaysInMonth(y, m) {
    return new Date(y, m, 0).getDate();
}
// 年 / 月 / 日 写回：改年或改月后，日按当月天数收敛（31 日切 2 月 → 28/29 日）
function __bdWriteDate(scene, v) {
    const p = __bdGetDateParts();
    if (scene === 'bdDateY') p.y = v;
    else if (scene === 'bdDateM') p.m = v;
    else p.d = v;
    p.d = Math.min(p.d, __bdDaysInMonth(p.y, p.m));
    __bdSetDateParts(p);
    __bdPaint();
}

// [v9.44.1] 联动唯一入口（对齐睡眠闹钟：起始时刻为锚点，结束 = 开始 + 时长）
// 改时长 / 改开始 → 只动结束；改结束 → 只动时长，保证「结束 − 开始 = 时长」恒成立。
function __bdSyncFromDuration() {
    __bdSetTimeMin('backdateEndTime', __bdGetTimeMin('backdateStartTime') + __bdGetDurMin());
}
function __bdSyncFromEnd() {
    __bdSetDurMin((__bdGetTimeMin('backdateEndTime') - __bdGetTimeMin('backdateStartTime') + 1440) % 1440);
}

function __bdPaint() {
    const setText = (sel, text) => {
        document.querySelectorAll(sel).forEach(el => { if (el.textContent !== text) el.textContent = text; });
    };
    const durScope = '#backdateWheelMode .sdp-field[data-sdp-scene="bdDur"] ';
    setText(durScope + '.sdp-num[data-sdp-unit="h"]', String(__bdGetInt('backdateHours')));
    setText(durScope + '.sdp-num[data-sdp-unit="m"]', String(__bdGetInt('backdateMinutes')));
    [['bdStart', 'backdateStartTime'], ['bdEnd', 'backdateEndTime']].forEach(([scene, id]) => {
        const el = document.getElementById(id);
        const parts = __bdParseHM((el && el.value) || '') || { h: 0, m: 0 };
        const scope = '#backdateWheelMode .sdp-field[data-sdp-scene="' + scene + '"] ';
        setText(scope + '.sdp-num[data-sdp-unit="h"]', __BD_PAD2(parts.h));
        setText(scope + '.sdp-num[data-sdp-unit="m"]', __BD_PAD2(parts.m));
    });
    // 年 / 月 / 日
    const dp = __bdGetDateParts();
    setText('#bdDateWheel .sdp-field[data-sdp-scene="bdDateY"] .sdp-num', String(dp.y));
    setText('#bdDateWheel .sdp-field[data-sdp-scene="bdDateM"] .sdp-num', __BD_PAD2(dp.m));
    setText('#bdDateWheel .sdp-field[data-sdp-scene="bdDateD"] .sdp-num', __BD_PAD2(dp.d));
    // 补录次数
    setText('#backdateCountMode .sdp-field[data-sdp-scene="bdCount"] .sdp-num', String(__bdGetCount()));
}

const __BD_WHEEL_CTX = {
    // 小时 0–23；分钟 0–59、步长 1（补录里所有分钟滚轮均按 1 分钟微调；时刻列由引擎按 mode==='time' 循环）
    // 日期：年 = 当前年份 ±10（共 21 项，避免 2000–2100 全量）、月 1–12、日 1–当月天数
    spec(mode, scene, unit) {
        if (scene === 'bdCount') return { min: 1, max: 99, step: 1 };
        if (scene === 'bdDateY') {
            const y = new Date().getFullYear();
            return { min: y - 10, max: y + 10, step: 1 };
        }
        if (scene === 'bdDateM') return { min: 1, max: 12, step: 1 };
        if (scene === 'bdDateD') {
            const p = __bdGetDateParts();
            return { min: 1, max: __bdDaysInMonth(p.y, p.m), step: 1 };
        }
        return unit === 'h' ? { min: 0, max: 23, step: 1 } : { min: 0, max: 59, step: 1 };
    },
    value(mode, scene, unit) {
        if (scene === 'bdCount') return __bdGetCount();
        if (scene === 'bdDateY' || scene === 'bdDateM' || scene === 'bdDateD') {
            const p = __bdGetDateParts();
            return scene === 'bdDateY' ? p.y : (scene === 'bdDateM' ? p.m : p.d);
        }
        const el = __bdInputFor(scene, unit);
        if (!el) return 0;
        if (scene === 'bdDur') {
            const v = parseInt(el.value, 10);
            return isNaN(v) ? 0 : Math.max(0, v);
        }
        const parts = __bdParseHM(el.value) || { h: 0, m: 0 };
        return unit === 'h' ? parts.h : parts.m;
    },
    write(mode, scene, unit, v) {
        if (scene === 'bdCount') {
            document.getElementById('backdateCount').value = String(Math.max(1, Math.min(99, v)));
            __bdPaint();
            return;
        }
        if (scene === 'bdDateY' || scene === 'bdDateM' || scene === 'bdDateD') {
            __bdWriteDate(scene, v);   // 日期不参与时长/时刻联动，也不改变提交口径
            return;
        }
        const el = __bdInputFor(scene, unit);
        if (!el) return;
        __bdTouchedSide = (scene === 'bdDur') ? 'duration' : 'range';
        if (scene === 'bdDur') {
            el.value = String(v);
            __bdSyncFromDuration();           // 时长 → 结束
        } else if (scene === 'bdStart') {
            const parts = __bdParseHM(el.value) || { h: 0, m: 0 };
            if (unit === 'h') parts.h = v; else parts.m = v;
            el.value = __BD_PAD2(parts.h) + ':' + __BD_PAD2(parts.m);   // 仍以 HH:MM 交给原解析
            __bdSyncFromDuration();           // 开始 → 结束
        } else {
            const parts = __bdParseHM(el.value) || { h: 0, m: 0 };
            if (unit === 'h') parts.h = v; else parts.m = v;
            el.value = __BD_PAD2(parts.h) + ':' + __BD_PAD2(parts.m);
            __bdSyncFromEnd();                // 结束 → 时长
        }
        __bdPaint();
    },
    paint() { __bdPaint(); },
    // [v9.44.1] 数字菜单：日期（月/日）、时刻、时长使用数字菜单；
    // 年份同样进入数字菜单（2000–2100 长列表可滚动）
    tapPick(mode, scene, unit) {
        if (scene === 'bdCount') return { label: '次' };
        if (scene === 'bdDateY') return { label: '年' };
        if (scene === 'bdDateM') return { label: '月' };
        if (scene === 'bdDateD') return { label: '日' };
        return { label: unit === 'h' ? '小时' : '分钟' };
    }
};

// 登记上下文 + 绑定长按手势（仅补录弹窗打开期间生效，避免影响睡眠设置）
function __bdInstallWheelContext() {
    if (typeof __sdpUseContext !== 'function' || typeof __sdpBindDigits !== 'function') return;
    __sdpUseContext(__BD_WHEEL_CTX);
    const host = document.getElementById('backdateModal');
    if (host) __sdpBindDigits(host, __BD_WHEEL_CTX);
}

function __bdReleaseWheelContext() {
    if (typeof __sdpAbort === 'function') __sdpAbort();
    if (typeof __sdpUseContext === 'function') __sdpUseContext(null);
}

function showBackdateModal(taskId) {
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    
    currentBackdateTaskId = taskId;
    document.getElementById('backdateTaskName').textContent = task.name;
    document.getElementById('backdateTaskId').value = taskId;
    
    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    document.getElementById('backdateDate').value = `${yyyy}-${mm}-${dd}`;
    
    // Reset forms
    // [v9.44.1] 两种录入方式同屏，默认值保持上一轮：时长 0 时 30 分；起止时刻以当前时间为基准。
    //   为保证「结束 − 开始 = 时长」从打开起就成立，开始＝当前时刻、结束＝开始＋30 分钟（跨零点循环）。
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    document.getElementById('backdateHours').value = '0';
    document.getElementById('backdateMinutes').value = '30';
    document.getElementById('backdateCount').value = '1';
    __bdSetTimeMin('backdateStartTime', nowMin);
    __bdSyncFromDuration();
    __bdTouchedSide = 'duration';
    
    clearFormErrors();
    
    // [v4.2.0] Auto-select mode based on task type
    const isDurationTask = ['continuous', 'continuous_redeem'].includes(task.type);
    
    document.getElementById('backdateWheelMode').classList.toggle('hidden', !isDurationTask);
    document.getElementById('backdateCountMode').classList.toggle('hidden', isDurationTask);
    // It's 'reward' or 'instant_redeem', force 'count' mode；计时类默认按「时长」口径（与改造前一致）
    currentBackdateMode = isDurationTask ? 'duration' : 'count';
    
    // [v9.38.0] 重置「发生时刻」（可选，留空＝只记日期）；仅「按次」类任务显示，计时类保持原样
    document.getElementById('backdateOccurredTime').value = '';
    document.getElementById('backdateOccurredTimeGroup').classList.toggle('hidden', isDurationTask);
    // [dt-wheel] 清空后同步「发生时刻」滚轮显示（空值显示「—」）
    if (typeof __dtwRefresh === 'function') __dtwRefresh('backdateOccurredTime');

    document.getElementById('backdateModal').classList.add('show');
    // [v9.44.1] 登记长按滚轮上下文并刷新数字（真实值仍由隐藏输入框持有）
    __bdInstallWheelContext();
    __bdPaint();
}

function hideBackdateModal() {
    // [v9.44.1] 关闭弹窗时收起可能展开的数字列并解除上下文（不影响睡眠设置的长按滚轮）
    __bdReleaseWheelContext();
    document.getElementById('backdateModal').classList.remove('show');
    currentBackdateTaskId = null;
}



// [v5.6.0] 手动检测补录功能已删除，改用自动补录系统

// [v4.3.0] Reworked saveBackdate to NOT call processHabitCompletion, calls rebuildHabitStreak instead
async function saveBackdate(event) {
    event.preventDefault(); clearFormErrors();
    // [v9.37.2] 取消交易全量门控：补录依赖的完整交易史在冷启动阶段已就绪
    const taskId = document.getElementById('backdateTaskId').value;
    const task = tasks.find(t => t.id === taskId);
    if (!task) { showAlert('发生错误：找不到任务'); return; }
    
    const dateStr = document.getElementById('backdateDate').value;
    if (!dateStr) { showAlert('请选择补记日期'); return; }
    // [v9.44.1] 日期改长按滚轮后，原 #backdateDate 变为隐藏（不再触发原生 max 校验），
    // 因此把「不能晚于今天」这条原规则显式保留在这里（规则本身未变）
    if (dateStr > getLocalDateString(new Date())) { showAlert('补记日期不能晚于今天'); return; }

    // [v9.44.1] 两种录入方式同屏：以用户最后一次实际拖动的那一侧决定校验分支与 occurredAt 口径
    // （拖过时长＝按时长；拖过开始/结束＝按起止时间；全程未拖动＝按时长，与改造前默认一致）
    if (currentBackdateMode !== 'count') {
        currentBackdateMode = (__bdTouchedSide === 'range') ? 'range' : 'duration';
    }

    // [v4.5.4] FIX: Use real time if backdating for "today"
    let backdateTimestamp;
    const todayStr = getLocalDateString(new Date());

    if (dateStr === todayStr) {
        backdateTimestamp = new Date(); // Use current time
    } else {
        // Set the timestamp to noon on the selected date to avoid timezone issues
        const [year, month, day] = dateStr.split('-').map(Number);
        backdateTimestamp = new Date(year, month - 1, day, 12, 0, 0); 
    }

    let hasError = false;
    let totalSeconds = 0;
    let completionCount = 0;

    if (currentBackdateMode === 'count') {
        completionCount = parseInt(document.getElementById('backdateCount').value);
        if (isNaN(completionCount) || completionCount < 1) {
            showFieldError('backdateCount', '补录次数必须大于0'); hasError = true;
        }
    } else if (currentBackdateMode === 'duration') {
        const hours = parseInt(document.getElementById('backdateHours').value || '0');
        const minutes = parseInt(document.getElementById('backdateMinutes').value || '0');
        if (isNaN(hours) || hours < 0 || isNaN(minutes) || minutes < 0 || minutes > 59) {
            showFieldError('backdateDuration', '请输入有效的小时和分钟'); hasError = true;
        } else {
            totalSeconds = (hours * 3600) + (minutes * 60);
            if (totalSeconds <= 0) { showFieldError('backdateDuration', '总时长必须大于0'); hasError = true; }
        }
        completionCount = 1; // Duration tasks are always 1 completion
    } else { // range mode
        const startTimeStr = document.getElementById('backdateStartTime').value;
        const endTimeStr = document.getElementById('backdateEndTime').value;
        if (!startTimeStr || !endTimeStr) {
            if (!startTimeStr) showFieldError('backdateStartTime', '请输入开始时间');
            if (!endTimeStr) showFieldError('backdateEndTime', '请输入结束时间');
            hasError = true;
        } else {
            const startDateTime = new Date(`${dateStr}T${startTimeStr}`);
            const endDateTime = new Date(`${dateStr}T${endTimeStr}`);
            if (endDateTime <= startDateTime) { showFieldError('backdateEndTime', '结束时间必须晚于开始时间'); hasError = true; } 
            else { totalSeconds = (endDateTime - startDateTime) / 1000; }
        }
        completionCount = 1; // Range tasks are always 1 completion
    }
    
    if (hasError) return;

    // [v9.38.0] 补录「发生时刻」口径（规则见 assets/www/data-dictionary.md 第 5 节）：
    //   · 用户给了时刻（「按起止时间」模式的开始时间，或「按次」类填的「发生时刻(可选)」）
    //     → 时刻可信：user / minute
    //   · 补录「今天」且未给时刻 → 此刻即发生时刻：live / minute
    //   · 补录历史日期且未给时刻 → 只选了日期，发生时刻未知：occurredAt=null / estimated / date
    //   注意：timestamp（入账时刻）语义保持不变，仍按原规则取 12:00 占位或当前时刻，
    //         以免影响云同步增量游标、每日归日与本地排序；真实发生时刻只写入 occurredAt。
    let txOccurredAt = null;
    let txTimeSource = (dateStr === todayStr) ? 'live' : 'estimated';
    let txTimePrecision = (dateStr === todayStr) ? 'minute' : 'date';
    const filledTimeStr = (currentBackdateMode === 'range')
        ? ((document.getElementById('backdateStartTime').value || '').trim())
        : ((document.getElementById('backdateOccurredTime').value || '').trim()); // 计时类该输入框已隐藏 → 恒为空
    // [通知格式改造] 区间补录需要结束时刻才能在通知里展示 起~止
    const __bdEndTimeStr = (currentBackdateMode === 'range')
        ? ((document.getElementById('backdateEndTime').value || '').trim()) : '';
    if (filledTimeStr) {
        const filledMoment = new Date(`${dateStr}T${filledTimeStr}`);
        if (!isNaN(filledMoment.getTime())) {
            txOccurredAt = filledMoment.toISOString();
            txTimeSource = 'user';
            txTimePrecision = 'minute';
        }
    } else if (dateStr === todayStr) {
        txOccurredAt = backdateTimestamp.toISOString();
    }

    // [v9.45.0] 补录时限判定：只认「用户填写的发生时刻」（不是补录当下）；未填时刻 → 不判定。
    // 时刻晚于时限时，先让用户确认「这次记为超时完成」，取消则不写入、留在补录弹窗。
    let backdateJudgeMs = null;
    if (filledTimeStr) {
        const __jm = new Date(`${dateStr}T${filledTimeStr}`).getTime();
        if (Number.isFinite(__jm)) backdateJudgeMs = __jm;
    }
    const __bdDeadlineEval = tbDeadlineEvaluate(task, backdateJudgeMs, dateStr);
    if (__bdDeadlineEval.onTime === false && (task.type === 'reward' || task.type === 'continuous')) {
        const __continueLate = await tbDeadlineConfirmLate(filledTimeStr, tbDeadlineTimeLabel(task.deadline.time));
        if (!__continueLate) return; // 取消：不写入，保留补录弹窗
    }

    let totalAmountEarned = 0;
    let totalAmountSpent = 0;
    let didHabitBackdate = false;

    // [v9.17.3] 关键修复：try/finally 扩大到整个处理逻辑（含循环、addTransaction、rebuildHabitStreak、DAL.saveTask），
    // 保证即使循环或同步逻辑抛异常，弹窗也一定会关闭。
    // 旧实现 v8.2.9 的 try/finally 只包了 await saveLocalCache()，循环中若抛异常 finally 不会执行 → 弹窗卡住不关
    try {

    // --- Start processing loop ---
    for (let i = 0; i < completionCount; i++) {
        let amount = 0;
        let transactionType = '';
        let description = `补录: ${task.name}`;
        // [v9.34.x-fix] 计时消费的原始使用时长（仅 continuous_redeem 赋值）：
        // amount 含配额折扣/翻倍效果，展示层反推与配额用量统计必须基于原始时长
        let rawSecondsForTx = undefined;
        let hasHistoricalPenalty = false;
        let hasNegativeBalanceWarning = false;
        let backdateGoalBonusRaw = 0; // [v9.45.0] 目标加成（超时不计入五折基础）
        let backdateSettled = null;    // [v9.45.0] 本条时限结算结果

        // --- Handle Habit Daily Limit Check ---
        // [v7.1.0] 戒除类任务不检查每日上限，因为它们用周期额度控制
        if (task.isHabit && task.habitDetails.type !== 'abstinence') {
            const dailyLimit = task.habitDetails.dailyLimit || Infinity;
            // Get completions *on that day*, including ones we just added in this loop
            const completionsOnBackdate = transactions.filter(t => 
                t.taskId === taskId && 
                t.type === 'earn' && 
                getLocalDateString(t.timestamp) === dateStr
            ).length;
            
            if (completionsOnBackdate >= dailyLimit) {
                showAlert(`补录失败：任务 "${task.name}" 在 ${dateStr} 的每日上限为 ${dailyLimit} 次，无法继续添加。`);
                hasError = true;
                break; // Stop the loop
            }
        }

        // --- Calculate Amount and Type ---
        if (task.type === 'reward') {
            transactionType = 'earn';
            amount = task.fixedTime;
            
            if (task.isHabit) {
                didHabitBackdate = true;
                description += ' (补录)';
                // [v7.39.3] FIX: capture prevStreak BEFORE addTransaction, then call AFTER rebuildHabitStreak
                // (previous position was here, BEFORE tx was added — making oldStreak always equal newStreak)
                const prevStreak = task.habitDetails?.streak || 0;
                // addTransaction called below at line 5817
                // [v7.39.3] triggerHabitRewardCheck moved to AFTER rebuildHabitStreak (see after the addTransaction block)
                window._pendingHabitPrevStreak = prevStreak;
            }
            
        } else if (task.type === 'instant_redeem') {
            transactionType = 'spend';
            // [v9.34.1] 手动补录与正常消费对齐：按次消费享受习惯戒除配额（额度内50%、超出200%）
            // 与 redeemTask 正常路径一致：quota 模式套用 calculateQuotaSpendInstant；无配额/非习惯退化为固定 consumeTime
            const backdateQuotaMode = task.isHabit && task.habitDetails ? (task.habitDetails.quotaMode || 'none') : 'none';
            const backdateQuotaCount = task.isHabit && task.habitDetails ? (task.habitDetails.targetCountInPeriod || 0) : 0;
            let backdateQuotaDesc = '';
            if (backdateQuotaMode === 'quota' && backdateQuotaCount > 0) {
                const usedCountBd = getQuotaPeriodUsage(task, backdateTimestamp);
                amount = calculateQuotaSpendInstant(backdateQuotaCount, usedCountBd, task.consumeTime);
                backdateQuotaDesc = usedCountBd < backdateQuotaCount ? ' (额度内50%)' : ' (超出额度200%)';
            } else {
                amount = task.consumeTime;
            }
            description += ` (${formatTimeNoSeconds(task.consumeTime).replace(/小时0分钟$/, '小时')})${backdateQuotaDesc}`;
            const netChangeSinceThen = transactions
                .filter(t => new Date(t.timestamp) > backdateTimestamp)
                .reduce((sum, t) => sum + (t.type === 'earn' ? t.amount : -t.amount), 0);
            const historicalBalance = currentBalance - netChangeSinceThen;
            const isNegativeBalance = historicalBalance < 0;
            
            // [v9.34.0] 负余额惩罚已全面取消，仅保留预警标识
            if (isNegativeBalance) {
                hasNegativeBalanceWarning = true;
            }

        } else if (task.type === 'continuous') {
            transactionType = 'earn';
            amount = Math.floor(totalSeconds * task.multiplier);
            // [v7.9.10] 修复：超过1小时不显示秒
            const hours = Math.floor(totalSeconds / 3600);
            const minutes = Math.floor((totalSeconds % 3600) / 60);
            const seconds = totalSeconds % 60;
            let timeStr = '';
            if (hours > 0) timeStr += `${hours}小时`;
            if (minutes > 0) timeStr += `${minutes}分钟`;
            if (seconds > 0 && hours === 0) timeStr += `${seconds}秒`; // 有小时时不显示秒
            if (timeStr === '') timeStr = '0分钟';
            description += ` (${timeStr} × ${task.multiplier})`;
            const backdateGoalBonus = Number(task.goal && task.goal.bonus) || 0;
            if (hasGoal(task) && totalSeconds >= task.goal.value && backdateGoalBonus > 0) {
                amount += backdateGoalBonus;
                backdateGoalBonusRaw = backdateGoalBonus;
                // [v9.45.0] 超时不发目标加成 → 描述里也不出现
                if (__bdDeadlineEval.onTime !== false) description += ` + ${formatTime(backdateGoalBonus)} 达标奖励`;
            }
            // [v5.7.0] 修复：continuous 类型的习惯任务补录也需要触发 rebuildHabitStreak
            if (task.isHabit) {
                didHabitBackdate = true;
            }

        } else if (task.type === 'continuous_redeem') {
            transactionType = 'spend';
            rawSecondsForTx = totalSeconds; // [v9.34.x-fix] 记录原始时长，展示层不再从含配额效果的 amount 反推
            const netChangeSinceThen = transactions
                .filter(t => new Date(t.timestamp) > backdateTimestamp)
                .reduce((sum, t) => sum + (t.type === 'earn' ? t.amount : -t.amount), 0);
            const historicalBalance = currentBalance - netChangeSinceThen;
            const isNegativeBalance = historicalBalance < 0;

            // [v9.34.1] 手动补录与正常消费对齐：复用戒除配额/动态倍率计算（额度内50%、超出200%、动态倍率）
            // 按补录目标日期的周期用量计费；非戒除习惯由函数退化为线性倍率，行为不变
            const backdateLocalStr = getLocalDateString(backdateTimestamp);
            const backdateSpendCalc = calculateAutoDetectSpendByHabitMode(task, totalSeconds, backdateLocalStr, 'stop');
            amount = Math.max(0, Math.round(backdateSpendCalc?.baseSeconds || 0));
            // [v7.9.10] 修复：超过1小时不显示秒
            const hours = Math.floor(totalSeconds / 3600);
            const minutes = Math.floor((totalSeconds % 3600) / 60);
            const seconds = totalSeconds % 60;
            let timeStr = '';
            if (hours > 0) timeStr += `${hours}小时`;
            if (minutes > 0) timeStr += `${minutes}分钟`;
            if (seconds > 0 && hours === 0) timeStr += `${seconds}秒`; // 有小时时不显示秒
            if (timeStr === '') timeStr = '0分钟';
            description += ` (${timeStr} × ${task.multiplier})`;
            // [v9.34.1] 配额拆解描述与正常消费一致（三种情况：部分额度内、完全超出、完全额度内）
            if (backdateSpendCalc?.mode === 'quota') {
                const withinMins = Math.round((backdateSpendCalc.quotaWithinSeconds || 0) / 60);
                const overMins = Math.round((backdateSpendCalc.quotaOverSeconds || 0) / 60);
                if (overMins > 0 && withinMins > 0) {
                    description += ` (额度内${withinMins}分钟×50% + 超出${overMins}分钟×200%)`;
                } else if (overMins > 0) {
                    description += ` (超出${overMins}分钟×200%)`;
                } else {
                    description += ` (额度内${withinMins}分钟×50%)`;
                }
            } else if (backdateSpendCalc?.mode === 'dynamic') {
                const dynPct = Math.round(backdateSpendCalc.dynamicRatePercent || 0);
                description += ` (动态倍率≈${dynPct}%)`;
            }
            if (isNegativeBalance) {
                hasNegativeBalanceWarning = true;
            }
        }
        
        // [v9.34.0] 倍率调整：earn 走统一获取倍率（均衡/turbo），spend 走统一消费倍率（turbo）
        let balanceAdjustInfo = null;
        if (transactionType === 'earn') {
            const multiplier = getEarnMultiplier();
            const originalAmount = amount;
            // [v9.45.0] 时限结算（唯一入口）：fullTotal 含目标加成，fullBase 不含；超时只对基础打五折
            const fullTotal = Math.round(originalAmount * multiplier);
            const fullBase = Math.round((originalAmount - backdateGoalBonusRaw) * multiplier);
            backdateSettled = tbDeadlineSettle(task, backdateJudgeMs, fullBase, fullTotal, dateStr);
            amount = backdateSettled.amount;
            if (multiplier !== 1.0) {
                const tag = (typeof turboMode !== 'undefined' && turboMode.enabled) ? 'Turbo' : '均衡调整';
                description += ` ×${multiplier} (${tag})`;
                balanceAdjustInfo = { multiplier, originalAmount };
            }
            if (backdateSettled.late) description += ` ×${LATE_BASE_RATIO}`;
        } else if (transactionType === 'spend' && getSpendMultiplier() !== 1.0) {
            // [v9.34.0] 消费补录统一走消费倍率：turbo 下 ×1.5（负余额惩罚已全面取消）
            const multiplier = getSpendMultiplier();
            const originalAmount = amount;
            amount = Math.round(amount * multiplier);
            description += ` ×${multiplier} (${getSpendMultiplierTag()})`;
            balanceAdjustInfo = { multiplier, originalAmount };
        }
        
        if (amount <= 0 && !didHabitBackdate) { 
            showAlert('计算出的时间量为0，无法补录'); hasError = true; break;
        }
        
        // --- Add Transaction ---
        const baseTxId = (Date.now().toString() + Math.random().toString(36).substr(2, 9));
        addTransaction({
            id: baseTxId,
            type: transactionType,
            taskId: task.id,
            taskName: task.name,
            amount: amount,
            description: description,
            timestamp: backdateTimestamp.toISOString(),
            isBackdate: true,
            historicalPenalty: hasHistoricalPenalty,
            negativeBalanceWarning: hasNegativeBalanceWarning,
            isStreakAdvancement: false, // [v4.3.0] ALWAYS false, rebuild will set it
            targetMet: hasGoal(task) ? (totalSeconds >= task.goal.value) : undefined, // [v9.44.0] 目标能力唯一判定
            balanceAdjust: balanceAdjustInfo, // [v7.4.0] 记录均衡调整信息
            rawSeconds: rawSecondsForTx, // [v9.34.x-fix] 计时消费原始时长（undefined 时序列化自动忽略）
            // [v9.15.2] 记录创建时的任务倍率：用于历史页详情正确反推"实际时长"
            // 根因：buildBackdateDetail 之前用 task.multiplier（当前）反推时长，
            //       倍率修改后会让"1小时 ×2"显示成"40分 ×3"。
            // 旧交易无此字段 → buildBackdateDetail 用 ?? 兜底到当前倍率，行为不变
            taskMultiplierAtCreate: task.multiplier,
            // [导出格式 v2] 补录语义显式声明（规则见 assets/www/data-dictionary.md 第 5 节）：
            //   · 用户填了具体时刻 → timeSource=user（可信）
            //   · 补录「今天」且未填时刻 → timeSource=live（此刻即发生时刻）
            //   · 补录历史日期且未填时刻 → occurredAt=null（发生时刻未知，只保留日期）
            entryMode: 'backfill',
            occurredAt: txOccurredAt,
            timeSource: txTimeSource,
            timePrecision: txTimePrecision,
            durationSource: 'user', // 补录时长由用户填写/估算，非系统计时
            // [v9.45.0] 时限四字段（补录未填时刻 / 消费类 → onTime=null，行为与升级前一致）
            onTime: backdateSettled ? backdateSettled.onTime : null,
            deadlineSnapshot: backdateSettled ? backdateSettled.deadlineSnapshot : null,
            paidBase: backdateSettled ? backdateSettled.paidBase : null,
            paidHabit: 0,
            clientId: clientId // [v7.37.5] 添加设备标识，使Watch去重生效
        });
        
        if (transactionType === 'earn') {
            // [v9.38.0-fix] 修复余额重复计账：addTransaction 内部已更新 currentBalance 并写入 balanceAfter，
            // 补录路径不再重复累加 —— 历史缺陷使本地余额比流水净额高出"历次补录金额之和"（实测 360+360+1080=1800）。
            totalAmountEarned += amount;
            // [v9.1.0] dailyChanges 由云端 tb_daily 推送，删除本地写入
            task.completionCount = (task.completionCount || 0) + 1;
            // [v9.17.3] 修复：补录也要更新 lastUsed，否则「最近任务」按 lastUsed 排序位置不变 → 用户感觉"卡片没动"
            // 对齐 stopTask 等正常完成路径的语义
            task.lastUsed = Date.now();
        } else {
            // [v9.38.0-fix] 同上：余额已在 addTransaction 内更新，此处不再重复扣减
            totalAmountSpent += amount;
            // [v9.1.0] dailyChanges 由云端 tb_daily 推送，删除本地写入
            // [v9.17.3] spend 类型（如 instant_redeem）也更新 lastUsed，确保排序及时刷新
            task.lastUsed = Date.now();
        }

        // [v7.39.3] continuous 习惯：添加基础交易后，触发连胜奖励检测
        // Read prevStreak from window flag (set by reward type block below), then clear it
        if (transactionType === 'earn' && task.isHabit && task.type === 'continuous') {
            const prevStreak = (window._pendingHabitPrevStreak !== undefined) ? window._pendingHabitPrevStreak : (task.habitDetails?.streak || 0);
            window._pendingHabitPrevStreak = undefined;
            rebuildHabitStreak(task);
            triggerHabitRewardCheck(task, backdateTimestamp, isBackdate, prevStreak, baseTxId);
        }

        // [v7.39.3] reward 类型习惯：读取 prevStreak 并触发连胜奖励检测
        // (prevStreak was captured before addTransaction at line 5717, stored in window flag)
        if (transactionType === 'earn' && task.isHabit && task.type === 'reward' && window._pendingHabitPrevStreak !== undefined) {
            const prevStreak = window._pendingHabitPrevStreak;
            window._pendingHabitPrevStreak = undefined;
            rebuildHabitStreak(task);
            triggerHabitRewardCheck(task, backdateTimestamp, isBackdate, prevStreak, baseTxId);
        }
    }
    // [v7.33.1] 同步任务到云端，防止 Watch update 覆盖本地 completionCount
    // [v9.17.3] 修复：延迟到 rebuildHabitStreak 完成后再一次性写入云端，
    // 避免连续两次 DAL.saveTask 导致 Watch 多次回传、中间态覆盖本地 habitDetails
    // --- End processing loop ---

    // [v4.3.0] Trigger rebuild AFTER all transactions are added
    // [v7.30.7] 修复：等待习惯连胜重建完成后再显示成功通知
    if (didHabitBackdate) {
        console.log('[saveBackdate] 开始重建习惯连胜...');
        // [v7.39.3] Note: per-iteration rebuildHabitStreak already ran for each habit tx above.
        // This final call handles the case where no per-iteration rebuild ran (non-habit txs in the loop).
        rebuildHabitStreak(task);
        // [v7.39.3] Clean up any stale window flag
        window._pendingHabitPrevStreak = undefined;
        // [v7.30.7] 注意：rebuildHabitStreak 内部已调用 syncHabitRebuildToCloud 进行云端同步
        // 但 syncHabitRebuildToCloud 是异步执行的，不阻塞此处
    }

    // [v8.2.9] 关键修复：try/finally 包裹整个处理逻辑，确保弹窗一定关闭
    // [v9.17.3] 扩大 try 范围：原 try/finally 只包了 await saveLocalCache()，循环抛异常会跳过 finally → 弹窗不关
    // 现在外层 try 在 line 6557 起覆盖整个处理逻辑，内层 try 仍保留 saveLocalCache 异常处理
    try {
        if (hasError) {
            // If we hit an error (like daily limit), we still save changes made up to that point
            await saveLocalCache();
        } else {
            await saveLocalCache();
        }
    } catch (e) {
        console.error('[saveBackdate] 补录异常:', e);
    } finally {
        updateAllUI();
        hideBackdateModal();
    }

    // [v9.17.3] 合并云端写入：所有本地处理（含 rebuildHabitStreak、completionCount++、lastUsed）完成后
    // 一次性 DAL.saveTask(task)，把"一次补录"对应的所有字段变更打包上云。
    // 这样 Watch 只会回传一次 update 事件，且携带最新 habitDetails / completionCount / lastUsed，
    // 避免旧实现中"先 saveTask（无最新连胜）→ rebuildHabitStreak → 再 saveTask"两阶段被 Watch 抢占
    // 导致的本地中间态被覆盖（用户感知的"任务卡片状态延迟"）。
    // 放在 finally 之后、通知之前；fire-and-forget 不阻塞 UI 通知。
    if (isLoggedIn() && typeof DAL?.saveTask === 'function') {
        DAL.saveTask(task).catch(err => console.error('[saveBackdate] 任务同步失败:', err));
    }

    // [通知格式改造] 区间模式展示 起~止 · 用时；时刻可信（填了时刻/补今天）展示 HH:MM；
    // 历史日期未填时刻 → 只写日期（不臆造时刻）。原模板串内嵌换行导致的折叠错乱一并修掉。
    let notifyMsg;
    if (currentBackdateMode === 'range' && filledTimeStr && __bdEndTimeStr) {
        const __sMs = new Date(`${dateStr}T${filledTimeStr}`).getTime();
        const __eMs = new Date(`${dateStr}T${__bdEndTimeStr}`).getTime();
        notifyMsg = `${formatNotifyClock(__sMs)}~${formatNotifyClock(__eMs)} · 用时 ${formatTime(Math.round(totalSeconds))}`;
    } else if (txOccurredAt) {
        notifyMsg = `${formatNotifyClock(new Date(txOccurredAt).getTime())} 补录`;
        if (currentBackdateMode === 'duration' && totalSeconds > 0) notifyMsg += ` · 用时 ${formatTime(Math.round(totalSeconds))}`;
    } else {
        notifyMsg = `${dateStr} 补录`;
        if (currentBackdateMode === 'duration' && totalSeconds > 0) notifyMsg += ` · 用时 ${formatTime(Math.round(totalSeconds))}`;
    }
    if (completionCount > 1) notifyMsg += ` · ${completionCount} 次`;
    if (totalAmountEarned > 0) notifyMsg += ` · +${formatTime(totalAmountEarned)}`;
    if (totalAmountSpent > 0) notifyMsg += ` · -${formatTime(totalAmountSpent)}`;
    showNotification(`📆 补录成功 · ${task.name}`, notifyMsg, 'task');
    } catch (e) {
        // [v9.17.3] 外层 catch：捕获循环、addTransaction、rebuildHabitStreak 等同步逻辑的异常
        console.error('[saveBackdate] 循环处理异常（弹窗仍会关闭）:', e);
        try { await saveLocalCache(); } catch (e2) { console.error('[saveBackdate] 异常后保存缓存失败:', e2); }
        updateAllUI();
        hideBackdateModal();
    }
}
function syncHabitRebuildToCloud(task, changedTransactions, prevTxSnapshotMap, prevStreak, prevLastCompletionDate) {
    if (!isLoggedIn()) return;
    
    const newStreak = task.habitDetails?.streak || 0;
    const newLastCompletionDate = task.habitDetails?.lastCompletionDate || null;
    const hasTxChanges = changedTransactions && changedTransactions.length > 0;
    const streakChanged = (prevStreak || 0) !== newStreak;
    const lastDateChanged = (prevLastCompletionDate || null) !== newLastCompletionDate;
    
    if (!hasTxChanges && !streakChanged && !lastDateChanged) return;
    
    (async () => {
try {
    await DAL.saveTask(task);
    console.log('[syncHabitRebuildToCloud] ✅ 任务连胜已同步:', task.name);
} catch (err) {
    console.error('[syncHabitRebuildToCloud] ❌ 任务同步失败:', err.code, err.message);
}

if (hasTxChanges) {
    for (const tx of changedTransactions) {
        try {
            const prevTx = prevTxSnapshotMap?.get(tx.id) || null;
            await DAL.updateTransaction(tx, prevTx);
        } catch (err) {
            console.error('[syncHabitRebuildToCloud] ❌ 交易同步失败:', tx.id, err.code, err.message);
        }
    }
}
    })();
}

// [v7.37.0] 智能增量重建决策函数
/**
 * 判断是否需要执行完整的习惯连胜重建
 * @returns {boolean} true=需要重建, false=可以跳过
 */
function shouldRebuildHabitStreak(task) {
    if (!task || !task.isHabit) return true;
    
    // 首次运行或没有上次重建记录，必须重建
    if (!task.habitDetails || !task.habitDetails.lastRebuildAt) {
        console.log(`[shouldRebuildHabitStreak] 🔄 首次重建: ${task.name}`);
        return true;
    }
    
    const lastRebuildTime = new Date(task.habitDetails.lastRebuildAt).getTime();
    const now = Date.now();
    const daysSinceLastRebuild = (now - lastRebuildTime) / (1000 * 60 * 60 * 24);
    
    // 阈值1：距离上次重建超过7天
    if (daysSinceLastRebuild > 7) {
        console.log(`[shouldRebuildHabitStreak] 🔄 超过7天未重建 (${daysSinceLastRebuild.toFixed(1)}天): ${task.name}`);
        return true;
    }
    
    // 阈值2：检查自上次重建以来的交易变化数量
    const taskTxs = (typeof transactionIndex !== 'undefined' && transactionIndex.has(task.id))
        ? transactionIndex.get(task.id)
        : transactions.filter(t => t.taskId === task.id);
    
    const recentTxCount = taskTxs.filter(tx => {
        const txTime = new Date(tx.timestamp).getTime();
        return txTime > lastRebuildTime;
    }).length;
    
    if (recentTxCount > 5) {
        console.log(`[shouldRebuildHabitStreak] 🔄 新增${recentTxCount}笔交易 (>5): ${task.name}`);
        return true;
    }
    
    console.log(`[shouldRebuildHabitStreak] ⏭️ 无需重建 (${daysSinceLastRebuild.toFixed(1)}天, ${recentTxCount}笔新交易): ${task.name}`);
    return false;
}

// [v9.0.7] 习惯系统重构 - rebuildHabitStreak 单一数据源
// 核心改动：
//   1) 永远从 transactions 数组读取，不依赖 transactionIndex
//   2) 返回 {prevStreak, newStreak, lastCompletionDate} 给 processHabitCompletion
//   3) 消除 transactionIndex 空索引导致 streak=1 的灾难
function rebuildHabitStreak(task) {
    if (!task || !task.isHabit) return null;

    // [v9.37.2] 取消交易全量门控：调用方（loadAll 尾部 / DAL 写入路径 / watch 回推）均在
    // 交易全量就绪后执行，不再需要"未全量则跳过"的中间态判断

    // [v9.0.7] 单一数据源：始终用 transactions.filter
    // 之前 transactionIndex 路径在 applyDataState 后索引为空时，
    // addToTransactionIndex 添加 1 笔新交易后，索引中只含 1 笔
    // 导致 streak 算成 1，覆盖原本的连胜数据
    const prevStreak = task.habitDetails?.streak || 0;
    const prevLastCompletionDate = task.habitDetails?.lastCompletionDate || null;

    console.log(`[rebuildHabitStreak] 🔄 重建连胜: ${task.name} (prevStreak=${prevStreak})`);

    // 1. [v9.0.7] 从 transactions 数组读取，不再使用 transactionIndex
    const taskTransactions = transactions
        .filter(t => t.taskId === task.id && t.type === 'earn' && !t.undone)
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    const { period, targetCountInPeriod } = task.habitDetails;
    const targetCount = targetCountInPeriod || 1;
    // [v9.37.2] 达标口径统一：周期目标次数 = 「达标的完成次数」，不是累计分钟数
    //   旧实现两处口径错误：
    //   ① 时长型（continuous/continuous_redeem）把「分钟数」累加后与「次数」比较 → 单位错乱，1 分钟即算达标
    //   ② 达标型用交易金额（含倍率与达标奖励）与目标时长比较 → 倍率 > 1 时，未达标也被判成达标
    const targetSeconds = getTaskGoalSeconds(task);
    const needTargetMet = hasGoal(task);

    // 2. 按周期分组，统计每个周期是否达标
    const periods = new Map(); // Key: periodKey, Value: { count, firstTxDate, isQualified }

    for (const tx of taskTransactions) {
        const txDate = new Date(tx.timestamp);

        // [v9.0.7] 使用本地时区（Asia/Shanghai）切片周期起始日
        // 之前用 txDate.getFullYear/getMonth/getDate 是浏览器本地时区
        // 在用户时区 ≠ 系统时区时可能出现边界错位
        const localDate = new Date(txDate.getTime() + (new Date().getTimezoneOffset() + 8 * 60) * 60 * 1000);
        // 上面的转换等价于 +8 小时，但保持代码兼容 getLocalDateString
        let periodStartDate;
        if (period === 'daily') {
            periodStartDate = new Date(txDate.getFullYear(), txDate.getMonth(), txDate.getDate());
        } else if (period === 'weekly') {
            const day = txDate.getDay();
            const diff = day === 0 ? 6 : day - 1;
            periodStartDate = new Date(txDate.getTime() - diff * 86400000);
            periodStartDate.setHours(0, 0, 0, 0);
        } else { // monthly
            periodStartDate = new Date(txDate.getFullYear(), txDate.getMonth(), 1);
        }

        const periodKey = getLocalDateString(periodStartDate);

        if (!periods.has(periodKey)) {
            periods.set(periodKey, { count: 0, firstTxDate: txDate, isQualified: false });
        }

        const periodData = periods.get(periodKey);

        // [v9.45.0] 超时完成：该周期保留在 periods 中（使其成为未达标周期 → 连胜归零），但不计完成次数
        if (tx.onTime === false) continue;

        // [v9.37.2] 只有「达标」的这一次才计入周期完成次数（不达标不计）
        //   ① 新数据：交易上已落 targetMet 标记 → 直接采用（最准确，含倒计时 achieved 的情况）
        //   ② 历史数据：用「实际时长 ≥ 目标时长」判定（getRawUsageSeconds 不含倍率/达标奖励）
        if (needTargetMet) {
            let met;
            if (typeof tx.targetMet === 'boolean') {
                met = tx.targetMet;
            } else {
                const rawSeconds = getRawUsageSecondsFromTransaction(tx);
                met = rawSeconds >= targetSeconds;
            }
            if (met) {
                periodData.count++;
            }
        } else {
            periodData.count++;
        }

        // 判断该周期是否已达标（只标记一次）
        if (!periodData.isQualified && periodData.count >= targetCount) {
            periodData.isQualified = true;
        }
    }

    // 3. 遍历达标的周期，计算 streak
    const sortedPeriodKeys = Array.from(periods.keys()).sort();
    let newStreak = 0;
    let lastCompletionDateStr = null;
    // [v9.34.x-fix] 连续性按周期序号判断（与 app-1.js computeHabitStreakFromTransactions 同一算法）
    // 旧逻辑用"周期内第一笔交易日期"的绝对日差（weekly 要求恰好 7 天）判断连续，
    // 导致每周不同天完成的习惯 streak 永远卡在 1、习惯奖励几乎从不发放（如"称体重"）
    let lastPeriodSeq = null;

    for (const periodKey of sortedPeriodKeys) {
        const periodData = periods.get(periodKey);

        if (!periodData.isQualified) {
            // 未达标周期 → streak 归零，从下一达标周期重新开始
            newStreak = 0;
            lastCompletionDateStr = null;
            lastPeriodSeq = null;
            continue;
        }

        const seq = getHabitPeriodSeq(periodKey, period);
        if (lastPeriodSeq === null) {
            // 第一个达标的周期
            newStreak = 1;
        } else {
            // 检查是否与上一个达标的周期连续（按周期序号，而非 firstTxDate 绝对日差）
            newStreak = (seq === lastPeriodSeq + 1) ? newStreak + 1 : 1;
        }
        lastPeriodSeq = seq;

        // [v9.34.x-fix] lastCompletionDate 存周期起始日（原存周期内第一笔交易日期）
        lastCompletionDateStr = periodKey;
    }

    // 4. 更新 task.habitDetails
    task.habitDetails.streak = newStreak;
    task.habitDetails.lastCompletionDate = lastCompletionDateStr;
    task.habitDetails.lastRebuildAt = new Date().toISOString();

    // 5. 同步到云端
    const streakChanged = prevStreak !== newStreak;
    const lastDateChanged = prevLastCompletionDate !== lastCompletionDateStr;
    if (streakChanged || lastDateChanged) {
        console.log(`[rebuildHabitStreak] ✅ ${task.name}: streak ${prevStreak} → ${newStreak}, lastDate ${prevLastCompletionDate} → ${lastCompletionDateStr}`);
        // [v9.37.2] 冷启动批量重建时改为"延迟到实时就绪后分批写回"：
        //   启动路径会对全部习惯做一次重建，若此时逐个打云函数（实测 61 个），
        //   会把紧随其后的 WebSocket 预热查询挤后数秒（UI→实时就绪 656ms → 3177ms）。
        //   本地值已用全量交易算准，延迟写回不影响显示；若进程在写回前退出，
        //   云端保留旧值 → 下次启动重新算出同一结果（幂等，无数据风险）。
        if (window.__deferHabitCloudSync && typeof __queueHabitCloudSync === 'function') {
            __queueHabitCloudSync(task);
        } else if (isLoggedIn() && typeof DAL?.saveTask === 'function') {
            DAL.saveTask(task).catch(err => console.error('[rebuildHabitStreak] 任务同步失败:', err));
        }
    } else {
        console.log(`[rebuildHabitStreak] ⏭️ ${task.name}: streak无变化 (${newStreak})`);
    }

    // [v9.0.7] 返回 prev/new 给 processHabitCompletion，避免两次读数据漂移
    return {
        prevStreak,
        newStreak,
        lastCompletionDate: lastCompletionDateStr,
        streakChanged,
        lastDateChanged
    };
}

// [v9.37.2] 冷启动习惯连胜"延迟写回"队列
// 背景：启动时对所有习惯重建一次连胜，值变化者需写回云端。若并发写回，会与紧随其后的
//   subscribeAll（WebSocket 预热）抢同一条请求通道，实测把"实时就绪"推迟约 2.5s。
// 策略：启动期只入队（本地值已正确），实时就绪后再小批（3 并发）写回，既不阻塞冷启动，
//   也不会在启动瞬间打满云函数配额；失败由既有同步兜底（watch/reconcile）覆盖。
const __habitCloudSyncQueue = [];
function __queueHabitCloudSync(task) {
    if (!task || __habitCloudSyncQueue.some(t => t.id === task.id)) return;
    __habitCloudSyncQueue.push(task);
}

function __flushHabitCloudSync() {
    if (__habitCloudSyncQueue.length === 0) return;
    // ⚠️ 前置校验必须在"出队"之前：否则未登录/未就绪时会把待写回项静默丢弃
    if (typeof isLoggedIn === 'function' && !isLoggedIn()) {
        console.warn(`[v9.37.2] [habitCloudSync] 未登录，保留 ${__habitCloudSyncQueue.length} 项待写回（下次放行时重试）`);
        return;
    }
    if (typeof DAL === 'undefined' || typeof DAL.saveTask !== 'function') return;
    const pending = __habitCloudSyncQueue.splice(0, __habitCloudSyncQueue.length);
    console.log(`[v9.37.2] [habitCloudSync] 实时就绪后延迟写回 ${pending.length} 个习惯的连胜（3 并发分批）`);
    const BATCH = 3;
    (async () => {
        let ok = 0;
        for (let i = 0; i < pending.length; i += BATCH) {
            const results = await Promise.allSettled(
                pending.slice(i, i + BATCH).map(t => {
                    try { return DAL.saveTask(t); } catch (e) { return Promise.resolve(); }
                })
            );
            ok += results.filter(r => r.status === 'fulfilled').length;
        }
        console.log(`[v9.37.2] [habitCloudSync] 写回完成 ${ok}/${pending.length}`);
    })().catch(e => console.warn('[v9.37.2] [habitCloudSync] 写回异常（数据无风险，云端保留旧值）:', e?.message || e));
}

// [v9.37.2] 当前周期该习惯是否已达标 —— 与 rebuildHabitStreak 完全同一口径（达标才计次）
// 仅用于展示（迷你卡片任务名变金），不写回任何状态、不发奖励
function isHabitPeriodMet(task, referenceDate = new Date()) {
    if (!task || !task.isHabit || !task.habitDetails) return false;
    // [v9.37.2] 交易在启动阶段即全量就绪，无需再判"未全量"

    const targetCount = task.habitDetails.targetCountInPeriod || 1;
    const targetSeconds = getTaskGoalSeconds(task);
    const needTargetMet = hasGoal(task);

    const { periodStart, periodEnd } = getHabitPeriodInfo(task, transactions, referenceDate);
    const periodTxs = transactions.filter(t =>
        t.taskId === task.id && t.type === 'earn' && !t.undone &&
        isTransactionInHabitPeriod(t, periodStart, periodEnd)
    );

    let count = 0;
    for (const tx of periodTxs) {
        // [v9.45.0] 超时不计入本期达标次数
        if (tx.onTime === false) continue;
        if (needTargetMet) {
            const met = (typeof tx.targetMet === 'boolean')
                ? tx.targetMet
                : (getRawUsageSecondsFromTransaction(tx) >= targetSeconds);
            if (!met) continue;
        }
        count++;
    }
    return count >= targetCount;
}

/* ============================================================
   [v9.44.0] 标准任务卡「开始」长按 → 本次目标时长（MVP）
   ------------------------------------------------------------
   · 点按 = 普通开始（行为完全不变，仍走 inline onclick → startTask）
   · 长按 420ms / 8px 容差 → 按钮两侧短竖线展开成半包括号（240ms）
   · 以按钮为锚点弹出面板：默认「无目标」，预设 15 / 25(番茄钟) / 45 / 60，
     末项「自定义…」复用 SleepDurationWheel（与长按数字滚轮同一套引擎）
   · 同一次触摸内：滑到哪项松手即开始；拖出面板＝取消；取消静默收回
   · 目标只写入本次 runningData.tempTargetSeconds，不写回 task，不参与金额
   · 动效只作用于独立细线/面板（transform/opacity），不缩放毛玻璃卡片
   ============================================================ */
const __TGT_LONG_PRESS_MS = 420;
const __TGT_MOVE_TOL = 8;
const __TGT_CUSTOM_DWELL_MS = 160;
const __TGT_ITEMS = [
    { sec: 0,    label: '无目标', sub: '普通开始' },
    { sec: 900,  label: '15 分钟' },
    { sec: 1500, label: '25 分钟', sub: '番茄钟' },
    { sec: 2700, label: '45 分钟' },
    { sec: 3600, label: '60 分钟' },
    { sec: -1,   label: '自定义…', sub: '5–180 分钟' },
    { sec: -2,   label: '取消', sub: '' }
];

let __tgtSession = null;
let __tgtPanelEl = null;
let __tgtHeadEl = null;
let __tgtListEl = null;
let __tgtWheelWrap = null;
let __tgtWheelBox = null;
let __tgtWheelInstance = null;
let __tgtWheelValue = 30;
let __tgtSuppressTaskId = null;
let __tgtSuppressTimer = 0;
let __tgtCloseTimer = 0;

function __tgtHaptic(ms) {
    try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) { /* 忽略 */ }
}

function __tgtTickSound() {
    try {
        if (typeof __sdpAudio !== 'undefined' && __sdpAudio) __sdpAudio.click(1);
    } catch (e) { /* 静默 */ }
}

function __tgtEnsurePanel() {
    if (__tgtPanelEl) return;
    const p = document.createElement('div');
    p.className = 'tgt-panel';
    p.hidden = true;
    p.setAttribute('role', 'menu');
    p.setAttribute('aria-label', '本次目标时长');

    const head = document.createElement('div');
    head.className = 'tgt-head';
    head.textContent = '本次目标时长';

    const list = document.createElement('div');
    list.className = 'tgt-list';

    const wrap = document.createElement('div');
    wrap.className = 'tgt-wheel-wrap';
    wrap.hidden = true;
    const box = document.createElement('div');
    box.className = 'tgt-wheel';
    wrap.appendChild(box);

    p.appendChild(head);
    p.appendChild(list);
    p.appendChild(wrap);
    document.body.appendChild(p);

    p.addEventListener('pointerdown', __tgtPanelPointerDown, { passive: false });
    __tgtPanelEl = p;
    __tgtHeadEl = head;
    __tgtListEl = list;
    __tgtWheelWrap = wrap;
    __tgtWheelBox = box;
}

function __tgtBuildItems() {
    __tgtListEl.innerHTML = '';
    __TGT_ITEMS.forEach((it, i) => {
        const row = document.createElement('div');
        row.className = 'tgt-item' + (it.sec === -2 ? ' is-cancel' : '');
        row.setAttribute('data-tgt-sec', String(it.sec));
        row.setAttribute('data-tgt-idx', String(i));
        const label = document.createElement('span');
        label.className = 'tgt-label';
        label.textContent = it.label;
        row.appendChild(label);
        if (it.sub) {
            const sub = document.createElement('span');
            sub.className = 'tgt-sub';
            sub.textContent = it.sub;
            row.appendChild(sub);
        }
        __tgtListEl.appendChild(row);
    });
}

function __tgtEnsureWheel() {
    if (__tgtWheelInstance) return;
    if (typeof SleepDurationWheel !== 'function') return;
    __tgtWheelInstance = new SleepDurationWheel(__tgtWheelBox);
    __tgtWheelInstance.onChange = (v) => {
        __tgtWheelValue = v;
        if (__tgtHeadEl) __tgtHeadEl.textContent = `本次目标 ${v} 分钟`;
    };
    __tgtWheelInstance.onSettled = () => {
        if (!__tgtSession) return;
        // 滚轮值单位是「分钟」，提交给 startTask 的目标必须是「秒」
        __tgtCommit(__tgtWheelValue * 60);
    };
}

function __tgtPanelPointerDown(e) {
    const s = __tgtSession;
    if (!s) return;
    const row = e.target && e.target.closest ? e.target.closest('.tgt-item') : null;

    // 列表态：支持直接点选（也用于上一次手势 pointerup 丢失时的兜底）
    if (!s.custom) {
        if (!row) return;
        const sec = Number(row.getAttribute('data-tgt-sec'));
        __tgtSelect(row);
        e.preventDefault();
        if (sec === -2) { __tgtAbort(); return; }
        if (sec === -1) { __tgtEnterCustom(false); return; }
        __tgtCommit(sec);
        return;
    }

    if (row) return;
    if (!__tgtWheelInstance) return;
    try { __tgtPanelEl.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    s.wheelPid = e.pointerId;
    s.wheelActive = true;
    __tgtHaptic(4);
    __tgtWheelInstance.startDrag(e.pointerId, e.clientY);
    e.preventDefault();
}

function __tgtItemAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const row = el && el.closest ? el.closest('.tgt-item') : null;
    return (row && __tgtPanelEl && __tgtPanelEl.contains(row)) ? row : null;
}

function __tgtSetOutside(out) {
    const s = __tgtSession;
    if (!s || s.outside === out) return;
    s.outside = out;
    if (__tgtPanelEl) __tgtPanelEl.classList.toggle('tgt-outside', out);
    if (out) {
        if (s.selectedEl) s.selectedEl.classList.remove('sel');
        s.selectedEl = null;
    }
}

function __tgtSelect(row) {
    const s = __tgtSession;
    if (!s || !row) return;
    __tgtSetOutside(false);
    if (s.selectedEl === row) return;
    if (s.selectedEl) s.selectedEl.classList.remove('sel');
    s.selectedEl = row;
    row.classList.add('sel');
    __tgtHaptic(4);
    __tgtTickSound();
}

function __tgtPosition() {
    const s = __tgtSession;
    if (!s || !__tgtPanelEl) return;
    const rect = s.btn.getBoundingClientRect();
    const pw = __tgtPanelEl.offsetWidth || 200;
    const ph = __tgtPanelEl.offsetHeight || 260;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left + rect.width / 2 - pw / 2;
    left = Math.max(8, Math.min(left, vw - pw - 8));
    let top = rect.bottom + 8;
    if (top + ph > vh - 8) top = Math.max(8, rect.top - ph - 8);
    __tgtPanelEl.style.left = left + 'px';
    __tgtPanelEl.style.top = top + 'px';
}

function __tgtOpen() {
    const s = __tgtSession;
    if (!s) return;
    s.timer = 0;
    s.live = true;
    s.btn.classList.remove('tgt-closing');
    s.btn.classList.add('tgt-hold');
    __tgtHaptic(10);
    __tgtTickSound();

    __tgtEnsurePanel();
    __tgtBuildItems();
    clearTimeout(__tgtCloseTimer);
    __tgtHeadEl.textContent = '本次目标时长';
    __tgtListEl.hidden = false;
    __tgtWheelWrap.hidden = true;
    __tgtPanelEl.classList.remove('tgt-outside');
    __tgtPanelEl.hidden = false;

    s.custom = false;
    s.outside = false;
    s.wheelActive = false;
    s.wheelPid = null;
    const first = __tgtListEl.querySelector('.tgt-item');
    s.selectedEl = first;
    if (first) first.classList.add('sel');

    __tgtPosition();
    requestAnimationFrame(() => {
        if (__tgtSession === s && __tgtPanelEl) __tgtPanelEl.classList.add('show');
    });
}

function __tgtEnterCustom(keepDrag) {
    const s = __tgtSession;
    if (!s || s.custom) return;
    __tgtEnsureWheel();
    if (!__tgtWheelInstance) return;
    if (s.dwell) { clearTimeout(s.dwell); s.dwell = 0; }
    s.custom = true;
    s.outside = false;
    if (__tgtPanelEl) __tgtPanelEl.classList.remove('tgt-outside');
    __tgtListEl.hidden = true;
    __tgtWheelWrap.hidden = false;
    __tgtWheelInstance.setRange(5, 180, __tgtWheelValue, 5);
    __tgtWheelInstance.format = (v) => `${v}`;
    __tgtWheelInstance.render();
    __tgtHeadEl.textContent = `本次目标 ${__tgtWheelValue} 分钟`;
    __tgtPosition();
    __tgtHaptic(10);
    if (keepDrag && s.pid) {
        s.wheelActive = true;
        s.wheelPid = s.pid;
        __tgtWheelInstance.startDrag(s.pid, s.lastY || s.sy);
    }
}

function __tgtCancelPending() {
    const s = __tgtSession;
    if (!s) return;
    if (s.timer) { clearTimeout(s.timer); s.timer = 0; }
    __tgtSession = null;
    s.btn.classList.remove('tgt-hold', 'tgt-closing');
}

function __tgtAbort() {
    const s = __tgtSession;
    if (!s) return;
    __tgtClose();
}

function __tgtCommit(sec) {
    const s = __tgtSession;
    if (!s) return;
    const taskId = s.taskId;
    __tgtSuppressTaskId = taskId;
    clearTimeout(__tgtSuppressTimer);
    __tgtSuppressTimer = setTimeout(() => { __tgtSuppressTaskId = null; }, 800);
    __tgtClose();
    startTask(null, taskId, sec);
}

function __tgtClose() {
    const s = __tgtSession;
    __tgtSession = null;
    if (s) {
        if (s.timer) clearTimeout(s.timer);
        if (s.dwell) clearTimeout(s.dwell);
        s.btn.classList.remove('tgt-hold');
        s.btn.classList.add('tgt-closing');
        setTimeout(() => s.btn.classList.remove('tgt-closing'), 200);
    }
    if (__tgtWheelInstance) __tgtWheelInstance.stop();
    if (__tgtPanelEl) {
        __tgtPanelEl.classList.remove('show', 'tgt-outside');
        clearTimeout(__tgtCloseTimer);
        __tgtCloseTimer = setTimeout(() => {
            if (!__tgtSession && __tgtPanelEl) __tgtPanelEl.hidden = true;
        }, 180);
    }
}

function __tgtOnPointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (__tgtSession) {
        // 面板已打开：点面板内交给面板处理；点面板外一律先收起（兜底 pointerup 丢失）
        if (__tgtPanelEl && __tgtPanelEl.contains(e.target)) return;
        __tgtAbort();
        return;
    }
    const btn = e.target && e.target.closest ? e.target.closest('[data-start-task]') : null;
    if (!btn) return;
    const taskId = btn.getAttribute('data-start-task');
    const task = tasks.find(t => t.id === taskId);
    if (!task || task.type !== 'continuous' || runningTasks.has(taskId)) return;

    __tgtSession = {
        pid: e.pointerId,
        taskId: taskId,
        btn: btn,
        sx: e.clientX,
        sy: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        timer: 0,
        dwell: 0,
        live: false,
        selectedEl: null,
        custom: false,
        outside: false,
        wheelActive: false,
        wheelPid: null
    };
    try { btn.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    const s = __tgtSession;
    s.timer = setTimeout(__tgtOpen, __TGT_LONG_PRESS_MS);
}

function __tgtOnPointerMove(e) {
    const s = __tgtSession;
    if (!s) return;

    // 自定义轮盘：松手后重新按下拖动（新指针）
    if (s.custom && s.wheelPid !== null && e.pointerId === s.wheelPid && __tgtWheelInstance) {
        e.preventDefault();
        __tgtWheelInstance.moveDrag(e.pointerId, e.clientY);
        return;
    }
    if (e.pointerId !== s.pid) return;

    if (!s.live) {
        if (s.timer && Math.hypot(e.clientX - s.sx, e.clientY - s.sy) > __TGT_MOVE_TOL) {
            __tgtCancelPending();
        }
        return;
    }

    e.preventDefault();
    s.lastX = e.clientX;
    s.lastY = e.clientY;

    if (s.custom) {
        if (s.wheelActive && __tgtWheelInstance) __tgtWheelInstance.moveDrag(e.pointerId, e.clientY);
        return;
    }

    const hit = __tgtItemAt(e.clientX, e.clientY);
    if (hit) {
        if (s.dwell) { clearTimeout(s.dwell); s.dwell = 0; }
        __tgtSelect(hit);
        const sec = Number(hit.getAttribute('data-tgt-sec'));
        if (sec === -1 && !s.custom) {
            s.dwell = setTimeout(() => {
                s.dwell = 0;
                if (__tgtSession === s && !s.custom) __tgtEnterCustom(true);
            }, __TGT_CUSTOM_DWELL_MS);
        }
        return;
    }

    // 不在任何选项上：滚动经过面板内空白不取消；拖出面板才进入取消态
    if (__tgtPanelEl) {
        const r = __tgtPanelEl.getBoundingClientRect();
        const outside = e.clientX < r.left - 12 || e.clientX > r.right + 12 ||
                        e.clientY < r.top - 12 || e.clientY > r.bottom + 12;
        __tgtSetOutside(outside);
    }
}

function __tgtOnPointerUp(e, cancelled) {
    const s = __tgtSession;
    if (!s) return;

    // 自定义轮盘：新指针松手
    if (s.custom && s.wheelPid !== null && e.pointerId === s.wheelPid) {
        s.wheelPid = null;
        s.wheelActive = false;
        if (!cancelled && __tgtWheelInstance) __tgtWheelInstance.endDrag();
        return;
    }
    if (e.pointerId !== s.pid) return;

    if (!s.live) {
        __tgtCancelPending();
        return;
    }

    if (s.custom) {
        if (s.wheelActive && __tgtWheelInstance) {
            s.wheelActive = false;
            if (cancelled) __tgtAbort();
            else __tgtWheelInstance.endDrag();
        }
        return;
    }

    if (cancelled || s.outside || !s.selectedEl) {
        __tgtAbort();
        return;
    }

    const sec = Number(s.selectedEl.getAttribute('data-tgt-sec'));
    if (sec === -2) { __tgtAbort(); return; }
    if (sec === -1) { __tgtEnterCustom(false); return; }
    __tgtCommit(sec);
}

document.addEventListener('pointerdown', __tgtOnPointerDown, true);
document.addEventListener('pointermove', __tgtOnPointerMove, { passive: false, capture: true });
document.addEventListener('pointerup', (e) => __tgtOnPointerUp(e, false), true);
document.addEventListener('pointercancel', (e) => __tgtOnPointerUp(e, true), true);

// 长按已选中选项：拦掉随后补发的 click，避免「选了目标又普通开始」重复触发
document.addEventListener('click', (e) => {
    if (!__tgtSuppressTaskId) return;
    const btn = e.target && e.target.closest ? e.target.closest('[data-start-task]') : null;
    if (!btn) return;
    if (btn.getAttribute('data-start-task') === __tgtSuppressTaskId) {
        e.preventDefault();
        e.stopPropagation();
        __tgtSuppressTaskId = null;
    }
}, true);

// 自定义态：点面板外部 / 按 Esc 取消（未选时才允许）
document.addEventListener('pointerdown', (e) => {
    const s = __tgtSession;
    if (!s || !s.custom) return;
    if (__tgtPanelEl && __tgtPanelEl.contains(e.target)) return;
    __tgtAbort();
}, true);

document.addEventListener('keydown', (e) => {
    if (!__tgtSession) return;
    if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        __tgtAbort();
    }
});


