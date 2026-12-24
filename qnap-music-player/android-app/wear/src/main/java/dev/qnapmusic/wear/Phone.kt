package dev.qnapmusic.wear

import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.Wearable
import dev.qnapmusic.app.Relay
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** The phone next to the watch, see WatchListener.kt there. All calls block. */
class Phone(private val app: WatchApp) {
    private val open = AtomicInteger()
    private val clock = Executors.newSingleThreadScheduledExecutor()
    private val server = runCatching { Relay.Server(::connect) }.getOrNull()

    init {
        app.network.relay = server?.address.orEmpty()
        clock.scheduleWithFixedDelay({ if (open.get() > 0) say("/music/awake") }, 5, 5, TimeUnit.SECONDS)
    }

    private fun node(): String? = runCatching {
        val phones = Tasks.await(
            Wearable.getCapabilityClient(app).getCapability("qnap_music_phone", CapabilityClient.FILTER_REACHABLE), 5, TimeUnit.SECONDS
        ).nodes
        (phones.firstOrNull { it.isNearby } ?: phones.firstOrNull())?.id
    }.getOrNull()

    private fun say(path: String) = runCatching {
        node()?.let { Tasks.await(Wearable.getMessageClient(app).sendMessage(it, path, null), 5, TimeUnit.SECONDS) }
    }

    /** Asks the phone who is signed in; the answer comes to [PhoneListener]. */
    fun askForAccount() {
        say("/music/hello")
    }

    private fun connect(): Relay.Pipe {
        val client = Wearable.getChannelClient(app)
        val node = node() ?: throw IOException("no phone")
        try {
            val channel = Tasks.await(client.openChannel(node, "/music/nas"), 10, TimeUnit.SECONDS)
            val pipe = object : Relay.Pipe {
                private var closed = false
                override val input = Tasks.await(client.getInputStream(channel), 10, TimeUnit.SECONDS)
                override val output = Tasks.await(client.getOutputStream(channel), 10, TimeUnit.SECONDS)

                @Synchronized
                override fun close() {
                    if (closed) return
                    closed = true
                    open.decrementAndGet()
                    client.close(channel)
                }
            }
            open.incrementAndGet()
            return pipe
        } catch (error: Exception) {
            throw IOException("phone does not answer", error)
        }
    }
}
