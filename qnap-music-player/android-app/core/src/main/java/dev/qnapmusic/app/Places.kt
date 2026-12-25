package dev.qnapmusic.app

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import java.util.Calendar
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.math.abs
import org.json.JSONArray

/**
 * Tells the NAS where this device is in its music, so that another one can go on
 * from there; web/place.js does the same for a page and server/place.go keeps it.
 */
class Places(context: Context, private val network: Network, private val account: Account, private val watch: Boolean) {
    private val prefs = context.getSharedPreferences("place", Context.MODE_PRIVATE)
    private val worker = Executors.newSingleThreadExecutor()
    private val every = if (watch) 180 else 60 // seconds; a watch lets its radio sleep

    val device: String = prefs.getString("device", null)
        ?: UUID.randomUUID().toString().also { prefs.edit().putString("device", it).apply() }
    private val name: String = if (watch) "手表" else
        runCatching { Settings.Global.getString(context.contentResolver, "device_name") }.getOrNull()?.takeIf { it.isNotBlank() } ?: Build.MODEL

    private class Told(val song: String, val queue: List<Song>, val position: Long, val playing: Boolean) {
        val at = SystemClock.elapsedRealtime()
        @Volatile var lost = false
    }

    private var told: Told? = null
    private var song = ""
    private var seconds = 0 // the song has played since it was started

    /** Once a second while music plays. */
    fun playing(queue: List<Song>, index: Int, positionMs: Long) {
        val now = queue.getOrNull(index) ?: return
        if (now.id != song) {
            song = now.id
            seconds = 0
        }
        if (++seconds < 10 || LocalMusic.isLocal(now.id)) return
        val last = told
        val passed = if (last == null) 0 else SystemClock.elapsedRealtime() - last.at
        val same = last != null && last.song == now.id && last.queue === queue
        // Wound on or held up: not where the clock says it is.
        val strayed = same && abs(last!!.position + (if (last.playing) passed else 0) - positionMs) > 5000
        if (!same || strayed || !last!!.playing || passed >= every * 1000L) tell(queue, index, positionMs, true)
    }

    fun stopped(queue: List<Song>, index: Int, positionMs: Long) {
        val last = told ?: return
        if (last.playing && last.song == queue.getOrNull(index)?.id && positionMs > 0) tell(queue, index, positionMs, false)
    }

    private fun tell(queue: List<Song>, index: Int, positionMs: Long, playing: Boolean) {
        val last = told
        val now = Told(queue[index].id, queue, positionMs, playing)
        told = now
        val from = maxOf(0, index - BEFORE)
        val near = queue.subList(from, minOf(queue.size, from + SONGS))
        val params = mutableListOf(
            "device" to device, "name" to name, "every" to every.toString(), "playing" to playing.toString(),
            "position" to (positionMs / 1000).toString(),
            "index" to near.take(index - from).count { !LocalMusic.isLocal(it.id) }.toString()
        )
        if (last == null || last.lost || last.song != now.song || last.queue !== queue) {
            params += "songs" to near.filter { !LocalMusic.isLocal(it.id) }.joinToString(",") { it.id }
        }
        val path = account.path("qnapPlace", *params.toTypedArray(), "f" to "json")
        worker.execute {
            val arrived = runCatching {
                val answer = network.get(path)
                (answer.responseCode < 400).also { answer.disconnect() }
            }.getOrDefault(false)
            if (!arrived) now.lost = true // the songs have to go again
        }
    }

    /** Played through or skipped while no page was there to see it, see server/heard.go. */
    fun tellHeard(id: String, skipped: Boolean) {
        val hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)
        val event = JSONArray().put(JSONArray().put(id).put(hour).put(if (skipped) 1 else 0))
        val path = account.path("qnapHeard", "events" to event.toString(), "since" to Int.MAX_VALUE.toString(), "f" to "json")
        worker.execute { runCatching { network.get(path).disconnect() } }
    }

    /** A song that had to be skipped: the NAS looks at the file, see server/failed.go. */
    fun tellFailed(id: String, said: String) {
        val path = account.path("qnapFailed", "id" to id, "said" to said, "device" to name, "f" to "json")
        worker.execute { runCatching { network.get(path).disconnect() } }
    }

    private companion object {
        const val SONGS = 200 // of a queue, as many as the NAS keeps
        const val BEFORE = 20
    }
}
