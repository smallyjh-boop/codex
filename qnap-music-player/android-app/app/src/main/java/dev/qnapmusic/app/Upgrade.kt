package dev.qnapmusic.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File

/**
 * Puts a newer app from the NAS on the phone or e-reader. From Android 12 on it
 * goes by itself after the tap. Older ones show the system's installer, which
 * also asks for the permission where it is missing. Makers of e-readers change
 * these parts, so there are two ways to the installer, and the browser as a third.
 */
class Upgrade(private val activity: MainActivity, private val app: MusicApp) {
    @Volatile
    private var busy = false
    private var waiting: File? = null // shown to the installer, not installed yet
    private var tell: (status: String, percent: Int) -> Unit = { _, _ -> }
    private var page = 0 // of the settings, see [allow]

    private val allowed get() = activity.packageManager.canRequestPackageInstalls()

    fun start(sum: String, tell: (status: String, percent: Int) -> Unit) {
        if (busy) return
        busy = true
        this.tell = tell
        Thread {
            try {
                val file = app.installer.fetch(sum) { tell("loading", it) }
                activity.runOnUiThread {
                    put(file)
                }
            } catch (_: Exception) {
                tell("failed", 0)
            } finally {
                busy = false
            }
        }.start()
    }

    private fun put(file: File) {
        waiting = file.takeIf { !allowed }
        if (Build.VERSION.SDK_INT >= 31 || !show(file)) hand(file, tell) else tell("ready", 100)
    }

    /** Back in the app. If it has just been allowed to install, that goes on; if not, say what is missing. */
    fun resumed() {
        val file = waiting ?: return
        if (allowed) put(file) else tell("refused", 0)
    }

    /**
     * Opens the page where the owner lets this app install others; only they can.
     * Some e-readers lack that page, so each further call tries the next best one.
     */
    fun allow(tell: (status: String, percent: Int) -> Unit) = activity.runOnUiThread {
        this.tell = tell
        val own = Uri.parse("package:${activity.packageName}")
        val pages = listOf(
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, own), Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES),
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, own), Intent(Settings.ACTION_SECURITY_SETTINGS)
        )
        repeat(pages.size) {
            if (runCatching { activity.startActivity(pages[page++ % pages.size]) }.isSuccess) return@runOnUiThread
        }
        tell("nopage", 0)
    }

    /** What this device has for installing, to be read to the developer. */
    fun report(): String {
        fun has(intent: Intent) = intent.resolveActivity(activity.packageManager)?.packageName ?: "没有"
        val file = Uri.parse("content://${activity.packageName}.files/upgrade/new.apk")
        return listOf(
            "Android ${Build.VERSION.RELEASE}", "${Build.MANUFACTURER} ${Build.MODEL}", "允许安装：${if (allowed) "是" else "否"}",
            "安装程序：${has(Intent(Intent.ACTION_VIEW).setDataAndType(file, APK))}",
            "允许页：${has(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))}",
            "浏览器：${has(Intent(Intent.ACTION_VIEW, Uri.parse("http://192.168.1.1/")))}"
        ).joinToString("；")
    }

    private fun show(file: File): Boolean = runCatching {
        val address = FileProvider.getUriForFile(activity, "${activity.packageName}.files", file)
        activity.startActivity(
            Intent(Intent.ACTION_VIEW).setDataAndType(address, APK)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        )
    }.isSuccess

    private fun hand(file: File, tell: (status: String, percent: Int) -> Unit) {
        tell("installing", 100)
        app.installer.onAnswer = { question, problem ->
            if (question == null) tell(problem, 0)
            else tell(if (runCatching { activity.startActivity(question) }.isSuccess) "ready" else "blocked", 100)
        }
        Thread { runCatching { app.installer.install(file) }.onFailure { tell("blocked", 0) } }.start()
    }

    /** The browser downloads the same file; its downloads open with the system's installer. */
    fun browse(tell: (status: String, percent: Int) -> Unit) {
        Thread {
            val address = runCatching { app.network.base() + app.account.path("qnapApp", "kind" to "android", "get" to "1") }.getOrNull()
            activity.runOnUiThread {
                val opened = address != null && runCatching { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(address))) }.isSuccess
                tell(if (opened) "browser" else if (address == null) "failed" else "nobrowser", 0)
            }
        }.start()
    }

    private companion object {
        const val APK = "application/vnd.android.package-archive"
    }
}
