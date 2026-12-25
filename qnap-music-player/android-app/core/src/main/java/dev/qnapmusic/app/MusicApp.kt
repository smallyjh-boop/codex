package dev.qnapmusic.app

import android.app.Application

/** [kind] is the NAS's name for this app, see [Installer]. */
open class MusicApp(private val kind: String = "android") : Application() {
    lateinit var network: Network
        private set
    lateinit var account: Account
        private set
    lateinit var finder: Finder
        private set
    lateinit var saved: SavedSongs
        private set
    lateinit var local: LocalMusic
        private set
    lateinit var places: Places
        private set
    lateinit var engine: Engine
        private set
    lateinit var installer: Installer
        private set

    lateinit var crashes: Crashes
        private set

    override fun onCreate() {
        super.onCreate()
        crashes = Crashes(this)
        crashes.survive()
        network = Network(this)
        account = Account(this)
        finder = Finder(this, network, account)
        saved = SavedSongs(this, network, account)
        local = LocalMusic(this)
        places = Places(this, network, account, watch = kind == "watch")
        engine = Engine(this, network, account, saved, crashes, places)
        installer = Installer(this, kind)
    }
}
