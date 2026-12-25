package dev.qnapmusic.wear

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import dev.qnapmusic.app.Installer
import dev.qnapmusic.app.MusicApp
import dev.qnapmusic.app.Nas
import dev.qnapmusic.app.SavedSongs
import dev.qnapmusic.app.Song

class WatchApp : MusicApp("watch") {
    private val prefs by lazy { getSharedPreferences("watch", Context.MODE_PRIVATE) }

    /** Highest bitrate of saved and streamed songs; originals are too large for a watch. */
    var rate: Int
        get() = prefs.getInt("rate", 192)
        set(value) {
            prefs.edit().putInt("rate", value).apply()
            engine.setQuality(value.toString())
        }

    lateinit var phone: Phone
        private set

    override fun onCreate() {
        super.onCreate()
        phone = Phone(this)
        engine.setQuality(rate.toString())
        account.stereo = true // nobody listens to 5.1 on a watch
        saved.listeners.add(WifiForSaving(this))
        UpgradeJob.plan(this)
    }

    /** The screen is on this app. */
    @Volatile
    var shown = false

    /** A newer version on the NAS, as far as known. */
    @Volatile
    var newest: Installer.Release? = null

    /** What another device played last, to go on with here. */
    @Volatile
    var elsewhere: Nas.Place? = null

    /** Ids of favourite songs, as far as known. */
    @Volatile
    var likes: Set<String> = emptySet()

    /**
     * What the phone says, which comes again and again. Only news counts: this
     * watch may have found a newer address itself, or be signed out on purpose.
     */
    @Synchronized
    fun fromPhone(home: String, away: String, user: String, token: String, salt: String) {
        val news = listOf(home, away, user, token, salt).hashCode()
        if (token.isEmpty() || prefs.getInt("phone", 0) == news) return
        prefs.edit().putInt("phone", news).apply()
        signIn(home, away, user, token, salt)
        network.changed()
    }

    /** Signs in as on the phone, also after signing out here. */
    fun likePhone() {
        prefs.edit().remove("phone").apply()
        phone.askForAccount()
        PhoneListener.catchUp(this)
    }

    fun signIn(home: String, away: String, user: String, token: String, salt: String) {
        network.setAddresses(home, away)
        account.set(user, token, salt)
    }

    fun signOut() {
        saved.clear()
        engine.clear()
        account.clear()
        elsewhere = null
    }

    fun play(songs: List<Song>, start: Int = 0) {
        if (songs.isEmpty()) return
        elsewhere = null
        engine.setQueue(songs, start, 0)
        engine.playAt(start, true, 0)
    }
}

/**
 * Next to the phone a watch keeps its Wi-Fi off and goes through Bluetooth.
 * Ask for Wi-Fi while songs are being saved; without it they come through the phone.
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
                app.network.changed() // at home this is much faster than through the phone
            }

            override fun onLost(network: Network) {
                manager.bindProcessToNetwork(null)
                app.network.changed()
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
