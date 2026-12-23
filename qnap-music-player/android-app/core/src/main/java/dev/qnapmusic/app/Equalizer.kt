package dev.qnapmusic.app

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.AudioProcessor.UnhandledAudioFormatException
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Ten octave bands, the same on every phone (Android's own equalizer has other
 * bands on each device). Peaking filters as in the "Audio EQ Cookbook" by
 * R. Bristow-Johnson, which Web Audio uses too, see web/eq.js.
 */
class Bands(private val rate: Int, private val channels: Int, gains: DoubleArray) {
    private val volume = 10.0.pow(-max(0.0, gains.maxOrNull() ?: 0.0) / 20)

    // b0 b1 b2 a1 a2 for each band that does something
    private val filters: List<DoubleArray> = gains.toList().zip(FREQUENCIES.toList())
        .filter { (gain, frequency) -> gain != 0.0 && frequency < rate / 2 }
        .map { (gain, frequency) ->
            val a = 10.0.pow(gain / 40)
            val w = 2 * PI * frequency / rate
            val alpha = sin(w) / (2 * WIDTH)
            val a0 = 1 + alpha / a
            doubleArrayOf((1 + alpha * a) / a0, -2 * cos(w) / a0, (1 - alpha * a) / a0, -2 * cos(w) / a0, (1 - alpha / a) / a0)
        }
    private val memory = Array(filters.size * channels) { DoubleArray(2) }

    fun next(sample: Double, channel: Int): Double {
        var value = sample * volume
        for (i in filters.indices) {
            val f = filters[i]
            val z = memory[i * channels + channel]
            val out = f[0] * value + z[0]
            z[0] = f[1] * value - f[3] * out + z[1]
            z[1] = f[2] * value - f[4] * out
            value = out
        }
        return value
    }

    companion object {
        val FREQUENCIES = doubleArrayOf(31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0)
        const val WIDTH = 1.41
    }
}

/** Puts [Bands] into the player; used only while the equalizer is on. */
@OptIn(UnstableApi::class)
class Equalizer : BaseAudioProcessor() {
    @Volatile
    var gains = DoubleArray(Bands.FREQUENCIES.size)
        set(value) {
            field = value
            changed = true
        }

    @Volatile
    private var changed = true
    private var bands: Bands? = null

    override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT) throw UnhandledAudioFormatException(inputAudioFormat)
        return inputAudioFormat
    }

    override fun onFlush() {
        changed = true
    }

    override fun queueInput(inputBuffer: ByteBuffer) {
        val channels = inputAudioFormat.channelCount
        if (changed) {
            changed = false
            bands = Bands(inputAudioFormat.sampleRate, channels, gains)
        }
        val bands = bands!!
        val output = replaceOutputBuffer(inputBuffer.remaining())
        while (inputBuffer.remaining() >= 2 * channels) {
            for (channel in 0 until channels) {
                val value = bands.next(inputBuffer.getShort().toDouble(), channel)
                output.putShort(value.roundToInt().coerceIn(-32768, 32767).toShort())
            }
        }
        output.flip()
    }
}
