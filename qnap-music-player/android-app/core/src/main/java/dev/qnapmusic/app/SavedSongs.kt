package dev.qnapmusic.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Uri
import java.io.File
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

/**
 * Songs kept on this device, one file each, so they play without the NAS.
 * Safe to call from any thread. An unfinished run survives a restart.
 */
class SavedSongs(private val context: Context, private val network: Network, private val account: Account) {
    /** How the last run ended. `problem` is "space", "network", or empty. */
    data class Result(val saved: Int, val failed: Int, val problem: String, val stopped: Boolean)

    interface Listener {
        /** [id] was just saved; null when songs were removed or only the progress changed. */
        fun onSaved(id: String?) {}
        fun onFinished(result: Result) {}
    }

    val listeners = CopyOnWriteArrayList<Listener>()

    private val dir = File(context.filesDir, "saved").apply { mkdirs() }
    private val index = File(dir, "index.txt") // one line per change, so saving a song is one short write
    private val pending = File(dir, "waiting.json")
    private val pool = Executors.newFixedThreadPool(PARALLEL)
    private val lock = Any()

    private val sizes = LinkedHashMap<String, Long>()
    private val details = HashMap<String, Song>()
    private val waiting = ArrayDeque<Song>()
    private val busy = mutableMapOf<String, Song>()
    private var rate = 0
    private var run = 0 // increases when a run ends, so late downloads are dropped
    private var workers = 0
    private var failed = 0
    private var problem = ""

    var done = 0
        private set
    var total = 0
        private set

    init {
        readIndex()
        readPending()
        network.listeners.add { if (network.active != null && !metered()) resume() }
    }

    // --- what is there

    val songs: List<Song> get() = synchronized(lock) { sizes.keys.mapNotNull { details[it] } }
    val count: Int get() = synchronized(lock) { sizes.size }
    val bytes: Long get() = synchronized(lock) { sizes.values.sum() }

    fun size(id: String): Long = synchronized(lock) { sizes[id] ?: 0 }

    fun has(id: String): Boolean = synchronized(lock) { id in sizes }

    /** The saved copy, or null. */
    fun uri(song: Song): Uri? = if (has(song.id)) Uri.fromFile(file(song.id)) else null

    fun toJson(): JSONObject = synchronized(lock) {
        JSONObject().put("songs", JSONObject(sizes as Map<*, *>)).put("done", done).put("total", total)
    }

    private fun file(id: String) = File(dir, Uri.encode(id) + ".audio")

    private fun readIndex() {
        if (!index.exists()) return
        for (line in index.readLines()) runCatching {
            val row = JSONArray(line)
            val id = row.getString(0)
            if (row.length() == 1) {
                sizes.remove(id)
                details.remove(id)
            } else {
                sizes[id] = row.getLong(1)
                details[id] = Song.of(row.getJSONArray(2))
            }
        }
        sizes.keys.filter { !file(it).exists() }.forEach { sizes.remove(it); details.remove(it) }
        index.writeText(sizes.entries.joinToString("") { (id, size) -> line(id, size) })
        dir.listFiles { file -> file.name.endsWith(".part") }?.forEach { it.delete() }
    }

    private fun line(id: String, size: Long) = "${JSONArray().put(id).put(size).put(details[id]!!.toRow())}\n"

    // --- saving

    fun save(songs: List<Song>, rate: Int) {
        synchronized(lock) {
            val known = waiting.mapTo(mutableSetOf()) { it.id } + busy.keys
            val fresh = songs.filter { it.id !in sizes && it.id !in known }
            if (fresh.isEmpty() && waiting.isEmpty()) return
            this.rate = rate
            waiting.addAll(fresh)
            total += fresh.size
            problem = ""
        }
        writePending()
        start()
    }

    /** Carries on with a run that was cut off by a restart or a lost connection. */
    fun resume() {
        synchronized(lock) {
            if (waiting.isEmpty() || workers > 0) return
            total = waiting.size
            done = 0
            problem = ""
        }
        start()
    }

    private fun start() {
        SavingService.start(context)
        synchronized(lock) {
            while (workers < PARALLEL) {
                workers += 1
                val current = run
                pool.execute { work(current) }
            }
        }
        notify(null)
    }

    private fun work(current: Int) {
        while (true) {
            var result: Result? = null
            val song = synchronized(lock) {
                if (current != run) return
                val next = if (problem.isEmpty()) waiting.removeFirstOrNull() else null
                if (next == null) {
                    workers -= 1
                    if (workers > 0) return
                    result = reset(stopped = false)
                } else {
                    busy[next.id] = next
                }
                next
            } ?: return finished(result!!)
            var error = ""
            var size = 0L
            try {
                size = download(song, current)
            } catch (exception: IOException) {
                error = when {
                    dir.usableSpace < SPARE_BYTES -> "space"
                    exception is Refused -> "refused"
                    else -> "network"
                }
            }
            var again = false
            synchronized(lock) {
                if (current != run) return
                busy.remove(song.id)
                when (error) {
                    "" -> {
                        sizes[song.id] = size
                        details[song.id] = song
                        index.appendText(line(song.id, size))
                    }
                    "refused" -> failed += 1
                    else -> { // the song stays on the list
                        waiting.addFirst(song)
                        problem = error
                        again = true
                    }
                }
                if (!again) done += 1
            }
            if (!again) {
                if (done % 10 == 0) writePending()
                notify(song.id.takeIf { error.isEmpty() })
            }
        }
    }

    private class Refused(message: String) : IOException(message)

    private fun download(song: Song, current: Int): Long {
        if (dir.usableSpace < SPARE_BYTES) throw IOException("disk is full")
        val query = mutableListOf("id" to song.id)
        if (account.stereo) query += "stereo" to "1"
        if (song.needsTranscode(rate)) {
            query += song.conversion(rate)
            query += "whole" to "1" // with its length, to seek in it
        }
        val answer = network.get(account.path("stream", *query.toTypedArray()))
        val part = File(dir, Uri.encode(song.id) + ".part")
        try {
            // Subsonic reports errors as JSON or XML with status 200.
            val type = answer.contentType.orEmpty()
            if (answer.responseCode in 502..504) throw IOException("HTTP ${answer.responseCode}")
            if (answer.responseCode >= 400 || "json" in type || "xml" in type) throw Refused("HTTP ${answer.responseCode}")
            answer.inputStream.use { input ->
                part.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (synchronized(lock) { current != run }) throw IOException("stopped")
                        output.write(buffer, 0, read)
                    }
                }
            }
            val expected = answer.contentLengthLong
            if (part.length() == 0L) throw Refused("empty file")
            if (expected >= 0 && part.length() != expected) throw IOException("cut off")
            if (!part.renameTo(file(song.id))) throw IOException("cannot store the file")
            return file(song.id).length()
        } finally {
            answer.disconnect()
            part.delete()
        }
    }

    // Call with the lock held.
    private fun reset(stopped: Boolean) = Result(done - failed, failed, problem, stopped).also {
        run += 1
        workers = 0
        done = 0
        total = 0
        failed = 0
        busy.clear()
        if (stopped || problem == "space") waiting.clear()
    }

    private fun finished(result: Result) {
        writePending()
        if (total == 0) SavingService.stop(context)
        notify(null)
        listeners.forEach { it.onFinished(result) }
    }

    fun stop() {
        val result = synchronized(lock) { if (total > 0) reset(stopped = true) else null }
        result?.let(::finished)
    }

    fun remove(ids: Collection<String>) {
        synchronized(lock) {
            for (id in ids) {
                if (sizes.remove(id) == null) continue
                details.remove(id)
                file(id).delete()
                index.appendText("${JSONArray().put(id)}\n")
            }
        }
        notify(null)
    }

    /** Files renamed on the NAS can get new ids; the saved copies go along. */
    fun move(pairs: List<Pair<String, String>>) {
        synchronized(lock) {
            for ((from, to) in pairs) {
                val song = details[from] ?: continue
                val size = sizes[from] ?: continue
                if (to in sizes || !file(from).renameTo(file(to))) continue
                sizes.remove(from)
                details.remove(from)
                sizes[to] = size
                details[to] = song.copy(id = to)
                index.appendText(line(to, size) + "${JSONArray().put(from)}\n")
            }
        }
        notify(null)
    }

    fun clear() {
        stop()
        remove(synchronized(lock) { sizes.keys.toList() })
    }

    // --- an unfinished run

    private fun writePending() {
        synchronized(lock) {
            val left = busy.values + waiting
            if (left.isEmpty()) pending.delete()
            else pending.writeText(JSONObject().put("rate", rate).put("songs", JSONArray(Song.format(left))).toString())
        }
    }

    private fun readPending() {
        runCatching {
            val json = JSONObject(pending.readText())
            rate = json.getInt("rate")
            waiting.addAll(Song.parse(json.getJSONArray("songs").toString()).filter { it.id !in sizes })
        }
    }

    // Carrying on by itself must not use up mobile data; starting by hand may.
    private fun metered() = context.getSystemService(ConnectivityManager::class.java).isActiveNetworkMetered

    private fun notify(id: String?) = listeners.forEach { it.onSaved(id) }

    private companion object {
        const val PARALLEL = 2
        const val SPARE_BYTES = 300_000_000L
    }
}
