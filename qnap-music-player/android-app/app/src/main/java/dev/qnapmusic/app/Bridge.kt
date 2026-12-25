package dev.qnapmusic.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject

/** Everything the screens can ask of the phone. Used by web/native.js. */
class Bridge(private val activity: MainActivity, private val app: MusicApp) {
    private val engine get() = app.engine
    private val network get() = app.network

    private val watch = WatchLink(app)
    private val upgrade = activity.upgrade

    private fun onMain(action: () -> Unit) = activity.runOnUiThread(action)

    // --- addresses

    /** Returns {"error": "home" | "away" | "empty"} when an address makes no sense. */
    @JavascriptInterface
    fun setAddresses(home: String, away: String): String {
        val values = listOf("home" to home, "away" to away).map { (name, text) ->
            val value = Address.normalize(text)
            if (value == null && text.isNotBlank()) return JSONObject().put("error", name).toString()
            value.orEmpty()
        }
        if (values.all { it.isEmpty() }) return JSONObject().put("error", "empty").toString()
        network.setAddresses(values[0], values[1])
        watch.sendAccount()
        return network.toJson().toString()
    }

    @JavascriptInterface
    fun network(): String = network.toJson().toString()

    /** Tests both addresses. Blocks the page's script thread for a few seconds at most, so it runs aside. */
    @JavascriptInterface
    fun recheck() {
        Thread {
            network.recheck()
            activity.send(JSONObject().put("type", "network").put("network", network.toJson()))
        }.start()
    }

    /** Looks for the NAS in the home network. Answers with a "found" event. */
    @JavascriptInterface
    fun find() {
        Thread {
            val list = runCatching { network.find() }.getOrDefault(emptyList())
            activity.send(JSONObject().put("type", "found").put("addresses", JSONArray(list)))
        }.start()
    }

    @JavascriptInterface
    fun openTailscale() = onMain {
        val installed = activity.packageManager.getLaunchIntentForPackage("com.tailscale.ipn")
        val store = Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=com.tailscale.ipn"))
        runCatching { activity.startActivity(installed ?: store) }
    }

    // --- account

    @JavascriptInterface
    fun setAuth(user: String, token: String, salt: String) {
        app.account.set(user, token, salt)
        watch.sendAccount()
    }

    @JavascriptInterface
    fun logout() = onMain {
        engine.clear()
        app.account.clear()
    }

    // --- songs saved on the phone

    @JavascriptInterface
    fun saved(): String = app.saved.toJson().toString()

    @JavascriptInterface
    fun save(songs: String, rate: Int) = app.saved.save(Song.parse(songs), rate)

    @JavascriptInterface
    fun stopSaving() = app.saved.stop()

    @JavascriptInterface
    fun removeSaved(ids: String) {
        val list = JSONArray(ids)
        app.saved.remove(List(list.length()) { list.getString(it) })
    }

    /** [[id from before, id now], …], after files were renamed on the NAS. */
    @JavascriptInterface
    fun moveSaved(pairs: String) {
        val list = JSONArray(pairs)
        app.saved.move(List(list.length()) { list.getJSONArray(it).run { getString(0) to getString(1) } })
    }

    @JavascriptInterface
    fun clearSaved() = app.saved.clear()

    /** The watch downloads the songs itself. Answers with a "watch" event. */
    @JavascriptInterface
    fun saveOnWatch(songs: String) = watch.sendSongs(songs) { status ->
        activity.send(JSONObject().put("type", "watch").put("status", status))
    }

    // --- music that is on the phone anyway

    @JavascriptInterface
    fun localRoots(): String = app.local.roots().toString()

    /** "phone", "folder" or "files". Answers with a "local" event when that is done. */
    @JavascriptInterface
    fun localPick(kind: String) = onMain { activity.pickMusic(kind) }

    @JavascriptInterface
    fun localDrop(id: String) = app.local.drop(id)

    // --- playback

    // A long queue comes and goes in parts, see PART in web/native.js.
    private var parts = ArrayList<Song>()

    @JavascriptInterface
    fun addQueue(json: String) {
        parts.addAll(Song.read(json.reader()))
    }

    /** The last part, or all of it. */
    @JavascriptInterface
    fun setQueue(json: String, index: Int, serial: Int) {
        addQueue(json)
        val songs = parts
        parts = ArrayList()
        onMain { engine.setQueue(songs, index, serial) }
    }

    @JavascriptInterface
    fun queue(from: Int, count: Int): String = engine.queue.let { Song.format(it.subList(minOf(from, it.size), minOf(from + count, it.size))) }

    /** Why the app stopped the last time, if it was not on purpose. */
    @JavascriptInterface
    fun crash(): String = app.crashes.last()

    /** The same once, right after it happened; empty otherwise. */
    @JavascriptInterface
    fun stopped(): String = activity.why.also { activity.why = "" }

    /** The first screen has said it already. */
    @JavascriptInterface
    fun told() = true

    @JavascriptInterface
    fun playAt(index: Int, autoplay: Boolean, serial: Int) = onMain { engine.playAt(index, autoplay, serial) }

    @JavascriptInterface
    fun play() = onMain { engine.play() }

    @JavascriptInterface
    fun pause() = onMain { engine.pause() }

    @JavascriptInterface
    fun seek(seconds: Double) = onMain { engine.seek((seconds * 1000).toLong()) }

    @JavascriptInterface
    fun setRepeat(mode: String) = onMain { engine.setRepeat(mode) }

    /** Stops the music in so many seconds or after this song; 0 and false for never. */
    @JavascriptInterface
    fun setSleep(seconds: Int, afterSong: Boolean) = onMain { engine.setSleep(seconds, afterSong) }

    @JavascriptInterface
    fun setQuality(value: String) = onMain { engine.setQuality(value) }

    /** Surround sound as two channels. */
    @JavascriptInterface
    fun setStereo(on: Boolean) = onMain { if (engine.stereo != on) engine.stereo = on }

    /** Seconds in which a song goes over into the next, 0 for never. */
    @JavascriptInterface
    fun setFade(seconds: Int) = onMain { if (engine.fade != seconds) engine.fade = seconds.coerceIn(0, 12) }

    /** Televisions and loudspeakers in the home network. Answers with a "screens" event. */
    @JavascriptInterface
    fun findScreens() {
        Thread {
            val list = runCatching { Televisions.find() }.getOrDefault(emptyList())
            activity.send(JSONObject().put("type", "screens").put("places", JSONArray(list)))
        }.start()
    }

    /** Every song as loud as the others. */
    @JavascriptInterface
    fun setEven(on: Boolean) = onMain { if (engine.evenly != on) engine.evenly = on }

    /** Ten gains in dB, or [] for off. */
    @JavascriptInterface
    fun setEqualizer(gains: String) {
        val list = JSONArray(gains)
        val values = List(list.length()) { list.getDouble(it) }
        onMain { engine.setEqualizer(values) }
    }

    // --- this app

    /** What the device calls itself; web/eink.js recognises e-readers by it. */
    @JavascriptInterface
    fun device(): String =
        listOf(Build.MANUFACTURER, Build.BRAND, Build.MODEL, Build.DEVICE, Build.PRODUCT, Build.HARDWARE, Build.DISPLAY, Build.FINGERPRINT)
            .joinToString(" ")

    /** This device in the NAS's list of who plays what, see [Places]. */
    @JavascriptInterface
    fun deviceId(): String = app.places.device

    @JavascriptInterface
    fun version(): String = activity.packageManager.getPackageInfo(activity.packageName, 0).versionName.orEmpty()

    /** Fetches the newest app from the NAS and has Android ask whether to install it. */
    @JavascriptInterface
    fun upgrade(sum: String) = upgrade.start(sum, ::upgrading)

    /** The same with the browser, for devices whose installer does not come up. */
    @JavascriptInterface
    fun upgradeInBrowser() = upgrade.browse(::upgrading)

    @JavascriptInterface
    fun allowUpgrade() = upgrade.allow(::upgrading)

    @JavascriptInterface
    fun upgradeReport(): String = upgrade.report()

    private fun upgrading(status: String, percent: Int) =
        activity.send(JSONObject().put("type", "upgrade").put("status", status).put("percent", percent))

    /** Asks for a "state" event (and "ready" if the saved queue is loaded). */
    @JavascriptInterface
    fun sync() = onMain {
        activity.send(JSONObject().put("type", if (engine.ready) "ready" else "state").put("state", engine.state()))
    }
}
