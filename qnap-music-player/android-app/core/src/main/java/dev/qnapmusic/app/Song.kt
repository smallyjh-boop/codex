package dev.qnapmusic.app

import android.os.Build
import android.util.JsonReader
import android.util.JsonWriter
import java.io.Reader
import java.io.Writer
import org.json.JSONArray

/** Order of fields matches `toNative` in web/native.js. */
data class Song(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val cover: String,
    val seconds: Int,
    val type: String,
    val bitRate: Int
) {
    /** Formats Android plays itself; anything else (APE, DSD, WMA…) is converted by the server. */
    fun needsTranscode(cap: Int): Boolean =
        (type.isNotEmpty() && type !in PLAYABLE) || (cap > 0 && (bitRate == 0 || bitRate > cap))

    /**
     * How the server should convert. FLAC loses nothing and is for original quality;
     * [plain] is MP3, for a device that could not play that either. Android decodes FLAC since 8.1.
     */
    fun conversion(cap: Int, plain: Boolean = false): List<Pair<String, String>> =
        if (cap == 0 && !plain && Build.VERSION.SDK_INT >= 27) listOf("format" to "lossless")
        else listOf("format" to "mp3", "maxBitRate" to (cap.takeIf { it > 0 } ?: 320).toString())

    fun toRow(): JSONArray =
        JSONArray().put(id).put(title).put(artist).put(album).put(cover).put(seconds).put(type).put(bitRate)

    companion object {
        private val PLAYABLE = setOf(
            "audio/mpeg", "audio/mp3", "audio/flac", "audio/x-flac", "audio/mp4", "audio/m4a", "audio/x-m4a",
            "audio/aac", "audio/ogg", "audio/opus", "audio/wav", "audio/x-wav"
        )

        fun parse(json: String): List<Song> {
            val rows = JSONArray(json)
            return List(rows.length()) { of(rows.getJSONArray(it)) }
        }

        /**
         * Reads and writes one song at a time: a queue of 50,000 songs as one text
         * is more than small e-readers can hold.
         */
        fun read(from: Reader): List<Song> {
            val same = HashMap<String, String>() // artists and albums come up again and again
            val songs = ArrayList<Song>()
            val rows = JsonReader(from)
            rows.beginArray()
            while (rows.hasNext()) {
                rows.beginArray()
                val id = rows.nextString()
                val title = rows.nextString()
                val (artist, album, cover) = List(3) { rows.nextString().let { same.getOrPut(it) { it } } }
                val seconds = rows.nextInt()
                val type = rows.nextString().let { same.getOrPut(it) { it } }
                songs += Song(id, title, artist, album, cover, seconds, type, rows.nextInt())
                rows.endArray()
            }
            rows.endArray()
            return songs
        }

        fun write(songs: List<Song>, to: Writer) {
            val rows = JsonWriter(to)
            rows.beginArray()
            for (song in songs) {
                rows.beginArray().value(song.id).value(song.title).value(song.artist).value(song.album).value(song.cover)
                    .value(song.seconds.toLong()).value(song.type).value(song.bitRate.toLong()).endArray()
            }
            rows.endArray()
            rows.flush()
        }

        fun of(row: JSONArray) = Song(
            row.getString(0), row.getString(1), row.getString(2), row.getString(3),
            row.getString(4), row.getInt(5), row.getString(6), row.getInt(7)
        )

        fun format(songs: Collection<Song>): String =
            JSONArray().also { rows -> songs.forEach { rows.put(it.toRow()) } }.toString()
    }
}
