package dev.qnapmusic.app

import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import java.util.concurrent.ConcurrentHashMap

/**
 * What a car shows (Android Auto): a few lists to choose from with one touch.
 * An id is "list" or "list|song", so a touched song brings its whole list along.
 * Everything here may ask the NAS and blocks.
 */
class Shelves(private val nas: Nas, private val saved: SavedSongs, private val queue: () -> List<Song>) {
    private val known = ConcurrentHashMap<String, List<Song>>()

    fun root(): MediaItem = folder(ROOT, "QNAP Music", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)

    fun children(id: String): List<MediaItem> = when (id) {
        ROOT -> listOfNotNull(
            folder(TODAY, "今日推荐"),
            folder(QUEUE, "正在放的队列").takeIf { queue().isNotEmpty() },
            folder(FAVOURITES, "我的收藏"),
            folder(LISTS, "歌单", MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS),
            folder(RANDOM, "随便听听"),
            folder(SAVED, "已缓存（没网也能放）").takeIf { saved.count > 0 }
        )
        LISTS -> nas.playlists().filter { it.songs > 0 }.take(MOST).map { folder(LIST + it.id, it.name) }
        else -> songs(id, fresh = true).take(MOST).map { song(id, it) }
    }

    /** The songs to play for a touched id, and which of them comes first. */
    fun chosen(id: String): Pair<List<Song>, Int> {
        val list = songs(id.substringBeforeLast('|'))
        val song = id.substringAfterLast('|', "")
        return list to maxOf(0, list.indexOfFirst { it.id == song })
    }

    /** What somebody says to the car; nothing in particular is today's list. */
    fun said(words: String): List<Song> = if (words.isBlank()) songs(TODAY) else songs(SEARCH + words.trim(), fresh = true)

    fun found(words: String): List<MediaItem> = said(words).take(MOST).map { song(if (words.isBlank()) TODAY else SEARCH + words.trim(), it) }

    private fun songs(id: String, fresh: Boolean = false): List<Song> {
        if (!fresh) known[id]?.let { return it }
        val list = when {
            id == TODAY -> nas.today()
            id == QUEUE -> queue()
            id == FAVOURITES -> nas.favourites()
            id == RANDOM -> nas.random()
            id == SAVED -> saved.songs.asReversed()
            id.startsWith(LIST) -> nas.playlistSongs(id.removePrefix(LIST))
            id.startsWith(SEARCH) -> nas.search(id.removePrefix(SEARCH))
            else -> emptyList()
        }
        if (known.size > 20) known.clear()
        known[id] = list
        return list
    }

    private fun folder(id: String, name: String, kind: Int = MediaMetadata.MEDIA_TYPE_PLAYLIST) = MediaItem.Builder().setMediaId(id)
        .setMediaMetadata(MediaMetadata.Builder().setTitle(name).setIsBrowsable(true).setIsPlayable(false).setMediaType(kind).build()).build()

    private fun song(list: String, song: Song) = MediaItem.Builder().setMediaId("$list|${song.id}")
        .setMediaMetadata(
            MediaMetadata.Builder().setTitle(song.title).setArtist(song.artist).setAlbumTitle(song.album)
                .setIsBrowsable(false).setIsPlayable(true).setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC).build()
        ).build()

    companion object {
        const val ROOT = "root"
        const val TODAY = "today"
        const val QUEUE = "queue"
        const val FAVOURITES = "favourites"
        const val LISTS = "lists"
        const val RANDOM = "random"
        const val SAVED = "saved"
        private const val LIST = "list:"
        private const val SEARCH = "search:"
        private const val MOST = 200 // more only makes a car slow
    }
}
