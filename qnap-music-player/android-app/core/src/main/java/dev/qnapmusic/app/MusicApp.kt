package dev.qnapmusic.app

import android.app.Application

open class MusicApp : Application() {
    lateinit var network: Network
        private set
    lateinit var account: Account
        private set
    lateinit var saved: SavedSongs
        private set
    lateinit var engine: Engine
        private set

    override fun onCreate() {
        super.onCreate()
        network = Network(this)
        account = Account(this)
        saved = SavedSongs(this, network, account)
        engine = Engine(this, network, account, saved)
    }
}
