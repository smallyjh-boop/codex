package dev.qnapmusic.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AddressTest {
    @Test
    fun completesWhatPeopleType() {
        assertEquals("http://192.168.1.10:18090", Address.normalize(" 192.168.1.10 "))
        assertEquals("http://100.81.34.58:18090", Address.normalize("100.81.34.58"))
        assertEquals("http://192.168.1.10:9000", Address.normalize("192.168.1.10:9000"))
        assertEquals("https://nas.tail1234.ts.net", Address.normalize("nas.tail1234.ts.net/"))
        assertEquals("http://nas.tail1234.ts.net:18090", Address.normalize("nas.tail1234.ts.net:18090"))
        assertEquals("http://nas.local", Address.normalize("http://nas.local/"))
    }

    @Test
    fun rejectsWhatIsNotAnAddress() {
        for (text in listOf("", "  ", "ftp://nas", "我的NAS", "http://")) assertNull(text, Address.normalize(text))
    }

    @Test
    fun knowsTheNasByItsProof() { // the same as in server/who_test.go
        assertEquals("342e519ce0ad6c03a36b98eeb3f1d130db4813b9df4d1160eda488d712dc78ee", Finder.proof("k", "abc"))
    }

    @Test
    fun looksForTheNasNextDoorOnly() {
        val list = Address.neighbours("192.168.1.10")
        assertEquals(253, list.size)
        assertTrue("http://192.168.1.254:18090" in list && "http://192.168.1.10:18090" !in list)
        for (ip in listOf("100.81.34.58", "8.8.8.8", "172.32.0.1", "fe80::1")) assertTrue(ip, Address.neighbours(ip).isEmpty())
    }

    @Test
    fun knowsTailscaleAddresses() {
        assertTrue(Address.isTailscaleIp("100.81.34.58"))
        assertFalse(Address.isTailscaleIp("100.128.0.1"))
        assertFalse(Address.isTailscaleIp("192.168.1.10"))
    }

    @Test
    fun convertsOnlyWhatIsNeeded() {
        fun song(type: String, bitRate: Int) = Song("1", "", "", "", "", 60, type, bitRate)
        assertFalse(song("audio/flac", 900).needsTranscode(0))
        assertTrue(song("audio/flac", 900).needsTranscode(192))
        assertFalse(song("audio/mpeg", 128).needsTranscode(192))
        assertTrue(song("audio/ape", 0).needsTranscode(0))
        assertTrue(song("audio/x-ms-wma", 128).needsTranscode(0))
    }
}
