﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿// ⚠️ 版本更新规则 (必读)：
// 1. APP_VERSION 和版本日志的更新【必须】由用户明确下达命令后才能修改
// 2. 用户会在更新开始前告知本次版本号
// 3. 版本日志应在整个版本更新完成后才添加
// 4. 未经用户授权，禁止自行修改版本号！
// [v9.2.0] 详细变更说明见 AGENTS.md
// [v9.2.1] v9.0.12 续作：isImportMode 声明 + Tx/Profile 心跳 + startTask clientId + null-safe + 动态退避 + completionCount 工具
// [v9.2.2] Watch 生命周期修复：beforeunload 清理 Watch + Watchdog 补偿同步时序 + 重建后心跳重置
// [v9.2.3] 冷启动不加载数据修复：DAL.init 重试 + 移除 handlePostLoginDataInit 的 if(hasData) gate + ensureEmptyProfileForNewUser 防御
// [v9.2.3] 监听状态显示器优化：拆分"已连接/已同步"两态 + 自愈后补偿同步 + 重连倒计时 + 诊断面板实时刷新 + 登出重置降级状态 + UI 防抖 + CSS 过渡
// [v9.3.0] 同步链路幂等化：recordFailure 错误序列化（避免 [object Object]）+ callMutation 1003 静默化（云函数 1003→410 幂等的兜底防护）
// [v9.3.1] 架构重构：悬浮窗定时器状态以原生 Service 为唯一事实来源。修复 30+ 分钟后"任务消失/计时被吞"根因
// [v9.3.2] Bug 1 修复：stopTask/cancelTask 静默期追踪 + __onFloatingTimerAction 恢复逻辑改为"云端权威源"（修复 v9.3.1 的"任务复活"回归）
// [v9.3.3 final] 原生层云端同步保活：CloudSyncScheduler（WorkManager 周期任务） + __onNativeCloudDelta + visibilitychange always-reconcile + JS 心跳失败上报
const APP_VERSION = 'v9.45.0';

// [v9.3.3 final] App 启动时间戳（用于"初始化中"状态窗口判定）
// 注：声明为 const 而非 let，避免被覆盖
const __appStartedAt = Date.now();

// [v9.17.0-fix] 设备性能分层：决定任务卡片背景图渲染策略
// high = 完整 blur(18px) + 3 层渲染（旗舰机/PC）
// mid  = 弱化 blur(10px) + 3 层渲染（中端机）
// low  = 跳过 blur 层 + 2 层渲染（中低端机，滚动不再掉帧）
(function detectPerfTier() {
    try {
        const cores = navigator.hardwareConcurrency || 4;
        const memory = navigator.deviceMemory || 4; // GB（部分浏览器不支持）
        const ua = navigator.userAgent || '';
        const isMobile = /Mobi|Android|iPhone|iPad/i.test(ua);
        const isLowCores = cores <= 4;
        const isLowMemory = memory <= 4;

        let tier = 'high';
        if (isMobile && isLowCores && isLowMemory) {
            tier = 'low';
        } else if (isMobile && (isLowCores || isLowMemory)) {
            tier = 'mid';
        }

        window.__perfTier = tier;
        // 等 document.body 存在后再设置属性（脚本可能在 <head> 中加载）
        const setBodyAttr = () => {
            if (document.body) {
                document.body.setAttribute('data-perf', tier);
            } else {
                setTimeout(setBodyAttr, 10);
            }
        };
        setBodyAttr();
        console.log(`[Perf] 设备性能分层: ${tier} (cores=${cores}, memory=${memory}GB, mobile=${isMobile})`);
    } catch (e) {
        window.__perfTier = 'high'; // 兜底：保持现状
        console.warn('[Perf] 性能检测失败，默认 high:', e);
    }
})();

// [v9.3.3 final] 跟踪"原生层最后一次成功注入 delta"的时间戳
// 由 __onNativeCloudDelta 注入成功后赋值（与 __watchLastHeartbeatAt 取 max）
window.__lastNativeDeltaInjectedAt = 0;
// [v5.8.1] Event Sourcing 准备：事件日志静默记录
// 这是迁移到事件驱动架构的第一步，目前只记录不使用
const EVENT_TYPES = {
    // 任务生命周期
    TASK_CREATED: 'TASK_CREATED',
    TASK_UPDATED: 'TASK_UPDATED',
    TASK_DELETED: 'TASK_DELETED',
    // 任务执行
    TASK_STARTED: 'TASK_STARTED',
    TASK_PAUSED: 'TASK_PAUSED',
    TASK_RESUMED: 'TASK_RESUMED',
    TASK_COMPLETED: 'TASK_COMPLETED',
    TASK_STOPPED: 'TASK_STOPPED', // 持续类结束（含消费）
    TASK_CANCELLED: 'TASK_CANCELLED',
    // 补录和撤回
    TASK_BACKDATED: 'TASK_BACKDATED',
    TRANSACTION_UNDONE: 'TRANSACTION_UNDONE',
    // 习惯相关
    HABIT_STREAK_ADVANCED: 'HABIT_STREAK_ADVANCED',
    HABIT_STREAK_BROKEN: 'HABIT_STREAK_BROKEN',
    // 设置
    SETTINGS_CHANGED: 'SETTINGS_CHANGED',
};

// [v9.12.1 修复] 全局未捕获 Promise 拒绝处理器：过滤 CloudBase SDK 内部 WebSocket 断开后
// 的未捕获拒绝（wsclient.send timedout / invalid state / pong timed out），
// 这些错误已由 Watch 的 onError 和自愈机制系统级处理，无需输出到控制台。
// 根因：SDK 内部有排队消息队列，WebSocket 断开后所有 pending 操作都会以 unhandled rejection 抛出。
window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    if (!reason) return;
    const msg = (reason?.message || String(reason) || '');
    // 仅过滤 CloudBase SDK 的 WebSocket 相关错误
    if (msg.includes('wsclient.send timedout') || msg.includes('pong timed out') || msg.includes('invalid state: ws connection not exists')) {
        event.preventDefault();
        console.debug('🔇 [SDK] 抑制未捕获拒绝:', msg);
        return;
    }
    // [v9.3.0] callMutation 1003 静默化（云函数 1003→410 幂等的兜底防护）
    // 1003 = 云函数并发限流，是降级/幂等机制的一部分，不是真正的错误
    if (msg.includes('ERR_CALL_MUTATION_1003') || msg.includes('1003')) {
        event.preventDefault();
        return;
    }
});

// 客户端唯一标识（用于区分多端事件来源）
let clientId = localStorage.getItem('tb_client_id');
if (!clientId) {
    clientId = 'client_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    localStorage.setItem('tb_client_id', clientId);
}

// [v9.2.1] 显式声明：消除隐式全局，避免 PWA 启动后首次 Transaction onChange 抛 ReferenceError
let isImportMode = false;

// [v7.27.0] logEvent: Event Sourcing 已废弃，保留调用兼容
function logEvent() {}

// [v5.6.0] Toast 通知函数
// [v6.0.0] 支持全局通透模式
function showToast(message, duration = 2000, opts = {}) {
    // [v9.12.1] 防御性处理：防止对象被直接显示为 [object Object]
    if (message !== null && typeof message === 'object') {
        console.warn('[showToast] 收到对象类型消息，已序列化。调用栈:', new Error().stack);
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

    // 移除已有的 toast
    const existingToast = document.getElementById('toastNotification');
    if (existingToast) {
        existingToast.remove();
    }

    // 检查是否是通透模式
    const isGlassMode = document.body.classList.contains('glass-mode');

    // 创建 toast 元素
    const toast = document.createElement('div');
    toast.id = 'toastNotification';
    toast.textContent = message;
    // [v9.45.0] 第二行小字（时限超时提示：不计习惯、连胜与周期额度）
    if (opts && opts.sub) {
        const subEl = document.createElement('div');
        subEl.className = 'toast-sub';
        subEl.textContent = String(opts.sub);
        toast.appendChild(subEl);
    }
    
    if (isGlassMode) {
        toast.style.cssText = `
            position: fixed;
            bottom: 80px;
            left: 50%;
            transform: translateX(-50%);
            background: linear-gradient(135deg, rgba(255,255,255,0.2) 0%, rgba(255,255,255,0.12) 100%);
            border: 1px solid rgba(255, 255, 255, 0.3);
            backdrop-filter: blur(20px);
            -webkit-backdrop-filter: blur(20px);
            color: white;
            text-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
            padding: 12px 24px;
            border-radius: 24px;
            font-size: 0.9rem;
            z-index: 100000;
            opacity: 0;
            transition: opacity 0.3s ease;
            max-width: 80%;
            text-align: center;
            box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
        `;
    } else {
        const isDark = document.body.getAttribute('data-theme') === 'dark';
        const primaryColor = getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim() || '#2196F3';
        toast.style.cssText = `
            position: fixed;
            bottom: 80px;
            left: 50%;
            transform: translateX(-50%);
            background: ${isDark ? 'rgba(0, 0, 0, 0.85)' : primaryColor};
            color: white;
            padding: 12px 24px;
            border-radius: 24px;
            font-size: 0.9rem;
            z-index: 100000;
            opacity: 0;
            transition: opacity 0.3s ease;
            max-width: 80%;
            text-align: center;
            box-shadow: 0 4px 16px rgba(0, 0, 0, ${isDark ? '0.4' : '0.2'});
            ${!isDark ? `border: 1px solid ${primaryColor}dd;` : ''}
        `;
    }
    document.body.appendChild(toast);
    
    // 显示动画
    requestAnimationFrame(() => {
        toast.style.opacity = '1';
    });
    
    // 自动隐藏
    setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 300);
    }, duration);
}

const APP_DIRECTORY = {
    // --- 社交/通讯 ---
    "微信": "com.tencent.mm",
    "QQ": "com.tencent.mobileqq",
    "微博": "com.sina.weibo",
    "小红书": "com.xingin.xhs",
    "知乎": "com.zhihu.android",
    "Telegram": "org.telegram.messenger",
    "Twitter": "com.twitter.android",
    "X": "com.twitter.android",
    // --- 视频/娱乐 ---
    "抖音": "com.ss.android.ugc.aweme",
    "快手": "com.smile.gifmaker",
    "B站": "tv.danmaku.bili",
    "哔哩哔哩": "tv.danmaku.bili",
    "YouTube": "com.google.android.youtube",
    "Netflix": "com.netflix.mediaclient",
    "Spotify": "com.spotify.music",
    "网易云音乐": "com.netease.cloudmusic",
    "QQ音乐": "com.tencent.qqmusic",
    // --- 游戏 (最热门) ---
    "王者荣耀": "com.tencent.tmgp.sgame",
    "和平精英": "com.tencent.tmgp.pubgmhd",
    "原神": "com.miHoYo.Yuanshen",
    "崩坏：星穹铁道": "com.miHoYo.hkrpg",
    "金铲铲之战": "com.tencent.jkchess",
    "英雄联盟手游": "com.tencent.lolm",
    "穿越火线": "com.tencent.tmgp.cf",
    "Minecraft": "com.mojang.minecraftpe",
    "第五人格360": "com.netease.dwrg.qihoo",
    "荒野乱斗": "com.tencent.tmgp.supercell.brawlstars",
    "逆水寒": "com.netease.nshm",
    // --- 生活/工具 ---
    "支付宝": "com.eg.android.AlipayGphone",
    "淘宝": "com.taobao.taobao",
    "京东": "com.jingdong.app.mall",
    "拼多多": "com.xunmeng.pinduoduo",
    "美团": "com.sankuai.meituan",
    "饿了么": "me.ele",
    "高德地图": "com.autonavi.minimap",
    "百度地图": "com.baidu.BaiduMap",
    "Chrome": "com.android.chrome",
    "Edge": "com.microsoft.emmx",

    // --- 扩展词典 2025-12 热门应用 ---
    "腾讯视频": "com.tencent.qqlive",
    "爱奇艺": "com.qiyi.video",
    "优酷": "com.youku.phone",
    "芒果TV": "com.hunantv.imgo.activity",
    "抖音极速版": "com.ss.android.ugc.aweme.lite",
    "快手极速版": "com.kuaishou.nebula",
    "今日头条": "com.ss.android.article.news",
    "百度": "com.baidu.searchbox",
    "央视新闻": "cn.cntvnews",
    "网易新闻": "com.netease.newsreader.activity",
    "新浪新闻": "com.sina.news",
    "澎湃新闻": "com.thepaper.news",
    "搜狐新闻": "com.sohu.newsclient",
    "腾讯地图": "com.tencent.map",
    "滴滴出行": "com.sdu.didi.psnger",
    "哈啰出行": "com.hellobike",
    "曹操出行": "com.caocao.gulf",
    "携程": "ctrip.android.view",
    "去哪儿": "com.Qunar",
    "同程旅行": "com.tongcheng.android",
    "12306": "com.MobileTicket",
    "高铁管家": "com.huochebang.station",
    "车来了": "com.ygkj.chelaile.standard",
    "腾讯会议": "com.tencent.wemeet.app",
    "钉钉": "com.alibaba.android.rimet",
    "企业微信": "com.tencent.wework",
    "飞书": "com.ss.android.lark",
    "WPS Office": "cn.wps.moffice_eng",
    "OneNote": "com.microsoft.office.onenote",
    "Word": "com.microsoft.office.word",
    "Excel": "com.microsoft.office.excel",
    "PowerPoint": "com.microsoft.office.powerpoint",
    "Outlook": "com.microsoft.office.outlook",
    "Notion": "com.notion.android",
    "印象笔记": "com.yinxiang",
    "Todoist": "com.todoist",
    "滴答清单": "com.ticktick.task",
    "Forest": "cc.forestapp",
    "Google Keep": "com.google.android.keep",
    "网易有道词典": "com.youdao.dict",
    "喜马拉雅": "com.ximalaya.ting.android",
    "荔枝": "com.lizhi.fm",
    "Kindle": "com.amazon.kindle",
    "掌阅": "com.chaozh.iReaderFree",
    "多看阅读": "com.duokan.reader",
    "微信读书": "com.tencent.weread",
    "得到": "com.luojilab.player",
    "百度网盘": "com.baidu.netdisk",
    "阿里云盘": "com.alicloud.databox",
    "夸克": "com.quark.browser",
    "QQ邮箱": "com.tencent.androidqqmail",
    "网易邮箱大师": "com.netease.mail",
    "Gmail": "com.google.android.gm",
    "Firefox": "org.mozilla.firefox",
    "Brave": "com.brave.browser",
    "Keep健身": "com.gotokeep.keep",
    "咕咚": "com.codoon.gps",
    "Nike Run Club": "com.nike.plusgps",
    "华为运动健康": "com.huawei.health",
    "Zepp Life": "com.huami.watch.hmwatchmanager",
    "Fitbit": "com.fitbit.FitbitMobile",
    "米家": "com.xiaomi.smarthome",
    "华为智能家居": "com.huawei.smarthome",
    "Philips Hue": "com.philips.lighting.hue2",
    "盒马": "com.wudaokou.hippo",
    "大众点评": "com.dianping.v1",
    "美团外卖": "com.sankuai.meituan.takeoutnew",
    "肯德基": "com.yum.android.kfc",
    "麦当劳": "com.mcdonalds.gma.cn",
    "星巴克": "com.starbucks.cn",
    "必胜客": "com.yum.pizzahut",
    "得物": "com.shizhuang.duapp",
    "闲鱼": "com.taobao.idlefish",
    "1688": "com.alibaba.wireless",
    "苏宁易购": "com.suning.mobile.ebuy",
    "京东金融": "com.jd.jrapp",
    "云闪付": "com.unionpay",
    "招商银行": "com.cmbchina.ccd.pluto.cmbActivity",
    "微信国际版": "com.weico.international",
    "Instagram": "com.instagram.android",
    "WhatsApp": "com.whatsapp",
    "LINE": "jp.naver.line.android",
    "Messenger": "com.facebook.orca",
    "Snapchat": "com.snapchat.android",
    "Discord": "com.discord",
    "Slack": "com.Slack",
    "Zoom": "us.zoom.videomeetings",
    "Teams": "com.microsoft.teams",
    "Skype": "com.skype.raider",
    "腾讯课堂": "com.tencent.edu",
    "网易云课堂": "com.netease.edu.study",
    "学习强国": "cn.xuexi.android",
    "Coursera": "org.coursera.android",
    "Khan Academy": "org.khanacademy.android",
    "Duolingo": "com.duolingo",
    "Google Classroom": "com.google.android.apps.classroom",
    "Memrise": "com.memrise.android.memrisecompanion",
    "Speedtest": "com.ookla.speedtest",
    "Airbnb": "com.airbnb.android",
    "Booking": "com.booking"
};

// --- [v6.6.0] 腾讯云 CloudBase 初始化 ---
// [v9.17.9] envId 改为从 ConfigManager 读取，消除硬编码（兼容旧引用 TCB_ENV_ID）
const TCB_ENV_ID = (function () {
    try {
        return (window.configManager && window.configManager.get('cloudbase.envId'))
            || 'cloud1-8gvjsmyd7860b4a3';
    } catch (e) {
        return 'cloud1-8gvjsmyd7860b4a3';
    }
})();

// 全局变量声明（等待 SDK 加载后初始化）
let app = null;
let auth = null;
let db = null;
let _ = null;
let cloudbaseInitialized = false;

// SDK 初始化函数（带重试）
// [v9.0.11-fix] 初始化单例 Promise + 首次失败降噪
let __initCloudBaseLogged = false;
let __cloudBaseReady = null;
let __cloudBaseReadyResolve = null;
let __cloudBaseReadyReject = null;

function initCloudBase() {
    // [v7.31.2-fix] 检查是否在 file:// 协议下运行
    if (window._isFileProtocol) {
        console.error('[CloudBase] Cannot initialize SDK when running from file:// protocol');
        console.error('[CloudBase] Please use a local HTTP server like:');
        console.error('  - npx serve .');
        console.error('  - python -m http.server 8080');
        console.error('  - php -S localhost:8080');
        window.cloudbaseSDKError = 'file_protocol_not_supported';
        if (__cloudBaseReadyReject) __cloudBaseReadyReject(new Error('file_protocol_not_supported'));
        return false;
    }

    // 检查各种可能的全局变量名
    const sdk = window.cloudbase || window.CloudBase || window.tcb;

    if (!sdk) {
        // [v9.0.11-fix] 仅首次失败打日志，避免重复 5 行刷屏
        if (!__initCloudBaseLogged) {
            console.error('[CloudBase] SDK 未加载，等待 SDK 脚本完成（仅首次提示）');
            console.error('[CloudBase] SDK loaded flag:', window.cloudbaseSDKLoaded, 'SDK error:', window.cloudbaseSDKError);
            __initCloudBaseLogged = true;
        }
        return false;
    }

    try {
        // v2 SDK 初始化
        // [v7.9.4] 添加 persistence: 'local' 确保登录状态持久化到 localStorage
        app = sdk.init({
            env: TCB_ENV_ID,
            region: 'ap-shanghai', // 上海地域
            persistence: 'local'   // 持久化到 localStorage（设备重启后保留）
        });

        auth = app.auth();
        db = app.database();
        _ = db.command; // 数据库操作符

        cloudbaseInitialized = true;
        console.log('[CloudBase] SDK initialized successfully');
        // [v9.0.11-fix] 通知所有 await whenCloudBaseReady() 的调用方
        if (__cloudBaseReadyResolve) __cloudBaseReadyResolve();
        return true;
    } catch (e) {
        if (!__initCloudBaseLogged) {
            console.error('[CloudBase] Init error:', e);
            __initCloudBaseLogged = true;
        }
        if (__cloudBaseReadyReject) __cloudBaseReadyReject(e);
        return false;
    }
}

// [v9.0.11-fix] 等待 CloudBase 就绪的 Promise——所有"未就绪"路径静默 await
// 默认 5s 超时，超时静默返回失败，不打 warn（避免刷新后启动期噪音）
function whenCloudBaseReady(timeoutMs = 5000) {
    if (cloudbaseInitialized) return Promise.resolve();
    if (!__cloudBaseReady) {
        __cloudBaseReady = new Promise((res, rej) => {
            __cloudBaseReadyResolve = res;
            __cloudBaseReadyReject  = rej;
        });
    }
    if (timeoutMs <= 0) return __cloudBaseReady;
    return Promise.race([
        __cloudBaseReady,
        new Promise((_, rej) => setTimeout(() => rej(new Error('cloudbase-ready-timeout')), timeoutMs))
    ]);
}

// 等待 SDK 加载后再初始化
// [v9.0.11-fix] 扩时长 20×200ms=4s → 150×200ms=30s，慢网络也能等到
function waitForCloudBase(callback, maxRetries = 150, interval = 200) {
    let retries = 0;

    function tryInit() {
        if (initCloudBase()) {
            if (callback) callback(true);
            return;
        }

        retries++;
        if (retries < maxRetries) {
            // [v9.0.11-fix] 等待过程不刷屏（首次失败已在 initCloudBase 内打）
            setTimeout(tryInit, interval);
        } else {
            console.error('[CloudBase] SDK failed to load after', maxRetries, 'retries (', (maxRetries * interval / 1000), 's)');
            if (callback) callback(false);
        }
    }

    tryInit();
}

// 启动初始化等待
waitForCloudBase(function(success) {
    if (success) {
        console.log('[CloudBase] Ready to use');
        // [v9.37.2-S-DEBUG] T3: CloudBase SDK 就绪（initCloudBase 成功）
        // 补上原有空白段：T2(window.load) → T5(DAL.init) 之间原本零打点，
        // 该段含「SDK 轮询等待 + 登录态恢复 + token 健康度探测」，慢时无法定位卡在谁身上
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t3_cloudbaseReady = performance.now();
            if (window.__bootStage) window.__bootStage('正在验证登录…');
        } catch (e) { /* ignore */ }
        // 尝试恢复登录状态
        refreshLoginState().then(async state => {
            // [v9.15.2-fix] 启动协调：无论登录态是否恢复，都必须 resolve 协调 promise
            // 根因：v9.15.2 初版只在 !state 分支下 resolve；已登录时走 state 分支
            // 根本不会 resolve → initApp 等待 15s 后才超时 → 实际可操作延迟 15s。
            // 修复：所有路径都 resolve，"已登录"等同于"relogin 无需执行"。
            if (state) {
                console.log('[CloudBase] Login state restored');
                // [v9.15.3-fix] 已登录路径也要做 token 健康度探测
                // 根因：v9.15.2 修复遗漏的关键漏洞——设备关机后冷启动时，
                // SDK 内存缓存的 access_token 已过期/失效，但 auth.getLoginState() 仍返回 truthy
                // （SDK 用内存缓存判断登录态，不主动探测 token 实际有效性）。
                // 此时 if(state) 分支不会调 tryAutoReLogin → 永远拿不到新 token
                // → 数据库请求 401 → 弹"数据加载失败: credentials not found"
                // 修复：轻量探测 token（3 次 × 300ms = 0.9s × 2 轮 = 1.8s 总探测），失败则主动
                //      调 tryAutoReLogin() 通过 signInWithPassword 刷新 token。
                //      tryAutoReLogin 内部已自动 ensureDatabaseAuthReady + resolve 协调 promise。
                //      没保存自动登录凭据的用户：tryAutoReLogin 立即返回 false，零开销。
                let _authReady = false;
                try {
                    _authReady = await ensureDatabaseAuthReady(3, 300);
                } catch (_) { /* ignore */ }
                if (!_authReady) {
                    console.warn('[CloudBase] 已登录但 token 探测失败，触发 tryAutoReLogin 刷新');
                    await tryAutoReLogin(); // 失败也无所谓，initApp 的 ensureDatabaseAuthReady 会兜底
                }
                // tryAutoReLogin 已 resolve __startupReloginPromise 并清空 resolver，
                // 此处再 resolve 一次幂等无副作用。
                if (__startupReloginResolve) {
                    __startupReloginResolve('login-already-restored');
                    __startupReloginResolve = null;
                }
                __startupReloginDone = true;
                // [v9.37.2-S-DEBUG] T4: 登录态就绪（token 探测通过，无需 relogin），此后可安全发数据库请求
                try {
                    window.__bootProfile = window.__bootProfile || {};
                    window.__bootProfile.t4_loginReady = performance.now();
                    window.__bootProfile.t4_path = 'already-restored';
                } catch (e) { /* ignore */ }
            } else {
                // [v7.9.4] 登录状态丢失，尝试自动重新登录
                const autoLoginSuccess = await tryAutoReLogin();
                if (!autoLoginSuccess) {
                    // [v7.8.3] 自动登录失败，填充保存的邮箱
                    autoFillSavedEmail();
                }
                // [v9.15.2] 启动协调：relogin 完成（成功或失败）后通知 initApp
                // 根因：signInWithPassword 会刷新 SDK 内部 access token；
                // initApp 必须在 relogin 完成前不发数据库请求，否则旧 token 被刷掉
                // → db.collection().get() 撞 unauthenticated / credentials not found。
                // tryAutoReLogin 内部的成功/失败路径也已 resolve 此 promise（双保险），
                // 此处再 resolve 一次幂等无副作用。
                if (__startupReloginResolve) {
                    __startupReloginResolve('relogin-done');
                    __startupReloginResolve = null;
                }
                __startupReloginDone = true;
                // [v9.37.2-S-DEBUG] T4: 登录态就绪（relogin 路径已刷新 access token）
                try {
                    window.__bootProfile = window.__bootProfile || {};
                    window.__bootProfile.t4_loginReady = performance.now();
                    window.__bootProfile.t4_path = 'relogin';
                } catch (e) { /* ignore */ }
            }
        });
    } else {
        console.error('[CloudBase] Failed to initialize');
    }
});

// [v7.9.4] 尝试自动重新登录（使用保存的凭据）
async function tryAutoReLogin() {
    console.log('[Auth] Checking for auto-login credentials...');
    
    // 检查是否有保存的凭据
    let savedEmail = '';
    let savedPassword = '';
    let autoLoginEnabled = false;
    
    // 从 Android SharedPreferences 获取
    if (typeof Android !== 'undefined') {
        try {
            if (Android.isAutoLoginEnabled) {
                autoLoginEnabled = Android.isAutoLoginEnabled();
            }
            if (autoLoginEnabled && Android.getSavedLoginEmail && Android.getSavedLoginPassword) {
                savedEmail = Android.getSavedLoginEmail() || '';
                savedPassword = Android.getSavedLoginPassword() || '';
            }
        } catch (e) {
            console.warn('[Auth] Failed to get credentials from Android:', e);
        }
    }
    
    // PWA 备份：从 localStorage 获取
    if (!savedEmail || !savedPassword) {
        try {
            const pwaSavedEmail = localStorage.getItem('timebankLoginEmail') || '';
            const pwaSavedPassword = localStorage.getItem('timebankLoginPasswordEncoded') || '';
            const pwaAutoLogin = localStorage.getItem('timebankAutoLoginEnabled') === 'true';
            
            if (pwaAutoLogin && pwaSavedEmail && pwaSavedPassword) {
                savedEmail = pwaSavedEmail;
                // Base64 解码密码
                savedPassword = atob(pwaSavedPassword);
                autoLoginEnabled = true;
            }
        } catch (e) {
            console.warn('[Auth] Failed to get credentials from localStorage:', e);
        }
    }
    
    // 如果没有保存的凭据或未启用自动登录，返回失败
    if (!autoLoginEnabled || !savedEmail || !savedPassword) {
        console.log('[Auth] Auto-login not available: enabled=', autoLoginEnabled, ', hasEmail=', !!savedEmail, ', hasPassword=', !!savedPassword);
        return false;
    }
    
    console.log('[Auth] 🔄 Attempting auto-login for:', savedEmail);
    
    try {
        // 执行自动登录
        let result;
        if (typeof auth.signInWithPassword === 'function') {
            result = await auth.signInWithPassword({ email: savedEmail, password: savedPassword });
        } else {
            result = await auth.signIn({ username: savedEmail, password: savedPassword });
        }
        
        // 检查是否有错误
        if (result && result.error) {
            throw result.error;
        }
        
        // 获取用户数据
        let userData = result?.data?.user || result?.data?.session?.user;
        if (userData) {
            const userId = userData.id || userData.uid || userData.sub || userData.user_id;
            cachedLoginState = { 
                user: { 
                    ...userData,
                    uid: userId
                }
            };
        } else {
            await refreshLoginState();
        }
        
        updateAuthUI(cachedLoginState);
        console.log('[Auth] ✅ Auto-login successful!');
        // [v9.15.2] signInWithPassword 完成后，SDK 内部 access token 可能尚未完全同步到
        // 数据库请求链路。轻量探测一次，确保新 token 已就绪后再让 initApp 继续。
        // 探测失败也不阻塞——initApp 端的 ensureDatabaseAuthReady 会兜底。
        try { await ensureDatabaseAuthReady(4, 300); } catch (_) { /* ignore */ }
        // [v9.15.2] 启动协调：通知 initApp，relogin 已成功，可继续数据加载
        if (__startupReloginResolve) {
            __startupReloginResolve('relogin-success');
            __startupReloginResolve = null;
        }
        __startupReloginDone = true;
        // 加载数据
        const hasData = await DAL.init();
        if (hasData) {
            await DAL.loadAll();
            // [v9.23.0] subscribeAll 后台化：先渲染 UI，watch 在后台建
            // 收益：冷启动首屏立即可见，不再被 watch 建立阻塞 1-2 秒
            // 风险：watch 未建立期间无法接收实时更新，但下次手动刷新会同步
            updateAllUI();
            DAL.subscribeAll().catch(err => {
                console.warn('[v9.23.0] [relogin] 后台 subscribeAll 失败:', err?.message || err);
            });
        }

        return true;
    } catch (error) {
        console.error('[Auth] Auto-login failed:', error);

        // 如果密码错误或账户问题，清除保存的密码
        const errMsg = error.message || error.code || '';
        if (errMsg.includes('INVALID_PASSWORD') || errMsg.includes('PASSWORD') || errMsg.includes('password')) {
            console.log('[Auth] Clearing saved password due to invalid password');
            if (typeof Android !== 'undefined' && Android.clearLoginCredentials) {
                try { Android.clearLoginCredentials(); } catch (e) {}
            }
            localStorage.removeItem('timebankLoginPasswordEncoded');
            localStorage.setItem('timebankAutoLoginEnabled', 'false');
        }

        // [v9.15.2] 启动协调：失败也要通知 initApp，否则 initApp 永远等不到 resolve → 卡死
        if (__startupReloginResolve) {
            __startupReloginResolve('relogin-failed');
            __startupReloginResolve = null;
        }
        __startupReloginDone = true;

        return false;
    }
}

// [v7.8.3] 自动填充保存的登录邮箱
function autoFillSavedEmail() {
    let savedEmail = '';
    
    // 优先从 Android SharedPreferences 获取
    if (typeof Android !== 'undefined' && Android.getSavedLoginEmail) {
        try {
            savedEmail = Android.getSavedLoginEmail();
        } catch (e) {
            console.warn('[Auth] Failed to get saved email from Android:', e);
        }
    }
    
    // 如果 Android 没有，尝试 localStorage
    if (!savedEmail) {
        savedEmail = localStorage.getItem('timebankLoginEmail') || '';
    }
    
    if (savedEmail) {
        console.log('[Auth] Auto-filling saved email:', savedEmail);
        const emailInput = document.getElementById('authEmail');
        if (emailInput) {
            emailInput.value = savedEmail;
        }
    }
}

// [v7.9.3] 检测登录状态是否意外丢失（应用恢复时调用）
let isCheckingLoginState = false; // 防止重复检测
async function checkLoginStateOnResume() {
    // 防止重复检测
    if (isCheckingLoginState) return;
    isCheckingLoginState = true;
    
    try {
        // 1. 获取期望登录状态
        let expectedLoggedIn = false;
        if (typeof Android !== 'undefined' && Android.getExpectedLoggedIn) {
            try {
                expectedLoggedIn = Android.getExpectedLoggedIn();
            } catch (e) {
                console.warn('[Auth] Failed to get expected login state from Android:', e);
            }
        }
        // PWA 备份
        if (!expectedLoggedIn && localStorage.getItem('timebankExpectedLoggedIn') === 'true') {
            expectedLoggedIn = true;
        }
        
        // 2. 如果之前未登录，无需检测
        if (!expectedLoggedIn) {
            console.log('[Auth] No expected login, skipping check');
            return;
        }
        
        // 3. 刷新当前登录状态
        const currentState = await refreshLoginState();
        const currentlyLoggedIn = !!(currentState && currentState.user && currentState.user.uid);
        
        console.log('[Auth] Resume check - expected:', expectedLoggedIn, ', current:', currentlyLoggedIn);
        
        // 4. 如果期望登录但实际未登录，检测到意外登出
        if (expectedLoggedIn && !currentlyLoggedIn) {
            console.warn('[Auth] ⚠️ 检测到意外登出，尝试静默恢复...');

            // [v8.2.6] 先尝试用保存的凭据自动恢复，而不是直接提示用户
            const restored = await tryAutoReLogin();
            if (restored) {
                console.log('[Auth] 静默恢复登录成功');
                updateAuthUI(cachedLoginState);
                return;
            }

            console.warn('[Auth] 静默恢复失败，需要用户手动登录');

            // [v7.11.1] 网页端恢复期间禁止本地覆盖云端
            hasCompletedFirstCloudSync = false;
            if (IS_WEB_ONLY) {
                scheduleWebLoginRestore('resume');
            }
            
            // 获取保存的邮箱
            let savedEmail = '';
            if (typeof Android !== 'undefined' && Android.getSavedLoginEmail) {
                try {
                    savedEmail = Android.getSavedLoginEmail();
                } catch (e) {
                    console.warn('[Auth] Failed to get saved email:', e);
                }
            }
            if (!savedEmail) {
                savedEmail = localStorage.getItem('timebankLoginEmail') || '';
            }
            
            // 自动填充邮箱并提示用户
            if (savedEmail) {
                autoFillSavedEmail();
                // 显示提示（[通知治理] 登录过期改为应用内弹窗——唯一可见渠道；会话级去重防止每次回前台重复弹）
                if (!window.__loginExpiryAlertShown) {
                    window.__loginExpiryAlertShown = true;
                    showAlert(`登录状态已过期，请输入密码重新登录 (${savedEmail})`, '🔐 请重新登录');
                }
                // 跳转到设置页面（登录区域）
                showPage('settings');
                // 滚动到登录区域
                setTimeout(() => {
                    const authSection = document.getElementById('authSectionContainer');
                    if (authSection) {
                        authSection.scrollIntoView({ behavior: 'smooth' });
                    }
                }, 300);
            } else {
                if (!window.__loginExpiryAlertShown) {
                    window.__loginExpiryAlertShown = true;
                    showAlert('请重新登录以恢复云端同步', '🔐 登录已过期');
                }
                showPage('settings');
            }
            
            // 更新 UI 为未登录状态
            updateAuthUI(null);
        }
    } catch (e) {
        console.error('[Auth] checkLoginStateOnResume error:', e);
    } finally {
        isCheckingLoginState = false;
    }
}

// [v6.6.0] 缓存登录状态（避免频繁异步调用）
let cachedLoginState = null;

// 获取缓存的 UID（兼容不同字段命名）
function getCachedUid() {
    const user = cachedLoginState?.user;
    return user?.uid || user?.id || user?.sub || user?.user_id || null;
}

// [v8.2.6] 同步检查是否已登录，增加 SDK 兜底恢复
function isLoggedIn() {
    // 优先检查缓存
    if (cachedLoginState && getCachedUid()) return true;
    // 缓存被意外清空时，用 SDK 同步方法兜底（不触发网络请求）
    if (cloudbaseInitialized && auth && typeof auth.hasLoginState === 'function') {
        const syncState = auth.hasLoginState();
        if (syncState) {
            const user = syncState.user || syncState;
            const uid = user?.uid || user?.id || user?.sub || user?.user_id;
            if (uid) {
                cachedLoginState = { user: { ...user, uid } };
                console.log('[Auth] isLoggedIn() 轻量恢复登录态:', uid);
                return true;
            }
        }
    }
    return false;
}

// 异步刷新登录状态缓存
// [v9.0.11-fix] 先 await CloudBase 就绪（5s 超时静默返回），消除启动期 [Auth] refreshLoginState called before SDK init 噪音
async function refreshLoginState() {
    // [v9.0.11-fix] 用 whenCloudBaseReady 替代裸 null 检查 + warn
    try {
        await whenCloudBaseReady(5000);
    } catch (_) {
        // 超时静默返回 null（不再打 warn，避免反复启动期的噪音）
        cachedLoginState = null;
        return null;
    }
    if (!auth) {
        cachedLoginState = null;
        return null;
    }

    try {
        // CloudBase v2: 优先使用异步 getLoginState() 获取完整状态
        // hasLoginState() 是同步的，可能无法获取完整用户信息
        let rawState = null;

        // 先尝试异步方法
        if (typeof auth.getLoginState === 'function') {
            try {
                rawState = await auth.getLoginState();
                console.log('[Auth] getLoginState (async) result:', rawState);
            } catch (asyncErr) {
                console.warn('[Auth] getLoginState async error:', asyncErr);
            }
        }
        
        // 如果异步失败，回退到同步方法
        if (!rawState && typeof auth.hasLoginState === 'function') {
            rawState = auth.hasLoginState();
            console.log('[Auth] hasLoginState (sync) result:', rawState);
        }
        
        console.log('[Auth] rawState:', rawState);
        console.log('[Auth] rawState?.user:', rawState?.user);
        
        if (rawState) {
            // rawState 可能是 LoginState 对象，user 信息在 rawState.user 中
            let userObj = rawState.user;
            
            // 如果 user 对象存在但没有 uid，尝试从 user 对象本身获取
            if (userObj) {
                console.log('[Auth] userObj keys:', Object.keys(userObj));
                const userId = userObj.uid || userObj.id || userObj.sub || userObj.user_id;
                console.log('[Auth] Extracted userId:', userId);
                
                if (userId) {
                    cachedLoginState = {
                        ...rawState,
                        user: {
                            ...userObj,
                            uid: userId
                        }
                    };
                } else {
                    // uid 仍然为空，但 rawState 存在，说明已登录
                    // 尝试从 auth.currentUser 获取
                    if (auth.currentUser) {
                        console.log('[Auth] Trying auth.currentUser:', auth.currentUser);
                        const currentUserUid = auth.currentUser.uid || auth.currentUser.id || auth.currentUser.sub;
                        if (currentUserUid) {
                            cachedLoginState = {
                                ...rawState,
                                user: {
                                    ...userObj,
                                    uid: currentUserUid
                                }
                            };
                        } else {
                            cachedLoginState = rawState;
                        }
                    } else {
                        cachedLoginState = rawState;
                    }
                }
            } else {
                cachedLoginState = rawState;
            }
        } else {
            // [v8.2.6] 修复：仅当确认确实无登录态时才清空
            // 如果之前已有缓存，保留旧缓存而不是清空（防止 SDK 临时波动导致误报）
            if (!cachedLoginState) {
                cachedLoginState = null;
            } else {
                console.warn('[Auth] refreshLoginState() 返回 null，但保留已有缓存以避免误报');
            }
        }
        
        console.log('[Auth] Final cachedLoginState:', cachedLoginState);
        console.log('[Auth] Final user uid:', cachedLoginState?.user?.uid);
    } catch (e) {
        console.warn('[Auth] refreshLoginState error:', e);
        // [v8.2.6] 异常时同样保留已有缓存
        if (!cachedLoginState) cachedLoginState = null;
    }
    return cachedLoginState;
}

// [v9.14.1] 数据库鉴权就绪探测：getLoginState/hasLoginState 返回已登录，
// 并不等价于数据库请求所需的 access token 已就绪。首次启动或 token 恢复延迟时，
// 直接查询可能返回 unauthenticated / credentials not found。
// 本函数通过一次轻量 profile 查询探测鉴权状态，失败则短暂退避重试。
// [v9.15.1] 增强：3 次/500ms → 8 次/500ms（最大 4s 等待窗口），覆盖冷启动 token 注入延迟；
//           探测失败不再返回 false 直接放行 loadAll，而是再执行一轮退避重试（最多 2 轮），
//           进一步降低"unauthenticated"错误冒到 UI 的概率。
async function ensureDatabaseAuthReady(maxRetries = 8, retryDelayMs = 500) {
    if (!cloudbaseInitialized || !db) return false;
    for (let round = 0; round < 2; round++) {
        for (let i = 0; i < maxRetries; i++) {
            try {
                await db.collection('tb_profile').limit(1).get();
                if (round > 0) console.log(`[Auth] 数据库鉴权在第 ${round + 1} 轮探测成功`);
                else console.log('[Auth] 数据库鉴权探测成功');
                return true;
            } catch (e) {
                const msg = String(e?.message || e || '');
                const isAuthErr = msg.includes('unauthenticated') || msg.includes('credentials not found') || e?.code === 'UNAUTHENTICATED';
                if (isAuthErr && (round === 0 || i < maxRetries - 1)) {
                    const total = round * maxRetries + i + 1;
                    console.warn(`[Auth] 数据库鉴权未就绪（第 ${total} 次），${retryDelayMs}ms 后重试...`);
                    await new Promise(r => setTimeout(r, retryDelayMs));
                } else {
                    console.warn('[Auth] 数据库鉴权探测失败:', msg);
                    return false;
                }
            }
        }
        // 第 1 轮全部失败后，额外等待 800ms 再进入第 2 轮
        if (round === 0) {
            console.warn('[Auth] 数据库鉴权第 1 轮全部失败，800ms 后进入第 2 轮');
            await new Promise(r => setTimeout(r, 800));
        }
    }
    return false;
}

function isUnauthenticatedError(err) {
    if (!err) return false;
    const msg = String(err.message || err || '').toLowerCase();
    return msg.includes('unauthenticated') || msg.includes('credentials not found');
}

// ============================================================================
// [v6.6.0] 多表数据访问层 (DAL - Data Access Layer) - CloudBase 版
// 将单一 JSON 重构为 5 张独立表，实现细粒度同步
// ============================================================================

// --- 架构开关 ---
const MULTI_TABLE_VERSION = 2; // 多表架构版本号 (CloudBase)

// [v7.9.7] 平台检测：网页端纯云端模式，安卓端混合模式
const IS_ANDROID_APP = typeof Android !== 'undefined';
const IS_WEB_ONLY = !IS_ANDROID_APP;
// 网页端：禁用本地业务数据缓存，强制云端优先
const USE_LOCAL_CACHE = IS_ANDROID_APP; // 仅安卓端使用本地缓存

// [v7.9.12] 网页端登录恢复监控：防止登录状态延迟导致本地旧数据覆盖云端
let isWebLoginRestoreActive = false;
let webLoginRestoreTimer = null;
async function forceWebCloudRefresh(reason = 'web-force-refresh') {
    if (!IS_WEB_ONLY) return false;
    try {
        const state = await refreshLoginState();
        const uid = state?.user?.uid;
        if (uid) {
            await handlePostLoginDataInit(reason);
            updateAllUI();
            return true;
        }
    } catch (e) {
        console.warn('[Auth] forceWebCloudRefresh failed:', e);
    }
    return false;
}
function scheduleWebLoginRestore(source = 'initApp') {
    if (!IS_WEB_ONLY || isWebLoginRestoreActive) return;
    isWebLoginRestoreActive = true;
    const start = Date.now();
    const MAX_WAIT_MS = 12000;
    const INTERVAL = 500;

    console.warn('[Auth] Web login state pending, waiting for UID...');
    webLoginRestoreTimer = setInterval(async () => {
        try {
            const uid = await DAL.getCurrentUid();
            if (uid) {
                clearInterval(webLoginRestoreTimer);
                webLoginRestoreTimer = null;
                isWebLoginRestoreActive = false;
                await handlePostLoginDataInit('web-login-restore');
                updateAllUI();
                return;
            }

            const syncState = auth && typeof auth.hasLoginState === 'function' ? auth.hasLoginState() : null;
            if (!syncState || (Date.now() - start) > MAX_WAIT_MS) {
                clearInterval(webLoginRestoreTimer);
                webLoginRestoreTimer = null;
                isWebLoginRestoreActive = false;

                // [v7.18.4] 网页端禁用本地数据兜底，强制使用云端
            if (!syncState) {
                console.warn('[Auth] Web login state not found, skip local data (web-only mode)');
                showToast('⚠️ 未登录：网页端仅支持云端模式，请先登录');
            } else {
                console.warn('[Auth] Web login restore timeout, force refresh cloud');
                const refreshed = await forceWebCloudRefresh('web-login-restore-timeout');
                if (!refreshed) {
                    showToast('⚠️ 登录恢复失败：登录状态未能恢复，请重新登录');
                }
            }
            }
        } catch (e) {
            console.warn('[Auth] Web login restore check failed:', e);
        }
    }, INTERVAL);
}

// --- 表定义 (CloudBase 集合名) ---
const TABLES = {
    PROFILE: 'tb_profile',      // 用户配置（1条/用户）
    TASK: 'tb_task',            // 任务表（N条/用户）
    TRANSACTION: 'tb_transaction', // 交易表（只增不改）
    RUNNING: 'tb_running',      // 运行中任务（临时表）
    DAILY: 'tb_daily'           // 每日汇总（缓存表）
};

// --- 实时监听管理 (替代 LeanCloud LiveQuery) ---
// [v7.37.3] 修复：watchers 必须与 watchRegistered/watchConnected 的 key 一致
const watchers = {
    profile: null,
    task: null,
    transaction: null,
    running: null,
    daily: null  // [v7.37.3] 添加 daily，与其他两个状态对象保持一致
};

// [v7.33.2] Watch 两层状态跟踪：
// watchRegistered = .watch() 调用是否成功（同步判定，表示 watcher 已注册）
// watchConnected  = onChange 是否已触发（异步确认，表示连接真正活跃）
const watchRegistered = {
    profile: false,
    task: false,
    transaction: false,
    running: false,
    daily: false
};
const watchConnected = {
    profile: false,
    task: false,
    transaction: false,
    running: false,
    daily: false
};

// [v7.9.3] 重连计数器（用于指数退避）
const watchReconnectAttempts = {
    profile: 0,
    task: 0,
    transaction: 0,
    running: 0,
    daily: 0
};

// [v7.36.4] 重连计数器安全上限：防止无限增长导致退避时间过长
// [v9.12.4] 8 次失败后停止自动重连，依赖用户切回前台触发 __onAndroidForeground 恢复
const MAX_RECONNECT_ATTEMPTS = 8; // 最大重试次数（8 次约 1-2 分钟到达上限）

// [v7.9.3] 重连定时器
// [v7.37.1] QPS优化：添加lastAttempt用于全局防抖
const watchReconnectTimers = {
    pending: null,
    lastAttempt: 0  // [v7.37.1] 记录上次重连尝试时间戳
};

// [v9.12.4] Watch 状态机（修复优先）
// 状态机：'ok' → 'degraded'（偶发断开自动恢复中）→ 'paused'（8 次失败停止自动重连）
// paused 后不再后台自动恢复：依赖用户切回前台触发 __onAndroidForeground 进行自动重新登录
let __watchDegradeStatus = 'ok';        // 'ok' | 'degraded' | 'paused'
let __watchFirstFailAt = 0;            // 首次失败时间戳（用于跨刷新持久化）
let __watchFailCount = 0;              // 当前累计失败次数（重连成功后清零）
let __watchLastHeartbeatAt = 0;        // 最近一次心跳成功时间戳
let __watchLastReason = '';            // [v9.0.10 完善] 最后失败原因：'network' | 'sdk_timeout' | 'unknown'
// [v9.12.1 修复] 正在关闭所有 watcher 的标志：防止 close() 触发 onError 级联重连
// 在 unsubscribeAll() 的 close 循环前设为 true，循环后恢复
let __watchClosingAll = false;
// [v9.12.1 修复] 每 watch 的最近 onError 时间戳：用于去抖 SDK 双发 onError
const __watchLastErrorAt = {};
let __watchHeartbeatTimer = null;      // 心跳定时器句柄
// [v9.2.3] 数据加载完成标志：用于"已连接/已同步"两态拆分
// 旧行为：subscribeAll() 一返回就显示"已同步 ✅"，但 loadAll 还在拉数据
// 新行为：subscribeAll 完成 → "已监听"（🟡），loadAll 完成 → "已同步"（🟢）
let __dataLoaded = false;              // 是否有有效云端数据已加载到内存
// [v9.2.3] 下次重连倒计时：用于指数退避期间向用户显示
let __watchNextReconnectAt = 0;        // 下次计划重连时间戳（0 = 无重连计划）
// [v9.2.3] updateWatchStatusUI 防抖：合并高频调用，避免 15+ 触发点同时重排 DOM
let __watchStatusUIDebounceTimer = null;
// [v9.11.0] 前台恢复互斥锁：阻止 __onAndroidForeground / visibilitychange / focus 并发执行
// 同一时间只允许一个"从后台回前台"的恢复流程在执行
let __foregroundRecovering = false;
const WATCH_HEARTBEAT_INTERVAL_MS = 20 * 1000; // 20 秒心跳（远低于 SDK 30s 空闲超时）
const WATCH_DEGRADE_STATE_KEY = 'tb_watchDegradeState';
// [v9.15.2-fix] 启动协调：waitForCloudBase 回调中的 relogin 与 initApp 竞争
// 同一时间只允许一条路径执行数据加载，避免 signInWithPassword 导致 credentials not found
let __startupReloginDone = false;
let __startupReloginResolve = null;
const __startupReloginPromise = new Promise(resolve => { __startupReloginResolve = resolve; });

// [v9.0.10] 启动初始化隔离：单个 setup 失败不影响后续
function __safeSetup(label, fn) {
    try { fn(); return true; }
    catch (e) {
        console.error(`[Init] ${label} failed:`, e?.message || e);
        return false;
    }
}

// [v9.12.4] 加载 Watch 降级状态（启动时从 localStorage 恢复，跨刷新保留）
function __loadWatchDegradeState() {
    try {
        const raw = localStorage.getItem(WATCH_DEGRADE_STATE_KEY);
        if (!raw) return;
        const s = JSON.parse(raw);
        if (s && (s.status === 'ok' || s.status === 'degraded' || s.status === 'paused')) {
            __watchDegradeStatus = s.status;
            __watchFirstFailAt = Number(s.firstFailAt) || 0;
            __watchFailCount = Number(s.failCount) || 0;
            __watchLastReason = String(s.lastReason || '');
        }
    } catch (e) {
        console.warn('[Watch] 加载降级状态失败:', e?.message);
    }
}

// [v9.12.4] 持久化 Watch 降级状态
function __recordWatchDegrade() {
    try {
        localStorage.setItem(WATCH_DEGRADE_STATE_KEY, JSON.stringify({
            status: __watchDegradeStatus,
            firstFailAt: __watchFirstFailAt,
            lastFailAt: Date.now(),
            failCount: __watchFailCount,
            lastReason: __watchLastReason
        }));
    } catch (e) {
        console.warn('[Watch] 持久化降级状态失败:', e?.message);
    }
}

// [v9.0.10] 主动心跳保活：每 20s 调一次极轻量的 profile 查询，让 SDK 内部 WebSocket 保持活跃
// 根因：CloudBase SDK v2 WebSocket 无流量 30s 自动断开，触发 pong timed out 循环
// 修复：每 20s 主动产生一次网络流量，SDK 不会进入空闲超时
// [v9.3.3] 失败时上报原生层兜底（WorkManager 立即触发 reconcile）
function __startWatchHeartbeat() {
    __stopWatchHeartbeat(); // 先清理旧定时器
    if (typeof db === 'undefined' || !db) return;
    // [v9.29.3] PWA 端心跳连续失败计数器：连续 3 次失败（60 秒）触发 Watch 重建
    let __pwaHeartbeatFailCount = 0;
    const PWA_HEARTBEAT_FAIL_THRESHOLD = 3; // 连续 3 次失败触发重建
    const tick = async () => {
        // 仅在已登录且 Watch 已建立时执行
        if (!isLoggedIn()) return;
        if (typeof DAL === 'undefined' || !DAL) return;
        try {
            // 极轻量查询：限制 1 条，仅为产生 WebSocket 流量
            await db.collection('tb_profile').limit(1).get();
            __watchLastHeartbeatAt = Date.now();
            __pwaHeartbeatFailCount = 0; // 成功后重置
        } catch (e) {
            // [v9.3.3] 心跳失败 → 通知原生层（原生层 WorkManager 兜底触发 reconcile）
            // 即使 JS setInterval 在后台被挂起，原生层仍能继续拉取差集
            if (window.Android?.markJsHeartbeatFailed) {
                try {
                    // [v9.12.1] 统一错误序列化，避免对象被转成指 [object Object]
                    const errMsg = (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler._serializeErrorMessage)
                        ? MutationFailureHandler._serializeErrorMessage(e)
                        : (e?.message || (typeof e === 'string' ? e : JSON.stringify(e) || String(e) || 'unknown'));
                    window.Android.markJsHeartbeatFailed(errMsg);
                } catch (_) { /* ignore */ }
            } else if (IS_WEB_ONLY) {
                // [v9.29.3] PWA 端无原生层兜底，连续心跳失败必须自行恢复
                __pwaHeartbeatFailCount++;
                console.warn(`💓 [Watch][PWA] 心跳失败 (${__pwaHeartbeatFailCount}/${PWA_HEARTBEAT_FAIL_THRESHOLD}):`, e?.message || e);
                if (__pwaHeartbeatFailCount >= PWA_HEARTBEAT_FAIL_THRESHOLD && __watchdogActionsInFlight === 0) {
                    __pwaHeartbeatFailCount = 0;
                    console.warn('💓 [Watch][PWA] 连续心跳失败，触发 Watch 重建 + 增量同步');
                    __watchdogActionsInFlight++;
                    try {
                        await checkAndRebuildWatchers(true);
                        await reconcileCloudAfterWatch('pwa-heartbeat-fail');
                        __markWatchSuccess();
                        console.log('✅ [Watch][PWA] 心跳失败后重建成功');
                    } catch (rebuildErr) {
                        console.error('❌ [Watch][PWA] 心跳失败后重建失败:', rebuildErr?.message || rebuildErr);
                        __markWatchFailure('network');
                    } finally {
                        __watchdogActionsInFlight--;
                    }
                }
            }
        }
    };
    __watchHeartbeatTimer = setInterval(tick, WATCH_HEARTBEAT_INTERVAL_MS);
    // [v9.0.11 修复] 立即触发一次心跳：避免首次 setInterval 20s 内的空闲窗口
    // 不等 20s 后再保护 WebSocket，subscribeAll 完成后立即产生网络流量
    setTimeout(tick, 1000);
    console.log(`💓 [Watch] 心跳保活已启动（20s 间隔，1s 后首次触发，${IS_WEB_ONLY ? 'PWA 连续失败自建' : '失败上报原生层'}）`);
}

function __stopWatchHeartbeat() {
    if (__watchHeartbeatTimer) {
        clearInterval(__watchHeartbeatTimer);
        __watchHeartbeatTimer = null;
    }
}

// [v9.3.3 final] 原生层同步状态轮询：被新设计取代
// 旧版：每 5s 调一次 window.Android.isNativeSyncActive()，更新 ⚪/🟢/🟡 独立徽章
// 新版：__computeOverallSyncStatus 把 JS + 原生层数据综合为单一状态徽章
// 移除旧版以避免重复渲染和视觉混乱
// （保留函数名为空实现以避免破坏可能的旧引用）
function __startNativeSyncStatusPolling() {
    // [v9.3.3 final] 已废弃：被 __startSyncStatusTick 取代
    // 原生层数据通过 window.__lastNativeDeltaInjectedAt 综合到主状态徽章中
}
function __stopNativeSyncStatusPolling() {
    // [v9.3.3 final] 已废弃
}

// [v9.0.10 完善] 统一的 Watch 失败标记（5 处 onError 复用）
// 增加 reason 参数：失败原因分类（'network' / 'sdk_timeout' / 'unknown'），便于诊断面板显示
// 注意：不修改 console.error 级别（用户原话"控制台必须报错"）
function __markWatchFailure(reason) {
    if (__watchFirstFailAt === 0) __watchFirstFailAt = Date.now();
    __watchFailCount++;
    // 记录失败原因
    if (reason) __watchLastReason = reason;
    // 状态机：'ok' → 'degraded'；'degraded' 持续到 8 次失败后由 scheduleWatchReconnect 升级为 'paused'
    if (__watchDegradeStatus === 'ok') {
        __watchDegradeStatus = 'degraded';
    }
    __recordWatchDegrade();
    // [v9.0.10 完善] 触发 UI 实时更新（状态条 + 倒计时）
    if (typeof updateCloudStatusUI === 'function') updateCloudStatusUI();
}

// [v9.12.4] Watch 重连成功后清零状态
function __markWatchSuccess() {
    if (__watchDegradeStatus !== 'ok' || __watchFailCount > 0) {
        __watchDegradeStatus = 'ok';
        __watchFailCount = 0;
        __watchFirstFailAt = 0;
        __watchLastReason = '';
        // [v9.2.3] 成功时清除重连倒计时 + 重连定时器
        if (typeof __watchNextReconnectAt !== 'undefined') __watchNextReconnectAt = 0;
        // [v9.12.1 修复] 成功时清空每 watch 错误时间戳：下次 onError 用全新时间窗口
        if (typeof __watchLastErrorAt !== 'undefined') {
            Object.keys(__watchLastErrorAt).forEach(k => delete __watchLastErrorAt[k]);
        }
        if (typeof watchReconnectTimers !== 'undefined' && watchReconnectTimers.pending) {
            clearTimeout(watchReconnectTimers.pending);
            watchReconnectTimers.pending = null;
        }
        __recordWatchDegrade();
        if (typeof updateCloudStatusUI === 'function') updateCloudStatusUI();
    }
}

// [v9.11.0] 3 级探活：navigator.onLine → HTTP fetch → SDK 查询
// 返回 true=连接正常，false=需要重建 Watch，'sdk_dead'=需要硬重置 SDK
async function __probeConnection(timeoutMs = 5000) {
    // 1. navigator.onLine 快速判断（<1ms）
    if (navigator.onLine === false) return false;

    // 2. fetch 直连测试（跳过 CloudBase SDK，判断真实网络层）
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        await fetch('https://www.baidu.com/', { method: 'GET', mode: 'no-cors', signal: controller.signal });
        clearTimeout(timer);
    } catch (e) {
        // fetch 失败但 navigator.onLine=true → 可能是代理/DNS 问题
        console.warn('[v9.11.0] __probeConnection: fetch 直连失败, navigator.onLine=', navigator.onLine);
        return false;
    }

    // 3. SDK 查询测试（判断 SDK WebSocket 是否还活着）
    if (typeof db === 'undefined' || !db) return false;
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        await db.collection('tb_profile').limit(1).get();
        clearTimeout(timer);
        return true;
    } catch (e) {
        // SDK 调用失败但网络层通 → SDK 内部状态损坏
        console.warn('[v9.11.0] __probeConnection: SDK 查询失败, 网络层通过 → SDK 状态可能损坏:', e?.message);
        return 'sdk_dead';
    }
}

// [v9.11.0] CloudBase SDK 硬重置：销毁 app/db 实例后重新初始化
// 仅在 __probeConnection 返回 'sdk_dead' 时执行
async function __resetCloudBaseSDK() {
    console.warn('[v9.11.0] ⚠️ 执行 CloudBase SDK 硬重置...');
    try {
        // 1. 关闭所有 Watch
        if (typeof DAL !== 'undefined' && DAL.unsubscribeAll) {
            await DAL.unsubscribeAll().catch(() => {});
        }
    } catch (e) { /* 忽略 */ }

    try {
        // 2. 销毁旧实例
        if (window.app && typeof window.app.close === 'function') {
            try { window.app.close(); } catch (_) {}
        }
        window.app = null;
        window.db = null;
        app = null;
        db = null;

        // 3. 检查 CloudBase SDK 是否可用
        if (typeof cloudbase === 'undefined') {
            console.error('[v9.11.0] CloudBase SDK 未加载，无法重置');
            return false;
        }

        // 4. 重新初始化
        const newApp = cloudbase.init({
            env: (typeof window !== 'undefined' && window.configManager && window.configManager.get('cloudbase.envId'))
                || (typeof TCB_ENV_ID !== 'undefined' ? TCB_ENV_ID : 'cloud1-8gvjsmyd7860b4a3'),
            version: 'v2'
        });
        if (!newApp) {
            console.error('[v9.11.0] CloudBase SDK 重新初始化失败');
            return false;
        }
        window.app = newApp;
        app = newApp;
        const authObj = newApp.auth({ persistence: 'local' });
        window.auth = authObj;
        auth = authObj;
        const dbObj = newApp.database();
        window.db = dbObj;
        db = dbObj;
        console.log('[v9.11.0] ✅ CloudBase SDK 硬重置完成，auth/db 已重建');
        return true;
    } catch (e) {
        console.error('[v9.11.0] CloudBase SDK 硬重置失败:', e);
        return false;
    }
}

// [v9.0.1] 移除 USER_OPERATION_PROTECTION_MS（v8.2.17 引入但 v9.0.0 后未被任何代码使用）
// [v9.0.10 修复] 修复 SyntaxError：lastWatchReconnectAt 已在下面第 1438 行声明，不要重复声明

// [v8.2.16] Watch 注册确认跟踪：记录 .watch() 调用成功的时间
const watchRegistrationTime = {
    task: 0,
    transaction: 0,
    running: 0,
    profile: 0,
    daily: 0
};

// [v7.30.0] Watch 心跳监控：追踪最后一次连接活跃的时间
// [v8.2.17] 语义变更：从"事件驱动"改为"连接驱动"
// 现在 watchLastEventTime 在 watcher 注册成功后立即设为当前时间，
// 在 onError 时被清零。表示"连接建立后无错误的最长容忍时间"。
// 仅在收到 error 事件时才判定断连，而非"无数据变更超时"。
const watchLastEventTime = {
    task: 0,
    transaction: 0,
    running: 0,
    profile: 0,
    daily: 0
};
const WATCH_HEARTBEAT_TIMEOUT_MS = 300000; // [v9.12.3] 延长至 5 分钟：无跨设备活动时 watch 可能长时间无事件，避免误报超时

// [v8.2.16] Watch 注册确认超时：.watch() 调用后，即使未收到数据变更事件，也在 5 秒后确认连接活跃
// 修复：解决 Android 端打开后持续显示"连接中"的问题（因为云端无新数据不会触发 onChange）
const WATCH_REGISTRATION_CONFIRM_MS = 5000;

// [v7.34.0] 全局心跳守护：独立于 activeSync 的 watchdog 定时器
// 核心问题：Android 熄屏/PWA 后台时 setInterval 被冻结，心跳检测永不执行
// 解决方案：使用递归 setTimeout + 可见性恢复检查，确保各端都能检测到"半死" WebSocket
// [v8.2.17] 检测逻辑变更：从"无数据变更超时"改为"连接错误超时"，避免误判
let watchHeartbeatTimer = null;
const WATCH_HEARTBEAT_CHECK_INTERVAL = 60000; // [v9.12.3] 每 60 秒检查一次心跳，减少日志噪音

// 启动全局心跳守护（独立于 activeSync）
// [v9.0.11-fix] 限频：1 小时内最多 10 次触发重建，超过停止自动重建
const MAX_WATCHDOG_ACTIONS_PER_HOUR = 10; // [v9.10.0] 6→10，减少误降级
let __watchdogActionTimestamps = [];
let __watchdogProbeTimer = null;
let __watchdogActionsInFlight = 0;

function startWatchHeartbeatWatchdog() {
    if (watchHeartbeatTimer) clearTimeout(watchHeartbeatTimer);

    function check() {
        if (!isLoggedIn()) {
            watchHeartbeatTimer = setTimeout(check, WATCH_HEARTBEAT_CHECK_INTERVAL);
            return;
        }

        const now = Date.now();

        // [v8.2.16] Watch 注册确认超时检查：修复 .watch() 调用后即使未收到事件也在超时后确认连接活跃
        for (const key of Object.keys(watchRegistered)) {
            if (watchRegistered[key] && !watchConnected[key] && watchers[key]) {
                const timeSinceRegistration = now - (watchRegistrationTime[key] || 0);
                if (timeSinceRegistration > WATCH_REGISTRATION_CONFIRM_MS) {
                    watchConnected[key] = true;
                    watchLastEventTime[key] = now;
                }
            }
        }

        // [v9.11.0] watchdog 监测 + [v9.29.3] PWA 端自愈重建
        // 安卓端：重建由 __onAndroidForeground（原生层 onResume）触发
        // PWA 端：无原生层兜底，watchdog 必须自行重建（限频：1 小时最多 MAX_WATCHDOG_ACTIONS_PER_HOUR 次）
        const staleWatchers = [];
        for (const [key, lastTime] of Object.entries(watchLastEventTime)) {
            if (lastTime > 0 && now - lastTime > WATCH_HEARTBEAT_TIMEOUT_MS) {
                staleWatchers.push(key);
            }
        }
        if (staleWatchers.length > 0) {
            console.warn(`🐕 [Watchdog] 检测到 ${staleWatchers.length} 个 watcher 超时: ${staleWatchers.join(', ')}`);
            // [v9.29.3] PWA 端自愈：无原生层 CloudSyncScheduler 兜底，必须主动重建
            // 重要：仅在心跳也失败时才触发重建，避免“连接正常但无数据变更”的误报
            // 判断依据：__watchLastHeartbeatAt 超过 60 秒未更新 = 心跳也失败 = 连接确实已断
            const heartbeatStale = !__watchLastHeartbeatAt || (now - __watchLastHeartbeatAt) > 60000;
            if (IS_WEB_ONLY && heartbeatStale && __watchdogActionsInFlight === 0) {
                // 限频检查：1 小时内最多 MAX_WATCHDOG_ACTIONS_PER_HOUR 次
                const oneHourAgo = now - 3600000;
                __watchdogActionTimestamps = __watchdogActionTimestamps.filter(t => t > oneHourAgo);
                if (__watchdogActionTimestamps.length < MAX_WATCHDOG_ACTIONS_PER_HOUR) {
                    __watchdogActionTimestamps.push(now);
                    __watchdogActionsInFlight++;
                    console.log(`🐕 [Watchdog][PWA] 触发自愈重建 (${__watchdogActionTimestamps.length}/${MAX_WATCHDOG_ACTIONS_PER_HOUR} 次/小时)`);
                    checkAndRebuildWatchers(false).catch(e => {
                        console.error('🐕 [Watchdog][PWA] 自愈重建失败:', e?.message || e);
                    }).finally(() => {
                        __watchdogActionsInFlight--;
                    });
                } else {
                    console.warn('🐕 [Watchdog][PWA] 1 小时内重建次数已达上限，等待下一小时窗口');
                }
            }
        }

        // [v9.29.3] PWA 端 paused 状态定期恢复：每 5 分钟尝试一次自动恢复
        // 安卓端由原生层 onResume 触发，PWA 端无此机制，需自行恢复
        if (IS_WEB_ONLY && __watchDegradeStatus === 'paused' && __watchdogActionsInFlight === 0) {
            const pausedRecoverInterval = 5 * 60 * 1000; // 5 分钟
            if (!window.__lastPausedRecoverAt || (now - window.__lastPausedRecoverAt) > pausedRecoverInterval) {
                window.__lastPausedRecoverAt = now;
                console.log('🐕 [Watchdog][PWA] paused 状态定期恢复尝试...');
                __watchdogActionsInFlight++;
                // 重置重连计数器，给予新的重连机会
                Object.keys(watchReconnectAttempts).forEach(k => watchReconnectAttempts[k] = 0);
                __watchDegradeStatus = 'degraded';
                __recordWatchDegrade();
                checkAndRebuildWatchers(true).then(() => {
                    __markWatchSuccess();
                    console.log('✅ [Watchdog][PWA] paused 恢复成功');
                }).catch(e => {
                    console.error('❌ [Watchdog][PWA] paused 恢复失败:', e?.message || e);
                    __watchDegradeStatus = 'paused';
                    __recordWatchDegrade();
                }).finally(() => {
                    __watchdogActionsInFlight--;
                });
            }
        }

        // 更新 UI 状态
        updateWatchStatusUI();

        watchHeartbeatTimer = setTimeout(check, WATCH_HEARTBEAT_CHECK_INTERVAL);
    }

    watchHeartbeatTimer = setTimeout(check, WATCH_HEARTBEAT_CHECK_INTERVAL);
    console.log(`✅ [Watchdog] 全局心跳守护已启动（${IS_WEB_ONLY ? 'PWA 自愈模式' : '安卓监测模式'}），间隔 60 秒`);
}

function stopWatchHeartbeatWatchdog() {
    if (watchHeartbeatTimer) {
        clearTimeout(watchHeartbeatTimer);
        watchHeartbeatTimer = null;
        console.log('⏹️ [Watchdog] 全局心跳守护已停止');
    }
    if (__watchdogProbeTimer) {
        clearInterval(__watchdogProbeTimer);
        __watchdogProbeTimer = null;
    }
    __watchdogActionTimestamps = [];
    __watchdogActionsInFlight = 0;
}

// [v9.0.0] 服务端权威写入架构：callMutation 统一变更入口
// 替代 pendingRegistry 机制——客户端不再直接写 DB，无需回声识别
const MUTATION_QUEUE_KEY = 'tb_mutationQueue';
const FAILED_MUTATIONS_KEY = 'tb_failed_mutations'; // [v9.0.2] 失败队列持久化
let mutationQueue = [];
let isFlushingMutations = false;

// [v9.0.2] 错误码标准化（与云函数 tbMutation 对齐）
const MUTATION_ERROR_CODE = {
    SUCCESS: 0,           // 成功
    IDEMPOTENT: 410,      // 幂等（已存在），视为成功
    AUTH: 401,            // 未登录
    NETWORK: 503,         // 网络异常
    RATE_LIMIT: 429,      // 限流
    BUSINESS_GENERIC: 1001, // 业务错误（余额不足等）
    BUSINESS_CONFLICT: 1002, // 数据冲突
    NOT_FOUND: 1003,      // 资源不存在
    PERMISSION: 1004,     // 权限不足
    INTERNAL: 500         // 内部错误
};

// [v9.0.2] 错误码分类：是否值得重试
function isRetryableError(code) {
    return code === 503 || code === 429 || code === 500 || code === undefined;
}

// [v9.0.2] 错误码分类：是否业务错误（不重试，立即通知用户）
function isBusinessError(code) {
    return code === 1001 || code === 1002 || code === 1003 || code === 1004 || code === 401;
}

// [v9.0.2] MutationFailureHandler：统一失败处理模块
const MutationFailureHandler = {
    // [v9.3.0] 序列化错误对象：error?.message 缺失时降级为 stack/JSON.stringify，避免 [object Object]
    _serializeErrorMessage(error) {
        if (!error) return 'unknown error';
        if (typeof error === 'string') return error;
        if (error instanceof Error) return error.stack || error.message || String(error);
        if (error.message) return error.message;
        try { return JSON.stringify(error); } catch (_) { return String(error); }
    },
    // 记录失败到持久化队列
    recordFailure(mutation, error, stage) {
        try {
            const failed = this.getFailedMutations();
            const record = {
                mutationId: mutation.mutationId,
                action: mutation.action,
                data: mutation.data,
                error: { code: error?.code, message: this._serializeErrorMessage(error) },
                stage, // 'call' | 'flush' | 'discarded'
                retryCount: mutation.retryCount || 0,
                failedAt: Date.now()
            };
            failed.unshift(record);
            // 最多保留 50 条
            if (failed.length > 50) failed.length = 50;
            localStorage.setItem(FAILED_MUTATIONS_KEY, JSON.stringify(failed));
            console.warn(`[MutationFailureHandler] 记录失败: ${mutation.action} (${stage})`, error);
        } catch (e) {
            console.error('[MutationFailureHandler] 持久化失败:', e);
        }
    },

    // 读取失败队列
    getFailedMutations() {
        try {
            const raw = localStorage.getItem(FAILED_MUTATIONS_KEY);
            return raw ? JSON.parse(raw) : [];
        } catch (e) {
            return [];
        }
    },

    // 清空失败队列
    clearFailedMutations() {
        try {
            localStorage.removeItem(FAILED_MUTATIONS_KEY);
        } catch (e) {}
    },

    // 删除单条失败记录
    removeFailure(mutationId) {
        try {
            const failed = this.getFailedMutations().filter(f => f.mutationId !== mutationId);
            localStorage.setItem(FAILED_MUTATIONS_KEY, JSON.stringify(failed));
            // [v9.0.5] 同步清理通知去重 Set，防止长会话内存驻留
            this._notifiedIds.delete(mutationId);
        } catch (e) {}
    },

    // 弹窗通知用户（避免重复弹窗）
    _notifiedIds: new Set(),
    notifyUser(mutation, error, stage) {
        if (!mutation || !mutation.mutationId) return;
        if (this._notifiedIds.has(mutation.mutationId)) return;
        this._notifiedIds.add(mutation.mutationId);

        const code = error?.code;
        let title = '❌ 操作失败';
        let body = '';
        if (code === 1001) {
            title = '⚠️ 业务异常';
            body = error?.message || '余额不足或数据不合法';
        } else if (code === 1002) {
            title = '⚠️ 数据冲突';
            body = error?.message || '数据已被其他设备修改';
        } else if (code === 1003) {
            title = '❌ 数据不存在';
            body = error?.message || '资源不存在';
        } else if (code === 1004) {
            title = '🔒 权限不足';
            body = error?.message || '当前账号无权限';
        } else if (code === 503) {
            title = '📡 网络异常';
            body = '操作已加入重试队列，网络恢复后自动重试';
        } else {
            body = error?.message || '请稍后重试';
        }

        // [v9.0.2] 通过 showNotification 弹窗（如果可用）
        if (typeof showNotification === 'function') {
            showNotification(title, body, 'reminder');
        } else {
            console.warn(`[MutationFailureHandler] ${title}: ${body}`);
        }
    },

    // 触发回滚（业务层传入的 onRollback 优先）
    rollback(onRollback, mutation) {
        try {
            if (typeof onRollback === 'function') {
                onRollback();
                console.log(`[MutationFailureHandler] 触发业务回滚: ${mutation?.action}`);
            } else {
                console.warn(`[MutationFailureHandler] 业务未提供 onRollback，UI 可能不一致: ${mutation?.action}`);
            }
        } catch (e) {
            console.error('[MutationFailureHandler] onRollback 执行失败:', e);
        }
    }
};

function saveMutationQueue() {
    try {
        localStorage.setItem(MUTATION_QUEUE_KEY, JSON.stringify(mutationQueue));
    } catch (e) {
        console.warn('[saveMutationQueue] 保存失败:', e);
    }
}

function loadMutationQueue() {
    try {
        const raw = localStorage.getItem(MUTATION_QUEUE_KEY);
        if (raw) {
            mutationQueue = JSON.parse(raw);
            if (mutationQueue.length > 0) {
                console.log(`[loadMutationQueue] 恢复 ${mutationQueue.length} 条待执行变更`);
            }
        }
    } catch (e) {
        console.warn('[loadMutationQueue] 恢复失败:', e);
        mutationQueue = [];
    }
}

async function callMutation(action, data, { onRollback } = {}) {
    if (!isLoggedIn()) {
        console.warn(`[callMutation] 未登录，跳过: ${action}`);
        // [v9.0.2] 未登录也走 onRollback（业务层可清理 UI）
        MutationFailureHandler.rollback(onRollback, { action, data });
        return { code: MUTATION_ERROR_CODE.AUTH, message: '未登录' };
    }

    // [v9.0.3] P2-2: 移除 clientId 注入（云函数已不读取，注入到 mutation data 是冗余）
    const mutation = {
        action,
        data: { ...data },
        mutationId: Date.now().toString() + Math.random().toString(36).substr(2, 9),
        createdAt: Date.now(),
        retryCount: 0
    };

    if (navigator.onLine !== false) {
        try {
            if (window.qpsLimiter) {
                await window.qpsLimiter.acquire(action, 7);
            }
            const result = await app.callFunction({
                name: 'tbMutation',
                data: mutation
            });
            const res = result.result;
            console.log(`[callMutation] ${action} 结果:`, res?.code, res?.message);

            // [v9.0.2] 区分成功、幂等、失败
            if (res && (res.code === 0 || res.code === MUTATION_ERROR_CODE.IDEMPOTENT)) {
                return res;
            }
            // 业务错误：立即回滚 + 记录 + 通知，不入重试队列
            if (res && isBusinessError(res.code)) {
                console.warn(`[callMutation] 业务错误: ${action}`, res.message);
                MutationFailureHandler.recordFailure(mutation, res, 'call');
                // [v9.3.0] 1003（资源不存在）静默化：仍记录、仍回滚，但不打 toast（云函数幂等化的兜底防护）
                if (res.code !== 1003) {
                    MutationFailureHandler.notifyUser(mutation, res, 'call');
                }
                MutationFailureHandler.rollback(onRollback, mutation);
                return res;
            }
            // 内部错误：回滚 + 记录 + 通知 + 入重试队列
            console.warn(`[callMutation] 云函数拒绝: ${action}`, res.message);
            MutationFailureHandler.recordFailure(mutation, res, 'call');
            // [v9.10.1] 不调用 onRollback：该操作已入重试队列（flushMutationQueue 会重试），
            //           乐观数据应保持。只有不入队列的业务错误才需回滚。
            // 继续往下走，加入重试队列（不会执行 return，因 410/业务错误已提前 return）
        } catch (err) {
            console.warn(`[callMutation] 调用失败: ${action}`, err.message);
            if (window.qpsLimiter) window.qpsLimiter.recordError(err);
            // [v9.0.2] 网络异常：回滚 + 记录（最终丢弃时通知） + 入重试队列
            MutationFailureHandler.recordFailure(mutation, { code: MUTATION_ERROR_CODE.NETWORK, message: err.message }, 'call');
            // [v9.10.1] 不调用 onRollback：理由同上——网络异常后操作入重试队列，
            //           重试成功时云端状态与乐观数据一致；重试失败最终丢弃时会走
            //           MutationFailureHandler 的 discarded 路径通知用户。
            // 继续往下走，加入重试队列
        }
    }

    mutation.retryCount = 0;
    mutationQueue.push(mutation);
    saveMutationQueue();
    // [v9.10.0] 尝试注册 PWA Background Sync（后台网络恢复时自动重放队列）
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(reg => {
            if (reg.sync) {
                reg.sync.register('sync-mutations').catch(err => {
                    // SyncManager 不支持时静默忽略（iOS Safari）
                    if (err.name !== 'InvalidStateError') {
                        console.warn('[v9.10.0] Background Sync 注册失败:', err.message);
                    }
                });
            }
        }).catch(() => {});
    }
    console.log(`[callMutation] 已加入离线队列: ${action} (队列长度: ${mutationQueue.length})`);
    return { code: MUTATION_ERROR_CODE.NETWORK, message: '网络异常，已加入重试队列' };
}

async function flushMutationQueue() {
    if (isFlushingMutations || mutationQueue.length === 0 || !isLoggedIn()) return;
    isFlushingMutations = true;

    console.log(`[flushMutationQueue] 开始刷新 ${mutationQueue.length} 条变更`);
    const processed = [];

    while (mutationQueue.length > 0) {
        const mutation = mutationQueue[0];
        // [v9.0.2] 10 次重试后：记录失败 + 通知用户 + 丢弃
        if (mutation.retryCount > 10) {
            console.warn(`[flushMutationQueue] 变更重试超限，丢弃: ${mutation.action}`);
            const errObj = { code: MUTATION_ERROR_CODE.NETWORK, message: '重试超过 10 次，已放弃' };
            MutationFailureHandler.recordFailure(mutation, errObj, 'discarded');
            MutationFailureHandler.notifyUser(mutation, errObj, 'discarded');
            mutationQueue.shift();
            saveMutationQueue(); // [v9.7.3] 每次 shift 后落盘，防止 flush 中途崩溃丢数据
            continue;
        }
        // [v9.0.2] 7 天后过期：记录失败 + 通知用户 + 丢弃
        if (Date.now() - mutation.createdAt > 7 * 24 * 3600 * 1000) {
            console.warn(`[flushMutationQueue] 变更已过期，丢弃: ${mutation.action}`);
            const errObj = { code: MUTATION_ERROR_CODE.NETWORK, message: '已超过 7 天未同步，已过期' };
            MutationFailureHandler.recordFailure(mutation, errObj, 'discarded');
            MutationFailureHandler.notifyUser(mutation, errObj, 'discarded');
            mutationQueue.shift();
            saveMutationQueue(); // [v9.7.3] 每次 shift 后落盘
            continue;
        }
        // [v9.11.0] saveProfile 快速丢弃：profile 是"最新覆盖"语义，历史版本无保留价值
        // 一次重试失败后即丢弃，避免堆积阻塞队列中其他操作
        if (mutation.action === 'saveProfile' && mutation.retryCount > 1) {
            console.log(`[flushMutationQueue] saveProfile 重试 ${mutation.retryCount} 次，丢弃（latest-wins）`);
            MutationFailureHandler.recordFailure(mutation, { code: MUTATION_ERROR_CODE.NETWORK, message: 'saveProfile latest-wins 丢弃' }, 'discarded');
            mutationQueue.shift();
            saveMutationQueue();
            continue;
        }
        try {
            // [v9.3.3] flushMutationQueue 走批量重连桶（800 QPS），与用户场景隔离
            if (window.qpsLimiterBatch) {
                await window.qpsLimiterBatch.acquire(mutation.action, 5);
            } else if (window.qpsLimiter) {
                await window.qpsLimiter.acquire(mutation.action, 5);
            }
            const result = await app.callFunction({ name: 'tbMutation', data: mutation });
            const res = result.result;
            if (res && (res.code === 0 || res.code === MUTATION_ERROR_CODE.IDEMPOTENT)) {
                // 成功：从失败队列清除（如有）
                MutationFailureHandler.removeFailure(mutation.mutationId);
                mutationQueue.shift();
                saveMutationQueue(); // [v9.7.3] 每次 shift 后落盘
                processed.push(mutation.action);
            } else if (res && isBusinessError(res.code)) {
                // [v9.0.2] 业务错误：不重试，记录 + 通知 + 丢弃
                console.warn(`[flushMutationQueue] 业务错误，丢弃: ${mutation.action}`, res.message);
                MutationFailureHandler.recordFailure(mutation, res, 'flush');
                MutationFailureHandler.notifyUser(mutation, res, 'flush');
                mutationQueue.shift();
                saveMutationQueue(); // [v9.7.3] 每次 shift 后落盘
            } else {
                // 可重试错误
                mutation.retryCount++;
                break;
            }
        } catch (err) {
            mutation.retryCount++;
            console.warn(`[flushMutationQueue] 执行失败: ${mutation.action}`, err.message);
            break;
        }
    }
    saveMutationQueue();
    isFlushingMutations = false;

    if (processed.length > 0) {
        console.log(`[flushMutationQueue] 完成 ${processed.length} 条: ${processed.join(', ')}`);
    }
}

// [v7.24.1] Watch 重连与补偿同步节流参数
const WATCH_RECONNECT_MIN_INTERVAL = 10000; // 最小重连间隔 10s
const WATCH_RECONCILE_COOLDOWN = 15000; // 重连后补偿同步冷却 15s
// [v9.0.1] 移除 USER_OPERATION_PROTECTION_MS（v8.2.17 引入但 v9.0.0 后未被任何代码使用）
let lastWatchReconnectAt = 0;
let lastWatchReconcileAt = 0;
let watchReconcileInFlight = false;

// [v9.7.3] 增量同步窗口从 30 分钟延长至 120 分钟，减少不稳定的 watchdog 重建触发全量加载
const RECONCILE_FULL_SYNC_THRESHOLD = 120 * 60 * 1000;

// [v9.38.0] 全量对账节流：每 6 小时至少全量对账一次
// 原因：增量 fetchDelta 与交易 Watch 窗口都以"时间游标"为准，"补录旧日期"的记录两者都看不到；
// 而 10 秒级活跃同步会不断刷新 lastCloudSyncAt，使上面的 120 分钟兜底永不触发 → 盲区被放大。
// 故用独立的"上次全量对账时间"保证周期性纠正（进行中任务期间推迟，避免打断计时）。
const FULL_RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FULL_RECONCILE_KEY = 'tb_lastFullReconcileAt';

// [v7.24.1] Watch 自愈：重连后主动拉全量，补偿可能丢失的增量事件
async function reconcileCloudAfterWatch(source = 'watch') {
    // [v9.13.0 诊断] 记录调用源 + 栈
    const __recCallId = ++__reconcileCallSeq;
    const __recStack = (new Error().stack || '').split('\n').slice(1, 6).join(' | ');
    console.log(`[reconcileCloudAfterWatch][call#${__recCallId}][source=${source}] 入口`);
    console.log(`[reconcileCloudAfterWatch][call#${__recCallId}] 调用栈:`, __recStack);
    if (!isLoggedIn()) return false;
    if (watchReconcileInFlight) return false;

    const now = Date.now();
    if (now - lastWatchReconcileAt < WATCH_RECONCILE_COOLDOWN) {
        return false;
    }

    watchReconcileInFlight = true;
    lastWatchReconcileAt = now;
    try {
        // [v9.23.0] 冷启动 5 秒退避：loadAll 刚完成时跳过 active-sync 触发的 reconcile
        // 原因：loadAll 已经把云端数据拉下来，5 秒内 watch 也会收到一致事件，无需再 reconcile
        // 风险：极少情况下 watch 在 5 秒内漏报事件 → 但 watch 通常 1-2 秒内就绪
        if (source === 'active-sync' && window.__loadAllJustFinishedAt && (Date.now() - window.__loadAllJustFinishedAt) < 5000) {
            console.log(`[v9.23.0] [reconcile] 冷启动 5 秒退避期内，跳过本次 active-sync`);
            watchReconcileInFlight = false;
            return false;
        }

        // [v9.38.3] tb_running 云端对账（跨设备"结束任务"删除传播的第三条路径，见函数注释）
        // 不 await：失败/耗时都不阻塞主同步流程；内部自带节流与安全护栏
        if (typeof __scheduleRunningReconcile === 'function') {
            __scheduleRunningReconcile(`reconcile:${source}`);
        }

        // [v7.28.0] 增量同步优先：30 分钟内有同步记录时用 fetchDelta（轻量，无需全表加载）
        const timeSinceSyncMs = now - lastCloudSyncAt;
        let syncSuccessful = false;

        // [v9.38.0] 距上次全量对账超 6 小时 → 本轮强制走全量（跳过增量分支），兜住时间游标盲区
        let __needFullReconcile = false;
        try {
            const __lastFull = Number(localStorage.getItem(FULL_RECONCILE_KEY) || 0);
            if (Date.now() - __lastFull > FULL_RECONCILE_INTERVAL_MS) {
                if (typeof runningTasks !== 'undefined' && runningTasks && runningTasks.size > 0) {
                    // 有任务正在计时：推迟全量（全量会覆盖 runningTasks，可能影响计时）
                    console.log(`[Watch] 全量对账到点，但存在 ${runningTasks.size} 个进行中任务，本轮推迟`);
                } else {
                    __needFullReconcile = true;
                    console.log(`[Watch] 距上次全量对账 ${(Math.round((Date.now() - __lastFull) / 360000) / 10)}h，本轮改走全量`);
                }
            }
        } catch (e) { /* localStorage 不可用时按增量走 */ }

        if (!__needFullReconcile && lastCloudSyncAt > 0 && timeSinceSyncMs < RECONCILE_FULL_SYNC_THRESHOLD) {
            // [v9.3.2] Bug 2 修复：增量同步覆盖 tb_transaction + tb_running 两张表
            // 之前 fetchDelta 只返回 transactions，tb_running 变更必须等全量窗口或 watch
            const delta = await DAL.fetchDelta(lastCloudSyncAt);
            if (delta !== null) {
                // 成功（delta 为空数组也表示云函数可用且无新数据）
                mergeTransactionDelta(delta);
                syncSuccessful = true;
                console.log(`✅ [Watch] ${source} 增量同步完成 (${delta.length} 条新交易)`);

                // [v9.3.2] 同步 tb_running（10 秒级跨设备同步的关键）
                // fetchRunningDelta 是独立的 db.collection 查询（不需要云函数）
                // 即使 fetchDelta 云函数不可用，fetchRunningDelta 仍可工作
                try {
                    const runningDelta = await DAL.fetchRunningDelta(lastCloudSyncAt);
                    if (Array.isArray(runningDelta) && runningDelta.length > 0) {
                        mergeRunningDelta(runningDelta);
                        console.log(`✅ [Watch] ${source} tb_running 增量同步完成 (${runningDelta.length} 条)`);
                    }
                } catch (runningErr) {
                    // tb_running 增量失败不应阻塞主同步流程
                    console.warn(`⚠️ [Watch] ${source} tb_running 增量同步失败:`, runningErr?.message || runningErr);
                }
            } else {
                // [v9.7.3] 增量失败时重试一次（偶发网络抖动），再失败才降级全量
                console.log(`[Watch] ${source} 增量查询失败，重试一次`);
                const retryDelta = await DAL.fetchDelta(lastCloudSyncAt);
                if (retryDelta !== null) {
                    mergeTransactionDelta(retryDelta);
                    syncSuccessful = true;
                    console.log(`✅ [Watch] ${source} 增量重试成功 (${retryDelta.length} 条新交易)`);
                } else {
                    console.log(`[Watch] ${source} 云函数不可用，降级全量同步`);
                }
            }
        }

        if (syncSuccessful) {
            // [v8.2.16] 仅在增量同步成功后更新时间戳
            lastCloudSyncAt = Date.now();
            localStorage.setItem('tb_lastCloudSyncAt', String(lastCloudSyncAt));
            // [v9.42.x-sync] 增量路径补拉 tb_profile（修 B）：
            // 原链路只覆盖 tb_transaction + tb_running，睡眠状态/设置没有任何增量补偿通道，
            // watch 假健康（已连但收不到事件）时会一直停在旧状态
            if (typeof pullSleepProfileFromCloud === 'function') {
                await pullSleepProfileFromCloud(`reconcile-incremental:${source}`);
            }
            return true;
        } else {
            // 全量同步（首次启动、超过 30 分钟、或云函数不可用时）
            // [v7.29.2] 修复：原写 DAL?.profileObject（DAL 上不存在该属性，永远 falsy），
            // 导致全量同步时始终调用 loadData(true)（读 localStorage 旧缓存）而非 DAL.loadAll()（读云端）
            if (DAL?.profileId) {
                try {
                    const loadOk = await DAL.loadAll();
                    if (!loadOk) {
                        console.error(`[Watch] ${source} 全量同步失败，SDK/登录态不可用，停止继续 subscribeAll`);
                        if (typeof __setWatchHealth === 'function') __setWatchHealth(WATCH_HEALTH.DEGRADED);
                        return false;
                    }
                    // [v9.12.3] loadAll 不再内部 subscribeAll，补偿同步全量后需显式重建 watch
                    if (!watchRegistered.task) {
                        await DAL.subscribeAll();
                    }
                    // [v9.42.x-sync] 全量对账后重应用睡眠字段（修 B）：
                    // DAL.loadAll 只把 profile 存进 DAL.profileData，不会应用 sleepStateShared/sleepSettingsShared
                    if (typeof reapplySleepFromProfileDoc === 'function' && DAL.profileData) {
                        reapplySleepFromProfileDoc(DAL.profileData, 'reconcile-full', false);
                    }
                    // [v9.17.2] 修复：全量同步后必须刷新 UI
                    // 根因：DAL.loadAll() 内部会覆盖 runningTasks（4982 行），但不会触发 renderTaskCards
                    // 现象：从其他 app 长时间（30分钟+）后回到 TimeBank 时，
                    //       若 reconcileCloudAfterWatch 走全量路径，任务卡片仍显示"开始"按钮
                    if (typeof updateAllUI === 'function') updateAllUI();
                } catch (loadErr) {
                    console.error(`[Watch] ${source} 全量同步异常:`, loadErr);
                    if (typeof __setWatchHealth === 'function') __setWatchHealth(WATCH_HEALTH.DEGRADED);
                    return false;
                }
            } else {
                await loadData(true);
            }
            // [v9.38.0] 记录全量对账时间：下次 6 小时后才再强制一次
            try { localStorage.setItem(FULL_RECONCILE_KEY, String(Date.now())); } catch (e) { /* 忽略 */ }
            console.log(`✅ [Watch] ${source} 全量同步完成`);
            return true;
        }
    } catch (e) {
        console.warn(`⚠️ [Watch] ${source} 补偿同步失败:`, e?.message || e);
        return false;
    } finally {
        watchReconcileInFlight = false;
    }
    return false;
}

// [v9.2.3] 已移除 manualSync / _doManualSync 死代码（旧"手动同步"按钮）
// 原因：监听状态显示器右侧按钮已替换为 🔄 "重启"（调用 handleRestartApp → Android.restartApp）

// [v7.34.1] 数据差异检测：定期比对云端与本地交易数量/时间戳
let dataDiffTimer = null;
const DATA_DIFF_CHECK_INTERVAL = 5 * 60 * 1000; // 5分钟检查一次
let lastKnownCloudTxCount = 0;
let lastKnownCloudTxMaxUpdateTime = 0;

function startDataDiffDetection() {
    if (dataDiffTimer) clearInterval(dataDiffTimer);

    async function check() {
        if (!isLoggedIn()) return;

        try {
            // [v9.37.0] 同源修复：_updateTime 全库不存在（实测），原排序恒为空 → 差异检测一直失效。
            // 改按业务字段 timestamp（ISO 字符串）排序并转毫秒比较。
            const res = await db.collection(TABLES.TRANSACTION)
                .orderBy('timestamp', 'desc')
                .limit(1)
                .field({ _id: true, timestamp: true })
                .get();

            if (res?.data) {
                const cloudCount = res.total || res.data.length; // total 是总数
                const latestTs = res.data[0]?.timestamp;
                const latestUpdateTime = latestTs
                    ? (typeof latestTs === 'number' ? latestTs : (Date.parse(latestTs) || 0))
                    : 0;

                // 首次记录基准值
                if (lastKnownCloudTxCount === 0) {
                    lastKnownCloudTxCount = cloudCount;
                    lastKnownCloudTxMaxUpdateTime = latestUpdateTime;
                    return;
                }

                // 检测异常：云端有新数据但本地未收到
                if (latestUpdateTime > lastKnownCloudTxMaxUpdateTime) {
                    console.log(`🔍 [数据差异] 云端有新数据 (更新时间: ${new Date(latestUpdateTime).toLocaleTimeString()}), 本地交易数=${transactions.length}`);
                    // 触发补偿同步
                    reconcileCloudAfterWatch('data-diff').catch(err => console.error('[数据差异] 补偿同步失败:', err));
                    lastKnownCloudTxMaxUpdateTime = latestUpdateTime;
                }

                lastKnownCloudTxCount = cloudCount;
            }
        } catch (e) {
            console.warn('[数据差异] 检测失败:', e?.message || e);
        }
    }

    dataDiffTimer = setInterval(check, DATA_DIFF_CHECK_INTERVAL);
    console.log('✅ [数据差异] 检测已启动，间隔 5 分钟');
}

function stopDataDiffDetection() {
    if (dataDiffTimer) {
        clearInterval(dataDiffTimer);
        dataDiffTimer = null;
        console.log('⏹️ [数据差异] 检测已停止');
    }
}

// [v7.9.3] Watch 断线自动重连调度器（带指数退避 + 安全上限）
// [v7.36.4] 增强：添加计数器上限保护、定期重置机制、详细日志
// [v7.37.1] QPS优化：增加全局防抖，防止多个watcher同时重连导致QPS爆发
// [v9.0.1] 移除 v8.2.17 引入的 isSaving / 用户操作保护窗口检查（v9.0.0 后该检查已无意义）
function scheduleWatchReconnect(reason = 'error') {
    // [v9.12.3] Watch 健康状态：进入重连计划
    __setWatchHealth(WATCH_HEALTH.REBUILDING);
    // [v7.37.1] 全局防抖：2秒内只允许一次重连请求
    const now = Date.now();
    if (watchReconnectTimers.lastAttempt && (now - watchReconnectTimers.lastAttempt) < 2000) {
        console.log(`[Watch] 全局防抖生效，忽略重连请求 (${reason})，距上次尝试${now - watchReconnectTimers.lastAttempt}ms`);
        return;
    }
    watchReconnectTimers.lastAttempt = now;
    
    // 防止重复调度
    if (watchReconnectTimers.pending) {
        console.log(`[Watch] 已有重连任务 pending，忽略本次请求 (${reason})`);
        return;
    }

    const maxAttempts = Math.max(...Object.values(watchReconnectAttempts));
    
    // [v7.36.4] 安全检查：如果任何计数器超过上限，强制重置并告警
    const exceededKeys = Object.entries(watchReconnectAttempts)
        .filter(([_, count]) => count > MAX_RECONNECT_ATTEMPTS)
        .map(([key]) => key);
    
    if (exceededKeys.length > 0) {
        console.warn(`⚠️ [Watch] 重连计数器超限 (${exceededKeys.join(',')}), 强制重置`);
        Object.keys(watchReconnectAttempts).forEach(k => watchReconnectAttempts[k] = 0);
        showToast('⚠️ 检测到连接异常，已重置同步状态');
    }

    const cappedAttempts = Math.min(maxAttempts, MAX_RECONNECT_ATTEMPTS);
    const baseDelay = 3000; // 3秒起步
    const backoffDelay = Math.min(baseDelay * Math.pow(1.5, cappedAttempts), 60000); // 最大60秒
    const reconnectGap = Date.now() - lastWatchReconnectAt;
    const minGapDelay = Math.max(0, WATCH_RECONNECT_MIN_INTERVAL - reconnectGap);
    const delay = Math.max(backoffDelay, minGapDelay);

    // [v9.2.3] 记录下次重连时间戳 → UI 显示"X 秒后重试"
    if (typeof __watchNextReconnectAt !== 'undefined') {
        __watchNextReconnectAt = Date.now() + delay;
    }

    console.log(`🔄 [Watch] 计划重连 (原因: ${reason}, 尝试次数: ${cappedAttempts}/${MAX_RECONNECT_ATTEMPTS}, 延迟: ${Math.round(delay/1000)}秒)`);
    updateWatchStatusUI(); // [v7.30.8] 更新监听状态显示

    watchReconnectTimers.pending = setTimeout(async () => {
        watchReconnectTimers.pending = null;
        // [v9.2.3] 清除重连倒计时（已触发）
        if (typeof __watchNextReconnectAt !== 'undefined') __watchNextReconnectAt = 0;

        if (!isLoggedIn()) {
            console.log('[Watch] 未登录，取消重连');
            // 未登录时也要重置计数器，避免登录后立即进入高退避状态
            Object.keys(watchReconnectAttempts).forEach(k => watchReconnectAttempts[k] = 0);
            return;
        }

        // [v7.33.2] 检查是否真的需要重连：registered 和 connected 都要确认
        const needsReconnect = Object.entries(watchRegistered).some(([key, registered]) => !registered)
            || Object.entries(watchConnected).some(([key, connected]) => !connected);
        
        if (!needsReconnect) {
            console.log('[Watch] 所有连接正常，无需重连，重置计数器');
            // 重置计数器
            Object.keys(watchReconnectAttempts).forEach(k => watchReconnectAttempts[k] = 0);
            updateWatchStatusUI();
            return;
        }

        // [v7.36.4] 记录断开的具体watcher，便于诊断
        const disconnectedDetails = [];
        Object.entries(watchRegistered).forEach(([key, reg]) => {
            if (!reg) disconnectedDetails.push(`${key}(未注册)`);
        });
        Object.entries(watchConnected).forEach(([key, conn]) => {
            if (!conn && watchRegistered[key]) disconnectedDetails.push(`${key}(未激活)`);
        });
        console.log(`🔄 [Watch] 执行重连... 断开项: ${disconnectedDetails.join(', ')}`);

        try {
            lastWatchReconnectAt = Date.now();
            await DAL.subscribeAll();
            await reconcileCloudAfterWatch('reconnect');
            
            // 重置计数器
            Object.keys(watchReconnectAttempts).forEach(k => watchReconnectAttempts[k] = 0);
            console.log('✅ [Watch] 重连成功，计数器已重置');
            // [v9.0.10] 重连成功 → 状态恢复绿色
            __markWatchSuccess();
            updateWatchStatusUI();
        } catch (e) {
            console.error('❌ [Watch] 重连失败:', e.message || e);
            
            // [v7.36.4] 增加计数器前先检查上限
            Object.keys(watchReconnectAttempts).forEach(k => {
                watchReconnectAttempts[k] = Math.min(watchReconnectAttempts[k] + 1, MAX_RECONNECT_ATTEMPTS);
            });
            
            const currentMax = Math.max(...Object.values(watchReconnectAttempts));
            console.warn(`⚠️ [Watch] 重连失败，当前重试次数: ${currentMax}/${MAX_RECONNECT_ATTEMPTS}`);
            
            // [v9.12.4] 达到 8 次上限：停止后台自动重连，状态变红，依赖用户切回前台触发 __onAndroidForeground 自动重新登录
            if (currentMax >= MAX_RECONNECT_ATTEMPTS) {
                __watchDegradeStatus = 'paused';
                __recordWatchDegrade();
                console.error('❌ [Watch] 自动重连已停止（连续 ' + MAX_RECONNECT_ATTEMPTS + ' 次失败），请切回前台或点击状态条恢复');
                if (typeof showToast === 'function') showToast('⚠️ 同步已暂停，请切回前台或点击状态条恢复');
                if (typeof updateCloudStatusUI === 'function') updateCloudStatusUI();
                updateWatchStatusUI();
                return; // 停止 schedule（不再递归 scheduleWatchReconnect）
            }
            
            scheduleWatchReconnect('retry');
        }
    }, delay);
}

// [v7.9.3] 检查并重建失效的 watchers（页面恢复可见时调用）
// [v7.13.0] 增强：休眠恢复后强制重建所有 watch 连接
// [v7.35.2] 修复：手动触发时彻底销毁旧连接并强制全量同步
// [v9.0.1] 移除 v8.2.17 引入的 isSaving / 用户操作保护窗口检查
async function checkAndRebuildWatchers(forceRebuild = false) {
    // [v8.2.6] 尝试恢复登录态后再检查
    if (!isLoggedIn()) {
        const refreshed = await refreshLoginState();
        if (!refreshed) {
            console.warn('[checkAndRebuildWatchers] 未登录且刷新失败，跳过重建');
            return;
        }
    }

    // [v7.13.0] 如果是从休眠恢复或手动触发，强制重建所有连接
    if (forceRebuild || isRecoveringFromHibernate) {
        console.log('🔄 [Watch] 强制重建所有监听连接');
        
        // [v7.35.2] 关键修复：先彻底销毁旧连接，防止复用损坏的WebSocket
        if (DAL && DAL.unsubscribeAll) {
            try {
                await DAL.unsubscribeAll();
                // 等待500ms确保TCP连接完全关闭
                await new Promise(r => setTimeout(r, 500));
                console.log('✅ [Watch] 旧连接已彻底销毁');
            } catch (e) {
                console.warn('⚠️ [Watch] unsubscribeAll失败:', e.message);
            }
        }
        
        // [v7.33.2] 重置两层状态 + 心跳时间戳
        Object.keys(watchRegistered).forEach(key => watchRegistered[key] = false);
        Object.keys(watchConnected).forEach(key => watchConnected[key] = false);
        Object.keys(watchLastEventTime).forEach(key => watchLastEventTime[key] = 0);
        Object.keys(watchRegistrationTime).forEach(key => watchRegistrationTime[key] = 0);
        updateWatchStatusUI(); // [v7.33.2] 更新监听状态显示
        
        try {
            // 重新建立全新连接
            await DAL.subscribeAll();
            console.log('✅ [Watch] 新连接已建立');
            
            // [v7.35.2] 关键修复：强制全量同步，避免增量查询的时序陷阱
            await DAL.loadAll();
            console.log('✅ [Watch] 全量同步完成');
            // [v9.2.2] 重建后重置心跳：给新 Watch 完整的 60s 窗口，避免立即再次超时
            const __rebuildNow = Date.now();
            Object.keys(watchLastEventTime).forEach(key => { watchLastEventTime[key] = __rebuildNow; });
        } catch (e) {
            console.error('❌ [Watch] 重建监听失败:', e);
            scheduleWatchReconnect('hibernate-rebuild-failed');
        } finally {
            // [v8.2.2] 无论成败都必须重置休眠标志，否则后续调用永远走强制路径
            isRecoveringFromHibernate = false;
        }
        return;
    }

    // [v7.33.2] 检查任意一个 watcher 是否失效（registered 或 connected 任一为 false）
    const disconnectedWatchers = Object.keys(watchRegistered)
        .filter(key => !watchRegistered[key] || !watchConnected[key]);

    if (disconnectedWatchers.length > 0) {
        console.log(`🔄 [Watch] 检测到 ${disconnectedWatchers.length} 个连接异常:`, disconnectedWatchers.join(', '));
        updateWatchStatusUI(); // [v7.33.2] 更新监听状态显示
        try {
            await DAL.subscribeAll();
            await reconcileCloudAfterWatch('rebuild');
            console.log('✅ [Watch] 重建监听成功');
        } catch (e) {
            console.error('❌ [Watch] 重建监听失败:', e);
            scheduleWatchReconnect('rebuild-failed');
        }
    }
}

// [v7.36.4] 定期健康检查：每5分钟检查一次，如果连接正常则重置计数器
let healthCheckTimer = null;
const HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5分钟

function startHealthCheck() {
    if (healthCheckTimer) clearInterval(healthCheckTimer);
    
    healthCheckTimer = setInterval(() => {
        if (!isLoggedIn()) return;
        
        // 检查所有watcher是否都正常
        const allHealthy = Object.values(watchRegistered).every(Boolean) 
            && Object.values(watchConnected).every(Boolean);
        
        if (allHealthy) {
            // 如果有非零的计数器，重置它们
            const hasNonZero = Object.values(watchReconnectAttempts).some(count => count > 0);
            if (hasNonZero) {
                console.log('🏥 [健康检查] 连接正常，重置重连计数器');
                Object.keys(watchReconnectAttempts).forEach(k => watchReconnectAttempts[k] = 0);
            }
        } else {
            console.log('🏥 [健康检查] 检测到部分连接异常，但不干预自动重连机制');
        }
    }, HEALTH_CHECK_INTERVAL_MS);
    
    console.log('✅ [健康检查] 已启动，间隔 5 分钟');
}

function stopHealthCheck() {
    if (healthCheckTimer) {
        clearInterval(healthCheckTimer);
        healthCheckTimer = null;
        console.log('⏹️ [健康检查] 已停止');
    }
}

// [v7.37.0] 习惯连胜一致性健康检查
let habitHealthCheckTimer = null;
const HABIT_HEALTH_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24小时
let lastHabitHealthCheck = 0;

/**
 * 异步验证所有习惯任务的连胜一致性
 * 在应用启动时自动执行，带24小时节流
 */
async function performHabitHealthCheck() {
    const now = Date.now();
    // 24小时节流
    if (now - lastHabitHealthCheck < HABIT_HEALTH_CHECK_INTERVAL_MS) {
        console.log(`[HabitHealthCheck] ⏭️ 距离上次检查不足24小时，跳过`);
        return;
    }
    
    console.log('[HabitHealthCheck] 🩺 开始习惯连胜一致性检查...');
    lastHabitHealthCheck = now;
    
    try {
        // 等待数据加载完成
        if (!tasks || tasks.length === 0) {
            console.log('[HabitHealthCheck] ⚠️ 任务列表为空，跳过检查');
            return;
        }
        
        const habitTasks = tasks.filter(t => t.isHabit);
        if (habitTasks.length === 0) {
            console.log('[HabitHealthCheck] ✅ 无习惯任务，跳过检查');
            return;
        }
        
        let repairedCount = 0;
        for (const task of habitTasks) {
            const needsRepair = await checkSingleHabitConsistency(task);
            if (needsRepair) {
                // [v7.39.0] 触发 rebuildHabitStreak 来重算连胜
                console.log(`[HabitHealthCheck] 🔧 重建连胜: ${task.name}`);
                if (typeof rebuildHabitStreak === 'function') {
                    rebuildHabitStreak(task);
                }
                repairedCount++;
            }
        }
        
        if (repairedCount > 0) {
            console.log(`[HabitHealthCheck] ✅ 检查完成，修复${repairedCount}个任务`);
            // 触发UI更新
            if (typeof updateAllUI === 'function') {
                setTimeout(() => updateAllUI(), 500);
            }
        } else {
            console.log('[HabitHealthCheck] ✅ 所有习惯任务一致，无需修复');
        }
    } catch (err) {
        console.error('[HabitHealthCheck] ❌ 检查失败:', err);
    }
}

/**
 * 检查单个习惯任务的一致性
 * @returns {boolean} true=需要修复, false=正常
 */

// [v7.39.1] Habit System 3.0 - 辅助函数：获取周期起始日期
function getPeriodStartDatePureHabit(date, period) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    if (period === 'daily') return d;
    if (period === 'weekly') {
        const day = d.getDay();
        const diff = day === 0 ? 6 : day - 1;
        return new Date(d.getTime() - diff * 86400000);
    }
    if (period === 'monthly') return new Date(d.getFullYear(), d.getMonth(), 1);
    if (period === 'yearly') return new Date(d.getFullYear(), 0, 1);
    return d;
}

// [v7.39.1] Habit System 3.0 - 从交易历史推导连胜（纯计算，不修改 task）
// [v9.34.x-fix] 习惯达标周期序号：用于判断相邻达标周期是否连续（跨年安全）
// 修复背景：旧逻辑用"周期内第一笔交易日期"的绝对日差（weekly 要求恰好 7 天）判断连续，
// 导致每周不同天完成的习惯 streak 永远卡在 1、习惯奖励几乎从不发放（如"称体重"）。
// daily → 绝对日号；weekly → 周网格号（1970-01-05 为周一基准）；monthly → 月序号
function getHabitPeriodSeq(periodKey, period) {
    const [y, m, d] = periodKey.split('-').map(Number);
    const dayNum = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
    if (period === 'weekly') return Math.floor((dayNum - 4) / 7);
    if (period === 'monthly') return y * 12 + m;
    return dayNum; // daily
}

function computeHabitStreakFromTransactions(task) {
    if (!task || !task.isHabit || !task.habitDetails) {
        return { streak: 0, lastCompletionDate: null, qualifiedPeriodCount: 0 };
    }

    const taskTxs = (typeof transactionIndex !== 'undefined' && transactionIndex.has(task.id))
        ? transactionIndex.get(task.id)
        : transactions.filter(t => t.taskId === task.id);

    const earnTxs = taskTxs
        .filter(t => t.type === 'earn' && !t.undone)
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    const { period, targetCountInPeriod } = task.habitDetails;
    const targetCount = targetCountInPeriod || 1;
    // [v9.37.2] 与 app-2.js rebuildHabitStreak 完全同一口径：达标才计 1 次（详见该函数注释）
    const targetSeconds = (task.goal && Number(task.goal.value)) || 0;
    const needTargetMet = !!(task.type === 'continuous' && targetSeconds > 0);

    const periods = new Map();
    for (const tx of earnTxs) {
        const txDate = new Date(tx.timestamp);
        const periodStart = getPeriodStartDatePureHabit(txDate, period);
        const periodKey = getLocalDateString(periodStart);
        if (!periods.has(periodKey)) {
            periods.set(periodKey, { count: 0, firstTxDate: txDate, isQualified: false });
        }
        const pd = periods.get(periodKey);
        // [v9.45.0] 超时完成：周期保留（未达标 → 连胜归零），但不计完成次数
        if (tx.onTime === false) continue;
        // [v9.37.2] 达标才计入：优先用交易上的 targetMet 标记，历史数据回退到「实际时长 ≥ 目标时长」
        if (needTargetMet) {
            let met;
            if (typeof tx.targetMet === 'boolean') {
                met = tx.targetMet;
            } else {
                const rawSeconds = (typeof getRawUsageSecondsFromTransaction === 'function')
                    ? getRawUsageSecondsFromTransaction(tx)
                    : (tx.amount || 0);
                met = rawSeconds >= targetSeconds;
            }
            if (met) pd.count++;
        } else {
            pd.count++;
        }
        if (!pd.isQualified && pd.count >= targetCount) {
            pd.isQualified = true;
        }
    }

    const sorted = Array.from(periods.keys()).sort();
    let streak = 0;
    let lastDateStr = null;
    // [v9.34.x-fix] 连续性按周期序号判断（与 rebuildHabitStreak 同一算法），不再用 firstTxDate 绝对日差
    let lastSeq = null;
    for (const periodKey of sorted) {
        const pd = periods.get(periodKey);
        if (!pd.isQualified) {
            streak = 0;
            lastDateStr = null;
            lastSeq = null;
            continue;
        }
        const seq = getHabitPeriodSeq(periodKey, period);
        if (lastSeq === null) {
            streak = 1;
        } else {
            streak = (seq === lastSeq + 1) ? streak + 1 : 1;
        }
        lastSeq = seq;
        lastDateStr = periodKey; // [v9.34.x-fix] 存周期起始日（原存周期内第一笔交易日期）
    }

    return { streak, lastCompletionDate: lastDateStr, qualifiedPeriodCount: sorted.length };
}

async function checkSingleHabitConsistency(task) {
    if (!task.isHabit || !task.habitDetails) return false;

    const stored = task.habitDetails;

    // [v7.39.1] 使用纯计算函数重算 streak，与存储值比较
    const computed = computeHabitStreakFromTransactions(task);

    // 1. streak 不一致 → 需要修复
    if (stored.streak !== computed.streak) {
        console.warn(`[HabitHealthCheck] ⚠️ ${task.name}: streak 不一致 (存储=${stored.streak}, 计算=${computed.streak})`);
        return true;
    }

    // 2. lastCompletionDate 不一致 → 需要修复
    if (stored.lastCompletionDate !== computed.lastCompletionDate) {
        console.warn(`[HabitHealthCheck] ⚠️ ${task.name}: lastCompletionDate 不一致 (存储=${stored.lastCompletionDate}, 计算=${computed.lastCompletionDate})`);
        return true;
    }

    // 3. 有 streak 但无任何达标周期 → 需要修复
    if (stored.streak > 0 && computed.qualifiedPeriodCount === 0) {
        console.warn(`[HabitHealthCheck] ⚠️ ${task.name}: streak=${stored.streak} 但无达标周期`);
        return true;
    }

    // 4. streak=0 但最近有达标周期（rebuild 后可恢复）→ 需要修复
    if (stored.streak === 0 && computed.streak > 0) {
        console.warn(`[HabitHealthCheck] ⚠️ ${task.name}: streak=0 但最近有达标周期(${computed.streak})，可恢复`);
        return true;
    }

    return false; // 一致，无需修复
}


/**
 * 启动习惯健康检查定时器
 */
function startHabitHealthCheck() {
    if (habitHealthCheckTimer) clearInterval(habitHealthCheckTimer);
    
    // 立即执行一次（延迟2秒等待数据加载）
    setTimeout(() => performHabitHealthCheck(), 2000);
    
    // 然后每24小时执行一次
    habitHealthCheckTimer = setInterval(() => {
        performHabitHealthCheck();
    }, HABIT_HEALTH_CHECK_INTERVAL_MS);
    
    console.log('✅ [习惯健康检查] 已启动，间隔 24 小时');
}

/**
 * 停止习惯健康检查定时器
 */
function stopHabitHealthCheck() {
    if (habitHealthCheckTimer) {
        clearInterval(habitHealthCheckTimer);
        habitHealthCheckTimer = null;
        console.log('⏹️ [习惯健康检查] 已停止');
    }
}

// [v7.25.4] 主动同步机制：定期检查 Watch 状态并执行补偿同步
// [v9.3.2] Bug 2 修复：30 秒 → 10 秒恒定同步
// 原因：跨设备同步需要及时反映 tb_running 的变更。10 秒是用户感知"接近实时"的阈值
//       配合 D（fetchRunningDelta）+ E（reconcileCloudAfterWatch 合并 running）实现
//       跨设备取消/开始任务 10 秒内同步到另一台设备
// 代价：每 10 秒一次 reconcile（含 db 查询），但合并的 db 查询已用 _updateTime 索引
//       实际网络流量 = Watch 推送之外 + 10 秒/次的小查询，可接受
let activeSyncTimer = null;             // [v9.7.3] 从 setInterval 改为递归 setTimeout
let activeSyncInFlight = false;         // [v9.7.3] 防止并发的 activeSync tick
// [v9.37.0] 方案 C：由 30 秒调整为 10 秒。放开的前提已具备：
//  ① v9.12.3 已移除每 tick 的 __fixCompletionCount（原为 O(N×M) 热点，是当年改回 30 秒的原因）；
//  ② 增量拉取改为前端直连数据库（不经云函数），单次开销仅为一次带索引的范围查询；
//  ③ Watch 受 5000 文档上限影响不可用，补偿同步当前是唯一的跨端通路，需要更高频率。
const ACTIVE_SYNC_INTERVAL_MS = 10000;

// ========== [v9.34.2] txId 快速查找索引 ==========
// 背景：Watch 回推/增量合并对 transactions 的查重依赖 some/findIndex/filter 数组扫描，
//       4000+ 条交易下每次事件 O(N)。改为按 dataVersion 惰性重建的 Map 索引，查重 O(1)。
// 设计：只读视图，永不参与写入路径；dataVersion 变化（markTransactionsDirty）后自动重建。
let __txIdMap = null;
let __txIdMapVersion = -1;
function __getTxById(txId) {
    if (!txId) return undefined;
    if (!__txIdMap || __txIdMapVersion !== dataVersion) {
        __txIdMap = new Map();
        for (const t of transactions) {
            if (t && t.id) __txIdMap.set(t.id, t);
        }
        __txIdMapVersion = dataVersion;
    }
    return __txIdMap.get(txId);
}

// ========== [v9.34.2] Watch 回推去重 + 防抖 ==========
// 背景（AGENTS.md「待优化：Watch 监听回推性能问题」落地）：
//   旧逻辑 5 个 watch 的 onChange 末尾无条件全量 updateAllUI()。
//   本机操作回推（最高频场景）数据被 clientId/txId 去重后零变化，渲染纯属冗余。
// 方案：各 onChange 跟踪"是否处理了实质变更"（__meaningful）：
//   无实质变更 → 直接跳过渲染；有实质变更 → 走 100ms 批处理防抖（合并窗口内多次回推）。
//   本地操作路径的 updateAllUI() 保持同步直调不受影响（即时反馈不变）。
let __watchUiUpdateTimer = null;
const WATCH_UI_UPDATE_DEBOUNCE_MS = 100;
function __scheduleUpdateAllUIFromWatch() {
    if (__watchUiUpdateTimer) return;
    __watchUiUpdateTimer = setTimeout(() => {
        __watchUiUpdateTimer = null;
        if (typeof updateAllUI === 'function') updateAllUI();
    }, WATCH_UI_UPDATE_DEBOUNCE_MS);
}

// ========== [v9.41.2] 跨设备「另一端完成任务」通知 ==========
// 背景：其他设备完成/结束任务时，本机 Watch 只静默同步交易与余额，用户零感知。
// 挂钩位置：Transaction watch onChange 的 add 分支（本机乐观更新已被 __getTxById 拦截，
//   能走到该分支的必然是远端交易；此处再叠加过滤，条件全部满足才弹）：
//   1. 真实任务交易：有 taskId、非系统交易（睡眠/屏幕时间等不弹）、非习惯连胜推进
//   2. clientId ≠ 本机（双保险，防同账号多窗口重复弹）
//   3. 入账时刻（timestamp）距今 ≤ 60 秒：冷启动拉历史、远端补录（timestamp=12:00 占位）不补弹
//   4. 会话级去重键 = 交易 id：防 watch 重连/重复回推连弹（超 500 条清空，仅内存、不持久化）
// 回退方式：删除 add 分支的 try{notifyRemoteTaskCompletion...} 一行即完全恢复原状。
const __remoteNotifyTxIds = new Set();
const REMOTE_NOTIFY_FRESH_MS = 60000;
function notifyRemoteTaskCompletion(tx, doc) {
    try {
        if (!tx || !tx.id || !tx.taskId || tx.isSystem || tx.isStreakAdvancement) return;
        const __cid = (doc && doc.data && doc.data.clientId) || (doc && doc.clientId) || tx.clientId;
        if (__cid && typeof clientId !== 'undefined' && __cid === clientId) return;
        const __tsMs = (typeof tx.timestamp === 'number') ? tx.timestamp : new Date(tx.timestamp).getTime();
        if (!Number.isFinite(__tsMs)) return;
        const __age = Date.now() - __tsMs;
        if (__age > REMOTE_NOTIFY_FRESH_MS || __age < -REMOTE_NOTIFY_FRESH_MS) return; // 含远端时钟超前容差
        if (__remoteNotifyTxIds.has(tx.id)) return;
        __remoteNotifyTxIds.add(tx.id);
        if (__remoteNotifyTxIds.size > 500) __remoteNotifyTxIds.clear();
        const __sign = tx.type === 'spend' ? '-' : '+';
        const __amt = __sign + formatTime(Math.abs(Math.round(tx.amount || 0)));
        const __nameSeg = tx.taskName ? ` · ${tx.taskName}` : '';
        const __timeStr = (typeof formatRecordTimeHM === 'function') ? formatRecordTimeHM(tx) : '—:—';
        if (typeof showNotification === 'function') {
            showNotification(`✅ 另一端完成${__nameSeg}`, `${__timeStr} · ${__amt}`, 'system');
        }
    } catch (e) {
        console.warn('[跨设备通知] 失败（不影响同步）:', e);
    }
}

// ========== [v9.38.3] tb_running 云端对账（跨设备"结束任务"删除传播兜底） ==========
// 背景（v9.38.2 遗留缺口，实测现象："平板端结束十几分钟的任务，手机端 30 分钟仍在跑，重启才消失"）：
//   tb_running 的跨设备删除只有两条传播路径，且都可能失效：
//     ① watch remove 事件 —— 依赖 DAL.runningCache（taskId→docId）反查 taskId。本机开始任务时
//        watch add 事件带 clientId=本机被 continue 拦截 → runningCache 无映射 → 反查失败 → 残留。
//        （v9.38.3 已修：add/update 事件无条件登记映射，见 Running watch onChange）
//     ② fetchRunningDelta 增量 —— 按 _updateTime 查"仍存在"的文档；云端 stopTask 是**硬删除**，
//        被删文档永远查不到 → 该路径**在原理上无法传播删除**（mergeRunningDelta 里的 _isDeleted
//        分支是软删除时代的遗留，现已无生产者）。
//   叠加：6 小时全量对账在"存在进行中任务"时被无限推迟（见 reconcileCloudAfterWatch 上游逻辑），
//        于是幽灵任务只能靠用户杀进程重载（loadAll → loadRunningTasks 全量）才消失。
// 本对账提供第三条路径：主动拉云端 running 全量，本地有、云端无 → 判定已被其他设备结束。
//
// ⚠️ 安全护栏（缺一不可，否则会误删本机正在运行的任务）：
//   1. 未登录 / 离线 → 返回
//   2. 云端查询失败 → 返回（**绝不能把"查询失败"当成"云端为空"**）
//   3. 失败队列里有 startTask 积压 → 返回（云端可能尚未写入）
//   4. 任务 startTime 距今 < RUNNING_RECONCILE_GRACE_MS → 跳过（刚点开始，云端写入有延迟）
//   5. stopTask / cancelTask 静默期内 → 跳过
//   6. 节流：RUNNING_RECONCILE_MIN_INTERVAL_MS 内最多执行一次
const RUNNING_RECONCILE_GRACE_MS = 60000;        // 本机新建任务宽限期
const RUNNING_RECONCILE_MIN_INTERVAL_MS = 60000; // 对账节流间隔
let __runningReconcileAt = 0;
let __runningReconcilePromise = null;

function __scheduleRunningReconcile(reason = 'manual') {
    if (__runningReconcilePromise) return __runningReconcilePromise;
    if (Date.now() - __runningReconcileAt < RUNNING_RECONCILE_MIN_INTERVAL_MS) return Promise.resolve(false);
    __runningReconcilePromise = __reconcileRunningFromCloud(reason)
        .catch(e => { console.warn('[v9.38.3 running 对账] 异常:', e?.message || e); return false; })
        .finally(() => { __runningReconcilePromise = null; });
    return __runningReconcilePromise;
}

async function __reconcileRunningFromCloud(reason = 'manual') {
    if (typeof isLoggedIn === 'function' && !isLoggedIn()) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (typeof runningTasks === 'undefined' || !runningTasks || typeof DAL === 'undefined') return false;
    if (runningTasks.size === 0) return false; // 本地无运行任务，无需对账

    // 护栏 3：本机还有"开始任务"未落云端时，云端快照不可信
    //   3a) 失败队列中仍有 startTask
    if (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler.getFailedMutations) {
        const failed = MutationFailureHandler.getFailedMutations() || [];
        if (failed.some(f => f && f.action === 'startTask')) {
            console.warn('[v9.38.3 running 对账] 存在未落云端的 startTask（失败队列），跳过本次对账');
            return false;
        }
    }
    //   3b) 待执行队列中仍有 startTask（云函数在途，云端可能尚未写入）
    if (typeof mutationQueue !== 'undefined' && Array.isArray(mutationQueue)
        && mutationQueue.some(m => m && m.action === 'startTask')) {
        console.warn('[v9.38.3 running 对账] 存在待执行的 startTask（在途），跳过本次对账');
        return false;
    }

    __runningReconcileAt = Date.now(); // 无论成败都计时，避免失败时高频重试

    // 护栏 2：直接查云端（不复用 loadRunningTasks —— 它查询失败时返回空 Map，语义歧义）
    let cloudTaskIds;
    try {
        const res = await db.collection(TABLES.RUNNING).get();
        cloudTaskIds = new Set((res.data || []).map(d => d.taskId).filter(Boolean));
    } catch (e) {
        console.warn('[v9.38.3 running 对账] 云端查询失败，跳过（不删除）:', e?.message || e);
        return false;
    }

    const now = Date.now();
    let changed = false;
    for (const [taskId, localData] of Array.from(runningTasks.entries())) {
        if (cloudTaskIds.has(taskId)) continue;
        // 护栏 4：刚启动的任务给云端写入留时间
        const st = Number(localData && localData.startTime);
        if (Number.isFinite(st) && st > 0 && now - st < RUNNING_RECONCILE_GRACE_MS) {
            console.log(`[v9.38.3 running 对账] 跳过宽限期内任务: ${taskId}`);
            continue;
        }
        // 护栏 5：本机刚结束/取消的静默期（防御性保留）
        if (typeof __stopTaskSilenceUntil !== 'undefined' && __stopTaskSilenceUntil.has(taskId)
            && now < __stopTaskSilenceUntil.get(taskId)) {
            console.log(`[v9.38.3 running 对账] 跳过静默期任务: ${taskId}`);
            continue;
        }
        runningTasks.delete(taskId);
        if (DAL.runningCache) DAL.runningCache.delete(taskId);
        changed = true;
        console.log(`✅ [v9.38.3 running 对账] 云端已无该运行任务，本地清除: ${taskId} (reason=${reason})`);
    }

    if (changed) {
        if (typeof saveLocalCache === 'function') saveLocalCache();
        if (typeof updateAllUI === 'function') updateAllUI();
    }
    return changed;
}

// [v9.34.2] activeSync 智能跳过：watch 全 healthy 时的最后一次强制拉取时间
let __syncLastForcedPullAt = 0;
const ACTIVE_SYNC_FORCE_PULL_INTERVAL_MS = 5 * 60 * 1000; // 5 分钟兜底强制拉取（防 WebSocket 半死假健康）

// ========== [v9.37.2] 已移除：v9.34.2「分阶段冷启动 / 交易全量门控」 ==========
// 移除原因（实测驱动，不再靠假设）：
//   1) 冷启动慢的根因不是数据量：13.1s 中 10.44s 是 unsubscribeAll 的固定空转（本版已修）
//   2) 交易加载改为并行分页 + 严格完整性校验（本版），全量耗时压到 ~1/3
//   3) 中间态会制造"部分数据窗口"：窗口内的结算 / 删除级联 / AI 画像 / 双击打卡
//      都有误算误写回风险（数据完整性优先）
// 现策略：加载页一直等到「全量数据 + 实时就绪」再放行交互 —— 单一事实状态，无窗口、无门控。

/**
 * [v9.37.3] 让出主线程（0ms 定时器）
 *
 * ⚠️ 实测结论：**不要在启动期用它切分渲染相关的长任务**（保留仅供将来非渲染场景复用）。
 * 背景：加载页的秒数由 setInterval 驱动，主线程被长同步任务占住时会"数字卡住 → 结束后跳变"，
 *   直觉做法是在长任务之间 await 一次把它切碎。但本项目主题大量使用 CSS 变量
 *   （`--glass-*` / `--cat-rgb` / accent 等）与 47+ 处 `backdrop-filter`，
 *   每次让出都会触发一轮**全局样式重算/布局**，切块 = 多次布局。
 * 实测（真机 6379 条交易，同一设备连续对比）：
 *   - 未切块：长任务 330ms + 189ms，T14→首帧绘制 346ms，HTML→实时就绪 3795ms
 *   - 切块后：长任务 214/451/593ms，T14→首帧绘制 892ms，HTML→实时就绪 4368ms（更差）
 * 故启动期改为"减少工作量 + 让反馈不依赖主线程（合成层进度条）"，见 index.html 的加载页。
 */
function __yieldToUI() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

// [v9.34.2] 交易文档→tx 对象转换（从 loadAllTransactions 抽取，后台续载复用同一口径）
// 字段规则与 v9.23.0 安全投影一致：data 缺失时顶层字段兜底
// [v9.38.1] 语义字段已随数据持久化（data 快照与顶层都有），
// 不再需要"顶层 → data"的逐项补齐（v9.38.0 的双向兜底已移除），保持单向：data 优先、顶层兜底。
function __normalizeTxDoc(doc) {
    const tx = doc.data || {
        id: doc.txId,
        taskId: doc.taskId,
        taskName: doc.taskName,
        category: doc.category,
        amount: doc.amount,
        type: doc.type,
        timestamp: doc.timestamp,
        description: doc.description,
        isStreakAdvancement: doc.isStreakAdvancement,
        isSystem: doc.isSystem,
        sleepData: doc.sleepData,
        napData: doc.napData,
        // [v9.23.0] 灾难后补齐：流程控制字段即使 data 缺失也能从顶层读取
        balanceAdjust: doc.balanceAdjust,
        clientId: doc.clientId,
        isBackdate: doc.isBackdate,
        pauseHistory: doc.pauseHistory,
        _needsCloudUpdate: doc._needsCloudUpdate,
        // [v9.38.0] 语义字段（顶层）同样兜底
        occurredAt: doc.occurredAt,
        createdAt: doc.createdAt,
        entryMode: doc.entryMode,
        timeSource: doc.timeSource,
        timePrecision: doc.timePrecision,
        businessDate: doc.businessDate,
        durationSource: doc.durationSource,
        taskType: doc.taskType,
        quantitySeconds: doc.quantitySeconds,
        balanceAfter: doc.balanceAfter,
        // [v9.45.0] 时限字段（老记录顶层同样兜底）
        onTime: doc.onTime,
        deadlineSnapshot: doc.deadlineSnapshot,
        paidBase: doc.paidBase,
        paidHabit: doc.paidHabit
    };

    // [v9.38.1] 已移除逐项补齐循环：语义字段已持久化，data 与顶层内容一致

    // [v7.14.0] 修复：确保 sleepData 时间戳是数字（云端可能存储为字符串）
    if (tx.sleepData) {
        if (tx.sleepData.startTime !== undefined) {
            tx.sleepData.startTime = Number(tx.sleepData.startTime);
        }
        if (tx.sleepData.wakeTime !== undefined) {
            tx.sleepData.wakeTime = Number(tx.sleepData.wakeTime);
        }
        if (tx.sleepData.durationMinutes !== undefined) {
            tx.sleepData.durationMinutes = Number(tx.sleepData.durationMinutes);
        }
    }
    if (tx.napData) {
        if (tx.napData.startTime !== undefined) {
            tx.napData.startTime = Number(tx.napData.startTime);
        }
        if (tx.napData.endTime !== undefined) {
            tx.napData.endTime = Number(tx.napData.endTime);
        }
    }
    // [v9.45.0] 时限字段归一化：老记录没有这些字段 → onTime=null（不进统计分母、不显示徽标、
    // 行为与升级前完全一致）。只做读取侧默认值，不写回云端、不改变原记录。
    if (tx.onTime === undefined) tx.onTime = null;
    if (tx.deadlineSnapshot === undefined) tx.deadlineSnapshot = null;
    if (tx.paidBase === undefined) tx.paidBase = null;
    if (tx.paidHabit === undefined) tx.paidHabit = null;
    // [v7.16.0] 向后兼容：将旧 napData 记录规范化为 sleepData 格式
    if (tx.napData && !tx.sleepData) {
        tx.sleepData = {
            startTime: tx.napData.startTime,
            wakeTime: tx.napData.endTime,
            durationMinutes: tx.napData.durationMinutes || tx.napData.duration,
            sleepType: 'nap',
            _migratedFromNapData: true
        };
    }
    return tx;
}

// [v9.13.0 诊断] 全局调用计数器：用于追踪 loadAll/subscribeAll/unsubscribeAll 调用频次
let __loadAllCallSeq = 0;
let __subscribeAllCallSeq = 0;
let __unsubscribeAllCallSeq = 0;
let __reconcileCallSeq = 0;
// [v9.12.3] subscribeAll 互斥锁：防止并发重建 watch 导致 watch 泄漏
let __subscribeAllLock = false;
// [v9.12.3] Watch 健康状态机：unknown / healthy / degraded / rebuilding / disconnected
const WATCH_HEALTH = {
    UNKNOWN: 'unknown',
    HEALTHY: 'healthy',
    DEGRADED: 'degraded',
    REBUILDING: 'rebuilding',
    DISCONNECTED: 'disconnected'
};
let __watchHealthState = WATCH_HEALTH.UNKNOWN;
function __setWatchHealth(state) {
    if (__watchHealthState === state) return;
    __watchHealthState = state;
    console.log(`[WatchHealth] 状态迁移 → ${state}`);
}

// [v9.2.1] 抽取公共：消除 3 处重复（activeSync / loadAll / incremental）
// 参数：
//   saveTaskFn: 保存任务的函数（DAL.saveTask 或 this.saveTask）
//   options: { skipStoredZero, logSuffix }
function __fixCompletionCount(saveTaskFn, options = {}) {
    const { skipStoredZero = false, logSuffix = '' } = options;
    const promises = [];
    tasks.forEach(task => {
        const txCount = transactions.filter(t => t.taskId === task.id).length;
        const stored = task.completionCount || 0;
        if (txCount === stored) return;
        if (skipStoredZero && stored === 0) return;
        const label = logSuffix ? `[completionCount 修复${logSuffix}]` : '[completionCount 修复]';
        console.log(`${label} taskId=${task.id}, 交易数=${txCount}, 存储=${stored} → 修正为${txCount}`);
        task.completionCount = txCount;
        promises.push(
            saveTaskFn(task).catch(e => console.error(`${label} 写回云端失败: taskId=${task.id}`, e?.message || e))
        );
    });
    if (promises.length > 0) {
        Promise.all(promises).then(() =>
            console.log(`[completionCount 修复${logSuffix}] 写回 ${promises.length} 个任务到云端`)
        );
    }
    return promises;
}

// [v9.10.0] 网络状态监听：offline→online 时立即触发增量同步
// [v9.12.3] 增加 10 秒防抖：WebSocket 重连会导致 connection.change 抖动，避免重复触发增量同步
let __networkStateListenerActive = false;
let __lastNetworkRecoveryAt = 0;
const NETWORK_RECOVERY_COOLDOWN = 10000;
function __startNetworkStateDetection() {
    if (__networkStateListenerActive) return;
    __networkStateListenerActive = true;
    const tryReconcile = (eventSource) => {
        const now = Date.now();
        if (now - __lastNetworkRecoveryAt < NETWORK_RECOVERY_COOLDOWN) {
            console.log(`[v9.12.3] ${eventSource} 网络恢复事件防抖中，跳过`);
            return;
        }
        __lastNetworkRecoveryAt = now;
        if (typeof reconcileCloudAfterWatch === 'function') {
            console.log(`[v9.12.3] ${eventSource} 网络恢复，触发增量同步`);
            reconcileCloudAfterWatch('network-recovery').catch(e =>
                console.warn(`[v9.12.3] ${eventSource} 网络恢复同步失败:`, e?.message)
            );
        }
    };
    // navigator.connection.onchange 在 Chrome 88+ / Edge 88+ 支持
    if (navigator.connection && typeof navigator.connection.onchange !== 'undefined') {
        navigator.connection.addEventListener('change', () => {
            if (navigator.onLine) {
                tryReconcile('connection.change');
            }
        });
        console.log('[v9.10.0] 网络状态监听已启动');
    }
    // 兜底：window.online/offline 事件（全平台支持）
    window.addEventListener('online', () => {
        tryReconcile('window.online');
    });
}

// [v9.10.0] 前台活跃度感知：已删除独立 5s 间隔（v9.10.1 合并到看门狗 tick 中）
// 看门狗 startWatchHeartbeatWatchdog 内的 check() 已集成活跃度判断

// [v9.10.0] SW 消息监听：处理来自 Service Worker 的 Background Sync 通知
function __startSWMessageListener() {
    if (navigator.serviceWorker) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            if (event.data && event.data.type === 'SW_SYNC_MUTATIONS') {
                console.log('[v9.10.0] SW 触发后台同步，刷新 mutation 队列');
                if (typeof flushMutationQueue === 'function') {
                    flushMutationQueue().catch(e =>
                        console.warn('[v9.10.0] SW 触发 flushMutationQueue 失败:', e?.message)
                    );
                }
                if (typeof reconcileCloudAfterWatch === 'function') {
                    reconcileCloudAfterWatch('sw-sync').catch(e =>
                        console.warn('[v9.10.0] SW 触发 reconcileCloudAfterWatch 失败:', e?.message)
                    );
                }
            }
        });
        console.log('[v9.10.0] SW 消息监听已启动');
    }
}

function startActiveSync() {
    if (activeSyncTimer) {
        clearTimeout(activeSyncTimer);
        activeSyncTimer = null;
    }
    // [v7.34.0] 启动独立心跳守护（不依赖 activeSync 的 setInterval）
    startWatchHeartbeatWatchdog();
    // [v7.34.0] 启动数据差异检测
    startDataDiffDetection();
    // [v7.36.4] 启动定期健康检查
    startHealthCheck();
    // [v7.37.0] 启动习惯连胜健康检查
    startHabitHealthCheck();
    // [v9.10.0] 启动网络状态监听
    __startNetworkStateDetection();
    // [v9.10.0] 启动 SW 消息监听
    __startSWMessageListener();
    
    // [v9.7.3] setInterval → 递归 setTimeout，消除并发 tick 风险
    function __activeSyncTick() {
        if (!isLoggedIn() || activeSyncInFlight) return;
        activeSyncInFlight = true;

        // [v9.12.3] 移除周期性 __fixCompletionCount：4000+ 交易下每 tick 为 O(N×M) 热点
        // completionCount 修复改为事件驱动：本地写入/增量同步/loadAll 时按需修复

        // [v9.0.0] 刷新离线变更队列
        flushMutationQueue();

        // [v9.34.2] 智能跳过：watch 全 healthy + 失败队列为空时，增量拉取由 Watch 推送承担，
        // 跳过本轮 reconcile 的 fetchDelta（云函数调用）+ fetchRunningDelta（DB 查询）；
        // 每 5 分钟强制拉取一次兜底，防止 WebSocket 半死状态（心跳 20s 才能察觉）下的假健康。
        const __allWatchHealthy = ['task', 'transaction', 'running', 'profile', 'daily']
            .every(k => watchRegistered[k] && watchConnected[k]);
        const __failedQueueEmpty = (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler.getFailedMutations)
            ? MutationFailureHandler.getFailedMutations().length === 0
            : true;
        if (__allWatchHealthy && __failedQueueEmpty &&
            (Date.now() - __syncLastForcedPullAt) < ACTIVE_SYNC_FORCE_PULL_INTERVAL_MS) {
            console.log('⏭️ [v9.34.2] [主动同步] watch 全健康且无失败积压，跳过本轮增量拉取（5 分钟兜底窗口内）');
            activeSyncInFlight = false;
            activeSyncTimer = setTimeout(__activeSyncTick, ACTIVE_SYNC_INTERVAL_MS);
            return;
        }
        __syncLastForcedPullAt = Date.now();

        // [v7.34.1] 心跳检测已移至独立 watchdog 定时器（监测模式，不重建）

        // [v9.11.0] 移除 hasDisconnectedWatcher 检测分支——恢复统一由 __onAndroidForeground 入口
        // 旧分支会调 checkAndRebuildWatchers(true) 触发全量 loadAll，与前台恢复流程竞态
        // activeSync 只负责定期 flushMutationQueue + 轻量补偿同步

        // 定期补偿同步（轻量，仅走增量同步）
        console.log('🔄 [主动同步] 执行定期补偿同步');
        reconcileCloudAfterWatch('active-sync').finally(() => {
            activeSyncInFlight = false;
            activeSyncTimer = setTimeout(__activeSyncTick, ACTIVE_SYNC_INTERVAL_MS);
        });
    }
    
    __activeSyncTick();
    console.log('✅ [主动同步] 已启动，间隔 30 秒');
}

function stopActiveSync() {
    if (activeSyncTimer) {
        clearTimeout(activeSyncTimer);
        activeSyncTimer = null;
        console.log('⏹️ [主动同步] 已停止');
    }
    activeSyncInFlight = false;
    // [v7.34.0] 同时停止独立心跳守护
    stopWatchHeartbeatWatchdog();
    // [v7.36.4] 同时停止数据差异检测
    stopDataDiffDetection();
    // [v7.36.4] 同时停止健康检查
    stopHealthCheck();
    // [v7.37.0] 同时停止习惯健康检查
    stopHabitHealthCheck();
}

// ========== v7.37.0 交易索引系统 ==========
/**
 * 构建任务维度的交易索引 Map<taskId, Transaction[]>
 * 用于O(1)查找替代O(n)过滤，大幅提升rebuildHabitStreak性能
 */
function buildTransactionIndex() {
    transactionIndex.clear();
    // [v9.37.3] 顺带在同一遍循环里预热 _ts：原先"索引一遍 + ensureAllTs 一遍"要扫两份 6300+ 条，
    //   弱机上双倍成本；合并成单遍后总成本减半（_ts 仍是懒计算的安全派生字段）
    for (const tx of transactions) {
        if (!tx._ts) tx._ts = new Date(tx.timestamp).getTime();
        if (!tx.taskId) continue;
        if (!transactionIndex.has(tx.taskId)) {
            transactionIndex.set(tx.taskId, []);
        }
        transactionIndex.get(tx.taskId).push(tx);
    }
    console.log(`[TransactionIndex] Built index for ${transactionIndex.size} tasks with ${transactions.length} total transactions`);
}

/**
 * 向索引中添加单条交易
 */
function addToTransactionIndex(tx) {
    if (!tx.taskId) return;
    if (!transactionIndex.has(tx.taskId)) {
        transactionIndex.set(tx.taskId, []);
    }
    const taskTxs = transactionIndex.get(tx.taskId);
    // 防止重复添加（基于clientId+timestamp）
    const exists = taskTxs.some(t => t.clientId === tx.clientId && t.timestamp === tx.timestamp);
    if (!exists) {
        taskTxs.push(tx);
    }
}

/**
 * 从索引中移除交易
 */
function removeFromTransactionIndex(taskId, clientId, timestamp) {
    if (!taskId || !transactionIndex.has(taskId)) return;
    const taskTxs = transactionIndex.get(taskId);
    const idx = taskTxs.findIndex(t => t.clientId === clientId && t.timestamp === timestamp);
    if (idx !== -1) {
        taskTxs.splice(idx, 1);
        // 清理空数组
        if (taskTxs.length === 0) {
            transactionIndex.delete(taskId);
        }
    }
}

// --- 多表 DAL 核心 ---

// [v9.22.S-DEBUG] 启动画像输出函数：一次性打印所有里程碑耗时
// 设计：相对 T0 (index.html parse 开始) 的累计毫秒，揭示真实瓶颈
// 输出 3 段：原始时间戳 / 累计耗时表 / 阶段耗时表（差分）
function __dumpBootProfile() {
    try {
        const p = window.__bootProfile || {};
        const labels = {
            t0_htmlParse: 'T0:HTML parse start',
            t1_domReady: 'T1:DOMContentLoaded',
            t2_windowLoad: 'T2:window.load (all scripts done)',
            t3_cloudbaseReady: 'T3:CloudBase SDK ready',
            t4_loginReady: 'T4:login ready (token ok / relogin done)',
            t5_dalInit: 'T5:DAL.init entry',
            t6_uidReady: 'T6:getCurrentUid done (SDK ready)',
            t7_tasksStart: 'T7:loadAllTasks start',
            t8_tasksEnd: 'T8:loadAllTasks end',
            t9_txStart: 'T9:loadAllTransactions start',
            t10_txEnd: 'T10:loadAllTransactions end',
            t11a_runningStart: 'T11a:loadRunningTasks start',
            t11b_dailyStart: 'T11b:loadDailyChanges start',
            t11c_profileStart: 'T11c:loadProfile start',
            t12_loadAllEnd: 'T12:loadAll end (Promise.all)',
            t13_dataLoadedFlag: 'T13:__dataLoaded=true',
            t14_uiUpdated: 'T14:updateAllUI done (DOM visible)',
            t15_subscribeDone: 'T15:subscribeAll done (real-time ready)'
        };
        // [v9.23.0] Android 侧锚点，[v9.37.2] 语义修正为 "MainActivity.onCreate → 页面导航开始"
        // （原 post() 注入时机错误导致该值恒为 undefined，本版改由 onPageStarted 注入）
        let androidBootMs = null;
        if (typeof window.__androidBootMs === 'number') {
            androidBootMs = window.__androidBootMs;
        }
        const orderedKeys = Object.keys(labels).filter(k => typeof p[k] === 'number');
        const t0 = p.t0_htmlParse || 0;
        // 段 1：原始 + 累计耗时
        const cumTable = orderedKeys.map(k => `${labels[k].padEnd(45)} t=${p[k].toFixed(1).padStart(7)}ms  Δ=${(p[k] - t0).toFixed(1).padStart(7)}ms`).join('\n');
        // 段 2：阶段差分（关键指标）
        const seg = (a, b) => (typeof p[a] === 'number' && typeof p[b] === 'number') ? (p[b] - p[a]).toFixed(1) + 'ms' : 'n/a';
        const segTable = [
            `Android onCreate→nav start  : ${androidBootMs !== null ? androidBootMs.toFixed(1) + 'ms  [WebView init+loadUrl]' : 'n/a'}`,
            `Android → first paint       : ${(typeof window.__androidCommitMs === 'number') ? window.__androidCommitMs.toFixed(0) + 'ms  [onPageCommitVisible]' : 'n/a'}`,
            `HTML parse                  : ${seg('t0_htmlParse', 't1_domReady')}`,
            `Scripts load (after DOM)    : ${seg('t1_domReady', 't2_windowLoad')}`,
            `SDK ready (T2→T3)           : ${seg('t2_windowLoad', 't3_cloudbaseReady')}`,
            `login ready (T3→T4)         : ${seg('t3_cloudbaseReady', 't4_loginReady')}  (path=${p.t4_path || 'n/a'})`,
            `JS startup → DAL.init       : ${seg('t2_windowLoad', 't5_dalInit')}`,
            `SDK getCurrentUid           : ${seg('t5_dalInit', 't6_uidReady')}  (hasUid=${p.t6_hasUid})`,
            `loadAllTasks (full)         : ${seg('t7_tasksStart', 't8_tasksEnd')}  (pages=${p.tasksPages || 0}, docs=${p.tasksDocs || 0})`,
            `loadAllTransactions (full)  : ${seg('t9_txStart', 't10_txEnd')}  (pages=${p.txPages || 0}, docs=${p.txDocs || 0})`,
            `5-query Promise.all         : ${seg('t5_dalInit', 't12_loadAllEnd')}`,
            `loadAll → UI visible        : ${seg('t12_loadAllEnd', 't14_uiUpdated')}`,
            `UI visible → real-time ready: ${seg('t14_uiUpdated', 't15_subscribeDone')}`,
            `TOTAL boot (onCreate→UI)    : ${androidBootMs !== null ? (androidBootMs + (p.t14_uiUpdated || 0)).toFixed(1) + 'ms  [真实首屏可交互]' : 'n/a'}`,
            `TOTAL boot (onCreate→RT)    : ${androidBootMs !== null ? (androidBootMs + (p.t15_subscribeDone || 0)).toFixed(1) + 'ms  [冷启动全链路]' : 'n/a'}`,
            `TOTAL boot (HTML→real-time) : ${seg('t0_htmlParse', 't15_subscribeDone')}`,
            `TOTAL boot (HTML→UI visible): ${seg('t0_htmlParse', 't14_uiUpdated')}`
        ];
        // [v9.37.2-S-DEBUG] 交易分页明细：区分"串行 RTT 累计"与"单页传输量"两种瓶颈
        if (Array.isArray(p.txPageTimes) && p.txPageTimes.length > 0) {
            segTable.push('--- 交易分页明细 ---');
            p.txPageTimes.forEach(t => segTable.push(`  page ${t.page}: ${t.qMs.toFixed(0)}ms / ${t.docs} docs`));
        }
        const segTableText = segTable.join('\n');
        const warmTag = p.isWarm ? '🔥 热启动 (sessionStorage 有上次会话)' : '❄️  冷启动 (全新会话)';
        console.log(
            `\n========== [v9.22.S-DEBUG] 启动画像 (${warmTag}) ==========\n` +
            `--- 阶段耗时（差分） ---\n${segTableText}\n` +
            `--- 累计时间戳（相对 T0） ---\n${cumTable}\n` +
            `================================================\n`
        );
    } catch(e) {
        console.warn('[v9.22.S-DEBUG] __dumpBootProfile failed:', e?.message);
    }
}

// [v9.44.0] 字段缺失守护：扫描四类任务的必备字段
//   - reward → fixedTime
//   - instant_redeem → consumeTime
//   - continuous + 设置目标 → goal.value / goal.bonus
// 返回报告对象：{ totalMissing, details: [{taskId, name, type, missing}] }
function auditTaskFields(taskList) {
    const requiredByType = {
        reward: ['fixedTime'],
        instant_redeem: ['consumeTime']
    };
    const details = [];
    for (const task of (taskList || [])) {
        if (task.type === 'continuous' && task.goal) {
            const g = task.goal;
            const goalOk = typeof g.value === 'number' && !isNaN(g.value) && g.value > 0
                && typeof g.bonus === 'number' && !isNaN(g.bonus) && g.bonus >= 0;
            if (!goalOk) {
                details.push({ taskId: task.id, name: task.name, type: task.type, missing: ['goal'] });
            }
        }
        const required = requiredByType[task.type];
        if (!required) continue;
        const missing = required.filter(field => {
            const v = task[field];
            return !(typeof v === 'number' && !isNaN(v) && v >= 0);
        });
        if (missing.length > 0) {
            details.push({
                taskId: task.id,
                name: task.name,
                type: task.type,
                missing: missing
            });
        }
    }
    return { totalMissing: details.length, details: details };
}

// ========== [v9.37.2] Profile「_.set() 命令包装体」解包与自愈 ==========
// 背景（生产事故级，用户反馈："手机开启睡眠，平板无法结束，因为平板根本没进入睡眠状态"）：
//   客户端曾用 `_.set(x)` 包装 DAL.saveProfile 的取值。`_.set()` 返回的是 SDK 命令对象，
//   经 callMutation → app.callFunction 的 JSON 序列化后变成
//   {fieldName:{}, operands:[x], operator:'set'}，云函数 saveProfile 见是普通对象再包一层，
//   最终**把命令包装体当成"值"存进了云端**（已用 MCP 直读 tb_profile 核实）。
//   读取端拿到包装体后 .lastUpdated / .enabled / .deviceName 等一律 undefined：
//   - applySleepStateFromCloud: cloudUpdated = undefined||0 = 0，门控 `0 > localUpdated` 恒 false
//     → 静默 return false，跨设备睡眠状态**永久不同步**（无任何日志/提示）
//   - applySleepSettingsFromCloud: 同上 → 跨设备睡眠配置不同步
//   - collectAutoDetectRawRecords / app-auth 设备名恢复: deviceSpecificData[dev].xxx 取不到
// 同款坑 v9.0.8 修过（categoryColors/collapsedCategories），当时只在读取端打了补丁、
//   未清理生产者，故本次补齐三管齐下：
//   ① 生产者：所有调用点去掉 `_.set()`，直接传普通对象（云函数本就负责包一层）
//   ② 读取端：统一解包（本函数），历史脏数据立刻可用
//   ③ 自愈：v9.37.3 启动自愈已完成使命（云端 0 处残留），v9.38.1 起该层已移除
function __unwrapProfileField(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    // 命令包装体特征：{ operator:'set', operands:[真实值], fieldName:{} }
    if (v.operator === 'set' && Array.isArray(v.operands) && v.operands.length > 0) {
        return v.operands[0];
    }
    return v;
}

// [v9.38.1] 已删除 __unwrapProfileData / __isDeviceKeyedField（读取端整文档解包）：
// 云端 profile 已确认无 `_.set()` 包装体残留，读取端不再需要解包。

// [v9.38.1] 一次性语义字段迁移已于本版执行完毕（云端 + 本地 6,436 条全部写入），
// 迁移例程已随本版移除；语义字段从此**随数据持久化**，由写入端 addTransaction() 统一注入。

// [v9.38.1] 已删除 __healProfileWrappers / __profileHealedPaths：
// v9.37.3 的启动自愈已把云端 `_.set()` 包装体全部展开重写完毕（本次迁移前 MCP 直读核实：0 处残留），
// 且生产者（11 处调用点）早已改为传普通对象 → 自愈层成为纯空转，予以移除。
// 保留的最小护栏：`DAL.saveProfile` 内仍会兜底解包一次（见 DAL.saveProfile），防止同类写法复发。

const DAL = {
    // ========== 初始化 ==========
    async init() {
        // [v9.22.S-DEBUG] T5: DAL.init 入口
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t5_dalInit = performance.now();
            if (window.__bootStage) window.__bootStage('正在读取全部记录…', 0.45);
        } catch(e) {}
        console.log('[DAL.init] Starting...');

        // 确保有登录状态
        const currentUid = await this.getCurrentUid();
        // [v9.22.S-DEBUG] T6: getCurrentUid 完成（SDK 就绪）
        try {
            window.__bootProfile.t6_uidReady = performance.now();
            window.__bootProfile.t6_hasUid = !!currentUid;
        } catch(e) {}
        console.log('[DAL.init] Current UID:', currentUid);

        if (!currentUid) {
            console.log('[DAL.init] No user ID, returning false');
            return false;
        }

        // [v9.2.3] 改为"非阻塞探测"：checkProfileExists 增加 2 次重试（指数退避 200/600ms）
        // 根因：冷启动时 CloudBase SDK 首次握手尚未就绪，单次查询可能因 WebSocket 异常而失败
        // 旧行为：catch 静默 return false → 上游误判"无数据"→ 跳过 loadAll → 用户看到"已登录+已同步"但无数据
        // 新行为：3 次重试（首次 0ms，第 2/3 次 200/600ms 退避），仍失败时再降级到 hasAnyData 兜底
        let profileExists = false;
        const profileRetryDelays = [0, 200, 600];
        for (let attempt = 0; attempt < profileRetryDelays.length; attempt++) {
            if (profileRetryDelays[attempt] > 0) {
                await new Promise(r => setTimeout(r, profileRetryDelays[attempt]));
            }
            try {
                profileExists = await this.checkProfileExists();
                if (profileExists) break; // 找到就提前返回
            } catch (probeErr) {
                console.warn(`[DAL.init] checkProfileExists 第 ${attempt + 1} 次失败:`, probeErr.message);
            }
        }
        console.log('[DAL.init] Profile exists (after retry):', profileExists);

        // [v9.2.3] Profile 不存在时，检测其他表是否有数据（数据孤儿兜底）
        if (!profileExists) {
            console.log('[DAL.init] Profile 不存在，检查其他表是否有数据...');
            try {
                // 检查是否有任务数据
                const taskCheck = await db.collection(TABLES.TASK).limit(1).get();
                const hasTaskData = taskCheck.data && taskCheck.data.length > 0;

                // 检查是否有交易数据
                const txCheck = await db.collection(TABLES.TRANSACTION).limit(1).get();
                const hasTxData = txCheck.data && txCheck.data.length > 0;

                console.log('[DAL.init] 数据检查: tasks=', hasTaskData, ', transactions=', hasTxData);

                if (hasTaskData || hasTxData) {
                    console.warn('[DAL.init] ⚠️ 检测到数据孤儿：有任务/交易但无 Profile，正在自动重建...');

                    // 自动创建 Profile
                    const newProfileId = await this.createEmptyProfile();
                    console.log('[DAL.init] ✅ Profile 自动重建成功，ID:', newProfileId);
                    return true; // 现在有 Profile 了
                }
            } catch (repairErr) {
                console.error('[DAL.init] 数据孤儿检测失败:', repairErr);
            }
        }

        return profileExists;
    },
    
    // ========== 检查 Profile 是否存在 ==========
    // [v7.9.2] tb_profile 使用预置规则"读取和修改本人数据"，不需要手动 where
    async checkProfileExists() {
        try {
            const currentUid = await this.getCurrentUid();
            console.log('[DAL.checkProfileExists] Current UID:', currentUid);
            
            if (!currentUid) {
                console.log('[DAL.checkProfileExists] No UID');
                return false;
            }
            
            // [v7.9.2] 预置规则会自动过滤，只需要直接查询
            const res = await db.collection(TABLES.PROFILE)
                .limit(1)
                .get();
            
            console.log('[DAL.checkProfileExists] Found', res.data?.length, 'profiles');
            return res.data && res.data.length > 0;
        } catch (e) {
            console.error('[DAL.checkProfileExists] Error:', e.message, e.code);
            return false;
        }
    },
    
    // ========== 创建空 Profile ==========
    // [v7.9.2] tb_profile 使用预置规则，CloudBase 会自动添加 _openid
    async createEmptyProfile() {
        const currentUid = await this.getCurrentUid();
        if (!currentUid) throw new Error('未登录');

        // 预置规则下不需要手动设置 _openid，CloudBase 会自动添加
        const res = await db.collection(TABLES.PROFILE).add({
            multiTableVersion: MULTI_TABLE_VERSION,
            settings: {},
            reportState: {},
            categoryColors: [],
            collapsedCategories: [],
            cachedBalance: 0,
            // [v9.17.11-fix] 新用户 profile 必须携带 balanceMode，避免后续首次开启时云端字段缺失
            balanceMode: { enabled: false, enabledAt: null },
            createdAt: db.serverDate()
        });
        
        console.log('[DAL.createEmptyProfile] Created profile ID:', res.id);
        return res.id;
    },
    
    // ========== 从备份导入数据 (CloudBase 版) ==========
    async importFromBackup(data) {
        console.log('[DAL.importFromBackup] Starting import...');
        // [v9.34.2] 会话号递增：使进行中的分阶段后台续载立即失效（防旧页污染导入数据）
        this.__loadAllSession = (this.__loadAllSession || 0) + 1;
        
        // [v7.37.1-fix] 启用导入模式：暂停Watch增量更新，避免余额重复计算
        isImportMode = true;
        console.log('🛡️ [DAL.importFromBackup] 已启用导入模式，Watch增量更新已暂停');
        
        // 获取当前用户 UID
        const currentUid = await this.getCurrentUid();
        console.log('[DAL.importFromBackup] Current UID:', currentUid);
            
            if (!currentUid) {
                throw new Error('无法获取用户ID，请重新登录');
            }

            // [v7.22.0] 兼容旧备份：若备份缺少 balanceMode，保留导入前当前状态，避免被默认关闭
        const preImportBalanceMode = { ...balanceMode };
        const importedBalanceMode = (data && typeof data.balanceMode === 'object')
            ? { ...balanceMode, ...data.balanceMode }
            : preImportBalanceMode;
        // [v7.25.0-fix3] 兼容旧备份：若备份缺少 sleepSettings，保留导入前当前设置
        const preImportSleepSettings = { ...sleepSettings };
        const importedSleepSettings = (data && typeof data.sleepSettings === 'object')
            ? { ...sleepSettings, ...data.sleepSettings }
            : preImportSleepSettings;
        if (!importedSleepSettings.lastUpdated) {
            importedSleepSettings.lastUpdated = new Date().toISOString();
        }
        
        setAuthStatus('准备导入...', 'status-syncing');
        // [v9.0.10 修复] 后台同步场景（__tbImportSilentMode=true）不弹模态框，避免卡住
        // 用户主动点击"导入数据"时仍显示模态框
        const __isSilent = window.__tbImportSilentMode === true;
        if (!__isSilent) {
            showImportProgressModal(); // [v7.25.2]
        } else {
            console.log('[DAL.importFromBackup] 静默模式：不弹模态框');
        }

        // 检查数据库是否初始化
        if (!db) {
            if (!__isSilent) closeImportProgressModal(false, '数据库未初始化，请刷新页面重试');
            throw new Error('数据库未初始化，请刷新页面重试');
        }
        
        // [v7.15.4] 导入前先关闭所有 watch 监听，防止删除/新增时触发 watch handler 干扰余额
        console.log('[DAL.importFromBackup] Step 0: Unsubscribing watchers...');
        try { await this.unsubscribeAll(); } catch (e) { console.warn('[DAL.importFromBackup] unsubscribe warning:', e); }
        
        // 1. 清理现有数据（传递 UID 确保一致性，超时 60 秒）
        console.log('[DAL.importFromBackup] Step 1: Clearing existing data with UID:', currentUid);
        updateImportStep('clear', 'running'); // [v7.25.2]
        
        let deletedCount = 0;
        let clearProgress = 0;
        try {
            // [v7.30.1] 优化：缩短超时到 60 秒，增加进度提示
            const clearPromise = (async () => {
                const result = await this.clearAllData(currentUid);
                return result;
            })();
            const timeoutPromise = new Promise((_, reject) => 
                setTimeout(() => reject(new Error('清理超时（60 秒）')), 60000) // [v7.30.1] 2 分钟改为 60 秒
            );
            deletedCount = await Promise.race([clearPromise, timeoutPromise]);
            console.log('[DAL.importFromBackup] Step 1: Done, deleted', deletedCount, 'docs');
            updateImportStep('clear', 'done', `已删除 ${deletedCount} 条旧数据`); // [v7.25.2]
        } catch (clearErr) {
            console.warn('[DAL.importFromBackup] Clear data warning:', clearErr.message);
            console.warn('[DAL.importFromBackup] Full clear error:', clearErr);
            // 如果清理失败或超时，提示用户
            if (clearErr.message.includes('超时')) {
                isImportMode = false;
                console.log('🛡️ [DAL.importFromBackup] 清理超时，已清除导入模式');
                updateImportStep('clear', 'error', '清理超时'); // [v7.25.2]
                throw new Error('清理旧数据超时，请先在CloudBase控制台手动清空数据后再导入');
            }
            // [v7.25.0-fix3] 数据完整性优先：清理失败时中止导入，避免新旧数据混合
            isImportMode = false;
            console.log('🛡️ [DAL.importFromBackup] 清理失败，已清除导入模式');
            updateImportStep('clear', 'error', clearErr.message); // [v7.25.2]
            throw new Error(`清理旧数据失败：${clearErr.message || clearErr.code || '未知错误'}，请修复后重试导入`);
        }
        
        // 验证 db 对象
        console.log('[DAL.importFromBackup] db object:', db ? 'exists' : 'null');
        console.log('[DAL.importFromBackup] TABLES.PROFILE:', TABLES.PROFILE);
        
        // 2. 创建 Profile
        // [v7.9.2] tb_profile 使用预置规则，CloudBase 会自动添加 _openid
        console.log('[DAL.importFromBackup] Step 2: Creating profile...');
        updateImportStep('profile', 'running'); // [v7.25.2]
        try {
            const profileData = {
                // 预置规则会自动添加 _openid，不需要手动设置
                multiTableVersion: MULTI_TABLE_VERSION,
                settings: data.notificationSettings || {},
                reportState: data.reportState || {},
                balanceMode: importedBalanceMode,
                sleepSettingsShared: importedSleepSettings, // [v7.25.6] 修复：add() 不需要 _.set()
                categoryColors: data.categoryColors || [],
                collapsedCategories: data.collapsedCategories || [],
                deletedTaskCategoryMap: data.deletedTaskCategoryMap || {},
                cachedBalance: data.currentBalance || 0,
                // [v9.20.2] 推荐权重
                recommendWeights: (data.recommendWeights && typeof data.recommendWeights === 'object')
                    ? {
                        w1: _sanitizeRecommendWeights(data.recommendWeights).w1,
                        w2: _sanitizeRecommendWeights(data.recommendWeights).w2,
                        w3: _sanitizeRecommendWeights(data.recommendWeights).w3,
                        w4: _sanitizeRecommendWeights(data.recommendWeights).w4
                    }
                    : { w1: 25, w2: 25, w3: 25, w4: 25 },
                // [v9.15.1] 导入推荐模式（缺失时回退到默认 recent）
                recommendMode: (data.recommendMode && typeof data.recommendMode === 'object')
                    ? {
                        earn: data.recommendMode.earn === 'recommend' ? 'recommend' : 'recent',
                        spend: data.recommendMode.spend === 'recommend' ? 'recommend' : 'recent'
                    }
                    : { earn: 'recent', spend: 'recent' },
                importedAt: new Date().toISOString()
            };
            
            console.log('[DAL.importFromBackup] Profile data to add:', JSON.stringify(profileData).substring(0, 200));
            const addResult = await db.collection(TABLES.PROFILE).add(profileData);
            console.log('[DAL.importFromBackup] Profile add result:', JSON.stringify(addResult));
            updateImportStep('profile', 'done'); // [v7.25.2]
        } catch (profileErr) {
            isImportMode = false;
            console.log('🛡️ [DAL.importFromBackup] Profile错误，已清除导入模式');
            console.error('[DAL.importFromBackup] Profile error:', profileErr);
            updateImportStep('profile', 'error', profileErr.message); // [v7.25.2]
            throw new Error(`创建用户配置失败: ${profileErr.message || profileErr.code || JSON.stringify(profileErr)}`);
        }
        console.log('✅ [DAL] Profile 导入完成');
        
        // 3. 导入 Tasks（受控并发，50条/批）[v7.25.6]
        const oldTasks = data.tasks || [];
        console.log('[DAL.importFromBackup] Tasks to import:', oldTasks.length);
        updateImportStep('tasks', 'running'); // [v7.25.2]

        let taskSuccessCount = 0;
        let taskErrorCount = 0;
        for (let i = 0; i < oldTasks.length; i += 50) {
            const group = oldTasks.slice(i, i + 50);
            await Promise.all(group.map(t =>
                db.collection(TABLES.TASK).add({
                    taskId: t.id,
                    name: t.name,
                    category: t.category,
                    amount: t.amount,
                    unit: t.unit || 'minutes',
                    type: t.type,
                    multiplier: t.multiplier || 1,
                    isHabit: t.isHabit || false,
                    habitDetails: t.habitDetails || null,
                    enableFloatingTimer: t.enableFloatingTimer || false,
                    lastUsed: t.lastUsed || null,
                    isSystem: t.isSystem || false,
                    // [v9.14.0] 任务卡片背景图 URL
                    backgroundImage: t.backgroundImage || null,
                    data: t
                }).then(() => { taskSuccessCount++; })
                .catch(err => { taskErrorCount++; console.error('Task add error:', err.message || err); })
            ));
            if (i + 50 < oldTasks.length) await new Promise(r => setTimeout(r, 100));
        }
        console.log(`✅ [DAL] 任务导入: ${taskSuccessCount} 成功, ${taskErrorCount} 失败`);
        updateImportStep('tasks', 'done', `${taskSuccessCount} 个任务`); // [v7.25.2]
        
        // 4. 导入 Transactions (并行批量)
        const oldTransactions = data.transactions || [];
        console.log(`[DAL.importFromBackup] Starting transaction import, count: ${oldTransactions.length}`);
        updateImportStep('tx', 'running'); // [v7.25.2]
        setAuthStatus(`导入交易 0/${oldTransactions.length}...`, 'status-syncing');
        const _txImportStartTime = Date.now(); // [v7.25.2] 用于计算预计剩余时间
        
        // [v7.25.6] 提速：50条/批，批间100ms，QPS约400~450（上限500）
        // [v7.37.1] QPS优化：降低并发度至20，增加批次间隔至200ms，配合限流器使用
        const CONCURRENT_WRITES = 20;
        const WRITE_BATCH_DELAY = 200; // ms
        const MAX_TX_RETRIES = 3;
        let txSuccessCount = 0;
        let txErrorCount = 0;

        const writeTxWithRetry = async (txData, retries = 0) => {
            try {
                // [v7.37.1] QPS限流：数据导入时使用中等优先级
                // [v9.3.3] 数据导入是批量操作，走 batch 桶（800 QPS）
                if (window.qpsLimiterBatch) {
                    await window.qpsLimiterBatch.acquire('importTransaction', 5);
                } else if (window.qpsLimiter) {
                    await window.qpsLimiter.acquire('importTransaction', 5);
                }

                await db.collection(TABLES.TRANSACTION).add(txData);
                txSuccessCount++;
            } catch (err) {
                // [v7.37.1] QPS限流：记录错误触发自适应降级
                if (window.qpsLimiterBatch) {
                    window.qpsLimiterBatch.recordError(err);
                } else if (window.qpsLimiter) {
                    window.qpsLimiter.recordError(err);
                }
                
                if (retries < MAX_TX_RETRIES) {
                    await new Promise(r => setTimeout(r, 200 * (retries + 1))); // [v7.25.6] 200/400/600ms
                    return writeTxWithRetry(txData, retries + 1);
                }
                txErrorCount++;
                if (txErrorCount <= 5) {
                    console.error(`[DAL] Transaction write failed (tried ${retries + 1}x):`, err.message);
                }
            }
        };

        for (let i = 0; i < oldTransactions.length; i += CONCURRENT_WRITES) {
            const group = oldTransactions.slice(i, i + CONCURRENT_WRITES);
            await Promise.all(group.map(tx => {
                const txData = {
                    _openid: currentUid,
                    txId: tx.id,
                    taskId: tx.taskId,
                    taskName: tx.taskName,
                    category: tx.category || null,
                    amount: tx.amount,
                    type: tx.type,
                    timestamp: tx.timestamp,
                    description: tx.description || '',
                    isStreakAdvancement: tx.isStreakAdvancement || false,
                    isSystem: tx.isSystem || false,
                    data: tx
                };
                return writeTxWithRetry(txData);
            }));

            const progress = i + CONCURRENT_WRITES;
            const shown = Math.min(progress, oldTransactions.length);
            updateImportTxProgress(shown, oldTransactions.length, txErrorCount, _txImportStartTime); // [v7.25.2]
            if (progress % 100 < CONCURRENT_WRITES || progress >= oldTransactions.length) {
                setAuthStatus(`导入交易 ${shown}/${oldTransactions.length}... (失败 ${txErrorCount})`, 'status-syncing');
                console.log(`✅ [DAL] 交易进度: ${shown}/${oldTransactions.length}, 失败: ${txErrorCount}`);
            }
            // 组间延迟，防止 CloudBase QPS 超限
            if (i + CONCURRENT_WRITES < oldTransactions.length) {
                await new Promise(r => setTimeout(r, WRITE_BATCH_DELAY));
            }
        }

        console.log(`✅ [DAL] 交易导入完成: ${txSuccessCount} 成功, ${txErrorCount} 失败`);

        if (txErrorCount > 0 && txSuccessCount === 0) {
            isImportMode = false;
            console.log('🛡️ [DAL.importFromBackup] 交易全部失败，已清除导入模式');
            updateImportStep('tx', 'error', '交易导入全部失败'); // [v7.25.2]
            throw new Error(`交易导入全部失败，请检查 ${TABLES.TRANSACTION} 集合权限`);
        }
        if (txErrorCount > 0) {
            console.warn(`[DAL] ⚠️ ${txErrorCount} 条交易写入失败（已重试 ${MAX_TX_RETRIES} 次）`);
        }
        updateImportStep('tx', 'done', `${txSuccessCount} 条${txErrorCount > 0 ? `（失败 ${txErrorCount}）` : ''}`); // [v7.25.2]
        
        // 5. 导入 DailyChanges（受控并发，避免 QPS 超限）[v7.25.2]
        const oldDaily = data.dailyChanges || {};
        const dailyEntries = Object.entries(oldDaily);
        updateImportStep('daily', 'running'); // [v7.25.2]
        const DAILY_CONCURRENT = 50; // [v7.25.6] 提速：10→50
        for (let i = 0; i < dailyEntries.length; i += DAILY_CONCURRENT) {
            const group = dailyEntries.slice(i, i + DAILY_CONCURRENT);
            await Promise.all(group.map(([date, d]) =>
                db.collection(TABLES.DAILY).add({
                    _openid: currentUid,
                    date: date,
                    earned: d.earned || 0,
                    spent: d.spent || 0
                }).catch(err => console.error('Daily add error:', err.message))
            ));
            if (i + DAILY_CONCURRENT < dailyEntries.length) {
                await new Promise(r => setTimeout(r, 100));
            }
        }
        console.log(`✅ [DAL] ${dailyEntries.length} 条日汇总导入完成`);
        updateImportStep('daily', 'done', `${dailyEntries.length} 天`); // [v7.25.2]
        
        console.log('🎉 [DAL] 数据导入完成！');
        setAuthStatus('导入完成 ✅', 'status-online');
        
        // 直接应用导入的数据到内存，避免数据库延迟问题
        profileData = {
            multiTableVersion: MULTI_TABLE_VERSION,
            settings: data.notificationSettings || {},
            reportState: data.reportState || {},
            balanceMode: importedBalanceMode,
            sleepSettingsShared: importedSleepSettings,
            categoryColors: data.categoryColors || [],
            collapsedCategories: data.collapsedCategories || [],
            deletedTaskCategoryMap: data.deletedTaskCategoryMap || {},
            cachedBalance: data.currentBalance || 0
        };
        tasks = oldTasks;
        transactions = oldTransactions;
        markTransactionsDirty(); // [v9.28.0-perf]
        if (typeof clearSleepHistoryCache === 'function') clearSleepHistoryCache();
        runningTasks = new Map();
        // [v9.1.0] 导入备份时：用户主动从本地导入，dailyChanges 来自导入数据（合法入口）
        // 导入后云端 tb_daily 通过 importFromBackup 内部 add 完成（line 2613-2620）
        dailyChanges = oldDaily;
        deletedTaskCategoryMap = normalizeDeletedTaskCategoryMap(data.deletedTaskCategoryMap);
        currentBalance = data.currentBalance || 0;
        balanceMode = { ...balanceMode, ...importedBalanceMode };
        applySleepSettingsFromCloud(importedSleepSettings, 'import', true);
        // [v7.8.2] notificationSettings 改为纯本地存储（v7.1.7），不从备份恢复
        // notificationSettings 保持当前值，由 loadNotificationSettings() 从 localStorage 加载
        setCategoryColors(data.categoryColors || []);
        setCollapsedCategories(data.collapsedCategories || []);
        hasCompletedFirstCloudSync = true;
        updateBalanceModeUI();
        updateTurboModeUI(); // [v9.34.0] 更新Turbo模式UI
        
        // 启动实时监听
        await this.subscribeAll();
        
        // [v7.37.1-fix] 导入成功，清除导入模式标志
        isImportMode = false;
        console.log('🛡️ [DAL.importFromBackup] 导入完成，已清除导入模式');
        
        return true; // 返回成功标志
    },
    
    // ========== 获取当前用户 UID ==========
    // 注意: CloudBase 预置规则 "读取和修改本人数据" 使用 auth.openid
    // 邮箱登录时 openid 等于 uid，但需要确保一致性
    async getCurrentUid() {
        // 诊断: 打印所有可用的 ID 字段
        const logUserIds = (source, userObj) => {
            console.log(`[getCurrentUid] ${source}:`, {
                uid: userObj?.uid,
                openid: userObj?.openid,
                id: userObj?.id,
                sub: userObj?.sub,
                user_id: userObj?.user_id,
                _id: userObj?._id
            });
        };
        
        // 优先使用缓存
        if (cachedLoginState?.user) {
            const userObj = cachedLoginState.user;
            logUserIds('cachedLoginState', userObj);
            // 优先使用 uid（邮箱登录场景）
            return userObj.uid || userObj.openid || userObj.id || userObj.sub || userObj.user_id;
        }
        
        // 尝试异步获取
        try {
            const state = await auth.getLoginState();
            if (state?.user) {
                const userObj = state.user;
                logUserIds('getLoginState', userObj);
                return userObj.uid || userObj.openid || userObj.id || userObj.sub || userObj.user_id;
            }
        } catch (e) {
            console.warn('[DAL.getCurrentUid] getLoginState error:', e);
        }
        
        // 尝试同步方法
        const syncState = auth.hasLoginState();
        if (syncState?.user) {
            const userObj = syncState.user;
            logUserIds('hasLoginState', userObj);
            return userObj.uid || userObj.openid || userObj.id || userObj.sub || userObj.user_id;
        }
        
        // 尝试 currentUser
        if (auth.currentUser) {
            logUserIds('currentUser', auth.currentUser);
            return auth.currentUser.uid || auth.currentUser.openid || auth.currentUser.id;
        }
        
        return null;
    },
    
    // ========== 清理所有数据 ==========
    // [v7.9.2] 根据安全规则区分查询方式
    // 预置规则的表（tb_profile, tb_task, tb_running）：不需要 where
    // 自定义规则的表（tb_transaction, tb_daily）：需要 where
    async clearAllData(uidOverride = null) {
        console.log('[DAL.clearAllData] Starting...');
        
        // 获取当前用户 UID（用于自定义规则的表）
        const currentUid = uidOverride || await this.getCurrentUid();
        console.log('[DAL.clearAllData] Using UID:', currentUid);
        
        if (!currentUid) {
            console.error('[DAL.clearAllData] No UID, cannot clear data!');
            throw new Error('无法获取用户ID，无法清理数据');
        }
        
        // 预置规则的表（不需要 where 条件，用 get+remove 逐条）
        const presetRuleTables = [TABLES.PROFILE, TABLES.TASK, TABLES.RUNNING];
        // 自定义规则的表（需要 where 条件，可用 where().remove() 批量删除）
        const customRuleTables = [TABLES.TRANSACTION, TABLES.DAILY];
        let totalDeleted = 0;
        
        // [v7.15.2] 优化：自定义规则表使用 where().remove() 批量删除（单次API调用）
        for (const col of customRuleTables) {
            console.log(`[DAL.clearAllData] Batch removing: ${col}`);
            setAuthStatus(`清理 ${col}...`, 'status-syncing');
            try {
                // where().remove() 一次性删除所有匹配文档
                const result = await db.collection(col).where({ _openid: currentUid }).remove();
                const deleted = result?.deleted || result?.stats?.removed || 0;
                console.log(`[DAL.clearAllData] ${col}: batch deleted ${deleted} docs`);
                totalDeleted += deleted;
            } catch (e) {
                console.warn(`[DAL.clearAllData] Batch remove failed for ${col}, falling back to loop:`, e.message);
                // 降级：逐条删除
                let loopCount = 0;
                while (loopCount < 50) {
                    loopCount++;
                    const res = await db.collection(col).where({ _openid: currentUid }).limit(200).get();
                    if (!res.data?.length) break;
                    await Promise.allSettled(res.data.map(doc => db.collection(col).doc(doc._id).remove()));
                    totalDeleted += res.data.length;
                }
            }
        }
        
        // 预置规则表：需要先查询再逐条删除（预置规则不支持 where().remove()）
        for (const col of presetRuleTables) {
            let deletedCount = 0;
            let loopCount = 0;
            
            console.log(`[DAL.clearAllData] Processing: ${col}`);
            setAuthStatus(`清理 ${col}...`, 'status-syncing');
            
            while (loopCount < 50) {
                loopCount++;
                try {
                    const res = await db.collection(col).limit(200).get();
                    if (!res.data?.length) break;
                    console.log(`[DAL.clearAllData] ${col} loop ${loopCount}: deleting ${res.data.length} docs`);
                    // [v7.15.2] 提升并发到 50
                    const CONCURRENT_LIMIT = 50;
                    for (let i = 0; i < res.data.length; i += CONCURRENT_LIMIT) {
                        const batch = res.data.slice(i, i + CONCURRENT_LIMIT);
                        await Promise.allSettled(batch.map(doc => db.collection(col).doc(doc._id).remove()));
                    }
                    deletedCount += res.data.length;
                } catch (e) {
                    console.error(`[DAL.clearAllData] Error on ${col}:`, e.message);
                    break;
                }
            }
            
            console.log(`[DAL.clearAllData] ${col}: deleted ${deletedCount} docs total`);
            totalDeleted += deletedCount;
        }
        
        // 清空缓存
        this.profileId = null;
        this.profileData = null;
        this.taskCache.clear();
        this.transactionCache.clear();
        this.runningCache.clear();
        this.dailyCache.clear();
        
        console.log(`✅ [DAL.clearAllData] Complete! Total deleted: ${totalDeleted}`);
        return totalDeleted;
    },
    
    // ========== Profile 操作 ==========
    profileId: null,
    profileData: null,
    
    async loadProfile() {
        // [v9.22.S-DEBUG] T11c: loadProfile 入口
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t11c_profileStart = performance.now();
        } catch(e) {}
        console.log('[DAL.loadProfile] Starting...');

        // 获取当前用户 UID
        const currentUid = await this.getCurrentUid();
        console.log('[DAL.loadProfile] Current UID:', currentUid);
        
        if (!currentUid) {
            console.error('[DAL.loadProfile] No UID available!');
            return null;
        }
        
        try {
            // [v7.9.2] tb_profile 使用预置规则，不需要 where 条件
            const res = await db.collection(TABLES.PROFILE)
                .limit(1)
                .get();
            
            console.log('[DAL.loadProfile] Query result:', res.data?.length, 'docs');
            
            if (res.data && res.data.length > 0) {
                const doc = res.data[0];
                this.profileId = doc._id || doc.id;
                // [v9.38.1] 不再解包：云端 profile 已无 _.set() 包装体（自愈已完成，实测 0 处残留）
                this.profileData = doc;
                console.log('[DAL.loadProfile] Found profile, ID:', this.profileId);
                return this.profileData;
            }
            console.log('[DAL.loadProfile] No profile found');
            return null;
        } catch (err) {
            console.error('[DAL.loadProfile] Error:', err.message, err.code);
            throw err;
        }
    },
    
    async saveProfile(data) {
        if (!this.profileId) {
            await this.loadProfile();
        }
        if (!this.profileId) {
            throw new Error('Profile 不存在');
        }

        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        // [v9.0.2] 保存 profile 快照用于回滚
        const profileSnapshot = this.profileData ? JSON.parse(JSON.stringify(this.profileData)) : null;

        // [v9.37.2] ★ 写入口防呆：拒绝并自动解包 `_.set()` 命令对象
        // 根因见文件头说明：`_.set(x)` 经 callFunction JSON 序列化后是 {fieldName,operands,operator}，
        // 云函数再包一层就会把命令体当值存库。此处统一解包，任何调用方误传都不会再污染云端。
        const safeData = {};
        for (const [__k, __v] of Object.entries(data)) {
            const __un = __unwrapProfileField(__v);
            if (__un !== __v) {
                console.warn(`[v9.37.2] [DAL.saveProfile] 字段 ${__k} 传入的是 _.set() 包装体，已自动解包（请改调用方为普通对象）`);
            }
            safeData[__k] = __un;
        }

        callMutation('saveProfile', {
            _openid: currentUid,
            profileId: this.profileId,
            data: safeData
        }, {
            onRollback: () => {
                // 回滚：恢复 profile 到修改前
                if (profileSnapshot && this.profileData) {
                    this.profileData = profileSnapshot;
                }
                if (typeof updateAllUI === 'function') updateAllUI();
                console.log('[DAL.saveProfile] 已回滚 profile 乐观修改');
            }
        });

        for (const [key, value] of Object.entries(safeData)) {
            // [v9.37.2] safeData 已做 _.set() 解包；此处保留 $set 兼容（历史调用方写法）
            const actualValue = value && typeof value === 'object' && '$set' in value ? value.$set : value;
            if (key.includes('.')) {
                const parts = key.split('.');
                let obj = this.profileData;
                for (let i = 0; i < parts.length - 1; i++) {
                    if (!obj[parts[i]] || typeof obj[parts[i]] !== 'object') obj[parts[i]] = {};
                    obj = obj[parts[i]];
                }
                obj[parts[parts.length - 1]] = actualValue;
            } else {
                this.profileData[key] = actualValue;
            }
        }
        console.log('[DAL.saveProfile] ✅ 已提交云函数');
        return this.profileData;
    },

    // [v9.42.x-sync] 字段级合并写 profile（修 E）：目前仅用于 sleepSettingsShared.*
    // 与 saveProfile 的区别：saveProfile 对对象值做整对象替换，本方法按点路径 update，
    // 云端不同字段互不覆盖 → 两端同改不同项不再互相回滚
    // 说明：不做本地乐观合并 —— 本地权威是 sleepSettings（已由 saveSleepSettings 落盘），
    // profileData 交给 Watch 推送更新，避免把包装体（$set）结构写坏
    async saveProfileFields(fields) {
        const currentUid = await this.getCurrentUid();
        if (!currentUid) throw new Error('未登录');
        if (!this.profileId) await this.loadProfile();
        if (!this.profileId) throw new Error('Profile 不存在');
        if (!fields || typeof fields !== 'object') return this.profileData;

        return callMutation('saveProfileMerge', {
            _openid: currentUid,
            profileId: this.profileId,
            fields
        });
    },
    
    // ========== Task 操作 ==========
    taskCache: new Map(), // taskId -> _id (CloudBase doc id)
    
    // [v7.9.2] tb_task 使用预置规则"读取和修改本人数据"，不需要手动 where
    async loadAllTasks() {
        // [v9.22.S-DEBUG] T7: loadAllTasks 入口
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t7_tasksStart = performance.now();
        } catch(e) {}
        const currentUid = await this.getCurrentUid();

        if (!currentUid) {
            console.error('[DAL.loadAllTasks] 无法获取 UID!');
            // [v7.9.7] 仅安卓端尝试从本地缓存恢复
            if (USE_LOCAL_CACHE) {
                try {
                    const localData = JSON.parse(localStorage.getItem('timeBankData') || '{}');
                    if (localData.tasks && localData.tasks.length > 0) {
                        console.log(`[DAL.loadAllTasks] 从本地缓存恢复 ${localData.tasks.length} 个任务`);
                        return localData.tasks;
                    }
                } catch (e) {
                    console.warn('[DAL.loadAllTasks] 本地缓存恢复失败:', e);
                }
            }
            return [];
        }
        
        // 分页加载所有任务
        const PAGE_SIZE = 1000;
        const MAX_PAGES = 5;
        let allDocs = [];
        let lastDocId = null;

        console.log('[DAL.loadAllTasks] 开始加载...');

        // [v9.23.0] 安全投影：声明只读字段，**必须包含 data:true**
        // 9.22.0 灾难教训：省略 data:true 会让老数据（顶层字段缺失）的兼容路径崩塌
        // 投影只减少云端返回的元数据（_updateTime 等），不影响业务字段
        const TASK_PROJECTION = {
            _id: true,
            data: true,  // ⭐ 9.22.S: 必须保留，灾难防线
            taskId: true,
            name: true,
            category: true,
            type: true,
            amount: true,
            unit: true,
            multiplier: true,
            fixedTime: true,
            consumeTime: true,
            goal: true,
            isHabit: true,
            habitType: true,
            habitDetails: true,
            enableFloatingTimer: true,
            lastUsed: true,
            isSystem: true,
            backgroundImage: true,
            note: true,
            appPackage: true,
            autoDetect: true,
            completionCount: true,
            reminderDetails: true
        };

        try {
        for (let page = 0; page < MAX_PAGES; page++) {
            // [v7.9.2] 预置规则会自动过滤，不需要 where(_openid)
            let query = db.collection(TABLES.TASK);

            if (lastDocId) {
                query = query.where({ _id: _.gt(lastDocId) });
            }

            const res = await query
                .orderBy('_id', 'asc')
                .limit(PAGE_SIZE)
                .field(TASK_PROJECTION)
                .get();
            
            const docs = res.data || [];
            console.log(`[DAL.loadAllTasks] Page ${page + 1}: got ${docs.length} tasks`);
            // [v9.22.S-DEBUG] 累计分页耗时
            try {
                window.__bootProfile.tasksPages = (window.__bootProfile.tasksPages || 0) + 1;
                window.__bootProfile.tasksDocs = (window.__bootProfile.tasksDocs || 0) + docs.length;
            } catch(e) {}

            if (docs.length === 0) break;

            allDocs = allDocs.concat(docs);

            if (docs.length < PAGE_SIZE) break;

            lastDocId = docs[docs.length - 1]._id;
        }

        console.log('[DAL.loadAllTasks] Total:', allDocs.length, 'tasks');
        // [v9.22.S-DEBUG] T8: loadAllTasks 完成
        try {
            window.__bootProfile.t8_tasksEnd = performance.now();
            window.__bootProfile.t8_tasksCount = allDocs.length;
        } catch(e) {}
        
        this.taskCache.clear();
        const taskMap = new Map();
        
        // 去重逻辑
        allDocs.forEach((doc, idx) => {
            // 调试：打印文档结构
            if (idx === 0) {
                console.log('[DAL.loadAllTasks] 文档结构示例:', JSON.stringify(Object.keys(doc)));
                console.log('[DAL.loadAllTasks] doc._id =', doc._id);
                console.log('[DAL.loadAllTasks] doc.id =', doc.id);
                console.log('[DAL.loadAllTasks] doc._openid =', doc._openid);
            }
            
            const task = doc.data || {
                id: doc.taskId,
                name: doc.name,
                category: doc.category,
                amount: doc.amount,
                unit: doc.unit,
                type: doc.type,
                multiplier: doc.multiplier,
                // [v9.23.0] 灾难后补齐 4 类任务的关键字段：即使 data 缺失也能从顶层读取
                fixedTime: doc.fixedTime,
                consumeTime: doc.consumeTime,
                goal: doc.goal,
                isHabit: doc.isHabit,
                habitDetails: doc.habitDetails,
                habitType: doc.habitType,
                enableFloatingTimer: doc.enableFloatingTimer,
                lastUsed: doc.lastUsed,
                isSystem: doc.isSystem,
                // [v9.14.0] 任务卡片背景图 URL（兼容 data 字段缺失时从顶层读取）
                backgroundImage: doc.backgroundImage || null
            };
            // [v9.14.0] 兜底：如果 data 对象里没有背景图，但顶层有，则合并进来
            if (doc.backgroundImage && !task.backgroundImage) {
                task.backgroundImage = doc.backgroundImage;
            }
            
            // 获取文档 ID（兼容不同字段名）
            const docId = doc._id || doc.id;
            
            if (taskMap.has(task.id)) {
                // [v9.0.1] 移除 v8.2.x 时代的客户端直接 db.remove()：v9.0.0 服务端权威写入架构下，
                // 重复检测由云函数 addTransaction / saveTask 的幂等检查保证（v9.0.0 已加），客户端
                // 不应再直接删 DB（可能与 v8.2.15 跨设备 running 保护产生竞态，误删有效数据）。
                // 重复数据保留在内存缓存中时，以首次出现的为准。
            } else {
                taskMap.set(task.id, { task, docId: docId });
            }
        });
        
        const tasks = [];
        taskMap.forEach(({ task, docId }) => {
            this.taskCache.set(task.id, docId);
            console.log('[DAL.loadAllTasks] 缓存任务:', task.id, '->', docId);
            tasks.push(task);
        });
        
        return tasks;
        } catch (queryError) {
            // [v7.9.0] 数据库查询失败时，尝试从本地缓存恢复
            console.error('[DAL.loadAllTasks] 数据库查询失败:', queryError.message, queryError.code);
            // [v7.9.7] 仅安卓端尝试从本地缓存恢复
            if (USE_LOCAL_CACHE) {
                try {
                    const localData = JSON.parse(localStorage.getItem('timeBankData') || '{}');
                    if (localData.tasks && localData.tasks.length > 0) {
                        console.log(`[DAL.loadAllTasks] 查询失败，从本地缓存恢复 ${localData.tasks.length} 个任务`);
                        return localData.tasks;
                    }
                } catch (e) {
                    console.warn('[DAL.loadAllTasks] 本地缓存也恢复失败:', e);
                }
            }
            return [];
        }
    },
    
    async saveTask(task) {
        const currentUid = await this.getCurrentUid();
        console.log('[DAL.saveTask] 保存任务:', task.id, task.name);

        if (!currentUid) throw new Error('未登录，无法保存任务');

        const safeHabitDetails = task.habitDetails ? { ...task.habitDetails } : {};
        const finalHabitDetails = task.isHabit ? safeHabitDetails : {};

        // [v9.0.5] 保存快照用于回滚：取修改前的任务
        const prevTaskSnapshot = tasks.find(t => t.id === task.id);
        const prevTask = prevTaskSnapshot ? { ...prevTaskSnapshot } : null;

        const taskData = {
            taskId: task.id,
            name: task.name,
            category: task.category,
            amount: task.amount,
            unit: task.unit || 'minutes',
            type: task.type,
            multiplier: task.multiplier || 1,
            goal: task.goal || null,
            isHabit: task.isHabit || false,
            habitDetails: finalHabitDetails,
            enableFloatingTimer: task.enableFloatingTimer || false,
            lastUsed: task.lastUsed || null,
            isSystem: task.isSystem || false,
            // [v9.14.0] 任务卡片背景图 URL（云端同步）
            backgroundImage: task.backgroundImage || null,
            // [v9.0.11-fix] 把 completionCount 提升为顶层字段（与云函数 tbMutation.saveTask 对齐）
            // 原因：v7.30.1 的"修复"循环只改内存，每次 loadAll 又读到旧值，循环报警
            // 现在 saveTask 把 completionCount 写入 taskData 顶层，云端能正确持久化
            completionCount: task.completionCount || 0,
            data: JSON.parse(JSON.stringify(task, (key, value) => {
                if (key === '_openid' || key === '_id') return undefined;
                if (key === 'habitDetails' && value === null) return {};
                return value;
            }))
        };

        callMutation('saveTask', { _openid: currentUid, ...taskData }, {
            onRollback: () => {
                // [v9.0.5] 回滚：恢复旧任务（或删除新建任务）
                const idx = tasks.findIndex(t => t.id === task.id);
                if (idx !== -1) {
                    tasks.splice(idx, 1);
                }
                if (prevTask) {
                    tasks.push(prevTask);
                }
                if (typeof updateAllUI === 'function') updateAllUI();
                console.log(`[DAL.saveTask] 已回滚任务 ${task.id}`);
            }
        });
        console.log('[DAL.saveTask] ✅ 已提交云函数');
    },

    async deleteTask(taskId) {
        console.log('[DAL.deleteTask] 删除任务:', taskId);
        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        // [v9.0.5] 保存快照用于回滚：被删除的任务应可恢复
        const snapshot = tasks.find(t => t.id === taskId);
        const prevTask = snapshot ? { ...snapshot } : null;

        callMutation('deleteTask', { _openid: currentUid, taskId }, {
            onRollback: () => {
                // [v9.0.5] 回滚：恢复被删除的任务
                const idx = tasks.findIndex(t => t.id === taskId);
                if (idx === -1 && prevTask) {
                    tasks.push(prevTask);
                    console.log(`[DAL.deleteTask] 已回滚删除任务 ${taskId}`);
                }
                if (typeof updateAllUI === 'function') updateAllUI();
            }
        });
        console.log('[DAL.deleteTask] ✅ 已提交云函数');
    },
    
    // ========== Transaction 操作 ==========
    transactionCache: new Map(), // txId -> _id
    
    async loadAllTransactions(options = {}) {
        // [v9.22.S-DEBUG] T9: loadAllTransactions 入口
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t9_txStart = performance.now();
        } catch(e) {}
        // [v7.9.0] 添加重试机制，防止因 UID 获取失败导致返回空数组
        let currentUid = null;
        const MAX_UID_RETRIES = 5;
        for (let i = 0; i < MAX_UID_RETRIES; i++) {
            currentUid = await this.getCurrentUid();
            if (currentUid) break;
            console.warn(`[DAL.loadAllTransactions] UID 获取失败，第 ${i + 1} 次重试...`);
            await new Promise(r => setTimeout(r, 500));
        }
        
        console.log('[DAL.loadAllTransactions] 使用 UID:', currentUid);
        
        if (!currentUid) {
            console.error('[DAL.loadAllTransactions] 重试后仍无法获取 UID!');
            // [v7.9.7] 仅安卓端尝试从本地缓存恢复
            if (USE_LOCAL_CACHE) {
                try {
                    const localData = JSON.parse(localStorage.getItem('timeBankData') || '{}');
                    if (localData.transactions && localData.transactions.length > 0) {
                        console.log(`[DAL.loadAllTransactions] 从本地缓存恢复 ${localData.transactions.length} 条交易记录`);
                        return localData.transactions;
                    }
                } catch (e) {
                    console.warn('[DAL.loadAllTransactions] 本地缓存恢复失败:', e);
                }
            }
            return [];
        }
        
        // [v9.37.2] ★ 交易加载：并行分页 + 严格完整性校验（取代 v9.34.2 的「串行翻页 + 渐进加载」）
        // 动机：6367 条串行 6 页实测 ≈ 3.1s（单页 0.29~0.63s），是"全量数据就绪"的最后一处瓶颈；
        //   并行分页把 6 次串行往返压成 1 轮网络往返。
        // 正确性纪律（数据完整性永远优先于速度，9.22.0 教训）：
        //   1) 仍以云端为唯一数据源，绝不用本地缓存渲染首屏
        //   2) 先 count() 取权威总数，再与去重后条数**严格比对**（并发写入导致 skip 偏移也能被发现）
        //   3) 任一分页失败 / 条数不符 → 立即回退「串行完整重拉」（宁慢不可残缺）
        //   4) 投影必须含 data:true（9.22.S 灾难防线）
        const PAGE_SIZE = 1000;
        const MAX_PAGES = 20; // 最多 20 页，即 20000 条

        // [v9.23.0] 安全投影：声明只读字段，**必须包含 data:true**
        // 9.22.0 灾难教训：timebankSync 中投影不含 data:true 会让老数据兼容路径崩塌
        const TX_PROJECTION = {
            _id: true,
            data: true,  // ⭐ 9.22.S: 必须保留
            _openid: true,
            txId: true,
            taskId: true,
            taskName: true,
            category: true,
            amount: true,
            type: true,
            timestamp: true,
            description: true,
            isStreakAdvancement: true,
            isSystem: true,
            sleepData: true,
            napData: true,
            balanceAdjust: true,
            clientId: true,
            isBackdate: true,
            pauseHistory: true,
            // [v9.38.0] 导出格式 v2 语义字段（顶层，可查询；与 data 快照互为兜底）
            occurredAt: true,
            createdAt: true,
            entryMode: true,
            timeSource: true,
            timePrecision: true,
            businessDate: true,
            durationSource: true,
            taskType: true,
            quantitySeconds: true,
            balanceAfter: true
        };

        let allDocs = [];
        let __pageStats = [];
        let __parallelOk = false;

        try {
        // ---- [v9.37.2] 路径 A：并行分页（首选） ----
        try {
            const __p1Start = performance.now();
            const __txBaseQuery = () => db.collection(TABLES.TRANSACTION)
                .where({ _openid: currentUid })
                .orderBy('_id', 'desc')
                .field(TX_PROJECTION);

            // 第 1 页（最新数据）与权威总数并行发起
            const [__firstRes, __countRes] = await Promise.all([
                __txBaseQuery().limit(PAGE_SIZE).get(),
                db.collection(TABLES.TRANSACTION).where({ _openid: currentUid }).count()
                    .catch(e => {
                        console.warn('[v9.37.2] [loadAllTransactions] count() 失败 → 退回串行:', e?.message || e);
                        return null;
                    })
            ]);
            const __firstDocs = __firstRes.data || [];
            allDocs = __firstDocs;
            __pageStats.push({ page: 1, qMs: performance.now() - __p1Start, docs: __firstDocs.length });

            const __total = (__countRes && typeof __countRes.total === 'number')
                ? __countRes.total
                : ((__countRes && __countRes.data && typeof __countRes.data.total === 'number') ? __countRes.data.total : null);

            if (__total !== null && __total <= PAGE_SIZE) {
                __parallelOk = true; // 单页即全量
            } else if (__total !== null && __firstDocs.length === PAGE_SIZE) {
                const __pages = Math.min(MAX_PAGES, Math.ceil(__total / PAGE_SIZE));
                const __tasks = [];
                for (let k = 1; k < __pages; k++) {
                    __tasks.push(
                        __txBaseQuery().skip(k * PAGE_SIZE).limit(PAGE_SIZE).get()
                            .then(r => ({ k, ok: true, docs: r.data || [] }))
                            .catch(e => {
                                console.warn(`[v9.37.2] [loadAllTransactions] 并行分页 page${k + 1} 失败:`, e?.message || e);
                                return { k, ok: false, docs: [] };
                            })
                    );
                }
                const __results = await Promise.all(__tasks);
                const __seenIds = new Set(allDocs.map(d => d._id));
                let __anyFail = false;
                __results.sort((a, b) => a.k - b.k).forEach(r => {
                    if (!r.ok) { __anyFail = true; return; }
                    __pageStats.push({ page: r.k + 1, qMs: 0, docs: r.docs.length });
                    r.docs.forEach(d => { if (!__seenIds.has(d._id)) { __seenIds.add(d._id); allDocs.push(d); } });
                });
                // 严格完整性校验：短一条就回退串行重拉（宁可慢，不可残缺）
                const __expected = Math.min(__total, MAX_PAGES * PAGE_SIZE);
                if (!__anyFail && allDocs.length === __expected) {
                    __parallelOk = true;
                } else {
                    console.warn(`[v9.37.2] [loadAllTransactions] 并行结果不完整（got=${allDocs.length}, expected=${__expected}${__anyFail ? ', 有分页失败' : ''}）→ 回退串行完整重拉`);
                }
            }
        } catch (__parallelErr) {
            console.warn('[v9.37.2] [loadAllTransactions] 并行分页异常 → 回退串行:', __parallelErr?.message || __parallelErr);
        }

        // ---- [v9.37.2] 路径 B：串行翻页（兜底；语义与 v9.23.0 完全一致） ----
        if (!__parallelOk) {
            allDocs = [];
            __pageStats = [];
            let lastId = null;
            let pageCount = 0;
            while (pageCount < MAX_PAGES) {
                pageCount++;
                const __tx_qStart = performance.now();
                // [v9.23.0] 翻页键 _id + 降序；首页不带 _id 过滤，后续页用 _id < lastId 继续翻
                const whereCondition = lastId
                    ? { _openid: currentUid, _id: _.lt(lastId) }
                    : { _openid: currentUid };
                const res = await db.collection(TABLES.TRANSACTION)
                    .where(whereCondition)
                    .orderBy('_id', 'desc')
                    .limit(PAGE_SIZE)
                    .field(TX_PROJECTION)
                    .get();
                const docs = res.data || [];
                if (docs.length === 0) break;
                allDocs = allDocs.concat(docs);
                lastId = docs[docs.length - 1]._id;
                __pageStats.push({ page: pageCount, qMs: performance.now() - __tx_qStart, docs: docs.length });
                console.log(`[DAL.loadAllTransactions] Page ${pageCount}: ${docs.length} docs, total: ${allDocs.length} (串行兜底)`);
                if (docs.length < PAGE_SIZE) break; // 最后一页
            }
        }

        console.log(`[DAL.loadAllTransactions] Total loaded: ${allDocs.length} (mode=${__parallelOk ? 'parallel' : 'serial'})`);
        // [v9.22.S-DEBUG] 分页统计（并行页 qMs 记为 0，耗时体现在 T9→T10 整段）
        try {
            window.__bootProfile.txPages = __pageStats.length;
            window.__bootProfile.txDocs = allDocs.length;
            window.__bootProfile.txPageTimes = __pageStats;
        } catch (e) {}
        // [v9.22.S-DEBUG] T10: loadAllTransactions 完成
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t10_txEnd = performance.now();
            window.__bootProfile.t10_txCount = allDocs.length;
        } catch(e) {}
        
        this.transactionCache.clear();
        const txMap = new Map();
        // [v9.37.3-DEBUG] 后处理细分打点（定位主线程长任务构成）
        const __pp0 = performance.now();
        
        // 去重逻辑
        allDocs.forEach(doc => {
            // [v9.34.2] 转换规则抽取为 __normalizeTxDoc（后台续载 continueLoadingTransactions 复用同一口径）
            const tx = __normalizeTxDoc(doc);
            
            if (txMap.has(tx.id)) {
                // [v9.0.1] 移除 v8.2.x 时代的客户端直接 db.remove()：见 loadAllTasks 同款注释
            } else {
                txMap.set(tx.id, { tx, docId: doc._id });
            }
        });
        const __pp1 = performance.now();
        
        const transactions = [];
        txMap.forEach(({ tx, docId }) => {
            this.transactionCache.set(tx.id, docId);
            transactions.push(tx);
        });
        const __pp2 = performance.now();
        
        // [v9.37.3] 用预解析的 _ts 排序：原实现每次比较构造 2 个 Date，6379 条实测耗 31ms
        if (typeof ensureAllTs === 'function') ensureAllTs(transactions);
        transactions.sort((a, b) => (b._ts || 0) - (a._ts || 0));
        const __pp3 = performance.now();
        console.log(`[v9.37.3-DEBUG] 交易后处理: normalize=${(__pp1 - __pp0).toFixed(0)}ms, 建数组+缓存=${(__pp2 - __pp1).toFixed(0)}ms, 排序=${(__pp3 - __pp2).toFixed(0)}ms (n=${transactions.length})`);
        return transactions;
        } catch (queryError) {
            // [v7.9.0] 数据库查询失败时，尝试从本地缓存恢复
            console.error('[DAL.loadAllTransactions] 数据库查询失败:', queryError.message, queryError.code);
            // [v7.9.7] 仅安卓端尝试从本地缓存恢复
            if (USE_LOCAL_CACHE) {
                try {
                    const localData = JSON.parse(localStorage.getItem('timeBankData') || '{}');
                    if (localData.transactions && localData.transactions.length > 0) {
                        console.log(`[DAL.loadAllTransactions] 查询失败，从本地缓存恢复 ${localData.transactions.length} 条交易记录`);
                        return localData.transactions;
                    }
                } catch (e) {
                    console.warn('[DAL.loadAllTransactions] 本地缓存也恢复失败:', e);
                }
            }
            return [];
        }
    },
    
    async addTransaction(tx) {
        const currentUid = await this.getCurrentUid();
        console.log('[DAL.addTransaction] 开始写入交易:', tx.id, tx.taskName, tx.amount, 'UID:', currentUid);

        if (!currentUid) {
            throw new Error('未登录，无法保存交易');
        }

        // [v9.0.2] 保存交易快照用于回滚（仅在失败时移除）
        const txId = tx.id;
        const txAmount = tx.amount;
        const txType = tx.type;

        // [v9.0.0] 服务端权威写入：通过云函数写入，不再直接操作 DB
        // [v9.0.2] 注入 onRollback：失败时回滚乐观 UI（移除交易 + 修正余额）
        callMutation('addTransaction', {
            _openid: currentUid,
            txId: tx.id,
            taskId: tx.taskId,
            taskName: tx.taskName,
            category: tx.category || null,
            amount: tx.amount,
            type: tx.type,
            timestamp: tx.timestamp,
            description: tx.description || '',
            isStreakAdvancement: tx.isStreakAdvancement || false,
            isSystem: tx.isSystem || false,
            rawSeconds: tx.rawSeconds,
            data: tx
        }, {
            onRollback: () => {
                const idx = transactions.findIndex(t => t.id === txId);
                if (idx !== -1) {
                    transactions.splice(idx, 1);
                    markTransactionsDirty(); // [v9.28.0-perf]
                }
                // [v9.0.7] 同步清理交易索引，防止 addToTransactionIndex 残留
                // 之前 onRollback 仅删 transactions 数组，索引残留导致后续 rebuildHabitStreak
                // 用 transactionIndex 路径时仍读到已"删除"的交易，数据漂移
                if (typeof removeFromTransactionIndex === 'function' && tx.taskId) {
                    removeFromTransactionIndex(tx.taskId, tx.clientId, tx.timestamp);
                }
                // 修正余额
                const delta = txType === 'earn' ? -txAmount : txAmount;
                if (typeof currentBalance === 'number') {
                    currentBalance += delta;
                }
                // 刷新 UI
                if (typeof updateAllUI === 'function') {
                    updateAllUI();
                }
                console.log(`[DAL.addTransaction] 已回滚交易 ${txId}，余额修正 ${delta}`);
            }
        });

        console.log('[DAL.addTransaction] ✅ 已提交云函数，乐观UI已更新:', tx.id);
        return tx.id;
    },

    async updateTransaction(tx, prevTx = null) {
        console.log('[DAL.updateTransaction] 开始更新交易:', tx.id);
        const currentUid = await this.getCurrentUid();
        if (!currentUid) throw new Error('未登录，无法更新交易');

        // [v9.0.5] 保存快照用于回滚：使用传入的 prevTx 或从本地索引读取
        const snapshot = prevTx || transactions.find(t => t.id === tx.id) || null;

        callMutation('updateTransaction', {
            _openid: currentUid,
            txId: tx.id,
            taskId: tx.taskId,
            taskName: tx.taskName,
            category: tx.category || null,
            amount: tx.amount,
            type: tx.type,
            timestamp: tx.timestamp,
            description: tx.description || '',
            isStreakAdvancement: tx.isStreakAdvancement || false,
            isSystem: tx.isSystem || false,
            rawSeconds: tx.rawSeconds,
            balanceAdjust: tx.balanceAdjust || null,
            data: tx,
            prevTx: prevTx
        }, {
            onRollback: () => {
                // [v9.0.5] 回滚：恢复旧值（或删除新建值），修正余额差量
                const idx = transactions.findIndex(t => t.id === tx.id);
                if (idx !== -1) {
                    transactions.splice(idx, 1);
                }
                if (snapshot) {
                    transactions.push({ ...snapshot });
                    markTransactionsDirty(); // [v9.28.0-perf]
                    // [v9.0.7] 同步恢复交易索引：用快照的 taskId/clientId/timestamp
                    // 如果快照的 taskId 与当前 tx.taskId 不一致（跨任务修改），需要先删旧再恢复
                    if (typeof removeFromTransactionIndex === 'function') {
                        removeFromTransactionIndex(tx.taskId, tx.clientId, tx.timestamp);
                    }
                    if (typeof addToTransactionIndex === 'function' && snapshot.taskId) {
                        addToTransactionIndex(snapshot);
                    }
                }
                // 余额差量：new 产生的效果 - old 产生的效果，取反实现回滚
                const newEffect = tx.type === 'earn' ? tx.amount : -tx.amount;
                const oldEffect = snapshot
                    ? (snapshot.type === 'earn' ? snapshot.amount : -snapshot.amount)
                    : 0;
                const delta = -(newEffect - oldEffect);
                if (typeof currentBalance === 'number') {
                    currentBalance += delta;
                }
                if (typeof updateAllUI === 'function') updateAllUI();
                console.log(`[DAL.updateTransaction] 已回滚交易 ${tx.id}，余额修正 ${delta}`);
            }
        });
        console.log('[DAL.updateTransaction] ✅ 已提交云函数');
    },

    // [v7.26.2] 批量更新同一任务下所有交易的 taskName（改名同步到云端）
    async renameTransactionTaskName(taskId, newTaskName) {
        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        callMutation('renameTransactionTaskName', {
            _openid: currentUid,
            taskId,
            newTaskName
        });
        console.log('[DAL.renameTransactionTaskName] ✅ 已提交云函数');
    },
    
    async deleteTransaction(txId) {
        console.log('[DAL.deleteTransaction] 开始删除交易:', txId);
        const currentUid = await this.getCurrentUid();
        if (!currentUid) throw new Error('未登录，无法删除交易');

        // [v9.0.5] 保存快照用于回滚：删除失败的交易应恢复
        const snapshot = transactions.find(t => t.id === txId) || null;

        callMutation('deleteTransaction', {
            _openid: currentUid,
            txId: txId
        }, {
            onRollback: () => {
                // [v9.0.5] 回滚：恢复被删除的交易，修正余额
                const idx = transactions.findIndex(t => t.id === txId);
                if (idx === -1 && snapshot) {
                    transactions.push({ ...snapshot });
                    markTransactionsDirty(); // [v9.28.0-perf]
                    // [v9.0.7] 同步恢复交易索引
                    if (typeof addToTransactionIndex === 'function' && snapshot.taskId) {
                        addToTransactionIndex(snapshot);
                    }
                    // 余额差量：earn 加 amount，spend 减 amount
                    const delta = snapshot.type === 'earn' ? snapshot.amount : -snapshot.amount;
                    if (typeof currentBalance === 'number') {
                        currentBalance += delta;
                    }
                    console.log(`[DAL.deleteTransaction] 已回滚交易 ${txId}，余额恢复 ${delta}`);
                }
                if (typeof updateAllUI === 'function') updateAllUI();
            }
        });
        console.log('[DAL.deleteTransaction] ✅ 已提交云函数');
    },
    
    /**
     * [v9.37.2] 按 taskId 删除该任务的全部云端交易（不依赖本地是否已加载）
     * 动机：deleteTask 原实现只删"本地已加载"的交易，未加载的历史交易会残留在云端变成
     *   孤儿记录——统计/余额继续计入，下次冷启动又以"历史记录"形式出现（用户视角=删了又回来）。
     * 做法：从云端按 taskId 分页枚举（只取 _id/txId），再逐条走既有 deleteTransaction 云函数通道
     *   （云端原子更新 cachedBalance/daily，语义与手动删除完全一致）。
     * 安全：tb_transaction 为自定义安全规则集合 → 查询必须显式带 _openid。
     */
    async deleteTransactionsByTaskId(taskId, options = {}) {
        const currentUid = await this.getCurrentUid();
        if (!taskId || !currentUid) return 0;
        const PAGE = 1000;
        const MAX_PAGES = options.maxPages || 20; // 上限 20000 条，防异常数据把枚举拖死
        const CONCURRENCY = 20;
        const txIds = [];
        for (let page = 0; page < MAX_PAGES; page++) {
            let res = null;
            try {
                res = await db.collection(TABLES.TRANSACTION)
                    .where({ _openid: currentUid, taskId })
                    .orderBy('_id', 'desc')
                    .skip(page * PAGE)
                    .limit(PAGE)
                    .field({ _id: true, txId: true })
                    .get();
            } catch (e) {
                console.warn(`[v9.37.2] [deleteTransactionsByTaskId] 第 ${page + 1} 页枚举失败，停止枚举:`, e?.message || e);
                break;
            }
            const docs = (res && res.data) || [];
            if (docs.length === 0) break;
            docs.forEach(d => { if (d.txId) txIds.push(d.txId); });
            if (docs.length < PAGE) break;
        }
        // 分批提交（callMutation 自带队列与失败重试，不阻塞 UI）
        for (let i = 0; i < txIds.length; i += CONCURRENCY) {
            txIds.slice(i, i + CONCURRENCY).forEach(txId => {
                try {
                    callMutation('deleteTransaction', { _openid: currentUid, txId });
                } catch (e) {
                    console.warn('[v9.37.2] [deleteTransactionsByTaskId] 提交删除失败:', txId, e?.message || e);
                }
            });
        }
        console.log(`[v9.37.2] [deleteTransactionsByTaskId] taskId=${taskId}：云端枚举到 ${txIds.length} 条，已提交删除`);
        return txIds.length;
    },

    // ========== RunningTask 操作 ==========
    runningCache: new Map(), // taskId -> _id
    
    // [v7.9.2] tb_running 使用预置规则，不需要手动 where
    async loadRunningTasks() {
        const currentUid = await this.getCurrentUid();
        if (!currentUid) {
            console.error('[DAL.loadRunningTasks] No UID!');
            return new Map();
        }
        
        // [v9.9.0] try-catch 保护：冷启动 SDK 未就绪时降级返回空 Map，避免 Promise.all 异常
        try {
            const res = await db.collection(TABLES.RUNNING).get();
        
        console.log('[DAL.loadRunningTasks] Found', res.data?.length, 'running tasks');
        
        this.runningCache.clear();
        const running = new Map();
        
        (res.data || []).forEach(doc => {
            const taskId = doc.taskId;
            // [v7.1.8] 优先使用顶层 isPaused 字段（updateRunningTask 更新的位置）
            // 如果 doc.data 存在，用它作为基础，但用顶层 isPaused 覆盖
            let data;
            if (doc.data) {
                data = { ...doc.data };
                // 顶层字段优先（这是 updateRunningTask 更新的位置）
                if (typeof doc.isPaused === 'boolean') {
                    data.isPaused = doc.isPaused;
                }
                if (typeof doc.accumulatedTime === 'number') {
                    data.accumulatedTime = doc.accumulatedTime;
                }
            } else {
                data = {
                    startTime: doc.startTime,
                    accumulatedTime: doc.accumulatedTime,
                    isPaused: doc.isPaused
                };
            }
            this.runningCache.set(taskId, doc._id);
            running.set(taskId, data);
        });
        
        return running;
        } catch (e) {
            console.error('[DAL.loadRunningTasks] 查询失败（冷启动 SD​K 可能未就绪）:', e?.message || e);
            return new Map();
        }
    },
    
    async startTask(taskId, data) {
        console.log('[DAL.startTask] 开始任务:', taskId);
        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        // [v9.0.2] 保存快照用于回滚
        const cachedRunning = this.runningCache.get(taskId);
        const __res = await callMutation('startTask', {
            _openid: currentUid,
            taskId,
            startTime: data.startTime,
            accumulatedTime: data.accumulatedTime || 0,
            isPaused: data.isPaused || false,
            // [v9.9.0] 改用 ??：data.clientId 为 null/false 时回退到全局 clientId（原 || 对 false/0 不回退）
            clientId: data.clientId ?? clientId,
            data
        }, {
            onRollback: () => {
                // 回滚：恢复之前的状态或清除
                if (cachedRunning) {
                    this.runningCache.set(taskId, cachedRunning);
                } else {
                    this.runningCache.delete(taskId);
                }
                if (typeof runningTasks !== 'undefined' && runningTasks && runningTasks.delete) {
                    runningTasks.delete(taskId);
                }
                if (typeof updateAllUI === 'function') updateAllUI();
                console.log(`[DAL.startTask] 已回滚 ${taskId} 的乐观启动`);
            }
        });
        // [v9.38.3] 本机开始的任务必须登记 runningCache（taskId → 云端 _id）：
        // 本机 watch add 事件带 clientId=本机（在 onChange 中被 clientId 拦截 continue），
        // 若这里不登记，另一台设备结束时下发的 remove 事件（doc 为空）就无法反查 taskId
        // → 本机 runningTasks 残留（现象："平板结束、手机仍在跑"）。
        if (__res && __res.id && typeof runningTasks !== 'undefined' && runningTasks && runningTasks.has(taskId)) {
            this.runningCache.set(taskId, __res.id);
            console.log(`[v9.38.3 DAL.startTask] runningCache 已登记: ${taskId} → ${__res.id}`);
        }
        console.log('[DAL.startTask] ✅ 已提交云函数');
    },

    async stopTask(taskId, taskDataSnapshot = null) {
        console.log('[DAL.stopTask] 停止任务:', taskId);
        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        // [v9.0.5] 修复 onRollback 快照：使用 taskData 而非 _id
        // - runningCache 存的是 _id 字符串（taskId -> _id），不能作为 runningTasks 的快照
        // - runningTasks 存的是 taskData（包含 startTime/accumulatedTime 等）
        // - 业务层（app-2.js:4804）已在 delete 之前取出 taskData，应作为参数传入
        const cachedTaskData = taskDataSnapshot || runningTasks.get(taskId);
        const cachedCacheId = this.runningCache.get(taskId);

        callMutation('stopTask', { _openid: currentUid, taskId }, {
            onRollback: () => {
                // [v9.0.5] 回滚：恢复 taskData 和 _id（保证 runningTasks 数据完整）
                if (cachedTaskData) {
                    if (typeof runningTasks !== 'undefined' && runningTasks && runningTasks.set) {
                        runningTasks.set(taskId, cachedTaskData);
                    }
                    if (cachedCacheId) {
                        this.runningCache.set(taskId, cachedCacheId);
                    }
                } else {
                    if (typeof runningTasks !== 'undefined' && runningTasks && runningTasks.delete) {
                        runningTasks.delete(taskId);
                    }
                    this.runningCache.delete(taskId);
                }
                if (typeof updateAllUI === 'function') updateAllUI();
                console.log(`[DAL.stopTask] 已回滚 ${taskId} 的乐观停止`);
            }
        });
        this.runningCache.delete(taskId);
        console.log('[DAL.stopTask] ✅ 已提交云函数');
    },

    // [v7.30.0] 服务端任务锁 - 跨设备互斥操作
    async lockTask(taskId) {
        try {
            const res = await app.callFunction({
                name: 'timebankTaskLock',
                data: {
                    action: 'lockTask',
                    data: { taskId, clientId, deviceId: clientId, _openid: currentUid }
                }
            });
            return res.result || { code: -1 };
        } catch (e) {
            console.error('[DAL.lockTask] 异常:', e);
            return { code: -1, message: e.message };
        }
    },

    async unlockTask(taskId) {
        try {
            const res = await app.callFunction({
                name: 'timebankTaskLock',
                data: {
                    action: 'unlockTask',
                    data: { taskId, clientId, _openid: currentUid }
                }
            });
            return res.result || { code: -1 };
        } catch (e) {
            console.error('[DAL.unlockTask] 异常:', e);
            return { code: -1, message: e.message };
        }
    },

    async checkTaskLock(taskId) {
        try {
            const res = await app.callFunction({
                name: 'timebankTaskLock',
                data: {
                    action: 'checkLock',
                    data: { taskId, _openid: currentUid }
                }
            });
            return res.result || { code: -1, locked: false };
        } catch (e) {
            console.error('[DAL.checkTaskLock] 异常:', e);
            return { code: -1, locked: false };
        }
    },

    async updateRunningTask(taskId, data) {
        console.log('[DAL.updateRunningTask] 更新运行中任务:', taskId);
        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        callMutation('updateRunningTask', {
            _openid: currentUid,
            taskId,
            startTime: data.startTime,
            accumulatedTime: data.accumulatedTime || 0,
            isPaused: data.isPaused === true,
            data
        });
        console.log('[DAL.updateRunningTask] ✅ 已提交云函数');
    },
    
    // ========== DailyChange 操作 ==========
    dailyCache: new Map(), // date -> _id
    
    async loadDailyChanges() {
        const currentUid = await this.getCurrentUid();
        if (!currentUid) {
            console.error('[DAL.loadDailyChanges] No UID!');
            return {};
        }
        
        // [v9.9.0] try-catch 保护：冷启动 SDK 未就绪时降级返回空对象，避免 Promise.all 异常
        try {
            const PAGE_SIZE = 1000;
            const MAX_PAGES = 10; // 最多支持 10000 天记录
        let allDocs = [];
        let lastDate = null;
        
        for (let page = 0; page < MAX_PAGES; page++) {
            let query = db.collection(TABLES.DAILY)
                .where({ _openid: currentUid });
            
            if (lastDate) {
                query = query.where({ date: _.lt(lastDate) });
            }
            
            const res = await query
                .orderBy('date', 'desc')
                .limit(PAGE_SIZE)
                .get();
            
            const docs = res.data || [];
            console.log(`[DAL.loadDailyChanges] Page ${page + 1}: got ${docs.length} records`);
            
            if (docs.length === 0) break;
            
            allDocs = allDocs.concat(docs);
            
            if (docs.length < PAGE_SIZE) break;
            
            lastDate = docs[docs.length - 1].date;
        }
        
        console.log('[DAL.loadDailyChanges] Total:', allDocs.length, 'daily records');
        
        this.dailyCache.clear();
        const daily = {};
        
        allDocs.forEach((doc, idx) => {
            // 调试：打印文档结构
            if (idx === 0) {
                console.log('[DAL.loadDailyChanges] 文档结构:', JSON.stringify(Object.keys(doc)));
                console.log('[DAL.loadDailyChanges] doc._id =', doc._id, ', doc.id =', doc.id);
            }
            
            const date = doc.date;
            const docId = doc._id || doc.id;
            this.dailyCache.set(date, docId);
            daily[date] = {
                earned: doc.earned || 0,
                spent: doc.spent || 0
            };
        });
        
            return daily;
        } catch (e) {
            console.error('[DAL.loadDailyChanges] 查询失败（冷启动 SDK 可能未就绪）:', e?.message || e);
            return {};
        }
    },
    
    async updateDailyChange(tx, reverse = false) {
        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        callMutation('updateDailyChange', {
            _openid: currentUid,
            type: tx.type,
            amount: tx.amount,
            timestamp: tx.timestamp,
            reverse
        });
    },
    
    // ========== 余额操作 ==========
    async updateCachedBalance(delta, absoluteValue = null) {
        const currentUid = await this.getCurrentUid();
        if (!currentUid) return;

        callMutation('updateCachedBalance', {
            _openid: currentUid,
            delta,
            absoluteValue
        });
        if (this.profileData) {
            if (absoluteValue !== null) {
                this.profileData.cachedBalance = absoluteValue;
            } else {
                this.profileData.cachedBalance = (this.profileData.cachedBalance || 0) + delta;
            }
        }
    },
    
    // [v9.0.1] 服务端权威重算：通过 tbMutation 云函数 recalculateBalance action
    // v9.0.0 前直接 db.collection().update() 会绕过云端原子性保证，与服务端权威写入架构冲突。
    async recalculateBalance() {
        try {
            const currentUid = await this.getCurrentUid();
            if (!currentUid) {
                console.warn('[DAL.recalculateBalance] 未登录，跳过');
                return 0;
            }
            const res = await app.callFunction({
                name: 'tbMutation',
                data: {
                    action: 'recalculateBalance',
                    data: { _openid: currentUid }
                    // [v9.0.5] 移除 clientId 冗余注入（v9.0.3 P2-2 遗漏：云函数不读取 clientId）
                }
            });
            const result = res.result || {};
            if (result.code === 0 && typeof result.balance === 'number') {
                if (this.profileData) {
                    this.profileData.cachedBalance = result.balance;
                }
                return result.balance;
            }
            console.warn('[DAL.recalculateBalance] 云函数返回异常:', result.code, result.message);
            return this.profileData?.cachedBalance || 0;
        } catch (e) {
            console.error('[DAL.recalculateBalance] 失败:', e.message);
            return this.profileData?.cachedBalance || 0;
        }
    },
    
    // ========== CloudBase 实时监听 ==========
    async subscribeAll() {
        // [v9.12.3] 互斥锁：防止并发重建 watch 导致 watch 泄漏与 WebSocket 雪崩
        if (__subscribeAllLock) {
            console.warn('[DAL.subscribeAll] 互斥锁占用，跳过并发重建');
            return;
        }
        __subscribeAllLock = true;
        try {
        // [v9.13.0 诊断] 记录调用源 + 栈
        const __subCallId = ++__subscribeAllCallSeq;
        const __subStack = (new Error().stack || '').split('\n').slice(1, 6).join(' | ');
        console.log(`[DAL.subscribeAll][call#${__subCallId}] 入口`);
        console.log(`[DAL.subscribeAll][call#${__subCallId}] 调用栈:`, __subStack);
        // [v8.2.2] 统一登录态检查：isLoggedIn() 与 subscribeAll() 使用同一套判断逻辑
        if (!isLoggedIn()) {
            console.warn('[DAL.subscribeAll] 未登录，跳过实时监听');
            return;
        }

        // [v8.2.2] 如果 hasLoginState() 返回 null 但 isLoggedIn 认为已登录，说明登录态分裂，主动刷新
        let loginState = auth.hasLoginState();
        if (!loginState) {
            console.warn('[DAL.subscribeAll] hasLoginState() 返回 null，尝试刷新登录态');
            loginState = await refreshLoginState();
            if (!loginState) {
                console.error('[DAL.subscribeAll] 刷新登录态后仍无效，无法建立 Watch');
                return;
            }
        }

        // [v9.0.11 修复] 预热 WebSocket：在建立 5 个 watch 之前，先做一次轻量查询
        // 强制 SDK 完成 WebSocket 握手、避免 5 个 watch 抢同一未就绪的 WebSocket
        // 根因：日志显示 5 个 watch 几乎同时（<100ms）建立并同时失败（wsclient.send timedout）
        // 解决方案：在 watch 之前先发一次查询，强制 SDK 准备 WebSocket
        try {
            // [v9.37.3] ★ 预热查询改为「仅冷连接时执行」
            // 实测：手机上这次 tb_profile 探测查询竟耗时 **2776ms**（平板 200~560ms），
            //   而它的唯一目的是"强制 SDK 完成 WebSocket 握手，避免 5 个 watch 抢未就绪连接"（v9.0.11 的修复）。
            //   但启动路径上 loadAll 刚刚成功跑完 8 次查询（7 页交易 + 4 张小表），连接必然已热，
            //   此时再探测纯属白等 → 跳过（非启动路径/久未加载时仍保留预热，失败重连兜底不变）。
            const __connWarm = window.__loadAllJustFinishedAt && (Date.now() - window.__loadAllJustFinishedAt < 10000);
            if (__connWarm) {
                console.log('[DAL.subscribeAll] 连接已热（刚完成全量加载），跳过预热查询，直接建 watch');
            } else {
                console.log('[DAL.subscribeAll] 预热 WebSocket...');
                await db.collection('tb_profile').limit(1).get();
                console.log('[DAL.subscribeAll] 预热完成，开始建 watch');
            }
        } catch (warmupErr) {
            // [v9.12.4] 预热查询失败说明 SDK/登录态不可用，必须让调用方知道失败
            console.error('[DAL.subscribeAll] 预热查询失败，无法建立 Watch:', warmupErr?.message);
            throw warmupErr;
        }

        // [v9.23.0] 错峰建 watch：5 个 watch 间加 50ms 间隔（200 → 50）
        // 9.22.0 测试：5 个 watch 间 50ms 间隔已足够错峰，更短可加快整体建立速度
        const __watchStaggerMs = 20;   // [v9.37.3] 50 → 20ms：仍足以错峰，5 个 watch 省约 120ms
        // [v6.6.0] 防止重复订阅：先取消现有订阅
        await this.unsubscribeAll();
        
        // [v6.6.1] 获取当前用户 UID，Watch 必须指定明确的查询条件
        const currentUid = await this.getCurrentUid();
        if (!currentUid) {
            console.error('[DAL.subscribeAll] 无法获取 UID，跳过实时监听');
            return;
        }
        
        console.log('[DAL.subscribeAll] 开始建立实时监听, UID:', currentUid);
        
        try {
            // 监听 Task 表
            watchers.task = db.collection(TABLES.TASK)
                .where({ _openid: currentUid })
                .watch({
                    onChange: (snapshot) => {
                        watchConnected.task = true;
                        // [v9.0.11-fix] 恢复心跳刷新：v8.2.17 移除后导致 watchdog 误判（连接活着但无事件）
                        // 业务事件本身就是"连接还活着"的最真实信号
                        watchLastEventTime.task = Date.now();
                        console.log('📡 [DAL] Task 变更:', snapshot.type);
                        // [v9.34.2] 回推去重：跟踪本次 snapshot 是否产生实质数据变更
                        let __meaningful = false;
                        for (const change of snapshot.docChanges) {
                            // [v9.38.2] 删除事件不带 doc（云端下发 Doc="{}" → SDK 解析为 undefined），
                            // 原实现在 remove 分支取 doc.taskId 会抛 TypeError，导致跨设备删除任务同步不到。
                            const doc = change.doc || {};
                            if (change.dataType === 'add') {
                                const task = doc.data;
                                if (task && !this.taskCache.has(task.id) && !tasks.some(t => t.id === task.id)) {
                                    this.taskCache.set(task.id, doc._id || doc.id);
                                    tasks.push(task);
                                    __meaningful = true; // [v9.34.2]
                                }
                            } else if (change.dataType === 'update') {
                                const task = doc.data;
                                if (task) {
                                    this.taskCache.set(task.id, doc._id || doc.id);
                                    const idx = tasks.findIndex(t => t.id === task.id);
                                    if (idx >= 0) {
                                        const existing = tasks[idx];
                                        // [v9.17.3] 字段保护：云端 watch update 事件可能携带的是"上一次 DAL.saveTask 的快照"，
                                        // 不一定包含本地刚改的字段（rebuildHabitStreak / completionCount++ 在 saveTask 之后才完成）。
                                        // 对关键字段做"取较大值"保护，避免云端旧值覆盖本地新值导致 UI 闪烁/回退。
                                        if (task.lastUsed !== undefined) {
                                            task.lastUsed = Math.max(existing.lastUsed || 0, task.lastUsed || 0);
                                        }
                                        if (existing.completionCount !== undefined && task.completionCount !== undefined) {
                                            task.completionCount = Math.max(existing.completionCount || 0, task.completionCount || 0);
                                        } else if (existing.completionCount !== undefined && task.completionCount === undefined) {
                                            // 云端快照未带该字段（极少见），保留本地新值
                                            task.completionCount = existing.completionCount;
                                        }
                                        if (existing.habitDetails && task.habitDetails) {
                                            // 保护 habitDetails.streak：本地刚 rebuildHabitStreak 过，streak 可能比云端快照大
                                            if (existing.habitDetails.streak !== undefined && task.habitDetails.streak !== undefined) {
                                                task.habitDetails.streak = Math.max(existing.habitDetails.streak || 0, task.habitDetails.streak || 0);
                                            }
                                            // 保护 habitDetails.lastCompletionDate：保留较新的时间戳
                                            const existingDate = existing.habitDetails.lastCompletionDate ? new Date(existing.habitDetails.lastCompletionDate).getTime() : 0;
                                            const taskDate = task.habitDetails.lastCompletionDate ? new Date(task.habitDetails.lastCompletionDate).getTime() : 0;
                                            if (existingDate > taskDate) {
                                                task.habitDetails.lastCompletionDate = existing.habitDetails.lastCompletionDate;
                                            }
                                        } else if (existing.habitDetails && !task.habitDetails) {
                                            // 云端快照未带 habitDetails（极少见），保留本地新值
                                            task.habitDetails = existing.habitDetails;
                                        }
                                        tasks[idx] = task;
                                        __meaningful = true; // [v9.34.2] 字段保护合并后替换，属实质变更
                                    } else {
                                        tasks.push(task);
                                        __meaningful = true; // [v9.34.2]
                                    }
                                }
                            } else if (change.dataType === 'remove') {
                                // [v9.38.2] 用 change.docId + taskCache 反查（删除事件无 doc）
                                let taskId = doc.taskId || doc.data?.id || doc.id;
                                if (!taskId) {
                                    const key = change.docId || doc._id || doc.id;
                                    if (key) {
                                        for (const [tid, cachedDocId] of this.taskCache.entries()) {
                                            if (cachedDocId === key) { taskId = tid; break; }
                                        }
                                    }
                                }
                                if (!taskId) { console.warn('📡 [DAL] 任务删除事件无法定位 taskId，已忽略:', change.docId || '(无 docId)'); continue; }
                                console.log('📡 [DAL] 任务删除:', taskId);
                                this.taskCache.delete(taskId);
                                tasks = tasks.filter(t => t.id !== taskId);
                                __meaningful = true; // [v9.34.2]
                            }
                        }
                        // [v9.34.2] 回推去重 + 防抖：仅实质变更才排程重渲染
                        if (__meaningful) {
                            __scheduleUpdateAllUIFromWatch();
                        }
                    },
                    onError: (err) => {
                        console.error('❌ [DAL] Task watch error:', err);
                        // [v9.12.1 修复] 关闭中时抑制级联：close() 内 SDK 触发 closeWithError → onError
                        if (__watchClosingAll) { console.warn('🔇 [DAL] 关闭中，抑制 Task watch onError'); return; }
                        // [v9.12.1 修复] 去抖 SDK 双发 onError（同一事件 SDK 可能调两次）
                        const __now = Date.now();
                        if (__now - (__watchLastErrorAt.task || 0) < 5000) { console.warn('🔇 [DAL] 抑制 Task watch 重复 onError'); return; }
                        __watchLastErrorAt.task = __now;
                        // [v7.37.3] 连接异常时需要重置 registered，因为 Watch 已失效需要重建
                        watchRegistered.task = false;
                        watchConnected.task = false;
                        watchLastEventTime.task = 0; // [v8.2.17] 连接驱动：错误时清零心跳
                        __markWatchFailure('sdk_timeout'); // [v9.0.10 完善] 标记降级状态（控制台仍输出 error，UI 状态指示器变黄/红）
                        scheduleWatchReconnect('task-error');
                    }
                });
            watchRegistered.task = true;
            watchRegistrationTime.task = Date.now();
            watchLastEventTime.task = Date.now(); // [v8.2.17] 连接驱动：注册成功后立即设心跳
            console.log('📡 [DAL] Task watch 已注册');
        } catch (e) {
            console.warn('[DAL.subscribeAll] Task watch 建立失败:', e.message);
            watchRegistered.task = false;
        }

        // [v9.0.11 修复] 错峰建 watch：Task 完成后等 200ms 再建 Transaction
        await new Promise(r => setTimeout(r, __watchStaggerMs));

        try {
            // 监听 Transaction 表
            // [v9.38.0] 恢复交易实时监听。实测：该用户交易 6286 条 > 平台单监听 5000 匹配上限
            // （日志 Exceed max docs number 5000），导致交易 Watch 长期建立失败，跨设备交易只能靠轮询。
            // 改按"滑动时间窗"订阅：近 30 天约 572 条，窗口内文档数稳态不随总量增长
            // （要撑到 5000 需 167 笔/天）；窗口起点每次重建监听时重算 → 自动向前滚动。
            // 窗口外的变更（补录旧日期等）由 reconcileCloudAfterWatch 的 6 小时全量对账兜底。
            const TRANSACTION_WATCH_WINDOW_DAYS = 30;
            const __txWinStartIso = new Date(Date.now() - TRANSACTION_WATCH_WINDOW_DAYS * 86400000).toISOString();
            watchers.transaction = db.collection(TABLES.TRANSACTION)
                .where({ _openid: currentUid, timestamp: _.gte(__txWinStartIso) })
                .watch({
                    onChange: (snapshot) => {
                        watchConnected.transaction = true;
                        // [v9.2.1] 事件驱动心跳：业务事件本身就是"连接还活着"的最真实信号
                        watchLastEventTime.transaction = Date.now();
                        console.log('📡 [DAL] Transaction 变更:', snapshot.type);
                        // [v9.34.2] 回推去重：跟踪本次 snapshot 是否产生实质数据变更
                        let __meaningful = false;
                        // [v9.43.x] 睡眠变更标记：在各 dataType 分支就地打标，不再回头读 change.doc
                        // （删除事件不带 doc，v9.38.2 已确认；集中读取会抛错或漏判）
                        let __sleepChanged = false;
                        for (const change of snapshot.docChanges) {
                            // [v9.38.2] 删除事件不带 doc（云端 Doc="{}" → undefined），此处兜底为空对象避免抛错
                            const doc = change.doc || {};
                            const tx = doc.data || {
                                id: doc.txId,
                                taskId: doc.taskId,
                                taskName: doc.taskName,
                                category: doc.category,
                                amount: doc.amount,
                                type: doc.type,
                                timestamp: doc.timestamp,
                                description: doc.description,
                                rawSeconds: doc.rawSeconds,
                                isStreakAdvancement: doc.isStreakAdvancement,
                                isSystem: doc.isSystem,
                                sleepData: doc.sleepData,
                                napData: doc.napData
                            };
                            // [v9.38.2] 删除事件无 doc → 用 change.docId + transactionCache 反查 txId
                            let txId = tx?.id || doc.txId;
                            if (!txId) {
                                const key = change.docId || doc._id || doc.id;
                                if (key) {
                                    for (const [cachedTxId, cachedDocId] of this.transactionCache.entries()) {
                                        if (cachedDocId === key) { txId = cachedTxId; break; }
                                    }
                                }
                            }
                            if (!txId) {
                                if (change.dataType === 'remove') {
                                    console.warn('📡 [DAL] 交易删除事件无法定位 txId，已忽略:', change.docId || '(无 docId)');
                                }
                                continue;
                            }

                            if (change.dataType === 'add') {
                                this.transactionCache.set(txId, doc._id || doc.id);
                                if (isImportMode) continue;
                                // [v9.34.2] O(1) 查重（原 some() O(N) 扫描）；命中 = 本机乐观更新已存在，回推无实质变更
                                if (__getTxById(txId)) continue;
                                transactions.unshift(tx);
                                markTransactionsDirty(); // [v9.28.0-perf]
                                __meaningful = true; // [v9.34.2]
                                if (tx.sleepData) __sleepChanged = true; // [v9.43.x]
                                const balanceDelta = tx.type === 'earn' ? tx.amount : -tx.amount;
                                currentBalance += balanceDelta;
                                // [v9.41.2] 跨设备完成通知（内部过滤系统交易/60秒新鲜度/会话去重；异常不影响同步）
                                try { notifyRemoteTaskCompletion(tx, doc); } catch (e) { console.warn('[跨设备通知] 异常（不影响同步）:', e); }
                                // [v9.1.0] dailyChanges 完全由云端 tb_daily 推送，客户端禁止本地写入
                                // 否则会与 Daily watch 的 add 事件竞态覆盖云端权威值
                                if (tx.taskId && typeof rebuildHabitStreak === 'function') {
                                    const habitTask = tasks.find(t => t.id === tx.taskId && t.isHabit);
                                    if (habitTask) rebuildHabitStreak(habitTask);
                                }
                            } else if (change.dataType === 'update') {
                                this.transactionCache.set(txId, doc._id || doc.id);
                                // [v9.34.2] O(1) 存在性判断（原 findIndex O(N) 扫描）
                                const __localTx = __getTxById(txId);
                                const idx = __localTx ? transactions.indexOf(__localTx) : -1;
                                if (idx >= 0) {
                                    transactions[idx] = tx;
                                    markTransactionsDirty(); // [v9.28.0-perf]
                                    __meaningful = true; // [v9.34.2]
                                } else if (tx) {
                                    transactions.unshift(tx);
                                    markTransactionsDirty(); // [v9.28.0-perf]
                                    __meaningful = true; // [v9.34.2]
                                    const balanceDelta = tx.type === 'earn' ? tx.amount : -tx.amount;
                                    currentBalance += balanceDelta;
                                }
                                if (tx.sleepData) __sleepChanged = true; // [v9.43.x]
                                if (tx.taskId && typeof rebuildHabitStreak === 'function') {
                                    const habitTask = tasks.find(t => t.id === tx.taskId && t.isHabit);
                                    if (habitTask) rebuildHabitStreak(habitTask);
                                }
                            } else if (change.dataType === 'remove') {
                                // [v9.34.2] O(1) 查重（原 find O(N) 扫描）
                                const existingTx = __getTxById(txId);
                                if (existingTx) {
                                    if (existingTx.sleepData) __sleepChanged = true; // [v9.43.x] 删除事件无 doc，用删除前本地对象判定
                                    const balanceDelta = existingTx.type === 'earn' ? -existingTx.amount : existingTx.amount;
                                    currentBalance += balanceDelta;
                                    transactions = transactions.filter(t => t.id !== txId);
                                    markTransactionsDirty(); // [v9.28.0-perf]
                                    __meaningful = true; // [v9.34.2]
                                    if (existingTx.taskId && typeof rebuildHabitStreak === 'function') {
                                        const habitTask = tasks.find(t => t.id === existingTx.taskId && t.isHabit);
                                        if (habitTask) rebuildHabitStreak(habitTask);
                                    }
                                }
                                this.transactionCache.delete(txId);
                            }
                        }
                        // [v10.0.0] 检测睡眠交易变更，触发睡眠UI刷新与缓存失效
                        // [v9.43.x] 改为使用循环内就地打的标记：删除事件无 doc，不能再读 c.doc.data
                        if (__sleepChanged) {
                            try {
                                if (typeof clearSleepHistoryCache === 'function') clearSleepHistoryCache();
                                if (typeof updateSleepCard === 'function') updateSleepCard();
                            } catch (e) {
                                console.warn('[睡眠UI] 刷新失败（不影响同步）:', e);
                            }
                        }

                        // [v9.34.2] 回推去重 + 防抖：仅实质变更才排程重渲染
                        // （本机操作回推被 txId 去重后零变化，乐观更新早已渲染，无需再刷）
                        if (__meaningful) {
                            __scheduleUpdateAllUIFromWatch();
                        }
                    },
                    onError: (err) => {
                        console.error('❌ [DAL] Transaction watch error:', err);
                        // [v9.12.1 修复] 关闭中时抑制级联：close() 内 SDK 触发 closeWithError → onError
                        if (__watchClosingAll) { console.warn('🔇 [DAL] 关闭中，抑制 Transaction watch onError'); return; }
                        // [v9.12.1 修复] 去抖 SDK 双发 onError（同一事件 SDK 可能调两次）
                        const __now = Date.now();
                        if (__now - (__watchLastErrorAt.transaction || 0) < 5000) { console.warn('🔇 [DAL] 抑制 Transaction watch 重复 onError'); return; }
                        __watchLastErrorAt.transaction = __now;
                        watchRegistered.transaction = false; // [v7.33.2] 连接异常时重置注册状态
                        watchConnected.transaction = false;
                        watchLastEventTime.transaction = 0; // [v8.2.17] 连接驱动：错误时清零心跳
                        __markWatchFailure('sdk_timeout'); // [v9.0.10 完善] 补全 5 处 onError 调用
                        scheduleWatchReconnect('transaction-error');
                    }
                });
            watchRegistered.transaction = true;
            watchRegistrationTime.transaction = Date.now();
            watchLastEventTime.transaction = Date.now(); // [v8.2.17] 连接驱动：注册成功后立即设心跳
            console.log('📡 [DAL] Transaction watch 已注册');
        } catch (e) {
            console.warn('[DAL.subscribeAll] Transaction watch 建立失败:', e.message);
            watchRegistered.transaction = false;
        }

        // [v9.0.11 修复] 错峰建 watch
        await new Promise(r => setTimeout(r, __watchStaggerMs));

        try {
            // 监听 RunningTask 表
            watchers.running = db.collection(TABLES.RUNNING)
                .where({ _openid: currentUid })
                .watch({
                    onChange: (snapshot) => {
                        watchConnected.running = true;
                        // [v9.0.11-fix] 恢复心跳刷新：v8.2.17 移除后导致 watchdog 误判
                        watchLastEventTime.running = Date.now();
                        console.log('📡 [DAL] Running 变更:', snapshot.type, '变更数:', snapshot.docChanges?.length);
                        // [v9.34.2] 回推去重：跟踪本次 snapshot 是否产生实质数据变更
                        let __meaningful = false;
                        for (const change of snapshot.docChanges) {
                            // [v9.38.2] 关键修复：删除类事件**不带 doc**。
                            // SDK 事件构造为 `doc: t.Doc && t.Doc !== "{}" ? JSON.parse(t.Doc) : void 0`
                            // —— 云端删除时下发 Doc="{}" → change.doc === undefined，
                            // 原实现 `doc.taskId` 直接抛 TypeError，整个 snapshot 处理中断：
                            // 跨设备"结束任务 / 删除任务 / 撤回记录"都同步不过来，只能等 5 分钟兜底补偿。
                            // 现改为：① doc 兜底为空对象（不再抛错）② 用 change.docId（SDK 始终提供）+ 缓存反查定位。
                            const doc = change.doc || {};
                            const taskId = doc.taskId || doc.data?.taskId;
                            const remoteClientId = doc.clientId || doc.data?.clientId;
                            const data = doc.data || {
                                startTime: doc.startTime,
                                accumulatedTime: doc.accumulatedTime || 0,
                                isPaused: doc.isPaused === true
                            };
                            // [v9.38.2] 删除事件：doc 为空时用 change.docId 从 runningCache(taskId→docId) 反查
                            const __resolvedTaskId = taskId || (function () {
                                const key = change.docId || doc._id || doc.id;
                                if (!key) return null;
                                for (const [tid, cachedDocId] of this.runningCache.entries()) {
                                    if (cachedDocId === key) return tid;
                                }
                                return null;
                            }).call(this);
                            if (!__resolvedTaskId) {
                                if (change.dataType === 'remove') {
                                    // [v9.38.3] 反查失败不再静默忽略：触发一次云端 running 全量对账
                                    // （兜住"跨版本残留映射 / docId 口径差异"等一切无法反查的情况）
                                    console.warn('📡 [DAL] Running remove 无法定位 taskId（触发云端对账兜底）:', change.docId || '(无 docId)');
                                    if (typeof __scheduleRunningReconcile === 'function') {
                                        __scheduleRunningReconcile('watch-remove-unresolved');
                                    }
                                }
                                continue;
                            }
                            console.log(`📡 [DAL] Running ${change.dataType}:`, __resolvedTaskId, 'remoteClientId:', remoteClientId, 'localClientId:', clientId);

                            if (change.dataType === 'add') {
                                // [v9.38.3] 关键修复：**先无条件登记 taskId→docId 映射，再做 clientId 判断**。
                                // 根因：本机开始任务时 watch add 事件带 clientId=本机，原实现在下面直接
                                //   continue → runningCache 永远没有该映射；当另一台设备结束该任务时，云端
                                //   硬删除下发 remove 事件（doc 为空）→ 反查 runningCache 失败 → 本机
                                //   runningTasks 残留（现象："平板结束、手机仍在跑 30 分钟不消失，重启才自愈"）。
                                const __docKey = doc._id || doc.id || change.docId;
                                if (__docKey) this.runningCache.set(__resolvedTaskId, __docKey);
                                // [v9.2.1] null-safe：旧数据无 clientId 字段时跳过"本机"判断，避免误判
                                if (remoteClientId && remoteClientId === clientId) {
                                    console.log(`🛡️ [DAL] 忽略 add 事件: 本机触发 (taskId=${__resolvedTaskId})`);
                                    continue;
                                }
                                console.log('📡 [DAL] 任务开始:', __resolvedTaskId, '(来自其他设备)');
                                if (!runningTasks.has(__resolvedTaskId)) {
                                    runningTasks.set(__resolvedTaskId, data);
                                }
                                __meaningful = true; // [v9.34.2] 非本机事件（本机已被 clientId 拦截 continue）
                            } else if (change.dataType === 'update') {
                                // [v9.38.3] 同上：映射登记提到 clientId 拦截之前（本机回声也要登记）
                                const __docKey = doc._id || doc.id || change.docId;
                                if (__docKey) this.runningCache.set(__resolvedTaskId, __docKey);
                                // [v9.2.1] null-safe：旧数据无 clientId 字段时跳过"本机"判断，避免误判
                                if (remoteClientId && remoteClientId === clientId) {
                                    console.log(`🛡️ [DAL] 忽略 update 事件: 本机触发 (taskId=${__resolvedTaskId})`);
                                    continue;
                                }
                                console.log('📡 [DAL] 任务状态更新:', __resolvedTaskId, data?.isPaused ? '(已暂停)' : '(运行中)', `(来自其他设备)`);
                                if (data) {
                                    runningTasks.set(__resolvedTaskId, data);
                                }
                                __meaningful = true; // [v9.34.2]
                            } else if (change.dataType === 'remove') {
                                // [v9.9.0] 本机触发的删除始终跳过：callMutation onRollback 可能临时恢复任务，
                                // 但云端最终的删除状态由 __onFloatingTimerAction 的云端权威逻辑收敛，Watch 不应再删
                                // [v9.38.2] 注意：删除事件通常没有 doc（也就没有 clientId），
                                //   本机自己结束时本地早已删除，这里的幂等删除同样安全。
                                if (remoteClientId && remoteClientId === clientId) {
                                    console.log(`🛡️ [DAL] 忽略 delete 事件: 本机触发 (taskId=${__resolvedTaskId})`);
                                    continue;
                                }
                                console.log('📡 [DAL] 任务停止:', __resolvedTaskId, '(来自其他设备)');
                                this.runningCache.delete(__resolvedTaskId);
                                runningTasks.delete(__resolvedTaskId);
                                // 注：本机悬浮窗/原生计时不做主动停止 —— 原生侧以云端为权威，
                                //     __onFloatingTimerAction 会在收到后续事件时因"云端无记录"自行丢弃并 ack（v9.3.2 防复活）。
                                __meaningful = true; // [v9.34.2]
                            }
                        }
                        // [v9.34.2] 回推去重 + 防抖：仅实质变更才排程重渲染
                        if (__meaningful) {
                            __scheduleUpdateAllUIFromWatch();
                        }
                    },
                    onError: (err) => {
                        console.error('❌ [DAL] Running watch error:', err);
                        // [v9.12.1 修复] 关闭中时抑制级联：close() 内 SDK 触发 closeWithError → onError
                        if (__watchClosingAll) { console.warn('🔇 [DAL] 关闭中，抑制 Running watch onError'); return; }
                        // [v9.12.1 修复] 去抖 SDK 双发 onError（同一事件 SDK 可能调两次）
                        const __now = Date.now();
                        if (__now - (__watchLastErrorAt.running || 0) < 5000) { console.warn('🔇 [DAL] 抑制 Running watch 重复 onError'); return; }
                        __watchLastErrorAt.running = __now;
                        watchRegistered.running = false; // [v7.33.2] 连接异常时重置注册状态
                        watchConnected.running = false;
                        watchLastEventTime.running = 0; // [v8.2.17] 连接驱动：错误时清零心跳
                        __markWatchFailure('sdk_timeout'); // [v9.0.10 完善] 标记降级状态
                        scheduleWatchReconnect('running-error');
                    }
                });
            watchRegistered.running = true;
            watchRegistrationTime.running = Date.now();
            watchLastEventTime.running = Date.now(); // [v8.2.17] 连接驱动：注册成功后立即设心跳
            console.log('📡 [DAL] Running watch 已注册');
        } catch (e) {
            console.warn('[DAL.subscribeAll] Running watch 建立失败:', e.message);
            watchRegistered.running = false;
        }

        // [v9.0.11 修复] 错峰建 watch
        await new Promise(r => setTimeout(r, __watchStaggerMs));

        try {
            // 监听 Profile 表
            watchers.profile = db.collection(TABLES.PROFILE)
                .where({ _openid: currentUid })
                .watch({
                    onChange: (snapshot) => {
                        watchConnected.profile = true;
                        // [v9.2.1] 事件驱动心跳：与 Task/Running/Transaction 一致，v8.2.17 反模式已废除
                        watchLastEventTime.profile = Date.now();
                        console.log('📡 [DAL] Profile 变更');
                        for (const change of snapshot.docChanges) {
                            // [v9.42.x-sync] 初始快照也要应用睡眠字段（修 B）：
                            // 旧实现只认 update → 新建 Watch 时错过当前云端睡眠状态/设置，
                            // 另一端断连重连后要等到下一次写入才收敛
                            if (change.dataType === 'init') {
                                const initDoc = change.doc || {};
                                const initSleepUpdated = (typeof reapplySleepFromProfileDoc === 'function')
                                    ? reapplySleepFromProfileDoc(initDoc, 'watch-init', false)
                                    : false;
                                if (initSleepUpdated) {
                                    updateSleepCardVisibility();
                                    updateSleepSettingsSummary();
                                    updateSleepCard();
                                }
                                continue;
                            }
                            if (change.dataType === 'update') {
                                // [v9.37.2] 同步 DAL.profileData：
                                //   原实现只更新全局 profileData，DAL.profileData 停留在启动快照，
                                //   导致 getAutoDetectProcessedDates / 设备名恢复 / 跨设备原始记录
                                //   聚合读到的永远是旧值
                                // [v9.38.1] 不再解包：云端 profile 已无 _.set() 包装体（自愈完成，实测 0 处残留）
                                const doc = change.doc;
                                profileData = doc;
                                DAL.profileData = doc;
                                // [v7.1.7] 通知设置已改为本地存储，不再从云端同步
                                setCategoryColors(doc.categoryColors || []);
                                setCollapsedCategories(doc.collapsedCategories || []);
                                deletedTaskCategoryMap = normalizeDeletedTaskCategoryMap(doc.deletedTaskCategoryMap);
                                // [v7.11.3] 监听睡眠配置/状态（跨设备实时同步）
                                // [v9.8.0] 重写：优先读 sleepSettingsShared / sleepStateShared（per-user 统一），回退 per-device
                                let sleepUpdated = false;
                                if (doc.sleepSettingsShared) {
                                    // [v9.8.0] 跨设备权威：force=true
                                    sleepUpdated = applySleepSettingsFromCloud(doc.sleepSettingsShared, 'watch', true) || sleepUpdated;
                                } else if (doc.deviceSleepSettings?.[currentDeviceId]) {
                                    // [v9.8.0] 回退：per-device（老版本兼容）
                                    // [Fix] 新设备场景下 localUpdated=0,若不 force 会被 v7.33.8 保护跳过
                                    //   导致用户看到默认值直到下次 saveSleepSettings。改为 force=true
                                    //   保证新设备/重装设备也能从云端 per-device 拉回正确配置
                                    sleepUpdated = applySleepSettingsFromCloud(doc.deviceSleepSettings[currentDeviceId], 'watch', true) || sleepUpdated;
                                }
                                if (doc.sleepStateShared) {
                                    // [v9.8.0] 跨设备权威：走 applySleepStateFromCloud（带 clientId 防回环 + 自动结算）
                                    sleepUpdated = applySleepStateFromCloud(doc.sleepStateShared, 'watch') || sleepUpdated;
                                } else if (doc.deviceSleepState?.[currentDeviceId]) {
                                    // [v9.8.0] 回退：per-device（老版本兼容）
                                    sleepUpdated = applySleepStateFromCloud(doc.deviceSleepState[currentDeviceId], 'watch') || sleepUpdated;
                                }
                                if (sleepUpdated) {
                                    updateSleepCardVisibility();
                                    updateSleepSettingsSummary();
                                    updateSleepCard();
                                }
                                // [v7.15.2] 金融系统跨设备同步（settings + ledger，统一监听）
                                if (doc.financeSettings || doc.interestLedger) {
                                    applyFinanceDataFromCloud(doc);
                                }
                                // [v7.15.3] 均衡模式跨设备实时同步
                                if (doc.balanceMode) {
                                    loadBalanceModeFromCloud(doc);
                                }
                                // [v9.34.0] turbo 模式跨设备实时同步
                                if (doc.turboMode || typeof loadTurboModeFromCloud === 'function') {
                                    loadTurboModeFromCloud(doc);
                                }
                                // [v9.34.2] 防抖排程（合并窗口内多次 profile 回推；本机保存回推的配置重应用开销也一并合并）
                                __scheduleUpdateAllUIFromWatch();
                            }
                        }
                    },
                    onError: (err) => {
                        console.error('❌ [DAL] Profile watch error:', err);
                        // [v9.12.1 修复] 关闭中时抑制级联：close() 内 SDK 触发 closeWithError → onError
                        if (__watchClosingAll) { console.warn('🔇 [DAL] 关闭中，抑制 Profile watch onError'); return; }
                        // [v9.12.1 修复] 去抖 SDK 双发 onError（同一事件 SDK 可能调两次）
                        const __now = Date.now();
                        if (__now - (__watchLastErrorAt.profile || 0) < 5000) { console.warn('🔇 [DAL] 抑制 Profile watch 重复 onError'); return; }
                        __watchLastErrorAt.profile = __now;
                        watchRegistered.profile = false; // [v7.33.2] 连接异常时重置注册状态
                        watchConnected.profile = false;
                        watchLastEventTime.profile = 0; // [v8.2.17] 连接驱动：错误时清零心跳
                        __markWatchFailure('sdk_timeout'); // [v9.0.10 完善] 补全 5 处 onError 调用
                        scheduleWatchReconnect('profile-error');
                    }
                });
            watchRegistered.profile = true;
            watchRegistrationTime.profile = Date.now();
            watchLastEventTime.profile = Date.now(); // [v8.2.17] 连接驱动：注册成功后立即设心跳
            console.log('📡 [DAL] Profile watch 已注册');
        } catch (e) {
            console.warn('[DAL.subscribeAll] Profile watch 建立失败:', e.message);
            watchRegistered.profile = false;
        }

        // [v9.0.11 修复] 错峰建 watch
        await new Promise(r => setTimeout(r, __watchStaggerMs));

        try {
            // [v7.1.8] 监听 Daily 表
            watchers.daily = db.collection(TABLES.DAILY)
                .where({ _openid: currentUid })
                .watch({
                    onChange: (snapshot) => {
                        // [v7.37.3] onChange 首次触发时才确认连接活跃
                        watchConnected.daily = true;
                        // [v9.0.11-fix] 恢复心跳刷新：v8.2.17 移除后导致 watchdog 误判
                        watchLastEventTime.daily = Date.now();
                        console.log('📡 [DAL] Daily 变更:', snapshot.type);
                        for (const change of snapshot.docChanges) {
                            // [v9.38.2] 删除事件不带 doc（Doc="{}" → undefined），原实现取 doc.date 会抛 TypeError
                            const doc = change.doc || {};
                            let date = doc.date;
                            if (!date && change.dataType === 'remove') {
                                const key = change.docId || doc._id || doc.id;
                                if (key) {
                                    for (const [cachedDate, cachedDocId] of this.dailyCache.entries()) {
                                        if (cachedDocId === key) { date = cachedDate; break; }
                                    }
                                }
                            }
                            if (!date) continue;
                            if (change.dataType === 'add' || change.dataType === 'update') {
                                this.dailyCache.set(date, doc._id || doc.id);
                                dailyChanges[date] = { earned: doc.earned || 0, spent: doc.spent || 0 };
                            } else if (change.dataType === 'remove') {
                                this.dailyCache.delete(date);
                                delete dailyChanges[date];
                            }
                        }
                        // [v9.34.2] 防抖排程（daily 事件均为云端权威推送，全部视为实质变更）
                        if (snapshot.docChanges && snapshot.docChanges.length > 0) {
                            __scheduleUpdateAllUIFromWatch();
                        }
                    },
                    onError: (err) => {
                        console.error('❌ [DAL] Daily watch error:', err);
                        // [v9.12.1 修复] 关闭中时抑制级联：close() 内 SDK 触发 closeWithError → onError
                        if (__watchClosingAll) { console.warn('🔇 [DAL] 关闭中，抑制 Daily watch onError'); return; }
                        // [v9.12.1 修复] 去抖 SDK 双发 onError（同一事件 SDK 可能调两次）
                        const __now = Date.now();
                        if (__now - (__watchLastErrorAt.daily || 0) < 5000) { console.warn('🔇 [DAL] 抑制 Daily watch 重复 onError'); return; }
                        __watchLastErrorAt.daily = __now;
                        watchRegistered.daily = false; // [v7.33.2] 连接异常时重置注册状态
                        watchConnected.daily = false;
                        watchLastEventTime.daily = 0; // [v8.2.17] 连接驱动：错误时清零心跳
                        __markWatchFailure('sdk_timeout'); // [v9.0.10 完善] 标记降级状态
                        scheduleWatchReconnect('daily-error');
                    }
                });
            // [v8.2.16] .watch() 调用成功（同步返回），立即标记已注册并记录时间
            watchRegistered.daily = true;
            watchRegistrationTime.daily = Date.now();
            watchLastEventTime.daily = Date.now(); // [v8.2.17] 连接驱动：注册成功后立即设心跳
            console.log('📡 [DAL] Daily watch 已注册');
        } catch (e) {
            console.warn('[DAL.subscribeAll] Daily watch 建立失败:', e.message);
            watchRegistered.daily = false; // [v7.33.2] 确保失败时重置
        }
        
        console.log('✅ [DAL] 所有表实时监听已启动');
        // [v9.22.S-DEBUG] T15: subscribeAll 完成（5 个 watch 全部建立，实时同步就绪）
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t15_subscribeDone = performance.now();
            // [v9.37.2] 实时就绪 = 冷启动终点：收起加载页、放行交互、播放入场动画
            try { __bootFinishLoadingPage(); } catch (e2) {}
            // 一次性输出完整启动画像
            __dumpBootProfile();
        } catch(e) {}
        // [v9.12.3] Watch 健康状态：检查是否全部 watch 注册成功
        const allRegistered = Object.keys(watchers).every(k => watchRegistered[k]);
        __setWatchHealth(allRegistered ? WATCH_HEALTH.HEALTHY : WATCH_HEALTH.DEGRADED);
        // [v9.2.3] 拆分"已连接/已同步"两态：subscribeAll 完成时仅标记 Watch 就绪
        // 旧行为：立即 setAuthStatus('已同步 ✅', 'status-online')，与 loadAll 是否完成无关 → 用户看到"已同步"但列表为空
        // 新行为：仅在 __dataLoaded 为 true 时才显示"已同步"，否则显示"已连接"
        if (typeof __dataLoaded !== 'undefined' && __dataLoaded) {
            setAuthStatus('已同步 ✅', 'status-online');
        } else {
            setAuthStatus('已连接', 'status-connecting');
        }
        updateWatchStatusUI(); // [v7.33.2] 更新监听状态显示（基于 watchRegistered 即时反馈）
        // [v9.0.10] 启动主动心跳保活：每 20s 一次极轻量查询，让 SDK WebSocket 保持活跃
        // 根因修复：CloudBase SDK v2 WebSocket 无流量 30s 自动断开，触发 pong timed out 循环
        __startWatchHeartbeat();
        // [v9.3.3 final] 启动综合状态显示器 5s 周期更新（让"X秒前"自然递减）
        __startSyncStatusTick();
        // [v9.3.3 旧版已废弃] __startNativeSyncStatusPolling → __startSyncStatusTick
        } finally {
            __subscribeAllLock = false;
        }
    },

    async unsubscribeAll() {
        // [v9.13.0 诊断] 记录调用源 + 栈
        const __unsubCallId = ++__unsubscribeAllCallSeq;
        const __unsubStack = (new Error().stack || '').split('\n').slice(1, 6).join(' | ');
        console.log(`[DAL.unsubscribeAll][call#${__unsubCallId}] 入口`);
        console.log(`[DAL.unsubscribeAll][call#${__unsubCallId}] 调用栈:`, __unsubStack);
        // [v9.12.3] Watch 健康状态：主动断开
        __setWatchHealth(WATCH_HEALTH.DISCONNECTED);
        // [v9.0.10] 停止主动心跳保活
        __stopWatchHeartbeat();
        // [v9.3.3 final] 停止综合状态显示器周期更新
        __stopSyncStatusTick();
        // [v9.3.3 旧版已废弃] __stopNativeSyncStatusPolling → __stopSyncStatusTick

        // [v9.2.3] unsubscribe 时重置数据加载标志 + 重连倒计时
        // 根因：重连场景下，旧的 __dataLoaded=true 会让 setAuthStatus 误判为"已同步"，
        //      但此时连接已断，UI 状态需要重置
        if (typeof __dataLoaded !== 'undefined') __dataLoaded = false;
        if (typeof __watchNextReconnectAt !== 'undefined') __watchNextReconnectAt = 0;

        // [v9.0.11-fix] 批量收集 close() Promise + 800ms 等待服务器 ACK
        // 根因：旧版只调 close()，没等服务器确认就清空 watcher，
        // 服务器继续推数据 → SDK 内部报 "no realtime listener found for watchId"
        const closePromises = [];
        // [v9.37.2] 统计"确有连接被关闭"的数量：决定是否需要切换冷却期（见下方说明）
        let __closedWatcherCount = 0;
        // [v9.12.1 修复] 设守卫：阻止 close() 期间 SDK 内部触发 onError → scheduleWatchReconnect 级联
        __watchClosingAll = true;
        for (const key of Object.keys(watchers)) {
            if (watchers[key]) {
                __closedWatcherCount++;
                // [v8.2.2] 致命修复：close() 在 WebSocket 损坏时可能永久挂起，添加超时保护
                try {
                    closePromises.push(
                        Promise.race([
                            Promise.resolve(watchers[key].close()).catch(() => {}),
                            new Promise((resolve) => setTimeout(resolve, 3000))
                        ])
                    );
                } catch (closeErr) {
                    console.warn(`[DAL.unsubscribeAll] ${key} close() 异常:`, closeErr.message);
                }
            }
        }
        // [v9.12.1 修复] ★ 核心修复：先等所有 close 完成，再 null 化 watcher
        // 根因：CloudBase SDK 需要在 watcher 引用存活时完成"unwatch"握手。
        //       若提前 null，SDK 收到 NEXT_EVENT 时找不到 handler → nextevent ignored
        //       服务器端检测不到监听者 → close 3001 "No Realtime Listeners"
        await Promise.all(closePromises);

        // [v9.12.1 修复] close 已全部完成，安全 null 化
        for (const key of Object.keys(watchers)) {
            watchers[key] = null;
        }
        // [v9.12.1 修复] close 已全部完成，安全移守卫
        __watchClosingAll = false;

        // [v9.37.2] ★ 冷却期条件化（冷启动提速核心修复）
        // 背景：该退避是"unsubscribe → subscribe 切换冷却期"（等服务器 unwatch ACK + WS 资源释放），
        //   仅在**确有活跃 watch 被关闭**时才需要。
        // 原实现无条件执行 [800,1200,1800,2700,4050]（合计 10550ms）——
        //   而 subscribeAll 内部每次都先 await unsubscribeAll()，导致**冷启动首次订阅**
        //   （watchers 全为 null、无任何连接要关）也白白空转 10.55s。
        // 实测：13.1s 的"HTML→实时就绪"里 10.44s 全是这段空转（见 v9.37.2 技术日志）。
        // 修复：只有真的关了 watch（重连/重建场景）才走完整退避；否则仅让出 50ms 防止 SDK 内部竞态。
        if (__closedWatcherCount > 0) {
            const __unsubDelays = [800, 1200, 1800, 2700, 4050];
            for (const __unsubMs of __unsubDelays) {
                await new Promise((r) => setTimeout(r, __unsubMs));
            }
        } else {
            await new Promise((r) => setTimeout(r, 50));
        }

        // [v7.33.2] 重置两层状态：registered + connected
        for (const key of Object.keys(watchers)) {
            if (watchRegistered.hasOwnProperty(key)) {
                watchRegistered[key] = false;
            }
            if (watchConnected.hasOwnProperty(key)) {
                watchConnected[key] = false;
            }
            // [v7.30.0] 重置心跳时间
            if (watchLastEventTime.hasOwnProperty(key)) {
                watchLastEventTime[key] = 0;
            }
            // [v8.2.16] 重置注册时间
            if (watchRegistrationTime.hasOwnProperty(key)) {
                watchRegistrationTime[key] = 0;
            }
        }
    },

    // [v7.28.0] 增量同步：从云函数获取 lastSyncAt 之后有更新的交易记录
    // 依赖云函数 timebankSync（action: getDelta）
    // 返回值语义：Array = 成功（可为空数组）；null = 云函数不可用，调用方应降级到全量同步
    // [v7.30.1] 增加云函数可用性缓存，避免每次 Watch 重建都尝试调用不存在的云函数
    // [v9.0.11-fix] 修复 currentUid is not defined：在函数顶部显式 await 获取
    _cloudFunctionAvailable: null,  // null=未知，true=可用，false=不可用
    /**
     * [v9.37.0] 方案 C：前端直连数据库的增量拉取（不经云函数）
     * 依据：tb_transaction.timestamp 为 ISO 字符串（实测 7045/7045 一致），字典序即时间序，
     *      且已建 (_openid, timestamp) 索引；安全规则「仅创建者可读写」自动限定当前用户。
     * 收益：省掉每轮云函数调用（10 秒轮询下约 8640 次/天 → 0），延迟更可控。
     * 返回：Array（成功，可为空数组）/ null（失败，调用方回退云函数通道）
     */
    async _fetchDeltaDirect(lastSyncAt, uid) {
        try {
            const ms = Number(lastSyncAt) || 0;
            const iso = new Date(ms).toISOString();
            // 注意：tb_transaction 使用自定义安全规则，查询必须显式带 _openid（与 fetchRunningDelta 一致）
            const res = await db.collection(TABLES.TRANSACTION)
                .where({ _openid: uid, timestamp: db.command.gte(iso) })
                .orderBy('timestamp', 'asc')
                .limit(200)
                .get();
            const docs = res.data || [];
            if (docs.length > 0) {
                console.log(`[DAL.fetchDelta][直连] 获取到 ${docs.length} 条增量记录 (since ${new Date(ms).toLocaleTimeString()})`);
            }
            return docs;
        } catch (e) {
            console.warn('[DAL.fetchDelta][直连] 失败，回退云函数通道:', e?.message || e);
            return null;
        }
    },

    async fetchDelta(lastSyncAt) {
        if (!isLoggedIn()) return null;

        // [v9.0.11-fix] 修复：原代码在 catch 块前引用了未声明的 currentUid（自由变量）
        // 统一使用 await this.getCurrentUid() 获取，缺失则降级到全量同步
        const currentUid = await this.getCurrentUid();
        if (!currentUid) {
            console.warn('[DAL.fetchDelta] 未登录或 UID 缺失，跳过增量同步');
            return null;
        }

        // [v9.37.0] 方案 C：优先直连增量（零云函数成本）；失败再走原云函数通道
        const direct = await this._fetchDeltaDirect(lastSyncAt, currentUid);
        if (direct !== null) return direct;

        // [v7.30.1] 快速路径：已知云函数不可用时直接返回 null
        if (this._cloudFunctionAvailable === false) {
            console.log('[DAL.fetchDelta] 云函数已知不可用，跳过调用');
            return null;
        }

        try {
            const result = await app.callFunction({
                name: 'timebankSync',
                data: {
                    action: 'getDelta',
                    data: { lastSyncAt: lastSyncAt || 0, _openid: currentUid }
                }
            });
            const res = result?.result;
            if (res?.code === 0 && Array.isArray(res.delta)) {
                if (res.count > 0) {
                    console.log(`[DAL.fetchDelta] 获取到 ${res.count} 条增量记录 (since ${new Date(lastSyncAt).toLocaleTimeString()})`);
                }
                // [v7.30.1] 标记云函数可用
                this._cloudFunctionAvailable = true;
                return res.delta; // 成功：[] 表示无新记录，[...] 表示有新记录
            }
            console.warn('[DAL.fetchDelta] 云函数返回异常:', res?.code, res?.message);
            return null; // 失败
        } catch (e) {
            // 云函数未部署（函数不存在）时会抛异常，静默处理
            if (!e.message?.includes('not found') && !e.message?.includes('ResourceNotFound')) {
                console.warn('[DAL.fetchDelta] 增量同步失败:', e.message);
            } else {
                // [v7.30.1] 明确标记云函数不可用
                console.log('[DAL.fetchDelta] 云函数未部署，标记为不可用');
                this._cloudFunctionAvailable = false;
            }
            return null; // 失败：调用方应降级到全量同步
        }
    },

    // [v9.3.2] Bug 2 修复：增量同步 tb_running
    // 根因：reconcileCloudAfterWatch 走 fetchDelta 路径时只合并 transactions，
    //      tb_running 的变更必须等 30 分钟全量窗口或 watch 推送，跨设备延迟严重
    // 修复：新增 fetchRunningDelta，通过 db.collection(TABLES.RUNNING).where(_updateTime > lastSyncAt) 增量拉取
    // 配合 G：云函数 startTask/stopTask 写 _updateTime + 索引
    async fetchRunningDelta(lastSyncAt) {
        if (!isLoggedIn()) return null;

        const currentUid = await this.getCurrentUid();
        if (!currentUid) {
            console.warn('[DAL.fetchRunningDelta] 未登录或 UID 缺失，跳过增量同步');
            return null;
        }

        try {
            // [v9.37.0] 同源修复：_updateTime 字段全库不存在（实测 tb_running 3/3 缺失），
            // 原增量条件恒为空 → 跨设备「运行中任务」同步实际无效。
            // tb_running 体量极小（每用户 0-3 条），改为全量拉取 + upsert 合并，既不会漏也不贵。
            const res = await db.collection(TABLES.RUNNING)
                .where({ _openid: currentUid })
                .limit(50)
                .get();

            const docs = res.data || [];
            if (docs.length > 0) {
                console.log(`[DAL.fetchRunningDelta] 获取到 ${docs.length} 条 running 增量 (since ${new Date(lastSyncAt).toLocaleTimeString()})`);
            }
            return docs;
        } catch (e) {
            console.warn('[DAL.fetchRunningDelta] 增量同步失败:', e.message);
            return null;
        }
    },

    // [v8.2.16] 新增：获取云端最新交易更新时间戳，用于新鲜度检测
    async getLatestTransactionUpdateTime() {
        if (!isLoggedIn()) return 0;
        
        try {
            // [v9.37.0] 同步修复：改按业务字段 timestamp 取最新
            // （_updateTime 全库不存在，原查询恒为空 → 该函数一直返回 0，新鲜度检测失效）
            const res = await db.collection(TABLES.TRANSACTION)
                .where({ _openid: await this.getCurrentUid() })
                .orderBy('timestamp', 'desc')
                .limit(1)
                .field({ timestamp: true })
                .get();

            if (res?.data?.length > 0 && res.data[0].timestamp) {
                const updateTime = new Date(res.data[0].timestamp).getTime();
                console.log(`[DAL.getLatestTransactionUpdateTime] 云端最新交易时间: ${new Date(updateTime).toLocaleTimeString()}`);
                return updateTime;
            }
            return 0;
        } catch (e) {
            console.warn('[DAL.getLatestTransactionUpdateTime] 查询失败:', e.message);
            return 0;
        }
    },

    // [v7.31.3-removed] writeTransactionSafe 已移除
    // 客户端改为直接写入数据库，不再通过云函数幂等写入
    // 防重复依赖：1) 唯一交易ID 2) Watch监听去重 3) 本地写入追踪
    
    // ========== 完整加载 ==========
    async loadAll(options = {}) {
        // [v9.34.2] 会话号：任何全量加载/导入都递增，使进行中的后台续载立即失效
        this.__loadAllSession = (this.__loadAllSession || 0) + 1;
        // [v9.37.2] progressive 渐进加载已下线：loadAll 一律全量
        // （loadAllTransactions 内部已改为并行分页 + 完整性校验，全量耗时接近单页往返）
        // [v9.13.0 诊断] 记录调用源 + 栈
        const __loadAllCallId = ++__loadAllCallSeq;
        const __loadAllStack = (new Error().stack || '').split('\n').slice(1, 6).join(' | ');
        console.log(`🔄 [DAL] 开始加载所有数据... (call#${__loadAllCallId})`);
        console.log(`🔄 [DAL.loadAll][call#${__loadAllCallId}] 调用栈:`, __loadAllStack);
        setAuthStatus('加载中...', 'status-syncing');

        // [v7.9.0] 获取当前 UID 用于诊断
        const currentUid = await this.getCurrentUid();
        console.log('🔄 [DAL.loadAll] 当前 UID:', currentUid);
        
        let profile, loadedTasks, loadedTransactions, loadedRunning, loadedDaily;
        let loadErr = null;
        const MAX_LOAD_RETRIES = 2;
        for (let loadAttempt = 0; loadAttempt < MAX_LOAD_RETRIES; loadAttempt++) {
            loadErr = null;
            try {
                [profile, loadedTasks, loadedTransactions, loadedRunning, loadedDaily] = await Promise.all([
                    this.loadProfile(),
                    this.loadAllTasks(),
                    this.loadAllTransactions(),
                    this.loadRunningTasks(),
                    this.loadDailyChanges()
                ]);
                if (loadAttempt > 0) {
                    console.log(`✅ [DAL.loadAll] 第 ${loadAttempt + 1} 次重试成功`);
                }
                break;
            } catch (e) {
                loadErr = e;
                // [v9.14.1] 鉴权类错误（如首次启动 token 未就绪）进行短暂重试
                if (isUnauthenticatedError(e) && loadAttempt < MAX_LOAD_RETRIES - 1) {
                    console.warn(`[DAL.loadAll] 鉴权错误，500ms 后第 ${loadAttempt + 2} 次重试...`);
                    await new Promise(r => setTimeout(r, 500));
                } else {
                    break;
                }
            }
        }
        if (loadErr) {
            // [v9.12.4] 任一云端查询失败即认为全量加载失败，调用方需触发恢复
            console.error('[DAL.loadAll] 云端数据加载失败:', loadErr);
            setAuthStatus('同步失败', 'status-error');
            return false;
        }
        
        // [v7.9.0] 详细诊断日志
        console.log('🔄 [DAL.loadAll] 加载结果:', {
            profileExists: !!profile,
            tasksCount: loadedTasks?.length || 0,
            transactionsCount: loadedTransactions?.length || 0,
            runningCount: loadedRunning?.size || 0
        });
        
        if (!profile) {
            throw new Error('Profile 不存在，请先导入数据');
        }
        
        // [v7.32.0-fix] 关键修复：当云端数据为空时，尝试从本地缓存恢复
        // 这解决了离线场景或网络问题导致的数据丢失
        let finalTasks = loadedTasks;
        let finalTransactions = loadedTransactions;
        
        // [v7.32.0-fix] 检查是否需要从本地缓存恢复
        const isCloudDataEmpty = loadedTasks.length === 0 && loadedTransactions.length === 0;
        const hasLocalCache = USE_LOCAL_CACHE && localStorage.getItem('timeBankData');
        
        if (isCloudDataEmpty && hasLocalCache) {
            console.warn('⚠️ [DAL.loadAll] 云端数据为空，尝试从本地缓存恢复...');
            try {
                const localData = JSON.parse(localStorage.getItem('timeBankData'));
                if (localData) {
                    const localTxCount = localData.transactions?.length || 0;
                    const localTaskCount = localData.tasks?.length || 0;
                    
                    if (localTxCount > 0 || localTaskCount > 0) {
                        console.log(`✅ [DAL.loadAll] 从本地缓存恢复: ${localTaskCount}个任务, ${localTxCount}条交易`);
                        finalTasks = localData.tasks || [];
                        finalTransactions = localData.transactions || [];
                        
                        // [通知治理] 原「数据恢复」提示为死调用（type=info 从未生效），已删除
                    }
                }
            } catch (e) {
                console.error('❌ [DAL.loadAll] 本地缓存恢复失败:', e);
            }
        }
        
        // [v7.9.6] 详细诊断：如果数据为空，输出诊断信息
        if (loadedTransactions.length === 0 && finalTransactions.length === 0) {
            console.warn('⚠️ [DAL.loadAll] 云端交易记录为空');
            console.warn('⚠️ [DAL.loadAll] 这可能是新用户或网络问题，UID:', await this.getCurrentUid());
        }
        
        if (loadedTasks.length === 0 && finalTasks.length === 0) {
            console.warn('⚠️ [DAL.loadAll] 云端任务列表为空');
        }
        
        // [v7.9.0] 关键检查：如果所有数据都为空，这是异常情况
        if (finalTasks.length === 0 && finalTransactions.length === 0) {
            console.error('❌ [DAL.loadAll] 严重：云端和本地都没有数据！');
            console.error('❌ [DAL.loadAll] UID:', await this.getCurrentUid());
            // 显示错误提示
            setTimeout(() => {
                showToast('❌ 数据加载失败：无法从云端或本地加载数据，请检查网络连接后刷新页面');
            }, 1000);
        }

        const localRunningSize = runningTasks.size;
        console.log(`[DAL.loadAll] runningTasks 检查: localSize=${localRunningSize}, cloudSize=${loadedRunning?.size || 0}`);

        // [v8.2.16] 新鲜度保护：如果本地已有数据，执行智能合并而非直接覆盖
        // 修复：防止全量同步时用旧云端数据覆盖本地新数据
        const localTxCount = transactions.length;
        const localTaskCount = tasks.length;
        const hasLocalData = localTxCount > 0 || localTaskCount > 0;
        
        // profile 始终应用（配置数据通常以云端为准）
        profileData = profile;
        
        if (hasLocalData && !isCloudDataEmpty) {
            console.log(`[v8.2.16][DAL.loadAll] 本地已有数据，执行智能合并 (本地: ${localTaskCount}任务/${localTxCount}交易, 云端: ${loadedTasks.length}任务/${loadedTransactions.length}交易)`);
            
            // 计算本地和云端最新时间戳，判断哪个更新
            const localMaxTxTime = transactions.length > 0 
                ? Math.max(...transactions.map(t => t._updateTime || t.timestamp || 0)) 
                : 0;
            const cloudMaxTxTime = loadedTransactions.length > 0 
                ? Math.max(...loadedTransactions.map(t => {
                    if (t._updateTime) return new Date(t._updateTime).getTime();
                    return t.timestamp || 0;
                })) 
                : 0;
            
            console.log(`[v8.2.16][DAL.loadAll] 时间戳比较: 本地最新=${localMaxTxTime > 0 ? new Date(localMaxTxTime).toLocaleTimeString() : '无'}, 云端最新=${cloudMaxTxTime > 0 ? new Date(cloudMaxTxTime).toLocaleTimeString() : '无'}`);
            
            // 使用 mergeTransactionDelta 执行智能合并（时间戳获胜）
            // 需要将云端交易包装成 getDelta 返回的格式
            const cloudTxAsDelta = loadedTransactions.map(t => ({
                data: t,
                _updateTime: t._updateTime,
                txId: t.id,
                taskId: t.taskId,
                taskName: t.taskName,
                category: t.category,
                amount: t.amount,
                type: t.type,
                timestamp: t.timestamp,
                description: t.description
            }));
            mergeTransactionDelta(cloudTxAsDelta);
            
            // 使用 mergeTasksSmart 执行任务智能合并
            mergeTasksSmart(loadedTasks);
            
            console.log(`[v8.2.16][DAL.loadAll] 智能合并完成: ${tasks.length}任务, ${transactions.length}交易`);
        } else {
            // 本地无数据或云端数据为空，直接应用（原有逻辑）
            console.log(`[DAL.loadAll] 本地无数据或云端为空，直接应用云端数据`);
            tasks = finalTasks;
            transactions = finalTransactions;
            markTransactionsDirty(); // [v9.28.0-perf]
        }

        // [v10.0.0] transactions 数组重建后，清除睡眠历史缓存（下次 getSleepHistory 从最新 transactions 过滤）
        if (typeof clearSleepHistoryCache === 'function') clearSleepHistoryCache();

        // [v9.0.9] runningTasks 由云端作为唯一权威源
        // 本地内存中的 runningTasks 在 applyDataState 后可能为空或残留旧状态
        // DAL.loadAll 时直接用云端数据覆盖，不再与本地合并
        // [v9.24.2] 防复活保护：过滤掉 stopTask 静默期内的任务
        // 根因：stopTask 的 callMutation 因网络异常入重试队列时，云端文档尚未删除，
        //       loadAll 全量同步会把它拉回来覆盖本地已删除的状态，导致任务复活。
        console.log(`[DAL.loadAll] [v9.0.9] 应用云端 runningTasks: ${loadedRunning?.size || 0} 个`);
        if (loadedRunning && loadedRunning.size > 0 && typeof __stopTaskSilenceUntil !== 'undefined') {
            for (const [taskId] of loadedRunning) {
                if (__stopTaskSilenceUntil.has(taskId) && Date.now() < __stopTaskSilenceUntil.get(taskId)) {
                    loadedRunning.delete(taskId);
                    console.log(`[v9.24.2 DAL.loadAll] 过滤静默期任务: ${taskId}`);
                }
            }
        }
        runningTasks = loadedRunning || new Map();

        dailyChanges = loadedDaily;

        // [v9.1.0] dailyChanges 首次自动迁移：云端 tb_daily 为空但本地有 dailyChanges 时
        // 把本地 dailyChanges 一次性推到云端（仅执行一次）
        // 失败必须用户感知：弹错误通知，禁止降级
        await this._migrateDailyChangesIfNeeded(loadedDaily);

        // [v7.32.0-fix] 如果从本地缓存恢复了数据，触发同步到云端
        if (isCloudDataEmpty && hasLocalCache && (finalTransactions.length > 0 || finalTasks.length > 0)) {
            console.log('[DAL.loadAll] 从本地缓存恢复数据，将在后台同步到云端...');
            setTimeout(async () => {
                try {
                    // [v9.0.10 修复] 后台同步：使用静默模式，不弹"数据导入中"模态框
                    // 原因：用户没有主动触发导入，看到模态框会困惑；如果云端 hang 住模态框会卡住
                    const snapshot = getAppState();
                    const __prevSilentMode = window.__tbImportSilentMode;
                    window.__tbImportSilentMode = true;
                    try {
                        await this.importFromBackup(snapshot);
                    } finally {
                        window.__tbImportSilentMode = __prevSilentMode;
                    }
                    console.log('✅ [DAL.loadAll] 本地数据已成功同步到云端');
                } catch (e) {
                    console.error('❌ [DAL.loadAll] 同步到云端失败:', e);
                }
            }, 2000); // 延迟2秒，确保UI已更新
        }
        
        // [v9.0.0] 刷新离线变更队列
        flushMutationQueue().catch(err => {
            console.error('[DAL.loadAll] 离线变更刷新异常:', err);
        });
        
        // [v9.0.0] 余额从 profile.cachedBalance 读取，不再全量重算
        currentBalance = profile.cachedBalance || 0;
        console.log(`💰 [DAL.loadAll] 余额从缓存恢复: ${currentBalance} (${Math.round(currentBalance/60)}分钟)`);

        // [v9.2.1] 抽取公共：消除 3 处重复
        __fixCompletionCount(this.saveTask.bind(this), { logSuffix: '-loadAll' });

        // [v7.1.7] 通知设置已改为本地存储，不再从云端加载
        setCategoryColors(profile.categoryColors || []);
        setCollapsedCategories(profile.collapsedCategories || []);
        deletedTaskCategoryMap = normalizeDeletedTaskCategoryMap(profile.deletedTaskCategoryMap);
        
        // [v9.14.2] categoryOrder 默认云端统一（profile.categoryOrderCloud）
        // 本地开关关闭时使用云端排序；开关开启时使用本地 categoryOrderLocal
        if (!profileData) profileData = {};
        profileData.categoryOrderCloud = profile.categoryOrderCloud || profileData.categoryOrderCloud || { earn: [], spend: [] };
        if (!profileData.categoryOrderCloud.earn) profileData.categoryOrderCloud.earn = [];
        if (!profileData.categoryOrderCloud.spend) profileData.categoryOrderCloud.spend = [];
        // 默认云端统一；localOnly=false 时使用云端
        if (typeof profileData.categoryOrderLocalOnly === 'undefined') {
            profileData.categoryOrderLocalOnly = false;
        }
        // 同步一个本地分支（仅在开关开启时使用）
        try {
            const savedLocal = localStorage.getItem('categoryOrderLocal');
            profileData.categoryOrderLocal = savedLocal ? JSON.parse(savedLocal) : { earn: [], spend: [] };
        } catch (e) {
            profileData.categoryOrderLocal = { earn: [], spend: [] };
        }

        // [v9.15.1] 跨端同步：读取云端推荐模式（最近/推荐）。云端优先，缺失时保留 localStorage 已有值。
        // 数据迁移：v9.15.0 之前的用户仅有 localStorage 兜底，登录云端后自动将本地模式上云一次。
        if (profile.recommendMode && typeof profile.recommendMode === 'object') {
            const remoteEarn = profile.recommendMode.earn === 'recommend' ? 'recommend' : 'recent';
            const remoteSpend = profile.recommendMode.spend === 'recommend' ? 'recommend' : 'recent';
            recommendMode = { earn: remoteEarn, spend: remoteSpend };
            try { localStorage.setItem('tb_recommendation_mode', JSON.stringify(recommendMode)); } catch (e) {}
        }
        profileData.recommendMode = { earn: recommendMode.earn, spend: recommendMode.spend };

        // [v9.24.0] 跨端同步：读取云端推荐权重（纯云端，不再依赖 localStorage）
        // 缺失时 recommendWeights 保持 null（由 _getNormalizedRecommendWeights 用默认值兜底）
        if (profile.recommendWeights && typeof profile.recommendWeights === 'object') {
            recommendWeights = _sanitizeRecommendWeights(profile.recommendWeights);
        }

        // [v9.15.1] 同步推荐模式切换按钮的视觉状态（云端加载可能晚于 initRecommendUI）
        if (typeof _updateRecommendToggleUI === 'function') {
            _updateRecommendToggleUI('earn');
            _updateRecommendToggleUI('spend');
        }
        // [v9.24.0] 同步权重滑块的视觉状态（云端值可能晚于 initRecommendUI）
        if (typeof updateRecommendWeightUI === 'function') {
            updateRecommendWeightUI();
        }
        // 如果当前是推荐模式，触发一次推荐任务渲染（让首屏直接显示推荐而非最近）
        if ((recommendMode.earn === 'recommend' || recommendMode.spend === 'recommend') && typeof recomputeRecommendations === 'function') {
            try { recomputeRecommendations(); } catch (e) { console.warn('[DAL.loadAll] recomputeRecommendations 失败:', e); }
        }
        
        // [v7.9.6] 云端分设备同步方案：
        // 设置加载逻辑移至 initScreenTimeSettings() 和 initSleepSettings()
        // DAL.loadAll 只负责将 profile 数据准备好，供后续 init 函数使用
        // 这里只做分类设置的恢复（所有设备共享）
        
        // [v7.2.4] 从云端统一位置恢复屏幕时间分类设置（所有设备共享）
        // [v7.11.2] 修复：只有当 localStorage 中已有完整设置时才更新分类
        // 避免在 localStorage 为空时写入不完整的对象导致 enabled 丢失
        if (profile.screenTimeCategories) {
            const existingSTS = localStorage.getItem('screenTimeSettings');
            if (existingSTS && existingSTS !== '{}') {
                try {
                    const localSTS = JSON.parse(existingSTS);
                    if (profile.screenTimeCategories.earnCategory !== undefined) {
                        localSTS.earnCategory = profile.screenTimeCategories.earnCategory;
                    }
                    if (profile.screenTimeCategories.spendCategory !== undefined) {
                        localSTS.spendCategory = profile.screenTimeCategories.spendCategory;
                    }
                    localStorage.setItem('screenTimeSettings', JSON.stringify(localSTS));
                } catch (e) {
                    console.warn('[DAL.loadAll] screenTimeSettings 解析失败，跳过分类恢复');
                }
            }
        }
        
        // [v7.9.3] 从云端统一位置恢复睡眠时间分类设置（所有设备共享）
        // [v7.11.2] 修复：同上
        if (profile.sleepTimeCategories) {
            const existingSleep = localStorage.getItem('sleepSettings');
            if (existingSleep && existingSleep !== '{}') {
                try {
                    const localSleep = JSON.parse(existingSleep);
                    if (profile.sleepTimeCategories.earnCategory !== undefined) {
                        localSleep.earnCategory = profile.sleepTimeCategories.earnCategory;
                    }
                    if (profile.sleepTimeCategories.spendCategory !== undefined) {
                        localSleep.spendCategory = profile.sleepTimeCategories.spendCategory;
                    }
                    localStorage.setItem('sleepSettings', JSON.stringify(localSleep));
                } catch (e) {
                    console.warn('[DAL.loadAll] sleepSettings 解析失败，跳过分类恢复');
                }
            }
        }
        
        // [v7.2.4] 从云端恢复设备特定数据（屏幕时间历史、自动检测处理日期）
        // [v9.14.2] 分类排序已迁移到云端统一字段 profile.categoryOrderCloud，不再从 deviceSpecificData 恢复
        if (profile.deviceSpecificData && currentDeviceId) {
            const deviceData = profile.deviceSpecificData[currentDeviceId];
            if (deviceData) {
                
                // 屏幕时间历史记录：本地为空时从云端恢复
                const localHistory = localStorage.getItem('screenTimeHistory');
                if ((!localHistory || localHistory === '[]') && 
                    deviceData.screenTimeHistory && deviceData.screenTimeHistory.length > 0) {
                    console.log('[DAL.loadAll] 从云端恢复屏幕时间历史:', deviceData.screenTimeHistory.length, '条');
                    localStorage.setItem('screenTimeHistory', JSON.stringify(deviceData.screenTimeHistory));
                }

                // 自动检测原始记录：本地为空时从云端恢复
                const localRaw = localStorage.getItem('autoDetectRawRecords');
                if ((!localRaw || localRaw === '{}' || localRaw === 'null') &&
                    deviceData.autoDetectRawRecords && Object.keys(deviceData.autoDetectRawRecords).length > 0) {
                    console.log('[DAL.loadAll] 从云端恢复自动检测原始记录');
                    localStorage.setItem('autoDetectRawRecords', JSON.stringify(deviceData.autoDetectRawRecords));
                }
                
                // 自动检测处理日期：优先使用云端全局记录
                const localProcessed = localStorage.getItem('autoDetectProcessedDates');
                if (profile.autoDetectProcessedDates && Object.keys(profile.autoDetectProcessedDates).length > 0) {
                    console.log('[DAL.loadAll] 从云端恢复自动检测处理日期（全局）');
                    localStorage.setItem('autoDetectProcessedDates', JSON.stringify(profile.autoDetectProcessedDates));
                } else if ((!localProcessed || localProcessed === '{}') && 
                    deviceData.autoDetectProcessedDates && Object.keys(deviceData.autoDetectProcessedDates).length > 0) {
                    console.log('[DAL.loadAll] 从云端恢复自动检测处理日期（旧版设备数据）');
                    localStorage.setItem('autoDetectProcessedDates', JSON.stringify(deviceData.autoDetectProcessedDates));
                }
                
                // [v7.2.4] 主题色：本地为默认值时从云端恢复
                // [v9.38.2] 已删除 v7.20.0 的云端旧主题迁移（旧主题名早已不存在）
                const localAccent = localStorage.getItem('accentTheme');
                const cloudAccent = deviceData.accentTheme;
                if ((!localAccent || localAccent === 'sky-blue') && 
                    cloudAccent && cloudAccent !== 'sky-blue') {
                    console.log('[DAL.loadAll] 从云端恢复主题色:', cloudAccent);
                    localStorage.setItem('accentTheme', cloudAccent);
                }
            }
        }

        // [v7.11.1] 全局自动检测处理日期（不依赖设备数据）
        if (profile.autoDetectProcessedDates && Object.keys(profile.autoDetectProcessedDates).length > 0) {
            localStorage.setItem('autoDetectProcessedDates', JSON.stringify(profile.autoDetectProcessedDates));
        }
        
        // [v7.11.1] 从云端恢复均衡模式设置（云端唯一真相）
        loadBalanceModeFromCloud(profile);
        // [v9.34.0] 从云端恢复 turbo 模式设置
        if (typeof loadTurboModeFromCloud === 'function') {
            loadTurboModeFromCloud(profile);
        }
        
        // [v7.15.2] 从云端恢复金融系统全部数据（settings + ledger，统一同步）
        if (typeof applyFinanceDataFromCloud === 'function' && (profile.financeSettings || profile.interestLedger)) {
            applyFinanceDataFromCloud(profile);
        }
        
        // [v7.9.1] 更严格的同步标志控制：
        // 只有当确实加载到有效数据时才设置 hasCompletedFirstCloudSync = true
        // 这可以防止空数据覆盖云端
        if (finalTransactions.length > 0 || finalTasks.length > 0) {
            hasCompletedFirstCloudSync = true;
            console.log('✅ [DAL.loadAll] 数据有效，已启用云端同步');
        } else {
            hasCompletedFirstCloudSync = false;
            console.warn('⚠️ [DAL.loadAll] 数据为空，云端同步已禁用（防止覆盖）');
        }
        // [v7.28.0] 云端同步完成：更新时间戳
        lastCloudSyncAt = Date.now();
        localStorage.setItem('tb_lastCloudSyncAt', String(lastCloudSyncAt));
        
        // [v9.0.0] dailyChanges 已从云端加载，不再全量重算
        
        console.log(`✅ [DAL] 加载完成: ${tasks.length}任务, ${transactions.length}交易, ${runningTasks.size}运行中`);
        // [v9.22.S-DEBUG] T12: loadAll 完成（5 个子查询并行完成）
        try {
            window.__bootProfile = window.__bootProfile || {};
            window.__bootProfile.t12_loadAllEnd = performance.now();
            if (window.__bootStage) window.__bootStage('正在渲染界面…');
        } catch(e) {}
        // [v9.23.0] 标记 loadAll 完成时间戳，供 reconcile 5 秒退避判断使用
        window.__loadAllJustFinishedAt = Date.now();

        // [v9.37.2] 全量交易就绪后统一重建习惯连胜
        // 原由 v9.34.2 后台续载 continueLoadingTransactions 的 finally 承担；该函数已随
        // 渐进加载一起下线，故必须在此显式执行。特别注意 refreshHabitStatuses() 是空实现，
        // 不承担连胜重建职责，漏掉会让界面停留在云端持久化的旧 streak 值。
        try {
            if (Array.isArray(tasks) && typeof rebuildHabitStreak === 'function') {
                // [v9.37.2] 期间抑制云端写回（只入队）：61 个习惯逐个打云函数会把紧随其后的
                // WebSocket 预热挤后约 2.5s。本地值已算准，写回延后到实时就绪（__bootFinishLoadingPage）
                window.__deferHabitCloudSync = true;
                try {
                    tasks.filter(t => t.isHabit).forEach(t => { try { rebuildHabitStreak(t); } catch (e2) {} });
                } finally {
                    window.__deferHabitCloudSync = false;
                }
            }
        } catch (e2) {}

        // [v9.38.1] 已移除 Profile 自愈钩子（云端数据已干净，生产者已修复）


        // [v9.2.3] 数据加载完成 → 标记 __dataLoaded=true，subscribeAll 才能显示"已同步 ✅"
        // 关键修复：把"已同步"状态与"实际数据已加载"绑定，避免用户看到"已同步"但列表为空
        if (typeof __dataLoaded !== 'undefined') {
            __dataLoaded = true;
            console.log('✅ [v9.2.3] __dataLoaded=true（数据已就绪）');
            // [v9.22.S-DEBUG] T13: __dataLoaded=true（state 翻转，UI 可用）
            try {
                window.__bootProfile.t13_dataLoadedFlag = performance.now();
            } catch(e) {}
        }

        // [v9.23.0] 字段缺失守护：扫描 4 类任务的必备字段，仅打点不改写
        // 9.22.0 灾难教训：自动改写用户数据会引发二次灾难。本守护只观测，不干预。
        // 发现缺失 → Console.warn + localStorage 计数，供开发者人工排查。
        try {
            const missingFieldsReport = auditTaskFields(tasks);
            if (missingFieldsReport.totalMissing > 0) {
                console.warn(
                    `[v9.23.0] [字段缺失守护] 发现 ${missingFieldsReport.totalMissing} 个任务的必备字段缺失`,
                    missingFieldsReport.details
                );
                // 累加计数到 localStorage（永不自动修复，仅作计数）
                const prevCount = parseInt(localStorage.getItem('tb_v922s_field_audit_count') || '0', 10);
                localStorage.setItem('tb_v922s_field_audit_count', String(prevCount + missingFieldsReport.totalMissing));
                localStorage.setItem('tb_v922s_field_audit_last', new Date().toISOString());
            }
        } catch (auditErr) {
            console.warn('[v9.23.0] [字段缺失守护] 扫描异常:', auditErr?.message);
        }

        // [v7.37.0] 构建交易索引
        buildTransactionIndex();
        // [v9.28.0-perf] 预热 _ts 派生字段，避免首次查询时 5000 次懒计算
        if (typeof ensureAllTs === 'function') ensureAllTs(transactions);

        // [v9.12.3] loadAll 不再内部调用 subscribeAll：全量加载与实时监听解耦
        // subscribeAll 由调用方根据场景显式触发，避免每次 loadAll 都重建 watch
        
        return true;
    },

    // [v9.1.0] dailyChanges 首次自动迁移
    // 触发条件：云端 tb_daily 为空（loadedDaily 为 {}）但本地 localStorage.timeBankData.dailyChanges 有数据
    // 执行一次：成功后写 localStorage 标志位 tb_daily_migrated_v910 = '1'
    // 失败必须用户感知：弹错误通知
    async _migrateDailyChangesIfNeeded(loadedDaily) {
        // 1. 检查是否已迁移过
        if (localStorage.getItem('tb_daily_migrated_v910') === '1') {
            console.log('[v9.1.0] dailyChanges 已迁移过，跳过');
            return;
        }

        // 2. 检查云端是否已有数据（如果有，说明已经在云端，跳过迁移）
        const cloudHasData = loadedDaily && Object.keys(loadedDaily).length > 0;
        if (cloudHasData) {
            console.log('[v9.1.0] 云端 tb_daily 已有数据，无需迁移');
            localStorage.setItem('tb_daily_migrated_v910', '1');
            return;
        }

        // 3. 检查本地是否有数据
        if (!USE_LOCAL_CACHE) {
            console.log('[v9.1.0] USE_LOCAL_CACHE=false，跳过迁移');
            return;
        }
        const localDataStr = localStorage.getItem('timeBankData');
        if (!localDataStr) {
            console.log('[v9.1.0] 本地无缓存，无需迁移');
            return;
        }

        let localData;
        try {
            localData = JSON.parse(localDataStr);
        } catch (e) {
            console.warn('[v9.1.0] 本地缓存解析失败，跳过迁移:', e.message);
            return;
        }

        const localDaily = localData.dailyChanges || {};
        const localEntries = Object.entries(localDaily);
        if (localEntries.length === 0) {
            console.log('[v9.1.0] 本地 dailyChanges 为空，无需迁移');
            localStorage.setItem('tb_daily_migrated_v910', '1');
            return;
        }

        // 4. 执行迁移
        console.log(`[v9.1.0] 开始迁移 dailyChanges: ${localEntries.length} 天`);
        try {
            const res = await callMutation('migrateDailyChanges', {
                _openid: await this.getCurrentUid(),
                entries: localEntries
            });

            if (res.code === 0) {
                console.log(`[v9.1.0] dailyChanges 迁移成功: ${res.migrated} 条`);
                localStorage.setItem('tb_daily_migrated_v910', '1');
            } else if (res.code === 1007) {
                // [v9.1.0] 部分失败：不设标志位，下次刷新会重试（云端已有日期会被自动跳过）
                // 强制用户感知：弹错误通知，禁止本地降级路径
                console.error('[v9.1.0] dailyChanges 部分迁移失败:', res.message);
                showToast(`⚠️ 日数据部分迁移失败：成功 ${res.migrated} 条，失败 ${res.failed} 条。请在网络恢复后刷新页面重试。`);
            } else {
                throw new Error(res.message || '迁移失败');
            }
        } catch (e) {
            console.error('[v9.1.0] dailyChanges 迁移失败:', e);
            showToast('❌ 日数据迁移失败：云端同步失败，请检查网络后刷新页面重试。已迁移的数据可能不完整。');
        }
    }
};

// ============================================================================
// [v6.0.0] 多表架构 END
// ============================================================================

/**
 * [v7.28.0] mergeTransactionDelta
 * 将 fetchDelta 或 Watch 返回的增量记录安全合并到本地 transactions 数组。
 *
 * [v8.2.16] 修复：新增时间戳获胜策略，解决多端数据更新被忽略的问题
 *
 * 合并规则：
 *   - 本端不存在该记录 → 追加（新记录）
 *   - 本端存在 + 云端 undone=true + 本端 undone=false → 应用撤回（优先级最高）
 *   - 本端存在 + 云端 _updateTime > 本地 _updateTime → 应用云端更新（v8.2.16 新增）
 *   - 其他情况 → 跳过（保持本地数据）
 *
 * @param {Array} deltaRecords - 来自云函数 getDelta 的记录数组
 * @returns {boolean} 是否有数据变化
 */
function mergeTransactionDelta(deltaRecords) {
    if (!Array.isArray(deltaRecords) || deltaRecords.length === 0) return false;

    // [v7.28.0] 将 DB 文档解包为 tx 对象，与 loadAllTransactions 保持同一读取口径
    // getDelta 返回的是原始 DB 文档，格式为 { _id, txId, taskId, ..., data: {完整tx} }
    // writeTransactionSafe 写入的文档也遵循这一格式（已修正）
    const remoteTxs = deltaRecords.map(doc => {
        const tx = doc.data ? { ...doc.data } : {
            id: doc.txId || doc._id,
            taskId: doc.taskId,
            taskName: doc.taskName,
            category: doc.category,
            amount: doc.amount,
            type: doc.type,
            timestamp: doc.timestamp,
            description: doc.description,
            isStreakAdvancement: doc.isStreakAdvancement,
            isSystem: doc.isSystem,
        };
        // 规范化时间戳（CloudBase 可能返回 Date 对象）
        if (tx.timestamp instanceof Date) tx.timestamp = tx.timestamp.getTime();
        // 将外层 undone 状态同步到 tx（撤回状态存在 doc 顶层）
        if (doc.undone === true && !tx.undone) tx.undone = true;
        if (doc.undoneAt && !tx.undoneAt) tx.undoneAt = doc.undoneAt;
        // [v8.2.16] 新增：记录云端 _updateTime 用于冲突解决
        if (doc._updateTime) {
            tx._cloudUpdateTime = new Date(doc._updateTime).getTime();
        } else {
            tx._cloudUpdateTime = tx.timestamp || 0;
        }
        return tx;
    }).filter(t => t.id);

    // 用 tx.id（客户端生成的业务 ID）作为去重 key
    const localById = new Map(transactions.map(t => [t.id, t]));
    let changed = false;

    for (const remoteTx of remoteTxs) {
        const local = localById.get(remoteTx.id);

        if (!local) {
            // 情况1：本端缺失，追加新记录（使用 unshift 保持与 addTransaction 一致的顺序）
            transactions.unshift(remoteTx);
            localById.set(remoteTx.id, remoteTx);
            changed = true;
            console.log(`[mergeDelta] 追加新记录: ${remoteTx.id} (${remoteTx.taskName})`);
        } else if (remoteTx.undone === true && !local.undone) {
            // 情况2：云端已撤回但本端未撤回，应用撤回（优先级最高）
            local.undone = true;
            if (remoteTx.undoneAt) local.undoneAt = remoteTx.undoneAt;
            changed = true;
            console.log(`[mergeDelta] 应用撤回: ${remoteTx.id}`);
        } else {
            // [v8.2.16] 新增情况3：时间戳获胜策略
            // 比较云端和本地的更新时间，使用最新版本
            const localUpdateTime = local._updateTime || local.timestamp || 0;
            const remoteUpdateTime = remoteTx._cloudUpdateTime || remoteTx.timestamp || 0;
            
            if (remoteUpdateTime > localUpdateTime + 1000) {  // 1秒容差，避免时钟微小差异
                // 云端版本更新，应用更新
                console.log(`[mergeDelta] 应用云端更新: ${remoteTx.id} (云端: ${new Date(remoteUpdateTime).toLocaleTimeString()} > 本地: ${new Date(localUpdateTime).toLocaleTimeString()})`);
                
                // 保留本地特有的字段（如 pending 状态等）
                const preservedFields = ['_pending', '_localOnly'];
                const preservedValues = {};
                preservedFields.forEach(f => {
                    if (local[f] !== undefined) preservedValues[f] = local[f];
                });
                
                // 合并云端数据
                Object.assign(local, remoteTx);
                
                // 恢复本地特有字段
                Object.assign(local, preservedValues);
                
                // 确保本地 _updateTime 取最大值
                local._updateTime = Math.max(localUpdateTime, remoteUpdateTime);
                
                changed = true;
            }
            // 其他情况：跳过（本地数据已是最新或更新）
        }
    }

    if (changed) {
        markTransactionsDirty(); // [v9.28.0-perf]
        // [v9.1.0] dailyChanges 由云端权威管理，不再本地重算
        // [v9.1.0] 余额云端权威化：不再本地重算
        // 原因：profile 字段变化不应影响余额
        if (typeof updateAllUI === 'function') updateAllUI();
        // [v10.0.0] transactions 变更后清除睡眠历史缓存
        if (typeof clearSleepHistoryCache === 'function') clearSleepHistoryCache();
    }

    return changed;
}

/**
 * [v9.3.2] Bug 2 修复：mergeRunningDelta
 * 将云端 tb_running 增量与本地 runningTasks 智能合并。
 * 配合 fetchRunningDelta 实现 10 秒级跨设备同步。
 *
 * 合并规则：
 *   - 文档存在 + 任务在 runningTasks 中 → 用云端数据覆盖本地（云端是权威源）
 *   - 文档存在 + 任务不在 runningTasks 中 → 追加（跨设备新增）
 *   - 文档 _isDeleted=true → 从本地 runningTasks 删除（v9.3.0 1003→410 幂等的删除传播）
 *   - 同一 clientId（本机回声）→ 跳过（避免 watch 推送时重复处理，参考 watch onChange 行为）
 *
 * @param {Array} deltaRecords - 来自 DAL.fetchRunningDelta 的文档数组
 * @returns {boolean} 是否有数据变化
 */
function mergeRunningDelta(deltaRecords) {
    if (!Array.isArray(deltaRecords) || deltaRecords.length === 0) return false;
    if (!runningTasks) return false;

    let changed = false;
    for (const doc of deltaRecords) {
        const taskId = doc.taskId;
        if (!taskId) continue;

        // [v9.3.2] 本机回声跳过：避免与 watch onChange 重复处理
        // 云端 doc.clientId 是写入时记录的本机 clientId；本地 clientId 是当前设备
        if (doc.clientId && clientId && doc.clientId === clientId) {
            // 本机回声：watch onChange 会处理，本函数不重复处理
            continue;
        }

        // 软删除标记（云函数 stopTask 删除文档，但保留墓碑一段时间用于 delta 同步）
        if (doc._isDeleted === true) {
            if (runningTasks.has(taskId)) {
                runningTasks.delete(taskId);
                if (typeof DAL !== 'undefined' && DAL.runningCache) {
                    DAL.runningCache.delete(taskId);
                }
                changed = true;
                console.log(`[v9.3.2 mergeRunningDelta] 跨设备删除: ${taskId}`);
            }
            continue;
        }

        // 解析数据（与 loadRunningTasks 保持同一读取口径）
        let data;
        if (doc.data) {
            data = { ...doc.data };
            if (typeof doc.isPaused === 'boolean') data.isPaused = doc.isPaused;
            if (typeof doc.accumulatedTime === 'number') data.accumulatedTime = doc.accumulatedTime;
        } else {
            data = {
                startTime: doc.startTime,
                accumulatedTime: doc.accumulatedTime,
                isPaused: doc.isPaused
            };
        }
        // 保留 clientId 用于后续回声跳过判断
        data.clientId = doc.clientId;
        data._cloudUpdateTime = doc._updateTime ? new Date(doc._updateTime).getTime() : Date.now();

        // [v9.24.2] 防复活保护：静默期内的任务不从增量同步恢复
        if (typeof __stopTaskSilenceUntil !== 'undefined' && __stopTaskSilenceUntil.has(taskId)) {
            if (Date.now() < __stopTaskSilenceUntil.get(taskId)) {
                console.log(`[v9.24.2 mergeRunningDelta] 跳过静默期任务: ${taskId}`);
                continue;
            }
        }

        runningTasks.set(taskId, data);
        if (typeof DAL !== 'undefined' && DAL.runningCache) {
            DAL.runningCache.set(taskId, doc._id);
        }
        changed = true;
        console.log(`[v9.3.2 mergeRunningDelta] 跨设备同步: ${taskId} (isPaused=${data.isPaused}, accumulatedTime=${data.accumulatedTime})`);
    }

    if (changed) {
        if (typeof saveLocalCache === 'function') saveLocalCache();
        if (typeof updateAllUI === 'function') updateAllUI();
    }

    return changed;
}

// [v9.3.3] 接收原生层（CloudSyncScheduler.Worker）拉取的差集
// 由 MainActivity 通过 evaluateJavascript 注入
// 格式：{ transactions: [], running: [], tasks: [], profiles: [], dailies: [], maxUpdateTime: 0 }
window.__onNativeCloudDelta = function(deltaJson) {
    if (!deltaJson) return;
    try {
        const delta = typeof deltaJson === 'string' ? JSON.parse(deltaJson) : deltaJson;
        // [v9.37.0] 游标修复：原先这里的 maxUpdateTime 由 doc._updateTime 累加得出，
        // 而该字段全库不存在（恒为 0）→ maxUpdateTime 永远停在 0，原生层下次同步反复全量拉取。
        // 现改为：优先采用云函数返回的 maxUpdateTime（服务端已按 timestamp 计算），并用 timestamp 兜底。
        const __cursorOf = (doc) => {
            if (!doc) return 0;
            const ts = doc.timestamp;
            if (typeof ts === 'number') return ts;
            if (typeof ts === 'string') { const t = Date.parse(ts); if (Number.isFinite(t)) return t; }
            const u = doc._updateTime ? new Date(doc._updateTime).getTime() : 0;
            return Number.isFinite(u) ? u : 0;
        };
        let maxUpdateTime = Number(delta.maxUpdateTime) || 0;
        let totalMerged = 0;

        // transactions
        if (Array.isArray(delta.transactions) && delta.transactions.length > 0) {
            const ok = mergeTransactionDelta(delta.transactions);
            if (ok) totalMerged += delta.transactions.length;
            maxUpdateTime = Math.max(maxUpdateTime,
                ...delta.transactions.map(__cursorOf));
            console.log(`✅ [v9.3.3] 原生层 transaction 差集合并: ${delta.transactions.length} 条`);
        }
        // running
        if (Array.isArray(delta.running) && delta.running.length > 0) {
            const ok = mergeRunningDelta(delta.running);
            if (ok) totalMerged += delta.running.length;
            maxUpdateTime = Math.max(maxUpdateTime,
                ...delta.running.map(__cursorOf));
            console.log(`✅ [v9.3.3] 原生层 running 差集合并: ${delta.running.length} 条`);
        }
        // tasks（云函数原样返回，可能与 Watch onChange 重叠；幂等保护：mergeTasksSmart 已处理）
        if (Array.isArray(delta.tasks) && delta.tasks.length > 0) {
            // 轻量：仅记录日志，不强制合并（避免与 watch onChange 冲突）
            maxUpdateTime = Math.max(maxUpdateTime,
                ...delta.tasks.map(__cursorOf));
            console.log(`✅ [v9.3.3] 原生层 tasks 差集已记录: ${delta.tasks.length} 条（依赖 Watch onChange 处理）`);
        }
        // profiles（单条记录，因为 _openid 唯一）
        // [v9.14.1] 原生层 profile 差集不再只记录日志，而是实际应用其中可能影响多端一致性的字段：
        // 睡眠状态/设置、金融设置、均衡模式等。这是 Watch 断开或后台恢复时的兜底同步路径。
        if (Array.isArray(delta.profiles) && delta.profiles.length > 0) {
            maxUpdateTime = Math.max(maxUpdateTime,
                ...delta.profiles.map(__cursorOf));
            let profileUpdated = false;
            for (const doc of delta.profiles) {
                // 睡眠设置：跨设备权威，force=true
                if (doc.sleepSettingsShared) {
                    if (typeof applySleepSettingsFromCloud === 'function') {
                        const ok = applySleepSettingsFromCloud(doc.sleepSettingsShared, 'native', true);
                        profileUpdated = profileUpdated || ok;
                    }
                }
                // 睡眠状态：走 applySleepStateFromCloud（带 clientId 防回环 + 自动结算）
                if (doc.sleepStateShared) {
                    if (typeof applySleepStateFromCloud === 'function') {
                        const ok = applySleepStateFromCloud(doc.sleepStateShared, 'native');
                        profileUpdated = profileUpdated || ok;
                    }
                }
                // 金融相关
                if ((doc.financeSettings || doc.interestLedger) && typeof applyFinanceDataFromCloud === 'function') {
                    applyFinanceDataFromCloud(doc);
                    profileUpdated = true;
                }
                // 均衡模式
                if (doc.balanceMode && typeof loadBalanceModeFromCloud === 'function') {
                    loadBalanceModeFromCloud(doc);
                    profileUpdated = true;
                }
                // turbo 模式
                if ((doc.turboMode || typeof loadTurboModeFromCloud === 'function') && typeof loadTurboModeFromCloud === 'function') {
                    loadTurboModeFromCloud(doc);
                    profileUpdated = true;
                }
            }
            if (profileUpdated && typeof updateAllUI === 'function') {
                updateAllUI();
            }
            console.log(`✅ [v9.14.1] 原生层 profile 差集已应用: ${delta.profiles.length} 条, updated=${profileUpdated}`);
        }
        // dailies
        if (Array.isArray(delta.dailies) && delta.dailies.length > 0) {
            maxUpdateTime = Math.max(maxUpdateTime,
                ...delta.dailies.map(__cursorOf));
            console.log(`✅ [v9.3.3] 原生层 daily 差集已记录: ${delta.dailies.length} 条`);
        }

        if (maxUpdateTime > 0) {
            // 推进 lastCloudSyncAt
            lastCloudSyncAt = maxUpdateTime;
            try { localStorage.setItem('tb_lastCloudSyncAt', String(maxUpdateTime)); } catch (_) {}
            // [v9.3.3 final] 记录原生层最后一次成功注入时间戳
            // 状态显示器会与 JS 心跳 __watchLastHeartbeatAt 取 max
            window.__lastNativeDeltaInjectedAt = Date.now();
            // 通知原生层已消费
            if (window.Android?.consumeNativeCloudDelta) {
                try { window.Android.consumeNativeCloudDelta(String(maxUpdateTime)); }
                catch (_) { /* ignore */ }
            }
        }
        if (totalMerged > 0 && typeof updateAllUI === 'function') {
            updateAllUI();
        }
        console.log(`✅ [v9.3.3] 原生层差集处理完成，maxUpdateTime=${maxUpdateTime}, merged=${totalMerged}`);
    } catch (e) {
        console.error('[v9.3.3] __onNativeCloudDelta 处理失败:', e);
    }
};

/**
 * [v8.2.7] mergeTasksSmart
 * 将云端任务列表与本地任务列表智能合并。
 * 复用 Watch 更新事件中的字段级合并逻辑，保护本机运行态。
 *
 * 合并规则：
 *   - 云端有本地无 → 追加
 *   - 同一 clientId（本机回声）→ 直接替换，保护 lastUsed 取最大值
 *   - 不同 clientId（他机修改）→ 字段级合并，保护 runningTasks 等运行态
 */
function mergeTasksSmart(cloudTasks) {
    if (!Array.isArray(cloudTasks) || cloudTasks.length === 0) return false;

    const localById = new Map(tasks.map(t => [t.id, t]));
    let changed = false;

    for (const task of cloudTasks) {
        if (!task || !task.id) continue;
        const existing = localById.get(task.id);

        if (!existing) {
            // 云端有本地无：追加
            tasks.push(task);
            localById.set(task.id, task);
            changed = true;
        } else {
            // [v8.2.7] 本机回声识别：同一 clientId 直接替换
            if (task.clientId === clientId) {
                if (existing.lastUsed) {
                    task.lastUsed = Math.max(existing.lastUsed, task.lastUsed || 0);
                }
                const idx = tasks.findIndex(t => t.id === task.id);
                if (idx >= 0) {
                    tasks[idx] = task;
                    changed = true;
                }
            } else {
                // [v8.2.7] 他机修改：字段级合并，保护本机运行态
                const merged = { ...existing };
                ['name', 'category', 'color', 'limit', 'rate', 'cycle', 'maxTime', 'earnType'].forEach(k => {
                    if (task[k] !== undefined) merged[k] = task[k];
                });
                if (task.completionCount !== undefined) merged.completionCount = task.completionCount;
                if (task.lastUsed !== undefined) {
                    merged.lastUsed = Math.max(existing.lastUsed || 0, task.lastUsed || 0);
                }
                if (task.habitDetails) merged.habitDetails = task.habitDetails;
                // [v9.14.0] 合并任务卡片背景图 URL
                if (task.backgroundImage !== undefined) merged.backgroundImage = task.backgroundImage;
                // 保护本机运行态：runningTasks 保留本地状态，除非云端明确清零
                if (task.runningTasks !== undefined && task.runningTasks === null) {
                    merged.runningTasks = null;
                }
                merged.updatedAt = task.updatedAt || existing.updatedAt;
                merged.editTimestamp = task.editTimestamp || existing.editTimestamp;
                merged.clientId = task.clientId || existing.clientId;

                const idx = tasks.findIndex(t => t.id === task.id);
                if (idx >= 0) {
                    tasks[idx] = merged;
                    changed = true;
                }
            }
        }
    }

    return changed;
}

/**
 * [v8.2.7] handleIncrementalSync
 * 增量同步路径：只获取差异数据，避免重复加载全量交易。
 * 适用于本地已有有效缓存的场景（大数据量启动优化）。
 */
async function handleIncrementalSync() {
    console.log('[handleIncrementalSync] 开始增量同步...');
    setAuthStatus('同步中...', 'status-syncing');

    // 1. 建立 Watch（增量事件开始监听）
    await DAL.subscribeAll();

    // 2. 增量获取交易（fetchDelta 日常仅返回 0~100 条）
    const lastSyncAt = parseInt(localStorage.getItem('tb_lastCloudSyncAt') || '0');
    let delta = [];
    let deltaFetchSuccessful = false;
    
    if (lastSyncAt > 0) {
        const result = await DAL.fetchDelta(lastSyncAt);
        if (result !== null) {
            delta = result;
            deltaFetchSuccessful = true;
            console.log(`[handleIncrementalSync] fetchDelta 成功，获取到 ${delta.length} 条记录`);
        } else {
            console.warn('[handleIncrementalSync] fetchDelta 不可用，降级到全量');
            throw new Error('fetchDelta unavailable');
        }
    } else {
        // [v8.2.7] 无 lastSyncAt 时无法安全增量，抛出降级
        console.warn('[handleIncrementalSync] 无 lastSyncAt，无法确定增量范围，降级到全量');
        throw new Error('Missing lastSyncAt');
    }

    let syncSuccessful = deltaFetchSuccessful;

    if (delta.length > 0) {
        mergeTransactionDelta(delta);
        console.log(`[handleIncrementalSync] 已合并 ${delta.length} 条增量交易`);
    }

    // 3. 加载并智能合并任务（任务量通常不大，全量加载安全）
    const cloudTasks = await DAL.loadAllTasks();
    const tasksChanged = mergeTasksSmart(cloudTasks);
    if (tasksChanged) {
        console.log(`[handleIncrementalSync] 任务已更新: ${tasks.length}个`);
    }

    // 4. 加载 Profile 并恢复设置
    const profile = await DAL.loadProfile();
    if (profile) {
        profileData = profile;
        setCategoryColors(profile.categoryColors || []);
        setCollapsedCategories(profile.collapsedCategories || []);
        deletedTaskCategoryMap = normalizeDeletedTaskCategoryMap(profile.deletedTaskCategoryMap);

        // [v9.14.2] 分类排序已迁移到云端统一字段 profile.categoryOrderCloud
        // 不再从 deviceSpecificData.categoryOrder 恢复
        // （保留 deviceSpecificData 中其它字段的恢复逻辑）

        // 恢复 screenTime 分类设置
        if (profile.screenTimeCategories) {
            const existingSTS = localStorage.getItem('screenTimeSettings');
            if (existingSTS && existingSTS !== '{}') {
                try {
                    const localSTS = JSON.parse(existingSTS);
                    if (profile.screenTimeCategories.earnCategory !== undefined) {
                        localSTS.earnCategory = profile.screenTimeCategories.earnCategory;
                    }
                    if (profile.screenTimeCategories.spendCategory !== undefined) {
                        localSTS.spendCategory = profile.screenTimeCategories.spendCategory;
                    }
                    localStorage.setItem('screenTimeSettings', JSON.stringify(localSTS));
                } catch (e) { /* ignore */ }
            }
        }
        // 恢复 sleep 分类设置
        if (profile.sleepTimeCategories) {
            const existingSleep = localStorage.getItem('sleepSettings');
            if (existingSleep && existingSleep !== '{}') {
                try {
                    const localSleep = JSON.parse(existingSleep);
                    if (profile.sleepTimeCategories.earnCategory !== undefined) {
                        localSleep.earnCategory = profile.sleepTimeCategories.earnCategory;
                    }
                    if (profile.sleepTimeCategories.spendCategory !== undefined) {
                        localSleep.spendCategory = profile.sleepTimeCategories.spendCategory;
                    }
                    localStorage.setItem('sleepSettings', JSON.stringify(localSleep));
                } catch (e) { /* ignore */ }
            }
        }

        // 恢复均衡模式和金融系统
        loadBalanceModeFromCloud(profile);
        if (typeof loadTurboModeFromCloud === 'function') {
            loadTurboModeFromCloud(profile);
        }
        if (typeof applyFinanceDataFromCloud === 'function' && (profile.financeSettings || profile.interestLedger)) {
            applyFinanceDataFromCloud(profile);
        }
    }

    // 5. 加载 runningTasks
    const loadedRunning = await DAL.loadRunningTasks();
    runningTasks = loadedRunning;
    console.log(`🔄 [handleIncrementalSync] 应用云端 runningTasks: ${loadedRunning?.size || 0}个`);

    // 6. 加载 Daily（云端权威）
    dailyChanges = await DAL.loadDailyChanges();

    // 7. 修复 completionCount、重建索引
    // [v9.2.1] 抽取公共：消除 3 处重复
    __fixCompletionCount(DAL.saveTask.bind(DAL), { skipStoredZero: true, logSuffix: '-incremental' });
    buildTransactionIndex();
    // [v9.28.0-perf] 预热 _ts 派生字段
    if (typeof ensureAllTs === 'function') ensureAllTs(transactions);

    // 8. 启动主动同步
    startActiveSync();

    // [v8.2.16] 9. 仅在同步成功后才更新时间戳，防止时间基准漂移
    // 关键修复：如果 fetchDelta 失败，不能推进 lastSyncAt，否则会导致数据丢失
    if (syncSuccessful) {
        hasCompletedFirstCloudSync = true;
        lastCloudSyncAt = Date.now();
        localStorage.setItem('tb_lastCloudSyncAt', String(lastCloudSyncAt));
        console.log(`[handleIncrementalSync] 同步成功，更新时间戳: ${new Date(lastCloudSyncAt).toLocaleTimeString()}`);
    } else {
        console.warn(`[handleIncrementalSync] 同步失败，保持原时间戳: ${new Date(lastSyncAt).toLocaleTimeString()}`);
    }

    setAuthStatus('已同步 ✅', 'status-online');
    console.log(`[handleIncrementalSync] 完成: ${tasks.length}任务, ${transactions.length}交易, ${runningTasks.size}运行中`);
}

// --- App State ---
let currentBalance = 0; 
let tasks = []; 
let transactions = []; 

// [v7.37.0] 交易索引系统：Map<taskId, Transaction[]>，加速任务相关查询
let transactionIndex = new Map();

// [v9.28.0-perf] 数据版本号：任何 transactions 增删改后 +1，用于缓存失效判断
let dataVersion = 0;
function markTransactionsDirty() {
    dataVersion++;
}

// [v9.0.4] P2-1: Proxy 自动云端同步机制
// 替代 v9.0.0 前 saveData 内部批量 saveProfile 的隐式云端同步
// 触发条件：3 个 profile 字段的 set/add/delete 操作
// 去抖窗口：300ms 避免短时间内多次同步
const _profileFieldSyncDebounce = {};

function _syncProfileFieldToCloud(fieldName, currentValue) {
    if (typeof isLoggedIn === 'undefined' || !isLoggedIn()) return;
    if (typeof hasCompletedFirstCloudSync === 'undefined' || !hasCompletedFirstCloudSync) return;
    if (!transactions || transactions.length === 0) return;
    if (typeof _ === 'undefined' || !DAL || typeof DAL.saveProfile !== 'function') return;

    if (_profileFieldSyncDebounce[fieldName]) {
        clearTimeout(_profileFieldSyncDebounce[fieldName]);
    }
    _profileFieldSyncDebounce[fieldName] = setTimeout(() => {
        let serializedValue;
        if (currentValue instanceof Map) {
            serializedValue = [...currentValue];
        } else if (currentValue instanceof Set) {
            serializedValue = [...currentValue];
        } else {
            serializedValue = currentValue;
        }
        DAL.saveProfile({ [fieldName]: serializedValue }).catch(e => {
            console.warn(`[v9.0.8] ${fieldName} 自动同步失败:`, e.message);
        });
    }, 300);
}

function _createSyncMapProxy(initial, fieldName) {
    const target = new Map(initial);
    return new Proxy(target, {
        get(t, prop, receiver) {
            const val = Reflect.get(t, prop, receiver);
            if (typeof val === 'function') {
                if (prop === 'set' || prop === 'delete' || prop === 'clear') {
                    return function(...args) {
                        const result = val.apply(t, args);
                        _syncProfileFieldToCloud(fieldName, t);
                        return result;
                    };
                }
                return val.bind(t);
            }
            return val;
        }
    });
}

function _createSyncSetProxy(initial, fieldName) {
    const target = new Set(initial);
    return new Proxy(target, {
        get(t, prop, receiver) {
            const val = Reflect.get(t, prop, receiver);
            if (typeof val === 'function') {
                if (prop === 'add' || prop === 'delete' || prop === 'clear') {
                    return function(...args) {
                        const result = val.apply(t, args);
                        _syncProfileFieldToCloud(fieldName, t);
                        return result;
                    };
                }
                return val.bind(t);
            }
            return val;
        }
    });
}

function _createSyncObjectProxy(initial, fieldName) {
    return new Proxy({...initial}, {
        set(t, prop, value, receiver) {
            const result = Reflect.set(t, prop, value, receiver);
            _syncProfileFieldToCloud(fieldName, t);
            return result;
        },
        // [v9.0.5] 补 deleteProperty 拦截：业务层 `delete reportState.xxx` 也会触发云端同步
        deleteProperty(t, prop) {
            const result = Reflect.deleteProperty(t, prop);
            _syncProfileFieldToCloud(fieldName, t);
            return result;
        },
        get(t, prop, receiver) {
            return Reflect.get(t, prop, receiver);
        }
    });
}

// [v9.0.4] P2-1 修复: Proxy 重赋值包装函数 - 防止业务层 "let xxx = new Map()" 破坏 Proxy 自动同步
// 场景: 加载本地缓存、加载云端 profile、数据导入、重置等场景下重新赋值, 必须重新包装为 Proxy
const _DEFAULT_REPORT_STATE = {
    heatmapDate: new Date(),
    analysisPeriod: '7d',
    analysisView: 'category',
    chartAnalysisPeriod: '7d',
    chartAnalysisView: 'category',
    trendPeriod: '30d',
    trendView: 'category',
    tablePeriod: 'all',
    tableView: 'category',
    tableSortKey: 'amount_abs_desc',
    tableVisibleRows: 10,
    insightView: 'chart',
    insightSubViewIndex: 0
};

// [v9.0.8] 修复：_.set() 包装对象导致分类颜色丢失
// 根因：v9.0.4 _syncProfileFieldToCloud 错误地用 _.set() 包装数据，云端存储了 {fieldName, operands, operator}
// 修复：1) _syncProfileFieldToCloud 不再用 _.set() 包装；2) 加载时正确识别 _.set() 包装对象并提取原始值
function setCategoryColors(arr) {
    if (Array.isArray(arr)) {
        // 正常路径
    } else if (arr && typeof arr === 'object' && arr.operator === 'set' && Array.isArray(arr.operands)) {
        // [v9.0.8] _.set() 包装对象（如 {fieldName: {...}, operands: [["cat1","#fff"]], operator: "set"}）
        console.warn(`[v9.0.8] setCategoryColors 接收到 _.set() 包装对象，提取 operands 修复:`, arr);
        arr = arr.operands[0] || [];
    } else if (arr && typeof arr === 'object' && !(arr instanceof Date) && !(arr instanceof Map) && Object.keys(arr).length > 0) {
        // plain object 形如 {cat1: '#fff', cat2: '#000'} —— 尝试修复
        console.warn(`[v9.0.8] setCategoryColors 接收到 plain object，尝试用 Object.entries 修复:`, arr);
        arr = Object.entries(arr);
    } else {
        // null / undefined / 空 plain object / 其他无法修复
        console.warn(`[v9.0.8] setCategoryColors 接收到无法修复的类型 (${typeof arr}, keys=${arr && typeof arr === 'object' ? Object.keys(arr).length : 'n/a'})，降级为空 Map。原始值:`, arr);
        arr = [];
    }
    categoryColors = _createSyncMapProxy(arr, 'categoryColors');
}

// [v9.2.0] 改造 B: collapsedCategories 改为每端独立
// 之前用 _createSyncSetProxy 自动云端同步，v9.2.0 起改用 localStorage 持久化。
// 调用语义：localStorage 优先 → 否则用入参 arr 作为本端初始值（首次升级迁移）→ 写入 localStorage
function setCollapsedCategories(arr) {
    let initial = null;
    if (Array.isArray(arr)) {
        initial = arr;
    } else if (arr && typeof arr === 'object' && arr.operator === 'set' && Array.isArray(arr.operands)) {
        // [v9.0.8] _.set() 包装对象兼容
        console.warn('[v9.0.8] setCollapsedCategories 接收到 _.set() 包装对象，提取 operands 修复:', arr);
        initial = arr.operands[0] || [];
    } else if (arr && typeof arr === 'object' && !(arr instanceof Date) && !(arr instanceof Set) && Object.keys(arr).length > 0) {
        // plain object 形如 {cat1: true, cat2: true} —— 尝试提取 keys 修复
        console.warn('[v9.0.8] setCollapsedCategories 接收到 plain object，尝试提取 keys 修复:', arr);
        initial = Object.keys(arr);
    } else {
        initial = [];
    }

    // [v9.2.0] 本端独立：先看 localStorage 是否有本端偏好
    try {
        const saved = localStorage.getItem('collapsedCategories');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
                collapsedCategories = new Set(parsed);
                return;
            }
        }
    } catch (e) {
        console.warn('[v9.1.0] 读取 collapsedCategories localStorage 失败:', e);
    }

    // 本地无偏好：使用入参作为本端初始值，并立即持久化
    collapsedCategories = new Set(initial);
    saveCollapsedCategories();
}

// [v9.2.0] 改造 B: collapsedCategories 本端持久化（替代 Proxy 云端同步）
function saveCollapsedCategories() {
    try {
        localStorage.setItem('collapsedCategories', JSON.stringify([...collapsedCategories]));
    } catch (e) {
        console.warn('[v9.1.0] 保存 collapsedCategories 失败:', e);
    }
}

function setReportState(obj) {
    // 合并当前状态与新值, 重新包装为 Proxy 以保持自动同步
    const current = (reportState && typeof reportState === 'object') ? {...reportState} : {};
    const merged = { ..._DEFAULT_REPORT_STATE, ...current, ...(obj || {}) };
    reportState = _createSyncObjectProxy(merged, 'reportState');
}

let categoryColors = _createSyncMapProxy([], 'categoryColors');
let collapsedCategories = _createSyncSetProxy([], 'collapsedCategories');
let deletedTaskCategoryMap = {};
let profileData = null; 
let expandedTaskCategories = new Set(); // [v5.0.0] 记录已展开全部任务的分类
let runningTasks = new Map();
let currentEditingTask = null; 
let timerInterval = null; 
let dailyChanges = {}; 
let currentHistoryTask = null; 
let currentSelectedColor = null;
let activeMenuTaskId = null; // 用于在重绘时保持菜单打开状态
let currentBackdateTaskId = null; // [v3.11.0] For backdate modal
let currentBackdateMode = 'duration'; // [v3.11.0] 'duration' or 'range'
let isProcessingNudge = false; // [v4.3.8] 异步锁，防止 Habit Nudge 循环
        // [v4.5.0] 任务历史日历视图的状态
let currentHistoryView = 'list'; // 'list' or 'calendar'
let currentHistoryCalendarDate = new Date(); // 用于日历的月份导航

// [v4.5.2] Pie chart render optimization
let pendingPieRender = null;

// [v4.8.0] 本地保护机制：记录用户最后一次操作时间戳
let lastLocalActionTime = 0;

// [v6.0.0] 休眠恢复保护：记录页面进入休眠的时间
let lastHibernateTime = 0;
let isRecoveringFromHibernate = false; // 标记正在从休眠恢复


// [v9.0.4] P2-1: reportState 改为 Proxy 包装对象，set trap 自动触发云端同步
let reportState = _createSyncObjectProxy({
    heatmapDate: new Date(),
    analysisPeriod: '7d', // [v5.1.0] Default to 7 days
    analysisView: 'category',
    chartAnalysisPeriod: '7d', // [v9.19.0] 图表分析卡片独立周期
    chartAnalysisView: 'category', // [v9.19.0] 图表分析卡片独立视图
    trendPeriod: '30d',
    trendView: 'category',
    tablePeriod: 'all',
    tableView: 'category',
    tableSortKey: 'amount_abs_desc',
    tableVisibleRows: 10,
    insightView: 'chart',
    insightSubViewIndex: 0
}, 'reportState');
const REPORT_STATE_KEY = 'reportState';
// [v3.15.0] Added habitNudge settings
	// [v4.6.1] Added floatingTimer setting
// [v7.1.7] 通知设置改为纯本地存储，不再同步到云端
let notificationSettings = {
    // [通知治理] 旧「常规通知」(achievement) 拆分为任务通知 / 系统通知两个开关（纯本地存储，仅本机生效）
    taskNotifyEnabled: true,
    systemNotifyEnabled: true,
    habitNudgeEnabled: false,
    habitNudgeTime: '21:00',
    lastNudgeDate: null,
    floatingTimerPermissionPrompted: false
    // [v9.17.6] floatingTimer 全局变量已移除：悬浮窗仅任务级别独立设置
};

// [v7.20.3] 启动与后台设置
let startupBackgroundSettings = {
    bootAutoStartEnabled: true
};
const STARTUP_BACKGROUND_SETTINGS_KEY = 'startupBackgroundSettings';

// [v7.3.0] 均衡模式设置
let balanceMode = {
    enabled: false,
    enabledAt: null  // 开启时间戳
};
const BALANCE_MODE_KEY = 'balanceMode'; // [v7.3.3] 本地存储 key

// [v9.34.0] Turbo 模式设置：快速赚取模式，与均衡模式互斥
// 获取×1.5 / 消费×1.5（负余额惩罚已全面取消，不再单独列出）；持续30天，正式版一年1次（测试版不限）
let turboMode = {
    enabled: false,
    enabledAt: null  // 开启时间戳
};
const TURBO_MODE_KEY = 'turboMode'; // 本地存储 key

function formatMultiplierValue(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '1';
    return num.toFixed(2).replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1');
}

// [v7.11.1 / v9.17.10] 保存均衡模式：localStorage 立即持久化 + 云端重试同步
function saveBalanceModeLocal() {
    // 1) 立即写 localStorage 兜底（防止云端失败时丢失）
    try {
        localStorage.setItem('balanceMode', JSON.stringify(balanceMode));
    } catch (e) {
        console.warn('[saveBalanceModeLocal] localStorage 写入失败:', e.message);
    }

    // 2) 已登录则同步云端，失败重试 3 次（间隔 2s/4s/6s）
    if (!isLoggedIn()) return;
    // [v9.17.11-fix] 禁止再包 _.set：DAL.saveProfile → callMutation → 云函数已处理 $set，
    // 这里再包 _.set 会导致云端把 { $set: {...} } 当成普通对象写入，造成持久化失败。
    const trySave = (attempt) => {
        DAL.saveProfile({ balanceMode }).catch(e => {
            console.warn(`[saveBalanceModeLocal] 云端同步失败 (重试 ${attempt}/3):`, e.message);
            if (attempt < 3) {
                setTimeout(() => trySave(attempt + 1), 2000 * attempt);
            } else {
                console.error('[saveBalanceModeLocal] 云端同步彻底失败，已存 localStorage 兜底');
            }
        });
    };
    trySave(1);
}

// [v9.17.10] 恢复 localStorage 兜底加载（云端无值时使用）
function loadBalanceModeLocal() {
    try {
        const saved = localStorage.getItem('balanceMode');
        if (!saved) return;
        const parsed = JSON.parse(saved);
        if (typeof parsed.enabled === 'boolean') {
            balanceMode = {
                enabled: parsed.enabled,
                enabledAt: parsed.enabledAt || null
            };
            console.log('[loadBalanceModeLocal] 从 localStorage 恢复:', JSON.stringify(balanceMode));
        }
    } catch (e) {
        console.warn('[loadBalanceModeLocal] localStorage 解析失败:', e.message);
    }
}

// [v7.1.7] 通知设置本地存储 key
const NOTIFICATION_SETTINGS_KEY = 'notificationSettings';

// [v7.1.7] 保存通知设置到本地
function saveNotificationSettings() {
    try {
        localStorage.setItem(NOTIFICATION_SETTINGS_KEY, JSON.stringify(notificationSettings));
    } catch (e) {
        console.error('[saveNotificationSettings] 保存失败:', e);
    }
}

// [v7.1.7] 从本地加载通知设置
function loadNotificationSettings() {
    try {
        const saved = localStorage.getItem(NOTIFICATION_SETTINGS_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            // [通知治理] 旧「常规通知」键的一次性迁移：新键缺失且旧 achievement 为 boolean →
            // 任务/系统两个新开关继承旧开关状态，删除旧键并回写，保证老用户开关状态不丢
            let __migratedAchievement = false;
            if (typeof parsed.achievement === 'boolean' &&
                parsed.taskNotifyEnabled === undefined && parsed.systemNotifyEnabled === undefined) {
                parsed.taskNotifyEnabled = parsed.achievement;
                parsed.systemNotifyEnabled = parsed.achievement;
                delete parsed.achievement;
                __migratedAchievement = true;
            }
            notificationSettings = { ...notificationSettings, ...parsed };
            if (__migratedAchievement) saveNotificationSettings();
        }
    } catch (e) {
        console.error('[loadNotificationSettings] 加载失败:', e);
    }
}

function saveStartupBackgroundSettings() {
    try {
        localStorage.setItem(STARTUP_BACKGROUND_SETTINGS_KEY, JSON.stringify(startupBackgroundSettings));
    } catch (e) {
        console.error('[saveStartupBackgroundSettings] 本地保存失败:', e);
    }

    if (window.Android?.setBootAutoStartEnabled) {
        try {
            Android.setBootAutoStartEnabled(!!startupBackgroundSettings.bootAutoStartEnabled);
        } catch (e) {
            console.warn('[saveStartupBackgroundSettings] 原生同步失败:', e.message || e);
        }
    }
}

function loadStartupBackgroundSettings() {
    let localSaved = null;
    try {
        const saved = localStorage.getItem(STARTUP_BACKGROUND_SETTINGS_KEY);
        if (saved) {
            localSaved = JSON.parse(saved);
            startupBackgroundSettings = { ...startupBackgroundSettings, ...localSaved };
        }
    } catch (e) {
        console.error('[loadStartupBackgroundSettings] 本地加载失败:', e);
    }

    // [权限管理调查] 唯一权威源 = SharedPreferences（BootReceiver 在 Java 层只能读它）。
    // 迁移：原生层从未写过该 key（老版本只存 localStorage）时，把 localStorage 的旧值写进去，
    // 否则 BootReceiver 恒读默认值 true → 用户关掉的开关重启后又"变回开"。
    if (window.Android?.hasBootAutoStartSetting && window.Android?.setBootAutoStartEnabled) {
        try {
            if (!Android.hasBootAutoStartSetting() && localSaved &&
                typeof localSaved.bootAutoStartEnabled === 'boolean') {
                Android.setBootAutoStartEnabled(!!localSaved.bootAutoStartEnabled);
                console.log('[loadStartupBackgroundSettings] 已把本地旧值迁移到原生层:',
                    localSaved.bootAutoStartEnabled);
            }
        } catch (e) {
            console.warn('[loadStartupBackgroundSettings] 原生迁移失败:', e.message || e);
        }
    }

    if (window.Android?.isBootAutoStartEnabled) {
        try {
            // 原生层为准（读不到时返回默认值），并回写 localStorage 消除两源分裂
            const actual = !!Android.isBootAutoStartEnabled();
            if (startupBackgroundSettings.bootAutoStartEnabled !== actual) {
                startupBackgroundSettings.bootAutoStartEnabled = actual;
                try {
                    localStorage.setItem(STARTUP_BACKGROUND_SETTINGS_KEY,
                        JSON.stringify(startupBackgroundSettings));
                } catch (e) {}
            }
        } catch (e) {
            console.warn('[loadStartupBackgroundSettings] 原生读取失败:', e.message || e);
        }
    }
}

// [v7.9.9] Android 三键导航栏适配
// [v9.38.4] 写入变量后强制读一次布局属性以触发同步重排：
//   部分 WebView 在 CSS 变量变化后不会立即对依赖它的 calc() 重排，
//   表现为"底部标签栏/FAB 停在旧位置，手动调整窗口尺寸后才恢复"。
function setAndroidNavBarInset(px) {
    const value = Math.max(0, parseInt(px, 10) || 0);
    const root = document.documentElement;
    root.style.setProperty('--android-nav-bottom', value + 'px');
    void root.offsetHeight; // 强制同步重排，确保 calc() 依赖立即生效
}
window.__setAndroidNavBarHeight = setAndroidNavBarInset;

// [v5.2.0] 动态应用列表缓存
let dynamicAppList = null;
let dynamicAppListFetched = false; // 避免每次打开编辑都重新拉取应用列表
let appDropdownVisible = false;

function populateAppSuggestions() {
    if (dynamicAppListFetched) return; // 已经尝试加载过，避免重复耗时调用
    dynamicAppListFetched = true;

    // [v5.2.0] 预加载已安装应用列表
    if (typeof Android !== 'undefined' && Android.getInstalledApps) {
        try {
            const appsJson = Android.getInstalledApps();
            dynamicAppList = JSON.parse(appsJson);
            dynamicAppList.sort((a, b) => a.appName.localeCompare(b.appName, 'zh'));
            console.log(`[AppList] Loaded ${dynamicAppList.length} installed apps`);
        } catch (e) {
            console.error('[AppList] Failed to load:', e);
            dynamicAppList = null;
        }
    }
}

function showAppDropdown() {
    const dropdown = document.getElementById('appDropdownList');
    if (!dropdown) return;
    
    // 如果有动态列表，显示下拉
    if (dynamicAppList && dynamicAppList.length > 0) {
        filterAppList();
        dropdown.classList.remove('hidden');
        appDropdownVisible = true;
    }
}

function hideAppDropdown() {
    const dropdown = document.getElementById('appDropdownList');
    if (dropdown) {
        dropdown.classList.add('hidden');
        appDropdownVisible = false;
    }
}

function filterAppList() {
    const dropdown = document.getElementById('appDropdownList');
    const input = document.getElementById('taskAppPackage');
    if (!dropdown || !input) return;
    
    const filter = input.value.toLowerCase().trim();
    // [v7.11.1] 手动修改输入时清除旧的选中包名，避免保存回退
    if (input.dataset.selectedPackage) {
        const selectedName = resolveAppInputValue(input.dataset.selectedPackage);
        if (input.value.trim() !== selectedName && input.value.trim() !== input.dataset.selectedPackage) {
            delete input.dataset.selectedPackage;
        }
    }
    
    // 优先使用动态列表，降级使用内置词典
    let apps = [];
    if (dynamicAppList && dynamicAppList.length > 0) {
        apps = dynamicAppList;
    } else {
        // 降级：使用内置 APP_DIRECTORY
        apps = Object.entries(APP_DIRECTORY).map(([name, pkg]) => ({
            appName: name,
            packageName: pkg
        }));
    }
    
    // 过滤匹配
    const filtered = apps.filter(app => 
        app.appName.toLowerCase().includes(filter) || 
        app.packageName.toLowerCase().includes(filter)
    ).slice(0, 20); // 最多显示 20 个
    
    if (filtered.length === 0) {
        dropdown.innerHTML = '<div class="app-dropdown-item" style="color: var(--text-color-light); cursor: default;">无匹配应用，可直接输入包名</div>';
    } else {
        dropdown.innerHTML = filtered.map(app => `
            <div class="app-dropdown-item" onclick="selectApp('${app.packageName}', '${app.appName.replace(/'/g, "\\'")}')">
                <div class="app-dropdown-item-name">${app.appName}</div>
                <div class="app-dropdown-item-pkg">${app.packageName}</div>
            </div>
        `).join('');
    }
    
    dropdown.classList.remove('hidden');
    appDropdownVisible = true;
}

function selectApp(packageName, appName) {
    const input = document.getElementById('taskAppPackage');
    if (input) {
        // 显示应用名，实际值存储包名
        input.value = appName;
        input.dataset.selectedPackage = packageName;
    }
    hideAppDropdown();
}

// 点击外部关闭下拉列表
document.addEventListener('click', function(e) {
    if (appDropdownVisible) {
        const dropdown = document.getElementById('appDropdownList');
        const input = document.getElementById('taskAppPackage');
        if (dropdown && input && !dropdown.contains(e.target) && e.target !== input) {
            hideAppDropdown();
        }
    }
});

function resolveAppInputValue(appPackage) {
    if (!appPackage) return '';
    // 先从动态列表查找
    if (dynamicAppList) {
        const found = dynamicAppList.find(app => app.packageName === appPackage);
        if (found) return found.appName;
    }
    // 降级：从内置词典查找
    const entry = Object.entries(APP_DIRECTORY).find(([, pkg]) => pkg === appPackage);
    return entry ? entry[0] : appPackage;
}

// [v5.2.0] 获取实际包名（处理用户输入应用名的情况）
function resolveAppPackage(inputValue) {
    if (!inputValue) return '';
    
    // 1. 检查是否有选中的包名
    const input = document.getElementById('taskAppPackage');
    if (input && input.dataset.selectedPackage) {
        const selectedPkg = input.dataset.selectedPackage;
        const selectedName = resolveAppInputValue(selectedPkg);
        if (inputValue === selectedName || inputValue === selectedPkg) {
            return selectedPkg;
        }
    }
    
    // 2. 从动态列表查找
    if (dynamicAppList) {
        const found = dynamicAppList.find(app => 
            app.appName === inputValue || app.packageName === inputValue
        );
        if (found) return found.packageName;
    }
    
    // 3. 从内置词典查找
    if (APP_DIRECTORY.hasOwnProperty(inputValue)) {
        return APP_DIRECTORY[inputValue];
    }
    
    // 4. 直接作为包名使用
    return inputValue;
}

// --- [v4.0.0] Sync State ---
// [v7.1.4] 已移除 LeanCloud 专用变量: cloudDataObject, liveQuery, lastCloudUpdateTime, localDataVersion
// [v9.0.1] 已移除 isSaving / isSyncing / saveQueue：
//   v9.0.0 服务端权威写入架构下，客户端不再直接写 DB，isSaving "防并发保存"已无意义；
//   isSyncing 在 v4.3.2 已从 UI 路径移除，saveQueue 也从未被使用。
// CloudBase 用户使用 DAL 的 watch 实时监听功能

// [v4.8.7] 启动同步锁：防止App启动时旧数据自动保存覆盖云端新数据
let hasCompletedFirstCloudSync = false;

// [v7.28.0] 陈旧端写入门禁：防止长期不活跃的端用陈旧本地数据覆盖云端
let lastCloudSyncAt = parseInt(localStorage.getItem('tb_lastCloudSyncAt') || '0');

const earnColors = [ '#007f5f', '#2b9348', '#55a630', '#80b918', '#aacc00', '#bfd200', '#d4d700', '#dddf00', '#eeef20', '#ffff3f', '#ade8f4', '#48cae4', '#00b4d8', '#0096c7', '#0077b6', '#023e8a' ];
const spendColors = [ '#ffd166', '#ffbe0b', '#fca311', '#fb5607', '#e85d04', '#dc2f02', '#9d0208', '#c9184a', '#ff006e', '#ef476f', '#ff4d6d', '#ff8fa3', '#ffb3c1', '#f78c6b', '#a4133c', '#8338ec' ];
// [v3.10.3] Standardized colors for task view
const TASK_VIEW_EARN_COLORS = ['#4CAF50', '#66BB6A', '#81C784', '#A5D6A7', '#C8E6C9'];
const TASK_VIEW_SPEND_COLORS = ['#f44336', '#FF5722', '#FF9800', '#FFC107', '#F8BBD0'];
const OTHER_COLOR = '#BDBDBD'; // [v3.10.4] Lighter Gray (was #9E9E9E)
// [v6.0.0] “其他”分类专用颜色 - 融入各自色系
const OTHER_EARN_COLOR = '#78909C';  // 蓝灰色，融入绿/蓝色系
const OTHER_SPEND_COLOR = '#F48FB1'; // 粉红色，融入红/橙色系

// [v5.2.0] 系统任务常量（用于屏幕时间管理等系统级奖惩）
const SYSTEM_CATEGORY = '系统';
const SYSTEM_CATEGORY_COLOR = '#607D8B'; // 蓝灰色
// [v7.16.1] 系统子分类常量
const INTEREST_CATEGORY = '利息';
const INTEREST_CATEGORY_COLOR = '#D4AF37'; // [v7.20.3-fix] 黄金色
const SCREEN_TIME_CATEGORY = '屏幕';
// [v7.16.1] 屏幕→蓝绿系、睡眠→红色系备选（避开用户已选颜色）
const SCREEN_TIME_COLORS = ['#26A69A', '#009688', '#00897B', '#00796B', '#00ACC1', '#0097A7'];
const SLEEP_CATEGORY = '睡眠';
const SLEEP_CATEGORY_COLOR = '#3949AB'; // [v7.20.3-fix] 睡眠默认色改为夜色蓝（单一默认色）
const SYSTEM_TASKS = {
    SCREEN_TIME: {
        id: 'system-screen-time',
        name: '屏幕时间管理',
        category: SYSTEM_CATEGORY,
        isSystem: true
    }
};

// [v4.12.0] Bootstrapper: 检查并初始化示例数据
async function checkAndBootstrap() {
    // 直接读取原始字符串，不解析 JSON，速度最快且不报错
    const rawData = localStorage.getItem('timeBankData');
    const hasVisited = localStorage.getItem('tb_has_visited');

    // 判定标准：既没有数据主文件，也没有"已访问"标记，才是纯粹的新用户
    if (!rawData && !hasVisited) {
        localStorage.setItem('tb_has_visited', 'true');
        showFirstLaunchDemoModal();
        return true;
    }
    return false; // 老用户
}

// [v7.10.0] 首次启动示例数据引导弹窗
function showFirstLaunchDemoModal() {
    if (localStorage.getItem('tb_first_launch_demo_shown') === 'true') return;
    localStorage.setItem('tb_first_launch_demo_shown', 'true');

    const content = `
        <div style="text-align: left; font-size: 0.95rem; line-height: 1.7;">
            <p style="margin-bottom: 8px;"><strong>👋 欢迎使用 Time Bank</strong></p>
            <p style="margin-bottom: 12px; color: var(--text-color-light);">导入示例数据，可快速体验“获得时间”和“消费时间”的完整流程。</p>
            <div class="demo-intro-preview">
                <div class="demo-task-card">
                    <div class="demo-task-icon">🏃</div>
                    <div class="demo-task-info">
                        <div class="demo-task-name">晨跑 5 公里</div>
                        <div class="demo-task-meta">获得 · 健康</div>
                    </div>
                    <span class="demo-task-tag">获得</span>
                </div>
                <div class="demo-task-card">
                    <div class="demo-task-icon">🎮</div>
                    <div class="demo-task-info">
                        <div class="demo-task-name">王者荣耀</div>
                        <div class="demo-task-meta">消费 · 娱乐</div>
                    </div>
                    <span class="demo-task-tag">消费</span>
                </div>
            </div>
            <div style="display:flex; gap:12px; margin-top: 16px;">
                <button class="btn btn-secondary" style="flex:1;" onclick="hideInfoModal()">稍后再说</button>
                <button class="btn btn-primary" style="flex:1;" onclick="importDemoFromFirstLaunch()">导入示例数据</button>
            </div>
        </div>
    `;
    showInfoModal('新手引导', content);
}

// [v7.10.0] 首次启动导入示例数据
async function importDemoFromFirstLaunch() {
    localStorage.setItem('tb_onboarding_pending', 'true');
    hideInfoModal();
    await initDemoData();
}

// --- App Initialization and Core UI ---

// [v4.0.0] Modified initApp
// [v6.6.0] CloudBase 版本
async function initApp() {
    console.log("App v9.15.0 Starting (推荐任务智能排序 - 五维度算法 + 跨端同步强度)...");

    // [v9.29.0] Spring Motion: 入场动画由 updateAllUI 首次渲染时触发（而非此处）

    // [v9.12.4] 启动早期恢复 Watch 降级状态（跨刷新保留）
    __safeSetup('initWatchDegradeState', __initWatchDegradeState);

    // 1. 检查 CloudBase 登录状态并刷新缓存
    // 重要：SDK 初始化后，登录状态恢复是异步的，需要轮询等待
    let loginState = null;
    const MAX_RETRIES = 10;
    const RETRY_INTERVAL = 300; // 每 300ms 重试一次

    for (let i = 0; i < MAX_RETRIES; i++) {
        loginState = await refreshLoginState();

        // 检查是否获取到了有效的用户 UID
        const uid = loginState?.user?.uid;
        if (uid) {
            console.log(`[initApp] 第 ${i + 1} 次尝试成功，获取到 UID:`, uid);
            break;
        }

        console.log(`[initApp] 第 ${i + 1} 次尝试获取登录状态失败，${RETRY_INTERVAL}ms 后重试...`);
        await new Promise(resolve => setTimeout(resolve, RETRY_INTERVAL));
    }

    console.log('[initApp] 最终登录状态:', loginState ? 'logged in' : 'not logged in');
    console.log('[initApp] 最终 UID:', loginState?.user?.uid);
    updateAuthUI(loginState);

    // 1.5 引导程序：如需首次初始化示例数据
    await checkAndBootstrap();

    // [v7.2.3] 尽早初始化设备ID（DAL.loadAll 需要用到）
    initDeviceId();

    // [v7.11.4] 加载报告视图本地偏好（分类/任务/周期等）
    loadReportStateLocal();
    // [v9.17.11-fix] 启动早期立即恢复均衡模式本地兜底，防止云端尚未写入或首次启动时状态丢失
    loadBalanceModeLocal();

    // [v9.0.6 hotfix-2] 防御性自愈：检测并修复 localStorage 中损坏的字段（plain object 误存为 Map/Set 字段）
    // 触发场景：v9.0.5 修复任务复活期间的 race condition 可能让 runningTasks/categoryColors
    // 字段被错误地存为 plain object（如 "{}"），导致后续 new Map(plainObject) 抛 "object is not iterable"
    // [v9.2.0] 改造 B: collapsedCategories 已不再写入 timeBankData blob，故本热修复不再覆盖它
    // 自愈策略：
    //   - 正常数组 → 通过
    //   - plain object {k1: v1, k2: v2} → 尝试用 Object.entries/Object.keys 修复
    //   - 空 plain object {} / null / 其他无法修复 → 备份到 *Corrupted 键后重置为空
    if (USE_LOCAL_CACHE) {
        try {
            const raw = localStorage.getItem('timeBankData');
            if (raw) {
                const parsed = JSON.parse(raw);
                let needsRepair = false;
                // [v9.0.9] 彻底移除本地缓存中的 runningTasks
                // 根因：runningTasks 是瞬时状态，由云端 tb_running 表作为唯一权威源。
                // 本地缓存中的 runningTasks（即使是正常数组）会导致幽灵任务复活。
                if (parsed.runningTasks !== undefined) {
                    if (!Array.isArray(parsed.runningTasks)) {
                        console.warn('[v9.0.9] initApp 自愈: runningTasks 非数组，备份后删除');
                        localStorage.setItem('timeBankData_runningTasksCorrupted', JSON.stringify(parsed.runningTasks));
                    } else if (parsed.runningTasks.length > 0) {
                        console.warn(`[v9.0.9] initApp 自愈: 删除本地缓存中的 ${parsed.runningTasks.length} 个 runningTasks，由云端权威管理`);
                    }
                    delete parsed.runningTasks;
                    needsRepair = true;
                }
                if (parsed.categoryColors !== undefined && !Array.isArray(parsed.categoryColors)) {
                    if (parsed.categoryColors && typeof parsed.categoryColors === 'object' && !(parsed.categoryColors instanceof Date) && Object.keys(parsed.categoryColors).length > 0) {
                        console.warn('[v9.0.6 hotfix-2] initApp 自愈: categoryColors 是 plain object，尝试用 Object.entries 修复');
                        parsed.categoryColors = Object.entries(parsed.categoryColors);
                    } else {
                        console.warn('[v9.0.6 hotfix-2] initApp 自愈: categoryColors 无法修复，重置为空');
                        localStorage.setItem('timeBankData_categoryColorsCorrupted', JSON.stringify(parsed.categoryColors));
                        parsed.categoryColors = [];
                    }
                    needsRepair = true;
                }
                if (parsed.collapsedCategories !== undefined && !Array.isArray(parsed.collapsedCategories)) {
                    if (parsed.collapsedCategories && typeof parsed.collapsedCategories === 'object' && !(parsed.collapsedCategories instanceof Date) && Object.keys(parsed.collapsedCategories).length > 0) {
                        console.warn('[v9.0.6 hotfix-2] initApp 自愈: collapsedCategories 是 plain object，尝试用 Object.keys 修复');
                        parsed.collapsedCategories = Object.keys(parsed.collapsedCategories);
                    } else {
                        console.warn('[v9.0.6 hotfix-2] initApp 自愈: collapsedCategories 无法修复，重置为空');
                        localStorage.setItem('timeBankData_collapsedCategoriesCorrupted', JSON.stringify(parsed.collapsedCategories));
                        parsed.collapsedCategories = [];
                    }
                    needsRepair = true;
                }
                if (needsRepair) {
                    localStorage.setItem('timeBankData', JSON.stringify(parsed));
                    console.log('[v9.0.6 hotfix-2] localStorage 自愈完成');
                }
            }
        } catch (e) {
            console.warn('[v9.0.6 hotfix-2] localStorage 自愈检测失败:', e.message);
        }
    }

    // 2. Load Data
    // [v9.15.2] 启动协调：等待 waitForCloudBase 回调中的 tryAutoReLogin 完成。
    // 根因：relogin 路径的 signInWithPassword 会刷新 SDK 内部 access token；
    // 如果 initApp 在它完成前发数据库请求，会携带旧 token
    // → "unauthenticated / credentials not found" 弹窗误伤冷启动用户。
    // 该 promise 总会 resolve（成功/失败/超时三种情况都 resolve），
    // 所以不会让 initApp 永远 pending。15s 上限是冷启动时最坏情况（离线 + 慢网络）兜底。
    try {
        await Promise.race([
            __startupReloginPromise,
            new Promise(r => setTimeout(() => r('timeout'), 15000))
        ]);
        if (!__startupReloginDone) {
            console.warn('[initApp] 启动协调超时（15s），强制继续');
        }
    } catch (_) { /* ignore */ }

    const currentUid = await DAL.getCurrentUid();
    const hasSyncState = auth && typeof auth.hasLoginState === 'function' ? auth.hasLoginState() : null;
    if (currentUid) {
        try {
            // [v9.14.1] 在真正加载业务数据前，先探测数据库鉴权是否就绪。
            // 首次启动/冷启动时 getLoginState 可能已返回 UID，但 access token 尚未同步到数据库请求，
            // 直接 loadAll 会偶发 unauthenticated / credentials not found。
            await ensureDatabaseAuthReady();

            // [v9.1.0] 改造 A: 删除本地缓存秒开路径，强制走云端唯一入口
            // 根因：applyDataState 秒开 + 后台增量同步存在 4 类 drift 风险
            //   (1) 启动瞬间 5 个 watch 抢 WebSocket 失败
            //   (2) Watch onChange `update` 分支不修正 balance/dailyChanges
            //   (3) Watch 漏推时无全量重算兜底
            //   (4) silent bootstrap 用本地覆盖云端
            // 方案 3（纯云端）第一步：业务数据完全由云端权威管理，本地仅作 UI 偏好渲染
            await handlePostLoginDataInit('initApp');
        } catch (e) {
            // [v9.15.1] unauthenticated 错误自动重试：ensureDatabaseAuthReady 已尽力探测，
            // 但极端情况下 access token 仍可能晚于 handlePostLoginDataInit 内部请求。
            // 此处捕获 unauthenticated 错误，短暂等待 token 注入后重试一次 loadAll，
            // 避免"unauthenticated / credentials not found"错误弹窗误伤冷启动用户。
            const errMsg0 = (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler._serializeErrorMessage)
                ? MutationFailureHandler._serializeErrorMessage(e)
                : (e?.message || (typeof e === 'string' ? e : JSON.stringify(e) || String(e) || '未知错误'));
            if (isUnauthenticatedError(e)) {
                console.warn('[initApp] 首次加载遇到 unauthenticated 错误，准备自动刷新 token 后重试');
                // [v9.15.3-fix] catch 块兜底：先用 tryAutoReLogin 主动刷新 token
                // 这一步解决"SDK 内存缓存显示已登录但 token 实际失效"的边缘场景
                // （例如 ensureDatabaseAuthReady 在 if(state) 探测也失败时）。
                // 没保存凭据的用户 tryAutoReLogin 立即返回 false，零开销。
                try {
                    await tryAutoReLogin();
                } catch (_) { /* ignore */ }
                // 等 1.5s 让新的 token 注入到 SDK 请求链路（保险）
                await new Promise(r => setTimeout(r, 1500));
                try {
                    await ensureDatabaseAuthReady();
                    await handlePostLoginDataInit('initApp-retry');
                    console.log('[initApp] 自动重试加载成功');
                } catch (retryErr) {
                    console.error('[initApp] 自动重试仍然失败:', retryErr);
                    console.error('[initApp] 数据加载失败:', e);
                    console.error('[initApp] 错误堆栈:', e?.stack);
                    console.error('[initApp] localStorage.timeBankData 前 200 字符:', (localStorage.getItem('timeBankData') || '').substring(0, 200));
                    hasCompletedFirstCloudSync = false;
                    const errMsg = (typeof MutationFailureHandler !== 'undefined' && MutationFailureHandler._serializeErrorMessage)
                        ? MutationFailureHandler._serializeErrorMessage(retryErr)
                        : (retryErr?.message || (typeof retryErr === 'string' ? retryErr : JSON.stringify(retryErr) || String(retryErr) || '未知错误'));
                    showAlert('数据加载失败: ' + errMsg + '\n\n为防止数据丢失，云端同步已暂停。请刷新页面重试。', '错误');
                }
            } else {
                console.error('[initApp] 数据加载失败:', e);
                // [v9.0.6 hotfix-1] 增加详细错误堆栈，方便定位具体的失败位置
                console.error('[initApp] 错误堆栈:', e?.stack);
                console.error('[initApp] localStorage.timeBankData 前 200 字符:', (localStorage.getItem('timeBankData') || '').substring(0, 200));
                // [v7.9.0] 数据加载失败时，确保 hasCompletedFirstCloudSync 保持 false
                // 这会阻止任何云端保存操作，防止空数据覆盖云端
                hasCompletedFirstCloudSync = false;
                // [v9.12.1] 使用统一错误序列化，避免对象显示为 [object Object]
                showAlert('数据加载失败: ' + errMsg0 + '\n\n为防止数据丢失，云端同步已暂停。请刷新页面重试。', '错误');
            }
        }
    } else if (IS_WEB_ONLY && hasSyncState) {
        // 网页端登录状态可能尚未恢复，先等待云端 UID 可用
        console.warn('[initApp] Web login state pending, delay local load');
        hasCompletedFirstCloudSync = false;
        scheduleWebLoginRestore('initApp');
    } else {
        // [v9.1.0] 改造 A: 未登录用户不再使用本地业务数据
        // 仅恢复 UI 偏好（主题/分类颜色/折叠等），业务数据保持为空
        // 引导用户登录后由 handlePostLoginDataInit 加载云端数据
        console.warn('[initApp] 未登录：仅恢复 UI 偏好，业务数据由登录后云端加载');
        try {
            if (USE_LOCAL_CACHE) {
                applyUIPrefs(getLocalData());
            }
        } catch (uiErr) {
            console.warn('[initApp] UI 偏好恢复失败:', uiErr);
        }
        showToast('⚠️ 请先登录：未登录状态下不会显示业务数据');
    }

    populateAppSuggestions();

    // 3. Init UI components
    renderColorSelectors();
    // [v7.1.7] 先加载本地通知设置，再更新 UI
    loadNotificationSettings();
    loadStartupBackgroundSettings();
    try { updateNotificationSettingsUI(); } catch (e) { console.error('[initApp] updateNotificationSettingsUI failed:', e); }
    try { initMiniCardModeSelector(); } catch (e) { console.error('[initApp] initMiniCardModeSelector failed:', e); }
    try { updateStartupBackgroundSettingsUI(); } catch (e) { console.error('[initApp] updateStartupBackgroundSettingsUI failed:', e); }
    // [v7.11.2] 添加 try-catch 保护，确保设置初始化互不阻断
    try { initScreenTimeSettings(); } catch (e) { console.error('[initApp] initScreenTimeSettings failed:', e); }
    try { initSleepSettings(); } catch (e) { console.error('[initApp] initSleepSettings failed:', e); }
    // [v7.16.2] 冷启动恢复：如果上次有未完成的倒计时且已过期，立即开始睡眠记录
    try {
        const persistedCountdown = localStorage.getItem('sleepCountdownState');
        if (persistedCountdown && !sleepState.isSleeping) {
            const cd = JSON.parse(persistedCountdown);
            if (cd.active && cd.endTime > 0 && Date.now() >= cd.endTime) {
                console.log('[Sleep] 冷启动恢复：检测到过期的倒计时，开始睡眠记录, endTime:', new Date(cd.endTime).toLocaleString());
                sleepCountdownState.endTime = cd.endTime;
                sleepCountdownState.active = true;
                startSleepRecording();
            }
        }
    } catch (e) { console.error('[initApp] 倒计时恢复失败:', e); }
    // [v8.2.10] 初始化金融系统（在数据加载完成后执行，确保云端数据已恢复）
    try { initFinanceSystem(); } catch (e) { console.error('[initApp] initFinanceSystem failed:', e); }
    // [v7.15.0] 初始化余额卡片展开状态
    try { initBalanceCardFinanceState(); } catch (e) { console.error('[initApp] initBalanceCardFinanceState failed:', e); }
    // [v7.16.2] 初始化任务显示数量设置
    try { initTaskDisplaySettings(); } catch (e) { console.error('[initApp] initTaskDisplaySettings failed:', e); }
    try { initRecommendWeightSettings(); } catch (e) { console.error('[initApp] initRecommendWeightSettings failed:', e); }
    // [v7.1.3] 初始化主题设置（从 localStorage 加载，不同步云端）
    const savedTheme = localStorage.getItem('themePreference') || 'system';
    applyTheme(savedTheme);
    initAccentTheme(); // [v6.0.0] 初始化主题色
    initCardVisualMode(); // [v7.20.2] 初始化三态卡片风格
    initBackground(); // [v6.0.0] 初始化背景
    initCardStackWideLayout(); // [v9.13.0] 初始化首页卡片宽屏横向布局
    initMasonryLayout('reportTab'); // [v9.13.0] 初始化报告页 masonry（v9.30.0 起内部跳过 reportTab，仅保留残留列清理）
    initReportWideLayout(); // [v9.30.0] 报告页宽屏模式（单列 + 卡片横向扩容）
    initMasonryLayout('settingsTab'); // [v9.13.0] 初始化设置页 masonry
    initRecommendUI(); // [v9.15.0] 初始化推荐功能 UI（滑杆 + 切换按钮 + 兜底定时器 + visibilitychange）
    startGlobalTimer();
    
    // [v7.9.6] 执行所有自动结算（静默执行，无报告弹窗）
    setTimeout(async () => {
        try {
            // [v9.37.2] 取消交易全量门控：loadAll 已保证进入自动结算时交易全量就绪
            console.log('[AutoSettlement] === 自动结算触发 ===');
            
            // [v7.15.4] 0. 启动时自动清理重复利息交易
            try {
                autoDeduplicateInterest();
            } catch (e) {
                console.error('[AutoSettlement] 利息去重失败:', e);
            }
            
            // 2. 自动结算屏幕时间
            try {
                autoSettleScreenTime();
            } catch (e) {
                console.error('[AutoSettlement] 屏幕时间结算失败:', e);
            }
            
            // 3. 戒除习惯完成检查
            try {
                checkAbstinenceHabits();
            } catch (e) {
                console.error('[AutoSettlement] 戒除习惯检查失败:', e);
            }
            
            // [v7.15.0] 4. 每日利息结算
            try {
                checkAndSettleInterest();
            } catch (e) {
                console.error('[AutoSettlement] 利息结算失败:', e);
            }
            
            console.log('[AutoSettlement] 所有自动结算已完成');
        } catch (e) {
            console.error('[AutoSettlement] 自动结算错误:', e);
        }
    }, 1500); // 延迟1.5秒，确保所有初始化完成
    
    // [v4.8.1] Immediately check reminders on init
    try { dispatchTaskReminders(checkReminders()); } catch (e) { console.error('checkReminders failed on init', e); }
    // [v7.1.0] Check for expired abstinence plans
    try { checkAbstinencePlanExpiry(); } catch (e) { console.error('checkAbstinencePlanExpiry failed on init', e); }
    
    if ('Notification' in window && (notificationSettings.taskNotifyEnabled || notificationSettings.systemNotifyEnabled) && Notification.permission === 'default') { 
        requestNotificationPermission(); 
    } 
    __safeSetup('setupReportEventListeners', setupReportEventListeners);
    __safeSetup('setupTaskModalEventListeners', setupTaskModalEventListeners);
    applyCardLayout(); // [v4.6.0] 应用卡片布局
    initCardStack(); // [v5.10.0] 初始化卡片堆叠

    // [v9.38.2] 已删除 v9.24.0 的一次性 localStorage 清理（早已清理完毕）

    // [v9.15.0] 预热推荐缓存：首次启动时建立时段直方图，确保切到"推荐任务"时立即可用
    try {
        if (typeof recomputeRecommendations === 'function') recomputeRecommendations();
    } catch (e) { console.error('[initApp] recomputeRecommendations 预热失败:', e); }
    
    // [v6.6.0] 更新云端状态 UI
    updateCloudStatusUI();

    // [v9.3.3 final] 启动综合同步状态显示器周期更新（5s 一次，让"X秒前"自然递减）
    // 注意：即使未登录也要启动，状态会显示"未登录"（inactive）
    __startSyncStatusTick();

    // [v7.14.1] 初始化 Tab 指示器位置
    initTabIndicator();

    // [v9.12.0] 启动 AI 助手定时检查（报告生成 + 同步，每 60 秒一次）
    setInterval(() => {
        if (typeof AI_ASSISTANT_SERVICE !== 'undefined') {
            if (AI_ASSISTANT_SERVICE.checkScheduledReport) AI_ASSISTANT_SERVICE.checkScheduledReport();
            if (AI_ASSISTANT_SERVICE.checkScheduledSync) AI_ASSISTANT_SERVICE.checkScheduledSync();
        }
    }, 60000);
}

// [v9.0.10 修复] updateCloudStatusUI 已迁移到 updateWatchStatusUI（消除重复声明 SyntaxError）
// 保留 updateCloudStatusUI 作为薄包装，调用 updateWatchStatusUI（见文件下方）

// [v9.12.4] 启动时恢复 Watch 降级状态（跨刷新保留）
// 必须在 initApp 早期调用
function __initWatchDegradeState() {
    try {
        __loadWatchDegradeState();
        if (typeof updateCloudStatusUI === 'function') updateCloudStatusUI();
    } catch (e) {
        console.warn('[Watch] 初始化降级状态失败:', e?.message);
    }
}

// [v9.0.10 完善] 显示 Watch 诊断面板（点击状态条触发）
// [v9.2.3] 增强：打开时启动 1s 刷新定时器，让倒计时实时跳动；关闭时清理
function showWatchDiagnostics() {
    try {
        const modal = document.getElementById('watchDiagnosticsModal');
        if (!modal) {
            // 诊断面板未在 index.html 中实现 → fallback 到 console 输出
            console.log('[Watch] === 诊断信息 ===');
            console.log('状态：', __watchDegradeStatus);
            console.log('失败次数：', __watchFailCount, '/', typeof MAX_RECONNECT_ATTEMPTS !== 'undefined' ? MAX_RECONNECT_ATTEMPTS : 8);
            console.log('失败原因：', __watchLastReason);
            console.log('最后心跳：', __watchLastHeartbeatAt ? new Date(__watchLastHeartbeatAt).toLocaleString('zh-CN') : '无');
            console.log('首次失败：', __watchFirstFailAt ? new Date(__watchFirstFailAt).toLocaleString('zh-CN') : '无');
            if (typeof showToast === 'function') showToast('诊断信息已输出到控制台（F12）');
            return;
        }
        // 填充弹窗字段
        const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
        setText('diagStatus', __watchDegradeStatus);
        setText('diagFailCount', `${__watchFailCount} / ${typeof MAX_RECONNECT_ATTEMPTS !== 'undefined' ? MAX_RECONNECT_ATTEMPTS : 8}`);
        setText('diagLastReason', __watchLastReason || '无');
        setText('diagLastHeartbeat', __watchLastHeartbeatAt ? new Date(__watchLastHeartbeatAt).toLocaleString('zh-CN') : '无');
        setText('diagFirstFailAt', __watchFirstFailAt ? new Date(__watchFirstFailAt).toLocaleString('zh-CN') : '无');
        modal.classList.add('show');
        // [v9.2.3] 启动自动刷新：实时更新诊断面板
        __startWatchDiagnosticsAutoRefresh();
    } catch (e) {
        console.error('[Watch] 显示诊断面板失败:', e?.message);
    }
}

// [v9.2.3] 诊断面板自动刷新：每 1s 更新倒计时 + 状态文字
let __watchDiagRefreshTimer = null;
function __startWatchDiagnosticsAutoRefresh() {
    // 先清理旧的
    if (__watchDiagRefreshTimer) {
        clearInterval(__watchDiagRefreshTimer);
        __watchDiagRefreshTimer = null;
    }
    __watchDiagRefreshTimer = setInterval(() => {
        const modal = document.getElementById('watchDiagnosticsModal');
        // 面板已关闭 → 清理定时器
        if (!modal || !modal.classList.contains('show')) {
            clearInterval(__watchDiagRefreshTimer);
            __watchDiagRefreshTimer = null;
            return;
        }
        const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
        setText('diagStatus', typeof __watchDegradeStatus !== 'undefined' ? __watchDegradeStatus : '--');
        setText('diagFailCount', `${typeof __watchFailCount !== 'undefined' ? __watchFailCount : 0} / ${typeof MAX_RECONNECT_ATTEMPTS !== 'undefined' ? MAX_RECONNECT_ATTEMPTS : 8}`);
        setText('diagLastReason', (typeof __watchLastReason !== 'undefined' && __watchLastReason) ? __watchLastReason : '无');
        setText('diagLastHeartbeat', __watchLastHeartbeatAt ? new Date(__watchLastHeartbeatAt).toLocaleString('zh-CN') : '无');
        setText('diagFirstFailAt', __watchFirstFailAt ? new Date(__watchFirstFailAt).toLocaleString('zh-CN') : '无');
    }, 1000);
}

function closeWatchDiagnostics() {
    const modal = document.getElementById('watchDiagnosticsModal');
    if (modal) modal.classList.remove('show');
}

// [v9.2.3] 重启应用：完全关闭 + 重新打开（替代旧的"重置 Watch"+"手动同步"两个无功能按钮）
// 触发场景：用户点击监听状态显示器右侧的 🔄 "重启" 按钮
// 实现：
//   1. 优先调用 Android 原生桥接（彻底关闭进程后启动新实例，用户看到"关闭→打开"的完整周期）
//   2. 降级方案：window.location.reload()（仅 WebView 内部刷新，进程不变）
//   3. 再降级：直接刷新（极端情况）
function handleRestartApp() {
    console.log('🔄 [v9.2.3] 用户触发应用重启');
    // 显示一个轻量提示（因为接下来会立即重启，复杂提示没意义）
    if (typeof showToast === 'function') {
        showToast('🔄 正在重启应用...');
    }
    // 优先用 Android 桥接
    if (typeof Android !== 'undefined' && typeof Android.restartApp === 'function') {
        try {
            Android.restartApp();
            return; // 不会执行后续代码（Activity 已 finish + killProcess）
        } catch (e) {
            console.warn('[v9.2.3] Android.restartApp 调用失败，降级到 location.reload:', e?.message);
        }
    }
    // 降级方案：WebView 内部刷新
    try {
        window.location.reload();
    } catch (e) {
        console.error('[v9.2.3] location.reload 也失败:', e?.message);
    }
}

// [通知治理·批次3] 任务提醒真正落地：此前 checkReminders() 的返回值被丢弃，提醒从未弹出
// 会话级去重：同一 taskId + remindTime 只发一次（循环提醒的 remindTime 会滚动到下一周期，不受影响）
const __dispatchedReminderKeys = new Set();
function dispatchTaskReminders(triggered) {
    if (!Array.isArray(triggered) || triggered.length === 0) return;
    triggered.forEach(r => {
        if (!r || !r.taskId) return;
        const key = r.taskId + '|' + (r.remindTime || '');
        if (__dispatchedReminderKeys.has(key)) return;
        __dispatchedReminderKeys.add(key);
        showNotification(r.title || '⏰ 任务提醒', r.body || `任务「${r.taskName}」的提醒时间到了`, 'reminder');
    });
}

function startGlobalTimer() { 
    if (timerInterval) clearInterval(timerInterval); 
    timerInterval = setInterval(() => { 
        updateRunningTimers(); 
        dispatchTaskReminders(checkReminders()); 
        // [v7.4.0] 睡眠中时更新时长显示
        if (sleepState && sleepState.isSleeping) {
            updateSleepDurationDisplay();
        }
    }, 1000); 
}

// [v7.39.6] checkHabitStreak 已移除：isBroken 状态已删除，streak=0 直接表示断签
function refreshHabitStatuses() {
    // 无需额外状态同步，streak 值由 rebuildHabitStreak 维护
}

/**
 * [v9.37.2] 冷启动终点：收起加载页 + 放行交互 + 播放入场动画
 * 设计变更（取消"首屏可交互"中间态）：
 *   原实现把这些动作挂在 updateAllUI 首次渲染（T14），而 T14 早于 subscribeAll 完成（T15），
 *   于是产生"界面已可点、但实时通道未建立、数据仍可能不全"的中间状态。
 *   现在统一由 T15（实时就绪）释放 —— 用户看到加载页 → 直接进入完整可用状态，无中间态。
 * 幂等：可被 T15 与 4s 兜底定时器重复调用，只有第一次生效。
 */
function __bootFinishLoadingPage() {
    if (window.__earnEntrancePlayed) return;
    window.__earnEntrancePlayed = true;
    try {
        if (window.__bootStage) window.__bootStage('准备就绪');
        // [v9.37.3-DEBUG] 启动结束：断开长任务探针（启动期诊断用，日常不再监听）
        try {
            if (window.__bootLongTaskPo) { window.__bootLongTaskPo.disconnect(); window.__bootLongTaskPo = null; }
        } catch (e) { /* 忽略 */ }
        const indicator = document.getElementById('earnLoadingIndicator');
        if (indicator) indicator.classList.add('done');
        document.body.classList.add('data-ready');
        document.body.classList.add('spring-entrance');
        setTimeout(() => document.body.classList.remove('spring-entrance'), 1500);
        // [主动冒泡已移除] 打开 App：仅按需静默刷新双层画像，不再弹任何主动建议/气泡（失败静默不打扰）
        try { if (window.AI_BRAIN && typeof AI_BRAIN.onAppOpen === 'function') AI_BRAIN.onAppOpen(); } catch (e) { /* 忽略 */ }
        const spring = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
        const settle = (el, delay, dur) => {
            if (el && el.animate) {
                el.animate([
                    { opacity: 0, transform: 'translateY(-18px) scale(1.05)' },
                    { opacity: 1, transform: 'translateY(0) scale(1)' }
                ], { duration: dur || 560, delay: delay, easing: spring, fill: 'backwards' });
            }
        };
        settle(document.getElementById('cardStack'), 0, 620);
        settle(document.querySelector('#earnTab .recent-tasks-header'), 100, 480);
        settle(document.getElementById('recentEarnTasks'), 170, 480);
        settle(document.querySelector('#earnTab .section-title-container'), 240, 480);
        settle(document.getElementById('categoryEarnTasks'), 310, 520);
        // [v9.37.2] 放行界面后再分批写回启动期被抑制的习惯连胜（避免与首屏/实时通道抢请求通道）
        setTimeout(() => {
            try { if (typeof __flushHabitCloudSync === 'function') __flushHabitCloudSync(); } catch (e2) { /* 忽略 */ }
        }, 800);
    } catch (e) {
        console.warn('[v9.37.2] [__bootFinishLoadingPage] 放行异常（不影响数据）:', e?.message || e);
    }
}

function updateAllUI() {
    // [v9.34.2-diag] 首屏分步耗时打点：定位冷启动渲染瓶颈（仅数据就绪后的首次调用测量，后续零开销）
    const __measure = !window.__updateAllUIProfiled && (typeof __dataLoaded === 'undefined' || __dataLoaded);
    let __prevMark = 0;
    const __mark = (name) => {
        if (!__measure) return;
        const n = performance.now();
        (window.__updateAllUIParts = window.__updateAllUIParts || []).push(`${name}=${(n - __prevMark).toFixed(0)}ms`);
        __prevMark = n;
    };
    if (__measure) { window.__updateAllUIProfiled = true; __prevMark = performance.now(); }
    // [v9.0.1] isSyncing / isSaving 已被移除，UI 刷新无任何同步锁拦截
    refreshHabitStatuses(); __mark('refreshHabitStatuses');
    updateRecentTasks(); __mark('updateRecentTasks');
    updateCategoryTasks(); __mark('updateCategoryTasks');
    updateBalance(); __mark('updateBalance');
    // [v9.37.3] 首屏这次把"桌面小组件更新"让到入场之后：它走 Android bridge，实测手机 74ms / 平板 5~7ms，
    //   且对首屏可见内容毫无贡献；后续调用照旧同步执行
    if (__measure) {
        setTimeout(() => { try { updateWidgets(); } catch (e) { /* 忽略 */ } }, 1200);
    } else {
        updateWidgets();
    }
    __mark('updateWidgets'); // [v5.10.0] 同步更新桌面小组件
    updateBalanceModeUI(); __mark('updateBalanceModeUI'); // [v7.3.0] 更新均衡模式UI
    updateTurboModeUI(); __mark('updateTurboModeUI'); // [v9.34.0] 更新Turbo模式UI
    updateWatchStatusUI(); __mark('updateWatchStatusUI'); // [v7.30.8] 更新监听状态显示
    if(document.getElementById('reportTab').classList.contains('active')) {
        updateAllReports(); __mark('updateAllReports');
    }
    updateDemoCTAVisibility(); __mark('updateDemoCTAVisibility');
    if (__measure) {
        console.log('[v9.34.2-diag] updateAllUI 首屏分步耗时:', window.__updateAllUIParts.join(', '));
    }
    // [v9.22.S-DEBUG] T14: updateAllUI 完成（DOM 已就绪，可被用户视觉感知）
    try {
        window.__bootProfile = window.__bootProfile || {};
        window.__bootProfile.t14_uiUpdated = performance.now();
        } catch(e) {}
        // [v9.37.3-DEBUG] T14 → 首帧布局/绘制完成：把"JS 逻辑耗时"与"样式/布局/绘制耗时"分开
        // 仅在启动期（加载页未收起）测量，避免日常每次 updateAllUI 都刷日志
        if (!window.__earnEntrancePlayed) {
            try {
                const __t14 = performance.now();
                requestAnimationFrame(() => setTimeout(() => {
                    try {
                        window.__bootProfile.t14_paintDone = performance.now();
                        console.log(`[v9.37.3-DEBUG] T14→首帧布局/绘制完成: ${(performance.now() - __t14).toFixed(0)}ms`);
                    } catch (e2) { /* 忽略 */ }
                }, 0));
            } catch (e) { /* 忽略 */ }
        }
    // [v9.29.1] 首次数据渲染完成：解除全部隐藏 + 移除加载指示器 + 卡片从展开态收起到位
    // [v9.37.2] 上述动作已整体移入 __bootFinishLoadingPage()，改由「实时就绪」(T15) 释放；
    //   此处只负责推进进度文案 + 挂 4s 兜底（subscribeAll 异常时也不让加载页卡死）。
    if (!window.__earnEntrancePlayed) {
        // [v9.37.3] 阶段文案已提前到 subscribeAll 启动处设置，这里只保留兜底定时器
        setTimeout(() => { try { __bootFinishLoadingPage(); } catch (e) { /* 忽略 */ } }, 4000);
    }
}


// --- Swipe Navigation ---
function setupSwipeNavigation() {
    // [v5.0.0] 使用新的滚动容器
    const container = document.getElementById('appScrollContainer') || document.querySelector('.main-container');
    if (!container) return;
    let startX = 0, startY = 0, isTracking = false;

    const shouldIgnore = (target) => {
        // 如果任务卡片拖动激活中，忽略滑动
        if (typeof isTaskDragging !== 'undefined' && isTaskDragging) return true;
        // 如果日历长按激活中，忽略滑动
        if (typeof heatmapTooltipLongPressActive !== 'undefined' && heatmapTooltipLongPressActive) return true;
        // [v5.1.1] 如果时间流图长按激活中，忽略滑动
        if (typeof flowTooltipLongPressActive !== 'undefined' && flowTooltipLongPressActive) return true;
        // 移除 .heatmap-grid 的无条件屏蔽，允许在日历上左右滑动切换页签
        return !!(target.closest('.modal') || target.closest('input, textarea, select') || target.closest('.task-card-menu'));
    };

    container.addEventListener('touchstart', (e) => {
        if (!e.touches || e.touches.length !== 1) return;
        if (shouldIgnore(e.target)) return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        isTracking = true;
    }, { passive: true });

    container.addEventListener('touchend', (e) => {
        if (!isTracking || !e.changedTouches || e.changedTouches.length !== 1) { isTracking = false; return; }
        // 再次检查拖动状态
        if (typeof isTaskDragging !== 'undefined' && isTaskDragging) { isTracking = false; return; }
        // 再次检查长按状态
        if (typeof heatmapTooltipLongPressActive !== 'undefined' && heatmapTooltipLongPressActive) { isTracking = false; return; }
        // [v5.1.1] 检查时间流图长按状态
        if (typeof flowTooltipLongPressActive !== 'undefined' && (flowTooltipLongPressActive || flowTooltipLongPressCooldown)) { isTracking = false; return; }
        const dx = e.changedTouches[0].clientX - startX;
        const dy = e.changedTouches[0].clientY - startY;
        isTracking = false;

        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        const HORIZONTAL_FACTOR = 1.5;
        const MIN_SWIPE = 70;
        if (absX < MIN_SWIPE || absX < absY * HORIZONTAL_FACTOR) return; // 垂直滑动或幅度太小

        const active = getActiveTab();
        const target = e.changedTouches[0].target;
        // 仅在报告页的互动区域屏蔽：互动分析图表、走势分析区域、时间流图区域
        if (active === 'report' && target && target.closest && (target.closest('#chartAnalysisWrapper') || target.closest('#pieChartContainerWrapper') || target.closest('#trendChartContainerWrapper') || target.closest('#trendChartWrapper'))) {
            return;
        }
        const currentIndex = TAB_ORDER.indexOf(active);
        if (currentIndex === -1) return;
        const nextIndex = dx < 0 ? currentIndex + 1 : currentIndex - 1;
        if (nextIndex < 0 || nextIndex >= TAB_ORDER.length) return;
        switchTab(TAB_ORDER[nextIndex]);
    }, { passive: true });
}

// [v9.1.0] dailyChanges 由云端 tb_daily 权威管理，删除客户端全量重算
// 旧函数 recomputeBalanceAndDailyChanges 已废弃，禁止使用
// 如果需要"重算"，请调云端 recalculateBalance action

// 显示/隐藏示例数据导入 CTA，仅在完全无数据时出现
function updateDemoCTAVisibility() {
    const cta = document.getElementById('demoCTA');
    if (!cta) return;
    const hasAnyData = (tasks && tasks.length > 0) || (transactions && transactions.length > 0);
    cta.classList.toggle('hidden', hasAnyData);
}

function handleDemoCTAImport() {
    if (typeof initDemoData === 'function') {
        initDemoData();
    }
}

function hasDemoData() {
    const hasDemoTasks = tasks.some(t => t.id && t.id.startsWith('demo_'));
    const hasDemoTx = transactions.some(tx => tx.taskId && tx.taskId.startsWith('demo_'));
    return { hasDemoTasks, hasDemoTx };
}

function cleanupDemoDataLocal({ markDone = true } = {}) {
    const { hasDemoTasks, hasDemoTx } = hasDemoData();
    if (!hasDemoTasks && !hasDemoTx) return false;

    if (hasDemoTx) {
        transactions = transactions.filter(tx => !(tx.taskId && tx.taskId.startsWith('demo_')));
        markTransactionsDirty(); // [v9.28.0-perf]
    }
    if (hasDemoTasks) {
        tasks = tasks.filter(t => !(t.id && t.id.startsWith('demo_')));
    }

    // 清理运行中任务
    if (runningTasks && runningTasks.size > 0) {
        runningTasks = new Map([...runningTasks.entries()].filter(([taskId]) => !(taskId && taskId.startsWith('demo_'))));
    }

    // 清理无效分类颜色与折叠状态
    const activeCategories = new Set(tasks.map(t => t.category));
    categoryColors.forEach((_, cat) => {
        if (!activeCategories.has(cat)) categoryColors.delete(cat);
    });
    collapsedCategories = new Set([...collapsedCategories].filter(cat => activeCategories.has(cat))); // [v9.2.0] 改造 B: 不再 Proxy
    saveCollapsedCategories(); // [v9.2.0] 改造 B: 同步到 localStorage
    expandedTaskCategories = new Set([...expandedTaskCategories].filter(cat => activeCategories.has(cat)));

    // 重新计算余额（日汇总由云端 tb_daily 推送，禁止本地重算）
    currentBalance = transactions.reduce((sum, tx) => {
        if (tx.undone) return sum;
        return sum + (tx.type === 'earn' ? (tx.amount || 0) : -(tx.amount || 0));
    }, 0);
    transactions.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    if (markDone) {
        localStorage.setItem('tb_demo_cleanup_done', 'true');
    }
    return true;
}

async function cleanupDemoDataOnLogin() {
    if (localStorage.getItem('tb_demo_cleanup_done') === 'true') return false;

    const demoTaskIds = tasks.filter(t => t.id && t.id.startsWith('demo_')).map(t => t.id);
    const demoTxIds = transactions.filter(tx => tx.taskId && tx.taskId.startsWith('demo_')).map(tx => tx.id);
    const changed = cleanupDemoDataLocal({ markDone: true });

    if (!changed) return false;

    // 同步删除云端示例数据（登录状态下）
    if (isLoggedIn()) {
        demoTaskIds.forEach(taskId => {
            DAL.deleteTask(taskId).catch(err => console.error('[cleanupDemoDataOnLogin] 删除示例任务失败:', taskId, err.message));
        });
        demoTxIds.forEach(txId => {
            DAL.deleteTransaction(txId).catch(err => console.error('[cleanupDemoDataOnLogin] 删除示例交易失败:', txId, err.message));
        });
    }

    updateAllUI();
    saveLocalCache();
    return true;
}

async function ensureEmptyProfileForNewUser() {
    try {
        // [v9.2.3] 防御：先检查是否真的没有 profile
        // 根因：v9.2.3 移除 if(hasData) gate 后，handlePostLoginDataInit 在 hasProfile=false 时会调到这里
        //       若因冷启动瞬态错误导致 hasProfile 误判为 false，会重复创建空 profile 并污染云端
        const existingProfile = await DAL.loadProfile();
        if (existingProfile) {
            console.log('[ensureEmptyProfileForNewUser] Profile 已存在（防御命中），跳过创建');
            hasCompletedFirstCloudSync = true;
            return false; // 返回 false 表示"未创建新 profile"
        }
        // 真的没有 → 创建
        await DAL.createEmptyProfile();
        await DAL.loadProfile();
        hasCompletedFirstCloudSync = true;
        return true;
    } catch (e) {
        console.error('[ensureEmptyProfileForNewUser] 创建 Profile 失败:', e.message);
        return false;
    }
}

async function handlePostLoginDataInit(source = 'login', useIncremental = false) {
    // [v9.12.2] 保存 _openid 到原生层，供 CloudSyncWorker 鉴权调用云函数
    try {
        const uid = await DAL.getCurrentUid();
        if (uid && window.Android?.saveUserOpenId) {
            window.Android.saveUserOpenId(uid);
        }
    } catch (e) { /* ignore */ }

    // [v9.0.0] 启动时恢复离线变更队列
    loadMutationQueue();

    setAuthStatus('加载中...', 'status-syncing');

    // [v9.2.3] 移除 if(hasData) gate：DAL.init() 仅作"是否需要创建空 profile"的判断
    // 根因：v9.2.2 之前，hasData=false 时整个数据加载链（loadAll + subscribeAll + updateAllUI + startActiveSync）被跳过
    //       旧 else 分支只调 subscribeAll()（显示"已同步 ✅"），不调 loadAll/updateAllUI → 用户看到"已登录+已同步"但无数据
    // 根因补充：useIncremental 已废弃（v9.1.0 改造 A），保留参数仅作历史兼容
    if (useIncremental) {
        console.warn('[handlePostLoginDataInit] [v9.1.0] useIncremental=true 已废弃，强制走全量 loadAll');
    }

    let hasProfile = false;
    try {
        hasProfile = await DAL.init();
    } catch (initErr) {
        // [v9.2.3] init 探测失败不阻塞数据加载：降级到全量 loadAll
        console.warn('[handlePostLoginDataInit] init 探测失败，降级到全量 loadAll:', initErr.message);
    }

    // 没有 profile → 创建空 profile + 平台差异化欢迎提示
    if (!hasProfile) {
        console.log('[handlePostLoginDataInit] 云端无 Profile，创建空 Profile');
        const created = await ensureEmptyProfileForNewUser();
        if (created) {
            if (IS_WEB_ONLY) {
                // [v7.18.4] 网页端：强制使用云端唯一真相
                showNotification('📦 欢迎使用', '您可以导入之前的备份数据，或开始全新体验', 'system');
            } else {
                // 安卓端：检测本地是否有旧数据，提示用户手动导入
                const localData = USE_LOCAL_CACHE ? getLocalData() : null;
                if (localData && (localData.transactions?.length > 0 || localData.tasks?.length > 0)) {
                    // [通知治理] 原「检测到本地旧数据」提示为死调用（type=info 从未生效），已删除；导入入口仍在设置页
                    console.log('[handlePostLoginDataInit] 检测到本地旧数据，可在设置页使用"导入数据"');
                } else {
                    showNotification('📦 欢迎使用', '您可以导入之前的备份数据，或开始全新体验', 'system');
                }
            }
        }
    }

    // [v9.2.3] 始终全量加载（无论 hasProfile=true/false，loadAll 都会去云端拉取）
    // [v9.37.2] 取消渐进加载：交易并行分页一次拉全（约 1 轮网络往返），
    // 加载页等到「全量数据 + 实时就绪」再放行交互，不再有"首屏可交互"中间态
    await DAL.loadAll();
    // [v9.23.0] subscribeAll 后台化：先收尾再后台建 watch，避免阻塞首屏
    DAL.subscribeAll().catch(err => {
        console.warn('[v9.23.0] [handlePostLoginDataInit] 后台 subscribeAll 失败:', err?.message || err);
    });
    // [v9.37.3] 阶段文案提前到"实时连接"：原实现该文案在首屏渲染（updateAllUI）内部才设置，
    //   于是"文案刚变"与"紧接着的布局阻塞"同时发生，观感上像是切换阶段导致的跳变
    try { if (window.__bootStage) window.__bootStage('正在建立实时连接…'); } catch (e) { /* 忽略 */ }
    // 收尾
    // [v9.34.2-diag] cleanupDemoDataOnLogin 位于 loadAll 与首屏渲染之间，测量其耗时
    const __cleanupStart = performance.now();
    await cleanupDemoDataOnLogin();
    console.log(`[v9.34.2-diag] cleanupDemoDataOnLogin 耗时 ${(performance.now() - __cleanupStart).toFixed(0)}ms`);
    updateAllUI();
    // [v7.25.4] 启动主动同步机制
    startActiveSync();
    // [v9.17.11-fix] 启动完成后从原生悬浮窗服务恢复 runningTasks，
    // 解决 WebView 重建后 runningTasks 为空、首次点击悬浮窗回 App 任务卡片不显示运行中的问题。
    try {
        if (typeof recoverRunningTasksFromNativeService === 'function') {
            await recoverRunningTasksFromNativeService();
        }
    } catch (e) {
        console.warn('[handlePostLoginDataInit] 从原生悬浮窗恢复运行中任务失败:', e.message);
    }
    // [v9.2.3] loadAll → subscribeAll 内部会调用 setAuthStatus('已同步 ✅', 'status-online')，此处不重复
}

// 用户开始创建自有任务时的示例数据清理引导（已移除提示）
async function maybeCleanupDemoDataOnFirstUse() {
    return;
}

// ============================================
// [v4.6.0] 报告卡片管理器
// ============================================
// [v9.19.2] 报告卡片默认顺序：活动日历、时间概览、构成分析、走势分析、详细数据、时光
//   v9.19.1 旧顺序为「活动日历、时间概览、构成分析、详细数据、走势分析、时光」，
//   本版本将 trendChart 提前到 dataTable 之前，便于在看饼图后直接看走势趋势
// [v9.35.1] 移除时光卡片（aiCompanion）：AI 对话/报告入口改由悬浮麦克风触发，卡片 DOM 已删除
const DEFAULT_CARD_ORDER = ['balanceTrend', 'activityHeatmap', 'kpiDashboard', 'chartAnalysis', 'trendChart', 'dataTable'];
let cardLayoutConfig = null;

function getCardLayoutConfig() {
    if (cardLayoutConfig) return cardLayoutConfig;
    // [v9.38.2] 已删除两代旧默认顺序迁移（v9.19.2 / v9.29.1）与旧卡片 ID 迁移（analysisDashboard → kpiDashboard）：
    // 这些迁移早已在各自版本完成，保存的配置都是现行格式。
    try {
        const saved = localStorage.getItem('tb_card_layout');
        if (saved) {
            const savedConfig = JSON.parse(saved);
            // [v9.35.1] 时光卡片已删除：历史保存的配置中滤除 aiCompanion，避免卡片管理器出现幽灵条目
            const migratedConfig = savedConfig.filter(c => c.id !== 'aiCompanion');
            // 确保所有当前默认卡片都在配置中
            DEFAULT_CARD_ORDER.forEach(id => {
                if (!migratedConfig.find(c => c.id === id)) {
                    migratedConfig.push({ id, visible: true });
                }
            });
            cardLayoutConfig = migratedConfig;
        } else {
            cardLayoutConfig = DEFAULT_CARD_ORDER.map(id => ({ id, visible: true }));
        }
    } catch (e) {
        cardLayoutConfig = DEFAULT_CARD_ORDER.map(id => ({ id, visible: true }));
    }
    return cardLayoutConfig;
}

function saveCardLayoutConfig() {
    try {
        localStorage.setItem('tb_card_layout', JSON.stringify(cardLayoutConfig));
    } catch (e) {}
}

function applyCardLayout() {
    const config = getCardLayoutConfig();
    const reportTab = document.getElementById('reportTab');
    const cards = reportTab.querySelectorAll('.report-section[data-card-id]');
    const cardMap = {};
    cards.forEach(card => { cardMap[card.dataset.cardId] = card; });

    // 按配置顺序重新排列
    const managerEntry = reportTab.querySelector('.card-manager-entry');
    config.forEach(item => {
        const card = cardMap[item.id];
        if (card) {
            card.style.display = item.visible ? '' : 'none';
            reportTab.insertBefore(card, managerEntry);
        }
    });
}

function openCardManager() {
    const modal = document.getElementById('cardManagerModal');
    modal.classList.remove('hidden');
    renderCardManagerList();
}

function closeCardManager() {
    const modal = document.getElementById('cardManagerModal');
    modal.classList.add('hidden');
    applyCardLayout();
}

// [v7.14.0] 桌面小组件选择器
function openWidgetSelector() {
    // [v7.14.1] 检查是否支持添加桌面小组件
    if (window.Android && Android.canAddWidget) {
        if (!Android.canAddWidget()) {
            showWidgetPermissionModal();
            return;
        }
    }
    const modal = document.getElementById('widgetSelectorModal');
    modal.classList.remove('hidden');
}

function closeWidgetSelector() {
    const modal = document.getElementById('widgetSelectorModal');
    modal.classList.add('hidden');
}

function addWidgetToHomeScreen(widgetType) {
    // 调用安卓原生方法添加小组件到桌面
    if (window.Android && Android.addWidgetToHomeScreen) {
        Android.addWidgetToHomeScreen(widgetType);
    } else {
        showWidgetGuide();
    }
}

/* ===================== [v9.36.x] Time Bot 外观定制 ===================== */
// 前置：依赖 time-bot-engine 的全局 GROK_GEO（懒加载，将在调用处做存在性判断）
const TIME_BOT_CFG = {
    key: 'tb_bot_config',
    // 外形：前 9 个为精选，其余为"展开更多"可查看
    shapes: ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'cylinder', 'hex', 'cloud', 'teardrop', 'gem', 'crystal', 'shield', 'dome', 'arch', 'wedge', 'capsule', 'leaf'],
    shapeLabels: { blob: '团子', pebble: '卵石', bean: '豆子', egg: '蛋', squircle: '圆角方', tablet: '药片', cylinder: '圆柱', hex: '六边', cloud: '云朵', teardrop: '泪滴', gem: '宝石', crystal: '水晶', shield: '盾', dome: '穹顶', arch: '拱门', wedge: '楔形', capsule: '胶囊', leaf: '叶片' },
    colors: [['black', '黑'], ['brown', '棕'], ['red', '红'], ['orange', '橙'], ['yellow', '黄'], ['green', '绿'], ['cyan', '青'], ['blue', '蓝'], ['violet', '紫'], ['magenta', '品红'], ['gray', '灰']],
    // 待机情绪候选：state 名称 + 中文标签。ROT_STATES 默认 4 个
    states: [['happy', '快乐'], ['curious', '好奇'], ['drowsy', '困倦'], ['playful', '调皮'], ['excited', '兴奋'], ['proud', '得意'], ['suspicious', '狐疑'], ['confused', '困惑']],
    defaultStates: ['happy', 'curious', 'drowsy', 'playful'],
    // 反馈强度
    defaultFeedback: 'full',
    // 眼睛
    defaultEye: 'cream',
    // 待机节拍（秒）
    defaultTempo: 4,
    // 默认外形/颜色
    defaultShape: 'blob',
    defaultColor: 'gray'   // [v9.36.4] 默认灰色中心渐变（原 grok 默认黑，黑在暗色主页不可见）
};

function _tbGetConfig() {
    try {
        const raw = localStorage.getItem(TIME_BOT_CFG.key);
        if (raw) return Object.assign({}, JSON.parse(raw));
    } catch (e) {}
    return {};
}

// 读取单项配置，未设置则返回默认
function _tbCfg(name, def) {
    const cfg = _tbGetConfig();
    return cfg[name] !== undefined ? cfg[name] : def;
}

function openTimeBotConfig() {
    const modal = document.getElementById('timeBotConfigModal');
    if (!modal) return;
    // [v9.36.5] 重新打开时恢复全局 footer 与行为列表视图（避免停留上次编辑器态）
    const mf = modal.querySelector('.modal-footer');
    if (mf) mf.style.display = '';
    const list = document.getElementById('tbSceneList');
    const ed = document.getElementById('tbSceneEditor');
    if (list) list.classList.remove('hidden');
    if (ed) ed.classList.add('hidden');
    renderTimeBotConfig();
    // [v9.36.4] 双 tab：默认回到「外观」页
    if (typeof setTimeBotTab === 'function') setTimeBotTab('appearance');
    modal.classList.remove('hidden');
    // 打开时刷新预览
    if (typeof TimeBot !== 'undefined' && TimeBot.refreshConfigPreview) TimeBot.refreshConfigPreview();
}

function closeTimeBotConfig() {
    const modal = document.getElementById('timeBotConfigModal');
    if (modal) modal.classList.add('hidden');
}

// 渲染外形按钮的小 SVG 缩略（用 body.path，与引擎一致）
function _tbShapeThumb(shapeName) {
    const p = (typeof window.GROK_GEO !== 'undefined' && window.GROK_GEO.shapes && window.GROK_GEO.shapes[shapeName]) ? window.GROK_GEO.shapes[shapeName].path : '';
    if (!p) return shapeName.slice(0, 2);
    return `<svg viewBox="0 0 229 229" aria-hidden="true"><path d="${p}" fill="currentColor"/></svg>`;
}

function renderTimeBotConfig() {
    const shape = _tbCfg('shape', TIME_BOT_CFG.defaultShape);
    const color = _tbCfg('color', TIME_BOT_CFG.defaultColor);
    const eye = _tbCfg('eye', TIME_BOT_CFG.defaultEye);
    const states = _tbCfg('states', TIME_BOT_CFG.defaultStates);
    const tempo = String(_tbCfg('tempo', TIME_BOT_CFG.defaultTempo));
    const feedback = _tbCfg('feedback', TIME_BOT_CFG.defaultFeedback);

    // 外形网格（直接展示所有外形）
    const grid = document.getElementById('timeBotShapeGrid');
    if (grid) {
        grid.innerHTML = TIME_BOT_CFG.shapes.map(s =>
            `<button class="timebot-shape-btn${s === shape ? ' active' : ''}" data-shape="${s}"
                title="${TIME_BOT_CFG.shapeLabels[s] || s}" onclick="setTimeBotShape('${s}')">${_tbShapeThumb(s)}</button>`
        ).join('');
    }

    // 颜色色块
    const colorSw = document.getElementById('timeBotColorSwitcher');
    if (colorSw) {
        colorSw.innerHTML = TIME_BOT_CFG.colors.map(c => {
            const on = c[0] === color;
            return `<button class="style-btn${on ? ' active' : ''}" data-color="${c[0]}"
                style="background: ${_tbPalette(c[0])};" title="${c[1]}" onclick="setTimeBotColor('${c[0]}')"></button>`;
        }).join('');
    }

    // 眼睛
    document.querySelectorAll('#timeBotEyeSwitcher .style-btn').forEach(b => b.classList.toggle('active', b.dataset.eye === eye));
    // [v9.36.x] 渐变开关
    const gradient = _tbCfg('gradient', true);
    document.querySelectorAll('#timeBotGradientSwitcher .style-btn').forEach(b => {
        const isOn = b.dataset.gradient === 'on';
        b.classList.toggle('active', isOn === (gradient !== false));
    });
    // 待机节拍
    document.querySelectorAll('#timeBotTempoSwitcher .style-btn').forEach(b => b.classList.toggle('active', b.dataset.tempo === tempo));
    // 反馈强度
    document.querySelectorAll('#timeBotFeedbackSwitcher .style-btn').forEach(b => b.classList.toggle('active', b.dataset.feedback === feedback));

    // 待机情绪 chips
    const wrap = document.getElementById('timeBotStatesWrap');
    if (wrap) {
        wrap.innerHTML = TIME_BOT_CFG.states.map(s => {
            const st = s[0], label = s[1];
            const on = Array.isArray(states) && states.includes(st);
            return `<button class="timebot-state-chip${on ? ' active' : ''}" data-state="${st}" onclick="toggleTimeBotState('${st}')">${label}</button>`;
        }).join('');
    }

    // 同步预览
    if (typeof TimeBot !== 'undefined' && TimeBot.refreshConfigPreview) TimeBot.refreshConfigPreview();
}

function _tbPalette(id) {
    // [v9.36.x] 色块背景跟随渐变开关：渐变模式用 CSS 渐变，纯色模式用 palette 纯色
    const pal = (typeof window.GROK_GEO !== 'undefined' && window.GROK_GEO.palette && window.GROK_GEO.palette[id])
        ? window.GROK_GEO.palette[id].light : (id === 'black' ? '#000000' : '#888888');
    try {
        const gradient = _tbCfg('gradient', true);
        if (gradient !== false && typeof TimeBot !== 'undefined' && TimeBot._inkGradient) return TimeBot._inkGradient(id);
    } catch (e) {}
    return pal;
}

// 写入配置并即时应用到 Bot 与预览
function _tbApply(partial) {
    const cfg = _tbGetConfig();
    const next = Object.assign({}, cfg, partial);
    try { localStorage.setItem(TIME_BOT_CFG.key, JSON.stringify(next)); } catch (e) {}
    if (typeof TimeBot !== 'undefined' && TimeBot.applyConfig) TimeBot.applyConfig(next);
    renderTimeBotConfig();
}

function setTimeBotShape(s) { _tbApply({ shape: s }); }
function setTimeBotColor(c) { _tbApply({ color: c }); }
function setTimeBotEye(e) { _tbApply({ eye: e }); }
function setTimeBotGradient(on) { _tbApply({ gradient: !!on }); }
function toggleTimeBotState(st) {
    const cfg = _tbGetConfig();
    const states = Array.isArray(cfg.states) ? cfg.states.slice() : TIME_BOT_CFG.defaultStates.slice();
    const idx = states.indexOf(st);
    if (idx >= 0) states.splice(idx, 1); else states.push(st);
    if (states.length < 1) return; // 至少保留一种情绪
    _tbApply({ states });
}
function setTimeBotTempo(t) { _tbApply({ tempo: parseInt(t, 10) || 8 }); }
function setTimeBotFeedback(f) { _tbApply({ feedback: f }); }
function resetTimeBotConfig() {
    try { localStorage.removeItem(TIME_BOT_CFG.key); } catch (e) {}
    if (typeof TimeBot !== 'undefined' && TimeBot.applyConfig) TimeBot.applyConfig(_tbGetConfig());
    renderTimeBotConfig();
}
/* ===================== Time Bot 行为工坊 ===================== */

// 内置场景（固定触发点）：key + 中文标签 + 分组
// [v9.36.5] 简化：不再区分完成/结束任务；暂停/继续/撤回/删除不再触发 Time Bot 反应
const TIME_BOT_SCENES = [
    { key: 'onStart', label: '开始任务', group: 'task' },
    { key: 'onComplete', label: '完成任务', group: 'task' },
    { key: 'onSleep', label: '开始睡眠', group: 'life' },
    { key: 'onWake', label: '苏醒', group: 'life' },
    { key: 'onChat', label: 'AI 对话', group: 'ai' },
    { key: 'onConfused', label: 'AI 困惑', group: 'ai' },
    { key: 'onError', label: 'AI 出错', group: 'ai' }
];
const TIME_BOT_GROUP_LABEL = { task: '任务类', life: '作息类', ai: 'AI 交互', custom: '自定义关键词' };

// [v9.36.5] 简化：候选动作仅三种（情绪/变身/特技），话术已移除
const TIME_BOT_STEP_TYPES = { state: '情绪', shape: '变身', trick: '特技' };
const TIME_BOT_TRICKS = [['spin', '转一圈'], ['bounce', '跳一下'], ['burst', '粒子爆花'], ['combo', '连招转圈']];

// 读取行为对象（tb_bot_config.behavior）
function _tbBehavior() { return _tbCfg('behavior', {}) || {}; }
// 写入行为对象
function _tbBehaviorSave(b) {
    const cfg = _tbGetConfig();
    const next = Object.assign({}, cfg, { behavior: b || {} });
    try { localStorage.setItem(TIME_BOT_CFG.key, JSON.stringify(next)); } catch (e) {}
    if (typeof TimeBot !== 'undefined' && TimeBot.applyConfig) TimeBot.applyConfig(next);
}
// 场景候选动作（兼容旧字段 steps 与新字段 actions）
function _tbSceneActs(s) {
    if (!s) return [];
    const list = Array.isArray(s.actions) ? s.actions : (Array.isArray(s.steps) ? s.steps : []);
    return list.filter(Boolean);
}
// 某内置场景是否已自定义（配了 ≥1 个候选动作）
function _tbSceneCustom(b, key) {
    const s = b.scenes && b.scenes[key];
    return !!(s && s.enabled !== false && _tbSceneActs(s).length);
}

// 顶部双 tab 切换
function setTimeBotTab(tab) {
    document.querySelectorAll('.timebot-tabs .tb-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    const ap = document.getElementById('tbPaneAppearance');
    const bh = document.getElementById('tbPaneBehavior');
    if (ap) ap.classList.toggle('hidden', tab !== 'appearance');
    if (bh) bh.classList.toggle('hidden', tab !== 'behavior');
    if (tab === 'behavior') {
        // 保证预览 bot 存在（预览 svg 目前已共享、始终可见）
        if (typeof TimeBot !== 'undefined' && TimeBot.refreshConfigPreview) TimeBot.refreshConfigPreview();
        renderTimeBotBehavior();
    }
}

// 情绪候选（引擎 39 态）
// [v9.36.5] 二级分类统一为「日常状态 / 心得反应 / 智能形态 / 动作状态」，原 divider 重命名
const STATE_ZH = { idle: '待机', sleeping: '睡觉', waking: '醒来', listening: '聆听', thinking: '思考', searching: '搜寻', working: '工作', excited: '兴奋', surprised: '惊讶', suspicious: '狐疑', angry: '生气', drowsy: '困倦', happy: '快乐', curious: '好奇', confused: '困惑', bored: '无聊', proud: '得意', shy: '害羞', sad: '难过', laughing: '大笑', scared: '害怕', playful: '调皮', celebrate: '庆祝', orbit: '环绕', radar: '雷达', progress: '进行', spawning: '出生', humming: '轻鸣', loading: '加载', dictating: '口述', writing: '书写', sending: '发送', receiving: '接收', uploading: '上传', notifying: '提醒', alerting: '警报', dragging: '拖拽', bouncing: '弹跳', 'powering-down': '关机' };
function _tbStateZh(s) { return STATE_ZH[s] || s; }
// 引擎情绪分组（重新命名的中文二级分类）：label → 名称
const STATE_GROUP_ZH = { Lifecycle: '日常状态', Reactions: '心得反应', 'Agent morphs': '智能形态', 'Product lifecycle': '动作状态' };
function _tbStateGroups() {
    try {
        const gs = (window.GROK_META && window.GROK_META.groups) || [];
        if (gs.length) return gs.map(g => ({ name: STATE_GROUP_ZH[g.label] || g.label || '', states: g.states || [] })).filter(g => g.states.length);
    } catch (e) { /* 回落 */ }
    return [{ name: '情绪', states: ['idle','sleeping','waking','listening','thinking','searching','working','excited','surprised','suspicious','angry','drowsy','happy','curious','confused','bored','proud','shy','sad','laughing','scared','playful','celebrate','orbit','radar','progress','humming','writing','dragging','bouncing','powering-down'] }];
}
function _tbStateOptions(sel) {
    let states = [];
    try { (window.GROK_META && window.GROK_META.groups || []).forEach(g => states.push(...(g.states || []))); } catch (e) {}
    if (!states.length) states = Object.keys(STATE_ZH);
    return states.map(s => `<option value="${s}"${s === sel ? ' selected' : ''}>${_tbStateZh(s)}</option>`).join('');
}
function _tbShapeOptions(sel) {
    const sh = (window.GROK_GEO && window.GROK_GEO.shapes) ? Object.keys(window.GROK_GEO.shapes) : TIME_BOT_CFG.shapes;
    return sh.map(s => `<option value="${s}"${s === sel ? ' selected' : ''}>${TIME_BOT_CFG.shapeLabels[s] || s}</option>`).join('');
}

// ---------- 场景列表 ----------
// [v9.36.5] 启用开关提到场景列表层：一开始即可开关某场景是否响应
function tbSceneToggle(key, on, ev) {
    if (ev) { ev.stopPropagation(); ev.preventDefault(); }
    const b = _tbBehavior();
    b.scenes = b.scenes || {};
    const cur = b.scenes[key] || {};
    b.scenes[key] = Object.assign({}, cur, { enabled: !!on });
    _tbBehaviorSave(b);
    renderTimeBotBehavior();
}
function tbCustomToggle(id, on, ev) {
    if (ev) { ev.stopPropagation(); ev.preventDefault(); }
    const b = _tbBehavior();
    const list = Array.isArray(b.custom) ? b.custom : [];
    const i = list.findIndex(x => x.id === id);
    if (i < 0) return;
    list[i] = Object.assign({}, list[i], { enabled: !!on });
    b.custom = list;
    _tbBehaviorSave(b);
    renderTimeBotBehavior();
}
function renderTimeBotBehavior() {
    const root = document.getElementById('tbSceneList');
    if (!root) return;
    const b = _tbBehavior();
    const byGroup = {};
    TIME_BOT_SCENES.forEach(s => { (byGroup[s.group] = byGroup[s.group] || []).push(s); });
    let html = '';
    Object.keys(byGroup).forEach(g => {
        html += `<div class="tb-group-title">${TIME_BOT_GROUP_LABEL[g]}</div>`;
        html += byGroup[g].map(s => {
            const c = _tbSceneCustom(b, s.key);
            const enabled = !(b.scenes && b.scenes[s.key] && b.scenes[s.key].enabled === false);
            return `<div class="tb-scene-row">
                <label class="tb-scene-toggle"><input type="checkbox" ${enabled ? 'checked' : ''} onchange="tbSceneToggle('${s.key}', this.checked)"></label>
                <div class="tb-scene-main" onclick="openTbScene('${s.key}')">
                    <span class="tb-scene-label">${s.label}</span>
                    <span class="tb-scene-badge ${c ? 'custom' : 'default'}">${c ? '自定义' : '默认'}</span>
                </div>
                <span class="tb-scene-chev">›</span>
            </div>`;
        }).join('');
    });
    const customs = Array.isArray(b.custom) ? b.custom : [];
    html += `<div class="tb-group-title">${TIME_BOT_GROUP_LABEL.custom}
        <button class="tb-mini-btn" onclick="event.stopPropagation();addTbCustom()">＋</button></div>`;
    html += customs.length ? customs.map(c => `
        <div class="tb-scene-row">
            <label class="tb-scene-toggle"><input type="checkbox" ${c.enabled !== false ? 'checked' : ''} onchange="tbCustomToggle('${c.id}', this.checked)"></label>
            <div class="tb-scene-main" onclick="openTbCustom('${c.id}')">
                <span class="tb-scene-label">🔑 ${c.label || '未命名'}</span>
                <span class="tb-scene-badge custom">${(c.keywords || []).join(' / ')}</span>
            </div>
            <span class="tb-scene-chev">›</span>
        </div>`).join('')
        : `<div class="tb-empty">还没有自定义关键词场景，点右上 ＋ 新增</div>`;
    root.innerHTML = html;
}

// ---------- 编辑器状态 ----------
// [v9.36.5] 二级分类展开状态：Set<string> = "动作序号|分组名"（仅记录已展开的）
let _tbFoldOpen = new Set();
// _tbEd = { mode:'builtin'|'custom', key, id, label, keywords, enabled, actions:[候选动作] }
let _tbEd = null;
let _tbEdDraft = false;   // 进入编辑器即视为改动，返回列表需保存

// 打开内置场景编辑器
function openTbScene(key) {
    const b = _tbBehavior();
    const s = (b.scenes && b.scenes[key]) || {};
    _tbEd = { mode: 'builtin', key, label: (TIME_BOT_SCENES.find(x => x.key === key) || {}).label || key,
        enabled: s.enabled !== false, actions: _tbSceneActs(s).map(a => JSON.parse(JSON.stringify(a))) };
    _tbEdDraft = false;
    _tbShowEditor();
}
// 打开自定义场景编辑器
function openTbCustom(id) {
    const b = _tbBehavior();
    const c = (Array.isArray(b.custom) ? b.custom : []).find(x => x.id === id) || {};
    _tbEd = { mode: 'custom', id, label: c.label || '', keywords: Array.isArray(c.keywords) ? c.keywords : [],
        enabled: c.enabled !== false, actions: _tbSceneActs(c).map(a => JSON.parse(JSON.stringify(a))) };
    _tbEdDraft = false;
    _tbShowEditor();
}
// 新增自定义场景
function addTbCustom() {
    const b = _tbBehavior();
    const id = 'cu' + Date.now().toString(36);
    const list = Array.isArray(b.custom) ? b.custom : [];
    list.push({ id, label: '', keywords: [], enabled: true, actions: [{ t: 'state', s: 'happy', ms: 1200 }] });
    b.custom = list;
    _tbBehaviorSave(b);
    openTbCustom(id);
}
function delTbCustom(id) {
    const b = _tbBehavior();
    b.custom = (Array.isArray(b.custom) ? b.custom : []).filter(x => x.id !== id);
    _tbBehaviorSave(b);
    renderTimeBotBehavior();
}

// 显示编辑器 / 返回列表
function _tbShowEditor() {
    const list = document.getElementById('tbSceneList');
    const ed = document.getElementById('tbSceneEditor');
    if (list) list.classList.add('hidden');
    if (ed) { ed.classList.remove('hidden'); renderTbEditor(); }
    // [v9.36.5] 进入编辑器时隐藏弹窗全局 footer，避免与编辑器内按钮重复，层级清晰
    const mf = document.querySelector('#timeBotConfigModal .modal-footer');
    if (mf) mf.style.display = 'none';
    // [v9.36.4] 打开场景即自动试播当前剧本，所见即所得
    _tbEnsurePreview();
    setTimeout(() => _tbAutoPlayScript(), 80);
}
function tbEdBack() {
    const list = document.getElementById('tbSceneList');
    const ed = document.getElementById('tbSceneEditor');
    if (list) list.classList.remove('hidden');
    if (ed) ed.classList.add('hidden');
    // [v9.36.5] 返回场景列表时恢复弹窗全局 footer
    const mf = document.querySelector('#timeBotConfigModal .modal-footer');
    if (mf) mf.style.display = '';
    _tbEd = null;
    renderTimeBotBehavior();
}
function tbEdSave() {
    if (!_tbEd) return;
    const b = _tbBehavior();
    if (_tbEd.mode === 'builtin') {
        b.scenes = b.scenes || {};
        b.scenes[_tbEd.key] = { enabled: _tbEd.enabled !== false, actions: _tbEd.actions.slice() };
    } else {
        const list = Array.isArray(b.custom) ? b.custom : [];
        const idx = list.findIndex(x => x.id === _tbEd.id);
        const obj = { id: _tbEd.id, label: _tbEd.label || '', keywords: (_tbEd.keywords || []).map(k => String(k).trim()).filter(Boolean),
            enabled: _tbEd.enabled !== false, actions: _tbEd.actions.slice() };
        if (idx >= 0) list[idx] = obj; else list.push(obj);
        b.custom = list;
    }
    _tbBehaviorSave(b);
    tbEdBack();
}
// 恢复默认（删除该场景自定义）
function tbEdReset() {
    if (!_tbEd || _tbEd.mode !== 'builtin') return;
    const b = _tbBehavior();
    if (b.scenes) delete b.scenes[_tbEd.key];
    _tbBehaviorSave(b);
    _tbEdDraft = false;
    tbEdBack();
}
function tbEdToggleEnabled(on) { if (_tbEd) _tbEd.enabled = !!on; _tbEdDraft = true; renderTbEditor(); }

// ===== 实时预览辅助（预览 svg 已共享、始终可见） =====
function _tbEnsurePreview() {
    // 已有预览实例时不重复重建（避免闪烁）
    const svg = document.getElementById('timeBotPreviewSvg');
    const has = svg && svg.childElementCount > 0;
    if (!has && typeof TimeBot !== 'undefined' && TimeBot.refreshConfigPreview) TimeBot.refreshConfigPreview();
}
function _tbPlayScript(actions) {
    _tbEnsurePreview();
    setTimeout(() => { if (typeof TimeBot !== 'undefined' && TimeBot.previewPlay) TimeBot.previewPlay(actions); }, 60);
}
// 预览单个候选动作（编辑选择时实时反馈）
function _tbPreviewOne(st) { if (st) _tbPlayScript([st]); }
// 打开场景时自动试播（从候选里随机播一个，所见即所得）
function _tbAutoPlayScript() { if (_tbEd && _tbEd.actions.length) _tbPlayScript(_tbEd.actions.slice()); }
// 试播：从候选动作里随机播一个
function tbPreview() {
    if (!_tbEd || !_tbEd.actions.length) return;
    const btn = document.querySelector('#tbSceneEditor .tb-btn[onclick*="tbPreview"]');
    if (btn) {
        btn.textContent = '试播中…';
        btn.disabled = true;
        btn.style.opacity = '0.75';
    }
    const pv = document.querySelector('.timebot-config-preview');
    if (pv) { pv.classList.add('tb-previewing'); }
    _tbPlayScript(_tbEd.actions.slice());
    setTimeout(() => {
        if (btn) { btn.textContent = '▶ 试播（随机）'; btn.disabled = false; btn.style.opacity = ''; }
        if (pv) { pv.classList.remove('tb-previewing'); }
    }, 1600);
}

// [v9.36.5] 折叠/展开二级分类选项（记录展开状态并重渲染，按钮为网格内一格）
function tbToggleFold(i, title) {
    const key = i + '|' + title;
    if (_tbFoldOpen.has(key)) _tbFoldOpen.delete(key); else _tbFoldOpen.add(key);
    renderTbEditor();
    _tbAutoPlayScript();
}

// 候选动作编辑：增/删/改
function tbAddAction() {
    if (!_tbEd) return;
    const st = { t: 'state', s: 'happy', ms: 1200 };
    _tbEd.actions.push(st);
    _tbEdDraft = true;
    renderTbEditor();
    _tbPreviewOne(st);
}
function tbDelAction(i) { if (_tbEd) { _tbEd.actions.splice(i, 1); _tbEdDraft = true; renderTbEditor(); _tbAutoPlayScript(); } }
// patch：{字段}; preview=true 表示改完实时预览该动作
function tbSetAction(i, patch, preview) {
    if (!_tbEd || !_tbEd.actions[i]) return;
    Object.assign(_tbEd.actions[i], patch);
    _tbEdDraft = true;
    renderTbEditor();
    if (preview) _tbPreviewOne(_tbEd.actions[i]);
}

// 渲染编辑器
function renderTbEditor() {
    const ed = document.getElementById('tbSceneEditor');
    if (!ed || !_tbEd) return;
    const e = _tbEd;
    let meta = '';
    if (e.mode === 'builtin') {
        meta = `<div class="tb-ed-title">${e.label}</div>`;
    } else {
        meta = `<div class="tb-ed-title">🔑 自定义关键词</div>
            <input class="tb-inp" value="${e.label || ''}" placeholder="场景名称（如：摸鱼放松）" oninput="_tbEd.label=this.value">
            <input class="tb-inp" value="${(e.keywords || []).join('、')}" placeholder="触发关键词，多个用顿号隔开（如：摸鱼、放松）" oninput="_tbEd.keywords=(this.value||'').split(/[、,，]/)">`;
    }
    // [v9.36.5] 动作不再分顶部类型pill，混合成一个列表；点选项即定类型；标题展示当前选中
    const TYPE_META = { state: '情绪', shape: '变身', trick: '特技' };
    let acts = '';
    const icons = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
    // 二级分类折叠：grid 4列×2行=8格。仅当选项 >7 需折叠。
    // 折叠时：显示前 7 项 + 「展开」按钮占第8格(第二行最后一列)
    // 展开时：显示全部 + 「收起」按钮置末尾。<=7 项不折叠。
    const optGroup = (i, title, itemHtmls) => {
        const key = i + '|' + title;
        const open = _tbFoldOpen.has(key);
        const total = itemHtmls.length;
        const btn = `<button class="tb-opt tb-fold-cell" onclick="tbToggleFold(${i},'${title}')">${open ? '收起' : '展开'}</button>`;
        let cells;
        if (total <= 7) {
            cells = itemHtmls.join('');
        } else if (open) {
            cells = itemHtmls.join('') + btn;
        } else {
            cells = itemHtmls.slice(0, 7).join('') + btn; // 7项+按钮=8格，按钮在第8格
        }
        return `<div class="tb-opt-group">
            <span class="tb-opt-gh">${title}</span>
            <div class="tb-opt-grid">${cells}</div>
        </div>`;
    };
    acts = e.actions.map((st, i) => {
        // [v9.36.5] 移除话术；历史 say 动作视为 state
        if (st.t === 'say') st.t = 'state';
        // 情绪（按中文二级分类分组）
        const stateGroups = _tbStateGroups().map(grp => {
            const items = grp.states.map(s => `<button class="tb-opt${st.t === 'state' && st.s === s ? ' active' : ''}" onclick="tbSetAction(${i},{t:'state',s:'${s}'},true)">${_tbStateZh(s)}</button>`);
            return optGroup(i, grp.name, items);
        }).join('');
        // 变身（18 个身形）
        const sh = (window.GROK_GEO && window.GROK_GEO.shapes) ? Object.keys(window.GROK_GEO.shapes) : TIME_BOT_CFG.shapes;
        const shapeItems = sh.map(s => `<button class="tb-opt${st.t === 'shape' && st.s === s ? ' active' : ''}" onclick="tbSetAction(${i},{t:'shape',s:'${s}'},true)">${TIME_BOT_CFG.shapeLabels[s] || s}</button>`);
        // 特技（4 个）
        const trickItems = TIME_BOT_TRICKS.map(([k, l]) => `<button class="tb-opt${st.t === 'trick' && st.s === k ? ' active' : ''}" onclick="tbSetAction(${i},{t:'trick',s:'${k}'},true)">${l}</button>`);
        const body = `<div class="tb-opt-wrap">
            ${stateGroups}
            ${optGroup(i, '变身', shapeItems)}
            ${optGroup(i, '特技', trickItems)}
        </div>`;
        return `<div class="tb-act">
            <div class="tb-act-top">
                <span class="tb-step-idx">${icons[i] || (i + 1)}</span>
                <span class="tb-act-title">${TYPE_META[st.t] || '动作'}：${st.t === 'state' ? _tbStateZh(st.s) : st.t === 'shape' ? (TIME_BOT_CFG.shapeLabels[st.s] || st.s) : TIME_BOT_TRICKS.reduce((a,[k,l]) => k === st.s ? l : a, st.s)}</span>
                <button class="tb-icobtn tb-del" title="删除" onclick="tbDelAction(${i})">×</button>
            </div>
            <div class="tb-act-body">${body}</div>
        </div>`;
    }).join('');
    const rows = acts || `<div class="tb-empty">还没有动作，点下方「＋ 添加动作」添加（触发时随机播放一个）</div>`;
    const hint = e.mode === 'custom' ? '说中触发关键词时，从下方动作中随机播放一个' : '此类操作发生时，从下方动作中随机播放一个';
    ed.innerHTML = `
        <div class="tb-ed-head">
            ${meta}
            <div class="tb-hint">${hint}</div>
        </div>
        <div class="tb-toolbar-row">
            <span class="tb-toolbar-hint">共 ${e.actions.length} 个候选动作</span>
            <button class="tb-btn" onclick="tbPreview()">▶ 试播（随机）</button>
        </div>
        <div class="tb-steps">${rows}</div>
        <div class="tb-add-bar">
            <button class="tb-adds" onclick="tbAddAction()">＋ 添加动作</button>
        </div>
        <div class="tb-ed-foot">
            ${_tbEd.mode === 'builtin' ? `<button class="tb-btn tb-del" onclick="tbEdReset()">恢复默认</button>` : ''}
            <button class="tb-btn" onclick="tbEdBack()">取消</button>
            <button class="tb-bar" onclick="tbEdSave()">完成</button>
        </div>`;
}

/* ===================== End Time Bot 外观定制 ===================== */

function showWidgetGuide() {
    showAlert(`📱 如何添加桌面小组件

方法1：长按桌面空白处 → 点击"小组件"/"Widget" → 找到"时间银行" → 选择喜欢的小组件样式

方法2：双指捏合桌面 → 进入桌面编辑模式 → 点击"小组件" → 找到"时间银行"

方法3：部分手机可在桌面空白处下滑 → 搜索"小组件"

💡 提示：不同品牌手机操作可能略有不同，小组件添加后数据会自动同步`);
}

// [v7.14.1] 桌面小组件权限弹窗
function showWidgetPermissionModal() {
    document.getElementById('widgetPermissionModal').classList.add('show');
}

function hideWidgetPermissionModal() {
    document.getElementById('widgetPermissionModal').classList.remove('show');
}

// [v7.30.8] 更新监听状态显示
// [v9.0.10 修复] 增强：合并 updateCloudStatusUI 逻辑，支持 4 状态（🟢/🟡/🔴/⚫）+ 暂停时显示🔧重置按钮
// [v9.2.3] 扩展为 5 状态：🟢已同步 / 🟡已连接（监听就绪但数据未加载）/ 🟡保活中 / 🔴已暂停 / ⚫未登录
// [v9.2.3] 防抖：100ms 内的多次调用合并为一次 DOM 更新
function updateWatchStatusUI() {
    // [v9.2.3] 防抖：已有 pending 更新时跳过本次
    if (typeof __watchStatusUIDebounceTimer !== 'undefined' && __watchStatusUIDebounceTimer) {
        return;
    }
    __watchStatusUIDebounceTimer = setTimeout(() => {
        __watchStatusUIDebounceTimer = null;
        __updateWatchStatusUIInternal();
    }, 100);
}

// [v9.3.3 final] 综合同步状态显示器渲染
// 取代 v9.2.3 的 5 状态机 + v9.3.3 中段的独立 .native-sync-badge
// 新设计：
// 1. 综合 JS WebSocket（__watchLastHeartbeatAt）+ 原生层 delta 注入（__lastNativeDeltaInjectedAt）
// 2. 取两者中较新的作为"最后成功时间"
// 3. 5 个等级：ok / lag / fail / inactive / init
// 4. 文本格式："已同步 · 3s 前 · 失败 12 条"
// 5. 每 5s 自动重渲染（让"X秒前"自然递减）
function __updateWatchStatusUIInternal() {
    const status = __computeOverallSyncStatus();
    if (!status) return;

    // 同步更新所有 .sync-status 元素（ear + spend 两个 tab）
    const containers = document.querySelectorAll('.sync-status');
    if (containers.length === 0) return;
    containers.forEach(el => {
        el.setAttribute('data-level', status.level);
        el.setAttribute('title', status.tooltip);
        // 保留按钮的 aria-pressed / data- 原属性
        const iconEl = el.querySelector('.sync-status-dot');
        const textEl = el.querySelector('.sync-status-text');
        if (iconEl) iconEl.textContent = status.icon;
        if (textEl) textEl.textContent = status.text;
    });
}

// [v9.3.3 final] 综合状态计算（纯函数，不做 DOM 操作）
// 返回：{ level, icon, text, tooltip }
function __computeOverallSyncStatus() {
    // 1. 未登录 → inactive（最高优先级）
    const userLoggedIn = typeof isLoggedIn === 'function' ? isLoggedIn() : false;
    if (!userLoggedIn) {
        let tooltip = '请登录后启用云端同步';
        if (!cachedLoginState && cloudbaseInitialized && auth?.hasLoginState?.()) {
            tooltip = '登录态恢复中...';
        }
        return { level: 'inactive', icon: '⚫', text: '未登录', tooltip };
    }

    // 2. 启动初期 10s 内 → init
    // 根因：登录后立即显示"已同步"会让用户误以为数据已完整加载，
    //      实际 reconcile 还在进行中（CloudBase SDK 还在握手）
    if (Date.now() - __appStartedAt < 10000) {
        return { level: 'init', icon: '⚪', text: '初始化中', tooltip: 'App 启动后 10s 内，监听系统建立中' };
    }

    // 3. 计算失败队列数
    let failedCount = 0;
    try {
        if (typeof getFailedMutations === 'function') {
            const failed = getFailedMutations();
            failedCount = Array.isArray(failed) ? failed.length : 0;
        }
    } catch (e) { /* 静默 */ }

    // 4. Watch 已暂停（后台自动重连达到上限）→ 提示用户切回前台或手动恢复
    // [v9.12.4] 移除自愈探针，paused 状态仅表示后台自动恢复已停止
    if (typeof __watchDegradeStatus !== 'undefined' && __watchDegradeStatus === 'paused') {
        const reason = (typeof __watchLastReason !== 'undefined' && __watchLastReason) ? __watchLastReason : '未知';
        const failedSuffix = failedCount > 0 ? ` · 失败 ${failedCount} 条` : '';
        return {
            level: 'paused',
            icon: '🔴',
            text: `同步已暂停${failedSuffix}`,
            tooltip: `后台自动恢复已停止\n` +
                `失败原因：${reason}\n` +
                `失败队列：${failedCount} 条\n` +
                `请切回前台或点击右侧 ↻ 重启恢复\n` +
                `点击查看详情`
        };
    }

    // 5. 综合"最后成功"时间（JS 心跳 OR 原生层 delta 注入 OR 原生层 SharedPreferences）
    // 优先级：JS 心跳 > 原生层 delta 注入 > 原生层 SharedPreferences 直读
    const jsLastSync = (typeof __watchLastHeartbeatAt !== 'undefined' && __watchLastHeartbeatAt) ? __watchLastHeartbeatAt : 0;
    const nativeLastSync = (window.__lastNativeDeltaInjectedAt) || 0;
    // [v9.3.3 final] 第三数据源：直接读原生层 SharedPreferences（覆盖后台同步但未注入 JS 的场景）
    let nativeLastSyncPrefs = 0;
    try {
        if (window.Android?.getLastNativeSyncAt) {
            nativeLastSyncPrefs = Number(window.Android.getLastNativeSyncAt()) || 0;
        }
    } catch (e) { /* 静默 */ }
    const lastSync = Math.max(jsLastSync, nativeLastSync, nativeLastSyncPrefs);
    const elapsed = lastSync > 0 ? Date.now() - lastSync : Infinity;
    const agoText = formatTimeAgo(elapsed);
    const failedSuffix = failedCount > 0 ? ` · 失败 ${failedCount} 条` : '';

    // 6. Watch 连接状态
    const registeredCount = (typeof watchRegistered !== 'undefined')
        ? Object.values(watchRegistered).filter(Boolean).length : 0;
    const connectedCount = (typeof watchConnected !== 'undefined')
        ? Object.values(watchConnected).filter(Boolean).length : 0;
    const totalWatchers = (typeof watchConnected !== 'undefined')
        ? Object.keys(watchConnected).length : 0;

    // 7. 综合等级决策
    // ok 条件：< 60s 有成功 + 失败 < 5 + 全 watch 注册并连接
    if (elapsed < 60000 && failedCount < 5
        && totalWatchers > 0
        && registeredCount === totalWatchers
        && connectedCount === totalWatchers) {
        return {
            level: 'ok',
            icon: '🟢',
            text: `已同步 · ${agoText}${failedSuffix}`,
            tooltip: `云端同步正常\n最近成功：${agoText}\n失败队列：${failedCount} 条\n[v9.10.0] Android 原生前台 · 网络监听 · 活跃度感知\n点击查看详情`
        };
    }

    // lag 条件：1~5 分钟内有成功 + 失败 < 50
    if (elapsed < 5 * 60 * 1000 && failedCount < 50) {
        const connectingText = (connectedCount < totalWatchers && totalWatchers > 0)
            ? ` · ${connectedCount}/${totalWatchers}` : '';
        return {
            level: 'lag',
            icon: '🟡',
            text: `同步滞后 · ${agoText}${connectingText}${failedSuffix}`,
                    tooltip: `云端同步滞后\n最近成功：${agoText}\n可能数据未更新\n[v9.10.0] 网络监听 · 活跃度感知\n点击查看详情`
        };
    }

    // fail 条件：> 5 分钟无成功 OR 失败 >= 50
    if (failedCount >= 50) {
        return {
            level: 'fail',
            icon: '🔴',
            text: `失败 ${failedCount} 条 · 需处理`,
            tooltip: `失败队列积压：${failedCount} 条\n最近成功：${agoText}\n建议：点击查看诊断`
        };
    }
    if (elapsed >= 5 * 60 * 1000) {
        return {
            level: 'fail',
            icon: '🔴',
            text: `同步失效 · ${agoText}`,
                tooltip: `云端同步长时间未成功\n最近成功：${agoText}\n失败队列：${failedCount} 条\n可点击右侧 ↻ 重启\n建议检查网络或重启应用`
        };
    }

    // 兜底：watch 未建立
    if (totalWatchers === 0 || registeredCount === 0) {
        return {
            level: 'lag',
            icon: '🟡',
            text: '未连接',
            tooltip: '云端连接未建立'
        };
    }
    return {
        level: 'lag',
        icon: '🟡',
        text: `连接中 ${registeredCount}/${totalWatchers}`,
        tooltip: '正在连接云端...'
    };
}

// [v9.3.3 final] 时间格式化："3s 前" / "5m 前" / "2h 前" / "1d 前"
function formatTimeAgo(ms) {
    if (!isFinite(ms) || isNaN(ms) || ms < 0) return '从未';
    if (ms < 1000) return '刚刚';
    if (ms < 60 * 1000) return `${Math.floor(ms / 1000)}s 前`;
    if (ms < 60 * 60 * 1000) return `${Math.floor(ms / 60 / 1000)}m 前`;
    if (ms < 24 * 60 * 60 * 1000) return `${Math.floor(ms / 60 / 60 / 1000)}h 前`;
    return `${Math.floor(ms / 24 / 60 / 60 / 1000)}d 前`;
}

// [v9.3.3 final] 5s 周期性更新（让"X秒前"自然递减，无需用户操作）
let __syncStatusTickTimer = null;
function __startSyncStatusTick() {
    if (__syncStatusTickTimer) return;
    // 立即渲染一次（避免启动后 5s 内"X秒前"不会递减）
    try { __updateWatchStatusUIInternal(); } catch (e) { /* 静默 */ }
    __syncStatusTickTimer = setInterval(() => {
        try { __updateWatchStatusUIInternal(); }
        catch (e) { /* 静默，5s 后重试 */ }
    }, 5000);
}
function __stopSyncStatusTick() {
    if (__syncStatusTickTimer) {
        clearInterval(__syncStatusTickTimer);
        __syncStatusTickTimer = null;
    }
}

// [v9.0.10 修复] updateCloudStatusUI 改为薄包装，调用 updateWatchStatusUI
// 保留此函数名仅为向后兼容（多个调用点），所有 UI 逻辑统一在 updateWatchStatusUI
function updateCloudStatusUI() {
    if (typeof updateWatchStatusUI === 'function') {
        try { updateWatchStatusUI(); } catch (e) { console.warn('[Watch] updateWatchStatusUI 失败:', e?.message); }
    }
}

function renderCardManagerList() {
    const list = document.getElementById('cardManagerList');
    const config = getCardLayoutConfig();
    const reportTab = document.getElementById('reportTab');

    list.innerHTML = config.map((item, index) => {
        const card = reportTab.querySelector(`.report-section[data-card-id="${item.id}"]`);
        const name = card ? card.dataset.cardName : item.id;
        return `
            <div class="card-manager-item" draggable="true" data-index="${index}" data-card-id="${item.id}">
                <span class="card-manager-drag-handle">☰</span>
                <span class="card-manager-name">${name}</span>
                <label class="card-manager-toggle">
                    <input type="checkbox" ${item.visible ? 'checked' : ''} onchange="toggleCardVisibility('${item.id}', this.checked)">
                    <span class="slider"></span>
                </label>
            </div>
        `;
    }).join('');

    // 添加拖拽事件
    const items = list.querySelectorAll('.card-manager-item');
    items.forEach(item => {
        item.addEventListener('dragstart', handleCardDragStart);
        item.addEventListener('dragend', handleCardDragEnd);
        item.addEventListener('dragover', handleCardDragOver);
        item.addEventListener('drop', handleCardDrop);
        item.addEventListener('dragleave', handleCardDragLeave);
        // 触摸支持
        item.addEventListener('touchstart', handleCardTouchStart, { passive: false });
    });
    // 全局触摸事件绑定到list上
    list.addEventListener('touchmove', handleCardTouchMove, { passive: false });
    list.addEventListener('touchend', handleCardTouchEnd);
    list.addEventListener('touchcancel', handleCardTouchEnd);
}

let cardDragSrcIndex = null;
let cardTouchDragItem = null;
let cardTouchStartY = 0;
let cardTouchStartX = 0;
let cardTouchLongPressTimer = null;
let cardTouchIsActive = false;
let cardTouchHoverIndex = null; // 当前悬停的目标位置
let cardTouchItemStartTop = 0; // 元素初始位置
let cardTouchOffsetY = 0; // 当前偏移量

function handleCardDragStart(e) {
    cardDragSrcIndex = parseInt(e.target.closest('.card-manager-item').dataset.index);
    e.target.closest('.card-manager-item').classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
}

function handleCardDragEnd(e) {
    e.target.closest('.card-manager-item').classList.remove('dragging');
    document.querySelectorAll('.card-manager-item').forEach(item => item.classList.remove('drag-over'));
}

function handleCardDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const item = e.target.closest('.card-manager-item');
    if (item && parseInt(item.dataset.index) !== cardDragSrcIndex) {
        item.classList.add('drag-over');
    }
}

function handleCardDragLeave(e) {
    e.target.closest('.card-manager-item')?.classList.remove('drag-over');
}

function handleCardDrop(e) {
    e.preventDefault();
    const targetItem = e.target.closest('.card-manager-item');
    if (!targetItem) return;
    const targetIndex = parseInt(targetItem.dataset.index);
    if (targetIndex === cardDragSrcIndex) return;

    const config = getCardLayoutConfig();
    const [moved] = config.splice(cardDragSrcIndex, 1);
    config.splice(targetIndex, 0, moved);
    cardLayoutConfig = config;
    saveCardLayoutConfig();
    renderCardManagerList();
}

function handleCardTouchStart(e) {
    const item = e.target.closest('.card-manager-item');
    if (!item) return;
    
    // 阻止系统长按菜单
    e.preventDefault();
    
    const touch = e.touches[0];
    cardTouchStartY = touch.clientY;
    cardTouchStartX = touch.clientX;
    cardTouchDragItem = item;
    cardDragSrcIndex = parseInt(item.dataset.index);
    cardTouchIsActive = false;
    cardTouchHoverIndex = null;
    cardTouchOffsetY = 0;
    cardTouchItemStartTop = item.getBoundingClientRect().top;
    
    // 长按200ms后激活拖拽
    cardTouchLongPressTimer = setTimeout(() => {
        cardTouchIsActive = true;
        cardTouchHoverIndex = cardDragSrcIndex;
        // 记录激活时的位置
        cardTouchStartY = touch.clientY;
        item.classList.add('dragging');
        // 触觉反馈
        if (navigator.vibrate) navigator.vibrate(15);
    }, 200);
}

function handleCardTouchMove(e) {
    if (!cardTouchDragItem) return;
    
    const touch = e.touches[0];
    const deltaY = touch.clientY - cardTouchStartY;
    const deltaX = Math.abs(touch.clientX - cardTouchStartX);
    
    // 如果还没激活拖拽，且移动超过阈值，取消长按
    if (!cardTouchIsActive && (Math.abs(deltaY) > 8 || deltaX > 8)) {
        clearTimeout(cardTouchLongPressTimer);
        cardTouchDragItem = null;
        return;
    }
    
    if (!cardTouchIsActive) return;
    e.preventDefault();
    
    // 跟手移动
    cardTouchOffsetY = deltaY;
    cardTouchDragItem.style.transform = `translateY(${cardTouchOffsetY}px) scale(1.02)`;
    
    const list = document.getElementById('cardManagerList');
    const items = Array.from(list.querySelectorAll('.card-manager-item'));
    const touchY = touch.clientY;
    
    // 找出当前手指悬停的位置索引
    let hoverIdx = cardDragSrcIndex;
    for (let i = 0; i < items.length; i++) {
        if (i === cardDragSrcIndex) continue;
        const rect = items[i].getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        if (touchY < center && i < cardDragSrcIndex) {
            hoverIdx = i;
            break;
        } else if (touchY > center && i > cardDragSrcIndex) {
            hoverIdx = i;
        }
    }
    
    // 如果悬停位置变化，更新挤压动效
    if (hoverIdx !== cardTouchHoverIndex) {
        cardTouchHoverIndex = hoverIdx;
        updateCardShiftEffect(items, cardDragSrcIndex, hoverIdx);
    }
}

function updateCardShiftEffect(items, srcIdx, hoverIdx) {
    items.forEach((item, i) => {
        item.classList.remove('shift-up', 'shift-down');
        if (i === srcIdx) return; // 源元素不需要shift
        
        if (hoverIdx < srcIdx) {
            // 向上拖 - 中间的元素向下移
            if (i >= hoverIdx && i < srcIdx) {
                item.classList.add('shift-down');
            }
        } else if (hoverIdx > srcIdx) {
            // 向下拖 - 中间的元素向上移
            if (i > srcIdx && i <= hoverIdx) {
                item.classList.add('shift-up');
            }
        }
    });
}

function handleCardTouchEnd(e) {
    clearTimeout(cardTouchLongPressTimer);
    
    if (!cardTouchDragItem) return;
    
    const list = document.getElementById('cardManagerList');
    const items = Array.from(list.querySelectorAll('.card-manager-item'));
    const dragItem = cardTouchDragItem;
    const srcIdx = cardDragSrcIndex;
    const hoverIdx = cardTouchHoverIndex;
    const wasActive = cardTouchIsActive;
    const currentOffset = cardTouchOffsetY; // 当前跟手偏移量
    
    // 如果激活了拖拽且位置变化，先动画移动到目标位置
    if (wasActive && hoverIdx !== null && hoverIdx !== srcIdx) {
        // 计算目标位置的偏移量
        const itemHeight = 54; // 卡片高度 + gap
        const targetOffset = (hoverIdx - srcIdx) * itemHeight;
        
        // 先确保当前位置被应用（无动画）
        dragItem.style.transition = 'none';
        dragItem.style.transform = `translateY(${currentOffset}px) scale(1.02)`;
        
        // 强制重排，然后添加过渡动画
        dragItem.offsetHeight; // 触发reflow
        
        requestAnimationFrame(() => {
            // 移动到目标位置，同时scale保持1.02（保持高亮状态的样式一致）
            dragItem.style.transition = 'transform 0.3s cubic-bezier(0.34, 1.2, 0.64, 1)';
            dragItem.style.transform = `translateY(${targetOffset}px) scale(1.02)`;
            
            // 位移动画完成后，开始淡出高亮
            setTimeout(() => {
                // 先把scale改为1，有一个微妙的收缩效果
                dragItem.style.transition = 'transform 0.15s ease-out, background 0.2s ease, color 0.2s ease, box-shadow 0.2s ease';
                dragItem.style.transform = `translateY(${targetOffset}px) scale(1)`;
                dragItem.classList.remove('dragging');
            }, 280);
            
            // 动画全部结束后重新渲染
            setTimeout(() => {
                // 先保存新顺序
                const config = getCardLayoutConfig();
                const [moved] = config.splice(srcIdx, 1);
                config.splice(hoverIdx, 0, moved);
                cardLayoutConfig = config;
                saveCardLayoutConfig();
                
                // 清除所有状态并重新渲染
                items.forEach(it => {
                    it.classList.remove('shift-up', 'shift-down', 'dragging');
                    it.style.transform = '';
                    it.style.transition = '';
                });
                renderCardManagerList();
            }, 480);
        });
    } else {
        // 没有位置变化，清除shift并恢复
        items.forEach(it => {
            if (it !== dragItem) {
                it.classList.remove('shift-up', 'shift-down');
            }
        });
        
        // 平滑回弹到原位
        dragItem.style.transition = 'transform 0.25s cubic-bezier(0.34, 1.2, 0.64, 1), background 0.2s ease 0.1s, color 0.2s ease 0.1s';
        dragItem.style.transform = 'translateY(0) scale(1)';
        
        // 延迟移除高亮效果
        setTimeout(() => {
            dragItem.classList.remove('dragging');
        }, 150);
        
        setTimeout(() => {
            dragItem.style.transform = '';
            dragItem.style.transition = '';
        }, 250);
    }
    
    cardTouchDragItem = null;
    cardTouchHoverIndex = null;
    cardTouchIsActive = false;
    cardTouchOffsetY = 0;
}

function toggleCardVisibility(cardId, visible) {
    const config = getCardLayoutConfig();
    const item = config.find(c => c.id === cardId);
    if (item) {
        item.visible = visible;
        saveCardLayoutConfig();
    }
}

function resetCardLayout() {
    cardLayoutConfig = DEFAULT_CARD_ORDER.map(id => ({ id, visible: true }));
    saveCardLayoutConfig();
    renderCardManagerList();
    applyCardLayout();
}

// ========== [v5.0.0] 任务卡片长按拖动排序（支持全方向自由移动） ==========
let isTaskDragging = false; // 全局拖动锁，防止同步更新UI
let taskDragState = {
    item: null,
    grid: null,
    category: null,
    srcIndex: null,      // 被拖动卡片的原始DOM索引
    currentOrder: [],    // 当前视觉顺序，例如 [0,1,2,3] 变成 [0,2,1,3] 表示卡片2和1交换了位置
    startX: 0,
    startY: 0,
    isActive: false,
    longPressTimer: null,
    cardRects: [],       // 缓存各卡片槽位的原始位置
};

function bindTaskCardDragEvents() {
    document.querySelectorAll('.category-tasks-grid').forEach(grid => {
        // 移除旧事件防止重复绑定
        grid.removeEventListener('touchmove', handleTaskDragMove);
        grid.removeEventListener('touchend', handleTaskDragEnd);
        grid.removeEventListener('touchcancel', handleTaskDragEnd);
        
        grid.querySelectorAll('.task-card').forEach(card => {
            card.removeEventListener('touchstart', handleTaskDragStart);
            card.addEventListener('touchstart', handleTaskDragStart, { passive: false });
            // [v7.13.0] 桌面端鼠标/触控板拖拽支持（点击-拖动-释放模式）
            card.removeEventListener('mousedown', handleDesktopTaskDragStart);
            card.addEventListener('mousedown', handleDesktopTaskDragStart);
        });
        grid.addEventListener('touchmove', handleTaskDragMove, { passive: false });
        grid.addEventListener('touchend', handleTaskDragEnd);
        grid.addEventListener('touchcancel', handleTaskDragEnd);
    });
}

// [v7.13.0] 桌面端鼠标/触控板拖拽支持（点击-拖动-释放模式）
let desktopDragState = {
    item: null,
    grid: null,
    category: null,
    srcIndex: null,
    currentOrder: [],
    cardRects: [],
    isDragging: false,
    hasMoved: false
};

function handleDesktopTaskDragStart(e) {
    // 只在鼠标左键按下时触发
    if (e.button !== 0) return;

    const card = e.target.closest('.task-card');
    if (!card) return;

    // 如果点击的是按钮、菜单或链接，不触发拖动
    if (e.target.closest('button') || e.target.closest('.task-card-menu') || e.target.closest('a')) return;

    const grid = card.closest('.category-tasks-grid');
    const categoryDiv = card.closest('.category-tasks');
    const category = categoryDiv?.dataset.category;
    if (!grid || !category) return;

    // [v9.31.0] 迷你卡片模式下长按为升格逻辑，跳过拖拽（由 __pinMiniStart 处理）
    if (grid.classList.contains('category-mini-mode')) return;
    
    const cards = Array.from(grid.querySelectorAll('.task-card'));
    const srcIndex = cards.indexOf(card);
    
    // 缓存卡片位置
    const cardRects = cards.map(c => {
        const r = c.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
    });
    
    desktopDragState = {
        item: card,
        grid: grid,
        category: category,
        srcIndex: srcIndex,
        currentOrder: cards.map((_, i) => i),
        cardRects: cardRects,
        isDragging: false,
        hasMoved: false
    };
    
    // 添加全局鼠标事件
    document.addEventListener('mousemove', handleDesktopTaskDragMove);
    document.addEventListener('mouseup', handleDesktopTaskDragEnd);
    
    // 阻止默认行为（防止文本选择）
    e.preventDefault();
}

function handleDesktopTaskDragMove(e) {
    if (!desktopDragState.item) return;
    
    const { item, grid, cardRects, srcIndex } = desktopDragState;
    
    // 鼠标移动超过阈值才真正开始拖动
    const startRect = cardRects[srcIndex];
    const deltaX = e.clientX - (startRect.left + startRect.width / 2);
    const deltaY = e.clientY - (startRect.top + startRect.height / 2);
    
    if (!desktopDragState.isDragging) {
        // 移动超过 10px 才开始拖动
        if (Math.abs(deltaX) > 10 || Math.abs(deltaY) > 10) {
            desktopDragState.isDragging = true;
            isTaskDragging = true;
            item.classList.add('task-dragging');
            if (navigator.vibrate) navigator.vibrate(15);
        } else {
            return;
        }
    }
    
    desktopDragState.hasMoved = true;
    
    // 移动被拖动的卡片
    item.style.transform = `translate3d(${Math.round(deltaX)}px, ${Math.round(deltaY)}px, 0) scale(1.02)`;
    
    // 检测鼠标当前在哪个槽位
    let targetSlot = -1;
    for (let i = 0; i < cardRects.length; i++) {
        const rect = cardRects[i];
        if (e.clientX >= rect.left && e.clientX <= rect.left + rect.width &&
            e.clientY >= rect.top && e.clientY <= rect.top + rect.height) {
            targetSlot = i;
            break;
        }
    }
    
    // 如果鼠标移到了新槽位，更新顺序
    if (targetSlot !== -1 && targetSlot !== srcIndex) {
        const draggedPosInOrder = desktopDragState.currentOrder.indexOf(srcIndex);
        if (draggedPosInOrder !== targetSlot) {
            desktopDragState.currentOrder.splice(draggedPosInOrder, 1);
            desktopDragState.currentOrder.splice(targetSlot, 0, srcIndex);
            updateDesktopCardPositions();
        }
    }
}

function updateDesktopCardPositions() {
    const { grid, currentOrder, srcIndex, cardRects } = desktopDragState;
    const cards = Array.from(grid.querySelectorAll('.task-card'));
    
    cards.forEach((card, domIdx) => {
        if (domIdx === srcIndex) return; // 被拖动的卡片跟随鼠标，不处理
        
        const slotIndex = currentOrder.indexOf(domIdx);
        if (slotIndex !== domIdx) {
            const fromRect = cardRects[domIdx];
            const toRect = cardRects[slotIndex];
            const shiftX = toRect.left - fromRect.left;
            const shiftY = toRect.top - fromRect.top;
            
            card.style.transition = 'transform 0.25s cubic-bezier(0.34, 1.2, 0.64, 1)';
            card.style.transform = `translate3d(${shiftX}px, ${shiftY}px, 0)`;
            card.classList.add('task-shifting');
        } else {
            card.style.transition = 'transform 0.2s ease';
            card.style.transform = '';
            card.classList.remove('task-shifting');
        }
    });
}

function handleDesktopTaskDragEnd(e) {
    document.removeEventListener('mousemove', handleDesktopTaskDragMove);
    document.removeEventListener('mouseup', handleDesktopTaskDragEnd);
    
    const { item, grid, category, srcIndex, currentOrder, isDragging, hasMoved } = desktopDragState;
    
    if (!item) return;
    
    if (isDragging) {
        const finalSlot = currentOrder.indexOf(srcIndex);
        const cards = Array.from(grid.querySelectorAll('.task-card'));
        
        if (finalSlot !== srcIndex && hasMoved) {
            // 有实际位置变化，保存排序
            const categoryTasks = tasks.filter(t => t.category === category);
            categoryTasks.sort((a, b) => {
                const aIdx = a.sortIndex ?? 9999;
                const bIdx = b.sortIndex ?? 9999;
                if (aIdx !== bIdx) return aIdx - bIdx;
                return (b.isHabit ? 1 : 0) - (a.isHabit ? 1 : 0);
            });
            
            // 根据 currentOrder 重新排序
            const reorderedTasks = currentOrder.map(orderIdx => categoryTasks[orderIdx]).filter(Boolean);
            reorderedTasks.forEach((t, idx) => { if (t) t.sortIndex = idx; });
            
            saveLocalCache();
            // [v7.5.1] 同步 sortIndex 到云端
            if (isLoggedIn()) {
                const updatePromises = reorderedTasks
                    .filter(t => t && t.id)
                    .map(t => DAL.saveTask(t).catch(e => console.error('同步排序失败:', e)));
                Promise.all(updatePromises).catch(() => {});
            }
        }
        
        // 清理动画
        item.style.transition = 'transform 0.2s ease-out';
        item.style.transform = '';
        item.classList.remove('task-dragging');
        
        cards.forEach(c => {
            c.style.transition = '';
            c.style.transform = '';
            c.classList.remove('task-shifting');
        });
        
        setTimeout(() => {
            isTaskDragging = false;
            updateCategoryTasks();
        }, 50);
    }
    
    desktopDragState = {
        item: null, grid: null, category: null, srcIndex: null,
        currentOrder: [], cardRects: [], isDragging: false, hasMoved: false
    };
}

// 全局 touchmove 监听，在拖动激活时阻止页面滚动
document.addEventListener('touchmove', function(e) {
    if (isTaskDragging && taskDragState.isActive) {
        e.preventDefault();
    }
}, { passive: false });

function handleTaskDragStart(e) {
    const card = e.target.closest('.task-card');
    if (!card) return;

    // 如果点击的是按钮或菜单，不触发拖动
    if (e.target.closest('button') || e.target.closest('.task-card-menu')) return;

    const grid = card.closest('.category-tasks-grid');
    const categoryDiv = card.closest('.category-tasks');
    const category = categoryDiv?.dataset.category;
    if (!grid || !category) return;

    // [v9.31.0] 迷你卡片模式下长按为升格逻辑，跳过拖拽（由 __pinMiniStart 处理）
    if (grid.classList.contains('category-mini-mode')) return;
    
    const cards = Array.from(grid.querySelectorAll('.task-card'));
    const srcIndex = cards.indexOf(card);
    const touch = e.touches[0];
    
    // 缓存所有卡片的原始位置
    const cardRects = cards.map(c => {
        const r = c.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height, centerX: r.left + r.width/2, centerY: r.top + r.height/2 };
    });
    
    taskDragState = {
        item: card,
        grid: grid,
        category: category,
        srcIndex: srcIndex,
        currentOrder: cards.map((_, i) => i), // 初始顺序 [0,1,2,...]
        startX: touch.clientX,
        startY: touch.clientY,
        isActive: false,
        longPressTimer: null,
        cardRects: cardRects
    };

    // 长按250ms激活拖动
    taskDragState.longPressTimer = setTimeout(() => {
        // [v7.16.2] 拖动前自动展开分类内所有任务（若已折叠）
        const taskId = card.dataset.taskId;
        if (category && !expandedTaskCategories.has(category)) {
            const catTasks = tasks.filter(t => t.category === category);
            // [v9.18.2] 与 updateCategoryTasks 保持一致：行数 × 列数 判定是否需要展开
            const curGrid = card.closest('.category-tasks-grid');
            const rowSetting = categoryTaskLimits[category] || RECENT_TASK_ROWS;
            const catLimit = rowSetting * _getGridColumnCount(curGrid);
            if (catTasks.length > catLimit) {
                expandedTaskCategories.add(category);
                updateCategoryTasks();
                // 重新查找卡片和网格
                const newCard = document.querySelector(`.task-card[data-task-id="${taskId}"]`);
                const newGrid = newCard?.closest('.category-tasks-grid');
                if (newCard && newGrid) {
                    const newCards = Array.from(newGrid.querySelectorAll('.task-card'));
                    const newSrcIndex = newCards.indexOf(newCard);
                    const newCardRects = newCards.map(c => {
                        const r = c.getBoundingClientRect();
                        return { left: r.left, top: r.top, width: r.width, height: r.height, centerX: r.left + r.width/2, centerY: r.top + r.height/2 };
                    });
                    taskDragState.item = newCard;
                    taskDragState.grid = newGrid;
                    taskDragState.srcIndex = newSrcIndex;
                    taskDragState.currentOrder = newCards.map((_, i) => i);
                    taskDragState.cardRects = newCardRects;
                    newCard.classList.add('task-dragging');
                }
            } else {
                card.classList.add('task-dragging');
            }
        } else {
            card.classList.add('task-dragging');
        }
        taskDragState.isActive = true;
        isTaskDragging = true;
        taskDragState.startX = touch.clientX;
        taskDragState.startY = touch.clientY;
        if (navigator.vibrate) navigator.vibrate(15);
    }, 250);
}

function handleTaskDragMove(e) {
    if (!taskDragState.item) return;
    
    const touch = e.touches[0];
    const deltaX = touch.clientX - taskDragState.startX;
    const deltaY = touch.clientY - taskDragState.startY;
    
    // 如果未激活且移动超过阈值，取消长按并允许页面滚动
    if (!taskDragState.isActive) {
        if (Math.abs(deltaX) > 5 || Math.abs(deltaY) > 5) {
            clearTimeout(taskDragState.longPressTimer);
            taskDragState.item = null;
            isTaskDragging = false;
        }
        return; // 未激活时不阻止默认行为，允许滚动
    }
    
    // 已激活，阻止滚动
    e.preventDefault();
    e.stopPropagation();
    
    // 计算相对于起始点的位移
    const moveX = Math.round(deltaX);
    const moveY = Math.round(deltaY);
    
    taskDragState.item.style.transform = `translate3d(${moveX}px, ${moveY}px, 0) scale(1.02)`;
    
    // 检测手指当前在哪个槽位（使用手指位置判断）
    const touchX = touch.clientX;
    const touchY = touch.clientY;
    const cardRects = taskDragState.cardRects;
    
    // 找到手指当前所在的槽位
    let targetSlot = -1;
    for (let i = 0; i < cardRects.length; i++) {
        const rect = cardRects[i];
        if (touchX >= rect.left && touchX <= rect.left + rect.width &&
            touchY >= rect.top && touchY <= rect.top + rect.height) {
            targetSlot = i;
            break;
        }
    }
    
    // 如果手指移到了新槽位，更新顺序
    if (targetSlot !== -1) {
        const srcIdx = taskDragState.srcIndex;
        const currentOrder = taskDragState.currentOrder;
        
        // 找到被拖动卡片当前在顺序中的位置
        const draggedPosInOrder = currentOrder.indexOf(srcIdx);
        
        // 如果目标槽位不是当前位置，重新排列
        if (draggedPosInOrder !== targetSlot) {
            // 从当前位置移除
            currentOrder.splice(draggedPosInOrder, 1);
            // 插入到目标位置
            currentOrder.splice(targetSlot, 0, srcIdx);
            
            // 更新所有卡片的视觉位置
            updateCardPositions();
        }
    }
}

function updateCardPositions() {
    const cards = Array.from(taskDragState.grid.querySelectorAll('.task-card'));
    const cardRects = taskDragState.cardRects;
    const currentOrder = taskDragState.currentOrder;
    const srcIdx = taskDragState.srcIndex;
    
    cards.forEach((card, domIdx) => {
        if (domIdx === srcIdx) return; // 被拖动的卡片跟随手指，不处理
        
        // 找到这张卡片在当前顺序中的位置（即它应该显示在哪个槽位）
        const slotIndex = currentOrder.indexOf(domIdx);
        
        let targetTransform = '';
        if (slotIndex !== domIdx) {
            // 需要移动到新槽位
            const fromRect = cardRects[domIdx];
            const toRect = cardRects[slotIndex];
            const shiftX = Math.round(toRect.left - fromRect.left);
            const shiftY = Math.round(toRect.top - fromRect.top);
            targetTransform = `translate3d(${shiftX}px, ${shiftY}px, 0)`;
        }
        
        // 只有 transform 变化才更新 DOM
        if (card.style.transform !== targetTransform) {
            card.classList.add('task-shifting');
            card.style.transform = targetTransform;
        }
    });
}

function handleTaskDragEnd(e) {
    clearTimeout(taskDragState.longPressTimer);
    
    if (!taskDragState.item) return;
    
    const { item, grid, category, srcIndex, currentOrder, isActive, cardRects } = taskDragState;
    const cards = Array.from(grid.querySelectorAll('.task-card'));
    
    // 找到被拖动卡片最终所在的槽位
    const finalSlot = currentOrder.indexOf(srcIndex);
    const hasChanged = isActive && finalSlot !== srcIndex;
    
    if (hasChanged) {
        // 计算目标位置的偏移
        const fromRect = cardRects[srcIndex];
        const toRect = cardRects[finalSlot];
        const targetDeltaX = Math.round(toRect.left - fromRect.left);
        const targetDeltaY = Math.round(toRect.top - fromRect.top);
        
        // 动画移动到目标位置
        item.style.transition = 'transform 0.25s cubic-bezier(0.34, 1.2, 0.64, 1)';
        item.style.transform = `translate3d(${targetDeltaX}px, ${targetDeltaY}px, 0) scale(1)`;
        
        // 动画结束后更新数据并重渲染
        setTimeout(() => {
            // 找到该分类的任务并按当前 sortIndex 排序
            const categoryTasks = tasks.filter(t => t.category === category);
            categoryTasks.sort((a, b) => {
                const aIdx = a.sortIndex ?? 9999;
                const bIdx = b.sortIndex ?? 9999;
                if (aIdx !== bIdx) return aIdx - bIdx;
                return (b.isHabit ? 1 : 0) - (a.isHabit ? 1 : 0);
            });
            
            // 按照 currentOrder 重新排列任务
            const reorderedTasks = currentOrder.map(idx => categoryTasks[idx]);
            
            // 更新所有任务的 sortIndex
            reorderedTasks.forEach((t, idx) => {
                if (t) t.sortIndex = idx;
            });
            
            saveLocalCache();

            // [v7.5.1] 同步 sortIndex 到云端（多表模式下 saveData 不保存任务）
            if (isLoggedIn()) {
                reorderedTasks.forEach(t => {
                    if (t) DAL.saveTask(t).catch(err => console.error('[TaskSort] 同步失败:', t.id, err.message));
                });
            }
            
            // 清除所有状态并重渲染
            cards.forEach(c => {
                c.classList.remove('task-dragging', 'task-shifting');
                c.style.transform = '';
            });
            isTaskDragging = false;
            updateCategoryTasks();
        }, 280);
    } else {
        // 没有位置变化，回弹
        cards.forEach(c => {
            c.classList.remove('task-shifting');
            c.style.transform = '';
        });
        
        if (isActive) {
            item.style.transition = 'transform 0.2s ease-out';
            item.style.transform = 'translate3d(0, 0, 0) scale(1)';
            setTimeout(() => {
                item.classList.remove('task-dragging');
                item.style.transform = '';
                item.style.transition = '';
                isTaskDragging = false;
            }, 200);
        } else {
            item.classList.remove('task-dragging');
            isTaskDragging = false;
        }
    }
    
    // 重置状态
    taskDragState = {
        item: null, grid: null, category: null, srcIndex: null, currentOrder: [],
        startX: 0, startY: 0, isActive: false, longPressTimer: null, cardRects: []
    };
}

// [v9.13.0] 任务卡片流体网格 FLIP 动画：列数变化时卡片平滑移动到新位置
(function initTaskGridFlip() {
    const lastCols = new Map();
    let debounceTimer = null;

    function getGridColumnCount(grid) {
        try {
            const style = window.getComputedStyle(grid);
            return style.gridTemplateColumns.split(' ').length;
        } catch (e) {
            return 1;
        }
    }

    function runFlip() {
        if (isTaskDragging) return;
        document.querySelectorAll('.recent-tasks-grid, .category-tasks-grid').forEach(grid => {
            const cards = Array.from(grid.querySelectorAll('.task-card'));
            if (!cards.length) return;

            const prevCols = lastCols.get(grid);
            const currCols = getGridColumnCount(grid);
            if (prevCols && prevCols !== currCols) {
                animateGridReflow(grid, cards);
            }
            lastCols.set(grid, currCols);
        });
    }

    function animateGridReflow(grid, cards) {
        const first = cards.map(c => c.getBoundingClientRect());
        grid.offsetWidth; // 强制同步布局
        const last = cards.map(c => c.getBoundingClientRect());

        cards.forEach((card, i) => {
            const f = first[i];
            const l = last[i];
            const dx = Math.round(f.left - l.left);
            const dy = Math.round(f.top - l.top);
            const sx = l.width > 0 ? +(f.width / l.width).toFixed(3) : 1;
            const sy = l.height > 0 ? +(f.height / l.height).toFixed(3) : 1;

            if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;

            card.style.transformOrigin = 'top left';
            card.style.transition = 'none';
            card.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
            card.classList.add('task-grid-flipping');
        });

        requestAnimationFrame(() => {
            cards.forEach(card => {
                if (!card.classList.contains('task-grid-flipping')) return;
                card.style.transition = 'transform 0.35s cubic-bezier(0.22, 1, 0.36, 1)';
                card.style.transform = '';
            });
            setTimeout(() => {
                cards.forEach(card => {
                    card.classList.remove('task-grid-flipping');
                    card.style.transition = '';
                    card.style.transformOrigin = '';
                });
            }, 360);
        });
    }

    function onResize() {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(runFlip, 80);
    }

    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('orientationchange', () => {
        lastCols.clear();
        setTimeout(runFlip, 150);
    }, { passive: true });

    const observer = new MutationObserver(() => {
        document.querySelectorAll('.recent-tasks-grid, .category-tasks-grid').forEach(grid => {
            if (!lastCols.has(grid)) lastCols.set(grid, getGridColumnCount(grid));
        });
    });
    if (typeof document !== 'undefined' && document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
    }
})();

const TAB_ORDER = ['earn', 'spend', 'report', 'settings'];
let _lastTabIndex = 0; // [v9.29.0] 记录上次 Tab 索引，用于方向性切换动画
const _tabScrollPositions = { earn: 0, spend: 0, report: 0, settings: 0 }; // [v9.29.5] 每页独立滚动位置
// 获得/消费页共享同一滚动位置键，实现两者联动手感（互为镜像）
// 报告/设置页使用各自独立键，不受影响
function _scrollKeyFor(tabName) {
    return (tabName === 'earn' || tabName === 'spend') ? 'earn-spend' : tabName;
}

// 页面切换动画：用户可在外观设置选择「对角」(diagonal，默认) 或「水平」(horizontal)。
// 由 localStorage（键 pageAnimMode）保存；配合 CSS 的 -h 后缀变体（.tab-from-right-h 等）生效。
function getPageAnimHorizontal() {
    try {
        return (localStorage.getItem('pageAnimMode') || 'diagonal') === 'horizontal';
    } catch (e) {
        return false;
    }
}
// 同步开关按钮高亮（设置页 style-switcher）
function initPageAnimSetting() {
    const mode = getPageAnimHorizontal() ? 'horizontal' : 'diagonal';
    const switcher = document.getElementById('pageAnimSwitcher');
    if (switcher) {
        switcher.querySelectorAll('.style-btn').forEach(function (b) {
            b.classList.toggle('active', b.dataset.style === mode);
        });
    }
}
// 用户点击开关：保存并即时生效（下次切换页面即用新动效）
function setPageAnimMode(mode) {
    try { localStorage.setItem('pageAnimMode', mode); } catch (e) {}
    initPageAnimSetting();
}

function switchTab(tabName, evt = null) {
    const tabId = `${tabName}Tab`;
    const tabOrder = ['earn', 'spend', 'report', 'settings'];
    const tabIndex = tabOrder.indexOf(tabName);

    // [v9.35.1 fix] 标题/副标题隐藏必须在切换动画开始前完成，
    // 避免切到报告/设置页时出现「先看到三卡片 + 隐藏标题的中间态」
    const headerEl = document.querySelector('.header');
    const subtitleEl = document.querySelector('.version-subtitle');
    const isCompactTab = (tabName === 'report' || tabName === 'settings');
    if (headerEl) headerEl.style.display = isCompactTab ? 'none' : '';
    if (subtitleEl) subtitleEl.style.display = isCompactTab ? 'none' : '';

    // [v9.29.5] 保存当前离开页的滚动位置，恢复目标页的滚动位置（页面独立）
    const scrollContainer = document.getElementById('appScrollContainer');
    if (scrollContainer) {
        const leavingTab = tabOrder[_lastTabIndex];
        if (leavingTab && leavingTab !== tabName) {
            // 获得/消费页共享键 → 两页读到同一滚动位置（联动）
            _tabScrollPositions[_scrollKeyFor(leavingTab)] = scrollContainer.scrollTop;
        }
    }

    // [v7.14.1] 更新 Tab 指示器位置 - 仅移动指示条，不影响卡片
    const indicator = document.getElementById('tabIndicator');
    if (indicator && tabIndex !== -1) {
        indicator.style.transform = `translateX(${tabIndex * 100}%)`;
    }

    document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.remove('active', 'tab-from-left', 'tab-from-right', 'tab-from-left-h', 'tab-from-right-h');
    });
    document.querySelectorAll('.tab-button').forEach(button => button.classList.remove('active'));

    const hSfx = getPageAnimHorizontal() ? '-h' : '';
    const targetContent = document.getElementById(tabId);
    if (targetContent) {
        targetContent.classList.add('active');
        // [v9.29.0] 方向性切换动画：右侧 Tab 从右滑入，左侧 Tab 从左滑入（用户设置"水平"时用 -h 变体）
        const dirClass = (tabIndex > _lastTabIndex ? 'tab-from-right' : 'tab-from-left') + hSfx;
        void targetContent.offsetWidth; // 强制 reflow 重启动画
        targetContent.classList.add(dirClass);
        // [v9.29.0-fix] 动画播完后移除方向类，防止后续 DOM 重渲染意外触发入场动画
        setTimeout(() => targetContent.classList.remove('tab-from-left', 'tab-from-right', 'tab-from-left-h', 'tab-from-right-h'), 900);
    }

    // [v9.31.1] 首页三卡片（cardStack）纳入页面切换动画
    // [v9.35.1 fix] 报告/设置页三卡片根本不出现：离开首页时直接 display:none，跳过淡出动画
    //   避免「首页三卡片 300ms 淡出 → 报告卡片顶上」的视觉断层
    const cardStack = document.getElementById('cardStack');
    if (cardStack) {
        const isHomeTab = (tabName === 'earn' || tabName === 'spend');
        // 清理旧动画状态
        cardStack.classList.remove('tab-from-right', 'tab-from-left', 'tab-from-right-h', 'tab-from-left-h', 'is-hiding');
        if (window._cardStackHideTimer) {
            clearTimeout(window._cardStackHideTimer);
            window._cardStackHideTimer = null;
        }
        if (isHomeTab) {
            cardStack.style.display = '';
            // 获得/消费两页互切时三卡片保持不动（内容不变，不重播入场动画）
            const leavingIsHome = (tabOrder[_lastTabIndex] === 'earn' || tabOrder[_lastTabIndex] === 'spend');
            if (leavingIsHome) {
                cardStack.classList.remove('tab-from-right', 'tab-from-left', 'tab-from-right-h', 'tab-from-left-h');
            } else {
                // 从报告/设置返回首页：三卡片重新滑入（此前已隐藏）
                const cardDirClass = (tabIndex > _lastTabIndex ? 'tab-from-right' : 'tab-from-left') + hSfx;
                void cardStack.offsetWidth; // 强制 reflow 重启动画
                cardStack.classList.add(cardDirClass);
                setTimeout(() => cardStack.classList.remove('tab-from-right', 'tab-from-left', 'tab-from-right-h', 'tab-from-left-h'), 900);
            }
        } else {
            // 进入报告/设置页：直接隐藏（三卡片根本不出现，无淡出）
            cardStack.style.display = 'none';
        }
    }

    _lastTabIndex = tabIndex;

    // [v9.29.5] 恢复目标页的独立滚动位置（获得/消费共享键，报告/设置独立）
    if (scrollContainer) {
        scrollContainer.scrollTop = _tabScrollPositions[_scrollKeyFor(tabName)] || 0;
    }

    const sourceBtn = evt ? (evt.currentTarget || evt.target.closest('.tab-button')) : document.querySelector(`.tab-button[data-tab="${tabName}"]`);
    if (sourceBtn) sourceBtn.classList.add('active');

    // [v9.28.1] FAB 全页面常驻（4+1 悬浮布局保持完整，不再在报告/设置页隐藏）
    const fab = document.getElementById('fabButton');
    if (fab) fab.style.display = '';
    // [v9.29.1] 报告/设置页隐藏首页三卡片区域，获得更大显示空间
    // [v9.32.1] cardStack 显示/隐藏已由上方方向动画系统统一管理，此处不再重复声明
    if (tabName === 'report') {
        reportState.heatmapDate = new Date();
        updateAllReports();
        // [v9.28.0-perf] masonry 已在 updateAllReports 内部调用，无需重复
    }
    if (tabName === 'settings' && typeof applyMasonryLayout === 'function') {
        applyMasonryLayout('settingsTab');
    }
    // [v9.15.0] 切到 earn/spend tab 时刷新推荐缓存并按模式重渲
    // [v9.29.5] 页面切换期间抑制破碎特效（破碎语义=用户主动完成/删除，切页是被动重渲染）
    _suppressShatter = true;
    if ((tabName === 'earn' || tabName === 'spend') && typeof recomputeRecommendations === 'function') {
        recomputeRecommendations();
        if (typeof recommendMode !== 'undefined' && recommendMode[tabName] === 'recommend') {
            _renderRecommendedByType(tabName);
        }
    }
    // [v9.29.5] 延迟释放：覆盖切页后紧接到达的 Watch 回调（微任务/宏任务）
    setTimeout(() => { _suppressShatter = false; }, 400);
}

// [v7.14.1] 初始化 Tab 指示器位置
function initTabIndicator() {
    const indicator = document.getElementById('tabIndicator');
    const activeTab = document.querySelector('.tab-button.active');
    if (indicator && activeTab) {
        const tabOrder = ['earn', 'spend', 'report', 'settings'];
        const tabName = activeTab.dataset.tab;
        const tabIndex = tabOrder.indexOf(tabName);
        if (tabIndex !== -1) {
            indicator.style.transform = `translateX(${tabIndex * 100}%)`;
        }
    }
}

// [v9.29.1] 滚动显现系统已移除（用户反馈：卡片应直接显示，不需要滚动浮现）
function resetScrollRevealForTab() {}
function initScrollReveal() {}

function getActiveTab() {
    const activeContent = document.querySelector('.tab-content.active');
    if (activeContent && activeContent.id.endsWith('Tab')) {
        return activeContent.id.replace('Tab', '');
    }
    return TAB_ORDER[0];
}

// --- Task Rendering ---
// [v7.33.5] 最近任务排序：运行中任务优先 + lastUsed 排序
// [v9.15.0] 增加：每次调用时同步刷新推荐缓存（轻量级，缓存命中直接返回）
function updateRecentTasks() {
    if (isTaskDragging) return; // 拖动中不更新
    // [v9.20.4] 清理已被删除/移除的任务残留的「长按升格」状态（避免状态指向不存在的任务）
    // [v9.31.0] 只清理 recent 作用域（最近任务区），category 作用域由分类渲染清理
    if (PINNED_MINI_CARDS.recent.size > 0) {
        const taskIds = new Set(tasks.map(t => t.id));
        PINNED_MINI_CARDS.recent.forEach(id => { if (!taskIds.has(id)) _unpinMiniCard(id, false, 'recent'); });
    }
    // [v9.15.0] 保持推荐缓存与最新数据同步（不实际渲染推荐任务，只更新缓存）
    // [v9.37.3] 首屏这次改为延后计算：推荐缓存只在"推荐模式"下才被渲染，而切页（switchTab）与
    //   数据变更（addTransaction）都会重算它，所以首屏没必要等；实测这是手机上 updateRecentTasks 的大头
    if (typeof recomputeRecommendations === 'function') {
        if (window.__earnEntrancePlayed) {
            recomputeRecommendations();
        } else {
            setTimeout(() => { try { recomputeRecommendations(); } catch (e) { /* 忽略 */ } }, 1200);
        }
    }
    const earnTasks = tasks.filter(t => ['reward', 'continuous'].includes(t.type));
    const spendTasks = tasks.filter(t => ['instant_redeem', 'continuous_redeem'].includes(t.type));

    const sortByLastUsed = (taskList, container) => {
        // [v7.33.5] 正在运行的任务始终排在最前面
        const running = taskList.filter(t => runningTasks.has(t.id));
        const notRunning = taskList.filter(t => !runningTasks.has(t.id));

        // 运行中任务按 startTime 排序（最早开始的在前）
        running.sort((a, b) => {
            const aStart = runningTasks.get(a.id)?.startTime || 0;
            const bStart = runningTasks.get(b.id)?.startTime || 0;
            return aStart - bStart;
        });

        // 未运行任务按 lastUsed 排序
        const sorted = [...notRunning].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));

        // [v9.18.0] 合并：运行中任务 + 未运行任务
        // [v9.18.2] 真正的"按 region 截取"在 renderTaskList 内部完成（统一拦截）
        return [...running, ...sorted];
    };

    // [v9.15.0] 根据当前模式选择渲染策略
    if (typeof recommendMode !== 'undefined' && recommendMode.earn === 'recommend') {
        _renderRecommendedByType('earn');
    } else {
        // [v9.19.1] 补传 miniForNotRunning，让 _truncateTasksByRegions 正确区分模式
        // [v9.31.0] 改用 shouldMiniForRecent() 替代旧 MINI_CARD_ENABLED
        renderTaskList('recentEarnTasks', sortByLastUsed(earnTasks, document.getElementById('recentEarnTasks')), { miniForNotRunning: shouldMiniForRecent() });
        const earnEmpty = document.getElementById('recommendEarnEmpty');
        if (earnEmpty) earnEmpty.style.display = 'none';
    }
    if (typeof recommendMode !== 'undefined' && recommendMode.spend === 'recommend') {
        _renderRecommendedByType('spend');
    } else {
        // [v9.19.1] 补传 miniForNotRunning，让 _truncateTasksByRegions 正确区分模式
        // [v9.31.0] 改用 shouldMiniForRecent() 替代旧 MINI_CARD_ENABLED
        renderTaskList('recentSpendTasks', sortByLastUsed(spendTasks, document.getElementById('recentSpendTasks')), { miniForNotRunning: shouldMiniForRecent() });
        const spendEmpty = document.getElementById('recommendSpendEmpty');
        if (spendEmpty) spendEmpty.style.display = 'none';
    }
}

/**
 * [v9.15.0] 渲染指定 tab 的推荐任务（仅在 recommend 模式下调用）
 */
function _renderRecommendedByType(type) {
    const fullList = (type === 'earn' ? recommendationCache.earn : recommendationCache.spend).map(s => s.task);
    const containerId = type === 'earn' ? 'recentEarnTasks' : 'recentSpendTasks';
    const emptyId = type === 'earn' ? 'recommendEarnEmpty' : 'recommendSpendEmpty';
    const container = document.getElementById(containerId);
    const empty = document.getElementById(emptyId);
    if (fullList.length > 0) {
        if (empty) empty.style.display = 'none';
        // [v9.18.2] 不再按任务数截取；按 region 数截取由 renderTaskList 统一处理
        // [v9.31.0] 改用 shouldMiniForRecent() 替代旧 MINI_CARD_ENABLED
        renderTaskList(containerId, fullList, { miniForNotRunning: shouldMiniForRecent() });
    } else {
        if (container) container.innerHTML = '';
        if (empty) empty.style.display = 'flex';
    }
}

// ========================================================================
// [v9.15.0] 推荐任务（Recommended Tasks）算法与切换
// ------------------------------------------------------------------------
// 数据源：纯客户端（tasks[]、transactions[]、runningTasks、habitDetails、reminderDetails）
// 跨端一致：所有平台跑同一份 JS 算同一份结果，无需云端
// 加权计分：finalScore = 25·w1 + 25·w2 + 25·w3 + 25·w4（各维先归一化到 0-1）
// 算法维度：w1 时段匹配（稳定性 × 集中性）+ w2 习惯紧迫度（重要性 × 紧急性）+ w3 最近使用（拟合性 × 新近性）+ w4 提醒命中
// ========================================================================

// 当前模式：{ earn: 'recent'|'recommend', spend: 'recent'|'recommend' }，每个 tab 独立
// [v9.15.1] 持久化：启动时从 localStorage 读取，云端加载后由 DAL.loadAll 覆盖（云端优先）
let recommendMode = (() => {
    try {
        const raw = localStorage.getItem('tb_recommendation_mode');
        if (raw) {
            const parsed = JSON.parse(raw);
            return {
                earn: (parsed.earn === 'recommend' ? 'recommend' : 'recent'),
                spend: (parsed.spend === 'recommend' ? 'recommend' : 'recent')
            };
        }
    } catch (e) {}
    return { earn: 'recent', spend: 'recent' };
})();

/**
 * [v9.15.1] 持久化 recommendMode 到 localStorage
 * 云端同步由调用方（toggleRecommendMode）通过 _syncRecommendModeToCloud 触发
 */
function _persistRecommendMode() {
    try {
        localStorage.setItem('tb_recommendation_mode', JSON.stringify(recommendMode));
    } catch (e) {}
}

/**
 * [v9.15.1] 跨端同步 recommendMode 到云端 profile
 * 去抖 500ms：连续切换不会频繁写云端
 */
let _recommendModeSyncTimer = null;
function _syncRecommendModeToCloud() {
    if (_recommendModeSyncTimer) clearTimeout(_recommendModeSyncTimer);
    _recommendModeSyncTimer = setTimeout(() => {
        _recommendModeSyncTimer = null;
        if (typeof DAL === 'undefined' || typeof DAL.saveProfile !== 'function') return;
        // 仅在已登录 + 首次云端同步完成时同步，避免覆盖空 Profile
        if (typeof isLoggedIn === 'undefined' || !isLoggedIn()) return;
        if (typeof hasCompletedFirstCloudSync === 'undefined' || !hasCompletedFirstCloudSync) return;
        DAL.saveProfile({ recommendMode: { earn: recommendMode.earn, spend: recommendMode.spend } })
            .catch(e => console.warn('[recommendMode] 云端同步失败:', e?.message || e));
    }, 500);
}

// [v9.20.2] 推荐任务权重（用户可调）：默认值 25/25/25/25；
// [v9.24.0] 纯云端：启动期 null（用默认值 25 跑），云端拉回后覆盖
let recommendWeights = null;
const _RECOMMEND_WEIGHT_DEFAULT = { w1: 25, w2: 25, w3: 25, w4: 25 };

function _sanitizeRecommendWeights(value) {
    const base = (value && typeof value === 'object') ? value : {};
    const clamp = (v) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n) || n < 0) return 0;
        if (n > 100) return 100;
        return n;
    };
    return { w1: clamp(base.w1), w2: clamp(base.w2), w3: clamp(base.w3), w4: clamp(base.w4) };
}

// [v9.20.2] 全部归零时回退默认；否则按总长度归一化。
// [v9.24.0] 纯云端：未拉回时用默认值兜底
function _getNormalizedRecommendWeights() {
    const raw = recommendWeights
        ? _sanitizeRecommendWeights(recommendWeights)
        : { ..._RECOMMEND_WEIGHT_DEFAULT };
    const total = raw.w1 + raw.w2 + raw.w3 + raw.w4;
    if (total <= 0) return { w1: 0.25, w2: 0.25, w3: 0.25, w4: 0.25 };
    return {
        w1: raw.w1 / total,
        w2: raw.w2 / total,
        w3: raw.w3 / total,
        w4: raw.w4 / total
    };
}

let _recommendWeightSyncTimer = null;
function _syncRecommendWeightsToCloud() {
    if (_recommendWeightSyncTimer) clearTimeout(_recommendWeightSyncTimer);
    _recommendWeightSyncTimer = setTimeout(() => {
        _recommendWeightSyncTimer = null;
        if (typeof DAL === 'undefined' || typeof DAL.saveProfile !== 'function') return;
        if (typeof isLoggedIn === 'undefined' || !isLoggedIn()) return;
        if (typeof hasCompletedFirstCloudSync === 'undefined' || !hasCompletedFirstCloudSync) return;
        const sanitized = recommendWeights
            ? _sanitizeRecommendWeights(recommendWeights)
            : { ..._RECOMMEND_WEIGHT_DEFAULT };
        DAL.saveProfile({ recommendWeights: { ...sanitized } })
            .catch(e => console.warn('[recommendWeights] 云端同步失败:', e?.message || e));
    }, 500);
}

// [v9.20.2] 设置页滑块入口
// [v9.24.0] 纯云端：先更新内存让 UI 立即响应，再去抖写云端（无 localStorage）
function setRecommendWeight(key, value) {
    if (key !== 'w1' && key !== 'w2' && key !== 'w3' && key !== 'w4') return;
    const next = Math.max(0, Math.min(100, parseInt(value, 10) || 0));
    const current = recommendWeights || { ..._RECOMMEND_WEIGHT_DEFAULT };
    if (current[key] === next) return;
    recommendWeights = _sanitizeRecommendWeights({ ...current, [key]: next });
    if (typeof updateRecommendWeightUI === 'function') updateRecommendWeightUI();
    _syncRecommendWeightsToCloud();
    if (typeof recomputeRecommendations === 'function') {
        try { recomputeRecommendations(); } catch (e) { console.warn('[recommendWeights] recompute 失败:', e); }
    }
    if (recommendMode && (recommendMode.earn === 'recommend' || recommendMode.spend === 'recommend')) {
        if (typeof renderRecommendedTasks === 'function') {
            try { renderRecommendedTasks(); } catch (e) { console.warn('[recommendWeights] 渲染失败:', e); }
        }
    }
}

// [v9.39.0] 推荐缓存：{ earn: [...{task, score, breakdown}], spend: [...] }
// 数据特征每次重算时由 _aggregateRecommendActivity 全量刷新，故不再需要版本号/时间桶失效字段
let recommendationCache = { earn: [], spend: [] };

// [v9.20.5] 推荐任务分数明细缓存：Map<taskId, breakdown>
// 由 _scoreAndRank 刷新，供 scoreBreakdownModal 弹窗使用
let _lastRecommendBreakdown = new Map();

// [v9.20.5] 权重查看模式开关：true 时所有推荐任务的操作按钮替换为 finalScore
let isRecommendWeightView = false;

// [v9.39.0] 时段直方图：Map<taskId, number[48]>（30 分钟精度，近 30 天），W1 regularity + time_slot_match 共用
let _recommendHourHistograms = new Map();
// [v9.39.0] 最近使用特征：Map<taskId, { todayCount, average, observationDays, latestTime, activeDays }>，供 W3 与 W1 activeDayRatio 共用
let _recommendUsageStats = new Map();
const _RECOMMEND_HIST_WINDOW_DAYS = 30; // 仅聚合最近 30 天，避免长尾

// 兜底定时器：每 60 分钟强制刷新一次（防止长时间停留同一 tab）
let _recommendTimerHandle = null;

/**
 * [v9.39.0] 主入口：重算推荐缓存。
 * 每次调用做「一次 O(transactions) 聚合」产出全部历史特征（W1 直方图 + W3 特征 + 活跃天数），
 * 再对候选任务计分（O(tasks)）。原实现为「2 次全量遍历 + 每任务 N 次重算」，现为 1 次全量遍历。
 * 由 updateRecentTasks、toggleRecommendMode、initApp、switchTab、addTransaction 等触发。
 */
function recomputeRecommendations() {
    if (typeof tasks === 'undefined' || typeof transactions === 'undefined') return;
    const now = new Date();
    const hour = now.getHours();
    const weekday = now.getDay();

    _aggregateRecommendActivity(now);

    const earnTasks = tasks.filter(t => ['reward', 'continuous'].includes(t.type));
    const spendTasks = tasks.filter(t => ['instant_redeem', 'continuous_redeem'].includes(t.type));

    recommendationCache.earn = _scoreAndRank(earnTasks, now, hour, weekday);
    recommendationCache.spend = _scoreAndRank(spendTasks, now, hour, weekday);
}

/**
 * 对候选任务按四维归一化权重计分
 * 返回：按 finalScore 降序排好序的数组（运行中任务置顶）
 * [v9.20.5] 同时缓存每条任务的完整 breakdown（用于"查看权重"弹窗）
 * [v9.39.0] 只调 _computeAlgoBreakdown 一次并取其 finalScore（原同时调 _computeAlgoScore，属同一算法的重复实现）
 */
function _scoreAndRank(taskList, now, hour, weekday) {
    if (taskList.length === 0) return [];

    // [v9.36.4] 习惯任务达标完成后不再硬过滤出推荐（不再"直接消失"）；
    // 达标后 W2 习惯保护自然归零（currentCount >= target），推荐分数不再纳入习惯保护，仅由 W1/W3/W4 参与排序
    const scored = taskList.map(t => {
        const breakdown = _computeAlgoBreakdown(t, now, hour, weekday);
        return { task: t, score: breakdown.finalScore, breakdown };
    });

    // [v9.20.5] 同步刷新 breakdown 缓存，供"查看权重"弹窗使用
    if (typeof _lastRecommendBreakdown !== 'undefined') {
        _lastRecommendBreakdown.clear();
        scored.forEach(s => _lastRecommendBreakdown.set(s.task.id, s.breakdown));
    }

    // 分数相同时按任务 ID 稳定排序，保证同数据跨端顺序一致
    scored.sort((a, b) => b.score - a.score || String(a.task.id).localeCompare(String(b.task.id)));
    const running = scored.filter(s => runningTasks && runningTasks.has(s.task.id));
    const notRunning = scored.filter(s => !runningTasks || !runningTasks.has(s.task.id));
    // 运行中任务按 startTime 升序（最早开始的在前）
    running.sort((a, b) => {
        const aStart = (runningTasks.get(a.task.id)?.startTime) || 0;
        const bStart = (runningTasks.get(b.task.id)?.startTime) || 0;
        return aStart - bStart;
    });
    // [v9.18.0] 不再在此处 slice，返回完整排序列表，由渲染函数按"行数×列数"截取
    return [...running, ...notRunning];
}

/**
 * [v9.20.5] 计算单个任务推荐分数的完整明细（用于弹窗展示）
 * [v9.39.0] 本函数是四维计分的**唯一实现**（原重复的 _computeAlgoScore 已删除），
 *           finalScore 供 _scoreAndRank 直接使用；额外返回每个 W 的子分量与权重配置，
 *           弹窗（scoreBreakdownModal）展示该返回值的格式化版本。
 */
function _computeAlgoBreakdown(task, now, hour, weekday) {
    // [v9.21.0] W1: 时段匹配（四个子分量几何平均，48 桶）
    // [v9.39.0] regularity 与 time_slot_match 共用同一份预聚合直方图（原 time_slot_match 每任务实时重算，
    //           且两套聚合口径存在差异；现统一取自 _aggregateRecommendActivity）
    const hist48 = _recommendHourHistograms.get(task.id) || new Array(48).fill(0);
    const total = hist48.reduce((s, v) => s + v, 0);

    let w1;
    let w1Details;
    if (total === 0) {
        // 无历史数据：三维度保留 0.1 兜底，tsm 取新下限 0.1；几何平均 << 0.1，故直接置 w1 = 0
        w1 = 0;
        w1Details = {
            abundance: 0.1,
            activeDayRatio: 0.1,
            regularity: 0.1,
            timeSlotMatch: 0.1,
            activeDays: 0,
            total: 0,
            reason: 'no_data'
        };
    } else {
        const abundance = _abundance(total);
        const activeDays = (_recommendUsageStats.get(task.id) || {}).activeDays || 0;
        const activeDayRatio = _activeDayRatio(activeDays);
        const regularity = _regularity(hist48);
        const tsm = _timeSlotMatch(hour, now.getMinutes(), hist48);
        w1 = Math.pow(abundance * activeDayRatio * regularity * tsm, 0.25);
        w1Details = {
            abundance,
            activeDayRatio,
            regularity,
            timeSlotMatch: tsm,
            activeDays,
            total,
            currentHour: hour,
            currentMinute: now.getMinutes()
        };
    }

    // W2: 习惯紧迫度
    let w2 = 0;
    let w2Details = null;
    if (task.isHabit && task.habitDetails) {
        const periodInfo = getHabitPeriodInfo(task, transactions, now);
        const currentCount = periodInfo.currentCount;
        const target = periodInfo.targetCount;
        const period = task.habitDetails.period;
        if (currentCount < target) {
            const streak = task.habitDetails.streak || 0;
            // [v9.21.0] 修复 streak=0 最小值失效 bug
            const importance = _streakImportance(streak);
            const progressRatio = _cycleProgress(period, now);
            const cycleUrgency = _cycleUrgency(progressRatio);
            const targetPull = _targetPull(currentCount, target);
            // W2 公式：∛(importance × cycleUrgency × targetPull)，[0, 2]
            w2 = Math.cbrt(importance * cycleUrgency * targetPull);
            w2Details = {
                importance,
                streak,
                period,
                currentCount,
                target,
                progressRatio,
                cycleUrgency,
                targetPull
            };
        }
    }

    // W3: 最近使用（拟合引力 × 新近性，几何平均，[0, 2] 范围）
    // [v9.39.0] 与计分共用 _recentUsageDetail，明细不再内联复制公式
    const w3Detail = _recentUsageDetail(task.id, now);
    const w3 = w3Detail.finalScore;
    const w3Details = w3Detail.hasStats ? {
        todayCount: w3Detail.todayCount,
        average: w3Detail.average,
        roundedAverage: w3Detail.roundedAverage,
        observationDays: w3Detail.observationDays,
        latestTime: w3Detail.latestTime,
        elapsedHours: w3Detail.elapsedHours,
        fitScore: w3Detail.fitScore,
        recencyScore: w3Detail.recencyScore,
        finalScore: w3
    } : { finalScore: w3 };

    // W4: 提醒命中
    let w4 = 0;
    let w4Details = null;
    if (task.reminderDetails && task.reminderDetails.time) {
        w4 = _reminderScore(now, task.reminderDetails);
        w4Details = { time: task.reminderDetails.time, finalScore: w4 };
    }

    // 归一化 + 加权
    const normalizedW1 = Math.max(0, Math.min(1, w1 / 2));  // [v9.21.0] W1 范围 [0.1,2]，归一化除以 2
    const normalizedW2 = Math.max(0, Math.min(1, w2 / 2));  // [v9.20.5] W2 范围 [0,2]，归一化除以 2
    const normalizedW3 = Math.max(0, Math.min(1, w3 / 2));  // [v9.20.5] W3 范围 [0,2]，归一化除以 2
    const normalizedW4 = Math.max(-1, Math.min(1, w4 / 2));  // [v9.21.0] W4 范围 [-2,2]，归一化除以 2
    const weights = _getNormalizedRecommendWeights();

    const contribution = {
        w1: weights.w1 * normalizedW1,
        w2: weights.w2 * normalizedW2,
        w3: weights.w3 * normalizedW3,
        w4: weights.w4 * normalizedW4
    };
    const sum = contribution.w1 + contribution.w2 + contribution.w3 + contribution.w4;
    // [v9.23.1] finalScore 满分 8.0，保留 1 位小数
    const finalScore = Math.round(8 * sum * 10) / 10;

    return {
        taskId: task.id,
        taskName: task.name,
        taskType: task.type,
        finalScore,
        weights,
        normalized: {
            w1: normalizedW1,
            w2: normalizedW2,
            w3: normalizedW3,
            w4: normalizedW4
        },
        contribution,
        details: {
            w1: w1Details,
            w2: w2Details,
            w3: w3Details,
            w4: w4Details
        }
    };
}

/**
 * [v9.39.0] 一次扫描聚合推荐算法所需的全部历史特征
 * （原 _aggregateHourHistograms + _aggregateRecommendUsageStats 合并，避免两次全量遍历）
 * 产出：
 *   _recommendHourHistograms → Map<taskId, number[48]>（30 分钟精度，W1 regularity 与 time_slot_match 共用）
 *   _recommendUsageStats     → Map<taskId, { todayCount, average, observationDays, latestTime, activeDays }>
 *                              （W3 拟合/新近 与 W1 activeDayRatio 共用）
 *
 * 统一口径（原两套实现存在差异，此处合一）：
 *   - 排除 undone / isSystem / isBackdate（补录） / 非 earn|spend / 未来时间（> now + 5min）
 *   - 持续类任务的 earn 记录按「开始时刻」入桶：ts = timestamp - amount × 1000
 *   - latestTime 始终取原始完成时刻（W3 新近性语义）
 *   - 30 天窗口统一按本地自然日索引；activeDays = 窗口内有记录的自然日数
 */
function _aggregateRecommendActivity(now) {
    _recommendHourHistograms = new Map();
    _recommendUsageStats = new Map();

    const list = Array.isArray(transactions) ? transactions : [];
    if (list.length === 0) return;

    const nowMs = now.getTime();
    const dayMs = 24 * 60 * 60 * 1000;
    const todayIndex = Date.parse(`${getLocalDateString(now)}T00:00:00Z`) / dayMs;
    const windowStartIndex = todayIndex - _RECOMMEND_HIST_WINDOW_DAYS;

    // 预建「持续类任务」集合，避免逐条交易调用 tasks.find()（原实现为 O(transactions × tasks)）
    const continuousEarnIds = new Set();
    if (Array.isArray(tasks)) {
        for (const t of tasks) {
            if (t && t.type === 'continuous') continuousEarnIds.add(t.id);
        }
    }

    const grouped = new Map();

    for (const tx of list) {
        if (!tx || !tx.taskId || tx.undone || tx.isSystem || tx.isBackdate) continue;
        if (tx.type !== 'earn' && tx.type !== 'spend') continue;
        // timestamp 可能是 ISO 字符串，统一归一为毫秒
        const ts = typeof tx.timestamp === 'number' ? tx.timestamp : new Date(tx.timestamp).getTime();
        if (!Number.isFinite(ts) || ts > nowMs + 5 * 60 * 1000) continue;

        let item = grouped.get(tx.taskId);
        if (!item) {
            item = { hist: new Array(48).fill(0), dailyCounts: new Map(), latestTime: 0 };
            grouped.set(tx.taskId, item);
        }
        item.latestTime = Math.max(item.latestTime, Math.min(ts, nowMs));

        const dayIndex = Date.parse(`${getLocalDateString(ts)}T00:00:00Z`) / dayMs;
        if (dayIndex < windowStartIndex || dayIndex > todayIndex) continue;
        item.dailyCounts.set(dayIndex, (item.dailyCounts.get(dayIndex) || 0) + 1);

        // 48 桶：持续类 earn 记录按开始时刻入桶
        let bucketMs = ts;
        if (tx.type === 'earn' && continuousEarnIds.has(tx.taskId) && typeof tx.amount === 'number' && tx.amount > 0) {
            bucketMs = ts - tx.amount * 1000;
        }
        const d = new Date(bucketMs);
        item.hist[d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0)] += 1;
    }

    grouped.forEach((item, taskId) => {
        const todayCount = item.dailyCounts.get(todayIndex) || 0;
        let firstHistoryDay = Infinity;
        let historyTotal = 0;
        item.dailyCounts.forEach((count, dayIndex) => {
            if (dayIndex >= windowStartIndex && dayIndex < todayIndex) {
                firstHistoryDay = Math.min(firstHistoryDay, dayIndex);
                historyTotal += count;
            }
        });
        const observationDays = Number.isFinite(firstHistoryDay) ? todayIndex - firstHistoryDay : 0;
        const average = observationDays > 0 ? historyTotal / observationDays : 0;
        _recommendHourHistograms.set(taskId, item.hist);
        _recommendUsageStats.set(taskId, {
            todayCount,
            average,
            observationDays,
            latestTime: item.latestTime,
            activeDays: item.dailyCounts.size
        });
    });
}

/**
 * [v9.20.5] W3 子分量：拟合引力（[0, 2] 范围）
 * 锚点：完美拟合 (todayCount === round(average)) = 1.0（中性，不施加引力）
 * 未做侧：拉回 [1, 2]，未做越多引力越强，距离比 1→基础 0.50 + 绝对加成（剩余×0.15 封顶 1）
 * 超额侧：抑制 [0, 1]，超额越多抑制越强，distanceRatio × ln(2) 衰减
 * 均线以四舍五入纳入判断（average 本身不变）
 * 关键节点：未做 1 次/均线 1→1.65, 未做 4+/均线 N→2.00, 超额 1 倍→0.50, 超额 5 倍→0.03
 */
function _fitScore(todayCount, average) {
    if (average <= 0) return 1.0;  // 无历史 → 中性
    const roundedAverage = Math.round(average);
    if (todayCount === roundedAverage) return 1.0;  // 完美拟合 → 中性

    if (todayCount < roundedAverage) {
        // 未做侧：拉回 [1, 2]
        const distanceRatio = (roundedAverage - todayCount) / Math.max(roundedAverage, 1);
        const baseAttraction = 1 - Math.exp(-distanceRatio * 0.693);  // 距离比 1→0.50
        const remaining = roundedAverage - todayCount;
        const absoluteBonus = Math.min(1, remaining * 0.15);  // 剩余次数加成
        return 1 + Math.min(1, baseAttraction + absoluteBonus);
    } else {
        // 超额侧：抑制 [0, 1]
        const distanceRatio = (todayCount - roundedAverage) / Math.max(roundedAverage, 1);
        return Math.exp(-distanceRatio * 0.693);  // 距离比 1→0.50, 5→0.03
    }
}

/**
 * [v9.20.5] W3 子分量：新近性（[0, 2] 范围）
 * 0h（刚完成）→ 2.0，24h→ 0.0 线性衰减
 */
function _recencyScore(elapsedHours) {
    if (elapsedHours <= 0) return 2;
    if (elapsedHours >= 24) return 0;
    return 2 * (1 - elapsedHours / 24);
}

/**
 * [v9.20.5] W3 最近使用 = √(拟合引力 × 新近性)（几何平均，[0, 2] 范围）
 * 拟合引力：完美拟合=1, 未做侧 1~2（拉回）, 超额侧 0~1（抑制）
 * 新近性：刚完成=2, 24h前=0
 * W3 = √(fitScore × recencyScore)，前 14 天渐进启用均线
 * [v9.39.0] 本函数是 W3 的**唯一实现**：一次性算出全部中间量，
 *           既供计分（finalScore），也供明细弹窗展示（原弹窗内联复制了 _fitScore 与新近性公式，已合并到这里）
 * 返回：hasStats=false 表示该任务无可用历史（finalScore = 0）
 */
function _recentUsageDetail(taskId, now) {
    const stats = _recommendUsageStats.get(taskId);
    if (!stats || !stats.latestTime) return { hasStats: false, finalScore: 0 };

    const hasHistory = stats.observationDays > 0 && stats.average > 0;
    const roundedAverage = Math.round(stats.average);
    const rawFit = hasHistory ? _fitScore(stats.todayCount, stats.average) : 1.0;  // 无历史 → 中性
    // maturity 渐进启用：14 天内逐步信任历史均线
    const maturity = hasHistory ? Math.min(1, stats.observationDays / 14) : 0;
    const fitScore = hasHistory ? (1 - maturity) + maturity * rawFit : 1;

    const elapsedHours = Math.max(0, (now.getTime() - stats.latestTime) / (60 * 60 * 1000));
    const recencyScore = _recencyScore(elapsedHours);

    // W3 = √(fitScore × recencyScore)，范围 [0, 2]
    const finalScore = Math.max(0, Math.min(2, Math.sqrt(fitScore * recencyScore)));

    return {
        hasStats: true,
        todayCount: stats.todayCount,
        average: stats.average,
        roundedAverage,
        observationDays: stats.observationDays,
        latestTime: stats.latestTime,
        elapsedHours,
        rawFit,
        maturity,
        fitScore,
        recencyScore,
        finalScore
    };
}

/**
 * [v9.20.5] 连胜重要性曲线（[0, 2] 范围，对数函数）
 * 锚点：d=0→0.1（最小值，避免几何平均归零）, d=7→1.0, d=30→2.0
 * 公式：f(d) = ln(1 + d) / ln(31) × 2.0（d>0）；d=0 返回 0.1
 * 关键节点：d=1→0.32, d=3→0.66, d=7→1.00, d=14→1.38, d=30→2.00, d=60→2.46(封顶)
 */
function _streakImportance(d) {
    if (d <= 0) return 0.1;  // [v9.20.5] 最小值 0.1（避免 W2 几何平均归零）
    return Math.min(2.0, Math.log(1 + d) / Math.log(31) * 2.0);
}

/**
 * [v9.20.0] w1 稳定性测度（严格 30 天窗口）
 * 三维：abundance（数据丰度）× consistency（时段一致性）× dayRatio（活跃天数占比）
 * 窗口外数据不计入（30 天以上历史无参考价值）
 */
/**
 * [v9.21.0] W1 子分量 1：丰度 abundance（[0.1, 2] 范围）
 * 锚点：total=0→0.1（无数数据）, total=30→1.0, total=60→2.0
 * 线性增长 + 最小值 0.1
 * 关键节点：total=15→0.55, total=30→1.0, total=45→1.5, total=60→2.0
 */
function _abundance(total) {
    if (total <= 0) return 0.1;
    if (total >= 60) return 2.0;
    if (total >= 30) {
        // total ∈ [30, 60] → [1.0, 2.0]
        return 1.0 + (total - 30) / 30;
    }
    // total ∈ [1, 30] → [0.1, 1.0]
    return 0.1 + (total / 30) * 0.9;
}

/**
 * [v9.21.0] W1 子分量 2：活跃天数比例 activeDayRatio（[0.1, 2] 范围）
 * 锚点：activeDays=0→0.1, activeDays=15→1.0, activeDays=30→2.0
 * 线性增长 + 最小值 0.1（30 天内每天都做 = 2.0）
 * 关键节点：activeDays=5→0.40, activeDays=15→1.0, activeDays=22→1.47
 */
function _activeDayRatio(activeDays) {
    if (activeDays <= 0) return 0.1;
    if (activeDays >= 30) return 2.0;
    if (activeDays >= 15) {
        return 1.0 + (activeDays - 15) / 15;
    }
    return 0.1 + (activeDays / 15) * 0.9;
}

/**
 * [v9.21.0] W1 子分量 3：规律性 regularity（[0.1, 2] 范围，48 桶 CV 衍生）
 * 输入：hist48（48 桶直方图，30 分钟精度）
 * 锚点：CV<0.3→0.1（噪声视为无规律）, CV=0.9→1.0（sigmoid 中点）
 * 公式：regularity = 0.1 + 1.9 × sigmoid(2 × (cv - 0.9))
 * sigmoid 平滑过渡（方案 B）：消除分段跳变，CV=0.9 处恰好为 1.0
 * 关键节点：CV=0.3→0.446, CV=0.9→1.000, CV=1.5→1.561, CV=2.0→1.774, CV→∞→2.0
 */
function _regularity(hist48) {
    const total = hist48.reduce((s, v) => s + v, 0);
    if (total < 3) return 0.1;  // 数据太少
    const mean = total / 48;
    const variance = hist48.reduce((s, v) => s + (v - mean) ** 2, 0) / 48;
    const std = Math.sqrt(variance);
    const cv = mean > 0 ? std / mean : 0;
    if (cv < 0.3) return 0.1;  // 噪声视为无规律
    // [v9.21.0] sigmoid 平滑过渡（方案 B）
    const sigmoid = 1 / (1 + Math.exp(-2 * (cv - 0.9)));
    return 0.1 + 1.9 * sigmoid;
}

/**
 * [v9.39.0] W1 子分量 4：时段匹配 time_slot_match（[0.1, 2] 范围，高斯叠加，瘦钟形）
 * 锚点：偏离 0min→2.00（峰值），偏离 60min→1.25，偏离 180min→0.12（下限 0.10）
 * 高斯叠加方案（σ=2 桶 = 1h，瘦钟形）：每个有数据的桶建一个高斯钟形，叠加总和归一化
 * 解决双峰/多峰分布问题（环形均值在双峰时会算出错误的中间值）
 * [v9.39.0] 恢复 0.1 下限（v9.23.1 曾取消 → 错峰任务 tsm=0）。
 *   注意：W1 为四子分量的四次根，tsm=0.1 经 ∜ 放大后 w1 ≈ 0.56（a/b/r 均为 1 时），
 *   即"完全错峰任务"可拿到峰值任务约 47% 的 W1 分，并非轻微兜底。
 * 关键节点（单峰分布）：0→2.00, 30min→1.78, 60min→1.25, 120min→0.36, 180min→0.12, 240min→0.10
 */
const _TIME_SLOT_MATCH_SIGMA = 2;  // σ = 2 桶（1 小时，瘦钟形）
const _TIME_SLOT_MATCH_INV_2SIGMA2 = 1 / (2 * _TIME_SLOT_MATCH_SIGMA * _TIME_SLOT_MATCH_SIGMA);

function _timeSlotMatch(hour, minute, hist48) {
    const total = hist48.reduce((s, v) => s + v, 0);
    if (total === 0) return 0.1;  // 无历史数据 → 取下限

    const currentBucket = hour * 2 + (minute >= 30 ? 1 : 0);
    let concentration = 0;
    for (let i = 0; i < 48; i++) {
        if (hist48[i] === 0) continue;
        // 环形距离（最大 24 桶 = 12h）
        let diff = Math.abs(currentBucket - i);
        if (diff > 24) diff = 48 - diff;
        const gaussian = Math.exp(-diff * diff * _TIME_SLOT_MATCH_INV_2SIGMA2);
        concentration += (hist48[i] / total) * gaussian;
    }
    // concentration ∈ [0, 1] → [0.1, 2]（保留 0.1 下限）
    return 0.1 + 1.9 * concentration;
}

/**
 * [v9.20.5] 计算周期已过比例
 * 输入：period（daily/weekly/monthly）、now
 * 输出：progressRatio = 已过时间 / 总周期，范围 [0, 1]
 * 周期定义：daily=今日00:00→23:59, weekly=本周一00:00→周日23:59, monthly=本月1日00:00→月末23:59
 */
function _cycleProgress(period, now) {
    const nowMs = now.getTime();
    let startMs, endMs;
    if (period === 'daily') {
        const start = new Date(now); start.setHours(0, 0, 0, 0);
        const end = new Date(now); end.setHours(23, 59, 59, 999);
        startMs = start.getTime(); endMs = end.getTime();
    } else if (period === 'weekly') {
        const start = new Date(now);
        const day = now.getDay();
        const diff = day === 0 ? -6 : 1 - day;  // 周一为周期起点
        start.setDate(now.getDate() + diff);
        start.setHours(0, 0, 0, 0);
        const end = new Date(start);
        end.setDate(start.getDate() + 6);
        end.setHours(23, 59, 59, 999);
        startMs = start.getTime(); endMs = end.getTime();
    } else if (period === 'monthly') {
        startMs = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
        endMs = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999).getTime();
    } else {
        return 0;
    }
    const totalMs = endMs - startMs;
    const elapsedMs = nowMs - startMs;
    return Math.max(0, Math.min(1, elapsedMs / totalMs));
}

/**
 * [v9.20.5] 统一周期紧迫度曲线（[0, 2] 范围）
 * 输入：progressRatio ∈ [0, 1]（周期已过比例）
 * 输出：cycleUrgency ∈ [0, 2]
 * 
 * 锚点：p=0→0, p=0.5→1, p=1→2（周期进行到一半时恰好为 1）
 * 公式：1 - cos(p × π)，S 曲线对称、平滑、优美
 * 所有周期（daily/weekly/monthly）共用同一根曲线
 * 
 * 关键刻度：
 *   0%→0.00, 10%→0.10, 25%→0.29, 50%→1.00, 75%→1.71, 90%→1.90, 100%→2.00
 */
function _cycleUrgency(p) {
    if (p <= 0) return 0;
    if (p >= 1) return 2;
    return 1 - Math.cos(p * Math.PI);
}

/**
 * [v9.20.5] W2 子分量：目标引力（拉回力）
 * 基于"周期内剩余次数"计算拉回力，与周期类型（daily/weekly/monthly）无关。
 * 剩余越多引力越强，达标时返回 0（达标后 W2 习惯保护自然失效）。
 * 数值范围 [0, 2]：锚点 r=0→0, r=1→1.0, r≥5→2.0（封顶）
 * 公式：2 × (1 - 0.5^r)
 * 关键节点：r=1→1.00, r=2→1.50, r=3→1.75, r=4→1.88, r≥5→2.00
 */
function _targetPull(currentCount, target) {
    if (currentCount >= target) return 0;
    const remaining = target - currentCount;
    return Math.min(2.0, 2 * (1 - Math.pow(0.5, remaining)));
}

/**
 * [v9.23.1] W4 提醒权重（双曲线衰减，[-2, 2] 范围）
 * 输入：now（当前时间）、r（reminderDetails 对象）
 * 输出：w4 ∈ [-2, 2]
 *
 * 公式：w4 = 2 - 4|x|/(|x| + 90)（单点/区间外）
 * 锚点：
 *   x = 0（提醒时）        → w4 = 2.0（峰值）
 *   x = ±30（提醒前后30min）→ w4 = 1.0
 *   x = ±90              → w4 = 0.0（中性点）
 *   x = ±360             → w4 ≈ -1.2
 *   x → ±∞              → w4 → -2.0（极限）
 *
 * 支持格式：
 *   - "08:00"（单点 HH:MM）
 *   - "08:00-12:00" / "22:00-06:00"（区间，跨夜）
 *   - "2026-07-17T08:00"（datetime-local，取 HH:MM 部分）
 * 区间内 w4 = 2（峰值）；区间外按最近端点计算距离。
 */
function _reminderScore(now, r) {
    try {
        const t = r && r.time;
        if (!t || typeof t !== 'string') return 0;

        // 提取 HH:MM（兼容 datetime-local）
        const extractHHMM = (s) => {
            if (s.includes('T')) {
                const timePart = s.split('T')[1]; // "08:00"
                const [hh, mm] = timePart.split(':').map(x => parseInt(x, 10));
                if (isNaN(hh)) return null;
                return hh * 60 + (isNaN(mm) ? 0 : mm);
            }
            const [hh, mm] = s.split(':').map(x => parseInt(x, 10));
            if (isNaN(hh)) return null;
            return hh * 60 + (isNaN(mm) ? 0 : mm);
        };

        const curMin = now.getHours() * 60 + now.getMinutes();

        // 判断是否为区间（含 '-' 且不在 datetime-local 中）
        const isRange = t.includes('-') && !t.includes('T');

        // 双曲线衰减：w4 = 2 - 4*|x|/(|x|+90)
        // x=0→2.0, x=±30→1.0, x=±90→0.0, x=±∞→-2.0
        const hyperbolicDecay = (x) => {
            const absX = Math.abs(x);
            return 2 - (4 * absX) / (absX + 90);
        };

        if (isRange) {
            const [a, b] = t.split('-').map(s => s.trim());
            const am = extractHHMM(a), bm = extractHHMM(b);
            if (am === null || bm === null) return 0;

            let inWindow;
            let distanceMin;
            if (am <= bm) {
                // 正常区间 [am, bm]
                inWindow = curMin >= am && curMin <= bm;
                distanceMin = inWindow ? 0 : Math.min(Math.abs(curMin - am), Math.abs(curMin - bm));
            } else {
                // 跨夜区间 [am, 24:00) ∪ [00:00, bm]
                inWindow = curMin >= am || curMin <= bm;
                distanceMin = inWindow ? 0 : Math.min(Math.abs(curMin - am), Math.abs(curMin - bm));
            }

            if (inWindow) return 2.0;  // 区间内即峰值

            // 区间外：按双曲线衰减（distanceMin 为正）
            return hyperbolicDecay(distanceMin);
        } else {
            // 单点时间：计算有符号距离（正数=提醒前，负数=提醒后）
            const targetMin = extractHHMM(t);
            if (targetMin === null) return 0;

            let rawDiff = targetMin - curMin;  // 正数=提醒前，负数=提醒后
            // 处理跨天：rawDiff > 720 视为前一天；rawDiff < -720 视为明天
            if (rawDiff > 720) rawDiff -= 1440;
            else if (rawDiff < -720) rawDiff += 1440;

            return hyperbolicDecay(rawDiff);
        }
    } catch (e) {
        return 0;
    }
}

/**
 * 渲染推荐任务列表（替换 updateRecentTasks 在推荐模式下的行为）
 */
function renderRecommendedTasks() {
    recomputeRecommendations();
    const earnList = recommendationCache.earn.map(s => s.task);
    const spendList = recommendationCache.spend.map(s => s.task);

    // [v9.20.5] 兜底：直接从 recommendationCache 重建 breakdown 缓存
    // （_scoreAndRank 已经写入一次，但为防止时序问题，这里冗余刷新）
    if (typeof _lastRecommendBreakdown !== 'undefined') {
        _lastRecommendBreakdown.clear();
        recommendationCache.earn.forEach(s => {
            if (s.breakdown) _lastRecommendBreakdown.set(s.task.id, s.breakdown);
        });
        recommendationCache.spend.forEach(s => {
            if (s.breakdown) _lastRecommendBreakdown.set(s.task.id, s.breakdown);
        });
    }

    // earn 渲染
    const earnContainer = document.getElementById('recentEarnTasks');
    const earnEmpty = document.getElementById('recommendEarnEmpty');
    if (earnList.length > 0) {
        if (earnEmpty) earnEmpty.style.display = 'none';
        // [v9.18.2] 不再按任务数截取；按 region 数截取由 renderTaskList 统一处理
        // [v9.19.1] 补传 miniForNotRunning，让 _truncateTasksByRegions 正确区分模式
        // [v9.20.5] 补传 weightView，让 renderTaskCards 在权重查看模式下替换按钮
        renderTaskList('recentEarnTasks', earnList, {
            miniForNotRunning: shouldMiniForRecent(),
            weightView: isRecommendWeightView
        });
    } else {
        if (earnContainer) earnContainer.innerHTML = '';
        if (earnEmpty) earnEmpty.style.display = 'flex';
    }

    // spend 渲染
    const spendContainer = document.getElementById('recentSpendTasks');
    const spendEmpty = document.getElementById('recommendSpendEmpty');
    if (spendList.length > 0) {
        if (spendEmpty) spendEmpty.style.display = 'none';
        // [v9.18.2] 不再按任务数截取；按 region 数截取由 renderTaskList 统一处理
        // [v9.19.1] 补传 miniForNotRunning，让 _truncateTasksByRegions 正确区分模式
        // [v9.20.5] 补传 weightView，让 renderTaskCards 在权重查看模式下替换按钮
        renderTaskList('recentSpendTasks', spendList, {
            miniForNotRunning: shouldMiniForRecent(),
            weightView: isRecommendWeightView
        });
    } else {
        if (spendContainer) spendContainer.innerHTML = '';
        if (spendEmpty) spendEmpty.style.display = 'flex';
    }
}

/**
 * [v9.20.5] 切换"权重查看模式"
 * 开关统一放在"推荐任务"标题右侧，不在卡片上。
 * 进入模式：所有推荐任务卡片的"开始/完成/兑换"按钮替换为 finalScore 数字
 * 退出模式：恢复原始按钮
 */
function toggleRecommendWeightView() {
    isRecommendWeightView = !isRecommendWeightView;
    const btn = document.getElementById('recommendWeightViewToggle');
    if (btn) {
        btn.classList.toggle('active', isRecommendWeightView);
        btn.textContent = isRecommendWeightView ? '退出明细' : '查看明细';
    }
    if (typeof renderRecommendedTasks === 'function') {
        renderRecommendedTasks();
    }
}

/**
 * [v9.20.5] 显示指定任务的推荐分数明细弹窗
 * 数据来源：_lastRecommendBreakdown 缓存（由 _scoreAndRank 刷新）
 */
function showScoreBreakdown(taskId) {
    // [v9.20.5] 兜底：缓存未命中时尝试实时计算
    let bd = _lastRecommendBreakdown.get(taskId);
    if (!bd && typeof tasks !== 'undefined') {
        const task = tasks.find(t => t.id === taskId);
        if (task && typeof _computeAlgoBreakdown === 'function') {
            const now = new Date();
            const hour = now.getHours();
            const weekday = now.getDay();
            bd = _computeAlgoBreakdown(task, now, hour, weekday);
            _lastRecommendBreakdown.set(taskId, bd);  // 回写缓存
            console.log('[showScoreBreakdown] 缓存未命中，实时计算完成:', taskId, 'finalScore=', bd.finalScore);
        }
    }
    if (!bd) {
        console.warn('[showScoreBreakdown] 任务未找到或计算失败:', taskId, '缓存大小=', _lastRecommendBreakdown.size);
        if (typeof showAlert === 'function') showAlert('该任务暂无分数明细（可能不在当前推荐列表中）');
        return;
    }
    const modal = document.getElementById('scoreBreakdownModal');
    if (!modal) return;
    _fillScoreBreakdownModal(bd);
    modal.classList.remove('hidden');
}

function closeScoreBreakdownModal() {
    const modal = document.getElementById('scoreBreakdownModal');
    if (modal) modal.classList.add('hidden');
}

/**
 * [v9.35.1] 显示推荐任务说明弹窗（规制统一：与 allTasksInfoModal 一致，走 .show 类）
 */
function showRecommendInfoModal() {
    const modal = document.getElementById('recommendInfoModal');
    if (modal) modal.classList.add('show');
}

/**
 * [v9.35.1] 关闭推荐任务说明弹窗
 */
function hideRecommendInfoModal() {
    const modal = document.getElementById('recommendInfoModal');
    if (modal) modal.classList.remove('show');
}

/**
 * [v9.35.1] 「不再显示」推荐任务说明按钮：隐藏双 tab 说明按钮并记忆
 */
function disableRecommendInfoButton() {
    localStorage.setItem('recommendInfoHidden', 'true');
    const btn1 = document.getElementById('recommendInfoBtnEarn');
    const btn2 = document.getElementById('recommendInfoBtnSpend');
    if (btn1) btn1.style.display = 'none';
    if (btn2) btn2.style.display = 'none';
    hideRecommendInfoModal();
}

/**
 * [v9.24.0] 将 breakdown 数据填充到弹窗 HTML（3层架构：摘要 + 进度条 + 折叠详情）
 */
function _fillScoreBreakdownModal(bd) {
    // L1: 顶部摘要（任务名 + 推荐分）
    const titleEl = document.getElementById('scoreBreakdownTaskName');
    if (titleEl) titleEl.textContent = bd.taskName || '(未命名)';
    const scoreEl = document.getElementById('scoreBreakdownFinalScore');
    if (scoreEl) scoreEl.textContent = bd.finalScore.toFixed(1);

    // L1: 一句话主导项
    const reasonEl = document.getElementById('scoreBreakdownReason');
    if (reasonEl) {
        const c = bd.contribution || {};
        const w = bd.weights || {};
        const wMap = [
            { key: 'w1', name: '时段匹配', emoji: '🕐', value: c.w1 || 0 },
            { key: 'w2', name: '习惯保护', emoji: '🎯', value: c.w2 || 0 },
            { key: 'w3', name: '最近使用', emoji: '🔄', value: c.w3 || 0 },
            { key: 'w4', name: '提醒命中', emoji: '🔔', value: c.w4 || 0 }
        ];
        const positive = wMap.filter(x => x.value > 0).sort((a, b) => b.value - a.value);
        const negative = wMap.filter(x => x.value < 0).sort((a, b) => a.value - b.value);
        const parts = [];
        if (positive.length > 0) {
            const top = positive[0];
            parts.push(`<strong>${top.emoji} ${top.name}</strong>是主要加分项`);
        }
        if (negative.length > 0) {
            const worst = negative[0];
            parts.push(`<strong>${worst.emoji} ${worst.name}</strong>略有扣分`);
        }
        reasonEl.innerHTML = parts.length > 0 ? parts.join('，') : '各维度均无明显贡献';
    }

    // L2: 4 个 W 进度条
    const barsEl = document.getElementById('scoreBreakdownBars');
    if (barsEl) {
        const n = bd.normalized || {};
        const bars = [
            { key: 'w1', name: '时段匹配', emoji: '🕐', value: n.w1 || 0 },
            { key: 'w2', name: '习惯保护', emoji: '🎯', value: n.w2 || 0 },
            { key: 'w3', name: '最近使用', emoji: '🔄', value: n.w3 || 0 },
            { key: 'w4', name: '提醒命中', emoji: '🔔', value: n.w4 || 0 }
        ];
        barsEl.innerHTML = bars.map(b => {
            const v = b.value;
            const isNeg = v < 0;
            const isZero = Math.abs(v) < 0.05;
            const pct = isZero ? 0 : Math.min(1, Math.abs(v)) * 50;
            const valueRaw = (v * 2).toFixed(1);
            const valueClass = isNeg ? 'neg' : (isZero ? 'weak' : '');
            const fillClass = isNeg ? 'neg' : 'pos';
            return `
                <div class="bd-bar">
                    <span class="bd-bar-emoji">${b.emoji}</span>
                    <span class="bd-bar-label">${b.name}</span>
                    <div class="bd-bar-track">
                        <div class="bd-bar-fill ${fillClass}" style="width: ${pct}%"></div>
                    </div>
                    <span class="bd-bar-value ${valueClass}">${isZero ? '0.0' : (isNeg ? valueRaw : '+' + valueRaw)}</span>
                </div>
            `;
        }).join('');
    }

    // L3: 折叠详情（保留原有详细计算）
    const weightsEl = document.getElementById('scoreBreakdownWeights');
    if (weightsEl) {
        const w = bd.weights || {};
        weightsEl.innerHTML = `
            <div class="score-weight-row"><span class="score-weight-label">W1 时段匹配</span><span class="score-weight-value">${(w.w1 * 100).toFixed(0)}%</span></div>
            <div class="score-weight-row"><span class="score-weight-label">W2 习惯保护</span><span class="score-weight-value">${(w.w2 * 100).toFixed(0)}%</span></div>
            <div class="score-weight-row"><span class="score-weight-label">W3 最近使用</span><span class="score-weight-value">${(w.w3 * 100).toFixed(0)}%</span></div>
            <div class="score-weight-row"><span class="score-weight-label">W4 提醒命中</span><span class="score-weight-value">${(w.w4 * 100).toFixed(0)}%</span></div>
        `;
    }

    // W1 明细
    const w1Body = document.getElementById('scoreBreakdownW1Body');
    if (w1Body) {
        const d = bd.details.w1 || {};
        if (d.total !== undefined && d.total > 0) {
            w1Body.innerHTML = `
                <div class="score-detail-row"><span>丰度 abundance (${d.total}次)</span><span>${d.abundance.toFixed(3)}</span></div>
                <div class="score-detail-row"><span>活跃天数 (${d.activeDays}/30)</span><span>${d.activeDayRatio.toFixed(3)}</span></div>
                <div class="score-detail-row"><span>规律性 regularity (CV衍生)</span><span>${d.regularity.toFixed(3)}</span></div>
                <div class="score-detail-row"><span>时段匹配 time_slot_match</span><span>${d.timeSlotMatch.toFixed(3)}</span></div>
                <div class="score-detail-sub">σ=2 桶（1小时）高斯叠加，当前 ${pad2(d.currentHour)}:${pad2(d.currentMinute)}</div>
                <div class="score-detail-row score-detail-final"><span>W1 = ∜(四个子分量)</span><span>${Math.pow(d.abundance * d.activeDayRatio * d.regularity * d.timeSlotMatch, 0.25).toFixed(3)}</span></div>
            `;
        } else {
            w1Body.innerHTML = `<div class="score-detail-sub">无数数据：tsm=0（无偏移），其他三维度 0.1，W1 = 0</div>`;
        }
    }

    // W2 明细
    const w2Body = document.getElementById('scoreBreakdownW2Body');
    if (w2Body) {
        const d = bd.details.w2;
        if (d) {
            const periodText = d.period === 'daily' ? '日' : d.period === 'weekly' ? '周' : d.period === 'monthly' ? '月' : d.period;
            w2Body.innerHTML = `
                <div class="score-detail-row"><span>重要性 (streak=${d.streak})</span><span>${d.importance.toFixed(3)}</span></div>
                <div class="score-detail-row"><span>周期紧迫度 (${periodText}, p=${d.progressRatio.toFixed(2)})</span><span>${d.cycleUrgency.toFixed(3)}</span></div>
                <div class="score-detail-row"><span>目标引力 (${d.currentCount}/${d.target})</span><span>${d.targetPull.toFixed(3)}</span></div>
                <div class="score-detail-row score-detail-final"><span>W2 原始</span><span>${Math.cbrt(d.importance * d.cycleUrgency * d.targetPull).toFixed(3)}</span></div>
                <div class="score-detail-sub">W2 = ∛(importance × cycleUrgency × targetPull) = ∛(${d.importance.toFixed(3)} × ${d.cycleUrgency.toFixed(3)} × ${d.targetPull.toFixed(3)})</div>
            `;
        } else {
            w2Body.innerHTML = `<div class="score-detail-sub">非习惯任务，或今日已达标，或无紧迫需求</div>`;
        }
    }

    // W3 明细
    const w3Body = document.getElementById('scoreBreakdownW3Body');
    if (w3Body) {
        const d = bd.details.w3 || {};
        if (d.todayCount !== undefined && d.roundedAverage !== undefined) {
            const fitScore = d.fitScore !== undefined ? d.fitScore : 1.0;
            const recencyScore = d.recencyScore !== undefined ? d.recencyScore : 0;
            const elapsedHours = d.elapsedHours !== undefined ? d.elapsedHours.toFixed(1) : '—';
            let stateText = '完美拟合';
            if (d.todayCount < d.roundedAverage) stateText = '未做';
            else if (d.todayCount > d.roundedAverage) stateText = '超额';
            w3Body.innerHTML = `
                <div class="score-detail-row"><span>状态 (今日 vs 均线)</span><span>${stateText} (${d.todayCount} vs ${d.roundedAverage})</span></div>
                <div class="score-detail-row"><span>实际均线</span><span>${d.average.toFixed(2)} (四舍五入: ${d.roundedAverage})</span></div>
                <div class="score-detail-row"><span>拟合引力 fitScore</span><span>${fitScore.toFixed(3)}</span></div>
                <div class="score-detail-row"><span>新近性 recencyScore</span><span>${recencyScore.toFixed(3)}</span></div>
                <div class="score-detail-sub">最近完成距今 ${elapsedHours} 小时（24h 内线性衰减 2→0）</div>
                <div class="score-detail-row score-detail-final"><span>W3 = √(fitScore × recencyScore)</span><span>${d.finalScore.toFixed(3)}</span></div>
            `;
        } else {
            w3Body.innerHTML = `<div class="score-detail-sub">无历史数据（观察天数=0）</div>`;
        }
    }

    // W4 明细
    const w4Body = document.getElementById('scoreBreakdownW4Body');
    if (w4Body) {
        const d = bd.details.w4;
        if (d && d.time) {
            w4Body.innerHTML = `
                <div class="score-detail-row"><span>提醒时间</span><span>${escapeHtml(d.time)}</span></div>
                <div class="score-detail-row score-detail-final"><span>W4 原始 (双曲线)</span><span>${d.finalScore.toFixed(3)}</span></div>
                <div class="score-detail-sub">双曲线：w4 = 2 - 4|x|/(|x| + 90)；峰值 2.0 在提醒时，±30min 数值为 1，±90min 为 0</div>
            `;
        } else {
            w4Body.innerHTML = `<div class="score-detail-sub">该任务未设置提醒</div>`;
        }
    }

    // 加权求和
    const contribEl = document.getElementById('scoreBreakdownContribution');
    if (contribEl) {
        const c = bd.contribution || {};
        const n = bd.normalized || {};
        contribEl.innerHTML = `
            <div class="score-detail-row"><span>W1 归一化 × w1</span><span>${n.w1.toFixed(3)} × ${(bd.weights.w1 * 100).toFixed(0)}% = ${c.w1.toFixed(3)}</span></div>
            <div class="score-detail-row"><span>W2 归一化 × w2</span><span>${n.w2.toFixed(3)} × ${(bd.weights.w2 * 100).toFixed(0)}% = ${c.w2.toFixed(3)}</span></div>
            <div class="score-detail-row"><span>W3 归一化 × w3</span><span>${n.w3.toFixed(3)} × ${(bd.weights.w3 * 100).toFixed(0)}% = ${c.w3.toFixed(3)}</span></div>
            <div class="score-detail-row"><span>W4 归一化 × w4</span><span>${n.w4.toFixed(3)} × ${(bd.weights.w4 * 100).toFixed(0)}% = ${c.w4.toFixed(3)}</span></div>
            <div class="score-detail-row score-detail-grand"><span>finalScore = 8 × Σ</span><span><strong>${bd.finalScore.toFixed(1)}</strong></span></div>
        `;
    }
}



function pad2(n) { return String(n).padStart(2, '0'); }

/**
 * 切换"最近任务"与"推荐任务"模式
 * [v9.15.1] 增加持久化：localStorage 立即写入（下次启动即生效），云端 profile 去抖同步
 */
function toggleRecommendMode(type) {
    if (type !== 'earn' && type !== 'spend') return;
    recommendMode[type] = recommendMode[type] === 'recommend' ? 'recent' : 'recommend';
    // [v9.15.1] 立即持久化：localStorage + 云端去抖
    _persistRecommendMode();
    _syncRecommendModeToCloud();
    _updateRecommendToggleUI(type);
    if (recommendMode[type] === 'recommend') {
        // [v9.39.0] renderRecommendedTasks 内部会 recomputeRecommendations（每次全量重建特征），无需额外失效标记
        renderRecommendedTasks();
    } else {
        // 切回最近任务：调用原生 sortByLastUsed 逻辑
        _renderRecentTasksByType(type);
    }
}

/**
 * 仅渲染指定 tab 的"最近任务"（不依赖 updateRecentTasks 双 tab 同时渲染）
 */
function _renderRecentTasksByType(type) {
    const isEarn = type === 'earn';
    const taskList = (isEarn
        ? tasks.filter(t => ['reward', 'continuous'].includes(t.type))
        : tasks.filter(t => ['instant_redeem', 'continuous_redeem'].includes(t.type))
    );
    const running = taskList.filter(t => runningTasks.has(t.id));
    const notRunning = taskList.filter(t => !runningTasks.has(t.id));
    running.sort((a, b) => {
        const aStart = (runningTasks.get(a.id)?.startTime) || 0;
        const bStart = (runningTasks.get(b.id)?.startTime) || 0;
        return aStart - bStart;
    });
    const sorted = [...notRunning].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    // [v9.18.2] 不再按任务数截取；按 region 数截取由 renderTaskList 统一处理
    const containerId = isEarn ? 'recentEarnTasks' : 'recentSpendTasks';

    // 隐藏空状态卡
    const empty = document.getElementById(isEarn ? 'recommendEarnEmpty' : 'recommendSpendEmpty');
    if (empty) empty.style.display = 'none';
    renderTaskList(containerId, [...running, ...sorted], { miniForNotRunning: shouldMiniForRecent() });
}

/**
 * 同步切换按钮 + section-title 的视觉状态
 * [v9.35.1] 新增：切换 .is-recent-mode 控制「查看」按钮的显示/隐藏；切回最近任务时自动退出权重查看模式
 */
function _updateRecommendToggleUI(type) {
    const isRecommend = recommendMode[type] === 'recommend';
    const btn = document.getElementById(type === 'earn' ? 'recommendToggleEarn' : 'recommendToggleSpend');
    const title = document.getElementById(type === 'earn' ? 'recentEarnTitle' : 'recentSpendTitle');
    if (btn) {
        btn.classList.toggle('recommend-active', isRecommend);
        btn.title = isRecommend ? '切换为最近任务' : '切换为推荐任务';
    }
    if (title) {
        title.textContent = isRecommend ? '推荐任务' : '最近任务';
    }
    // [v9.35.1] 在 section-title-group 上切换 .is-recent-mode，
    // 由 CSS 控制「查看」按钮在最近任务模式下隐藏
    const earnGroup = document.querySelector('#earnTab .section-title-group');
    if (earnGroup) {
        // earn tab 的推荐/最近模式以 recommendMode.earn 为准（双 tab 互相独立）
        const earnIsRecent = recommendMode['earn'] !== 'recommend';
        earnGroup.classList.toggle('is-recent-mode', earnIsRecent);
    }
    const spendGroup = document.querySelector('#spendTab .section-title-group');
    if (spendGroup) {
        const spendIsRecent = recommendMode['spend'] !== 'recommend';
        spendGroup.classList.toggle('is-recent-mode', spendIsRecent);
    }
    // [v9.35.1] 切回最近任务时，如果处于权重查看模式则自动退出，避免按钮形态残留
    if (type === 'earn' && !isRecommend && isRecommendWeightView) {
        isRecommendWeightView = false;
        const wvBtn = document.getElementById('recommendWeightViewToggle');
        if (wvBtn) {
            wvBtn.classList.remove('active');
            wvBtn.textContent = '查看明细';
        }
    }
}

/**
 * 初始化推荐功能 UI（切换按钮初始态 + 兜底定时器）
 */
function initRecommendUI() {
    // 切换按钮初始态（默认 recent）
    _updateRecommendToggleUI('earn');
    _updateRecommendToggleUI('spend');

    // 启动兜底定时器：每 60 分钟
    if (_recommendTimerHandle) clearInterval(_recommendTimerHandle);
    _recommendTimerHandle = setInterval(() => {
        if (recommendMode.earn === 'recommend' || recommendMode.spend === 'recommend') {
            recomputeRecommendations();
            // 仅重渲当前激活的推荐 tab（避免无意义渲染）
            const activeTab = getActiveTab();
            if (activeTab === 'earn' && recommendMode.earn === 'recommend') renderRecommendedTasks();
            if (activeTab === 'spend' && recommendMode.spend === 'recommend') renderRecommendedTasks();
        }
    }, 60 * 60 * 1000);

    // visibilitychange：从后台切回前台时刷新
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            if (recommendMode.earn === 'recommend' || recommendMode.spend === 'recommend') {
                recomputeRecommendations();
                if (recommendMode.earn === 'recommend') renderRecommendedTasks();
                if (recommendMode.spend === 'recommend') renderRecommendedTasks();
            }
        }
    });
}

function updateCategoryTasks() {
    if (isTaskDragging) return; // 拖动中不更新
    // [v9.31.0] 清理已被删除任务的「长按升格」状态（category 作用域）
    if (PINNED_MINI_CARDS.category.size > 0) {
        const taskIds = new Set(tasks.map(t => t.id));
        PINNED_MINI_CARDS.category.forEach(id => { if (!taskIds.has(id)) _unpinMiniCard(id, false, 'category'); });
    }
    const earnTasks = tasks.filter(t => ['reward', 'continuous'].includes(t.type));
    const spendTasks = tasks.filter(t => ['instant_redeem', 'continuous_redeem'].includes(t.type));
    renderCategoryTasks('categoryEarnTasks', groupTasksByCategory(earnTasks));
    renderCategoryTasks('categorySpendTasks', groupTasksByCategory(spendTasks));
    // 绑定任务卡片拖动事件
    setTimeout(bindTaskCardDragEvents, 0);
}
function groupTasksByCategory(taskList) { return taskList.reduce((acc, task) => { (acc[task.category] = acc[task.category] || []).push(task); return acc; }, {}); }
// [v9.38.2] 已删除已弃用的 CATEGORY_TASK_LIMIT（v9.18.2 起不再被任何代码读取，全库 0 引用）
// [v9.18.0] 迷你卡片开关：最近/推荐任务使用迷你卡片
// [v9.31.0] 重构为 4 档模式：'off'(关闭) / 'recent'(最近) / 'category'(分类) / 'all'(全部)
//   - 辅助函数：shouldMiniForRecent() / shouldMiniForCategory() 封装作用域判断
// [v9.38.2] 已删除"旧 localStorage.miniCardEnabled → 'recent'"的一次性迁移
let MINI_CARD_MODE = (function() {
    const stored = localStorage.getItem('miniCardMode');
    return (stored && ['off', 'recent', 'category', 'all'].includes(stored)) ? stored : 'off';
})();
function shouldMiniForRecent() { return MINI_CARD_MODE === 'recent' || MINI_CARD_MODE === 'all'; }
function shouldMiniForCategory() { return MINI_CARD_MODE === 'category' || MINI_CARD_MODE === 'all'; }
// [v9.20.4] 长按迷你卡升格：会话级状态，10 秒自动退回，不云端同步
//   - PINNED_MINI_CARDS：当前处于「长按升格」状态的任务 ID 集合
//   - PINNED_MINI_TIMERS：每个任务的 setTimeout 句柄，用于到期退回或手动 clear
//   - PINNED_MINI_PRESS_HANDLES：长按手势的 375ms 触发计时器（按下时存，松手/离开时清）
const PINNED_MINI_DURATION_MS = 10 * 1000;         // 10 秒
const PINNED_MINI_LONGPRESS_MS = 375;              // 长按阈值（较 500ms 缩短 25%）
const PINNED_MINI_VIBRATE_MS = 30;                 // 触发瞬间震动反馈
// [v9.31.0] 升格状态按作用域隔离：recent（最近任务）和 category（分类任务）独立
//   避免长按一处升格导致另一处同 ID 卡片跟着升格
let PINNED_MINI_CARDS = { recent: new Set(), category: new Set() };
let PINNED_MINI_TIMERS = { recent: new Map(), category: new Map() };
let PINNED_MINI_PRESS_HANDLES = { recent: new Map(), category: new Map() };
// [v9.31.0] _pinMiniCard/_unpinMiniCard 接受 scope 参数（'recent' 或 'category'）
function _pinMiniCard(taskId, scope) {
    if (!scope) scope = 'recent';
    if (PINNED_MINI_CARDS[scope].has(taskId)) return;
    PINNED_MINI_CARDS[scope].add(taskId);
    const handle = setTimeout(() => _unpinMiniCard(taskId, true, scope), PINNED_MINI_DURATION_MS);
    PINNED_MINI_TIMERS[scope].set(taskId, handle);
}
function _unpinMiniCard(taskId, silent = false, scope) {
    if (!scope) scope = 'recent';
    if (!PINNED_MINI_CARDS[scope].has(taskId)) return;
    PINNED_MINI_CARDS[scope].delete(taskId);
    const handle = PINNED_MINI_TIMERS[scope].get(taskId);
    if (handle) { clearTimeout(handle); PINNED_MINI_TIMERS[scope].delete(taskId); }
    // [v9.20.4] 到期退回时静默重渲染；非静默调用方（如关总开关）由调用方决定是否刷新
    // [v9.31.0] 分类任务区：直接在当前 grid 上调用降格动画（不走 updateCategoryTasks）
    if (silent) {
        if (scope === 'category') {
            // 通过 taskId 搜索 DOM 定位目标 grid
            const _cardEls = document.querySelectorAll(`.task-card[data-task-id="${taskId}"]`);
            let _targetGrid = null, _targetWrapper = null;
            _cardEls.forEach(c => {
                const g = c.closest('.category-tasks-grid');
                if (g) { _targetGrid = g; _targetWrapper = c.closest('.category-tasks'); }
            });
            const ctx = _getCategoryGridRenderContext(_targetGrid, _targetWrapper);
            if (ctx) {
                const newSig = _computeRecentRenderSig(ctx.visibleTasks, ctx.renderOptions);
                _animateTaskDemotion(ctx.grid, ctx._gridKey, taskId, ctx.visibleTasks, ctx.renderOptions, newSig);
            } else if (typeof updateCategoryTasks === 'function') updateCategoryTasks();
        } else {
            if (typeof updateRecentTasks === 'function') updateRecentTasks();
        }
    }
}
// [v9.31.0] 清空所有作用域的升格状态（关总开关时调用）
function _clearAllPinnedMiniCards() {
    Object.keys(PINNED_MINI_TIMERS).forEach(scope => {
        PINNED_MINI_TIMERS[scope].forEach(h => clearTimeout(h));
        PINNED_MINI_TIMERS[scope].clear();
    });
    Object.keys(PINNED_MINI_PRESS_HANDLES).forEach(scope => {
        PINNED_MINI_PRESS_HANDLES[scope].forEach(h => clearTimeout(h));
        PINNED_MINI_PRESS_HANDLES[scope].clear();
    });
    Object.keys(PINNED_MINI_CARDS).forEach(scope => {
        PINNED_MINI_CARDS[scope].clear();
    });
}
// [v9.31.0] 辅助函数：从 DOM 读取分类 grid 的渲染上下文（visibleTasks + renderOptions + gridKey）
//   升格/降格动画直接调用时使用，避免 renderCategoryTasks 重建 DOM 导致动画失效
function _getCategoryGridRenderContext(grid, categoryWrapper) {
    if (!grid || !categoryWrapper) return null;
    const category = categoryWrapper.dataset.category;
    const container = categoryWrapper.parentElement;
    if (!container || !container.id) return null;
    const _gridKey = `cat-${container.id}-${category}`;
    let categoryTasks = [];
    try { categoryTasks = JSON.parse(categoryWrapper.dataset.tasksJson || '[]'); } catch (e) { categoryTasks = []; }
    const realCols = _getGridColumnCount(grid);
    const rowSetting = parseInt(categoryWrapper.dataset.rowSetting) || RECENT_TASK_ROWS;
    const isTaskExpanded = categoryWrapper.dataset.expanded === 'true';
    const totalCount = categoryTasks.length;
    const totalSlots = rowSetting * realCols;
    const shouldFold = totalCount > totalSlots && !isTaskExpanded;
    const visibleTasks = shouldFold ? categoryTasks.slice(0, totalSlots) : categoryTasks;
    const hiddenCount = totalCount - totalSlots;
    const renderOptions = {
        isLastVisible: shouldFold,
        hiddenCount: hiddenCount,
        isExpanded: isTaskExpanded,
        category: category,
        miniForNotRunning: shouldMiniForCategory(),
        pinScope: 'category'
    };
    return { grid, _gridKey, visibleTasks, renderOptions, category };
}
// [v9.20.4] 全局长按手势：pointerdown 起 375ms 计时器，到时震动 + 锁定卡片
// [v9.31.0] 通过 DOM 上下文判断 scope（最近任务/分类任务），按作用域独立升格
window.__pinMiniStart = function(taskId, event) {
    // [v9.31.0] 任何启用迷你卡片的档位都允许长按升格（recent/category/all）
    if (MINI_CARD_MODE === 'off') return;
    if (event) { event.preventDefault(); event.stopPropagation(); }
    // [v9.31.0] 判断 scope：目标卡片是否在分类任务 grid 内
    const card = event && event.target && event.target.closest ? event.target.closest('.task-card') : null;
    const _grid = card ? card.closest('.category-tasks-grid') : null;
    const _catWrapper = card ? card.closest('.category-tasks') : null;
    const scope = _grid ? 'category' : 'recent';
    if (PINNED_MINI_CARDS[scope].has(taskId)) return;       // 已锁定的不重复触发
    if (PINNED_MINI_PRESS_HANDLES[scope].has(taskId)) return;
    const handle = setTimeout(() => {
        PINNED_MINI_PRESS_HANDLES[scope].delete(taskId);
        if (navigator.vibrate) {
            try { navigator.vibrate(PINNED_MINI_VIBRATE_MS); } catch (e) {}
        }
        _pinMiniCard(taskId, scope);
        // [v9.31.0] 分类任务区：直接在当前 grid 上调用升格动画（不走 updateCategoryTasks，
        //   因为 renderCategoryTasks 会重建 DOM 导致 _findCardEl 找不到迷你卡）
        if (scope === 'category' && _grid && _catWrapper) {
            const ctx = _getCategoryGridRenderContext(_grid, _catWrapper);
            if (ctx) {
                const newSig = _computeRecentRenderSig(ctx.visibleTasks, ctx.renderOptions);
                _animateTaskPromotion(ctx.grid, ctx._gridKey, taskId, ctx.visibleTasks, ctx.renderOptions, newSig);
            } else if (typeof updateCategoryTasks === 'function') updateCategoryTasks();
        } else if (scope === 'category') {
            if (typeof updateCategoryTasks === 'function') updateCategoryTasks();
        } else {
            if (typeof updateRecentTasks === 'function') updateRecentTasks();
        }
    }, PINNED_MINI_LONGPRESS_MS);
    PINNED_MINI_PRESS_HANDLES[scope].set(taskId, handle);
};
window.__pinMiniCancel = function(taskId) {
    // [v9.31.0] 清除两个 scope 的手势计时器（松手时无法精确判断 scope，两处都清）
    Object.keys(PINNED_MINI_PRESS_HANDLES).forEach(scope => {
        const handle = PINNED_MINI_PRESS_HANDLES[scope].get(taskId);
        if (handle) { clearTimeout(handle); PINNED_MINI_PRESS_HANDLES[scope].delete(taskId); }
    });
};
// [v9.18.0] 最近任务行数：取代旧 RECENT_TASK_LIMIT，按"行数"控制最近/推荐任务显示量
//   旧值迁移：recentTaskLimit(2/4/6/8) → recentTaskRows(1/2/3/4)，旧值除以2向上取整
let RECENT_TASK_ROWS = (() => {
    const newKey = localStorage.getItem('recentTaskRows');
    if (newKey) return parseInt(newKey) || 2;
    // 旧 key 迁移
    const oldKey = localStorage.getItem('recentTaskLimit');
    if (oldKey) {
        const oldVal = parseInt(oldKey) || 4;
        const migrated = Math.max(1, Math.round(oldVal / 2));
        localStorage.setItem('recentTaskRows', String(migrated));
        return migrated;
    }
    return 2; // 默认 2 行
})();
// [v9.29.5-fix] 获取 grid 容器实际列数（用容器宽度反推，不再读 computed gridTemplateColumns）
// 用于"行数控制"：显示卡片数 = 行数 × 列数
// 根因：卡片带内联 gridColumnStart（升格/布局显式定位）时，横→竖屏切换后旧内联位置会撑出隐式列，
// getComputedStyle 仍报横屏列数 → 截取容量按错误列数放大 → 竖屏行数膨胀。
// 列数由 CSS repeat(auto-fit, minmax(min(100%,152px),1fr)) 决定，是容器宽度的纯函数，宽度反推永远正确。
function _getGridColumnCount(container) {
    if (!container) return 1;
    let width = container.clientWidth;
    // [v9.29.5-fix] 容器不可见时（非激活页 display:none，clientWidth=0）不能返回 1 列：
    // 否则隐藏期间渲染的网格会把单列布局烤进内联样式，切页后先单列、几秒后才恢复。
    // 兜底1：同类可见网格的宽度（获得/消费两页网格等宽，分类网格同理）；
    // 兜底2：视口宽度减页面左右内边距估算（首帧无可见同类时）。
    if (width <= 0) {
        const cls = container.classList.contains('recent-tasks-grid') ? 'recent-tasks-grid'
            : (container.classList.contains('category-tasks-grid') ? 'category-tasks-grid' : null);
        if (cls) {
            const siblings = document.querySelectorAll('.' + cls);
            for (const el of siblings) {
                if (el !== container && el.clientWidth > 0) { width = el.clientWidth; break; }
            }
        }
        if (width <= 0) width = Math.max(0, (window.innerWidth || 0) - 32);
    }
    if (width <= 0) return 1;
    const minColWidth = 152; // 与 CSS minmax(min(100%, 152px), 1fr) 一致
    // gap 读容器真实值（最近任务 grid 8px；分类 grid var(--space-md)/媒体查询 12px）
    let gap = 16;
    try {
        const g = parseFloat(getComputedStyle(container).columnGap);
        if (!isNaN(g) && g >= 0) gap = g;
    } catch (e) {}
    return Math.max(1, Math.floor((width + gap) / (minColWidth + gap)));
}

// [v9.18.2] 根据行数和列数计算 region 数（= 显示的 cell 数）
// 1 region = 1 标准卡 或 3 迷你卡
// 这就是"行数控制"的唯一单位，不再有"任务数"概念
function _getRecentTaskDisplayCount(container) {
    const cols = _getGridColumnCount(container);
    return RECENT_TASK_ROWS * cols;
}

// [v9.29.5] 覆盖模式截取（唯一截取入口，取代旧「按3张分组的 region 预算」）：
// 覆盖模式下卡片按 index 自然占位，网格高度仅由列表长度决定（ceil(L/cols) 子行）；
// 升格/运行卡只是原地 span3 覆盖同列邻居，不改变列表占位。因此：
//   - 迷你模式：每张卡恒占 1 槽位，容量 = regionLimit×3 子行槽位（1 region = 3 迷你卡）；
//   - 标准模式：每张卡 = 1 region；
// 关键性质：长按升格不改变任何卡片的取舍 → 升格零消失；无“零头不计容量”→ 无多余独占行。
function _truncateTasksByRegions(tasks, regionLimit, miniForNotRunning) {
    if (regionLimit <= 0 || tasks.length === 0) return [];
    const cap = miniForNotRunning ? regionLimit * 3 : regionLimit;
    return tasks.slice(0, cap);
}

// [v9.18.2] 把运行中迷你卡（.running-in-grid）从 grid flow 拽出，绝对定位到原位
// [v9.29.4] 最近任务区已扁平化：运行卡通过 grid-row:span 3 直接在 grid 中占位，无需跳出。
// 分类任务区保留旧逻辑以防回退/兼容。
function _liftRunningCardsInGrid(grid) {
    if (!grid) return;
    // [v9.29.4] 最近任务 grid：扁平化布局，运行卡 span 3 子行直接在 grid 中占位——no-op
    // [v9.31.0] 分类任务迷你模式同走扁平化布局（CSS 已加 span 3 规则），跳过旧逻辑
    if (grid.classList.contains('recent-tasks-grid')) return;
    if (grid.classList.contains('category-mini-mode')) return;

    // 分类任务 grid：保留旧逻辑（运行卡 absolute 跳出 grid 防止拉高兄弟）
    const cols = _getGridColumnCount(grid);
    const children = Array.from(grid.children);
    const runningCards = children
        .filter(el => el.classList.contains('running-in-grid'))
        .map(el => ({ el, idx: parseInt(el.dataset.gridIndex || '0', 10) }))
        .sort((a, b) => a.idx - b.idx);
    if (runningCards.length === 0) return;

    const miniSibling = children.find(el => el.classList.contains('task-card-mini') && !el.classList.contains('running-in-grid'));
    const rowHeight = miniSibling ? miniSibling.getBoundingClientRect().height : 36;
    const gridStyle = getComputedStyle(grid);
    const colGap = parseFloat(gridStyle.columnGap) || parseFloat(gridStyle.gap) || 12;
    const rowGap = parseFloat(gridStyle.rowGap) || colGap;
    const gridRect = grid.getBoundingClientRect();

    runningCards.forEach(({ el, idx }) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const cardWidth = (gridRect.width - (cols - 1) * colGap) / cols;
        const top = row * (rowHeight + rowGap);
        const left = col * (cardWidth + colGap);
        el.style.top = top + 'px';
        el.style.left = left + 'px';
        el.style.width = cardWidth + 'px';
    });
}

// [v9.29.5] 覆盖模式布局（取代旧「挤出+连锁补位」）：
// 1. 普通迷你卡全部停留在自然位置（按 index 推导 row/col）——零位移、不连锁补位；
// 2. span3 卡（长按升格/运行中）以自然位置按边界规则原地拓展（首行只向下/末行只向上/中间行居中），列不变；
// 3. 被 span3 覆盖的迷你卡进入 covered 集合，由调用方 display:none 静默隐藏（不从 DOM 移除，退回后自动恢复）；
// 4. 无挤出：网格总行数 = ceil(len/cols) 恒定不变，末端卡片永不消失，页面内容不随升格抖动。
// [v9.31.0] 新增 pinScope 参数（'recent'/'category'），按作用域查升格状态
function _computeGridLayout(taskList, cols, miniMode, pinScope) {
    const result = { positions: new Map(), covered: new Set(), evicted: new Set() };
    if (!taskList || taskList.length === 0 || cols <= 0) return result;
    const totalRows = Math.ceil(taskList.length / cols);
    // span3 卡占位信息（拓展规则同旧版：以自身迷你行为中心的 3 子行）
    const span3Map = new Map();
    const span3Cells = new Set();
    const _scope = pinScope || 'recent';
    taskList.forEach((task, i) => {
        const isPinned = miniMode && PINNED_MINI_CARDS[_scope].has(task.id);
        const isRunning = typeof runningTasks !== 'undefined' && runningTasks.has(task.id);
        if (!isPinned && !isRunning) return;
        const origCol = i % cols;
        const origRow = Math.floor(i / cols);
        let startRow;
        if (origRow === 0) startRow = 0;
        else if (origRow >= totalRows - 1) startRow = Math.max(0, origRow - 2);
        else startRow = origRow - 1;
        span3Map.set(task.id, { startRow, col: origCol });
        for (let dr = 0; dr < 3; dr++) {
            const r = startRow + dr;
            if (r < totalRows) span3Cells.add(r * cols + origCol);
        }
    });
    // 普通卡：自然位置（零位移）；落入 span3 占用格子 → covered（静默隐藏）
    taskList.forEach((task, i) => {
        if (span3Map.has(task.id)) return;
        const row = Math.floor(i / cols);
        const col = i % cols;
        if (span3Cells.has(row * cols + col)) { result.covered.add(task.id); return; }
        result.positions.set(task.id, { row, col, rowSpan: 1 });
    });
    // span3 卡位置
    for (const [id, info] of span3Map) {
        result.positions.set(id, { row: info.startRow, col: info.col, rowSpan: 3 });
    }
    return result;
}

// [v9.29.5] 兼容旧接口：覆盖模式下不再有「挤出」，恒返回空集合
function _computePinnedEviction(taskList, cols, miniMode) {
    return new Set();
}

// [v9.29.5] 应用布局到 DOM（覆盖模式：普通卡自然位，被覆盖卡 display:none）
function _applyExplicitGridLayout(container, taskList, options) {
    // [v9.31.0] 分类任务迷你模式（category-mini-mode）也走显式布局，与最近任务区一致
    if (!container) return;
    const _isRecentGrid = container.classList.contains('recent-tasks-grid');
    const _isCategoryMini = container.classList.contains('category-mini-mode');
    if (!_isRecentGrid && !_isCategoryMini) return;
    const miniMode = !!(options && options.miniForNotRunning);
    // [v9.29.5-fix] 标准卡模式（迷你开关关闭）：全部卡片靠 CSS grid-row:span 3 + 自然流排版，
    // 不需要显式定位；若写入 span 1 内联样式会把标准卡压成 44px 子行（样式破坏的根因）。
    // 同时清除迷你模式可能残留的内联定位，确保切回标准模式后完全回归自然流。
    if (!miniMode) {
        container.querySelectorAll('.task-card').forEach(el => {
            el.style.gridRowStart = '';
            el.style.gridColumnStart = '';
            el.style.gridRowEnd = '';
            el.style.display = '';
        });
        return;
    }
    const cols = _getGridColumnCount(container);
    if (cols <= 0 || !taskList || taskList.length === 0) return;
    const layout = _computeGridLayout(taskList, cols, miniMode, options.pinScope);
    const cardMap = new Map();
    container.querySelectorAll('.task-card').forEach(el => cardMap.set(el.dataset.taskId, el));
    for (const [id, pos] of layout.positions) {
        const el = cardMap.get(id);
        if (!el) continue;
        el.style.display = '';
        el.style.gridRowStart = String(pos.row + 1);
        el.style.gridColumnStart = String(pos.col + 1);
        el.style.gridRowEnd = 'span ' + pos.rowSpan;
    }
    // 被覆盖卡静默隐藏（保留在 DOM，升格卡退回后下一次渲染自动恢复）
    layout.covered.forEach(id => {
        const el = cardMap.get(id);
        if (el) el.style.display = 'none';
    });
}

// [v9.18.0] 窗口尺寸变化时重新渲染最近/推荐任务（列数随宽度变化）
// [v9.18.2] 同步刷新分类任务列表，确保行数控制始终跟随实际列数填满
let _recentResizeTimer = null;
// [v9.29.5-fix] 宽高/列数变化触发的重渲染是“布局事件”而非“数据事件”：
// 保留 FLIP 补位（卡片安静滑到新位置）；但不播放碎裂（那是完成/删除语义），
// 也不触发升降格专属动画；因容量减少而消失的卡改用下滑淡出退场。
let _suppressResizeAnim = false;
window.addEventListener('resize', () => {
    if (_recentResizeTimer) clearTimeout(_recentResizeTimer);
    _recentResizeTimer = setTimeout(() => {
        _suppressResizeAnim = true;
        try {
            if (typeof updateRecentTasks === 'function') updateRecentTasks();
            if (typeof updateCategoryTasks === 'function') updateCategoryTasks();
        } finally {
            _suppressResizeAnim = false;
        }
    }, 200);
});

// [v8.2.0] 各分类独立任务显示数量限制（键：分类名，值：2/4/6/8 旧版"数量"）
// [v9.18.2] 改为「行数」语义（1/2/3/4）。启动时一次性迁移旧值：
//   - 旧值除以估算列数得到「行数」，并四舍五入到合法档位
//   - 若某分类的旧值 ≤ 4（旧版 2/4），直接映射为对应行数（无需除）
let categoryTaskLimits = {};
try {
    const raw = localStorage.getItem('tb_category_task_limits');
    if (raw) categoryTaskLimits = JSON.parse(raw);
    // [v9.18.2] 迁移：旧值 (2/4/6/8) → 新值 (1/2/3/4 行)
    //   估算列数：手机 2 列、平板 3 列；保守取 2 作为分母
    Object.keys(categoryTaskLimits).forEach(cat => {
        const oldVal = parseInt(categoryTaskLimits[cat]);
        if (isNaN(oldVal) || oldVal < 1) { delete categoryTaskLimits[cat]; return; }
        // 旧值 ≤4 直接映射；旧值 >4 除以估算列数得到行数
        let newRows = oldVal <= 4 ? oldVal : Math.max(1, Math.round(oldVal / 2));
        // 钳制到 1-4
        newRows = Math.min(4, Math.max(1, newRows));
        categoryTaskLimits[cat] = newRows;
    });
    localStorage.setItem('tb_category_task_limits', JSON.stringify(categoryTaskLimits));
} catch (e) {
    categoryTaskLimits = {};
}

// [v7.2.0] 分类排序功能
let categorySortCurrentType = null; // 'earn' 或 'spend'
let categorySortDragState = {
    item: null,
    srcIndex: -1,
    hoverIndex: -1,
    touchStartY: 0,
    touchStartX: 0,
    offsetY: 0,
    longPressTimer: null,
    isActive: false
};

function showCategorySortModal(type) {
    categorySortCurrentType = type;
    const modal = document.getElementById('categorySortModal');
    const title = document.getElementById('categorySortModalTitle');
    const list = document.getElementById('categorySortList');
    const hint = document.getElementById('categorySortHint');
    const content = modal?.querySelector('.bottom-sheet-content');
    
    // 重置上次关闭留下的样式
    if (content) {
        content.classList.remove('slide-close', 'dragging');
        content.style.transform = '';
        content.style.transition = '';
    }
    
    initBottomSheetDrag('categorySortModal', hideCategorySortModal);
    
    title.textContent = type === 'earn' ? '调整获得类分类顺序' : '调整消费类分类顺序';
    
    // [v9.14.2] 根据开关显示本地/云端模式提示
    if (hint) {
        const localOnly = !!(profileData && profileData.categoryOrderLocalOnly);
        hint.textContent = localOnly
            ? '本设备独立排序模式 · 不会同步到其他设备'
            : '云端统一排序模式 · 拖动后所有设备同步';
        hint.classList.toggle('local-mode', localOnly);
    }
    // [v9.14.2] 同步"本设备独立排序"开关的 UI 状态
    const localOnlyToggle = document.getElementById('categoryOrderLocalOnlyToggle');
    if (localOnlyToggle) {
        localOnlyToggle.checked = !!(profileData && profileData.categoryOrderLocalOnly);
    }
    
    // 获取当前类型的所有分类
    const taskList = tasks.filter(t => {
        const isEarn = ['reward', 'continuous'].includes(t.type);
        return type === 'earn' ? isEarn : !isEarn;
    });
    const tasksByCategory = groupTasksByCategory(taskList);
    const categories = Object.keys(tasksByCategory);
    
    // [v9.14.2] 按开关读取当前生效的排序（云端 or 本地）
    if (!profileData) profileData = {};
    if (!profileData.categoryOrderCloud) profileData.categoryOrderCloud = { earn: [], spend: [] };
    if (!profileData.categoryOrderLocal) {
        try {
            const savedLocal = localStorage.getItem('categoryOrderLocal');
            profileData.categoryOrderLocal = savedLocal ? JSON.parse(savedLocal) : { earn: [], spend: [] };
        } catch (e) {
            profileData.categoryOrderLocal = { earn: [], spend: [] };
        }
    }
    if (!profileData.categoryOrderCloud[type]) profileData.categoryOrderCloud[type] = [];
    if (!profileData.categoryOrderLocal[type]) profileData.categoryOrderLocal[type] = [];
    
    const sourceOrder = profileData.categoryOrderLocalOnly
        ? profileData.categoryOrderLocal[type]
        : profileData.categoryOrderCloud[type];
    
    // 按现有顺序排序，未在列表中的分类追加到末尾
    const sortedCategories = [];
    sourceOrder.forEach(cat => {
        if (categories.includes(cat)) sortedCategories.push(cat);
    });
    categories.forEach(cat => {
        if (!sortedCategories.includes(cat)) sortedCategories.push(cat);
    });
    
    // 渲染分类列表
    let html = '';
    sortedCategories.forEach((category, index) => {
        const color = categoryColors.get(category) || '#888';
        const count = tasksByCategory[category].length;
        html += `
            <div class="card-manager-item" draggable="true" data-index="${index}" data-category="${escapeHtml(category)}">
                <div class="card-manager-drag-handle">⠿</div>
                <span class="category-order-index">${index + 1}</span>
                <div class="category-select-color" style="background: ${color}; width: 14px; height: 14px; border-radius: 50%; flex-shrink: 0;"></div>
                <div class="card-manager-name">${escapeHtml(category)}</div>
                <span class="card-manager-count">(${count})</span>
            </div>
        `;
    });
    
    list.innerHTML = html;
    modal.classList.add('show');
    
    // 绑定拖动事件
    setTimeout(() => bindCategorySortDragEvents(), 0);
}

function hideCategorySortModal() {
    const modal = document.getElementById('categorySortModal');
    const content = modal?.querySelector('.bottom-sheet-content');
    modal?.classList.remove('show');
    if (content) {
        content.classList.remove('dragging');
    }
}

function bindCategorySortDragEvents() {
    const list = document.getElementById('categorySortList');
    if (!list) return;
    
    const items = list.querySelectorAll('.card-manager-item');
    items.forEach(item => {
        // HTML5 拖拽 API（网页端）
        item.addEventListener('dragstart', handleCategorySortDragStart);
        item.addEventListener('dragend', handleCategorySortDragEnd);
        item.addEventListener('dragover', handleCategorySortDragOver);
        item.addEventListener('drop', handleCategorySortDrop);
        item.addEventListener('dragleave', handleCategorySortDragLeave);
        // Touch 事件（移动端）
        item.addEventListener('touchstart', handleCategorySortTouchStart, { passive: false });
        item.addEventListener('touchmove', handleCategorySortTouchMove, { passive: false });
        item.addEventListener('touchend', handleCategorySortTouchEnd, { passive: true });
    });
}

// [v7.2.3] HTML5 拖拽 API 支持（网页端）
let categorySortDragSrcIndex = null;

function handleCategorySortDragStart(e) {
    const item = e.target.closest('.card-manager-item');
    if (!item) return;
    categorySortDragSrcIndex = parseInt(item.dataset.index);
    item.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
}

function handleCategorySortDragEnd(e) {
    const item = e.target.closest('.card-manager-item');
    if (item) item.classList.remove('dragging');
    document.querySelectorAll('#categorySortList .card-manager-item').forEach(it => {
        it.classList.remove('drag-over', 'shift-up', 'shift-down');
    });
}

function handleCategorySortDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const item = e.target.closest('.card-manager-item');
    if (item && parseInt(item.dataset.index) !== categorySortDragSrcIndex) {
        item.classList.add('drag-over');
    }
}

function handleCategorySortDragLeave(e) {
    const item = e.target.closest('.card-manager-item');
    if (item) item.classList.remove('drag-over');
}

function handleCategorySortDrop(e) {
    e.preventDefault();
    const targetItem = e.target.closest('.card-manager-item');
    if (!targetItem) return;
    const targetIndex = parseInt(targetItem.dataset.index);
    if (targetIndex === categorySortDragSrcIndex || categorySortDragSrcIndex === null) return;
    
    const list = document.getElementById('categorySortList');
    const items = Array.from(list.querySelectorAll('.card-manager-item'));
    const categories = items.map(it => it.dataset.category);
    
    // 移动分类
    const [movedCategory] = categories.splice(categorySortDragSrcIndex, 1);
    categories.splice(targetIndex, 0, movedCategory);
    
    // 保存新顺序
    if (!profileData) profileData = {};
    if (!profileData.categoryOrderCloud) profileData.categoryOrderCloud = { earn: [], spend: [] };
    if (!profileData.categoryOrderLocal) profileData.categoryOrderLocal = { earn: [], spend: [] };
    if (profileData.categoryOrderLocalOnly) {
        // [v9.14.2] 本地独立模式：只写本地，不写云端
        profileData.categoryOrderLocal[categorySortCurrentType] = categories;
        localStorage.setItem('categoryOrderLocal', JSON.stringify(profileData.categoryOrderLocal));
    } else {
        // [v9.14.2] 云端统一模式：写云端，本地保留一份用于离线
        profileData.categoryOrderCloud[categorySortCurrentType] = categories;
        DAL.saveProfile({ categoryOrderCloud: profileData.categoryOrderCloud }).catch(e => {
            console.warn('[categorySort] 云端保存分类排序失败:', e.message);
        });
    }

    // 重新渲染
    showCategorySortModal(categorySortCurrentType);
    updateCategoryTasks();
}

function handleCategorySortTouchStart(e) {
    const item = e.currentTarget;
    if (!item) return;
    
    e.preventDefault();
    
    const touch = e.touches[0];
    categorySortDragState.touchStartY = touch.clientY;
    categorySortDragState.touchStartX = touch.clientX;
    categorySortDragState.item = item;
    categorySortDragState.srcIndex = parseInt(item.dataset.index);
    categorySortDragState.isActive = false;
    categorySortDragState.hoverIndex = categorySortDragState.srcIndex;
    categorySortDragState.offsetY = 0;
    
    // 长按 200ms 激活拖拽
    categorySortDragState.longPressTimer = setTimeout(() => {
        categorySortDragState.isActive = true;
        item.classList.add('dragging');
        if (navigator.vibrate) navigator.vibrate(15);
    }, 200);
}

function handleCategorySortTouchMove(e) {
    if (!categorySortDragState.item) return;
    
    const touch = e.touches[0];
    const deltaY = touch.clientY - categorySortDragState.touchStartY;
    const deltaX = Math.abs(touch.clientX - categorySortDragState.touchStartX);
    
    // 如果还没激活拖拽，且移动超过阈值，取消长按
    if (!categorySortDragState.isActive && (Math.abs(deltaY) > 8 || deltaX > 8)) {
        clearTimeout(categorySortDragState.longPressTimer);
        categorySortDragState.item = null;
        return;
    }
    
    if (!categorySortDragState.isActive) return;
    e.preventDefault();
    
    // 跟手移动
    categorySortDragState.offsetY = deltaY;
    categorySortDragState.item.style.transform = `translateY(${deltaY}px) scale(1.02)`;
    
    const list = document.getElementById('categorySortList');
    const items = Array.from(list.querySelectorAll('.card-manager-item'));
    const touchY = touch.clientY;
    
    // 找出当前悬停位置
    let hoverIdx = categorySortDragState.srcIndex;
    for (let i = 0; i < items.length; i++) {
        if (i === categorySortDragState.srcIndex) continue;
        const rect = items[i].getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        if (touchY < center && i < categorySortDragState.srcIndex) {
            hoverIdx = i;
            break;
        } else if (touchY > center && i > categorySortDragState.srcIndex) {
            hoverIdx = i;
        }
    }
    
    // 更新挤压动效
    if (hoverIdx !== categorySortDragState.hoverIndex) {
        categorySortDragState.hoverIndex = hoverIdx;
        updateCategorySortShiftEffect(items, categorySortDragState.srcIndex, hoverIdx);
    }
}

function updateCategorySortShiftEffect(items, srcIdx, hoverIdx) {
    items.forEach((item, i) => {
        item.classList.remove('shift-up', 'shift-down');
        if (i === srcIdx) return;
        
        if (hoverIdx < srcIdx) {
            if (i >= hoverIdx && i < srcIdx) {
                item.classList.add('shift-down');
            }
        } else if (hoverIdx > srcIdx) {
            if (i > srcIdx && i <= hoverIdx) {
                item.classList.add('shift-up');
            }
        }
    });
}

function handleCategorySortTouchEnd(e) {
    clearTimeout(categorySortDragState.longPressTimer);
    
    if (!categorySortDragState.item) return;
    
    const list = document.getElementById('categorySortList');
    const items = Array.from(list.querySelectorAll('.card-manager-item'));
    const item = categorySortDragState.item;
    const srcIdx = categorySortDragState.srcIndex;
    const hoverIdx = categorySortDragState.hoverIndex;
    const wasActive = categorySortDragState.isActive;
    const currentOffset = categorySortDragState.offsetY;
    
    if (wasActive && hoverIdx !== null && hoverIdx !== srcIdx) {
        // 执行排序 - 有位置变化
        const itemHeight = 54;
        const targetOffset = (hoverIdx - srcIdx) * itemHeight;
        
        // 先确保当前位置被应用（无动画）
        item.style.transition = 'none';
        item.style.transform = `translateY(${currentOffset}px) scale(1.02)`;
        item.offsetHeight; // 触发reflow
        
        requestAnimationFrame(() => {
            // 移动到目标位置
            item.style.transition = 'transform 0.3s cubic-bezier(0.34, 1.2, 0.64, 1)';
            item.style.transform = `translateY(${targetOffset}px) scale(1.02)`;
            
            // 位移动画完成后，开始淡出高亮
            setTimeout(() => {
                item.style.transition = 'transform 0.15s ease-out, background 0.2s ease, color 0.2s ease, box-shadow 0.2s ease';
                item.style.transform = `translateY(${targetOffset}px) scale(1)`;
                item.classList.remove('dragging');
            }, 280);
            
            // 动画全部结束后重新渲染
            setTimeout(() => {
                // 保存新顺序到 localStorage
                const categories = items.map(it => it.dataset.category);
                const [movedCategory] = categories.splice(srcIdx, 1);
                categories.splice(hoverIdx, 0, movedCategory);
                
                if (!profileData) profileData = {};
                if (!profileData.categoryOrderCloud) profileData.categoryOrderCloud = { earn: [], spend: [] };
                if (!profileData.categoryOrderLocal) profileData.categoryOrderLocal = { earn: [], spend: [] };
                if (profileData.categoryOrderLocalOnly) {
                    // [v9.14.2] 本地独立模式
                    profileData.categoryOrderLocal[categorySortCurrentType] = categories;
                    localStorage.setItem('categoryOrderLocal', JSON.stringify(profileData.categoryOrderLocal));
                } else {
                    // [v9.14.2] 云端统一模式
                    profileData.categoryOrderCloud[categorySortCurrentType] = categories;
                    DAL.saveProfile({ categoryOrderCloud: profileData.categoryOrderCloud }).catch(e => {
                        console.warn('[categorySort] 云端保存分类排序失败:', e.message);
                    });
                }
                
                // 清除所有状态并重新渲染
                items.forEach(it => {
                    it.classList.remove('shift-up', 'shift-down', 'dragging');
                    it.style.transform = '';
                    it.style.transition = '';
                });
                showCategorySortModal(categorySortCurrentType);
                updateCategoryTasks();
            }, 480);
        });
    } else {
        // 没有位置变化，清除shift并恢复
        items.forEach(it => {
            if (it !== item) {
                it.classList.remove('shift-up', 'shift-down');
            }
        });
        
        // 平滑回弹到原位
        item.style.transition = 'transform 0.25s cubic-bezier(0.34, 1.2, 0.64, 1), background 0.2s ease 0.1s, color 0.2s ease 0.1s';
        item.style.transform = 'translateY(0) scale(1)';
        
        // 延迟移除高亮效果
        setTimeout(() => {
            item.classList.remove('dragging');
        }, 150);
        
        setTimeout(() => {
            item.style.transform = '';
            item.style.transition = '';
        }, 250);
    }
    
    // 重置状态
    categorySortDragState = {
        item: null,
        srcIndex: -1,
        hoverIndex: -1,
        touchStartY: 0,
        touchStartX: 0,
        offsetYF: 0,
        longPressTimer: null,
        isActive: false
    };
}

// 点击背景关闭
document.addEventListener('DOMContentLoaded', () => {
    initPageAnimSetting();
    document.getElementById('categorySortModal')?.addEventListener('click', function(e) {
        if (e.target === this) hideCategorySortModal();
    });
});

// [v9.14.2] 切换"本设备独立分类排序"开关
// 默认关闭（云端统一）。开启 → 使用本地排序，不写云端。
// 关闭时直接用云端覆盖本地。
async function toggleCategoryOrderLocalOnly(checkbox) {
    if (!profileData) profileData = {};
    const newVal = !!checkbox.checked;
    const oldVal = !!profileData.categoryOrderLocalOnly;

    if (newVal === oldVal) return;

    if (newVal) {
        // 关→开：把当前云端排序复制到本地作为初始值
        if (!profileData.categoryOrderCloud) profileData.categoryOrderCloud = { earn: [], spend: [] };
        if (!profileData.categoryOrderLocal) profileData.categoryOrderLocal = { earn: [], spend: [] };
        profileData.categoryOrderLocal = JSON.parse(JSON.stringify(profileData.categoryOrderCloud));
        localStorage.setItem('categoryOrderLocal', JSON.stringify(profileData.categoryOrderLocal));
        profileData.categoryOrderLocalOnly = true;
        // 仅持久化开关本身到云端（不持久化 categoryOrderLocal，云端不需要）
        DAL.saveProfile({ categoryOrderLocalOnly: true }).catch(e => {
            console.warn('[categorySort] 开关保存失败:', e.message);
        });
        // [通知治理] 原「已切换到本设备独立排序」提示为死调用（无 type），已删除
    } else {
        // 开→关：直接用云端覆盖本地
        profileData.categoryOrderLocal = { earn: [], spend: [] };
        localStorage.removeItem('categoryOrderLocal');
        profileData.categoryOrderLocalOnly = false;
        DAL.saveProfile({ categoryOrderLocalOnly: false }).catch(e => {
            console.warn('[categorySort] 开关保存失败:', e.message);
        });
        // [通知治理] 原「已切换到云端统一排序」提示为死调用（无 type），已删除
    }

    // 立即重新渲染抽屉与分类列表
    if (categorySortCurrentType) {
        showCategorySortModal(categorySortCurrentType);
    }
    updateCategoryTasks();
}

function renderCategoryTasks(containerId, tasksByCategory) {
    const container = document.getElementById(containerId);
    // [v9.31.0] 如果有分类任务正在升格/降格动画，跳过本次渲染（避免 DOM 重建打断动画）
    if (typeof _promotionInProgress !== 'undefined') {
        let _hasCatAnim = false;
        _promotionInProgress.forEach(key => {
            if (typeof key === 'string' && key.startsWith('cat-')) _hasCatAnim = true;
        });
        if (_hasCatAnim) return;
    }
    if (Object.keys(tasksByCategory).length === 0) {
        container.innerHTML = `<div class="empty-message" style="color:var(--text-color-light)">暂无任务</div>`;
        return;
    }
    
    // [v9.14.2] 按 categoryOrder（云端统一 or 本地独立）排序
    const isEarn = containerId === 'categoryEarnTasks';
    const type = isEarn ? 'earn' : 'spend';
    
    if (!profileData) profileData = {};
    if (!profileData.categoryOrderCloud) profileData.categoryOrderCloud = { earn: [], spend: [] };
    if (!profileData.categoryOrderLocal) {
        try {
            const savedLocal = localStorage.getItem('categoryOrderLocal');
            profileData.categoryOrderLocal = savedLocal ? JSON.parse(savedLocal) : { earn: [], spend: [] };
        } catch (e) {
            profileData.categoryOrderLocal = { earn: [], spend: [] };
        }
    }
    if (!profileData.categoryOrderCloud[type]) profileData.categoryOrderCloud[type] = [];
    if (!profileData.categoryOrderLocal[type]) profileData.categoryOrderLocal[type] = [];
    
    const categories = Object.keys(tasksByCategory);
    const currentOrder = profileData.categoryOrderLocalOnly
        ? profileData.categoryOrderLocal[type]
        : profileData.categoryOrderCloud[type];
    
    // 按现有顺序排序，未在列表中的分类追加到末尾
    const sortedCategories = [];
    currentOrder.forEach(cat => {
        if (categories.includes(cat)) sortedCategories.push(cat);
    });
    categories.forEach(cat => {
        if (!sortedCategories.includes(cat)) sortedCategories.push(cat);
    });
    
    container.innerHTML = sortedCategories.map((category, catIdx) => { 
        const categoryTasks = tasksByCategory[category]; 
        const isCollapsed = collapsedCategories.has(category); 
        const color = categoryColors.get(category) || '#666'; 
        // [v4.12.0] 按 sortIndex 排序，如无则按习惯优先
        categoryTasks.sort((a, b) => {
            const aIdx = a.sortIndex ?? 9999;
            const bIdx = b.sortIndex ?? 9999;
            if (aIdx !== bIdx) return aIdx - bIdx;
            return (b.isHabit ? 1 : 0) - (a.isHabit ? 1 : 0);
        });
        
        // [v5.0.0] 分类内任务折叠逻辑：超过限制时折叠 [v7.17.0] 改为卡片内标签
        // [v8.2.0] 支持分类独立任务显示数量
        // [v9.18.2] 改为「行数」语义：catLimit = 行数 × 列数。
        //   - 默认行数 = RECENT_TASK_ROWS
        //   - 分类可独立覆盖为 1/2/3/4 行（数值本身就是行数，会自动 × 列数）
        // [v9.18.2] 两步渲染第一步：仅记录"行数"配置和元数据到 dataset；
        //   grid 留空，由 requestAnimationFrame 后的回调读取真实列数后填任务卡。
        const isTaskExpanded = expandedTaskCategories.has(category);
        const totalCount = categoryTasks.length;
        const rowSetting = categoryTaskLimits[category] || RECENT_TASK_ROWS;

        // [v9.18.2] 按钮显示当前生效「行数」(rowSetting)，不是任务数
        const rowOptions = ['1', '2', '3', '4'];
        const currentRowIdx = rowOptions.indexOf(String(rowSetting));
        const rowDisplay = rowOptions[currentRowIdx] || String(rowSetting);
        
        return `<div class="category-tasks" style="--spring-i: ${catIdx}" data-category="${escapeHtml(category)}" data-row-setting="${rowSetting}" data-total-count="${totalCount}" data-expanded="${isTaskExpanded}" data-tasks-json='${escapeHtml(JSON.stringify(categoryTasks))}'><div class="category-header ${isCollapsed ? 'collapsed' : ''}" onclick="toggleCategory('${category}')"><div class="category-info"><div class="category-color" style="background-color: ${color}"></div><div class="category-name">${category}</div><div class="category-count">(${categoryTasks.length})</div><button class="category-edit-btn" onclick="startCategoryRename('${escapeHtml(category)}',this,event)" title="重命名分类">✏️</button><button class="category-edit-btn category-stats-btn" onclick="showCategoryStats('${escapeHtml(category)}',event)" title="查看分类统计">📊</button><button class="category-edit-btn category-sort-btn" onclick="sortCategoryByTime('${escapeHtml(category)}',this,event)" title="按近7天时长排序" style="font-size: 1.15rem; transform: scale(1.1); transform-origin: center;"><span style="position: relative; top: -1.5px;">⇅</span></button><button class="category-edit-btn category-limit-btn" onclick="toggleCategoryTaskLimit('${escapeHtml(category)}',event)" title="切换显示行数 (${rowDisplay})" style="font-weight:700;min-width:18px;">${rowDisplay}</button></div><div class="category-toggle">▼</div></div><div class="category-tasks-list ${isCollapsed ? 'collapsed' : ''}"><div class="category-tasks-grid ${shouldMiniForCategory() ? 'category-mini-mode' : ''}" data-fill-pending="1"></div></div></div>`;
    }).join('');

    // [v9.18.2] 两步渲染第二步：DOM 已存在，读真实 grid 列数，填任务卡
    requestAnimationFrame(() => {
        const grids = container.querySelectorAll('.category-tasks-grid[data-fill-pending="1"]');
        grids.forEach(grid => {
            const wrapper = grid.closest('.category-tasks');
            if (!wrapper) return;
            const category = wrapper.dataset.category;
            const rowSetting = parseInt(wrapper.dataset.rowSetting) || RECENT_TASK_ROWS;
            const totalCount = parseInt(wrapper.dataset.totalCount) || 0;
            const isTaskExpanded = wrapper.dataset.expanded === 'true';
            let categoryTasks = [];
            try { categoryTasks = JSON.parse(wrapper.dataset.tasksJson || '[]'); } catch (e) { categoryTasks = []; }
            // [v9.18.2] 关键：grid 已在 DOM 中，_getGridColumnCount 可读真实列数
            const realCols = _getGridColumnCount(grid);
            const totalSlots = rowSetting * realCols;
            const shouldFold = totalCount > totalSlots && !isTaskExpanded;
            const visibleTasks = shouldFold ? categoryTasks.slice(0, totalSlots) : categoryTasks;
            const hiddenCount = totalCount - totalSlots;
            const renderOptions = {
                isLastVisible: shouldFold,
                hiddenCount: hiddenCount,
                isExpanded: isTaskExpanded,
                category: category,
                // [v9.31.0] 分类任务区启用迷你卡片：mode 为 'category' 或 'all' 时生效
                miniForNotRunning: shouldMiniForCategory(),
                // [v9.31.0] 标识分类任务作用域，升格状态独立于最近任务区
                pinScope: 'category'
            };
            grid.innerHTML = renderTaskCards(visibleTasks, renderOptions);
            // [v9.31.0] 记录签名（升格/降格动画由 __pinMiniStart/_unpinMiniCard 直接触发，
            //   不依赖 renderCategoryTasks 的签名比对——因为第一步 container.innerHTML 重建会销毁 DOM）
            const _gridKey = `cat-${container.id}-${category}`;
            if (shouldMiniForCategory()) {
                _recentRenderSig.set(_gridKey, _computeRecentRenderSig(visibleTasks, renderOptions));
            } else {
                _recentRenderSig.delete(_gridKey);
            }
            // [v9.18.2] 运行中迷你卡脱离 grid flow，绝对定位到原位防止拉高兄弟
            _liftRunningCardsInGrid(grid);
            grid.removeAttribute('data-fill-pending');
        });
    });
}
// [v9.29.4] 迷你卡片消失：破碎粒子消散效果
// 在 renderTaskList 重渲染前调用：对"即将从 DOM 消失"的迷你卡（不在新列表中），
// 在其原位置生成一组彩色碎片，向外飞散并淡出（仅 transform+opacity，合成器友好）。
// 注：仍在新列表中的卡片（如迷你→标准运行卡）不破碎，那属于"变形"动画范畴。
// [v9.30.0] 刚完成的任务不重复破碎：完成庆祝已在该位置爆发过一次粒子（避免同位置两波粒子叠加）。
function _shatterDisappearingMiniCards(container, newTaskList) {
    if (!container) return;
    const oldMinis = container.querySelectorAll('.task-card-mini');
    if (oldMinis.length === 0) return;
    const newIds = new Set((newTaskList || []).map(t => t.id));
    oldMinis.forEach(el => {
        const id = el.dataset.taskId;
        if (!id || newIds.has(id)) return; // 仍存在（可能变为标准卡），不破碎
        if (_justCompletedIds.has(id)) return; // [v9.30.0] 完成庆祝已播，不再叠加消失破碎
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) return;
        const task = (typeof tasks !== 'undefined') ? tasks.find(t => t.id === id) : null;
        _spawnCardShatter(rect, _buildCardPalette(el, rect, task));
    });
}

// [v9.30.0] 完成庆祝去重表：taskId -> 时间戳。完成瞬间粒子已爆发，
// 紧随其后的重渲染若让该卡从列表消失，_shatterDisappearingMiniCards 会跳过这些 id。
const _justCompletedIds = new Map();

// [v9.30.0] 庆祝特效让位时间戳：完成/结束庆祝发生后，紧随的 FLIP 补位延迟启动，
// 避免破碎/脉冲/徽章与补位同时抢视觉焦点（形成「爆发→徽章→补位」三拍）。
let _lastCelebrationAt = 0;

// [v9.30.0] 按卡片区域语义构建破碎调色板（贴合卡片真实颜色分布）：
//   accent  = 分类徽章/分类色（视觉主体）；body = 卡片本体观感色（玻璃卡按位置采样页面背景，
//   还原毛玻璃磨砂观感；实色卡取计算背景色）；backdrop = 页面背景色（混入体现层次）；
//   success = 完成按钮色（主题色，少量点缀庆祝感）。
function _buildCardPalette(el, rect, task) {
    let accent = '#7C5CFF';
    try {
        if (task && typeof categoryColors !== 'undefined') {
            accent = categoryColors.get(task.category) || accent;
        }
        // 分类徽章若有实色底则以徽章为准（渐变背景的 backgroundColor 为透明，自然跳过）
        const badge = el.querySelector('.mini-category-label, .task-category');
        if (badge) {
            const bc = getComputedStyle(badge).backgroundColor;
            if (bc && bc !== 'rgba(0, 0, 0, 0)' && bc !== 'transparent') accent = bc;
        }
    } catch (e) {}
    let body = null;
    if (el.classList.contains('glass')) body = _sampleBackdropColor(rect); // 毛玻璃观感 ≈ 被模糊的背景
    if (!body) {
        try { body = getComputedStyle(el).backgroundColor; } catch (e) {}
    }
    if (!body || body === 'rgba(0, 0, 0, 0)' || body === 'transparent') body = '#ffffff';
    const backdrop = _sampleBackdropColor(rect) || body;
    let success = null;
    try {
        success = getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim() || null;
    } catch (e) {}
    return { body: body, accent: accent, backdrop: backdrop, success: success || accent };
}

// [v9.30.0] 颜色转 rgba 字符串（供高光闪烁 --flash-color 使用；支持 hex 与 rgb()/rgba()）
function _colorToRgba(color, alpha) {
    if (typeof color === 'string') {
        const hex = color.match(/^#([0-9a-f]{6})$/i);
        if (hex) {
            const n = parseInt(hex[1], 16);
            return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
        }
        const rgb = color.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
        if (rgb) return `rgba(${rgb[1]},${rgb[2]},${rgb[3]},${alpha})`;
    }
    return `rgba(124,92,255,${alpha})`;
}

// [v9.30.0] 通用破碎粒子庆祝（迷你卡/标准卡共用）：碎片从卡片中心径向外飞 + 随机扰动 + 轻微上扬。
// 粒子数量与尺寸按卡片面积等比缩放（迷你卡小而密、标准卡大而疏），
// 配色比例贴合卡片颜色分布：45% 本体色 + 30% 分类强调色 + 15% 页面背景色 + 10% 主题点缀色。
function _spawnCardShatter(rect, palette) {
    const scale = Math.max(0.8, Math.min(2.2, Math.sqrt((rect.width * rect.height) / (340 * 44))));
    const COUNT = Math.round(Math.max(14, Math.min(42, 16 * scale)));
    const box = document.createElement('div');
    box.className = 'mini-shatter-box';
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    for (let i = 0; i < COUNT; i++) {
        const p = document.createElement('div');
        p.className = 'mini-shatter-particle';
        const w = (5 + Math.random() * 10) * scale;
        const h = (4 + Math.random() * 8) * scale;
        // 起始位置：均匀分布在卡片区域内
        const sx0 = rect.left + Math.random() * rect.width;
        const sy0 = rect.top + Math.random() * rect.height;
        // 飞散方向：从卡片中心向外径向 + 随机扰动 + 轻微上扬
        const fromCx = sx0 - cx;
        const fromCy = sy0 - cy;
        const dist = Math.hypot(fromCx, fromCy) || 1;
        const spread = (30 + Math.random() * 55) * Math.min(scale, 1.6);
        const dx = (fromCx / dist) * spread + (Math.random() - 0.5) * 24;
        const dy = (fromCy / dist) * spread + (Math.random() - 0.5) * 24 - 20 * scale;
        const rot = (Math.random() - 0.5) * 540;
        const dur = 900 + Math.random() * 300;
        const delay = Math.random() * 140;
        const r = Math.random();
        const color = r < 0.45 ? palette.body : (r < 0.75 ? palette.accent : (r < 0.90 ? palette.backdrop : palette.success));
        p.style.cssText = `left:${sx0}px;top:${sy0}px;width:${w.toFixed(1)}px;height:${h.toFixed(1)}px;background:${color};`
            + `--sx:${dx.toFixed(1)}px;--sy:${dy.toFixed(1)}px;--srot:${rot.toFixed(0)}deg;`
            + `--shatter-dur:${dur.toFixed(0)}ms;--shatter-delay:${delay.toFixed(0)}ms;`;
        box.appendChild(p);
    }
    document.body.appendChild(box);
    // 动画结束后清理（最长 ~1340ms，1500ms 安全移除）
    setTimeout(() => box.remove(), 1500);
}

// [v9.32.0] 从最新交易中读取最终入账金额（含习惯奖励/达标奖励/倍率调整后的实际值）
// 返回 { label, isSpend } 或 null（无交易时）
function _getFinalSettlementLabel(taskId) {
    try {
        if (typeof transactions === 'undefined' || !transactions.length) return null;
        const tx = transactions.find(t => t && t.taskId === taskId && !t.undone);
        if (!tx) return null;
        const rawType = tx.type || (tx.amount > 0 ? 'earn' : 'spend');
        const isSpend = rawType === 'spend';
        const absAmt = Math.abs(tx.amount || 0);
        if (typeof formatTime !== 'function') return null;
        const label = isSpend ? `-${formatTime(absAmt)}` : `+${formatTime(absAmt)}`;
        return { label, isSpend };
    } catch (e) {
        return null;
    }
}

// [v9.30.0] 任务完成庆祝（按卡片类型分流，卡片均不消失）：
//   迷你卡：破碎粒子四散 + 卡内闪光（沿用破碎语义）；
//   标准卡：幽灵弹性脉冲 + 分类色光晕 + 奖励徽章（更动态，v9.30.0 重构）。
// 在 completeTask 的 updateAllUI() 之前调用，此时卡片 DOM 仍在、rect 可测；
// 所有特效层挂在 body 层（fixed），不受紧随其后的重渲染影响。
// [v9.32.0] 徽章数值改为从最新交易读取最终入账（含习惯/达标/倍率），而非 task.fixedTime。
function _celebrateTaskCompletion(taskId) {
    try {
        _lastCelebrationAt = Date.now();
        const els = document.querySelectorAll(`.task-card[data-task-id="${taskId}"]`);
        if (!els.length) return;
        const task = (typeof tasks !== 'undefined') ? tasks.find(t => t.id === taskId) : null;
        const settlement = _getFinalSettlementLabel(taskId);
        els.forEach(el => {
            if (el.style.display === 'none') return;
            const rect = el.getBoundingClientRect();
            if (rect.width < 4 || rect.height < 4) return;
            const palette = _buildCardPalette(el, rect, task);
            if (el.classList.contains('task-card-mini')) {
                _spawnCardShatter(rect, palette);
                // [v9.32.0] 优先用交易最终金额，无交易时兜底 fixedTime
                let miniLabel = '✓ 已完成';
                if (settlement) {
                    miniLabel = '✓ ' + settlement.label;
                } else if (task && typeof task.fixedTime === 'number' && task.fixedTime > 0 && typeof formatTime === 'function') {
                    miniLabel = `✓ +${formatTime(task.fixedTime)}`;
                }
                const badge = document.createElement('div');
                badge.className = 'std-complete-reward mini';
                badge.textContent = miniLabel;
                badge.style.left = (rect.left + rect.width / 2) + 'px';
                badge.style.top = (rect.top + rect.height / 2 - 12) + 'px';
                badge.style.setProperty('--reward-color', palette.accent);
                document.body.appendChild(badge);
                setTimeout(() => badge.remove(), 1150);
            } else {
                _celebrateStandardCard(el, rect, palette, task, { kind: 'complete', settlement: settlement });
            }
        });
        _justCompletedIds.set(String(taskId), Date.now());
        setTimeout(() => _justCompletedIds.delete(String(taskId)), 2500);
    } catch (e) {
        console.warn('[v9.30.0] 完成庆祝动画失败（不影响完成逻辑）:', e);
    }
}

// [v9.30.0] 标准卡完成/结束庆祝（三拍节奏：按钮即动 → 脉冲+徽章 → 上浮消散）：
// 1) 幽灵克隆（剥离毛玻璃+采样补底，可安全缩放——真卡缩放属性能红线）做弹性脉冲 1→1.045→1，
//    同时底层泛起分类色光晕；脉冲尾段幽灵淡出，自然揭示重渲染后的新卡；
// 2) 奖励徽章在按钮位置弹性弹入（代替按钮态反馈，body 层不怕重渲染），随后上浮淡出。
// 完成与结束外观无异（均为庆祝语义）；文案/锚点按钮可经 opts 指定。
// 兜底：幽灵创建失败→退化为原位 fixed 高光闪烁。
function _celebrateStandardCard(el, rect, palette, task, opts) {
    const accentGlow = _colorToRgba(palette.accent, 0.55);
    // 1) 幽灵弹性脉冲 + 分类色光晕
    let ghost = null;
    try { ghost = _makeCardGhost(el, rect, {}); } catch (e) {}
    if (ghost) {
        const glow = document.createElement('div');
        glow.style.cssText = `position:fixed;left:${rect.left - 4}px;top:${rect.top - 4}px;`
            + `width:${rect.width + 8}px;height:${rect.height + 8}px;border-radius:16px;`
            + `pointer-events:none;z-index:1300;opacity:0;`
            + `box-shadow:0 0 28px 10px ${accentGlow};will-change:opacity;`;
        document.body.appendChild(glow);
        // 脉冲：spring 曲线 1→1.045→1，尾段淡出揭示新卡
        ghost.animate([
            { transform: 'scale(1)', opacity: 1 },
            { transform: 'scale(1.045)', opacity: 1, offset: 0.42 },
            { transform: 'scale(1)', opacity: 1, offset: 0.68 },
            { transform: 'scale(1)', opacity: 0 }
        ], { duration: 680, easing: 'cubic-bezier(0.34, 1.3, 0.5, 1)', fill: 'forwards' });
        glow.animate([
            { opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 0 }
        ], { duration: 680, easing: 'ease-out', fill: 'forwards' });
        setTimeout(() => { ghost.remove(); glow.remove(); }, 780);
    } else {
        // 兜底：原位 fixed 高光闪烁（不依赖卡片 DOM，重渲染不干扰）
        const flash = document.createElement('div');
        flash.className = 'card-complete-flash';
        flash.style.cssText += `;position:fixed;left:${rect.left}px;top:${rect.top}px;`
            + `width:${rect.width}px;height:${rect.height}px;z-index:1300;`;
        flash.style.setProperty('--flash-color', _colorToRgba(palette.accent, 0.45));
        document.body.appendChild(flash);
        setTimeout(() => flash.remove(), 750);
    }
    // 2) 反馈徽章：按钮位置弹入 → 上浮淡出（文案/配色可外部指定）
    const btnSel = (opts && opts.btnSelector) || '.task-btn.success';
    const btn = el.querySelector(btnSel);
    const anchor = btn ? btn.getBoundingClientRect() : null;
    const bx = anchor ? anchor.left + anchor.width / 2 : rect.left + rect.width / 2;
    const by = anchor ? anchor.top : rect.top + rect.height / 2;
    // [v9.32.0] 优先用交易最终金额，其次 opts.label，最后兜底 fixedTime
    let label;
    if (opts && opts.settlement) {
        label = opts.settlement.label;
    } else if (opts && opts.label) {
        label = opts.label;
    } else if (task && typeof task.fixedTime === 'number' && task.fixedTime > 0 && typeof formatTime === 'function') {
        label = `✓ +${formatTime(task.fixedTime)}`;
    } else {
        label = '✓ 已完成';
    }
    const badge = document.createElement('div');
    badge.className = 'std-complete-reward';
    badge.textContent = label;
    badge.style.left = bx + 'px';
    badge.style.top = (by - 14) + 'px';
    badge.style.setProperty('--reward-color', (opts && opts.badgeColor) || palette.accent);
    document.body.appendChild(badge);
    setTimeout(() => badge.remove(), 1150);
}

// [v9.30.0] 结束任务动画（运行中卡必为标准卡）：在 stopTask 的 updateAllUI() 之前调用。
// 与完成庆祝外观完全一致（同为庆祝语义）：分类色光晕+弹性脉冲+彩色徽章；
// 徽章直接显示倍率调整后的最终入账（取本次新交易），不再显示「⏹ 结束」文案。
// [v9.32.0] 优先从最新交易读取最终金额（含习惯/达标/倍率），earnedAmount 仅作兜底。
function _celebrateTaskStop(taskId, totalSeconds, earnedAmount) {
    try {
        _lastCelebrationAt = Date.now();
        const els = document.querySelectorAll(`.task-card[data-task-id="${taskId}"]`);
        if (!els.length) return;
        const task = (typeof tasks !== 'undefined') ? tasks.find(t => t.id === taskId) : null;
        const settlement = _getFinalSettlementLabel(taskId);
        // 徽章文案：优先用交易最终金额，无交易时兜底 earnedAmount
        let label = '✓ 已完成';
        if (settlement) {
            label = settlement.label;
        } else if (typeof earnedAmount === 'number' && earnedAmount !== 0 && typeof formatTime === 'function') {
            label = earnedAmount > 0 ? `✓ +${formatTime(earnedAmount)}` : `-${formatTime(-earnedAmount)}`;
        }
        els.forEach(el => {
            if (el.style.display === 'none') return;
            const rect = el.getBoundingClientRect();
            if (rect.width < 4 || rect.height < 4) return;
            const palette = _buildCardPalette(el, rect, task);
            // 徽章位置与完成一致：锚定操作行（完成按钮即占满该行，两者中心重合）
            _celebrateStandardCard(el, rect, palette, task, {
                label: label,
                btnSelector: '.task-row.task-actions'
            });
        });
    } catch (e) {
        console.warn('[v9.30.0] 结束动画失败（不影响结束逻辑）:', e);
    }
}

// [v9.32.0] 消费任务兑换动画（instant_redeem「兑换」按钮场景）：
// 与完成庆祝外观一致（脉冲光晕+徽章），在 redeemTask 的 updateAllUI() 之前调用。
function _celebrateTaskRedeem(taskId) {
    try {
        _lastCelebrationAt = Date.now();
        const els = document.querySelectorAll(`.task-card[data-task-id="${taskId}"]`);
        if (!els.length) return;
        const task = (typeof tasks !== 'undefined') ? tasks.find(t => t.id === taskId) : null;
        const settlement = _getFinalSettlementLabel(taskId);
        els.forEach(el => {
            if (el.style.display === 'none') return;
            const rect = el.getBoundingClientRect();
            if (rect.width < 4 || rect.height < 4) return;
            const palette = _buildCardPalette(el, rect, task);
            if (el.classList.contains('task-card-mini')) {
                _spawnCardShatter(rect, palette);
                let miniLabel = '✓ 已兑换';
                if (settlement) {
                    miniLabel = settlement.label;
                } else if (task && typeof task.consumeTime === 'number' && task.consumeTime > 0 && typeof formatTime === 'function') {
                    miniLabel = `-${formatTime(task.consumeTime)}`;
                }
                const badge = document.createElement('div');
                badge.className = 'std-complete-reward mini';
                badge.textContent = miniLabel;
                badge.style.left = (rect.left + rect.width / 2) + 'px';
                badge.style.top = (rect.top + rect.height / 2 - 12) + 'px';
                badge.style.setProperty('--reward-color', palette.accent);
                document.body.appendChild(badge);
                setTimeout(() => badge.remove(), 1150);
            } else {
                let label = '✓ 已兑换';
                if (settlement) {
                    label = settlement.label;
                } else if (task && typeof task.consumeTime === 'number' && task.consumeTime > 0 && typeof formatTime === 'function') {
                    label = `-${formatTime(task.consumeTime)}`;
                }
                _celebrateStandardCard(el, rect, palette, task, {
                    label: label,
                    btnSelector: '.task-btn.danger'
                });
            }
        });
        _justCompletedIds.set(String(taskId), Date.now());
        setTimeout(() => _justCompletedIds.delete(String(taskId)), 2500);
    } catch (e) {
        console.warn('[v9.32.0] 兑换庆祝动画失败（不影响兑换逻辑）:', e);
    }
}

// [v9.29.5] “因布局变化消失”的卡退场（旋转/分屏等导致容量减少）：下滑 + 淡出。
// 语义区别于碎裂——碎裂用于“任务完成/删除”（这件事结束了）；
// 下滑表示“被移出可视区”（它还在，只是不显示了）。幽灵仅位移不缩放→保留毛玻璃原样（性能安全），
// 时长按 MOTION 匀速模型随滑出距离计算，顶部先动底部后动形成“被依次带下去”的波浪。
function _slideOutDisappearingMiniCards(container, newTaskList) {
    if (!container) return;
    const oldCards = container.querySelectorAll('.task-card-mini');
    if (oldCards.length === 0) return;
    const newIds = new Set((newTaskList || []).map(t => t.id));
    const ghosts = [];
    oldCards.forEach(el => {
        const id = el.dataset.taskId;
        if (!id || newIds.has(id)) return; // 仍在新列表中的不处理
        if (el.style.display === 'none') return; // 已隐藏卡无需退场
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) return;
        ghosts.push({ ghost: _makeCardGhost(el, rect, { keepGlass: true }), top: rect.top, h: rect.height });
    });
    if (ghosts.length === 0) return;
    ghosts.sort((a, b) => a.top - b.top);
    ghosts.forEach((g, i) => {
        const dist = Math.max(44, g.h * 1.2); // 滑出约 1.2 个卡高，清晰表达“离开可视区”
        const dur = (typeof _motionDuration === 'function') ? _motionDuration(dist) : 300;
        g.ghost.animate([
            { transform: 'translateY(0)', opacity: 1 },
            { transform: `translateY(${dist}px)`, opacity: 0 }
        ], { duration: dur, easing: (typeof MOTION_PUSH !== 'undefined') ? MOTION_PUSH : 'ease', delay: i * 25, fill: 'forwards' });
        setTimeout(() => g.ghost.remove(), dur + i * 25 + 80);
    });
}

// [v9.29.4] FLIP 丝滑补位（第一步 First）：记录重渲染前存活卡片的位置
function _captureCardPositions(container) {
    const map = new Map();
    if (!container) return map;
    container.querySelectorAll('.task-card').forEach(el => {
        const id = el.dataset.taskId;
        // [v9.29.5] 覆盖模式：被覆盖卡（display:none）不记录位置，避免恢复时被当成“从(0,0)飞入”
        if (id && el.style.display !== 'none') map.set(id, el.getBoundingClientRect());
    });
    return map;
}

// [v9.29.5] 统一动效节奏（匀速模型）：时长 ∝ 距离（带上下限）——短移长移视觉速度一致，
// 不再出现“固定时长下短移飘、长移赶”的不一致；错峰设上限，卡片数量不再拉长整体节奏。
// 所有任务卡位移类动画（FLIP 补位/排序/被推开）必须走这套常量，禁止各自内联硬编码。
const MOTION_SPEED = 1.0;      // 移动速度：1 px/ms
const MOTION_MIN_DUR = 240;    // 短距离下限（太短会显得抽搐）
const MOTION_MAX_DUR = 600;    // 长距离上限（太长会显得拖沓）
const MOTION_STAGGER = 35;     // 多米诺错峰间隔
const MOTION_STAGGER_CAP = 6;  // 错峰仅前 6 张递增，后面同延迟（总时长不随卡片数膨胀）
const MOTION_SPRING = 'cubic-bezier(0.34, 1.56, 0.64, 1)'; // 位移默认：弹性回弹（Telegram 风）
const MOTION_PUSH = 'cubic-bezier(0.25, 0.9, 0.3, 1)';     // “被推开”语义：无回弹，推一下缓缓到位
function _motionDuration(dist) {
    return Math.round(Math.max(MOTION_MIN_DUR, Math.min(MOTION_MAX_DUR, Math.abs(dist) / MOTION_SPEED)));
}

// [v9.29.4] FLIP 丝滑补位（Invert + Play）：重渲染后把存活卡片从旧位置平滑滑到新位置。
// 仅用 transform 平移（不缩放），毛玻璃卡片也安全。
// [v9.29.4] 多米诺级联：按新位置阅读顺序（上→下、左→右）逐张错峰启动，
// 形成一道流过网格的“波”，避免位移相同的卡片同步移动造成“分组板块”观感。
// [v9.29.5] 匀速节奏：每张卡时长由自身距离决定（_motionDuration），快慢与路程无关。
function _flipAnimateCards(container, oldPositions, opts) {
    if (!container || !oldPositions || oldPositions.size === 0) return;
    // [v9.29.4] opts 兼容字符串（excludeId）与对象 { excludeId, stagger, duration, easing }
    const o = (typeof opts === 'string') ? { excludeId: opts } : (opts || {});
    const excludeId = o.excludeId || null;
    const STAGGER = (o.stagger !== undefined) ? o.stagger : MOTION_STAGGER;
    const BASE_DELAY = o.baseDelay || 0; // [v9.30.0] 全局起步延迟（完成庆祝后补位让位特效，见 renderTaskList）
    const FIXED_DUR = o.duration || 0; // 调用方强制固定时长（0 = 匀速自动，推荐）
    const EASE = o.easing || MOTION_SPRING;
    const cards = Array.from(container.querySelectorAll('.task-card'));
    // 收集需要动画的卡片：mover（位移）+ enter（新出现）
    const anims = [];
    cards.forEach(el => {
        const id = el.dataset.taskId;
        if (!id) return;
        // [v9.29.5] 覆盖模式：被覆盖卡（display:none）不参与 FLIP
        if (el.style.display === 'none') return;
        // [v9.29.4] 升格动画：被晋升为标准卡的那张由专属“放大”幽灵接管，不参与通用 FLIP
        if (excludeId && id === excludeId) return;
        const oldRect = oldPositions.get(id);
        const newRect = el.getBoundingClientRect();
        if (!oldRect) {
            anims.push({ el, type: 'enter', newRect });
            return;
        }
        const dx = oldRect.left - newRect.left;
        const dy = oldRect.top - newRect.top;
        if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
            anims.push({ el, type: 'move', dx, dy, newRect });
        }
    });
    if (anims.length === 0) return;
    // 多米诺：按新位置阅读顺序排序，逐张向后级联
    anims.sort((a, b) => (a.newRect.top - b.newRect.top) || (a.newRect.left - b.newRect.left));
    // ---- Invert（全部同步设置初始态）----
    // [v9.29.4] 不再用双层 rAF 异步启动：主线程繁忙时 rAF 会被推迟，
    // 导致卡片僵在旧位置、随后“卡一下”才开始动。改为同步设初始态 + 一次回流 + 同帧启动。
    anims.forEach(a => {
        a.el.style.transition = 'none';
        if (a.type === 'move') {
            a.el.style.transform = `translate(${a.dx}px, ${a.dy}px)`; // 推回旧位置
        } else {
            // enter：先隐藏在最终位置下方，稍后上浮滑入（明显“参与”动画，不再干等淡入）
            a.el.style.opacity = '0';
            a.el.style.transform = 'translateY(14px)';
        }
    });
    // 强制一次回流，提交所有初始态（批量，仅一次 layout）
    void container.offsetHeight;
    // ---- Play：同一帧内启动所有过渡，逐张级联（每张卡时长由自身距离决定 → 匀速观感）----
    anims.forEach((a, i) => {
        const delay = BASE_DELAY + Math.min(i, MOTION_STAGGER_CAP) * STAGGER;
        // [v9.30.0-test] 固定时长仅作用于位移卡（补位/重排）；新卡入场仍用原短时长（14px 上浮拖长会发呆）
        const dur = a.type === 'move' ? (FIXED_DUR || _motionDuration(Math.hypot(a.dx, a.dy))) : Math.max(MOTION_MIN_DUR, 300);
        if (a.type === 'move') {
            a.el.style.transition = `transform ${dur}ms ${EASE} ${delay}ms`;
            a.el.style.transform = '';
        } else {
            a.el.style.transition = `transform ${dur}ms ${EASE} ${delay}ms, opacity ${Math.min(300, dur)}ms ease ${delay}ms`;
            a.el.style.opacity = '1';
            a.el.style.transform = '';
        }
        // 动画结束后清理内联样式，让 backdrop-filter 回归静态合成层
        setTimeout(() => { a.el.style.transition = ''; a.el.style.transform = ''; a.el.style.opacity = ''; }, dur + 100 + delay);
    });
}

// [v9.29.5] 页面切换期间抑制破碎特效：切页触发的重渲染不应播放"卡片碎裂"（仅用户主动操作才播放）
let _suppressShatter = false;

// [v9.29.4] 渲染签名：记录每个容器上一次渲染的"可见卡片清单"（有序 id + 迷你/标准态）。
// 云端 Watch 回推、同步回调等会在一次完成/撤回后多次触发 renderTaskList；若可见卡片其实没变，
// 重复播放破碎+FLIP 会造成“动画重播几次”，以及恢复任务被反复淡入淡出（看起来像消失动画）。
// 签名相同 → 跳过动画，仅刷新内容。
const _recentRenderSig = new Map();
function _computeRecentRenderSig(taskList, options) {
    const miniMode = !!(options && options.miniForNotRunning);
    // [v9.31.0] 按 pinScope 查对应作用域的升格状态
    const _scope = (options && options.pinScope) || 'recent';
    return taskList.map(t => {
        const isRunning = (typeof runningTasks !== 'undefined') && runningTasks.has(t.id);
        const isPinned = miniMode && (typeof PINNED_MINI_CARDS !== 'undefined') && PINNED_MINI_CARDS[_scope].has(t.id);
        const isMini = miniMode && !isRunning && !isPinned;
        return t.id + (isMini ? ':m' : ':s');
    }).join('|');
}

// [v9.29.5] 升格动画主流程（覆盖模式，双场景分流）：
// · 长按升格（pinned）：原地膨胀——无飞行阶段，双幽灵同步长大（迷你幽灵保无缝起点 + 放大幽灵承载真实内容），
//   被覆盖卡轻柔淡出，其他卡零位移，末端卡零消失。
// · 开始持续任务（running）：保留两阶段链路——阶段1 飞行到运行区首位，阶段2 放大登场 + 列表重排 FLIP + 被覆盖卡下滑退场。
// 幽灵均已剥离 backdrop-filter，可安全缩放（性能红线：毛玻璃真卡不能缩放）。
const _promotionInProgress = new Set(); // 升格/退回动画进行中的容器 id，期间屏蔽其他重渲染避免打断

function _findCardEl(container, taskId) {
    if (!container) return null;
    return Array.from(container.querySelectorAll('.task-card')).find(el => el.dataset.taskId === taskId && el.style.display !== 'none') || null;
}

// [v9.29.4] 按卡片位置采样页面真实背景色（供缩放幽灵剥离毛玻璃后补底、贴合真实毛玻璃观感）。
// 页面背景为主题渐变/纯色（挂在 body）。毛玻璃观感 ≈ 卡片所在区域被模糊后的背景 ≈ 渐变在卡片中心处的颜色。
// 这里对主题渐变按卡片中心位置插值（兼容任意角度与多色标）；纯色主题直接取背景色。采样失败返回 null 走兜底。
function _sampleBackdropColor(rect) {
    try {
        const cs = getComputedStyle(document.body);
        const bgImage = cs.backgroundImage;
        if (!bgImage || bgImage === 'none') return cs.backgroundColor || null; // 纯色主题
        const gradMatch = bgImage.match(/linear-gradient\(([\s\S]*)\)/);
        if (!gradMatch) return cs.backgroundColor || null;
        const body = gradMatch[1];
        let angle = 180; // 缺省 180deg（自上而下）
        const angleMatch = body.match(/^\s*(-?[\d.]+)deg/);
        if (angleMatch) angle = parseFloat(angleMatch[1]);
        // 解析色标：颜色 + 可选位置百分比
        const stops = [];
        const stopRegex = /(rgba?\([^)]+\))\s*(?:([\d.]+)\s*%)?/g;
        let m;
        while ((m = stopRegex.exec(body)) !== null) {
            const cm = m[1].match(/rgba?\(([^)]+)\)/);
            if (!cm) continue;
            stops.push({ pos: m[2] !== undefined ? parseFloat(m[2]) / 100 : null, c: cm[1].split(',').map(s => parseFloat(s.trim())) });
        }
        if (stops.length === 0) return cs.backgroundColor || null;
        if (stops[0].pos === null) stops[0].pos = 0;
        if (stops[stops.length - 1].pos === null) stops[stops.length - 1].pos = 1;
        for (let i = 1; i < stops.length - 1; i++) if (stops[i].pos === null) stops[i].pos = i / (stops.length - 1);
        // 卡片中心（视口归一化 0..1）投影到渐变轴得 t（0..1）
        const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
        const cx = (rect.left + rect.width / 2) / vw, cy = (rect.top + rect.height / 2) / vh;
        const dx = Math.sin(angle * Math.PI / 180), dy = -Math.cos(angle * Math.PI / 180); // CSS 角度→屏幕方向(y向下)
        const projs = [[0,0],[1,0],[0,1],[1,1]].map(p => (p[0] - 0.5) * dx + (p[1] - 0.5) * dy);
        const tMin = Math.min.apply(null, projs), tMax = Math.max.apply(null, projs);
        let t = ((cx - 0.5) * dx + (cy - 0.5) * dy - tMin) / ((tMax - tMin) || 1);
        t = Math.max(0, Math.min(1, t));
        // 在相邻色标间线性插值
        let lo = stops[0], hi = stops[stops.length - 1];
        for (let i = 0; i < stops.length - 1; i++) {
            if (t >= stops[i].pos && t <= stops[i + 1].pos) { lo = stops[i]; hi = stops[i + 1]; break; }
        }
        const f = (t - lo.pos) / ((hi.pos - lo.pos) || 1);
        const rgb = [0,1,2].map(i => Math.round((lo.c[i] || 0) + ((hi.c[i] || 0) - (lo.c[i] || 0)) * f));
        return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    } catch (e) {
        return null;
    }
}

// [v9.29.4] 就地改造卡片以便安全缩放：剥离自身及后代的 backdrop-filter（性能红线——带 blur 缩放会逐帧重栅格化导致卡顿）；
// 玻璃卡剥离 blur 后自身仅剩 2%~8% 透明度近乎隐形，需补底保持可见。
// [v9.29.4-fix] 补底改为【按位置采样真实背景】：旧固定亮色(#3b4664)明显亮于真实毛玻璃(模糊的深海军蓝底)，
// 深色通透模式下幽灵像一张“泛白卡”。现采样主题渐变在卡片处的颜色 + 叠回玻璃白色高光层，幽灵与真卡观感几乎一致。
// 仅用于“即将被整体重渲染替换”的卡片（升格缩小的真卡 / 缩放幽灵），无持久副作用。
function _prepareCardForScale(el, rect) {
    el.style.backdropFilter = 'none';
    el.style.webkitBackdropFilter = 'none';
    el.querySelectorAll('*').forEach(n => {
        n.style.backdropFilter = 'none';
        n.style.webkitBackdropFilter = 'none';
    });
    if (el.classList.contains('glass')) {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        const sampled = rect ? _sampleBackdropColor(rect) : null;
        if (sampled) {
            // 真实背景色 + 玻璃白色高光层（还原毛玻璃的“磨砂+高光”观感）
            const sheen = isDark
                ? 'linear-gradient(135deg, rgba(255,255,255,0.06) 0%, rgba(255,255,255,0.01) 100%)'
                : 'linear-gradient(135deg, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0.02) 100%)';
            el.style.background = `${sheen}, ${sampled}`;
        } else {
            el.style.background = isDark
                ? 'linear-gradient(135deg, #3b4664 0%, #2c3550 100%)'
                : 'linear-gradient(135deg, #eef2f9 0%, #dde5f1 100%)';
        }
    }
}

// 克隆卡片生成“幽灵”：固定定位到原矩形。
// [v9.29.4] opts.keepGlass：仅位移的幽灵（飞行/挤出）保留毛玻璃原样（位移 blur 性能安全），观感与真卡完全一致、天然不泛白；
// 需缩放的幽灵（放大）则剥离 blur + 按位置采样补底（缩放 blur 会逐帧重栅格化卡顿，属性能红线）。
function _makeCardGhost(el, rect, opts) {
    const ghost = el.cloneNode(true);
    ghost.style.position = 'fixed';
    ghost.style.left = rect.left + 'px';
    ghost.style.top = rect.top + 'px';
    ghost.style.width = rect.width + 'px';
    ghost.style.height = rect.height + 'px';
    ghost.style.margin = '0';
    ghost.style.zIndex = '1300';
    ghost.style.pointerEvents = 'none';
    ghost.style.transform = '';
    ghost.style.transition = '';
    ghost.style.opacity = '';
    ghost.style.willChange = 'transform, opacity';
    // 忠实还原内边距：标准卡的 padding:12px 来自 grid 作用域选择器，克隆到 body 后会丢失
    try {
        const cs = getComputedStyle(el);
        ghost.style.padding = cs.padding;
        ghost.style.boxSizing = cs.boxSizing;
    } catch (e) {}
    // 需缩放的幽灵才剥离毛玻璃 + 按位置采样补底；仅位移的幽灵（keepGlass）保留毛玻璃原样
    if (!(opts && opts.keepGlass)) {
        _prepareCardForScale(ghost, rect);
    }
    document.body.appendChild(ghost);
    return ghost;
}

// [v9.30.0] PPT Morph 容器变形：隐藏幽灵内部内容，仅保留毛玻璃外壳（背景/圆角/边框）。
// 外壳被非等比缩放时没有可读元素，彻底避免文字/按钮被拉伸。
function _ghostAsShell(ghost) {
    if (!ghost) return;
    Array.from(ghost.children).forEach(c => {
        // [v9.30.0-fix5] 保留背景图层：避免自定义背景在交接瞬间"啪"地出现（几何变形会重新裁剪背景，无拉伸畸变）
        if (c.classList && c.classList.contains('task-card-bg')) return;
        c.style.opacity = '0';
    });
}

// [v9.30.0] PPT Morph 内容揭示层：克隆卡片内容固定到最终矩形（不参与缩放，零拉伸），
// 外壳（背景/边框/阴影/毛玻璃）全部隐形，仅内容可见；初始透明，由调用方在变形后半程淡入。
function _makeContentGhost(el, rect, hideSelectors) {
    const g = el.cloneNode(true);
    g.classList.add('morph-content-only');
    // [v9.30.0] 元素级过渡：揭示层内隐藏共享元素（由飞行克隆接管呈现），只留剩余内容
    if (hideSelectors && hideSelectors.length) {
        hideSelectors.forEach(s => { try { g.querySelectorAll(s).forEach(n => { n.style.visibility = 'hidden'; }); } catch (e) {} });
    }
    g.style.position = 'fixed';
    g.style.left = rect.left + 'px';
    g.style.top = rect.top + 'px';
    g.style.width = rect.width + 'px';
    g.style.height = rect.height + 'px';
    g.style.margin = '0';
    g.style.zIndex = '1300';
    g.style.pointerEvents = 'none';
    g.style.transform = '';
    g.style.transition = '';
    g.style.opacity = '0';
    g.style.backdropFilter = 'none';
    g.style.webkitBackdropFilter = 'none';
    g.style.willChange = 'opacity';
    try {
        const cs = getComputedStyle(el);
        g.style.padding = cs.padding;
        g.style.boxSizing = cs.boxSizing;
    } catch (e) {}
    document.body.appendChild(g);
    return g;
}

// [v9.30.0] 元素级共享元素过渡（PPT Morph v2）：每个共享元素独立飞行 + 交叉渐变，文字永不缩放。
// 共享元素对：迷你卡选择器 -> 标准卡选择器（升格与降格互为反向映射）
const MORPH_PAIRS_PROMOTE = [
    // [v9.xx] 标题单份飞行：去掉“源克隆淡影”，只保留目标克隆从迷你位飞向标准位
    { from: '.task-name', to: '.task-name', single: true },
    { from: '.mini-category-label', to: '.task-category' },
    // 按钮专用 flyGrow：飞行至操作行底部中心的过程中就开始放大（用户否决 exit 淡出方案）
    { from: '.mini-actions-inline .task-btn', to: '.task-actions .task-btn:first-child', mode: 'flyGrow' }
];
const MORPH_PAIRS_DEMOTE = [
    { from: '.task-name', to: '.task-name', single: true },
    { from: '.task-category', to: '.mini-category-label' },
    { from: '.task-actions .task-btn:first-child', to: '.mini-actions-inline .task-btn', mode: 'flyGrow' }
];

// 重渲染前快照卡内共享元素矩形（可带平移偏移，如飞行抵达位移）
function _capturePartRects(card, pairs, offset) {
    const map = new Map();
    if (!card) return map;
    pairs.forEach(p => {
        let el = null;
        try { el = card.querySelector(p.from); } catch (e) {}
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        map.set(p.from, { left: r.left + (offset ? offset.x : 0), top: r.top + (offset ? offset.y : 0), width: r.width, height: r.height, el: el });
    });
    return map;
}

// 放置飞行克隆：fixed + 限宽保持截断观感；仅平移/轻微缩放，绝不非等比拉伸
function _placeFlightClone(el, rect) {
    el.style.position = 'fixed';
    el.style.left = rect.left + 'px';
    el.style.top = rect.top + 'px';
    el.style.maxWidth = rect.width + 'px';
    el.style.margin = '0';
    el.style.zIndex = '1300';
    el.style.pointerEvents = 'none';
    el.style.whiteSpace = 'nowrap';
    el.style.overflow = 'hidden';
    el.style.willChange = 'transform, opacity';
    document.body.appendChild(el);
    return el;
}

// [v9.30.0-fix9] 克隆样式继承：克隆挂到 body 后，依赖祖先选择器（如 .task-card.glass .task-btn、
// .task-card-mini .mini-actions-inline .task-btn）的样式全部失效，使飞行/生长克隆变成“裸按钮”（无背景/
// 无白字/无胶囊造型），与真元素视觉不一致 → 交接帧 tc→t 突变即一次频闪（恰在“回弹即将结束”）。
// 此函数把源元素的关键视觉（非布局）样式内联到克隆，使克隆与文档流真元素像素级一致 → 交接无缝。
const _VISUAL_STYLE_PROPS = [
    'backgroundColor', 'backgroundImage', 'color', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft',
    'borderRadius', 'boxShadow', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
    'textAlign', 'textShadow', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'minWidth', 'boxSizing', 'display', 'alignItems', 'justifyContent', 'backdropFilter', 'webkitBackdropFilter'
];
function _copyVisualStyles(clone, sourceEl) {
    if (!clone || !sourceEl) return;
    let cs;
    try { cs = getComputedStyle(sourceEl); } catch (e) { return; }
    _VISUAL_STYLE_PROPS.forEach(p => {
        try { clone.style[p] = cs[p]; } catch (e) {}
    });
}

// 共享元素飞行：源克隆沿路径飞并淡出（轻微放大趋近目标尺寸），目标克隆从源偏移处飞回并淡入（轻微缩小超近源尺寸），
// 两者同路径交叉渐变 → 「移动中平滑变化」；真目标元素先隐藏，交接时由 outClean 恢复。
function _flyMorphParts(partMap, pairs, toCard, dur, ease, outClean) {
    pairs.forEach(p => {
        let t = null;
        try { t = toCard.querySelector(p.to); } catch (e) {}
        if (!t) return;
        const tRect = t.getBoundingClientRect();
        if (tRect.width < 2 || tRect.height < 2) return;
        t.style.opacity = '0';
        if (outClean) outClean.push(() => { t.style.opacity = ''; });
        const src = partMap.get(p.from);
        // [v9.30.0-fix6] flyGrow 模式（按钮专用）：两相合并到同一条 WAAPI 时间轴，
        // 切换点用关键帧 offset 编码（帧级精确）——彻底消除 setTimeout 与 WAAPI delay 时钟漂移
        // 导致的闪现/频闪；扩展段用饼图长按同款弹性曲线（轻微过冲再落定）。
        if (p.mode === 'flyGrow' && src) {
            // [v9.30.0-fix19] 单 tc 提前就位：删除 fc，tc 在 append 前设置 inline transform=scale(sxStart,syStart)，
            // 使其在 WAAPI startTime 之前就处于"src 尺寸 + 位于 src 中心"的就位态，视觉无缝覆盖原迷你按钮。
            // opacity 起始设为 1（而非 0），消除"t 隐藏→tc 动画 startTime"之间的真空。
            // tc 全程从 src 位置飞向 tRect，scale 变形 + 不淡入（opacity 始终 1），落定 handoff 交接给真按钮 t。
            const bw = tRect.width || 1;
            const sxStart = Math.max(0.35, Math.min(2.2, src.width / bw));
            const syStart = (tRect.height > 0) ? Math.max(0.35, Math.min(2.2, src.height / tRect.height)) : 1;
            // 飞行位移：从 src 中心 到 tRect 中心
            const fdx = (tRect.left + tRect.width / 2) - (src.left + src.width / 2);
            const fdy = (tRect.top + tRect.height / 2) - (src.top + src.height / 2);
            // tc：从 src 位置出发，全程飞行 + scale 变形，opacity 始终 1（无淡入，提前就位）
            const tcStartLeft = src.left + src.width / 2 - bw / 2;
            const tcStartTop = src.top + src.height / 2 - tRect.height / 2;
            const tc = t.cloneNode(true);
            tc.style.position = 'fixed';
            tc.style.left = tcStartLeft + 'px';
            tc.style.top = tcStartTop + 'px';
            tc.style.width = bw + 'px';
            tc.style.height = tRect.height + 'px';
            tc.style.margin = '0';
            tc.style.zIndex = '1300';
            tc.style.pointerEvents = 'none';
            tc.style.willChange = 'transform, opacity';
            _copyVisualStyles(tc, t); // [v9.30.0-fix9] 继承目标按钮视觉样式
            try {
                const tcs = getComputedStyle(t);
                tc.style.whiteSpace = tcs.whiteSpace;
                tc.style.overflow = tcs.overflow;
                tc.style.maxWidth = tcs.maxWidth;
            } catch (e) {}
            // [v9.30.0-fix19] 关键：append 前设置 inline transform = 起始 scale，opacity = 1
            // 使 tc 在 WAAPI startTime 之前就视觉就位（src 尺寸 + 位于 src 中心），无缝覆盖原迷你按钮
            tc.style.transform = `scale(${sxStart.toFixed(3)}, ${syStart.toFixed(3)})`;
            tc.style.opacity = '1';
            document.body.appendChild(tc);
            tc.animate([
                { transform: `translate(0, 0) scale(${sxStart.toFixed(3)}, ${syStart.toFixed(3)})`, opacity: 1, easing: 'cubic-bezier(0.3, 0.8, 0.4, 1)' },
                { transform: `translate(${fdx.toFixed(1)}px, ${fdy.toFixed(1)}px) scale(1, 1)`, opacity: 1 }
            ], { duration: dur, fill: 'forwards' });
            let handed = false;
            const handoff = () => {
                if (handed) return;
                handed = true;
                // [v9.30.0-fix14] 频闪根因（CSS transition 差异）：handoff 恢复 t.style.opacity 前
                // 临时禁用 transition + reflow，避免 .task-btn 的 opacity 0.2s transition 造成淡入
                const prevTransition = t.style.transition;
                t.style.transition = 'none';
                t.style.opacity = '';
                void t.offsetWidth;
                t.style.transition = prevTransition;
                tc.remove();
            };
            if (outClean) outClean.push(() => { if (!handed) handoff(); });
            return;
        }
        if (!src) {
            // 无源元素（结构差异）：目标元素后半程自行淡入
            t.animate([{ opacity: 0 }, { opacity: 1 }], { duration: Math.round(dur * 0.4), delay: Math.round(dur * 0.55), easing: 'ease-out', fill: 'forwards' });
            return;
        }
        const dx = (tRect.left + tRect.width / 2) - (src.left + src.width / 2);
        const dy = (tRect.top + tRect.height / 2) - (src.top + src.height / 2);
        let fc = null;
        if (!p.single) {
            // 源克隆：沿路径飞并淡出（轻微放大朝目标尺寸，上限 1.3 倍）
            fc = src.el.cloneNode(true);
            _placeFlightClone(fc, src);
            const s1 = Math.max(1, Math.min(1.3, tRect.height / (src.height || 1)));
            fc.animate([
                { transform: 'translate(0, 0) scale(1)', opacity: 1 },
                { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${s1.toFixed(3)})`, opacity: 0 }
            ], { duration: dur, easing: ease, fill: 'forwards' });
        }
        // 目标克隆：位于目标位，从源偏移处（轻微缩小朝源尺寸，下限 0.7 倍）飞回
        const tc = t.cloneNode(true);
        _placeFlightClone(tc, tRect);
        const s0 = Math.max(0.7, Math.min(1, src.height / (tRect.height || 1)));
        if (p.single) {
            // [v9.xx] 单份标题：只保留目标克隆并全程可见 → 删除“先移动的淡影”，无重影/无颜色跳变
            _copyVisualStyles(tc, t); // 克隆脱离 .task-card.glass 祖先，补回白色文字
            const startTransform = `translate(${(-dx).toFixed(1)}px, ${(-dy).toFixed(1)}px) scale(${s0.toFixed(3)})`;
            tc.style.transform = startTransform;
            tc.style.opacity = '1';
            tc.animate([
                { transform: startTransform, opacity: 1 },
                { transform: 'translate(0, 0) scale(1)', opacity: 1 }
            ], { duration: dur, easing: ease, fill: 'forwards' });
        } else {
            tc.animate([
                { transform: `translate(${(-dx).toFixed(1)}px, ${(-dy).toFixed(1)}px) scale(${s0.toFixed(3)})`, opacity: 0 },
                { transform: 'translate(0, 0) scale(1)', opacity: 1 }
            ], { duration: dur, easing: ease, fill: 'forwards' });
        }
        if (outClean) outClean.push(() => { if (fc) fc.remove(); tc.remove(); });
    });
}

// 壳几何变形：动画 left/top/width/height（不缩放 → 圆角/背景渐变/边框零畸变）
function _morphShellGeometry(shell, fromRect, toRect, dur, ease) {
    if (!shell) return;
    shell.animate([
        { left: fromRect.left + 'px', top: fromRect.top + 'px', width: fromRect.width + 'px', height: fromRect.height + 'px' },
        { left: toRect.left + 'px', top: toRect.top + 'px', width: toRect.width + 'px', height: toRect.height + 'px' }
    ], { duration: dur, easing: ease, fill: 'forwards' });
}

// 从新旧渲染签名中检测“迷你→标准”升格的任务 id；仅当恰好一张升格时返回该 id（多张同时升格回退通用 FLIP）。
function _detectPromotion(prevSig, newSig) {
    if (!prevSig || !newSig) return null;
    const parse = sig => {
        const m = new Map();
        sig.split('|').forEach(s => {
            const i = s.lastIndexOf(':');
            if (i > 0) m.set(s.slice(0, i), s.slice(i + 1));
        });
        return m;
    };
    const prev = parse(prevSig);
    const curr = parse(newSig);
    let promoted = null, count = 0;
    curr.forEach((state, id) => {
        if (state === 's' && prev.get(id) === 'm') { promoted = id; count++; }
    });
    return count === 1 ? promoted : null;
}

// [v9.29.5] 检测“标准→迷你”退回（长按升格到期/停止运行）：仅当恰好一张退回时返回该 id
function _detectDemotion(prevSig, newSig) {
    if (!prevSig || !newSig) return null;
    const parse = sig => {
        const m = new Map();
        sig.split('|').forEach(s => {
            const i = s.lastIndexOf(':');
            if (i > 0) m.set(s.slice(0, i), s.slice(i + 1));
        });
        return m;
    };
    const prev = parse(prevSig);
    const curr = parse(newSig);
    let demoted = null, count = 0;
    curr.forEach((state, id) => {
        if (state === 'm' && prev.get(id) === 's'
            && !(typeof runningTasks !== 'undefined' && runningTasks.has(id))) {
            demoted = id; count++;
        }
    });
    return count === 1 ? demoted : null;
}

// [v9.29.5] 覆盖模式：重渲染前对“即将被覆盖”的卡做快照并播放退场动画（innerHTML 替换后真卡即隐藏，幽灵接管观感）。
// 两种语义风格：
//   mode='fade'  → 长按升格：轻柔淡出（无“被推开”语义，周围卡零位移）
//   mode='slide' → 开始持续任务：下滑滑出（延续旧“被挤走”观感，仅作用于被覆盖卡）
// 幽灵保留毛玻璃原样（仅位移/淡出，不缩放，性能安全）。
function _animateCoveredCardsAway(container, coveredIds, dur, easing, mode) {
    if (!container || !coveredIds || coveredIds.size === 0) return;
    const ghosts = [];
    coveredIds.forEach(id => {
        const el = _findCardEl(container, id);
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) return;
        ghosts.push({ ghost: _makeCardGhost(el, rect, { keepGlass: true }), h: rect.height });
    });
    if (ghosts.length === 0) return;
    ghosts.forEach((g, i) => {
        if (mode === 'slide') {
            const dist = Math.max(40, g.h * 0.9); // 下滑约一个卡高，表达“被长大卡片盖下去”
            g.ghost.animate([
                { transform: 'translateY(0)', opacity: 1 },
                { transform: `translateY(${dist}px)`, opacity: 0 }
            ], { duration: dur, easing: easing, delay: i * 30, fill: 'forwards' });
        } else {
            g.ghost.animate([
                { opacity: 1 },
                { opacity: 0 }
            ], { duration: dur, easing: easing || 'ease-out', delay: i * 20, fill: 'forwards' });
        }
        setTimeout(() => g.ghost.remove(), dur + i * 30 + 80);
    });
}

// [v9.29.4] 预测量某卡在“最终布局”中将占据的位置（视口坐标），供升格一阶段移动动画使用。
// 创建一个同类名、同宽度的隐藏测量容器，渲染最终列表并读取目标卡的矩形，再映射到真实容器坐标——
// 从而在不触发可见重渲染的前提下，让一阶段就知道“标准卡将出现在哪里”。
function _measureCardRectInFinalLayout(container, finalTaskList, options, taskId) {
    if (!container) return null;
    const containerRect = container.getBoundingClientRect();
    const measurer = document.createElement('div');
    measurer.className = container.className; // 同 grid CSS（列数/间距/子行跨度）→布局与真实容器一致
    measurer.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;left:-9999px;top:0;';
    measurer.style.width = containerRect.width + 'px';
    // [v9.29.5] 覆盖模式：测量容器渲染完整列表，_applyExplicitGridLayout 会隐藏被覆盖的卡
    measurer.innerHTML = renderTaskCards(finalTaskList, options);
    document.body.appendChild(measurer);
    _liftRunningCardsInGrid(measurer);
    _applyExplicitGridLayout(measurer, finalTaskList, options);
    let rect = null;
    const targetEl = _findCardEl(measurer, taskId);
    if (targetEl) {
        const r = targetEl.getBoundingClientRect();
        const mRect = measurer.getBoundingClientRect();
        rect = { // 测量容器内的相对位置 → 映射到真实容器的视口坐标
            left: containerRect.left + (r.left - mRect.left),
            top: containerRect.top + (r.top - mRect.top),
            width: r.width,
            height: r.height
        };
    }
    measurer.remove();
    return rect;
}

// 升格动画主流程。newSig 由 renderTaskList 传入，动画结束后由本函数写入签名。
// [v9.29.5] 双场景分流：
// · 长按升格（pinned）：单阶段原地膨胀——迷你幽灵（无缝起点）+ 放大幽灵（真实内容）同步长大，
//   被覆盖卡轻柔淡出，其他卡零位移；
// · 开始持续任务（running）：两阶段——阶段1 迷你卡飞行到标准卡将出现的位置，阶段2 放大登场 + 列表重排 FLIP + 被覆盖卡下滑退场。
function _animateTaskPromotion(container, containerId, promotedId, finalTaskList, options, newSig) {
    // [v9.29.5] 节奏体系：位移类全部走统一 MOTION 匀速常量；本函数仅保留“变形”类专属时长
    const GROW_DUR = 420;
    const GROW_EASE = MOTION_SPRING;
    const MOVE_DUR = 400;
    const MOVE_EASE = MOTION_SPRING;
    const PUSH_STAGGER = 30;
    const COVER_FADE_DUR = 260;   // 长按升格：被覆盖卡轻柔淡出
    const COVER_SLIDE_DUR = 540;  // 开始任务：被覆盖卡下滑（短距离固定时长，强调“被盖下去”的分量感）
    _promotionInProgress.add(containerId);

    // [v9.31.0] scope 由 options.pinScope 传入；_isRecentGrid 用于跳过分类任务不需要的 region 截取
    const _pinScope = options.pinScope || 'recent';
    const _isRecentGrid = container.classList.contains('recent-tasks-grid');
    const _isPinPromotion = PINNED_MINI_CARDS[_pinScope].has(promotedId);
    const _layoutInfo = _computeGridLayout(finalTaskList, _getGridColumnCount(container), !!options.miniForNotRunning, _pinScope);

    // ==================== 分支 A：长按升格（覆盖模式，原地膨胀） ====================
    if (_isPinPromotion) {
        const miniEl = _findCardEl(container, promotedId);
        const miniRect = miniEl ? miniEl.getBoundingClientRect() : null;
        // [v9.30.0] 元素级共享过渡：重渲染前快照迷你卡共享元素矩形
        const _miniPartsA = _capturePartRects(miniEl, MORPH_PAIRS_PROMOTE, null);
        // 被覆盖卡轻柔淡出（无“被推开”语义）；真卡随 innerHTML 替换被隐藏，幽灵接管观感
        _animateCoveredCardsAway(container, _layoutInfo.covered, COVER_FADE_DUR, 'ease-out', 'fade');
        // [v9.31.0] 分类任务区不走 region 截取（visibleTasks 已截取）；拼 prefix（宠物）
        const _renderList = _isRecentGrid ? _truncateTasksByRegions(finalTaskList, _getRecentTaskDisplayCount(container), options.miniForNotRunning) : finalTaskList;
        container.innerHTML = (options.prefix || '') + renderTaskCards(_renderList, options);
        _liftRunningCardsInGrid(container);
        _applyExplicitGridLayout(container, _renderList, options);
        const stdEl = _findCardEl(container, promotedId);
        let morphShellA = null, residualGhostA = null;
        const morphCleanA = [];
        if (stdEl && miniRect && miniRect.width > 4 && miniRect.height > 4) {
            const stdRect = stdEl.getBoundingClientRect();
            if (stdRect.width > 4 && stdRect.height > 4) {
                // [v9.30.0] 元素级共享过渡（PPT Morph v2）：
                // 壳几何变形（left/top/width/height，不缩放 → 背景圆角零畸变）；
                // 共享元素（标题/分类/按钮）独立飞行+交叉渐变（文字永不缩放，零拉伸）；
                // 剩余内容（状态/参数行等）50% 进度浮现
                morphShellA = _makeCardGhost(miniEl, miniRect);
                _ghostAsShell(morphShellA);
                _morphShellGeometry(morphShellA, miniRect, stdRect, GROW_DUR, GROW_EASE);
                residualGhostA = _makeContentGhost(stdEl, stdRect, MORPH_PAIRS_PROMOTE.map(p => p.to));
                residualGhostA.animate([
                    { opacity: 0 },
                    { opacity: 1 }
                ], { duration: 220, delay: Math.round(GROW_DUR * 0.5), easing: 'ease-out', fill: 'forwards' });
                _flyMorphParts(_miniPartsA, MORPH_PAIRS_PROMOTE, stdEl, GROW_DUR, GROW_EASE, morphCleanA);
            }
            stdEl.style.opacity = '0'; // 真卡先隐藏，由壳+飞行克隆+揭示层接管呈现
        }
        // 变形结束：幽灵与真卡同帧瞬时交接（不重叠叠加，杜绝闪烁）
        // [v9.30.0-fix8] 交接缓冲加大：动画 startTime 异步生效，主线程忙时延迟 >20ms，+20ms 会让外层兜底
        // 在 tc 弹性回弹未落定（scaleX≠1）时强制交接→频闪。改为等待动画确定结束后（by onfinish 精确交接优先），
        // 外层 +150ms 兜底仅清理壳/揭示层（fill:'forwards' 保持态），不再与回弹中的 tc 竞争。
        setTimeout(() => {
            if (stdEl) stdEl.style.opacity = '';
            morphCleanA.forEach(fn => fn());
            if (morphShellA) morphShellA.remove();
            if (residualGhostA) residualGhostA.remove();
        }, GROW_DUR + 150);
        setTimeout(() => {
            _recentRenderSig.set(containerId, newSig);
            _promotionInProgress.delete(containerId);
        }, GROW_DUR + COVER_FADE_DUR + 80);
        return;
    }

    // ==================== 分支 B：飞升动画（开始持续任务）——飞行→放大→重排 FLIP + 被覆盖卡下滑 ====================
    // [v9.29.5] 【飞升动画】开始任务的升格动画独立实现，与长按升格（flyGrow 元素级共享过渡）彻底区分，不再调整。
    // ---- 阶段1：迷你卡从排序位移动到标准卡将出现的位置（取消“返回原位”的逆过程）----
    // 幽灵承载移动（真卡 visibility:hidden 留守格子→其他卡一阶段纹丝不动）；幽灵仅位移→保留毛玻璃。
    // 目标位置由等宽隐藏测量容器预先测得＝“标准卡在最终布局将出现的地方”；二阶段标准卡从那里“长大”，视觉无缝。
    let moveGhost = null;
    const miniEl = _findCardEl(container, promotedId);
    if (miniEl) {
        const miniRect = miniEl.getBoundingClientRect();
        const stdRect = (miniRect.width > 4 && miniRect.height > 4)
            ? _measureCardRectInFinalLayout(container, finalTaskList, options, promotedId)
            : null;
        if (stdRect) {
            moveGhost = _makeCardGhost(miniEl, miniRect, { keepGlass: true });
            miniEl.style.visibility = 'hidden'; // 真卡留守格子（其他卡一阶段不动），幽灵接管移动
            const dx = (stdRect.left + stdRect.width / 2) - (miniRect.left + miniRect.width / 2);
            const dy = (stdRect.top + stdRect.height / 2) - (miniRect.top + miniRect.height / 2);
            moveGhost.animate([
                { transform: 'translate(0, 0)' },
                { transform: `translate(${dx}px, ${dy}px)` }
            ], { duration: MOVE_DUR, easing: MOVE_EASE, fill: 'forwards' });
        } else if (miniRect.width > 4 && miniRect.height > 4) {
            // 测量失败兜底：降级为原地缩小淡出，避免卡片“凭空消失”
            _prepareCardForScale(miniEl, miniRect);
            miniEl.style.transformOrigin = 'center';
            miniEl.animate([
                { transform: 'scale(1)', opacity: 1 },
                { transform: 'scale(0.3)', opacity: 0 }
            ], { duration: MOVE_DUR, easing: 'ease-in', fill: 'forwards' });
        }
    }

    // ---- 阶段2：移动结束后一次性重渲染——标准卡放大登场 + 列表重排 FLIP + 被覆盖卡下滑退场 ----
    setTimeout(() => {
        // 移动幽灵→放大幽灵交接：交叉淡化，形成“抵达→绽放长大”
        if (moveGhost) {
            moveGhost.animate([
                { opacity: 1 },
                { opacity: 0 }
            ], { duration: 140, easing: 'ease-out', fill: 'forwards' });
            setTimeout(() => moveGhost.remove(), 160);
        }
        const livePositions = _captureCardPositions(container); // 阶段1未重排，此处即原始位置
        // [v9.29.5] 在重渲染前缓存迷你卡尺寸（innerHTML 替换后 miniEl 脱离 DOM，rect 归零）
        const _miniRectPre = miniEl ? miniEl.getBoundingClientRect() : null;
        // [v9.29.5] 覆盖模式：被覆盖卡在重渲染前做快照，下滑退场（不再从列表过滤、无末端挤出消失）
        _animateCoveredCardsAway(container, _layoutInfo.covered, COVER_SLIDE_DUR, MOTION_PUSH, 'slide');
        // [v9.31.0] 分类任务区不走 region 截取；拼 prefix（宠物）
        const _renderListB = _isRecentGrid ? _truncateTasksByRegions(finalTaskList, _getRecentTaskDisplayCount(container), options.miniForNotRunning) : finalTaskList;
        container.innerHTML = (options.prefix || '') + renderTaskCards(_renderListB, options);
        _liftRunningCardsInGrid(container);
        _applyExplicitGridLayout(container, _renderListB, options);

        const stdEl = _findCardEl(container, promotedId);
        let growGhost = null;
        // 放大起始比例 = 迷你卡/标准卡实际尺寸比：幽灵从迷你卡大小“无缝长大”（测量失败兜底 0.5）
        let miniScale = 0.5;
        if (stdEl && _miniRectPre) {
            const sr = stdEl.getBoundingClientRect();
            if (_miniRectPre.width > 4 && _miniRectPre.height > 4 && sr.width > 4 && sr.height > 4) {
                miniScale = Math.max(0.2, Math.min(1, (_miniRectPre.width / sr.width + _miniRectPre.height / sr.height) / 2));
            }
        }
        if (stdEl) {
            const stdRect = stdEl.getBoundingClientRect();
            if (stdRect.width > 4 && stdRect.height > 4) {
                growGhost = _makeCardGhost(stdEl, stdRect);
                growGhost.style.opacity = '0';
            }
            stdEl.style.opacity = '0'; // 真卡先隐藏，由幽灵接管放大过程
        }
        // 列表重排 FLIP 与放大同时启动（运行卡置顶引起的顺位移动），被覆盖卡（display:none）自动跳过
        // [v9.29.5] 匀速节奏：不再强制 540ms 固定时长，每张卡按自身距离算时长，仅保留无回弹曲线与错峰
        _flipAnimateCards(container, livePositions, { excludeId: promotedId, stagger: 30, easing: MOTION_PUSH });
        if (growGhost) {
            // 拆成两条独立动画：① transform 弹性曲线（放大到最大再自然回弹）；
            // ② opacity 单独线性快速淡入（绝不冲过头）
            growGhost.animate([
                { transform: `scale(${miniScale})` },
                { transform: 'scale(1)' }
            ], { duration: GROW_DUR, easing: GROW_EASE, fill: 'forwards' });
            growGhost.animate([
                { opacity: 0 },
                { opacity: 1 }
            ], { duration: Math.round(GROW_DUR * 0.45), easing: 'linear', fill: 'forwards' });
        }
        // 放大结束：幽灵与真卡同帧瞬时交接
        setTimeout(() => {
            if (stdEl) stdEl.style.opacity = '';
            if (growGhost) growGhost.remove();
        }, GROW_DUR + 20);
        // 守卫释放 + 写入签名：等最长的重排也结束（匀速模式下最长不超过 MOTION_MAX_DUR），避免签名过早写入导致动画中途被打断
        setTimeout(() => {
            _recentRenderSig.set(containerId, newSig);
            _promotionInProgress.delete(containerId);
        }, Math.max(GROW_DUR, MOTION_MAX_DUR) + PUSH_STAGGER * 4 + 80);
    }, MOVE_DUR);
}

// [v9.29.5] 退回动画（长按升格到期 / 停止运行）：标准卡幽灵原地缩回迷你卡位，
// 曾被覆盖的卡随幽灵缩小逐渐显露（错峰淡入）——升格原地膨胀的逆过程，周围卡零位移。
function _animateTaskDemotion(container, containerId, demotedId, finalTaskList, options, newSig) {
    const SHRINK_DUR = 380;
    const SHRINK_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)'; // 收回不弹（干脆利落）
    const REVEAL_DUR = 320;
    _promotionInProgress.add(containerId);

    const stdEl = _findCardEl(container, demotedId);
    const stdRect = stdEl ? stdEl.getBoundingClientRect() : null;
    // [v9.30.0] 元素级共享过渡：重渲染前快照标准卡共享元素矩形（降格 = 升格反向映射）
    const _stdPartsD = _capturePartRects(stdEl, MORPH_PAIRS_DEMOTE, null);
    // 重渲染前记录当前可见卡片：不在集合内的新卡 = 曾被覆盖、即将恢复的卡
    const prevVisibleIds = new Set();
    container.querySelectorAll('.task-card').forEach(el => {
        if (el.dataset.taskId && el.style.display !== 'none') prevVisibleIds.add(el.dataset.taskId);
    });

    // [v9.31.0] 分类任务区不走 region 截取；拼 prefix（宠物）
    const _isRecentGridD = container.classList.contains('recent-tasks-grid');
    const _renderListD = _isRecentGridD ? _truncateTasksByRegions(finalTaskList, _getRecentTaskDisplayCount(container), options.miniForNotRunning) : finalTaskList;
    container.innerHTML = (options.prefix || '') + renderTaskCards(_renderListD, options);
    _liftRunningCardsInGrid(container);
    _applyExplicitGridLayout(container, _renderListD, options);

    const miniEl = _findCardEl(container, demotedId);
    let shrinkGhost = null, shrinkResidual = null;
    const morphCleanD = [];
    if (stdEl && stdRect && stdRect.width > 4 && stdRect.height > 4 && miniEl) {
        const miniRect = miniEl.getBoundingClientRect();
        if (miniRect.width > 4 && miniRect.height > 4) {
            // [v9.30.0] 元素级共享过渡（升格逆过程）：壳几何变形缩回迷你矩形（不缩放），
            // 内容首段快速退场（飞行克隆接管共享元素），共享元素反向飞行交叉渐变
            shrinkGhost = _makeCardGhost(stdEl, stdRect);
            // [v9.30.0] 首段内容快速退场，共享元素由飞行克隆接管；背景图层保留（避免交接时背景突现）
            Array.from(shrinkGhost.children).forEach(c => {
                if (c.classList && c.classList.contains('task-card-bg')) return;
                c.animate(
                    [{ opacity: 1 }, { opacity: 0 }], { duration: 140, delay: 20, easing: 'ease-out', fill: 'forwards' });
            });
            _morphShellGeometry(shrinkGhost, stdRect, miniRect, SHRINK_DUR, SHRINK_EASE);
            miniEl.style.opacity = '0'; // 真迷你卡先隐藏，缩到底时同帧交接
            shrinkResidual = _makeContentGhost(miniEl, miniRect, MORPH_PAIRS_DEMOTE.map(p => p.to));
            shrinkResidual.animate([
                { opacity: 0 },
                { opacity: 1 }
            ], { duration: 180, delay: Math.round(SHRINK_DUR * 0.5), easing: 'ease-out', fill: 'forwards' });
            _flyMorphParts(_stdPartsD, MORPH_PAIRS_DEMOTE, miniEl, SHRINK_DUR, SHRINK_EASE, morphCleanD);
        }
    }
    // 恢复卡错峰淡入：随幽灵缩小逐渐显露（先设初始态→一次回流→同帧启动，防卡顿）
    const revealed = [];
    container.querySelectorAll('.task-card').forEach(el => {
        const id = el.dataset.taskId;
        if (!id || id === demotedId || prevVisibleIds.has(id)) return;
        if (el.style.display === 'none') return;
        el.style.transition = 'none';
        el.style.opacity = '0';
        revealed.push(el);
    });
    if (revealed.length > 0) {
        void container.offsetHeight;
        revealed.forEach((el, i) => {
            const delay = 60 + i * 25;
            el.style.transition = `opacity ${REVEAL_DUR}ms ease ${delay}ms`;
            el.style.opacity = '1';
            setTimeout(() => { el.style.transition = ''; el.style.opacity = ''; }, REVEAL_DUR + delay + 60);
        });
    }
    // 缩到底：幽灵与真迷你卡同帧交接
    // [v9.30.0-fix8] 同 A/B 分支：等待动画确定结束后由 onfinish 精确交接，外层仅作清理兜底
    setTimeout(() => {
        if (miniEl) miniEl.style.opacity = '';
        morphCleanD.forEach(fn => fn());
        if (shrinkGhost) shrinkGhost.remove();
        if (shrinkResidual) shrinkResidual.remove();
    }, SHRINK_DUR + 150);
    setTimeout(() => {
        _recentRenderSig.set(containerId, newSig);
        _promotionInProgress.delete(containerId);
    }, SHRINK_DUR + REVEAL_DUR + 100);
}

function renderTaskList(containerId, taskList, options = {}) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const isRecentGrid = container.classList.contains('recent-tasks-grid');
    // [v9.29.4] 升格动画进行中→跳过本次渲染，避免两阶段动画被云端回推/其他刷新打断
    if (isRecentGrid && _promotionInProgress.has(containerId)) return;
    if (taskList.length === 0) {
        // [v9.29.4] 仅当上次非空（签名变化）时才播放破碎，避免重复回推重播
        if (isRecentGrid && _recentRenderSig.get(containerId) !== '' && !_suppressShatter) {
            _shatterDisappearingMiniCards(container, []);
        }
        if (isRecentGrid) _recentRenderSig.set(containerId, '');
        container.innerHTML = `<div class="empty-message" style="color:var(--text-color-light)">暂无最近任务</div>`;
        return;
    }
    // [v9.18.2] 仅对最近任务区域：用 region 维度截取（防止运行卡+迷你卡混合时行数限制被破坏）
    // 1 个运行/标准卡 = 1 region；3 个迷你卡 = 1 region（< 3 也可占 1 region）
    // [v9.19.1] 透传 options.miniForNotRunning，让 _truncateTasksByRegions 区分两种模式
    // [v9.29.4] 扁平化：不再调用 _wrapCardsInRegions 包装，卡片直接作为 grid 子元素
    if (isRecentGrid) {
        const regionLimit = _getRecentTaskDisplayCount(container);
        taskList = _truncateTasksByRegions(taskList, regionLimit, options.miniForNotRunning);
        if (taskList.length === 0) {
            if (_recentRenderSig.get(containerId) !== '' && !_suppressShatter) {
                _shatterDisappearingMiniCards(container, []);
            }
            _recentRenderSig.set(containerId, '');
            container.innerHTML = `<div class="empty-message" style="color:var(--text-color-light)">暂无最近任务</div>`;
            return;
        }
    }
    // [v9.29.4] 渲染签名守卫：可见卡片清单未变 → 跳过破碎+FLIP（仅刷新内容），
    // 杜绝云端重复回推 / 动画进行中的重渲染导致的动画重播。
    const newSig = isRecentGrid ? _computeRecentRenderSig(taskList, options) : null;
    const prevSig = isRecentGrid ? _recentRenderSig.get(containerId) : undefined;
    // [v9.29.5-fix v2] 布局事件（旋转/分屏）：保留 FLIP 补位，但不走升降格专属动画；
    // 消失卡的退场从“碎裂”改为“下滑淡出”（布局语义，非完成/删除语义）
    const _resizeQuiet = isRecentGrid && _suppressResizeAnim;
    const shouldAnimate = isRecentGrid && (prevSig !== newSig);
    // [v9.29.4] 升格检测：某张卡由“迷你→标准”（长按升格/开始持续类任务）→ 走专属升格动画
    // [v9.29.5] 仅当可见集合无其他增删时才走专属动画；否则降级通用路径，避免其他卡的变化被吞掉
    if (shouldAnimate && !_resizeQuiet) {
        const _otherChange = (() => {
            const p = new Set(prevSig ? prevSig.split('|') : []);
            const n = new Set(newSig ? newSig.split('|') : []);
            let cnt = 0;
            p.forEach(s => { if (!n.has(s)) cnt++; });
            n.forEach(s => { if (!p.has(s)) cnt++; });
            return cnt > 2; // 一次升/降级恰好产生 2 条差异（旧态+新态）
        })();
        const promotedId = !_otherChange ? _detectPromotion(prevSig, newSig) : null;
        if (promotedId) {
            // [v9.29.5] 升格动画内部自行完成重渲染 + 动画 + 签名写入
            _animateTaskPromotion(container, containerId, promotedId, taskList, options, newSig);
            return;
        }
        // [v9.29.5] 退回检测：某张卡由“标准→迷你”（长按到期/停止运行）→ 原地缩回动画
        const demotedId = !_otherChange ? _detectDemotion(prevSig, newSig) : null;
        if (demotedId) {
            _animateTaskDemotion(container, containerId, demotedId, taskList, options, newSig);
            return;
        }
    }
    // FLIP 第一步（First）：仅在需要动画时记录存活卡片位置
    const oldPositions = shouldAnimate ? _captureCardPositions(container) : null;
    // [v9.29.5-fix v2] 退场动画按语义分流：布局事件→下滑淡出；数据事件（完成/删除）→破碎
    if (shouldAnimate) {
        if (_resizeQuiet) {
            _slideOutDisappearingMiniCards(container, taskList);
        } else if (!_suppressShatter) {
            _shatterDisappearingMiniCards(container, taskList);
        }
    }
    // [v9.29.5] 覆盖模式：渲染完整列表，无挤出过滤（被覆盖卡由 _applyExplicitGridLayout 静默隐藏）
    container.innerHTML = renderTaskCards(taskList, options);
    _liftRunningCardsInGrid(container);
    _applyExplicitGridLayout(container, taskList, options);
    // [v9.29.4] FLIP 最后一步（Invert + Play）：存活卡片丝滑补位到新位置
    // [v9.30.0-test] 补位/重排弃用匀速模型，固定 750ms：短位移（横移一格）不再因 240ms 下限显得飞快；
    // 庆祝让位窗口内再叠加 320ms 起步延迟（「爆发→徽章→补位」三拍不变）
    if (shouldAnimate) {
        const flipOpts = { duration: 750 };
        if (Date.now() - _lastCelebrationAt < 400) flipOpts.baseDelay = 320;
        _flipAnimateCards(container, oldPositions, flipOpts);
    }
    if (isRecentGrid) _recentRenderSig.set(containerId, newSig);
    // [v9.29.4] 扁平化子行布局：标准卡 grid-row:span 3 / 迷你卡占 1 子行，高度由 CSS 统一控制
}

// [v9.29.4] _wrapCardsInRegions 已移除：扁平化子行 Grid 布局不再需要 region 包装 div。
// 标准卡通过 CSS grid-row: span 3 占据与 3 张迷你卡等高的空间，
// 卡片按 DOM 顺序从左到右、从上到下排列（行优先 + dense 填充）。

// [v7.29.0] 分类统计弹窗（复用报告-分类视图detail弹窗）
function showCategoryStats(category, event) {
    event.stopPropagation();
    // 根据实际 transactions 判断 typeKey（避免任务类型字段缺失或混合场景误判）
    const catTx = (typeof transactions !== 'undefined' ? transactions : []).filter(tx => !tx.undone && (typeof getTransactionCategory === 'function' ? getTransactionCategory(tx) : (tx.category || '')) === category);
    const spendAmt = catTx.filter(tx => tx.type === 'spend' || (!tx.type && tx.amount < 0)).reduce((s, tx) => s + Math.abs(tx.amount || 0), 0);
    const earnAmt  = catTx.filter(tx => tx.type === 'earn'  || (!tx.type && tx.amount > 0)).reduce((s, tx) => s + Math.abs(tx.amount || 0), 0);
    const typeKey  = spendAmt > earnAmt ? 'spend' : 'earn';
    if (typeof showCategoryDetail === 'function') {
        showCategoryDetail(category, typeKey);
    }
}

// [v7.29.0] 按总时长对分类内任务一键排序，附 translate3d 动画
async function sortCategoryByTime(category, btnEl, event) {
    event.stopPropagation();
    const grid = btnEl.closest('.category-tasks')?.querySelector('.category-tasks-grid');
    if (!grid) return;
    const cards = Array.from(grid.querySelectorAll('.task-card'));
    if (cards.length < 2) { showToast('该分类任务不足两个，无需排序'); return; }

    // 统计近7天内每个 taskId 的时长（与统计弹窗保持一致）
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const timeMap = new Map();
    const allTx = (typeof transactions !== 'undefined' ? transactions : []).filter(tx => !tx.undone && (new Date(tx.timestamp).getTime() || 0) >= sevenDaysAgo);
    allTx.forEach(tx => {
        const key = tx.taskId || tx.id;
        if (key) timeMap.set(key, (timeMap.get(key) || 0) + Math.abs(tx.amount || 0));
    });

    // 找到该分类任务，按时长降序重排
    const catTasks = tasks.filter(t => t.category === category);
    catTasks.sort((a, b) => {
        const aIdx = a.sortIndex ?? 9999;
        const bIdx = b.sortIndex ?? 9999;
        if (aIdx !== bIdx) return aIdx - bIdx;
        return (b.isHabit ? 1 : 0) - (a.isHabit ? 1 : 0);
    });
    const sorted = [...catTasks].sort((a, b) => (timeMap.get(b.id) || 0) - (timeMap.get(a.id) || 0));
    const alreadySorted = catTasks.every((t, i) => t.id === sorted[i].id);
    if (alreadySorted) { showToast('已按近7天时长排序'); return; }

    // 获取每张卡片当前可视状态和位置
    const cardRects = cards.map(c => c.getBoundingClientRect());
    const oldIdOrder = cards.map(c => c.dataset.taskId);
    const newIdOrder = sorted.map(t => t.id);
    // 闪烁效果
    cards.forEach(c => c.classList.add('task-dragging'));
    await new Promise(r => setTimeout(r, 80));
    cards.forEach(c => c.classList.remove('task-dragging'));

    // 更新 sortIndex
    sorted.forEach((t, idx) => { t.sortIndex = idx; });
    saveLocalCache();
    if (isLoggedIn()) sorted.forEach(t => DAL.saveTask(t).catch(() => {}));

    // 重新渲染，然后对每张卡片补播位移动画
    updateCategoryTasks();
    requestAnimationFrame(() => {
        const newGrid = btnEl.closest('.category-tasks')?.querySelector('.category-tasks-grid');
        if (!newGrid) return;
        const newCards = Array.from(newGrid.querySelectorAll('.task-card'));
        newCards.forEach((newCard) => {
            const taskId = newCard.dataset.taskId;
            const oldIdx = oldIdOrder.indexOf(taskId);
            if (oldIdx < 0) return;
            const fromRect = cardRects[oldIdx];
            const toRect   = newCard.getBoundingClientRect();
            const dx = fromRect.left - toRect.left;
            const dy = fromRect.top  - toRect.top;
            if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
            newCard.style.transition = 'none';
            newCard.style.transform = `translate3d(${dx}px,${dy}px,0)`;
            // [v9.29.5] 统一匀速节奏：时长由位移距离决定，与最近任务网格补位同风格
            const _dur = (typeof _motionDuration === 'function') ? _motionDuration(Math.hypot(dx, dy)) : 280;
            const _ease = (typeof MOTION_SPRING !== 'undefined') ? MOTION_SPRING : 'cubic-bezier(0.34,1.56,0.64,1)';
            requestAnimationFrame(() => {
                newCard.style.transition = `transform ${_dur}ms ${_ease}`;
                newCard.style.transform = 'translate3d(0,0,0)';
            });
        });
    });
}

// [v7.29.0] 分类内联重命名
function startCategoryRename(category, btnEl, event) {
    event.stopPropagation();
    const header = btnEl.closest('.category-header');
    if (!header || header.classList.contains('editing')) return;
    header.classList.add('editing');
    const origOnclick = header.getAttribute('onclick');
    header.removeAttribute('onclick');
    const info = header.querySelector('.category-info');
    const colorStyle = header.querySelector('.category-color')?.style.backgroundColor || '#888';
    const toggle = header.querySelector('.category-toggle');
    if (toggle) toggle.style.visibility = 'hidden';
    info.innerHTML = `<div class="category-color" style="background-color:${colorStyle};flex-shrink:0"></div><input class="category-name-input" value="${escapeHtml(category)}" maxlength="30" autocomplete="off">`;
    const input = info.querySelector('.category-name-input');
    input.focus();
    input.select();
    // [v7.29.0] 安卓软键盘弹起时将输入框滚动进可视区
    // 用 focus + 400ms 延迟：键盘展开完毕后再测量并滚动，兼容 adjustResize/adjustPan 两种模式
    input.addEventListener('focus', () => {
        setTimeout(() => {
            try {
                const vpHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
                const rect = input.getBoundingClientRect();
                if (rect.bottom > vpHeight - 16) {
                    const scroller = document.getElementById('appScrollContainer');
                    const delta = rect.bottom - vpHeight + 60;
                    if (scroller) scroller.scrollBy({ top: delta, behavior: 'smooth' });
                    else window.scrollBy({ top: delta, behavior: 'smooth' });
                }
            } catch (e) {}
        }, 400);
    }, { once: true });
    let done = false;
    const finish = (save) => {
        if (done) return;
        done = true;
        header.classList.remove('editing');
        header.setAttribute('onclick', origOnclick);
        if (toggle) toggle.style.visibility = '';
        if (save) {
            const newName = input.value.trim();
            if (newName && newName !== category) { confirmCategoryRename(category, newName); return; }
        }
        updateCategoryTasks();
    };
    input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (e) => e.stopPropagation());
}

async function confirmCategoryRename(oldName, newName) {
    if (!newName || newName === oldName) { updateCategoryTasks(); return; }
    const allCats = new Set(tasks.map(t => t.category).filter(Boolean));
    if (allCats.has(newName)) { showToast('分类名称已存在'); updateCategoryTasks(); return; }
    const affected = tasks.filter(t => t.category === oldName);
    affected.forEach(t => { t.category = newName; });
    if (categoryColors.has(oldName)) {
        categoryColors.set(newName, categoryColors.get(oldName));
        categoryColors.delete(oldName);
    }
    if (collapsedCategories.has(oldName)) {
        collapsedCategories.delete(oldName);
        collapsedCategories.add(newName);
        saveCollapsedCategories(); // [v9.2.0] 改造 B: 本端持久化
    }
    try {
        // [v9.14.2] 重命名分类时同步云端统一 categoryOrderCloud（以及本地 categoryOrderLocal）中旧名→新名
        const replaceInOrderObj = (orderObj) => {
            if (!orderObj) return;
            ['earn', 'spend'].forEach(type => {
                if (orderObj[type]) {
                    const idx = orderObj[type].indexOf(oldName);
                    if (idx !== -1) orderObj[type][idx] = newName;
                }
            });
        };
        if (profileData) {
            replaceInOrderObj(profileData.categoryOrderCloud);
            replaceInOrderObj(profileData.categoryOrderLocal);
            if (profileData.categoryOrderLocalOnly) {
                localStorage.setItem('categoryOrderLocal', JSON.stringify(profileData.categoryOrderLocal));
            } else {
                DAL.saveProfile({ categoryOrderCloud: profileData.categoryOrderCloud }).catch(e => {
                    console.warn('[confirmCategoryRename] 云端 categoryOrderCloud 保存失败:', e.message);
                });
            }
        }
    } catch (e) {}
    if (isLoggedIn()) {
        for (const task of affected) {
            await DAL.saveTask(task).catch(e => console.error('[confirmCategoryRename] saveTask failed:', e));
        }
    }
    saveLocalCache();
    updateCategoryTasks();
    showToast(`已重命名为“${newName}”`);
}

// [v9.29.1] 滚动显现已移除，卡片直接显示
