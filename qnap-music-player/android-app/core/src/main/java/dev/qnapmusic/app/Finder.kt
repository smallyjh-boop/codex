package dev.qnapmusic.app

import android.content.Context
import android.os.SystemClock
import java.net.HttpURLConnection
import java.net.URI
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject

/**
 * Finds the NAS again after the router gave it another address. The login goes
 * only to a NAS that proves to be the one known from before, see server/who.go:
 * in a strange Wi-Fi anything could answer.
 */
class Finder(context: Context, private val network: Network, private val account: Account) {
    private val prefs = context.getSharedPreferences("finder", Context.MODE_PRIVATE)
    private val busy = AtomicBoolean()
    private var learned = ""
    private var lookedAt = -WAIT_MS

    /** Called after the address was corrected, not on the main thread. */
    var onFound: (() -> Unit)? = null

    init {
        network.listeners.add(::look)
    }

    private fun look() {
        if (!account.signedIn || !busy.compareAndSet(false, true)) return
        try {
            if (network.active != null) learn()
            if (network.active != Network.Place.HOME) search()
        } catch (_: Exception) {
            // The next change of the network is the next chance.
        } finally {
            busy.set(false)
        }
    }

    private fun learn() {
        if (learned == account.token) return
        val secret = answer(network.get(account.path("qnapWho", "f" to "json")))?.optString("secret").orEmpty()
        if (secret.isEmpty()) return // an older NAS
        learned = account.token
        prefs.edit().putString("secret", secret).apply()
    }

    private fun search() {
        val home = network.address(Network.Place.HOME)
        val secret = prefs.getString("secret", "").orEmpty()
        val now = SystemClock.elapsedRealtime()
        if (secret.isEmpty() || !network.atHouse || now - lookedAt < WAIT_MS) return
        // Names and addresses outside the house do not change like that.
        val old = runCatching { URI(home) }.getOrNull()
        if (home.isNotEmpty() && (old?.host == null || Address.neighbours(old.host).isEmpty())) return
        lookedAt = now
        val same = network.find(old?.port?.takeIf { it > 0 }).firstOrNull { it != home && proves(it, secret) } ?: return
        network.setAddresses(same, network.address(Network.Place.AWAY))
        network.changed()
        onFound?.invoke()
    }

    private fun proves(base: String, secret: String): Boolean = runCatching {
        val question = ByteArray(16).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        answer(network.open("$base/rest/qnapWho?ask=$question", 4000))?.optString("proof") == proof(secret, question)
    }.getOrDefault(false)

    private fun answer(connection: HttpURLConnection): JSONObject? = try {
        if (connection.responseCode != 200) null
        else JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
            .optJSONObject("subsonic-response")?.optJSONObject("qnapWho")
    } finally {
        connection.disconnect()
    }

    companion object {
        private const val WAIT_MS = 5 * 60_000L

        fun proof(secret: String, question: String): String = Mac.getInstance("HmacSHA256")
            .apply { init(SecretKeySpec(secret.toByteArray(), "HmacSHA256")) }
            .doFinal(question.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}
