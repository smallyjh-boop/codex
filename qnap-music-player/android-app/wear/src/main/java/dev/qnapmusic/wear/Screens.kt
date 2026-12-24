package dev.qnapmusic.wear

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.wear.widget.SwipeDismissFrameLayout
import androidx.wear.widget.WearableLinearLayoutManager
import androidx.wear.widget.WearableRecyclerView

/** One line of a list. */
class Row(
    val title: String,
    val detail: String = "",
    val icon: Int = 0,
    val primary: Boolean = false,
    val active: Boolean = false,
    val heading: Boolean = false,
    val hold: (() -> Unit)? = null,
    val tap: (() -> Unit)? = null
)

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

    /** Something changed: playback, saved songs, or the account. */
    open fun refresh() {}

    /** Gets the rotating bezel or crown. */
    open fun focus() {}
}

/** A scrolling list that keeps clear of the round edges. */
open class ListScreen(activity: WatchActivity, private val build: () -> List<Row>) : Screen(activity) {
    private var rows = emptyList<Row>()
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
        val edge = activity.resources.displayMetrics.heightPixels / 5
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

    private inner class Rows : RecyclerView.Adapter<Holder>() {
        override fun getItemCount() = rows.size

        override fun onCreateViewHolder(parent: ViewGroup, type: Int): Holder {
            val context = parent.context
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
                setPadding(0, 0, 0, 0)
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
                setPadding(context.dp(16), context.dp(6), context.dp(16), context.dp(6))
                addView(icon, LinearLayout.LayoutParams(context.dp(20), context.dp(20)).apply { marginEnd = context.dp(8) })
                addView(texts, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                layoutParams = RecyclerView.LayoutParams(
                    RecyclerView.LayoutParams.MATCH_PARENT, RecyclerView.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = context.dp(4) }
            }
            return Holder(box, icon, title, detail)
        }

        override fun onBindViewHolder(holder: Holder, position: Int) {
            val row = rows[position]
            val context = holder.box.context
            val text = context.getColor(if (row.primary) R.color.on_accent else if (row.active) R.color.accent else R.color.text)
            holder.title.text = row.title
            holder.title.setTextColor(text)
            holder.title.gravity = if (row.heading) Gravity.CENTER else Gravity.START
            holder.detail.gravity = holder.title.gravity
            holder.detail.text = row.detail
            holder.detail.maxLines = if (row.heading) 3 else 1
            holder.detail.visibility = if (row.detail.isEmpty()) View.GONE else View.VISIBLE
            holder.detail.setTextColor(context.getColor(if (row.primary) R.color.on_accent else R.color.muted))
            holder.icon.visibility = if (row.icon == 0) View.GONE else View.VISIBLE
            if (row.icon != 0) holder.icon.setImageResource(row.icon)
            holder.icon.imageTintList = ColorStateList.valueOf(text)
            holder.box.background = if (row.heading) null else pill(context, if (row.primary) R.color.accent else R.color.row)
            holder.box.isClickable = row.tap != null
            holder.box.setOnClickListener(row.tap?.let { action -> View.OnClickListener { action() } })
            holder.box.setOnLongClickListener(row.hold?.let { action -> View.OnLongClickListener { action(); true } })
        }
    }
}

fun pill(context: Context, color: Int) = RippleDrawable(
    ColorStateList.valueOf(0x40FFFFFF),
    GradientDrawable().apply {
        cornerRadius = context.dp(30).toFloat()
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
