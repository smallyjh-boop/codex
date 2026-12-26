package dev.qnapmusic.app

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/**
 * Asks the home network for televisions and loudspeakers. From inside its container
 * the NAS cannot always hear their answers, so it gets the addresses from here; see
 * server/cast.go. Blocks for a few seconds.
 */
object Televisions {
    fun find(): List<String> {
        val own = runCatching {
            NetworkInterface.getNetworkInterfaces().asSequence().filter { it.isUp && !it.isLoopback }
                .flatMap { it.inetAddresses.asSequence() }.filter { it is Inet4Address && it.isSiteLocalAddress }.toList()
        }.getOrDefault(emptyList())
        val found = ConcurrentHashMap.newKeySet<String>()
        own.map { from -> thread { runCatching { ask(from, found) } } }.forEach { it.join() }
        return found.toList()
    }

    private fun ask(from: InetAddress, found: MutableSet<String>) = DatagramSocket(InetSocketAddress(from, 0)).use { socket ->
        val question = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\n" +
            "ST: urn:schemas-upnp-org:service:AVTransport:1\r\n\r\n").toByteArray()
        val everybody = InetAddress.getByName("239.255.255.250")
        val airplay = InetAddress.getByName("224.0.0.251")
        val end = System.nanoTime() + 3_500_000_000
        socket.soTimeout = 1100
        val buffer = ByteArray(9000)
        var asked = 0
        while (System.nanoTime() < end) {
            if (asked++ < 2) {
                socket.send(DatagramPacket(question, question.size, everybody, 1900))
                runCatching { socket.send(DatagramPacket(AIRPLAY, AIRPLAY.size, airplay, 5353)) }
            }
            try {
                while (System.nanoTime() < end) {
                    val answer = DatagramPacket(buffer, buffer.size)
                    socket.receive(answer)
                    if (answer.port == 5353) {
                        found += heard(answer.address.hostAddress.orEmpty(), answer.data.copyOf(answer.length))
                    } else {
                        place(String(answer.data, 0, answer.length))?.let { found += it }
                    }
                }
            } catch (_: SocketTimeoutException) {
                // asked once more; such questions get lost easily
            }
        }
    }

    /** "Who is _raop._tcp.local?" The NAS reads the answers of the AirPlay devices itself. */
    val AIRPLAY = byteArrayOf(0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0) +
        listOf("_raop", "_tcp", "local").flatMap { listOf(it.length.toByte()) + it.toByteArray().toList() } + byteArrayOf(0, 0, 12, 0, 1)

    fun heard(host: String, answer: ByteArray) = "mdns|$host|" + Base64.getUrlEncoder().withoutPadding().encodeToString(answer)

    fun place(answer: String): String? = answer.lineSequence().firstOrNull { it.startsWith("location:", ignoreCase = true) }
        ?.substringAfter(':')?.trim()?.takeIf { it.startsWith("http://") && ' ' !in it }
}
