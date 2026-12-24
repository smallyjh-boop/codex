package dev.qnapmusic.wear

import android.content.res.ColorStateList
import android.text.TextUtils
import android.view.Gravity
import android.widget.LinearLayout

/**
 * Song, previous / play / next, favourite and more; progress around the edge.
 * Swiping left is the next song, swiping right goes back.
 */
class PlayerScreen(activity: WatchActivity) : RoundScreen(activity) {
    private val engine = activity.app.engine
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
    private val play = button(R.drawable.ic_play, true, "播放") {
        if (engine.state().getBoolean("playing")) engine.pause() else engine.play()
    }
    private val like = button(R.drawable.ic_like_off, false, "收藏") { activity.toggleLike() }
    private val sound = button(R.drawable.ic_volume, false, "音量和耳机") { activity.openSound() }
    private val clock = object : Runnable {
        override fun run() {
            progress()
            postDelayed(this, 1000)
        }
    }

    init {
        place(time, 0.6f, 0.09f, 0f, 0.125f)
        time.layoutParams = time.layoutParams.apply { width = LayoutParams.WRAP_CONTENT } // the sign stays beside it
        place(words, 0.76f, 0.22f, 0f, 0.275f)
        place(button(R.drawable.ic_previous, false, "上一首") { engine.previous() }, 0.21f, 0.21f, -0.27f, 0.54f)
        place(play, 0.28f, 0.28f, 0f, 0.54f)
        place(button(R.drawable.ic_next, false, "下一首") { engine.next() }, 0.21f, 0.21f, 0.27f, 0.54f)
        place(sound, 0.17f, 0.17f, -0.195f, 0.79f)
        place(like, 0.17f, 0.17f, 0f, 0.82f)
        place(button(R.drawable.ic_more, false, "更多") { activity.openMore() }, 0.17f, 0.17f, 0.195f, 0.79f)
        refresh()
    }

    // --- swiping left: the next song; right goes back like on every other page

    override fun dragLeft(dx: Float) {
        if (dx == 0f) return settle()
        words.translationX = dx * 0.6f
        words.alpha = 1 - (-dx / size).coerceAtMost(0.8f)
    }

    // The old name leaves with the finger, the new one comes in from the other side.
    override fun left() {
        words.animate().translationX(-size * 0.8f).alpha(0f).setDuration(120).withEndAction {
            engine.next()
            refresh()
            words.translationX = size * 0.5f
            settle()
        }.start()
    }

    private fun settle() {
        words.animate().translationX(0f).alpha(1f).setDuration(150).start()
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
        sound.setImageResource(if (activity.sound.earphones()) R.drawable.ic_headphones else R.drawable.ic_volume)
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

    override fun loudness() = activity.openSound()
}
