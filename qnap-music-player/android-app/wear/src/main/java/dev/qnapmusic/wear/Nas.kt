package dev.qnapmusic.wear

import dev.qnapmusic.app.Account
import dev.qnapmusic.app.Network
import dev.qnapmusic.app.Song
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import org.json.JSONArray
import org.json.JSONObject

/** The few questions the watch asks the NAS. All calls block. */
class Nas(private val network: Network, private val account: Account) {
    class WrongPassword : IOException()

    data class Choice(val id: String, val name: String, val songs: Int)

    private fun ask(method: String, vararg params: Pair<String, String>): JSONObject {
        val answer = network.get(account.path(method, *params, "f" to "json"))
        try {
            val stream = (if (answer.responseCode < 400) answer.inputStream else answer.errorStream)
                ?: throw IOException("HTTP ${answer.responseCode}")
            val text = stream.bufferedReader().use { it.readText() }
            val body = runCatching { JSONObject(text).getJSONObject("subsonic-response") }.getOrNull()
                ?: throw IOException("HTTP ${answer.responseCode}")
            if (body.optString("status") != "ok") {
                if (body.optJSONObject("error")?.optInt("code") == 40) throw WrongPassword()
                throw IOException(body.optJSONObject("error")?.optString("message").orEmpty())
            }
            return body
        } finally {
            answer.disconnect()
        }
    }

    fun ping() {
        ask("ping")
    }

    fun favourites() = songs(ask("getStarred2").optJSONObject("starred2"))

    fun like(id: String, on: Boolean) {
        ask(if (on) "star" else "unstar", "id" to id)
    }

    fun random() = songs(ask("getRandomSongs", "size" to "50").optJSONObject("randomSongs"))

    fun search(text: String) = songs(
        ask("search3", "query" to text, "songCount" to "100", "albumCount" to "0", "artistCount" to "0")
            .optJSONObject("searchResult3")
    )

    fun artists(): List<Choice> {
        val groups = ask("getArtists").optJSONObject("artists")?.optJSONArray("index")
        return groups.objects().flatMap { it.optJSONArray("artist").objects() }
            .map { Choice(it.getString("id"), it.optString("name"), 0) }
    }

    fun artistSongs(id: String): List<Song> {
        val albums = ask("getArtist", "id" to id).optJSONObject("artist")?.optJSONArray("album")
        return albums.objects().flatMap { songs(ask("getAlbum", "id" to it.getString("id")).optJSONObject("album")) }
    }

    fun genres(): List<Choice> = ask("getGenres").optJSONObject("genres")?.optJSONArray("genre").objects()
        .map { Choice(it.getString("value"), it.getString("value"), it.optInt("songCount")) }
        .filter { it.songs > 0 }.sortedByDescending { it.songs }

    fun genreSongs(name: String) =
        songs(ask("getSongsByGenre", "genre" to name, "count" to "500").optJSONObject("songsByGenre"))

    fun playlists(): List<Choice> = allPlaylists().filter { it.name != TODAY }

    private fun allPlaylists() = ask("getPlaylists").optJSONObject("playlists")?.optJSONArray("playlist").objects()
        .map { Choice(it.getString("id"), it.optString("name"), it.optInt("songCount")) }

    fun playlistSongs(id: String) = songs(ask("getPlaylist", "id" to id).optJSONObject("playlist"), "entry")

    /** The phone or PC picks these once a day; before the first time there is nothing to show but chance. */
    fun today(): List<Song> = allPlaylists().find { it.name == TODAY }?.let { playlistSongs(it.id) } ?: random()

    /** What another device played last, if that was after this one. */
    class Place(val name: String, val title: String, val position: Int, val playing: Boolean, val index: Int, val songs: List<Song>)

    fun elsewhere(device: String, all: Boolean = false): Place? {
        val asked = if (all) arrayOf("device" to device, "songs" to "all") else arrayOf("device" to device)
        val other = ask("qnapPlace", *asked).optJSONObject("qnapPlace")?.optJSONObject("other") ?: return null
        return Place(
            other.optString("name"), other.optJSONObject("song")?.optString("title").orEmpty(), other.optDouble("position", 0.0).toInt(),
            other.optBoolean("playing"), other.optInt("index"), songs(other, "songs")
        )
    }

    private fun songs(from: JSONObject?, key: String = "song"): List<Song> = from?.optJSONArray(key).objects().map {
        Song(
            it.getString("id"), it.optString("title"), it.optString("displayArtist").ifEmpty { it.optString("artist") },
            it.optString("album"), it.optString("coverArt"), it.optInt("duration"), it.optString("contentType"),
            it.optInt("bitRate")
        )
    }

    private fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else List(length()) { getJSONObject(it) }

    companion object {
        private const val TODAY = "今日推荐"

        /** A token and salt that stand in for the password, as Subsonic asks. */
        fun token(password: String): Pair<String, String> {
            val salt = ByteArray(8).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
            val hash = MessageDigest.getInstance("MD5").digest("$password$salt".toByteArray())
            return hash.joinToString("") { "%02x".format(it) } to salt
        }
    }
}
