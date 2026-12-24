package dev.qnapmusic.app

/** Keeps the watch informed where the NAS is, also when only the watch woke this app. */
class PhoneApp : MusicApp() {
    override fun onCreate() {
        super.onCreate()
        finder.onFound = { WatchLink(this).sendAccount() }
    }
}
