package dev.qnapmusic.app

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.ForwardingSimpleBasePlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.core.app.NotificationCompat
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaNotification
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.LibraryResult
import androidx.media3.session.SessionError
import androidx.media3.datasource.DataSourceBitmapLoader
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import java.util.concurrent.Callable
import java.util.concurrent.Executors

/** Notification, lock screen, headset, Bluetooth and car controls. */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {
    private var session: MediaLibrarySession? = null

    override fun onCreate() {
        super.onCreate()
        // After a crash the system starts this again by itself.
        if ((application as MusicApp).crashes.bare) return stopSelf()
        val engine = (application as MusicApp).engine
        val images = DataSourceBitmapLoader(
            MoreExecutors.listeningDecorator(Executors.newSingleThreadExecutor()), engine.dataSources
        )
        session = MediaLibrarySession.Builder(this, SessionPlayer(engine), Car(application as MusicApp))
            .setBitmapLoader(CacheBitmapLoader(images))
            .setSessionActivity(
                PendingIntent.getActivity(
                    this, 0, packageManager.getLaunchIntentForPackage(packageName), PendingIntent.FLAG_IMMUTABLE
                )
            )
            .build()
        val crashes = (application as MusicApp).crashes
        if (crashes.gentle) setMediaNotificationProvider(PlainNotification(this, crashes))
        engine.onPlayer = { session?.player = SessionPlayer(engine) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (session != null) return super.onStartCommand(intent, flags, startId)
        stopSelf()
        return START_NOT_STICKY
    }

    override fun onGetSession(info: MediaSession.ControllerInfo) = session

    // Swiping the app away stops it only when nothing is playing.
    override fun onTaskRemoved(rootIntent: Intent?) {
        val app = application as MusicApp
        app.crashes.fine() // some devices end the whole app now
        if (!app.engine.exo.isPlaying) stopSelf()
    }

    override fun onDestroy() {
        (application as MusicApp).engine.onPlayer = null
        session?.release()
        session = null
        super.onDestroy()
    }
}

/** Lets a car show the lists of [Shelves] and play from them. */
@OptIn(UnstableApi::class)
private class Car(private val app: MusicApp) : MediaLibraryService.MediaLibrarySession.Callback {
    private val worker = MoreExecutors.listeningDecorator(Executors.newFixedThreadPool(2))
    private val shelves get() = app.shelves

    // What is in the library is nobody else's business.
    private fun known(browser: MediaSession.ControllerInfo) =
        browser.isTrusted || browser.packageName == app.packageName || browser.packageName in CARS

    private fun <T : Any> ask(browser: MediaSession.ControllerInfo, what: () -> LibraryResult<T>): ListenableFuture<LibraryResult<T>> =
        if (!known(browser)) Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_PERMISSION_DENIED))
        else worker.submit(Callable { runCatching(what).getOrElse { LibraryResult.ofError(SessionError.ERROR_IO) } })

    private fun page(items: List<MediaItem>, page: Int, size: Int): ImmutableList<MediaItem> {
        val from = minOf(items.size.toLong(), page.toLong() * size).toInt()
        return ImmutableList.copyOf(items.subList(from, minOf(items.size.toLong(), from.toLong() + size).toInt()))
    }

    override fun onGetLibraryRoot(
        session: MediaLibraryService.MediaLibrarySession, browser: MediaSession.ControllerInfo, params: MediaLibraryService.LibraryParams?
    ) = ask(browser) { LibraryResult.ofItem(shelves.root(), params) }

    override fun onGetChildren(
        session: MediaLibraryService.MediaLibrarySession, browser: MediaSession.ControllerInfo, parentId: String, page: Int, pageSize: Int,
        params: MediaLibraryService.LibraryParams?
    ) = ask(browser) { LibraryResult.ofItemList(page(shelves.children(parentId), page, pageSize), params) }

    override fun onSearch(
        session: MediaLibraryService.MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, params: MediaLibraryService.LibraryParams?
    ) = ask(browser) {
        session.notifySearchResultChanged(browser, query, shelves.found(query).size, params)
        LibraryResult.ofVoid(params)
    }

    override fun onGetSearchResult(
        session: MediaLibraryService.MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, page: Int, pageSize: Int,
        params: MediaLibraryService.LibraryParams?
    ) = ask(browser) { LibraryResult.ofItemList(page(shelves.found(query), page, pageSize), params) }

    override fun onSetMediaItems(
        session: MediaSession, controller: MediaSession.ControllerInfo, items: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long
    ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> = worker.submit(Callable {
        if (!known(controller)) throw UnsupportedOperationException()
        val item = items.getOrNull(maxOf(0, startIndex)) ?: throw UnsupportedOperationException()
        val words = item.requestMetadata.searchQuery
        val (songs, first) = if (words != null || item.mediaId.isEmpty()) shelves.said(words.orEmpty()) to 0 else shelves.chosen(item.mediaId)
        if (songs.isEmpty()) throw UnsupportedOperationException()
        SessionPlayer.chosen = songs to first
        MediaSession.MediaItemsWithStartPosition(listOf(item), 0, C.TIME_UNSET)
    })

    private companion object {
        val CARS = setOf(
            "com.google.android.projection.gearhead", "com.google.android.carassistant", "com.google.android.googlequicksearchbox",
            "com.android.bluetooth", "com.google.android.bluetooth"
        )
    }
}

/** The usual one; once the system refused it, one without buttons and style. */
@OptIn(UnstableApi::class)
private class PlainNotification(private val context: Context, private val crashes: Crashes) : MediaNotification.Provider {
    private val usual = DefaultMediaNotificationProvider(context)

    override fun createNotification(
        session: MediaSession, buttons: ImmutableList<CommandButton>, actions: MediaNotification.ActionFactory,
        changed: MediaNotification.Provider.Callback
    ): MediaNotification {
        val made = usual.createNotification(session, buttons, actions, changed)
        if (!crashes.refused) return made
        val song = session.player.mediaMetadata
        val plain = NotificationCompat.Builder(context, DefaultMediaNotificationProvider.DEFAULT_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(song.title).setContentText(song.artist)
            .setContentIntent(session.sessionActivity).setOngoing(true).build()
        return MediaNotification(made.notificationId, plain)
    }

    override fun handleCustomCommand(session: MediaSession, action: String, extras: Bundle) =
        usual.handleCustomCommand(session, action, extras)
}

/** Shows the system one song with its real length, and sends next/previous/seek to the engine. */
@OptIn(UnstableApi::class)
private class SessionPlayer(private val engine: Engine) : ForwardingSimpleBasePlayer(engine.exo) {
    private val commands = Player.Commands.Builder().addAll(
        COMMAND_PLAY_PAUSE, COMMAND_STOP, COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, COMMAND_SEEK_TO_NEXT,
        COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
        COMMAND_SET_MEDIA_ITEM, COMMAND_CHANGE_MEDIA_ITEMS, COMMAND_PREPARE,
        COMMAND_GET_CURRENT_MEDIA_ITEM, COMMAND_GET_METADATA, COMMAND_GET_TIMELINE, COMMAND_GET_AUDIO_ATTRIBUTES
    ).build()

    override fun getState(): State {
        val state = super.getState().buildUpon().setAvailableCommands(commands)
        val item = engine.exo.currentMediaItem ?: return state.build()
        return state
            .setPlaylist(
                listOf(
                    MediaItemData.Builder(item.mediaId)
                        .setMediaItem(item)
                        .setMediaMetadata(item.mediaMetadata)
                        .setDurationUs(if (engine.durationMs > 0) engine.durationMs * 1000 else C.TIME_UNSET)
                        .setIsSeekable(true)
                        .build()
                )
            )
            .setCurrentMediaItemIndex(0)
            .setContentPositionMs { engine.positionMs }
            .setContentBufferedPositionMs { engine.positionMs }
            .setTotalBufferedDurationMs { 0 }
            .build()
    }

    override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> {
        if (playWhenReady) engine.play() else engine.pause()
        return Futures.immediateVoidFuture()
    }

    // Only what [Car] has looked up is played, never an address from another app.
    override fun handleSetMediaItems(mediaItems: List<MediaItem>, startIndex: Int, startPositionMs: Long): ListenableFuture<*> {
        chosen?.let { (songs, first) -> engine.playList(songs, first) }
        chosen = null
        return Futures.immediateVoidFuture()
    }

    override fun handleAddMediaItems(index: Int, mediaItems: List<MediaItem>): ListenableFuture<*> = Futures.immediateVoidFuture()
    override fun handleRemoveMediaItems(fromIndex: Int, toIndex: Int): ListenableFuture<*> = Futures.immediateVoidFuture()
    override fun handleMoveMediaItems(fromIndex: Int, toIndex: Int, newIndex: Int): ListenableFuture<*> = Futures.immediateVoidFuture()
    override fun handleReplaceMediaItems(fromIndex: Int, toIndex: Int, mediaItems: List<MediaItem>): ListenableFuture<*> = Futures.immediateVoidFuture()
    override fun handlePrepare(): ListenableFuture<*> = Futures.immediateVoidFuture()

    companion object {
        @Volatile
        var chosen: Pair<List<Song>, Int>? = null
    }

    override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> {
        when (seekCommand) {
            COMMAND_SEEK_TO_NEXT, COMMAND_SEEK_TO_NEXT_MEDIA_ITEM -> engine.next()
            COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM -> engine.previous()
            else -> engine.seek(if (positionMs == C.TIME_UNSET) 0 else positionMs)
        }
        return Futures.immediateVoidFuture()
    }
}
