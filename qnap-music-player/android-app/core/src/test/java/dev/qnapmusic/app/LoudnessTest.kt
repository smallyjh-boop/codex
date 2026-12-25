package dev.qnapmusic.app

import org.junit.Assert.assertEquals
import org.junit.Test

class LoudnessTest {
    @Test
    fun louderSongsAreTurnedDownAndNoneUp() {
        assertEquals(0.398f, Loudness.level(-8f), 0.001f) // 8 dB
        assertEquals(1f, Loudness.level(-16f), 0.001f)
        assertEquals(1f, Loudness.level(-23f), 0.001f)
        assertEquals(1f, Loudness.level(-70f), 0.001f) // silence
    }
}
