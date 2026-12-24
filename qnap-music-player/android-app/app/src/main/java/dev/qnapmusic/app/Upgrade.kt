package dev.qnapmusic.app

import android.content.Intent
import android.net.Uri
import android.os.Build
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

    fun start(sum: String, tell: (status: String, percent: Int) -> Unit) {
        if (busy) return
        busy = true
        Thread {
            try {
                val file = app.installer.fetch(sum) { tell("loading", it) }
                activity.runOnUiThread {
                    if (Build.VERSION.SDK_INT >= 31 || !show(file)) hand(file, tell)
                    else tell("ready", 100)
                }
            } catch (_: Exception) {
                tell("failed", 0)
            } finally {
                busy = false
            }
        }.start()
    }

    private fun show(file: File): Boolean = runCatching {
        val address = FileProvider.getUriForFile(activity, "${activity.packageName}.files", file)
        activity.startActivity(
            Intent(Intent.ACTION_VIEW).setDataAndType(address, "application/vnd.android.package-archive")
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
}
