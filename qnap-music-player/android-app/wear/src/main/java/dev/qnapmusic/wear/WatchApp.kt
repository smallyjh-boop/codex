package dev.qnapmusic.wear

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import dev.qnapmusic.app.MusicApp
import dev.qnapmusic.app.SavedSongs
import dev.qnapmusic.app.Song

class WatchApp : MusicApp() {
    private val prefs by lazy { getSharedPreferences("watch", Context.MODE_PRIVATE) }

    /** Highest bitrate of saved and streamed songs; originals are too large for a watch. */
    var rate: Int
        get() = prefs.getInt("rate", 192)
        set(value) {
            prefs.edit().putInt("rate", value).apply()
            engine.setQuality(value.toString())
        }

    override fun onCreate() {
        super.onCreate()
        engine.setQuality(rate.toString())
        saved.listeners.add(WifiForSaving(this))
    }

    fun signIn(home: String, away: String, user: String, token: String, salt: String) {
        network.setAddresses(home, away)
        account.set(user, token, salt)
    }

    fun signOut() {
        saved.clear()
        engine.clear()
        account.clear()
    }

    fun play(songs: List<Song>, start: Int = 0) {
        if (songs.isEmpty()) return
        engine.setQueue(Song.format(songs), songs, start, 0)
        engine.playAt(start, true, 0)
    }
}

/**
 * Next to the phone a watch keeps its Wi-Fi off and goes through Bluetooth.
 * Ask for Wi-Fi while songs are being saved; without it Bluetooth still works.
 */
private class WifiForSaving(private val app: WatchApp) : SavedSongs.Listener {
    private val manager = app.getSystemService(ConnectivityManager::class.java)
    private var request: ConnectivityManager.NetworkCallback? = null

    @Synchronized
    override fun onSaved(id: String?) {
        if (request != null || app.saved.total == 0) return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                manager.bindProcessToNetwork(network)
            }

            override fun onLost(network: Network) {
                manager.bindProcessToNetwork(null)
            }
        }
        val wifi = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build()
        if (runCatching { manager.requestNetwork(wifi, callback) }.isSuccess) request = callback
    }

    @Synchronized
    override fun onFinished(result: SavedSongs.Result) {
        request?.let { runCatching { manager.unregisterNetworkCallback(it) } }
        request = null
        manager.bindProcessToNetwork(null)
    }
}
