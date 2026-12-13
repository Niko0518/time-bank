package com.jianglicheng.timebank;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;

import org.json.JSONObject;

public class AlarmReceiver extends BroadcastReceiver {
    // [v9.42.x-sync] 睡眠类闹钟的固定 ID（与 www/js/app-sleep.js 的 ALARM_ID_NAP / ALARM_ID_SLEEP 一致）
    private static final int ALARM_ID_NAP = 2;
    private static final int ALARM_ID_SLEEP = 3;

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        android.util.Log.d("TimeBank", "AlarmReceiver received action: " + action);
        boolean isAlarmTrigger = action != null && action.startsWith("com.jianglicheng.timebank.ALARM_TRIGGER");

        // [v7.9.3] 使用 startsWith 匹配所有闹钟 action (ALARM_TRIGGER, ALARM_TRIGGER_1, ALARM_TRIGGER_2 等)
        if (action != null && isAlarmTrigger) {
            String title = intent.getStringExtra("title");
            String message = intent.getStringExtra("message");
            int alarmId = intent.getIntExtra("alarmId", 0);

            // [v9.42.x-sync] 睡眠类闹钟只允许在发起端本机发声。
            // 非发起端（本机 sleepState.remoteAdopted=true）即便 AlarmManager 里还留有旧构建排定的
            // PendingIntent，也在触发点直接丢弃 —— 铃声、振动、通知一律不出现。
            if ((alarmId == ALARM_ID_NAP || alarmId == ALARM_ID_SLEEP) && isRemoteAdoptedSleep(context)) {
                android.util.Log.d("TimeBank", "[Sleep] 非发起端忽略睡眠闹钟 id=" + alarmId);
                return;
            }

            android.util.Log.d("TimeBank", "Ring alarm: " + title + " (alarmId=" + alarmId + ")");

            // [v9.45.0] 应用内闹钟：铃声由本进程自己播放（唯一发声源），通知静音只做展示。
            // 不再走「系统通知渠道声音」——那条路没法停止、还会叠音。
            AlarmRingService.start(context, title, message, alarmId);

            // 高强度提醒统一额外振动（一次性，不循环）
            vibrateDevice(context);
            return;
        }

        if (action != null && action.equals("com.jianglicheng.timebank.SHOW_NOTIFICATION")) {
            String title = intent.getStringExtra("title");
            String message = intent.getStringExtra("message");
            showNotification(context, title, message);
        }
    }

    // [v9.42.x-sync] 读取本机睡眠状态，判断当前睡眠是否由其他设备发起（本机只是状态接管端）
    // 数据来源：WebAppInterface.saveSleepStateNative 写入的 TimeBankSettings / sleepState
    private boolean isRemoteAdoptedSleep(Context context) {
        try {
            SharedPreferences prefs = context.getSharedPreferences("TimeBankSettings", Context.MODE_PRIVATE);
            String json = prefs.getString("sleepState", "");
            if (json == null || json.isEmpty()) return false;
            return new JSONObject(json).optBoolean("remoteAdopted", false);
        } catch (Exception e) {
            return false;   // 解析失败按"发起端"处理，不误伤本机正常闹钟
        }
    }

    // [v7.9.3] 振动设备
    private void vibrateDevice(Context context) {
        try {
            Vibrator vibrator;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vibratorManager = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                vibrator = vibratorManager.getDefaultVibrator();
            } else {
                vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            }

            if (vibrator != null && vibrator.hasVibrator()) {
                // 振动模式: 等待100ms, 振动300ms, 等待200ms, 振动300ms, 等待200ms, 振动500ms
                long[] pattern = {100, 300, 200, 300, 200, 500};
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createWaveform(pattern, -1));
                } else {
                    vibrator.vibrate(pattern, -1);
                }
            }
        } catch (Exception e) {
            android.util.Log.e("TimeBank", "Vibrate error", e);
        }
    }

    /**
     * [v9.45.0] 普通通知（任务/系统/提醒文案）：只做展示，沿用 task_channel。
     * 闹钟已经不走这里，所以这里不再需要任何"高强度闹钟渠道"逻辑。
     */
    private void showNotification(Context context, String title, String message) {
        NotificationManager notificationManager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        String channelId = "task_channel";

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(channelId, "任务通知", NotificationManager.IMPORTANCE_DEFAULT);
            notificationManager.createNotificationChannel(channel);

            // 旧的高优闹钟渠道（系统铃声发声）已废弃：顺手删除，避免残留渠道继续响
            try { notificationManager.deleteNotificationChannel("tb_max_alarm_channel"); } catch (Exception ignored) { }
        }

        Intent appIntent = new Intent(context, MainActivity.class);
        // [批次5] 通知点击不再冷启动：CLEAR_TASK 会销毁整个任务栈，改 SINGLE_TOP 复用现有实例
        appIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(context, 0, appIntent, flags);

        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(context, channelId);
        } else {
            builder = new Notification.Builder(context);
        }

        builder.setContentTitle(title)
                .setContentText(message)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentIntent(pendingIntent)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true);

        notificationManager.notify(90000 + (int) (System.currentTimeMillis() % 10000), builder.build());
    }
}
