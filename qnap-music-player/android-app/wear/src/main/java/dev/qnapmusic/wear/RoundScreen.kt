package dev.qnapmusic.wear

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Paint
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.TextView

/**
 * A page made for the round glass, with a ring around the edge. The bezel or crown
 * changes the volume.
 *
 * Everything is measured in parts of the screen: watches are 192 to 240 dp wide,
 * and what fits on one is cut off on another.
 */
abstract class RoundScreen(activity: WatchActivity) : Screen(activity) {
    protected val size = activity.resources.displayMetrics.widthPixels
    protected val ring = Ring(activity)

    init {
        addView(ring, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        isFocusableInTouchMode = true
    }

    override fun focus() {
        requestFocus()
    }

    override fun onGenericMotionEvent(event: MotionEvent): Boolean {
        if (event.action != MotionEvent.ACTION_SCROLL || !event.isFromSource(InputDevice.SOURCE_ROTARY_ENCODER)) {
            return super.onGenericMotionEvent(event)
        }
        activity.sound.step(event.getAxisValue(MotionEvent.AXIS_SCROLL) < 0)
        loudness()
        return true
    }

    /** The volume was changed with the bezel. */
    protected abstract fun loudness()

    /** Puts the middle of [view] at [x] from the centre and [y] from the top, in parts of the width. */
    protected fun place(view: View, width: Float, height: Float, x: Float, y: Float) {
        addView(view, LayoutParams((size * width).toInt(), (size * height).toInt(), Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
            topMargin = (size * (y - height / 2)).toInt()
        })
        view.translationX = size * x
    }

    protected fun text(part: Float, color: Int) = TextView(activity).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, size * part)
        includeFontPadding = false
        isSingleLine = true
        ellipsize = TextUtils.TruncateAt.END
        gravity = Gravity.CENTER
        setTextColor(activity.getColor(color))
    }

    protected fun button(icon: Int, primary: Boolean, label: String, action: () -> Unit) =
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

    protected class Ring(context: Context) : View(context) {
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
