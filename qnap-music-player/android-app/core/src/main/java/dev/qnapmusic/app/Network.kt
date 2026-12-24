package dev.qnapmusic.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.NetworkCapabilities
import android.os.SystemClock
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URL
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.Future
import org.json.JSONObject

/**
 * Which address reaches the NAS right now: the home network when possible,
 * otherwise Tailscale. Same approach as the GTD app: remember both addresses,
 * test them when the phone changes network or a request fails. A watch has a
 * third way, through the phone, see [Relay].
 */
class Network(private val context: Context) {
    enum class Place { HOME, AWAY, PHONE }

    data class Probe(val ok: Boolean, val ms: Long)

    private val prefs = context.getSharedPreferences("network", Context.MODE_PRIVATE)
    private val pool = Executors.newCachedThreadPool()
    private val lock = Any()
    private var checkedAt = 0L

    @Volatile var active: Place? = null
        private set
    @Volatile private var results: Map<Place, Probe> = emptyMap()

    /** Called on a background thread when the route changes, or after the phone changes network. */
    val listeners = CopyOnWriteArrayList<() -> Unit>()

    init {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: android.net.Network) = changed()
            // Turning Tailscale on or off arrives here.
            override fun onLinkPropertiesChanged(network: android.net.Network, link: LinkProperties) = changed()
            override fun onLost(network: android.net.Network) = changed()
        })
    }

    /** The way through the phone; only watches have it. */
    @Volatile var relay = ""

    fun address(place: Place): String = if (place == Place.PHONE) relay else prefs.getString(place.name, "").orEmpty()

    fun setAddresses(home: String, away: String) {
        prefs.edit().putString(Place.HOME.name, home).putString(Place.AWAY.name, away).apply()
        synchronized(lock) { active = null; checkedAt = 0 }
    }

    /** There may be a better way now. */
    fun changed() {
        checkedAt = 0
        pool.execute {
            runCatching { base() }
            listeners.forEach { it() }
        }
    }

    /** Base URL to use now. Blocks while testing, so never call it on the main thread. */
    @Throws(IOException::class)
    fun base(): String {
        synchronized(lock) {
            val fresh = checkedAt != 0L && SystemClock.elapsedRealtime() - checkedAt < FRESH_MS
            if (active == null || !fresh) check()
            return address(active ?: throw IOException("NAS unreachable"))
        }
    }

    /** A request to [base] failed: test again before the next one. */
    fun failed(base: String) {
        if (active?.let(::address) == base) checkedAt = 0
    }

    fun recheck() {
        synchronized(lock) { check() }
    }

    // Tests every address at once; home wins if it answers, even when slower.
    private fun check() {
        val before = active
        val tests: Map<Place, Future<Probe>> = Place.entries
            .filter { address(it).isNotEmpty() }
            .associateWith { place -> pool.submit(Callable { probe(place) }) }
        val found = mutableMapOf<Place, Probe>()
        var winner: Place? = null
        for ((place, test) in tests) {
            if (place == Place.PHONE && winner != null) break // the phone may take long to answer
            found[place] = test.get()
            if (winner == null && found[place]!!.ok) winner = place
        }
        results = found
        active = winner
        checkedAt = if (winner == null) 0 else SystemClock.elapsedRealtime()
        if (before != winner) pool.execute { listeners.forEach { it() } }
    }

    // Sent without credentials: an unknown device on a café network that has
    // the same address must not receive the login token.
    private fun probe(place: Place) = probe(address(place), when (place) {
        Place.HOME -> 1500
        Place.AWAY -> 5000
        Place.PHONE -> 12_000 // the phone may have to wake up and look for the NAS itself
    })

    /** Whether the default network is the one of a house, not mobile data or the phone's Bluetooth. */
    val atHouse: Boolean
        get() {
            val manager = context.getSystemService(ConnectivityManager::class.java)
            val now = manager.getNetworkCapabilities(manager.boundNetworkForProcess ?: manager.activeNetwork) ?: return false
            return now.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || now.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
        }

    private fun probe(base: String, timeout: Int): Probe {
        val start = SystemClock.elapsedRealtime()
        return try {
            val connection = open("$base/rest/ping.view?f=json", timeout)
            try {
                val stream = if (connection.responseCode < 400) connection.inputStream else connection.errorStream
                val body = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
                Probe(body.contains("subsonic-response"), SystemClock.elapsedRealtime() - start)
            } finally {
                connection.disconnect()
            }
        } catch (_: IOException) {
            Probe(false, 0)
        }
    }

    /** Asks every device of the home network whether it is the NAS; takes a few seconds. */
    fun find(port: Int? = null): List<String> {
        val own = runCatching {
            NetworkInterface.getNetworkInterfaces().asSequence().filter { it.isUp }
                .flatMap { it.inetAddresses.asSequence() }.mapNotNull { it.hostAddress }.toList()
        }.getOrDefault(emptyList())
        val many = Executors.newFixedThreadPool(64)
        try {
            return own.flatMap { if (port == null) Address.neighbours(it) else Address.neighbours(it, port) }.distinct()
                .map { base ->
                    many.submit(Callable {
                        // Most addresses are empty: knock first, then give the NAS time to answer.
                        val open = runCatching {
                            Socket().use { it.connect(InetSocketAddress(URL(base).host, URL(base).port), 1500) }
                        }.isSuccess
                        base.takeIf { open && probe(base, 4000).ok }
                    })
                }
                .mapNotNull { runCatching { it.get() }.getOrNull() }
        } finally {
            many.shutdownNow()
        }
    }

    fun open(url: String, timeout: Int) = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = timeout
        readTimeout = timeout
    }

    /** GET a path such as "/rest/ping.view?…", switching address once if the first fails. */
    @Throws(IOException::class)
    fun get(pathAndQuery: String, range: String? = null): HttpURLConnection {
        repeat(2) { attempt ->
            val base = base()
            try {
                val connection = open(base + pathAndQuery, 6000)
                range?.let { connection.setRequestProperty("Range", it) }
                connection.readTimeout = 60_000
                connection.responseCode // connects
                return connection
            } catch (error: IOException) {
                failed(base)
                if (attempt == 1) throw error
            }
        }
        throw IOException("NAS unreachable")
    }

    private fun tailscaleOn(): Boolean = runCatching {
        NetworkInterface.getNetworkInterfaces().asSequence()
            .flatMap { it.inetAddresses.asSequence() }
            .any { Address.isTailscaleIp(it.hostAddress.orEmpty()) }
    }.getOrDefault(false)

    fun toJson(): JSONObject = JSONObject().apply {
        put("home", address(Place.HOME))
        put("away", address(Place.AWAY))
        put("active", active?.name?.lowercase() ?: "none")
        put("tailscale", tailscaleOn())
        for ((place, probe) in results) {
            put("${place.name.lowercase()}Ms", if (probe.ok) probe.ms else -1)
        }
    }

    private companion object {
        const val FRESH_MS = 5 * 60_000L
    }
}
