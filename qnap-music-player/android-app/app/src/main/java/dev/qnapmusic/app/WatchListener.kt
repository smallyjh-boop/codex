package dev.qnapmusic.app

import android.content.Context
import android.os.PowerManager
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.ChannelClient
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService
import java.util.concurrent.Executors

/** Answers the watch, also with this app closed: who is signed in, and what the NAS says. */
class WatchListener : WearableListenerService() {
    // "/music/awake" needs no answer: its arrival keeps Android from freezing this app during a transfer.
    override fun onMessageReceived(message: MessageEvent) {
        if (message.path == "/music/hello") WatchLink(application as MusicApp).sendAccount()
    }

    override fun onChannelOpened(channel: ChannelClient.Channel) {
        if (channel.path != "/music/nas") return
        val app = application as MusicApp
        pool.execute { runCatching { pass(app, channel) } }
    }

    private companion object {
        val pool = Executors.newCachedThreadPool()

        fun pass(app: MusicApp, channel: ChannelClient.Channel) {
            val client = Wearable.getChannelClient(app)
            val awake = app.getSystemService(Context.POWER_SERVICE).let { it as PowerManager }
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "qnapmusic:watch")
            awake.acquire(10 * 60_000L)
            try {
                val pipe = object : Relay.Pipe {
                    override val input = Tasks.await(client.getInputStream(channel))
                    override val output = Tasks.await(client.getOutputStream(channel))
                    override fun close() {
                        runCatching { output.close() } // what is still on its way arrives
                        runCatching { input.close() }
                    }
                }
                Relay.answer(pipe) { path, range -> app.network.get(path, range) }
            } finally {
                if (awake.isHeld) awake.release()
            }
        }
    }
}
