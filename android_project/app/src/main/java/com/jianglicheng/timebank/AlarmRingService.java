package com.jianglicheng.timebank;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;
import androidx.core.content.ContextCompat;

/**
 * [v9.45.0] 应用内闹钟响铃服务（唯一发声源）
 *
 * 设计目标（替代旧「系统通知发声」方案）：
 * 1. 铃声由本进程自己播放（MediaPlayer），通知渠道设为静音，通知只做展示；
 * 2. 全程只存在一个 MediaPlayer 实例：重复触发不会叠加、不会越响越大；
 * 3. 停止入口统一：通知「停止」/ 全屏界面「停止」/ Activity 销毁 / 任务被移除 / JS 结束睡眠，
 *    任意一条都会走到 {@link #stopRinging(String)}，声音一定能停；
 * 4. 音频优先取 assets/alarm/radar.*（用户自备的官方闹铃），缺失时回退 res/raw/tb_alarm_ring.wav 占位音频。
 */
public class AlarmRingService extends Service {
    private static final String TAG = "TimeBankAlarmRing";

    public static final String ACTION_START = "com.jianglicheng.timebank.RING_START";
    public static final String ACTION_STOP = "com.jianglicheng.timebank.RING_STOP";
    public static final String ACTION_SNOOZE = "com.jianglicheng.timebank.RING_SNOOZE";

    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_MESSAGE = "message";
    public static final String EXTRA_ALARM_ID = "alarmId";
    public static final String EXTRA_SNOOZE_MS = "snoozeMs";

    // [v7.19.0] 与 app-sleep.js / app-2.js 保持一致：1=任务达标 2=小睡 3=夜间睡眠
    public static final int ALARM_ID_TASK = 1;
    public static final int ALARM_ID_NAP = 2;
    public static final int ALARM_ID_SLEEP = 3;

    private static final String CHANNEL_ID = "tb_alarm_ring_channel_v3";
    private static final String CHANNEL_NAME = "时间银行闹钟（应用内响铃）";
    private static final int NOTIFICATION_ID_BASE = 7000;
    private static final long SNOOZE_DEFAULT_MS = 5 * 60 * 1000L;
    private static final long WAKE_LOCK_TIMEOUT_MS = 10 * 60 * 1000L;

    private static final String[] ASSET_CANDIDATES = {
            "alarm/radar.mp3", "alarm/radar.m4a", "alarm/radar.ogg", "alarm/radar.wav",
            "alarm/radar.aac", "alarm/radar.flac"
    };

    private static AlarmRingService sInstance;

    private MediaPlayer player;
    private PowerManager.WakeLock wakeLock;
    private int currentAlarmId = 0;
    private String currentTitle = "";
    private String currentMessage = "";

    public static int notifyIdFor(int alarmId) {
        return NOTIFICATION_ID_BASE + (alarmId > 0 ? alarmId : 0);
    }

    public static boolean isRinging() {
        return sInstance != null;
    }

    /** 停止某个闹钟的响铃（含通知）。服务未运行时只撤通知，避免无谓拉起前台服务。 */
    public static void stop(Context context, int alarmId) {
        try {
            if (sInstance != null) {
                Intent intent = new Intent(context, AlarmRingService.class);
                intent.setAction(ACTION_STOP);
                intent.putExtra(EXTRA_ALARM_ID, alarmId);
                context.startService(intent);
            }
        } catch (Exception e) {
            Log.e(TAG, "stop() deliver failed", e);
        }
        try {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(notifyIdFor(alarmId));
        } catch (Exception ignored) { }
    }

    /** 停止当前所有响铃（退出应用 / 任务被移除 / Activity 销毁时调用） */
    public static void stopAll(Context context) {
        try {
            if (sInstance != null) {
                Intent intent = new Intent(context, AlarmRingService.class);
                intent.setAction(ACTION_STOP);
                context.startService(intent);
            }
        } catch (Exception e) {
            Log.e(TAG, "stopAll() deliver failed", e);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        sInstance = this;
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            int id = intent != null ? intent.getIntExtra(EXTRA_ALARM_ID, 0) : 0;
            if (id <= 0 || id == currentAlarmId) {
                stopRinging("stop-action");
            } else {
                // 只停指定 id：不是当前这条就不动声音，只撤它的通知
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.cancel(notifyIdFor(id));
            }
            return START_NOT_STICKY;
        }

        if (ACTION_SNOOZE.equals(action)) {
            long delay = intent != null ? intent.getLongExtra(EXTRA_SNOOZE_MS, SNOOZE_DEFAULT_MS) : SNOOZE_DEFAULT_MS;
            snooze(Math.max(60 * 1000L, delay));
            stopRinging("snooze");
            return START_NOT_STICKY;
        }

        // ACTION_START（intent 为空时按 START_STICKY 重启处理，直接停掉，不空响）
        if (intent == null) {
            stopRinging("null-intent");
            return START_NOT_STICKY;
        }

        int alarmId = intent.getIntExtra(EXTRA_ALARM_ID, 0);
        String title = intent.getStringExtra(EXTRA_TITLE);
        String message = intent.getStringExtra(EXTRA_MESSAGE);
        currentAlarmId = alarmId;
        currentTitle = title != null ? title : "⏰ 时间提醒";
        currentMessage = message != null ? message : "";

        Notification notification = buildNotification();
        startForeground(notifyIdFor(alarmId), notification);

        // 单一播放器：已经在响就只更新文案，绝不新建第二个（防叠加）
        if (player == null) {
            startPlayer();
        }
        acquireWakeLock();
        launchRingUi();

        Log.d(TAG, "ringing alarmId=" + alarmId + " title=" + currentTitle);
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // [v9.45.0] 用户把应用从最近任务划掉 → 立刻停声
        Log.d(TAG, "onTaskRemoved → stop ringing");
        stopRinging("task-removed");
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        releasePlayer();
        releaseWakeLock();
        sInstance = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ================= 发声 =================

    private void startPlayer() {
        MediaPlayer mp = new MediaPlayer();
        try {
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build());
            AssetFileDescriptor afd = openAlarmAsset();
            if (afd != null) {
                mp.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
                try { afd.close(); } catch (Exception ignored) { }
            } else {
                AssetFileDescriptor raw = getResources().openRawResourceFd(R.raw.tb_alarm_ring);
                mp.setDataSource(raw.getFileDescriptor(), raw.getStartOffset(), raw.getLength());
                try { raw.close(); } catch (Exception ignored) { }
            }
            mp.setLooping(true);          // 循环响，直到有人按下停止
            mp.setVolume(0.9f, 0.9f);     // 固定播放增益，不碰系统音量
            mp.prepare();
            mp.start();
            player = mp;
            Log.d(TAG, "player started");
        } catch (Exception e) {
            Log.e(TAG, "startPlayer failed", e);
            try { mp.release(); } catch (Exception ignored) { }
            player = null;
        }
    }

    /** 优先 assets/alarm/radar.*（官方闹铃），缺失返回 null 走占位音频 */
    private AssetFileDescriptor openAlarmAsset() {
        for (String name : ASSET_CANDIDATES) {
            try {
                return getAssets().openFd(name);
            } catch (Exception ignored) { }
        }
        return null;
    }

    private void releasePlayer() {
        if (player != null) {
            try { if (player.isPlaying()) player.stop(); } catch (Exception ignored) { }
            try { player.release(); } catch (Exception ignored) { }
            player = null;
        }
    }

    private void stopRinging(String reason) {
        Log.d(TAG, "stopRinging reason=" + reason);
        releasePlayer();
        releaseWakeLock();
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(notifyIdFor(currentAlarmId));
        } catch (Exception ignored) { }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        stopSelf();
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    // [v9.45.0] 闹钟需要点亮屏幕：部分 OEM（荣耀/小米等）不会为普通应用自动亮屏，
                    // FULL_WAKE_LOCK + ACQUIRE_CAUSES_WAKEUP 是唯一稳定可用的方式。
                    wakeLock = pm.newWakeLock(
                            PowerManager.FULL_WAKE_LOCK
                                    | PowerManager.ACQUIRE_CAUSES_WAKEUP
                                    | PowerManager.ON_AFTER_RELEASE,
                            "TimeBank:AlarmRing");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
            }
        } catch (Exception e) {
            Log.e(TAG, "acquireWakeLock failed", e);
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) { }
    }

    // ================= 通知（静音，仅展示 + 停止入口） =================

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("应用内闹钟响铃：铃声由应用播放，通知本身静音");
        channel.setSound(null, null);        // 通知不出声，声音只由 MediaPlayer 发
        channel.enableVibration(false);
        channel.setShowBadge(false);
        channel.setBypassDnd(true);          // 已获勿扰访问时生效
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(channel);

        // 旧的高优闹钟通知渠道（走系统铃声发声）已废弃：删除以清理残留通知
        try { nm.deleteNotificationChannel("tb_max_alarm_channel_v2"); } catch (Exception ignored) { }
        try { nm.deleteNotificationChannel("tb_max_alarm_channel"); } catch (Exception ignored) { }
    }

    private Notification buildNotification() {
        int alarmId = currentAlarmId;

        Intent fullIntent = new Intent(this, AlarmRingActivity.class);
        fullIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        fullIntent.putExtra(EXTRA_TITLE, currentTitle);
        fullIntent.putExtra(EXTRA_MESSAGE, currentMessage);
        fullIntent.putExtra(EXTRA_ALARM_ID, alarmId);
        PendingIntent fullPi = PendingIntent.getActivity(this, alarmId, fullIntent, pendingFlags());

        Intent stopIntent = new Intent(this, AlarmRingService.class);
        stopIntent.setAction(ACTION_STOP);
        stopIntent.putExtra(EXTRA_ALARM_ID, alarmId);
        PendingIntent stopPi = PendingIntent.getService(this, 1000 + alarmId, stopIntent, pendingFlags());

        Intent snoozeIntent = new Intent(this, AlarmRingService.class);
        snoozeIntent.setAction(ACTION_SNOOZE);
        snoozeIntent.putExtra(EXTRA_ALARM_ID, alarmId);
        snoozeIntent.putExtra(EXTRA_SNOOZE_MS, SNOOZE_DEFAULT_MS);
        PendingIntent snoozePi = PendingIntent.getService(this, 2000 + alarmId, snoozeIntent, pendingFlags());

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        Icon smallIcon = Icon.createWithResource(this, R.mipmap.ic_launcher);
        builder.setContentTitle(currentTitle)
                .setContentText(currentMessage)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setCategory(Notification.CATEGORY_ALARM)
                .setPriority(Notification.PRIORITY_MAX)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true)      // 同一条通知重复下发不再反复提醒
                .setContentIntent(fullPi)
                .setFullScreenIntent(fullPi, true)
                .addAction(new Notification.Action.Builder(smallIcon, "停止", stopPi).build())
                .addAction(new Notification.Action.Builder(smallIcon, "稍后提醒", snoozePi).build());

        return builder.build();
    }

    private int pendingFlags() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return flags;
    }

    // ================= 全屏界面 / 稍后提醒 =================

    private void launchRingUi() {
        try {
            Intent ui = new Intent(this, AlarmRingActivity.class);
            ui.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            ui.putExtra(EXTRA_TITLE, currentTitle);
            ui.putExtra(EXTRA_MESSAGE, currentMessage);
            ui.putExtra(EXTRA_ALARM_ID, currentAlarmId);
            startActivity(ui);
        } catch (Exception e) {
            // 后台启动 Activity 被系统拦截时，退回全屏通知（用户点通知即可进全屏界面）
            Log.e(TAG, "launchRingUi blocked, rely on fullScreenIntent", e);
        }
    }

    private void snooze(long delayMs) {
        try {
            int alarmId = currentAlarmId;
            Intent intent = new Intent(this, AlarmReceiver.class);
            intent.setAction("com.jianglicheng.timebank.ALARM_TRIGGER_" + alarmId);
            intent.putExtra(EXTRA_TITLE, currentTitle);
            intent.putExtra(EXTRA_MESSAGE, currentMessage);
            intent.putExtra(EXTRA_ALARM_ID, alarmId);
            PendingIntent pi = PendingIntent.getBroadcast(this, alarmId, intent, pendingFlags());

            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            long triggerAt = System.currentTimeMillis() + delayMs;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
            } else {
                am.setExact(AlarmManager.RTC_WAKEUP, triggerAt, pi);
            }
            Log.d(TAG, "snoozed alarmId=" + alarmId + " delay=" + delayMs);
        } catch (Exception e) {
            Log.e(TAG, "snooze failed", e);
        }
    }

    /** 供 AlarmReceiver 使用：统一用前台服务拉起响铃 */
    public static void start(Context context, String title, String message, int alarmId) {
        Intent intent = new Intent(context, AlarmRingService.class);
        intent.setAction(ACTION_START);
        intent.putExtra(EXTRA_TITLE, title);
        intent.putExtra(EXTRA_MESSAGE, message);
        intent.putExtra(EXTRA_ALARM_ID, alarmId);
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (Exception e) {
            Log.e(TAG, "startForegroundService failed", e);
        }
    }
}
