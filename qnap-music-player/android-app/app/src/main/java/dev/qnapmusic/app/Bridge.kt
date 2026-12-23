package dev.qnapmusic.app

import android.content.Intent
import android.net.Uri
import android.webkit.JavascriptInterface
import org.json.JSONObject

/** Everything the screens can ask of the phone. Used by web/native.js. */
class Bridge(private val activity: MainActivity, private val app: MusicApp) {
    private val engine get() = app.engine
    private val network get() = app.network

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

    @JavascriptInterface
    fun openTailscale() = onMain {
        val installed = activity.packageManager.getLaunchIntentForPackage("com.tailscale.ipn")
        val store = Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=com.tailscale.ipn"))
        runCatching { activity.startActivity(installed ?: store) }
    }

    // --- account

    @JavascriptInterface
    fun setAuth(user: String, token: String, salt: String) = engine.setAuth(user, token, salt)

    @JavascriptInterface
    fun logout() = onMain {
        engine.clear()
        engine.clearAuth()
    }

    // --- playback

    @JavascriptInterface
    fun setQueue(json: String, index: Int, serial: Int) {
        val songs = Song.parse(json)
        onMain { engine.setQueue(json, songs, index, serial) }
    }

    @JavascriptInterface
    fun queue(): String = engine.queueJson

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

    @JavascriptInterface
    fun setQuality(value: String) = onMain { engine.setQuality(value) }

    /** Asks for a "state" event (and "ready" if the saved queue is loaded). */
    @JavascriptInterface
    fun sync() = onMain {
        activity.send(JSONObject().put("type", if (engine.ready) "ready" else "state").put("state", engine.state()))
    }
}
