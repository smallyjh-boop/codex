package dev.qnapmusic.app

import android.content.Context
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.min
import kotlin.math.pow
import org.json.JSONObject

/**
 * Makes songs equally loud: louder ones are turned down to a common level and
 * nothing is turned up, so nothing can distort. The NAS measures the songs
 * (server/loud.go); web/loudness.js does the same for a page.
 */
class Loudness(context: Context, private val network: Network, private val account: Account) {
    private val prefs = context.getSharedPreferences("loudness", Context.MODE_PRIVATE)
    private val playing = Executors.newSingleThreadExecutor()
    private val saving = Executors.newSingleThreadExecutor()

    /** The volume for a song, 0 to 1. */
    fun level(id: String): Float =
        if (prefs.all.isEmpty()) 1f // no NAS that measures, as far as known
        else level(prefs.getFloat(id, USUAL))

    /** Asks for songs not known yet; [done] comes on another thread, also when nothing was found. */
    fun learn(songs: List<Song>, done: () -> Unit = {}) = ask(playing, songs, done)

    /** The same for a song that was just saved, without getting in the way of the one that plays. */
    fun learnSaved(id: String) {
        if (!prefs.contains(id)) saving.execute { fetch(listOf(id)) }
    }

    private fun ask(worker: ExecutorService, songs: List<Song>, done: () -> Unit) {
        val ids = songs.map { it.id }.filter { !LocalMusic.isLocal(it) && !prefs.contains(it) }
        if (ids.isEmpty()) return done()
        worker.execute {
            fetch(ids)
            done()
        }
    }

    private fun fetch(ids: List<String>) = runCatching {
        val answer = network.get(account.path("qnapLoudness", "ids" to ids.joinToString(","), "f" to "json"))
        try {
            val body = JSONObject(answer.inputStream.bufferedReader().use { it.readText() }).getJSONObject("subsonic-response")
            val levels = body.optJSONObject("qnapLoudness")?.optJSONObject("levels") ?: return@runCatching
            val edit = prefs.edit()
            levels.keys().forEach { edit.putFloat(it, levels.getDouble(it).toFloat()) }
            edit.apply()
        } finally {
            answer.disconnect()
        }
    }

    companion object {
        private const val TARGET = -16f // LUFS
        private const val USUAL = -10f // of a song nobody has measured yet

        fun level(loudness: Float): Float = min(1f, 10f.pow((TARGET - loudness) / 20))
    }
}
