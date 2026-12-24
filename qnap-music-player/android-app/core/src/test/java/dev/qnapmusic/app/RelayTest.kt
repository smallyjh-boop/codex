package dev.qnapmusic.app

import java.io.IOException
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import kotlin.concurrent.thread
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Watch, phone and NAS in one process. */
class RelayTest {
    private val song = ByteArray(300_000) { (it * 7).toByte() }
    private val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
    private val nas = ServerSocket(0)

    init {
        thread { while (!nas.isClosed) runCatching { val call = nas.accept(); thread { runCatching { call.use(::serve) } } } }
    }

    private fun serve(call: Socket) {
        val lines = generateSequence(call.getInputStream().bufferedReader()::readLine).takeWhile { it.isNotEmpty() }.toList()
        val path = lines[0].split(' ')[1]
        asked += path
        val from = lines.firstOrNull { it.startsWith("Range: ") }?.removePrefix("Range: bytes=")?.removeSuffix("-")?.toInt()
        val head = when {
            "missing" in path -> "404 Not Found\r\nContent-Length: 0"
            "converted" in path -> "200 OK" // no length
            from != null -> "206 Partial Content\r\nContent-Range: bytes $from-${song.size - 1}/${song.size}\r\nContent-Length: ${song.size - from}"
            else -> "200 OK\r\nContent-Length: ${song.size}"
        }
        val out = call.getOutputStream()
        out.write("HTTP/1.1 $head\r\nConnection: close\r\n\r\n".toByteArray())
        if ("missing" !in path) out.write(song, from ?: 0, song.size - (from ?: 0))
        out.flush()
    }

    private var cutAfter = Int.MAX_VALUE
    private var reachable = true
    private val watch = Relay.Server(::connect)

    private class Ends(override val input: java.io.InputStream, override val output: java.io.OutputStream) : Relay.Pipe {
        override fun close() {
            input.close()
            output.close()
        }
    }

    private fun connect(): Relay.Pipe {
        val question = PipedOutputStream()
        val answer = PipedOutputStream()
        val far = Ends(PipedInputStream(question), object : java.io.FilterOutputStream(answer) {
            private var sent = 0
            override fun write(bytes: ByteArray, from: Int, count: Int) {
                sent += count
                if (sent > cutAfter) throw IOException("out of range")
                out.write(bytes, from, count)
            }
        })
        val near = Ends(PipedInputStream(answer, 1 shl 16), question)
        thread {
            runCatching {
                Relay.answer(far) { path, range ->
                    if (!reachable) throw IOException("no way to the NAS")
                    (URL("http://127.0.0.1:${nas.localPort}$path").openConnection() as HttpURLConnection).apply {
                        range?.let { setRequestProperty("Range", it) }
                    }
                }
            }
        }
        return near
    }

    private fun get(address: String, range: String? = null) = (URL(address).openConnection() as HttpURLConnection).apply {
        readTimeout = 5000
        range?.let { setRequestProperty("Range", it) }
    }

    @After
    fun stop() {
        watch.close()
        nas.close()
    }

    @Test
    fun bringsSongsWholeAndInPart() {
        assertArrayEquals(song, get("${watch.address}/rest/stream.view?id=a%26b&t=1").inputStream.readBytes())
        assertEquals("/rest/stream.view?id=a%26b&t=1", asked.last())
        val rest = get("${watch.address}/rest/stream.view?id=a", "bytes=299000-")
        assertEquals(206, rest.responseCode)
        assertEquals("bytes 299000-299999/300000", rest.getHeaderField("Content-Range"))
        assertArrayEquals(song.copyOfRange(299_000, 300_000), rest.inputStream.readBytes())
        assertArrayEquals(song, get("${watch.address}/rest/converted.view").inputStream.readBytes())
        assertEquals(404, get("${watch.address}/rest/missing.view").responseCode)
    }

    @Test
    fun noticesWhatIsCutOff() {
        cutAfter = 100_000
        assertThrows(IOException::class.java) { get("${watch.address}/rest/converted.view").inputStream.readBytes() }
        // Java itself says nothing here, but the length tells, see SavedSongs.
        val short = get("${watch.address}/rest/stream.view")
        assertEquals(song.size, short.contentLength)
        assertTrue((runCatching { short.inputStream.readBytes().size }.getOrDefault(0)) < song.size)
        reachable = false
        assertThrows(IOException::class.java) { get("${watch.address}/rest/ping.view").responseCode }
    }

    @Test
    fun servesOnlyThisAppAndOnlyTheNas() {
        val bare = watch.address.substringBeforeLast('/')
        assertThrows(IOException::class.java) { get("$bare/rest/ping.view").responseCode }
        assertThrows(IOException::class.java) { get("$bare/${"0".repeat(32)}/rest/ping.view").responseCode }
        assertThrows(IOException::class.java) { get("${watch.address}/auth/login").responseCode }
        assertEquals(0, asked.size)
    }
}
