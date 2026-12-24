package dev.qnapmusic.wear

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import java.util.concurrent.FutureTask

/** On the charger the watch looks for a newer version of this app and puts it on. */
class UpgradeJob : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        val app = application as WatchApp
        if (!app.account.signedIn) return false
        Thread {
            runCatching {
                val found = app.installer.look()
                app.newest = found
                // Before Android 12 the system asks first, which makes sense only in the settings.
                if (found != null && Build.VERSION.SDK_INT >= 31 && idle(app)) {
                    val file = app.installer.fetch(found.sum)
                    if (idle(app)) {
                        app.installer.install(file) // ends this app
                        Thread.sleep(60_000) // Android checks the file first
                    }
                }
            }
            jobFinished(params, false)
        }.start()
        return true
    }

    override fun onStopJob(params: JobParameters) = false // there is another time

    // Installing stops the music and closes the screen.
    private fun idle(app: WatchApp): Boolean {
        if (app.shown || app.saved.total > 0) return false
        val answer = FutureTask { !app.engine.state().getBoolean("playing") } // only the main thread may ask
        mainExecutor.execute(answer)
        return answer.get()
    }

    companion object {
        private const val ID = 1

        fun plan(context: Context) {
            val jobs = context.getSystemService(JobScheduler::class.java)
            if (jobs.getPendingJob(ID) != null) return
            jobs.schedule(
                JobInfo.Builder(ID, ComponentName(context, UpgradeJob::class.java))
                    .setPeriodic(6 * 60 * 60_000L)
                    .setRequiresCharging(true)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .build()
            )
        }
    }
}
