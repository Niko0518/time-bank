package com.jianglicheng.timebank;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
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
        if (action != null && (isAlarmTrigger ||
                action.equals("com.jianglicheng.timebank.SHOW_NOTIFICATION"))) {

            String title = intent.getStringExtra("title");
            String message = intent.getStringExtra("message");
            int alarmId = intent.getIntExtra("alarmId", 0);

            // [v9.42.x-sync] 睡眠类闹钟只允许在发起端本机发声。
            // 非发起端（本机 sleepState.remoteAdopted=true）即便 AlarmManager 里还留有旧构建排定的
            // PendingIntent，也在触发点直接丢弃 —— 铃声、振动、通知一律不出现。
            if (isAlarmTrigger && (alarmId == ALARM_ID_NAP || alarmId == ALARM_ID_SLEEP) && isRemoteAdoptedSleep(context)) {
                android.util.Log.d("TimeBank", "[Sleep] 非发起端忽略睡眠闹钟 id=" + alarmId);
                return;
            }
            
            android.util.Log.d("TimeBank", "Showing alarm notification: " + title + " (alarmId=" + alarmId + ")");

            // [v7.19.0] 所有闹钟触发统一使用最大强度提醒
            boolean highPriority = isAlarmTrigger;
            showNotification(context, title, message, alarmId, highPriority);
            
            // [v7.19.0] 高强度提醒统一额外振动
            if (highPriority) {
                vibrateDevice(context);
            }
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

    private void showNotification(Context context, String title, String message, int alarmId, boolean highPriority) {
        NotificationManager notificationManager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        
        // [v7.19.0] 闹钟触发统一走高强度闹钟通道
        // [批次5] 高优渠道换 ID v2：渠道建好后再授权勿扰不会追溯生效，必须换 ID 重建（旧渠道在下方删除）
        String channelId = highPriority ? "tb_max_alarm_channel_v2" : "task_channel";
        String channelName = highPriority ? "Time Bank 强提醒闹钟" : "任务通知";

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            int importance = highPriority ? NotificationManager.IMPORTANCE_HIGH : NotificationManager.IMPORTANCE_DEFAULT;
            NotificationChannel channel = new NotificationChannel(channelId, channelName, importance);
            
            if (highPriority) {
                // 高优先级通道：启用振动和声音
                channel.enableVibration(true);
                channel.setVibrationPattern(new long[]{100, 300, 200, 300, 200, 500});
                Uri alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
                if (alarmSound == null) {
                    alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                }
                AudioAttributes audioAttributes = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build();
                channel.setSound(alarmSound, audioAttributes);
                channel.setBypassDnd(true); // 绕过勿扰模式
            }
            
            notificationManager.createNotificationChannel(channel);

            // [批次5] 旧渠道 tb_max_alarm_channel 废弃：其勿扰豁免无法追溯生效，删除避免残留重复渠道
            if (highPriority) {
                try { notificationManager.deleteNotificationChannel("tb_max_alarm_channel"); } catch (Exception ignored) {}
            }
        }

        Intent appIntent = new Intent(context, MainActivity.class);
        // [批次5] 通知点击不再冷启动：CLEAR_TASK 会销毁整个任务栈，改 SINGLE_TOP 复用现有实例
        appIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(context, alarmId, appIntent, flags);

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
                .setAutoCancel(true);
        
        // [v7.9.3] 高优先级通知额外设置
        if (highPriority) {
            builder.setPriority(Notification.PRIORITY_MAX);
            builder.setDefaults(Notification.DEFAULT_ALL);
            builder.setVibrate(new long[]{100, 300, 200, 300, 200, 500});
            Uri alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (alarmSound == null) {
                alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            }
            builder.setSound(alarmSound);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                builder.setCategory(Notification.CATEGORY_ALARM);
                builder.setVisibility(Notification.VISIBILITY_PUBLIC);
            }
            // 使用固定 ID 以便可以更新/取消
            int notifyId = alarmId > 0 ? alarmId : (int) System.currentTimeMillis();
            notificationManager.notify(notifyId, builder.build());
        } else {
            notificationManager.notify((int)System.currentTimeMillis(), builder.build());
        }
    }
}