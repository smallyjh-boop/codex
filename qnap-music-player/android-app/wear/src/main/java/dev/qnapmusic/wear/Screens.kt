package dev.qnapmusic.wear

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.wear.widget.SwipeDismissFrameLayout
import androidx.wear.widget.WearableLinearLayoutManager
import androidx.wear.widget.WearableRecyclerView
import kotlin.math.abs

/** One line of a list. */
class Row(
    val title: String,
    val detail: String = "",
    val icon: Int = 0,
    val color: Int = 0, // of the icon, on a badge
    val primary: Boolean = false,
    val active: Boolean = false,
    val heading: Boolean = false,
    val tiles: List<Row> = emptyList(), // two big buttons instead of one line
    val hold: (() -> Unit)? = null,
    val tap: (() -> Unit)? = null
)

/** A round sign in the colour of its kind, a little deeper towards the bottom. */
fun badge(color: Int): GradientDrawable {
    val hsv = FloatArray(3).also { Color.colorToHSV(color, it) }
    val deep = Color.HSVToColor(floatArrayOf((hsv[0] + 350) % 360, (hsv[1] * 1.15f).coerceAtMost(1f), hsv[2] * 0.78f))
    return GradientDrawable(GradientDrawable.Orientation.TL_BR, intArrayOf(color, deep)).apply { shape = GradientDrawable.OVAL }
}

fun Context.dp(value: Int) = (value * resources.displayMetrics.density).toInt()

/** One page; swiping right goes back. */
open class Screen(protected val activity: WatchActivity) : SwipeDismissFrameLayout(activity) {
    init {
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setBackgroundColor(Color.BLACK)
        addCallback(object : Callback() {
            override fun onDismissed(layout: SwipeDismissFrameLayout) = activity.back()
        })
    }

    /** Swiping left opens the song that is playing; the player has its own swipes. */
    protected open val opensPlayer get() = true
    private var downX = 0f
    private var downY = 0f
    private var turned = false

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.x
                downY = event.y
                turned = false
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = event.x - downX
                if (opensPlayer && !turned && dx < -width * 0.2f && -dx > 2 * abs(event.y - downY)) {
                    turned = true
                    val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
                    super.dispatchTouchEvent(cancel) // nothing below was tapped
                    cancel.recycle()
                    activity.forward()
                }
            }
        }
        return turned || super.dispatchTouchEvent(event)
    }

    /** Something changed: playback, saved songs, or the account. */
    open fun refresh() {}

    /** Gets the rotating bezel or crown. */
    open fun focus() {}
}

/** A scrolling list that keeps clear of the round edges. */
open class ListScreen(activity: WatchActivity, private val build: () -> List<Row>) : Screen(activity) {
    private var rows = emptyList<Row>()
    val count get() = rows.size
    private val list = WearableRecyclerView(activity).apply {
        layoutManager = WearableLinearLayoutManager(activity, object : WearableLinearLayoutManager.LayoutCallback() {
            // Rows shrink slightly towards the top and bottom.
            override fun onLayoutFinished(child: View, parent: RecyclerView) {
                val middle = (child.top + child.bottom) / 2f
                val distance = kotlin.math.abs(parent.height / 2f - middle) / parent.height
                val scale = 1 - (distance * distance * 0.7f).coerceAtMost(0.25f)
                child.scaleX = scale
                child.scaleY = scale
            }
        })
        val edge = activity.resources.displayMetrics.heightPixels / 6
        setPadding(activity.dp(12), edge, activity.dp(12), edge)
        clipToPadding = false
        isVerticalScrollBarEnabled = true
    }

    init {
        addView(list, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        rows = build()
        list.adapter = Rows()
    }

    override fun refresh() {
        rows = build()
        list.adapter!!.notifyDataSetChanged()
    }

    override fun focus() {
        list.requestFocus()
    }

    fun reveal(position: Int) {
        (list.layoutManager as LinearLayoutManager).scrollToPositionWithOffset(position, 0)
    }

    private class Holder(val box: LinearLayout, val icon: ImageButton, val title: TextView, val detail: TextView) :
        RecyclerView.ViewHolder(box)

    /** Two buttons side by side, each a sign with its name below. */
    private class Pair(val box: LinearLayout) : RecyclerView.ViewHolder(box) {
        fun show(tiles: List<Row>) {
            val context = box.context
            box.removeAllViews()
            for (tile in tiles) {
                val sign = ImageView(context).apply {
                    setImageResource(tile.icon)
                    imageTintList = ColorStateList.valueOf(Color.WHITE)
                    background = badge(context.getColor(tile.color))
                    setPadding(context.dp(9), context.dp(9), context.dp(9), context.dp(9))
                }
                val name = TextView(context).apply {
                    text = tile.title
                    textSize = 13f
                    isSingleLine = true
                    gravity = Gravity.CENTER
                    setTextColor(context.getColor(R.color.text))
                    setPadding(0, context.dp(4), 0, 0)
                }
                box.addView(LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    gravity = Gravity.CENTER
                    contentDescription = tile.title
                    background = pill(context, R.color.row, 26)
                    setPadding(0, context.dp(8), 0, context.dp(8))
                    addView(sign, LinearLayout.LayoutParams(context.dp(42), context.dp(42)))
                    addView(name)
                    setOnClickListener { tile.tap?.invoke() }
                }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginStart = context.dp(2)
                    marginEnd = context.dp(2)
                })
            }
        }
    }

    private inner class Rows : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        override fun getItemCount() = rows.size

        override fun getItemViewType(position: Int) = if (rows[position].tiles.isEmpty()) 0 else 1

        override fun onCreateViewHolder(parent: ViewGroup, type: Int): RecyclerView.ViewHolder {
            val context = parent.context
            if (type == 1) return Pair(LinearLayout(context).apply {
                layoutParams = RecyclerView.LayoutParams(
                    RecyclerView.LayoutParams.MATCH_PARENT, RecyclerView.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = context.dp(4) }
            })
            val title = TextView(context).apply {
                textSize = 15f
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
            }
            val detail = TextView(context).apply {
                textSize = 12f
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
            }
            val icon = ImageButton(context).apply {
                background = null
                isClickable = false
                isFocusable = false
                scaleType = ImageView.ScaleType.FIT_CENTER
                setPadding(context.dp(6), context.dp(6), context.dp(6), context.dp(6))
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
            val texts = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                addView(title)
                addView(detail)
            }
            val box = LinearLayout(context).apply {
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = context.dp(48)
                setPadding(context.dp(10), context.dp(6), context.dp(14), context.dp(6))
                addView(icon, LinearLayout.LayoutParams(context.dp(32), context.dp(32)).apply { marginEnd = context.dp(10) })
                addView(texts, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                layoutParams = RecyclerView.LayoutParams(
                    RecyclerView.LayoutParams.MATCH_PARENT, RecyclerView.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = context.dp(4) }
            }
            return Holder(box, icon, title, detail)
        }

        override fun onBindViewHolder(any: RecyclerView.ViewHolder, position: Int) {
            val row = rows[position]
            if (any is Pair) return any.show(row.tiles)
            val holder = any as Holder
            val context = holder.box.context
            val text = context.getColor(if (row.primary) R.color.on_accent else if (row.active) R.color.accent else R.color.text)
            holder.box.minimumHeight = context.dp(if (row.title.isEmpty()) 20 else 48)
            holder.title.text = row.title
            holder.title.visibility = if (row.title.isEmpty()) View.GONE else View.VISIBLE
            holder.title.setTextColor(text)
            holder.title.gravity = if (row.heading) Gravity.CENTER else Gravity.START
            holder.detail.gravity = holder.title.gravity
            holder.detail.text = row.detail
            holder.detail.maxLines = if (row.heading) 3 else 1
            holder.detail.visibility = if (row.detail.isEmpty()) View.GONE else View.VISIBLE
            holder.detail.setTextColor(context.getColor(if (row.primary) R.color.on_accent else R.color.muted))
            holder.icon.visibility = if (row.icon == 0) View.GONE else View.VISIBLE
            if (row.icon != 0) holder.icon.setImageResource(row.icon)
            val coloured = row.color != 0 && !row.primary && !row.active
            holder.icon.imageTintList = ColorStateList.valueOf(if (coloured) Color.WHITE else text)
            holder.icon.background = if (coloured) badge(context.getColor(row.color)) else GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor((text and 0xFFFFFF) or 0x26000000)
            }
            val start = context.dp(if (row.icon == 0) 16 else 10)
            holder.box.setPaddingRelative(start, holder.box.paddingTop, context.dp(14), holder.box.paddingBottom)
            holder.box.background = if (row.heading) null else pill(context, if (row.primary) R.color.accent else R.color.row)
            holder.box.isClickable = row.tap != null
            holder.box.setOnClickListener(row.tap?.let { action -> View.OnClickListener { action() } })
            holder.box.setOnLongClickListener(row.hold?.let { action -> View.OnLongClickListener { action(); true } })
        }
    }
}

fun pill(context: Context, color: Int, corner: Int = 30) = RippleDrawable(
    ColorStateList.valueOf(0x40FFFFFF),
    GradientDrawable().apply {
        cornerRadius = context.dp(corner).toFloat()
        setColor(context.getColor(color))
    },
    null
)

/** Centred text, for "loading" and errors. */
fun message(context: Context, value: String) = TextView(context).apply {
    text = value
    textSize = 14f
    gravity = Gravity.CENTER
    setTextColor(context.getColor(R.color.text))
    setPadding(context.dp(24), 0, context.dp(24), 0)
    layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER
    )
}
