package dev.qnapmusic.app

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Remembers why the app stopped, so that the settings can say it. Nothing is sent anywhere. */
class Crashes(private val context: Context) {
    private val file = File(context.filesDir, "crash.txt")
    private val prefs = context.getSharedPreferences("crashes", Context.MODE_PRIVATE)
    private val version = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull().orEmpty()

    /** Play in a simple way that asks little of the device: this version stopped before, or the system is old. */
    val gentle: Boolean

    /**
     * An old system on which the app stopped: only what music needs. No notification,
     * nothing but MP3 from the NAS, the page drawn without the graphics chip. Stays
     * so for newer versions, or each of them would stop once.
     */
    val bare: Boolean

    /** The system could not draw the notification; it gets the plainest one. */
    @Volatile
    var refused = false
        private set

    init {
        // Being replaced by a newer version stops the app, too.
        val renewed = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime }.getOrDefault(0)
        // Crashes in the sound system leave no exception, only a song that never got going.
        val started = maxOf(prefs.getLong(STARTED, 0), prefs.getLong(OPENED, 0))
        if (started > renewed && prefs.getString(NEWS, "").isNullOrEmpty()) {
            val why = if (Build.VERSION.SDK_INT >= 30) fromSystem(started) else {
                val doing = if (prefs.getLong(STARTED, 0) != 0L) "刚开始播放" else "刚打开"
                "${time(started)} ${doing}就停了。${fromLog(started).ifEmpty { "系统没有说明原因" }}"
            }
            if (why.isNotEmpty()) prefs.edit().putString(NEWS, why).commit()
        }
        // Later in a song nothing else tells of a crash in native code.
        val before = prefs.getLong(BEFORE, 0)
        if (OLD && before > renewed && !pending) {
            val why = fromLog(before)
            if (why.isNotEmpty()) prefs.edit().putString(NEWS, "上次播放中途停了。$why").commit()
        }
        prefs.edit().putLong(BEFORE, System.currentTimeMillis()).commit()
        if (!prefs.getString(NEWS, "").isNullOrEmpty()) prefs.edit().putString(GENTLE, version).commit()
        bare = OLD && prefs.contains(GENTLE)
        gentle = OLD || prefs.getString(GENTLE, null) == version
        prefs.edit().remove(STARTED).remove(OPENED).commit()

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

    /**
     * Up to Android 9 the system stops an app whose notification it cannot draw,
     * by throwing this into its main thread. Systems changed by the maker of a
     * device do that with notifications that are fine elsewhere. The music needs
     * no notification, so go on without.
     */
    fun survive() {
        if (!OLD) return
        Handler(Looper.getMainLooper()).post {
            while (true) {
                try {
                    Looper.loop()
                    return@post
                } catch (error: RuntimeException) {
                    if (!error.javaClass.name.endsWith("RemoteServiceException")) throw error
                    refused = true
                    note("系统不接受通知，已改用最简单的：${error.message}")
                }
            }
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

    /** The page is about to open; [opened] follows when it stays or was left. */
    fun opening() {
        prefs.edit().putLong(OPENED, System.currentTimeMillis()).commit()
    }

    fun opened() {
        if (prefs.getLong(OPENED, 0) != 0L) prefs.edit().remove(OPENED).apply()
    }

    /** Whether there is something to say, see [news]. */
    val pending: Boolean get() = !prefs.getString(NEWS, "").isNullOrEmpty()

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

    // An app may read its own lines in the log. A crash in native code leaves one there.
    private fun fromLog(since: Long): String = runCatching {
        val from = SimpleDateFormat("MM-dd HH:mm:ss", Locale.ROOT).format(Date(since))
        ProcessBuilder("logcat", "-d", "-v", "time", "libc:F", "art:F", "zygote:F", "DEBUG:F", "AndroidRuntime:E", "chromium:F", "*:S")
            .redirectErrorStream(true).start().inputStream.bufferedReader().readLines()
            .filter { it.firstOrNull()?.isDigit() == true && it >= from }.take(6).joinToString("\n").take(700)
    }.getOrDefault("")

    private fun time(at: Long) = SimpleDateFormat("MM-dd HH:mm", Locale.ROOT).format(Date(at))

    private companion object {
        val OLD = Build.VERSION.SDK_INT < 29
        const val OPENED = "opened"
        const val BEFORE = "before"
        const val STARTED = "started"
        const val NEWS = "news"
        const val GENTLE = "gentle"
    }
}
