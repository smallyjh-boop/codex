package dev.qnapmusic.app

import kotlin.math.PI
import kotlin.math.log10
import kotlin.math.sin
import kotlin.math.sqrt
import org.junit.Assert.assertEquals
import org.junit.Test

class BandsTest {
    private fun loudness(gains: DoubleArray, frequency: Double): Double {
        val bands = Bands(48000, 2, gains)
        var sum = 0.0
        for (i in 0 until 48000) {
            val out = bands.next(sin(2 * PI * frequency * i / 48000), 0)
            bands.next(0.0, 1)
            if (i >= 24000) sum += out * out
        }
        return 20 * log10(sqrt(2 * sum / 24000))
    }

    @Test
    fun raisesOnlyItsBand() {
        val bass = DoubleArray(10).also { it[1] = 6.0 }
        assertEquals("headroom keeps the raised band at full scale", 0.0, loudness(bass, 62.0), 0.1)
        assertEquals(-6.0, loudness(bass, 4000.0), 0.1)
    }

    @Test
    fun lowersWithoutHeadroom() {
        assertEquals(-12.0, loudness(DoubleArray(10).also { it[5] = -12.0 }, 1000.0), 0.1)
        assertEquals(0.0, loudness(DoubleArray(10), 1000.0), 0.001)
    }
}
