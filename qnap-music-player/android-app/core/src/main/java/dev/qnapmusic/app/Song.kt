package dev.qnapmusic.app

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

        fun of(row: JSONArray) = Song(
            row.getString(0), row.getString(1), row.getString(2), row.getString(3),
            row.getString(4), row.getInt(5), row.getString(6), row.getInt(7)
        )

        fun format(songs: Collection<Song>): String =
            JSONArray().also { rows -> songs.forEach { rows.put(it.toRow()) } }.toString()
    }
}
