package com.jianglicheng.timebank;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

public class BootReceiver extends BroadcastReceiver {
    private static final String SETTINGS_PREFS = "TimeBankSettings";
    private static final String KEY_BOOT_AUTO_START_ENABLED = "bootAutoStartEnabled";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            SharedPreferences prefs = context.getSharedPreferences(SETTINGS_PREFS, Context.MODE_PRIVATE);
            // [权限管理调查] 唯一权威源：SharedPreferences（由 WebAppInterface.setBootAutoStartEnabled
            // 用 commit() 同步落盘）。默认 true 与 WebAppInterface/JS 默认值保持一致。
            boolean bootAutoStartEnabled = prefs.getBoolean(KEY_BOOT_AUTO_START_ENABLED, true);
            android.util.Log.d("TimeBank", "[Boot] bootAutoStartEnabled=" + bootAutoStartEnabled);
            if (!bootAutoStartEnabled) {
                return;
            }

            // 开机后启动主 Activity，触发 checkReminders
            Intent i = new Intent(context, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(i);
                android.util.Log.d("TimeBank", "[Boot] MainActivity started");
            } catch (Exception e) {
                // Android 10+ 后台启动 Activity 受限，厂商 ROM 也可能拦截；记录以便真机排查
                android.util.Log.e("TimeBank", "[Boot] startActivity blocked", e);
            }
        }
    }
}