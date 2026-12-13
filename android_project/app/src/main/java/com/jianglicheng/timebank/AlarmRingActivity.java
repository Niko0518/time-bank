package com.jianglicheng.timebank;

import android.app.KeyguardManager;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * [v9.45.0] 应用内闹钟全屏响铃界面
 *
 * 只做两件事：展示（任务/提醒名称 + 当前时间）+ 停止/稍后。
 * 声音归 {@link AlarmRingService} 所有，本界面销毁不会留下"响不停"的残留：
 * - 点「停止」/「稍后提醒」→ 通知服务停止后 finish；
 * - 返回键 / 被划掉 / 界面销毁 → 同样走服务停止；
 * - 服务已被别处停止 → 界面在下一秒自动退出，不留死界面。
 */
public class AlarmRingActivity extends AppCompatActivity {

    private TextView clockView;
    private TextView titleView;
    private TextView messageView;
    private int alarmId;
    private SimpleDateFormat clockFormat;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean stopping = false;

    private final Runnable clockTick = new Runnable() {
        @Override
        public void run() {
            if (isFinishing()) return;
            if (clockView != null) {
                clockView.setText(clockFormat.format(new Date()));
            }
            // 声音已经被别处停掉（通知上的「停止」、任务被移除等）→ 界面同步退出
            if (!AlarmRingService.isRinging()) {
                finish();
                return;
            }
            handler.postDelayed(this, 500);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_alarm_ring);

        showOnLockScreen();
        hideSystemBars();

        alarmId = getIntent().getIntExtra(AlarmRingService.EXTRA_ALARM_ID, 0);
        String title = getIntent().getStringExtra(AlarmRingService.EXTRA_TITLE);
        String message = getIntent().getStringExtra(AlarmRingService.EXTRA_MESSAGE);

        // iOS 闹钟响铃页只显示「时:分」，不显示秒
        clockFormat = new SimpleDateFormat("HH:mm", Locale.getDefault());
        clockView = findViewById(R.id.ringClock);
        titleView = findViewById(R.id.ringTitle);
        messageView = findViewById(R.id.ringMessage);

        titleView.setText(title != null && !title.isEmpty() ? title : getString(R.string.alarm_ring_default_title));
        if (message != null && !message.isEmpty()) {
            messageView.setText(message);
            messageView.setVisibility(View.VISIBLE);
        } else {
            messageView.setVisibility(View.GONE);
        }

        findViewById(R.id.ringStop).setOnClickListener(v -> stopAndFinish());
        findViewById(R.id.ringSnooze).setOnClickListener(v -> snoozeAndFinish());

        // 进入时只做一次淡入（低调动效，不做缩放/位移）
        View content = findViewById(R.id.ringContent);
        content.setAlpha(0f);
        content.animate().alpha(1f).setDuration(260).start();

        handler.post(clockTick);
    }

    private void hideSystemBars() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            android.view.WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                controller.hide(android.view.WindowInsets.Type.statusBars()
                        | android.view.WindowInsets.Type.navigationBars());
                controller.setSystemBarsBehavior(
                        android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        }
    }

    private void showOnLockScreen() {
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
                if (km != null && km.isKeyguardLocked()) {
                    km.requestDismissKeyguard(this, null);
                }
            } catch (Exception ignored) { }
        }
    }

    private void stopAndFinish() {
        if (stopping) return;
        stopping = true;
        AlarmRingService.stop(this, alarmId);
        // 兜底：即使服务投递失败，也直接把当前响铃整体停掉
        AlarmRingService.stopAll(this);
        finish();
    }

    private void snoozeAndFinish() {
        if (stopping) return;
        stopping = true;
        try {
            android.content.Intent intent = new android.content.Intent(this, AlarmRingService.class);
            intent.setAction(AlarmRingService.ACTION_SNOOZE);
            intent.putExtra(AlarmRingService.EXTRA_ALARM_ID, alarmId);
            startService(intent);
        } catch (Exception ignored) {
            AlarmRingService.stop(this, alarmId);
        }
        finish();
    }

    @Override
    public void onBackPressed() {
        stopAndFinish();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        // [v9.45.0] Activity 销毁（退出应用 / 被划掉 / 被系统回收）→ 立刻停声
        if (!stopping) {
            AlarmRingService.stop(this, alarmId);
        }
        super.onDestroy();
    }
}
