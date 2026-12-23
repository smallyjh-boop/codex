package dev.qnapmusic.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import dev.qnapmusic.core.R

/** Shows the progress and keeps the app alive while songs are being saved. */
class SavingService : Service(), SavedSongs.Listener {
    private val saved get() = (application as MusicApp).saved
    private var shownAt = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.saving_channel), NotificationManager.IMPORTANCE_LOW)
        )
        saved.listeners.add(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Refused when the app is in the background: the download then simply has no notification.
        runCatching {
            ServiceCompat.startForeground(this, 7, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        }
        if (saved.total == 0) stopSelf()
        return START_NOT_STICKY
    }

    override fun onSaved(id: String?) {
        val now = System.currentTimeMillis()
        if (now - shownAt < 1000) return
        shownAt = now
        getSystemService(NotificationManager::class.java).notify(7, notification())
    }

    override fun onFinished(result: SavedSongs.Result) = stopSelf()

    // Android 15 allows six hours a day; the rest continues the next time the app is open.
    override fun onTimeout(startId: Int, fgsType: Int) = stopSelf()

    override fun onDestroy() {
        saved.listeners.remove(this)
        super.onDestroy()
    }

    private fun notification(): Notification = NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(android.R.drawable.stat_sys_download)
        .setContentTitle(getString(R.string.saving_progress, saved.done, saved.total))
        .setProgress(saved.total, saved.done, false)
        .setOngoing(true)
        .setSilent(true)
        .setContentIntent(
            PendingIntent.getActivity(
                this, 0, packageManager.getLaunchIntentForPackage(packageName), PendingIntent.FLAG_IMMUTABLE
            )
        )
        .build()

    companion object {
        private const val CHANNEL = "saving"

        fun start(context: Context) {
            runCatching { ContextCompat.startForegroundService(context, Intent(context, SavingService::class.java)) }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, SavingService::class.java))
        }
    }
}
