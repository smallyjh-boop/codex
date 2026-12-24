package dev.qnapmusic.wear

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Paint
import android.media.AudioManager
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs

/**
 * Song, previous / play / next, favourite and more; progress around the edge.
 * The bezel changes the volume. Swiping sideways changes the song, down or from
 * the left edge goes back.
 *
 * Everything is measured in parts of the screen: watches are 192 to 240 dp wide,
 * and what fits on one is cut off on another.
 */
class PlayerScreen(activity: WatchActivity) : Screen(activity) {
    private val engine = activity.app.engine
    private val size = activity.resources.displayMetrics.widthPixels
    private val time = text(0.058f, R.color.muted)
    private val title = text(0.086f, R.color.text).apply {
        ellipsize = TextUtils.TruncateAt.MARQUEE // long names walk through twice
        marqueeRepeatLimit = 2
        isSelected = true
    }
    private val artist = text(0.064f, R.color.muted)
    private val words = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        addView(title, LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
        addView(artist, LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
    }
    private val ring = Ring(activity)
    private val play = button(R.drawable.ic_play, true, "播放") {
        if (engine.state().getBoolean("playing")) engine.pause() else engine.play()
    }
    private val like = button(R.drawable.ic_like_off, false, "收藏") { activity.toggleLike() }
    private val clock = object : Runnable {
        override fun run() {
            progress()
            postDelayed(this, 1000)
        }
    }

    init {
        isSwipeable = false // sideways is for songs here
        addView(ring, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        place(time, 0.6f, 0.09f, 0f, 0.125f)
        time.layoutParams = time.layoutParams.apply { width = LayoutParams.WRAP_CONTENT } // the sign stays beside it
        place(words, 0.76f, 0.22f, 0f, 0.275f)
        place(button(R.drawable.ic_previous, false, "上一首") { engine.previous() }, 0.21f, 0.21f, -0.27f, 0.54f)
        place(play, 0.28f, 0.28f, 0f, 0.54f)
        place(button(R.drawable.ic_next, false, "下一首") { engine.next() }, 0.21f, 0.21f, 0.27f, 0.54f)
        place(like, 0.18f, 0.18f, -0.11f, 0.805f)
        place(button(R.drawable.ic_more, false, "更多") { activity.openMore() }, 0.18f, 0.18f, 0.11f, 0.805f)
        isFocusableInTouchMode = true
        refresh()
    }

    /** Puts the middle of [view] at [x] from the centre and [y] from the top, in parts of the width. */
    private fun place(view: View, width: Float, height: Float, x: Float, y: Float) {
        addView(view, LayoutParams((size * width).toInt(), (size * height).toInt(), Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
            topMargin = (size * (y - height / 2)).toInt()
        })
        view.translationX = size * x
    }

    // --- swiping

    override val opensPlayer get() = false

    private val slop = ViewConfiguration.get(activity).scaledTouchSlop * 1.5f
    private var downX = 0f
    private var downY = 0f
    private var swipe = Swipe.NONE

    private enum class Swipe { NONE, SONG, BACK }

    /** True once the finger clearly goes somewhere; the button below then lets go. */
    private fun follow(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.x
                downY = event.y
                swipe = Swipe.NONE
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = event.x - downX
                val dy = event.y - downY
                if (swipe == Swipe.NONE) {
                    if (abs(dx) > slop && abs(dx) > abs(dy)) {
                        swipe = if (downX < size * 0.12f && dx > 0) Swipe.BACK else Swipe.SONG
                    } else if (dy > slop) swipe = Swipe.BACK
                }
                if (swipe == Swipe.SONG) {
                    words.translationX = dx * 0.6f
                    words.alpha = 1 - (abs(dx) / size).coerceAtMost(0.8f)
                }
            }
        }
        return swipe != Swipe.NONE
    }

    override fun onInterceptTouchEvent(event: MotionEvent) = follow(event)

    override fun onTouchEvent(event: MotionEvent): Boolean {
        follow(event)
        if (event.actionMasked == MotionEvent.ACTION_UP) {
            val dx = event.x - downX
            val dy = event.y - downY
            val far = size * 0.18f
            if (swipe == Swipe.SONG && abs(dx) > far) turn(dx < 0)
            else settle()
            if (swipe == Swipe.BACK && maxOf(dx, dy) > far) activity.back()
        } else if (event.actionMasked == MotionEvent.ACTION_CANCEL) settle()
        return true
    }

    private fun settle() {
        words.animate().translationX(0f).alpha(1f).setDuration(150).start()
    }

    // The old name leaves with the finger, the new one comes in from the other side.
    private fun turn(forward: Boolean) {
        val side = if (forward) -1 else 1
        words.animate().translationX(side * size * 0.8f).alpha(0f).setDuration(120).withEndAction {
            if (forward) engine.next() else engine.previous()
            refresh()
            words.translationX = -side * size * 0.5f
            settle()
        }.start()
    }

    override fun focus() {
        requestFocus()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        post(clock)
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(clock)
        super.onDetachedFromWindow()
    }

    override fun refresh() {
        val song = engine.current
        val name = song?.title ?: "没有在播放"
        if (title.text.toString() != name) title.text = name // setting it again starts the walk again
        artist.text = song?.artist.orEmpty()
        val playing = engine.state().getBoolean("playing")
        play.setImageResource(if (playing) R.drawable.ic_pause else R.drawable.ic_play)
        play.contentDescription = if (playing) "暂停" else "播放"
        val liked = song != null && song.id in activity.app.likes
        like.setImageResource(if (liked) R.drawable.ic_like else R.drawable.ic_like_off)
        like.imageTintList = ColorStateList.valueOf(activity.getColor(if (liked) R.color.pink else R.color.text))
        like.contentDescription = if (liked) "取消收藏" else "收藏"
        progress()
    }

    private var shownSource = 0

    private fun progress() {
        if (!isShown) return
        val song = engine.current
        val position = engine.positionMs / 1000
        val duration = engine.durationMs / 1000
        time.text = if (song == null) "" else "%d:%02d / %d:%02d".format(
            position / 60, position % 60, duration / 60, duration % 60
        )
        // Where the sound comes from: this watch, the NAS, or the phone in between.
        val source = if (song != null && activity.app.saved.has(song.id)) R.drawable.ic_watch else activity.routeIcon()
        if (song != null && source != shownSource) {
            shownSource = source
            val icon = activity.getDrawable(source)!!.mutate()
            val side = (size * 0.062f).toInt()
            icon.setBounds(0, 0, side, side)
            icon.setTint(activity.getColor(if (source == R.drawable.ic_offline) R.color.muted else R.color.accent))
            time.setCompoundDrawablesRelative(icon, null, null, null)
            time.compoundDrawablePadding = side / 4
        }
        ring.progress = if (duration > 0) position.toFloat() / duration else 0f
    }

    override fun onGenericMotionEvent(event: MotionEvent): Boolean {
        if (event.action != MotionEvent.ACTION_SCROLL || !event.isFromSource(InputDevice.SOURCE_ROTARY_ENCODER)) {
            return super.onGenericMotionEvent(event)
        }
        val louder = event.getAxisValue(MotionEvent.AXIS_SCROLL) < 0
        activity.getSystemService(AudioManager::class.java).adjustStreamVolume(
            AudioManager.STREAM_MUSIC,
            if (louder) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER,
            AudioManager.FLAG_SHOW_UI
        )
        return true
    }

    private fun text(part: Float, color: Int) = TextView(activity).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, size * part)
        includeFontPadding = false
        isSingleLine = true
        ellipsize = TextUtils.TruncateAt.END
        gravity = Gravity.CENTER
        setTextColor(activity.getColor(color))
    }

    private fun button(icon: Int, primary: Boolean, label: String, action: () -> Unit) =
        ImageButton(activity).apply {
            setImageResource(icon)
            contentDescription = label
            background = pill(activity, if (primary) R.color.accent else R.color.row)
            imageTintList = ColorStateList.valueOf(activity.getColor(if (primary) R.color.on_accent else R.color.text))
            scaleType = ImageView.ScaleType.FIT_CENTER
            val space = (size * if (primary) 0.06f else 0.04f).toInt()
            setPadding(space, space, space, space)
            setOnClickListener {
                action()
                refresh()
            }
        }

    private class Ring(context: Context) : View(context) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = context.dp(4).toFloat()
            strokeCap = Paint.Cap.ROUND
        }
        var progress = 0f
            set(value) {
                field = value
                invalidate()
            }

        override fun onDraw(canvas: Canvas) {
            val inset = paint.strokeWidth
            paint.color = context.getColor(R.color.row)
            canvas.drawOval(inset, inset, width - inset, height - inset, paint)
            paint.color = context.getColor(R.color.accent)
            canvas.drawArc(inset, inset, width - inset, height - inset, -90f, 360 * progress, false, paint)
        }
    }
}
