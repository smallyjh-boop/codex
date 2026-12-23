package dev.qnapmusic.wear

import android.Manifest
import android.app.RemoteInput
import android.content.ComponentName
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.wear.input.RemoteInputIntentHelper
import com.google.common.util.concurrent.ListenableFuture
import dev.qnapmusic.app.Address
import dev.qnapmusic.app.PlaybackService
import dev.qnapmusic.app.SavedSongs
import dev.qnapmusic.app.Song
import java.io.IOException
import java.util.concurrent.Executors

/** The whole watch app: a stack of simple screens. */
class WatchActivity : ComponentActivity(), SavedSongs.Listener {
    val app get() = application as WatchApp
    private val nas by lazy { Nas(app.network, app.account) }
    private val worker = Executors.newCachedThreadPool()
    private lateinit var root: FrameLayout
    private val screens = ArrayDeque<Screen>()
    private var controller: ListenableFuture<MediaController>? = null
    private var signedIn = false

    private val voice = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val text = RemoteInput.getResultsFromIntent(result.data)?.getCharSequence("text")?.toString()?.trim()
        if (!text.isNullOrEmpty()) openSongs(text) { nas.search(text) }
    }
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this)
        setContentView(root)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = back()
        })
        start()
        // Starts the service behind the media controls, so music goes on with the screen off.
        controller = MediaController.Builder(
            this, SessionToken(this, ComponentName(this, PlaybackService::class.java))
        ).buildAsync()
        app.saved.listeners.add(this)
        app.engine.onEvent = { event ->
            if (event.optString("type") == "unreachable") toast("连不上 NAS，先放手表里的歌")
            if (event.optString("type") == "failed") toast("《${event.optString("title")}》放不了")
            refresh()
        }
        worker.execute {
            PhoneListener.catchUp(app)
            app.saved.resume()
            runOnUiThread(::refresh)
        }
        if (Build.VERSION.SDK_INT >= 33) permission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun onDestroy() {
        app.saved.listeners.remove(this)
        app.engine.onEvent = null
        controller?.let(MediaController::releaseFuture)
        worker.shutdown()
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    // --- moving between screens

    private fun start() {
        signedIn = app.account.signedIn
        root.removeAllViews()
        screens.clear()
        open(if (signedIn) home() else welcome())
    }

    private fun open(screen: Screen) {
        screens.lastOrNull()?.visibility = View.INVISIBLE
        screens.addLast(screen)
        root.addView(screen)
        screen.focus()
    }

    fun back() {
        if (screens.size <= 1) {
            moveTaskToBack(true) // the music goes on
            screens.lastOrNull()?.apply { translationX = 0f; alpha = 1f }
            return
        }
        root.removeView(screens.removeLast())
        screens.last().apply {
            visibility = View.VISIBLE
            refresh()
            focus()
        }
    }

    private fun refresh() {
        if (isDestroyed) return
        if (app.account.signedIn != signedIn) start() // the phone just sent the account
        else screens.lastOrNull()?.refresh()
    }

    override fun onSaved(id: String?) = runOnUiThread(::refresh)

    override fun onFinished(result: SavedSongs.Result) = runOnUiThread {
        toast(
            when {
                result.stopped -> "已停止"
                result.problem == "space" -> "手表空间不够了"
                result.problem == "network" -> "连不上 NAS，下次接着缓存"
                result.failed > 0 -> "已缓存 ${result.saved} 首，${result.failed} 首没成功"
                else -> "已缓存 ${result.saved} 首"
            }
        )
        refresh()
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_SHORT).show()

    // --- screens

    private fun home() = ListScreen(this) {
        val song = app.engine.current
        val saved = app.saved
        buildList {
            add(Row("QNAP Music", heading = true))
            if (song != null) add(Row(song.title, song.artist, R.drawable.ic_play, active = true) { openPlayer() })
            add(Row("今日推荐", "按你的口味挑的", R.drawable.ic_play, primary = true) { openSongs("今日推荐") { nas.today() } })
            val count = if (saved.total > 0) "正在缓存 ${saved.done} / ${saved.total}" else "${saved.count} 首"
            add(Row("手表里的歌", count, R.drawable.ic_saved) { openSaved() })
            add(Row("歌单") { openChoices("歌单", { nas.playlists() }) { nas.playlistSongs(it.id) } })
            add(Row("收藏") { openSongs("收藏") { nas.favourites() } })
            add(Row("歌手") { openChoices("歌手", { nas.artists() }) { nas.artistSongs(it.id) } })
            add(Row("类型") { openChoices("类型", { nas.genres() }) { nas.genreSongs(it.id) } })
            add(Row("随机 50 首") { openSongs("随机 50 首") { nas.random() } })
            add(Row("搜索", "说歌名或歌手") { askForText() })
            add(Row("连接耳机") { startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS)) })
            add(Row("设置") { open(settings()) })
        }
    }

    private fun openPlayer() = open(PlayerScreen(this))

    private fun play(songs: List<Song>, start: Int = 0) {
        app.play(songs, start)
        openPlayer()
    }

    private fun openSaved() = open(songList("手表里的歌") { app.saved.songs })

    private fun songList(title: String, songs: () -> List<Song>): ListScreen = ListScreen(this) {
        val list = songs()
        val saved = app.saved
        val missing = list.filter { !saved.has(it.id) }
        buildList {
            add(Row(title, "${list.size} 首", heading = true))
            if (list.isEmpty()) {
                val hint = if (title == "手表里的歌") "打开收藏、歌手等列表，点“缓存到手表”；也可以在手机上选好发过来。" else "没有歌曲"
                add(Row(hint, heading = true))
                return@buildList
            }
            add(Row("播放全部", icon = R.drawable.ic_play, primary = true) { play(list) })
            add(Row("随机播放") { play(list.shuffled()) })
            if (saved.total > 0) {
                add(Row("正在缓存 ${saved.done} / ${saved.total}", "点一下停止", R.drawable.ic_saved) { saved.stop() })
            } else if (missing.isNotEmpty()) {
                add(Row("缓存到手表", "${missing.size} 首", R.drawable.ic_saved) { saved.save(missing, app.rate) })
            }
            list.forEachIndexed { i, song ->
                val here = saved.has(song.id)
                add(Row(
                    song.title, song.artist, if (here) R.drawable.ic_saved else 0,
                    active = app.engine.current?.id == song.id,
                    hold = {
                        if (here) saved.remove(listOf(song.id)) else saved.save(listOf(song), app.rate)
                        toast(if (here) "已从手表删除" else "开始缓存")
                    }
                ) { play(list, i) })
            }
        }
    }

    private fun openSongs(title: String, load: () -> List<Song>) = whenLoaded(load) { list -> songList(title) { list } }

    private fun openChoices(title: String, load: () -> List<Nas.Choice>, songs: (Nas.Choice) -> List<Song>) =
        whenLoaded(load) { choices ->
            ListScreen(this) {
                listOf(Row(title, "${choices.size} 个", heading = true)) + choices.map { choice ->
                    Row(choice.name, if (choice.songs > 0) "${choice.songs} 首" else "") {
                        openSongs(choice.name) { songs(choice) }
                    }
                }
            }
        }

    // Shows a page at once and fills it when the NAS has answered.
    private fun <T> whenLoaded(load: () -> T, show: (T) -> Screen) {
        val waiting = Screen(this).apply { addView(message(context, "正在读取…")) }
        open(waiting)
        worker.execute {
            val result = runCatching(load)
            runOnUiThread {
                if (screens.lastOrNull() !== waiting) return@runOnUiThread // left meanwhile
                result.onSuccess {
                    screens.removeLast()
                    root.removeView(waiting)
                    open(show(it))
                }.onFailure {
                    waiting.removeAllViews()
                    waiting.addView(message(this, explain(it)))
                }
            }
        }
    }

    private fun explain(error: Throwable) = when (error) {
        is Nas.WrongPassword -> "用户名或密码不对。\n请在手机上重新登录。"
        is IOException -> "连不上 NAS。\n手表里的歌照常能放。"
        else -> "读取失败：${error.message}"
    }

    private fun askForText() {
        val intent = RemoteInputIntentHelper.createActionRemoteInputIntent()
        RemoteInputIntentHelper.putRemoteInputsExtra(intent, listOf(RemoteInput.Builder("text").setLabel("歌名或歌手").build()))
        runCatching { voice.launch(intent) }.onFailure { toast("这只手表不支持输入") }
    }

    private fun settings() = ListScreen(this) {
        val route = when (app.network.active) {
            dev.qnapmusic.app.Network.Place.HOME -> "已连接（在家）"
            dev.qnapmusic.app.Network.Place.AWAY -> "已连接（Tailscale）"
            null -> "未连接"
        }
        listOf(
            Row("设置", heading = true),
            Row("音质 ${app.rate}k", "点一下切换") {
                app.rate = when (app.rate) { 128 -> 192; 192 -> 320; else -> 128 }
                refresh()
            },
            Row("NAS", route) {
                worker.execute {
                    app.network.recheck()
                    runOnUiThread(::refresh)
                }
            },
            Row("删除手表里的歌", "${app.saved.count} 首 · ${app.saved.bytes / 1_000_000} MB") {
                confirm("删除手表里的 ${app.saved.count} 首歌？\nNAS 上的还在。") { app.saved.clear() }
            },
            Row("退出登录", app.account.user) {
                confirm("退出登录，并删除手表里的歌？") {
                    app.signOut()
                    refresh()
                }
            }
        )
    }

    private fun confirm(question: String, action: () -> Unit) = open(ListScreen(this) {
        listOf(
            Row(question, heading = true),
            Row("确定", primary = true) {
                back()
                action()
            },
            Row("取消") { back() }
        )
    })

    // --- signing in

    private fun welcome() = ListScreen(this) {
        listOf(
            Row("QNAP Music", "在手机的 QNAP Music 里登录，这里会自动登录。", heading = true),
            Row("在手表上登录") { open(login()) }
        )
    }

    private fun login() = Screen(this).apply {
        fun field(hint: String, type: Int) = EditText(context).apply {
            this.hint = hint
            inputType = type
            textSize = 15f
            maxLines = 1
        }
        val text = InputType.TYPE_CLASS_TEXT
        val address = field("NAS 地址", text or InputType.TYPE_TEXT_VARIATION_URI)
        val user = field("用户名", text or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
        val password = field("密码", text or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val submit = Button(context).apply { this.text = "登录" }
        submit.setOnClickListener {
            val base = Address.normalize(address.text.toString())
            if (base == null) {
                toast("NAS 地址不对")
                return@setOnClickListener
            }
            submit.isEnabled = false
            val (token, salt) = Nas.token(password.text.toString())
            app.network.setAddresses(base, "")
            app.account.set(user.text.toString().trim(), token, salt)
            worker.execute {
                val result = runCatching { nas.ping() }
                if (result.isFailure) app.account.clear()
                runOnUiThread {
                    submit.isEnabled = true
                    result.exceptionOrNull()?.let {
                        toast(if (it is Nas.WrongPassword) "用户名或密码不对" else "连不上 NAS")
                    }
                    refresh()
                }
            }
        }
        val form = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(28), dp(36), dp(28), dp(48))
            listOf(address, user, password, submit).forEach { addView(it) }
        }
        addView(ScrollView(context).apply { addView(form) })
    }
}
