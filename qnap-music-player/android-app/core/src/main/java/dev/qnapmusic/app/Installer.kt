package dev.qnapmusic.app

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import org.json.JSONObject

/**
 * Newer versions of this app, from the NAS. Android itself checks that they have
 * the same signature. From Android 12 on an app may renew itself without a
 * question, once it is allowed to install apps; before that somebody has to say yes.
 */
class Installer(private val app: MusicApp, private val kind: String) {
    data class Release(val version: String, val sum: String)

    val version: String get() = app.packageManager.getPackageInfo(app.packageName, 0).versionName.orEmpty()

    /** Whether [install] needs nobody: somebody has allowed this app once to install apps, and Android is new enough. */
    val alone: Boolean get() = Build.VERSION.SDK_INT >= 31 && app.packageManager.canRequestPackageInstalls()

    /** Hears on the main thread what came of [install]: a question to show, or that it failed. Without one a question waits for the next try. */
    @Volatile var onAnswer: ((question: Intent?, problem: String) -> Unit)? = null

    /** The newest version, null when this is it. Blocks. */
    @Throws(IOException::class)
    fun look(): Release? {
        val answer = app.network.get(app.account.path("qnapApp", "kind" to kind, "f" to "json"))
        try {
            if (answer.responseCode != 200) throw IOException("HTTP ${answer.responseCode}")
            val text = answer.inputStream.bufferedReader().use { it.readText() }
            val found = runCatching { JSONObject(text).getJSONObject("subsonic-response").getJSONObject("qnapApp") }.getOrNull()
                ?: throw IOException("no answer")
            val release = Release(found.optString("version"), found.optString("sum"))
            return release.takeIf { it.sum.isNotEmpty() && newer(it.version, version) }
        } finally {
            answer.disconnect()
        }
    }

    /** Blocks. The file is complete, or there is an exception. */
    @Throws(IOException::class)
    fun fetch(sum: String, progress: (Int) -> Unit = {}): File {
        val file = File(File(app.cacheDir, "upgrade").apply { mkdirs() }, "new.apk")
        val answer = app.network.get(app.account.path("qnapApp", "kind" to kind, "get" to "1"))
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

    /** Hands the file to Android. When it works, this app is stopped and replaced. Blocks. */
    fun install(file: File) {
        val installer = app.packageManager.packageInstaller
        installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
        val wish = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(app.packageName)
            setSize(file.length())
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(wish)
        installer.openSession(id).use { session ->
            session.openWrite("app", 0, file.length()).use { output ->
                file.inputStream().use { it.copyTo(output) }
                session.fsync(output)
            }
            // Android writes its answer into this intent, so it has to be changeable.
            val changeable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            val answer = PendingIntent.getBroadcast(
                app, id, Intent(app, Answer::class.java), PendingIntent.FLAG_UPDATE_CURRENT or changeable
            )
            session.commit(answer.intentSender)
        }
    }

    class Answer : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val installer = (context.applicationContext as MusicApp).installer
            val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
            if (status == PackageInstaller.STATUS_SUCCESS) return
            @Suppress("DEPRECATION")
            val question = if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) else null
            val why = when (status) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> ""
                PackageInstaller.STATUS_FAILURE_ABORTED -> "stopped"
                PackageInstaller.STATUS_FAILURE_STORAGE -> "space"
                PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_INVALID -> "signature"
                else -> "failed"
            }
            installer.onAnswer?.invoke(question, why)
        }
    }

    companion object {
        /** Compares "0.10.0" with "0.9.2". */
        fun newer(a: String, b: String): Boolean {
            fun parts(text: String) = text.split('.').map { it.toIntOrNull() ?: 0 }
            val (x, y) = parts(a) to parts(b)
            for (i in 0 until maxOf(x.size, y.size)) {
                val step = (x.getOrElse(i) { 0 }).compareTo(y.getOrElse(i) { 0 })
                if (step != 0) return step > 0
            }
            return false
        }
    }
}
