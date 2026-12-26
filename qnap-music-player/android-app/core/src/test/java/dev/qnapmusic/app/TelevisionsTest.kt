package dev.qnapmusic.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TelevisionsTest {
    @Test
    fun readsTheAddress() {
        assertEquals("http://192.168.1.9:49152/about.xml", Televisions.place("HTTP/1.1 200 OK\r\nLocation: http://192.168.1.9:49152/about.xml\r\nUSN: x\r\n\r\n"))
        assertEquals("http://10.0.0.2/d", Televisions.place("HTTP/1.1 200 OK\r\nLOCATION:http://10.0.0.2/d\r\n\r\n"))
        assertNull(Televisions.place("HTTP/1.1 200 OK\r\nLocation: file:///x\r\n\r\n"))
        assertNull(Televisions.place("NOTIFY * HTTP/1.1\r\n\r\n"))
    }

    @Test
    fun asksForAirPlay() {
        assertEquals("AAAAAAABAAAAAAAABV9yYW9wBF90Y3AFbG9jYWwAAAwAAQ", Televisions.heard("", Televisions.AIRPLAY).substringAfterLast('|'))
        assertEquals("mdns|192.168.1.5|-_8", Televisions.heard("192.168.1.5", byteArrayOf(-5, -1)))
    }
}
