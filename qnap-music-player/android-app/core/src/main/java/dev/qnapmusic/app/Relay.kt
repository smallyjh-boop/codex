package dev.qnapmusic.app

import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.concurrent.Executors

/**
 * Lets the watch reach the NAS through the phone, which knows the way from
 * anywhere (mobile data, Tailscale). On the watch it looks like one more NAS
 * address, so playing, saving and searching need nothing special. Knows nothing
 * of Bluetooth: [Pipe] is one connection to the phone, whatever carries it.
 */
object Relay {
    interface Pipe : Closeable {
        val input: InputStream
        val output: OutputStream
    }

    private const val HEAD = 16 * 1024 // longest question

    /** The lines up to the empty one. */
    private fun head(input: InputStream): List<String> {
        val bytes = java.io.ByteArrayOutputStream()
        while (true) {
            val next = input.read()
            if (next < 0) throw IOException("cut off")
            if (next == '\n'.code) {
                val text = bytes.toString("UTF-8")
                if (text.endsWith("\n") || text.isEmpty()) return text.lines().filter { it.isNotEmpty() }
            }
            if (next != '\r'.code) bytes.write(next)
            if (bytes.size() > HEAD) throw IOException("too long")
        }
    }

    private fun range(lines: List<String>) = lines.drop(1).firstOrNull { it.startsWith("range:", ignoreCase = true) }

    /** The watch's end: a web server that only this app can use. */
    class Server(private val connect: () -> Pipe) {
        private val pool = Executors.newCachedThreadPool()
        // Other apps on the watch could find the port, but not this.
        private val secret = ByteArray(16).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val address = "http://127.0.0.1:${socket.localPort}/$secret"

        init {
            pool.execute {
                while (!socket.isClosed) {
                    val client = try { socket.accept() } catch (_: IOException) { continue }
                    pool.execute { runCatching { client.use(::pass) } }
                }
            }
        }

        // Anything that goes wrong ends the connection early, which the app takes
        // for what it is: this way to the NAS does not work now.
        private fun pass(client: Socket) {
            client.soTimeout = 10_000
            val lines = head(client.getInputStream())
            val (method, path) = lines.firstOrNull()?.split(' ')?.takeIf { it.size == 3 } ?: return
            if (method != "GET" || !path.startsWith("/$secret/rest/")) return
            client.soTimeout = 0
            connect().use { phone ->
                // The player left: stop the phone, too.
                pool.execute {
                    runCatching { while (client.getInputStream().read() >= 0) Unit }
                    runCatching { phone.close() }
                }
                val question = listOfNotNull("GET ${path.removePrefix("/$secret")}", range(lines)).joinToString("\n", postfix = "\n\n")
                phone.output.write(question.toByteArray())
                phone.output.flush()
                copy(phone.input, client.getOutputStream())
            }
        }

        fun close() {
            socket.close()
            pool.shutdownNow()
        }
    }

    /** The phone's end: asks the NAS and hands the answer back. Without an answer it says nothing. */
    fun answer(pipe: Pipe, ask: (path: String, range: String?) -> HttpURLConnection) = pipe.use {
        val lines = head(pipe.input)
        val path = lines.firstOrNull()?.removePrefix("GET ").orEmpty()
        if (!path.startsWith("/rest/")) return@use
        val nas = ask(path, range(lines)?.substringAfter(':')?.trim())
        try {
            val body = if (nas.responseCode < 400) nas.inputStream else nas.errorStream
            val length = nas.contentLengthLong
            val out = pipe.output
            val top = StringBuilder("HTTP/1.1 ${nas.responseCode} ${nas.responseMessage.orEmpty().ifEmpty { "OK" }}\r\n")
            for (name in listOf("Content-Type", "Content-Range", "Accept-Ranges")) {
                nas.getHeaderField(name)?.let { top.append("$name: $it\r\n") }
            }
            // Converted songs have no known length. In parts, the watch still sees when one was cut off.
            val parts = length < 0
            top.append(if (parts) "Transfer-Encoding: chunked\r\n" else "Content-Length: $length\r\n").append("Connection: close\r\n\r\n")
            out.write(top.toString().toByteArray())
            body?.use { copy(it, out, parts) }
            if (parts) out.write("0\r\n\r\n".toByteArray())
            out.flush()
        } finally {
            nas.disconnect()
        }
    }

    private fun copy(from: InputStream, to: OutputStream, parts: Boolean = false) {
        val buffer = ByteArray(32 * 1024)
        while (true) {
            val count = from.read(buffer)
            if (count < 0) return
            if (count == 0) continue
            if (parts) to.write("${count.toString(16)}\r\n".toByteArray())
            to.write(buffer, 0, count)
            if (parts) to.write("\r\n".toByteArray())
            to.flush()
        }
    }
}
