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

    init {
        val usual = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            var cause: Throwable = error
            while (cause.cause != null) cause = cause.cause!!
            val place = cause.stackTrace.firstOrNull { "qnapmusic" in it.className } ?: cause.stackTrace.firstOrNull()
            note("$cause（${place?.fileName}:${place?.lineNumber}）")
            usual?.uncaughtException(thread, error)
        }
    }

    fun note(text: String) {
        runCatching { file.writeText("${time(System.currentTimeMillis())} ${text.take(300)}") }
    }

    fun last(): String {
        val noted = runCatching { file.readText() }.getOrDefault("")
        return noted.ifEmpty { if (Build.VERSION.SDK_INT >= 30) fromSystem() else "" }
    }

    // Android 11 and later also know when it hung or ran out of memory.
    @androidx.annotation.RequiresApi(30)
    private fun fromSystem(): String = runCatching {
        val manager = context.getSystemService(ActivityManager::class.java)
        val exit = manager.getHistoricalProcessExitReasons(null, 0, 5).firstOrNull { it.processName == context.packageName }
        val reason = when (exit?.reason) {
            ApplicationExitInfo.REASON_ANR -> "没有响应"
            ApplicationExitInfo.REASON_CRASH, ApplicationExitInfo.REASON_CRASH_NATIVE -> "崩溃"
            ApplicationExitInfo.REASON_LOW_MEMORY -> "系统内存不够"
            else -> return ""
        }
        "${time(exit.timestamp)} $reason ${exit.description.orEmpty().take(200)}"
    }.getOrDefault("")

    private fun time(at: Long) = SimpleDateFormat("MM-dd HH:mm", Locale.ROOT).format(Date(at))
}
