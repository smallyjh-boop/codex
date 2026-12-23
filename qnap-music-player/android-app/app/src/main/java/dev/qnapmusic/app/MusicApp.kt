package dev.qnapmusic.app

import android.app.Application

class MusicApp : Application() {
    lateinit var network: Network
        private set
    lateinit var engine: Engine
        private set

    override fun onCreate() {
        super.onCreate()
        network = Network(this)
        engine = Engine(this, network)
    }
}
