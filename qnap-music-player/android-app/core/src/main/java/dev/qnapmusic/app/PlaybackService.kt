package dev.qnapmusic.app

import android.app.PendingIntent
import android.content.Intent
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.ForwardingSimpleBasePlayer
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.datasource.DataSourceBitmapLoader
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import java.util.concurrent.Executors

/** Notification, lock screen, headset and Bluetooth controls. */
@OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService() {
    private var session: MediaSession? = null

    override fun onCreate() {
        super.onCreate()
        val engine = (application as MusicApp).engine
        val images = DataSourceBitmapLoader(
            MoreExecutors.listeningDecorator(Executors.newSingleThreadExecutor()), engine.dataSources
        )
        session = MediaSession.Builder(this, SessionPlayer(engine))
            .setBitmapLoader(CacheBitmapLoader(images))
            .setSessionActivity(
                PendingIntent.getActivity(
                    this, 0, packageManager.getLaunchIntentForPackage(packageName), PendingIntent.FLAG_IMMUTABLE
                )
            )
            .build()
        engine.onPlayer = { session?.player = SessionPlayer(engine) }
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

/** Shows the system one song with its real length, and sends next/previous/seek to the engine. */
@OptIn(UnstableApi::class)
private class SessionPlayer(private val engine: Engine) : ForwardingSimpleBasePlayer(engine.exo) {
    private val commands = Player.Commands.Builder().addAll(
        COMMAND_PLAY_PAUSE, COMMAND_STOP, COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, COMMAND_SEEK_TO_NEXT,
        COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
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

    override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> {
        when (seekCommand) {
            COMMAND_SEEK_TO_NEXT, COMMAND_SEEK_TO_NEXT_MEDIA_ITEM -> engine.next()
            COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM -> engine.previous()
            else -> engine.seek(if (positionMs == C.TIME_UNSET) 0 else positionMs)
        }
        return Futures.immediateVoidFuture()
    }
}
