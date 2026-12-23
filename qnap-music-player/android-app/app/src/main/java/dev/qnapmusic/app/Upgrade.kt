package dev.qnapmusic.app

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/** Gets a newer app from the NAS. Android checks that it has the same signature. */
class Upgrade(private val activity: MainActivity, private val app: MusicApp) {
    @Volatile
    private var busy = false

    fun start(sum: String, tell: (status: String, percent: Int) -> Unit) {
        if (busy) return
        if (!activity.packageManager.canRequestPackageInstalls()) {
            tell("allow", 0)
            activity.runOnUiThread {
                runCatching {
                    activity.startActivity(
                        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
                    )
                }
            }
            return
        }
        busy = true
        Thread {
            try {
                val file = fetch(sum) { tell("loading", it) }
                val address = FileProvider.getUriForFile(activity, "${activity.packageName}.files", file)
                activity.runOnUiThread {
                    activity.startActivity(
                        Intent(Intent.ACTION_VIEW).setDataAndType(address, "application/vnd.android.package-archive")
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    )
                }
                tell("ready", 100)
            } catch (_: Exception) {
                tell("failed", 0)
            } finally {
                busy = false
            }
        }.start()
    }

    private fun fetch(sum: String, progress: (Int) -> Unit): File {
        val file = File(File(activity.cacheDir, "upgrade").apply { mkdirs() }, "new.apk")
        val answer = app.network.get(app.account.path("qnapApp", "kind" to "android", "get" to "1"))
        try {
            if (answer.responseCode != 200) throw IOException("HTTP ${answer.responseCode}")
            val total = answer.contentLength
            val digest = MessageDigest.getInstance("SHA-256")
            var done = 0
            var said = 0
            file.outputStream().use { output ->
                answer.inputStream.use { input ->
                    val part = ByteArray(1 shl 16)
                    while (true) {
                        val count = input.read(part)
                        if (count < 0) break
                        output.write(part, 0, count)
                        digest.update(part, 0, count)
                        done += count
                        val percent = if (total > 0) (done * 100L / total).toInt() else 0
                        if (percent >= said + 10) {
                            said = percent
                            progress(percent)
                        }
                    }
                }
            }
            if (digest.digest().joinToString("") { "%02x".format(it) } != sum.lowercase()) throw IOException("damaged")
            return file
        } finally {
            answer.disconnect()
        }
    }
}
