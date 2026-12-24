package dev.qnapmusic.wear

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaRouter2
import android.os.Build
import android.provider.Settings
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.widget.TextView
import dev.qnapmusic.app.Engine

/** How loud it is, and through which earphones. */
class Sound(private val context: Context, private val engine: Engine) {
    private val manager = context.getSystemService(AudioManager::class.java)

    /** What can play now: the watch itself and the earphones that are connected. */
    fun outputs(): List<AudioDeviceInfo> = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        .filter { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER || worn(it) }
        .distinctBy { it.type to it.productName.toString() }
        .sortedBy { !worn(it) }

    fun worn(device: AudioDeviceInfo) = device.type in EARPHONES

    fun earphones() = current()?.let(::worn) == true

    fun connected() = outputs().any(::worn)

    fun name(device: AudioDeviceInfo?) = when {
        device == null -> "没有可用的声音输出"
        worn(device) -> device.productName.toString().ifBlank { "蓝牙耳机" }
        else -> "手表扬声器"
    }

    fun current(): AudioDeviceInfo? {
        engine.output?.let { return it }
        return usual()
    }

    // Where the system sends music by itself.
    private fun usual(): AudioDeviceInfo? {
        val all = outputs()
        if (Build.VERSION.SDK_INT >= 33) {
            val music = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build()
            val now = runCatching { manager.getAudioDevicesForAttributes(music) }.getOrDefault(emptyList()).map { it.id }
            all.firstOrNull { it.id in now }?.let { return it }
        }
        return all.firstOrNull()
    }

    fun choose(device: AudioDeviceInfo) = engine.setOutput(if (device.id == usual()?.id) null else device, 1f)

    /** Earphones came or went. New ones get the sound; when the chosen ones are gone, nothing starts on the speaker. */
    fun check(added: Boolean) {
        val chosen = engine.output ?: return
        val gone = outputs().none { it.id == chosen.id }
        if (!added && !gone && chosen.id != usual()?.id) return
        engine.setOutput(null, 1f)
        if (gone && !earphones()) engine.pause()
    }

    // The buttons of the system belong to the system's own choice. For another
    // output this app makes itself quieter instead.
    val level: Float
        get() {
            if (engine.output != null) return engine.loudness
            val most = manager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            return if (most > 0) manager.getStreamVolume(AudioManager.STREAM_MUSIC).toFloat() / most else 0f
        }

    fun step(louder: Boolean) {
        val chosen = engine.output
        if (chosen != null) {
            engine.setOutput(chosen, (engine.loudness + if (louder) 0.1f else -0.1f).coerceIn(0f, 1f))
        } else {
            manager.adjustStreamVolume(AudioManager.STREAM_MUSIC, if (louder) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER, 0)
        }
    }

    private fun systemList(): Intent? {
        val intent = Intent("com.android.settings.panel.action.MEDIA_OUTPUT")
            .putExtra("com.android.settings.panel.extra.PACKAGE_NAME", context.packageName)
        val system = ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP
        val found = context.packageManager.queryIntentActivities(intent, 0).firstOrNull { it.activityInfo.applicationInfo.flags and system != 0 }
        return found?.let { intent.setClassName(it.activityInfo.packageName, it.activityInfo.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
    }

    /** The system's own list of outputs; false where this watch has none. */
    fun openSystemList(): Boolean {
        if (Build.VERSION.SDK_INT >= 34 && runCatching { MediaRouter2.getInstance(context).showSystemOutputSwitcher() }.getOrDefault(false)) return true
        return runCatching { context.startActivity(systemList()!!) }.isSuccess
    }

    /** The watch's list of earphones; it closes by itself once they are connected. */
    fun openBluetooth(): Boolean {
        val intent = Intent(Settings.ACTION_BLUETOOTH_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra("EXTRA_CONNECTION_ONLY", true)
            .putExtra("EXTRA_CLOSE_ON_CONNECT", true)
            .putExtra("android.bluetooth.devicepicker.extra.FILTER_TYPE", 1) // sound
        return runCatching { context.startActivity(intent) }.isSuccess
    }

    private companion object {
        val EARPHONES = setOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER,
            AudioDeviceInfo.TYPE_HEARING_AID, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_USB_HEADSET
        )
    }
}

/** Big minus and plus, and the earphones below. */
class SoundScreen(activity: WatchActivity) : RoundScreen(activity) {
    private val number = text(0.17f, R.color.text)
    private val output = TextView(activity).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, size * 0.062f)
        includeFontPadding = false
        isSingleLine = true
        ellipsize = TextUtils.TruncateAt.END
        gravity = Gravity.CENTER
        setTextColor(activity.getColor(R.color.text))
        background = pill(activity, R.color.row)
        setPadding((size * 0.05f).toInt(), 0, (size * 0.05f).toInt(), 0)
        setOnClickListener { activity.openOutputs() }
    }
    private val clock = object : Runnable {
        override fun run() {
            loudness() // the buttons of the earphones change it too
            postDelayed(this, 1000)
        }
    }

    init {
        place(text(0.062f, R.color.muted).apply { text = "音量" }, 0.4f, 0.09f, 0f, 0.17f)
        place(button(R.drawable.ic_minus, false, "小一点") { change(false) }, 0.24f, 0.24f, -0.29f, 0.42f)
        place(number, 0.33f, 0.22f, 0f, 0.42f)
        place(button(R.drawable.ic_plus, false, "大一点") { change(true) }, 0.24f, 0.24f, 0.29f, 0.42f)
        place(output, 0.66f, 0.19f, 0f, 0.7f)
        place(text(0.05f, R.color.muted).apply { text = "点一下切换" }, 0.4f, 0.08f, 0f, 0.855f)
        refresh()
    }

    private fun change(louder: Boolean) {
        activity.sound.step(louder)
        performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }

    override fun refresh() {
        val sound = activity.sound
        output.text = sound.name(sound.current())
        val icon = activity.getDrawable(if (sound.earphones()) R.drawable.ic_headphones else R.drawable.ic_watch)!!.mutate()
        val side = (size * 0.085f).toInt()
        icon.setBounds(0, 0, side, side)
        icon.setTint(activity.getColor(R.color.accent))
        output.setCompoundDrawablesRelative(icon, null, null, null)
        output.compoundDrawablePadding = side / 3
        loudness()
    }

    override fun loudness() {
        val level = activity.sound.level
        number.text = "${(level * 100).toInt()}"
        ring.progress = level
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        post(clock)
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(clock)
        super.onDetachedFromWindow()
    }
}
