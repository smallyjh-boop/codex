package dev.qnapmusic.app

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Remembers why the app stopped, so that the settings can say it. Nothing is sent anywhere. */
class Crashes(private val context: Context) {
    private val file = File(context.filesDir, "crash.txt")
    private val prefs = context.getSharedPreferences("crashes", Context.MODE_PRIVATE)
    private val version = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull().orEmpty()

    /**
     * This version stopped before: play in the simplest way, which asks the least
     * of the device. A newer version tries everything again.
     */
    val gentle: Boolean

    init {
        // Crashes in the sound system leave no exception, only a song that never got going.
        val started = prefs.getLong(STARTED, 0)
        if (started != 0L && prefs.getString(NEWS, "").isNullOrEmpty()) {
            val why = if (Build.VERSION.SDK_INT >= 30) fromSystem(started) else "${time(started)} 刚开始播放就停了，系统没有说明原因"
            if (why.isNotEmpty()) prefs.edit().putString(NEWS, why).commit()
        }
        if (!prefs.getString(NEWS, "").isNullOrEmpty()) prefs.edit().putString(GENTLE, version).commit()
        gentle = prefs.getString(GENTLE, null) == version
        prefs.edit().remove(STARTED).commit()

        val usual = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            var cause: Throwable = error
            while (cause.cause != null) cause = cause.cause!!
            val own = cause.stackTrace.firstOrNull { "qnapmusic" in it.className }
            val places = (cause.stackTrace.take(4) + own).filterNotNull().distinct()
                .joinToString(" < ") { "${it.className.substringAfterLast('.')}.${it.methodName}:${it.lineNumber}" }
            val text = "${cause.toString().take(400)}（$places）"
            note(text)
            runCatching { prefs.edit().putString(NEWS, "${time(System.currentTimeMillis())} $text").commit() }
            usual?.uncaughtException(thread, error)
        }
    }

    fun note(text: String) {
        runCatching { file.writeText("${time(System.currentTimeMillis())} ${text.take(800)}") }
    }

    /** A song is about to start; [fine] follows when it plays or is not wanted any more. */
    fun starting() {
        if (prefs.getLong(STARTED, 0) == 0L) prefs.edit().putLong(STARTED, System.currentTimeMillis()).commit()
    }

    fun fine() {
        if (prefs.getLong(STARTED, 0) != 0L) prefs.edit().remove(STARTED).apply()
    }

    /** Why the app stopped the last time; said once, empty if it did not. */
    fun news(): String {
        val text = prefs.getString(NEWS, "").orEmpty()
        if (text.isEmpty()) return ""
        prefs.edit().remove(NEWS).commit()
        return "$text\nApp $version · Android ${Build.VERSION.RELEASE} · ${Build.MANUFACTURER} ${Build.MODEL}"
    }

    fun last(): String {
        val noted = runCatching { file.readText() }.getOrDefault("")
        return noted.ifEmpty { if (Build.VERSION.SDK_INT >= 30) fromSystem() else "" }
    }

    // Android 11 and later also know when it hung or ran out of memory.
    @androidx.annotation.RequiresApi(30)
    private fun fromSystem(since: Long = 0): String = runCatching {
        val manager = context.getSystemService(ActivityManager::class.java)
        val exit = manager.getHistoricalProcessExitReasons(null, 0, 5).firstOrNull { it.processName == context.packageName && it.timestamp >= since }
        val reason = when (exit?.reason) {
            ApplicationExitInfo.REASON_ANR -> "没有响应"
            ApplicationExitInfo.REASON_CRASH, ApplicationExitInfo.REASON_CRASH_NATIVE -> "崩溃"
            ApplicationExitInfo.REASON_LOW_MEMORY -> "系统内存不够"
            else -> return ""
        }
        "${time(exit.timestamp)} $reason ${exit.description.orEmpty().take(200)}"
    }.getOrDefault("")

    private fun time(at: Long) = SimpleDateFormat("MM-dd HH:mm", Locale.ROOT).format(Date(at))

    private companion object {
        const val STARTED = "started"
        const val NEWS = "news"
        const val GENTLE = "gentle"
    }
}
