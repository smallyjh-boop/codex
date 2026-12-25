package dev.qnapmusic.app

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import android.media.AudioDeviceInfo
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.extractor.DefaultExtractorsFactory
import java.io.File
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Plays the queue without needing the screen: next song, repeat, converting
 * formats, switching network, play counts and remembering the position.
 *
 * ExoPlayer only ever holds the current and the following song, so a queue of
 * 50,000 songs costs nothing. Everything here runs on the main thread.
 */
@OptIn(UnstableApi::class)
class Engine(
    private val context: Context,
    private val network: Network,
    private val account: Account,
    private val saved: SavedSongs,
    private val crashes: Crashes,
    private val places: Places,
    private val even: Loudness
) : Player.Listener {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val prefs = context.getSharedPreferences("player", Context.MODE_PRIVATE)
    private val queueFile = File(context.filesDir, "queue.json")

    // Saved songs are plain files; everything else comes from the NAS.
    val dataSources: DataSource.Factory = DefaultDataSource.Factory(context, NasDataSource.Factory(network))
    private val equalizer = Equalizer()
    private var equalizing = false // the player was built with the equalizer in it
    var exo: ExoPlayer = build(context)
        private set

    /** Where the sound goes, null for the system's choice, and how loud there (0 to 1). */
    var output: AudioDeviceInfo? = null
        private set
    var loudness = 1f
        private set

    fun setOutput(device: AudioDeviceInfo?, volume: Float) {
        output = device
        loudness = volume
        exo.setPreferredAudioDevice(device)
        exo.volume = volume * level
    }

    // --- every song as loud as the others

    private var level = 1f
    private var moving: Runnable? = null

    var stereo: Boolean
        get() = account.stereo
        set(on) {
            prefs.edit().putBoolean("stereo", on).apply()
            account.stereo = on
            prepareNext() // from the next song on
        }

    var evenly: Boolean
        get() = prefs.getBoolean("even", true)
        set(value) {
            prefs.edit().putBoolean("even", value).apply()
            adjust()
        }

    private fun wanted(song: Song) = if (evenly) even.level(song.id) else 1f

    /** The volume for the current song; the next ones are measured meanwhile. */
    private fun adjust() {
        val song = current ?: return
        go(wanted(song), false)
        if (!evenly) return
        val at = index
        even.learn(listOf(song)) {
            main.post {
                if (current === song) {
                    go(wanted(song), true)
                    even.learn(queue.subList(minOf(at + 1, queue.size), minOf(at + 4, queue.size)))
                }
            }
        }
    }

    // A song that plays already changes slowly.
    private fun go(to: Float, slowly: Boolean) {
        moving?.let(main::removeCallbacks)
        val from = level
        var step = if (slowly && exo.isPlaying && from != to) 0 else 19
        val move = object : Runnable {
            override fun run() {
                step += 1
                level = from + (to - from) * step / 20
                exo.volume = loudness * level
                if (step < 20) main.postDelayed(this, 50)
            }
        }
        moving = move
        move.run()
    }

    /** Called with a new player: the notification has to follow it. */
    var onPlayer: (() -> Unit)? = null

    private fun build(context: Context): ExoPlayer {
        equalizer.gains = savedGains() ?: DoubleArray(Bands.FREQUENCIES.size)
        equalizing = savedGains() != null
        val renderers = object : DefaultRenderersFactory(context) {
            // Without the equalizer 24-bit files go out in full; with it everything is 16 bit.
            override fun buildAudioSink(context: Context, float: Boolean, params: Boolean): AudioSink =
                DefaultAudioSink.Builder(context).setEnableFloatOutput(!equalizing && !crashes.gentle)
                    .setAudioProcessors(if (equalizing) arrayOf(equalizer) else emptyArray()).build()
        }
        // Lossless files need more in store than the usual 50 seconds of a compressed one.
        val memory = (context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager).memoryClass // MB
        val store = DefaultLoadControl.Builder().apply {
            if (crashes.gentle) setBufferDurationsMs(30_000, 50_000, 2_500, 5_000).setTargetBufferBytes(8 shl 20)
            else setBufferDurationsMs(60_000, 180_000, 1_000, 3_000).setTargetBufferBytes(minOf(48, memory / 5) shl 20)
        }.build()
        return ExoPlayer.Builder(context, renderers).setLoadControl(store)
            .setMediaSourceFactory(
                // Converted MP3 files carry no index; their fixed bitrate is enough to seek.
                DefaultMediaSourceFactory(dataSources, DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true))
            )
            .setAudioAttributes(
                AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(),
                true
            )
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
    }

    private fun savedGains(): DoubleArray? = prefs.getString("equalizer", "")!!.split(',').mapNotNull { it.toDoubleOrNull() }
        .takeIf { it.size == Bands.FREQUENCIES.size }?.toDoubleArray()

    /** An empty list plays files untouched. */
    fun setEqualizer(gains: List<Double>) {
        prefs.edit().putString("equalizer", gains.joinToString(",")).apply()
        val wanted = savedGains()
        equalizer.gains = wanted ?: DoubleArray(Bands.FREQUENCIES.size)
        if ((wanted != null) == equalizing) return
        val old = exo
        val at = positionMs
        val playing = old.playWhenReady
        val loaded = old.mediaItemCount > 0
        old.removeListener(this)
        old.release()
        exo = build(context)
        setOutput(output, loudness)
        exo.pauseAtEndOfMediaItems = sleepAfterSong
        exo.addListener(this)
        onPlayer?.invoke()
        if (loaded) load(playing, at, force = transcoding, sameSong = true, fromNas = false)
    }

    /** Sends events to the screen while it is open. */
    var onEvent: ((JSONObject) -> Unit)? = null

    @Volatile
    var queue: List<Song> = emptyList()
        private set
    private var index = -1
    private var serial = 0 // echoes the screen's last command, so it can ignore older events
    var repeat = "off"
        private set
    private var quality = "auto"
    private var offset = 0 // seconds skipped at the start of a converted stream
    private var transcoding = false
    private var plain = false // converted to MP3, because FLAC did not work
    private var failures = 0
    private var retries = 0
    private var waitingForNetwork = false
    private var reportedStart = false
    private var reportedPlay = false
    private var ticks = 0
    private var sleepAt = 0L // elapsedRealtime when the music stops, 0 for never
    private var sleepAfterSong = false
    private var steady = 0 // seconds the music has played since it was started
    var ready = false
        private set

    val current: Song? get() = queue.getOrNull(index)
    val positionMs: Long get() = offset * 1000L + exo.currentPosition
    val durationMs: Long
        get() {
            val real = exo.duration
            return if (!transcoding && real != C.TIME_UNSET && real > 0) real else (current?.seconds ?: 0) * 1000L
        }

    init {
        account.stereo = prefs.getBoolean("stereo", false)
        exo.addListener(this)
        network.listeners.add { main.post(::networkChanged) }
        worker.execute(::restore)
        main.post(::tick)
    }

    // --- commands

    fun setQueue(songs: List<Song>, newIndex: Int, newSerial: Int) {
        queue = songs
        index = newIndex
        serial = newSerial
        worker.execute { if (queue === songs) keep(songs) }
        savePosition()
        if (songs.isEmpty()) {
            crashes.fine()
            exo.stop()
            exo.clearMediaItems()
            offset = 0
        } else {
            prepareNext()
        }
    }

    fun playAt(newIndex: Int, autoplay: Boolean, newSerial: Int) {
        index = newIndex
        serial = newSerial
        failures = 0
        load(autoplay)
    }

    fun setRepeat(mode: String) {
        repeat = mode
        prefs.edit().putString("repeat", mode).apply()
        prepareNext()
    }

    fun setSleep(seconds: Int, afterSong: Boolean) {
        sleepAt = if (seconds > 0) SystemClock.elapsedRealtime() + seconds * 1000L else 0
        sleepAfterSong = afterSong
        exo.pauseAtEndOfMediaItems = afterSong
        sendState()
    }

    private fun sleepIsOver() = sleepAt > 0 && SystemClock.elapsedRealtime() >= sleepAt

    fun setQuality(value: String) {
        quality = value
        prepareNext()
    }

    fun play() {
        if (current == null) return
        if (exo.mediaItemCount == 0) return load(true, positionMs)
        starting()
        if (exo.playbackState == Player.STATE_IDLE) exo.prepare()
        if (exo.playbackState == Player.STATE_ENDED) return load(true)
        exo.play()
    }

    fun pause() {
        crashes.fine()
        exo.pause()
    }

    private fun starting() {
        if (sleepIsOver()) sleepAt = 0 // it ran out while paused
        steady = 0
        crashes.starting()
    }

    fun next() {
        if (index + 1 < queue.size) index += 1 else if (repeat == "all") index = 0 else return
        load(true)
    }

    fun previous() {
        if (positionMs > 3000 || index <= 0) return seek(0)
        index -= 1
        load(true)
    }

    fun seek(ms: Long) {
        if (current == null) return
        val target = ms.coerceIn(0, durationMs)
        // A converted stream has no index to seek in: ask the server to start there.
        if (transcoding) load(exo.playWhenReady, target, force = true, sameSong = true) else exo.seekTo(target)
        savePosition(target)
        sendState()
    }

    fun clear() {
        setQueue(emptyList(), -1, serial)
        val sound = prefs.getString("equalizer", "")
        val same = evenly
        val two = stereo
        prefs.edit().clear().putString("equalizer", sound).putBoolean("even", same).putBoolean("stereo", two).apply() // the sound belongs to the phone
    }

    // --- loading

    private fun cap(): Int {
        val wanted = quality.toIntOrNull() ?: if (network.active == Network.Place.AWAY) 192 else 0
        return if (wanted == 0 && crashes.bare) 320 else wanted
    }

    private fun item(song: Song, file: Uri?, transcode: Boolean, startSeconds: Int = 0, plain: Boolean = false): MediaItem {
        val query = mutableListOf("id" to song.id)
        if (account.stereo) query += "stereo" to "1"
        if (transcode) {
            query += song.conversion(cap(), plain)
            query += "timeOffset" to startSeconds.toString()
        }
        val cover = if (song.cover.isEmpty() || crashes.gentle) null else account.media("getCoverArt", "id" to song.cover, "size" to "512")
        return MediaItem.Builder()
            .setMediaId(song.id)
            .setUri(file ?: account.media("stream", *query.toTypedArray()))
            .setTag(transcode)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(song.title).setArtist(song.artist).setAlbumTitle(song.album).setArtworkUri(cover)
                    .build()
            )
            .build()
    }

    private val playingFile: Boolean
        get() = exo.currentMediaItem?.localConfiguration?.uri?.scheme == "file"

    /** [fromNas] ignores the saved copy; [force] also has the server convert the song. */
    private fun load(
        autoplay: Boolean, startMs: Long = 0, force: Boolean = false, sameSong: Boolean = false, fromNas: Boolean = force,
        plain: Boolean = sameSong && this.plain
    ) {
        val song = current ?: return
        val file = fileOf(song, fromNas)
        transcoding = file == null && (force || song.needsTranscode(cap()))
        this.plain = plain
        offset = if (transcoding) (startMs / 1000).toInt() else 0
        if (!sameSong) {
            reportedStart = false
            reportedPlay = false
        }
        waitingForNetwork = false
        if (autoplay) starting()
        exo.setMediaItem(item(song, file, transcoding, offset, plain), if (transcoding) 0 else startMs)
        prepareNext()
        if (!sameSong) adjust()
        exo.playWhenReady = autoplay
        exo.prepare()
        savePosition(startMs)
        sendState()
    }

    /** The song on this phone: its own file or a saved copy. */
    private fun fileOf(song: Song, fromNas: Boolean = false): Uri? =
        LocalMusic.uri(song.id) ?: if (fromNas) null else saved.uri(song)

    // Queue the following song behind the current one so it starts without a gap.
    private fun prepareNext() {
        if (exo.mediaItemCount == 0) return
        if (exo.mediaItemCount > 1) exo.removeMediaItems(1, exo.mediaItemCount)
        val song = when {
            repeat == "one" -> current
            index + 1 < queue.size -> queue[index + 1]
            repeat == "all" -> queue.firstOrNull()
            else -> null
        } ?: return
        val file = fileOf(song)
        exo.addMediaItem(item(song, file, file == null && song.needsTranscode(cap())))
    }

    override fun onMediaItemTransition(item: MediaItem?, reason: Int) {
        if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) return
        if (repeat != "one") index = if (index + 1 < queue.size) index + 1 else 0
        transcoding = item?.localConfiguration?.tag == true
        plain = false
        offset = 0
        failures = 0
        reportedStart = false
        reportedPlay = false
        adjust()
        exo.removeMediaItem(0)
        prepareNext()
        savePosition(0)
        sendState()
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        if (isPlaying) {
            retries = 0
            failures = 0
        } else {
            savePosition()
            if (!exo.playWhenReady) places.stopped(queue, index, positionMs)
        }
        sendState()
    }

    override fun onPlaybackStateChanged(state: Int) {
        if (state == Player.STATE_ENDED && sleepAfterSong) setSleep(0, false)
        sendState()
    }

    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM && sleepAfterSong) {
            crashes.fine()
            setSleep(0, false)
        }
        sendState()
    }

    override fun onPlayerError(error: PlaybackException) {
        crashes.fine() // stopped properly
        val song = current ?: return
        val networkError = error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
            error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
            error.errorCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED
        when {
            // Gone or not playable, and the NAS does not have it.
            LocalMusic.isLocal(song.id) -> skipBroken(song)
            // The saved copy is damaged or was deleted: use the NAS.
            playingFile -> load(exo.playWhenReady, positionMs, sameSong = true, fromNas = true)
            networkError && retries >= 2 && network.active == null && nextSaved() >= 0 -> {
                send("unreachable") { put("skip", true) }
                index = nextSaved()
                load(exo.playWhenReady)
            }
            networkError -> {
                // Keep the place and carry on as soon as the NAS answers again.
                waitingForNetwork = true
                if (retries++ < 5) main.postDelayed(::resumeAfterNetwork, 2000L * retries)
                sendState()
            }
            !transcoding -> load(exo.playWhenReady, positionMs, force = true, sameSong = true)
            !plain && song.conversion(cap()) != song.conversion(cap(), plain = true) ->
                load(exo.playWhenReady, positionMs, force = true, sameSong = true, plain = true)
            else -> {
                places.tellFailed(song.id, listOfNotNull(error.errorCodeName, error.cause?.javaClass?.simpleName).joinToString(" "))
                skipBroken(song)
            }
        }
    }

    private fun skipBroken(song: Song) {
        failures += 1
        val skip = failures < 3 && index + 1 < queue.size
        send("failed") { put("title", song.title).put("skip", skip) }
        if (skip) {
            val count = failures
            next()
            failures = count
        } else {
            exo.playWhenReady = false
        }
    }

    private fun here(song: Song) = LocalMusic.isLocal(song.id) || saved.has(song.id)

    // The next song that plays without the NAS.
    private fun nextSaved(): Int {
        for (i in index + 1 until queue.size) if (here(queue[i])) return i
        return if (repeat == "all") queue.indexOfFirst(::here) else -1
    }

    private fun resumeAfterNetwork() {
        if (!waitingForNetwork) return
        waitingForNetwork = false
        if (transcoding) load(exo.playWhenReady, positionMs, force = true, sameSong = true) else exo.prepare()
    }

    private fun networkChanged() {
        if (network.active != null) {
            retries = 0
            resumeAfterNetwork()
        }
        prepareNext() // the bitrate limit depends on the route
        send("network") { put("network", network.toJson()) }
    }

    // --- progress, play counts, memory

    private fun tick() {
        if (sleepIsOver()) {
            sleepAt = 0
            pause()
            sendState()
        }
        if (exo.isPlaying) {
            if (++steady == 20) crashes.fine()
            val song = current
            if (song != null) {
                if (!reportedStart) {
                    reportedStart = true
                    scrobble(song, false)
                }
                if (!reportedPlay && durationMs > 0 && positionMs >= minOf(durationMs / 2, 240_000)) {
                    reportedPlay = true
                    scrobble(song, true)
                }
            }
            places.playing(queue, index, positionMs)
            // The page counts the seconds itself; slow storage and e-ink like it calm.
            if (ticks++ % 10 == 0) {
                savePosition()
                sendState()
            }
        }
        main.postDelayed(::tick, 1000)
    }

    private fun scrobble(song: Song, played: Boolean) {
        if (LocalMusic.isLocal(song.id)) return // the page counts these
        val path = account.path(
            "scrobble", "id" to song.id, "submission" to played.toString(), "time" to System.currentTimeMillis().toString()
        )
        worker.execute { runCatching { network.get(path).disconnect() } }
    }

    private fun savePosition(ms: Long = positionMs) {
        prefs.edit().putInt("index", index).putLong("position", ms).apply()
    }

    // A full disk must not stop the music.
    private fun keep(songs: List<Song>) = runCatching {
        val next = File(queueFile.path + ".new")
        next.bufferedWriter().use { Song.write(songs, it) }
        next.renameTo(queueFile)
    }

    // The queue of the last run comes back paused at the same place.
    private fun restore() {
        val songs = runCatching { queueFile.bufferedReader().use(Song::read) }.getOrDefault(emptyList())
        runCatching { network.base() } // the route decides whether to convert
        main.post {
            if (queue.isEmpty() && songs.isNotEmpty()) {
                queue = songs
                index = prefs.getInt("index", 0).coerceIn(songs.indices)
                repeat = prefs.getString("repeat", "off")!!
                load(false, prefs.getLong("position", 0))
            }
            ready = true
            send("ready") {}
        }
    }

    // --- events

    fun state(): JSONObject = JSONObject().apply {
        put("serial", serial)
        put("index", index)
        // While waiting for the network the user still sees "playing".
        put("playing", exo.playWhenReady && exo.playbackState != Player.STATE_ENDED && current != null)
        put("moving", exo.isPlaying)
        put("position", positionMs / 1000.0)
        put("duration", durationMs / 1000.0)
        put("repeat", repeat)
        put("sleep", if (sleepAfterSong) -1 else if (sleepAt > 0) maxOf(1, (sleepAt - SystemClock.elapsedRealtime()) / 1000) else 0)
        put("ready", ready)
    }

    private fun sendState() = send("state") { put("state", state()) }

    private fun send(type: String, fill: JSONObject.() -> Unit) {
        onEvent?.invoke(JSONObject().put("type", type).apply(fill))
    }
}
