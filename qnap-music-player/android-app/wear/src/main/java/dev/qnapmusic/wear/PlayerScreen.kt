package dev.qnapmusic.wear

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Paint
import android.media.AudioManager
import android.text.TextUtils
import android.view.Gravity
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Song, previous / play / next, favourite and more; progress around the edge.
 * The bezel changes the volume.
 */
class PlayerScreen(activity: WatchActivity) : Screen(activity) {
    private val engine = activity.app.engine
    private val title = text(17f, R.color.text, 2)
    private val artist = text(13f, R.color.muted, 1)
    private val time = text(12f, R.color.muted, 1)
    private val like = button(R.drawable.ic_like, 40, false, "收藏") { activity.toggleLike() }
    private val clock = object : Runnable {
        override fun run() {
            progress()
            postDelayed(this, 1000)
        }
    }
    private val ring = Ring(activity)
    private val play = button(R.drawable.ic_play, 60, true, "播放") {
        if (engine.state().getBoolean("playing")) engine.pause() else engine.play()
    }

    init {
        addView(ring, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        val controls = LinearLayout(activity).apply {
            gravity = Gravity.CENTER
            addView(button(R.drawable.ic_previous, 48, false, "上一首") { engine.previous() })
            addView(play)
            addView(button(R.drawable.ic_next, 48, false, "下一首") { engine.next() })
        }
        val column = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(activity.dp(26), 0, activity.dp(26), 0)
            addView(time)
            addView(title)
            addView(artist)
            addView(controls, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
                topMargin = activity.dp(6)
                bottomMargin = activity.dp(4)
            })
            addView(LinearLayout(activity).apply {
                gravity = Gravity.CENTER
                addView(like)
                addView(button(R.drawable.ic_more, 40, false, "更多") { activity.openMore() })
            })
        }
        addView(column, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        isFocusableInTouchMode = true
        refresh()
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
        title.text = song?.title ?: "没有在播放"
        artist.text = song?.artist.orEmpty()
        val playing = engine.state().getBoolean("playing")
        play.setImageResource(if (playing) R.drawable.ic_pause else R.drawable.ic_play)
        play.contentDescription = if (playing) "暂停" else "播放"
        val liked = song != null && song.id in activity.app.likes
        like.imageTintList = ColorStateList.valueOf(activity.getColor(if (liked) R.color.accent else R.color.text))
        like.contentDescription = if (liked) "取消收藏" else "收藏"
        progress()
    }

    private fun progress() {
        if (!isShown) return
        val song = engine.current
        val position = engine.positionMs / 1000
        val duration = engine.durationMs / 1000
        val source = if (song != null && activity.app.saved.has(song.id)) "手表里" else activity.route()
        time.text = if (song == null) "" else "%d:%02d / %d:%02d · %s".format(
            position / 60, position % 60, duration / 60, duration % 60, source
        )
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

    private fun text(size: Float, color: Int, lines: Int) = TextView(activity).apply {
        textSize = size
        maxLines = lines
        ellipsize = TextUtils.TruncateAt.END
        gravity = Gravity.CENTER
        setTextColor(activity.getColor(color))
    }

    private fun button(icon: Int, size: Int, primary: Boolean, label: String, action: () -> Unit) =
        ImageButton(activity).apply {
            setImageResource(icon)
            contentDescription = label
            background = pill(activity, if (primary) R.color.accent else R.color.row)
            imageTintList = ColorStateList.valueOf(activity.getColor(if (primary) R.color.on_accent else R.color.text))
            layoutParams = LinearLayout.LayoutParams(activity.dp(size), activity.dp(size)).apply {
                marginStart = activity.dp(4)
                marginEnd = activity.dp(4)
            }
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
