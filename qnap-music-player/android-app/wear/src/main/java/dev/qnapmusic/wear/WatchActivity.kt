package dev.qnapmusic.wear

import android.Manifest
import android.app.RemoteInput
import android.content.ComponentName
import android.content.Intent
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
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
import dev.qnapmusic.app.Network
import dev.qnapmusic.app.Nas
import dev.qnapmusic.app.PlaybackService
import dev.qnapmusic.app.SavedSongs
import dev.qnapmusic.app.Song
import java.io.IOException
import java.util.concurrent.Executors

/** The whole watch app: a stack of simple screens. */
class WatchActivity : ComponentActivity(), SavedSongs.Listener {
    val app get() = application as WatchApp
    private val nas by lazy { Nas(app.network, app.account) }
    val sound by lazy { Sound(this, app.engine) }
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
        getSystemService(AudioManager::class.java).registerAudioDeviceCallback(devices, null)
        app.engine.onEvent = { event ->
            if (event.optString("type") == "unreachable") toast("连不上，先放手表里的歌")
            if (event.optString("type") == "failed") toast("《${event.optString("title")}》放不了")
            refresh()
        }
        worker.execute {
            PhoneListener.catchUp(app)
            app.phone.askForAccount() // the addresses may have changed
            app.saved.resume()
            runOnUiThread(::refresh)
        }
        // Not after the phone's answer: it may be far away.
        worker.execute {
            runCatching { app.network.base() } // says which way it is, see route()
            loadLikes()
            runOnUiThread(::refresh)
            lookElsewhere()
            runCatching { app.newest = app.installer.look() }
            runOnUiThread(::refresh)
        }
        if (Build.VERSION.SDK_INT >= 33) permission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun onDestroy() {
        app.saved.listeners.remove(this)
        getSystemService(AudioManager::class.java).unregisterAudioDeviceCallback(devices)
        app.engine.onEvent = null
        app.installer.onAnswer = null
        controller?.let(MediaController::releaseFuture)
        worker.shutdown()
        super.onDestroy()
    }

    private var leftAt = 0L

    override fun onStop() {
        super.onStop()
        app.shown = false
        leftAt = SystemClock.elapsedRealtime()
    }

    private fun playing() = app.engine.current != null && app.engine.state().getBoolean("playing")

    // Opened again while music plays: that is what the wrist was raised for.
    override fun onStart() {
        super.onStart()
        app.shown = true
        if (leftAt > 0 && SystemClock.elapsedRealtime() - leftAt > 60_000 && playing() && screens.lastOrNull() !is PlayerScreen) {
            while (screens.size > 1) root.removeView(screens.removeLast())
            openPlayer()
        }
        if (leftAt > 0 && SystemClock.elapsedRealtime() - leftAt > 60_000 && signedIn) worker.execute(::lookElsewhere)
    }

    // Runs aside.
    private fun lookElsewhere() {
        runCatching { nas.elsewhere(app.places.device) }.onSuccess { app.elsewhere = it }
        runOnUiThread(::refresh)
    }

    private fun goOn() = whenLoaded({ nas.elsewhere(app.places.device, all = true) }) { place ->
        if (place == null || place.songs.isEmpty()) {
            app.elsewhere = null
            songList("接着听") { emptyList() }
        } else {
            app.play(place.songs, place.index)
            app.engine.seek(place.position * 1000L)
            PlayerScreen(this)
        }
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
        if (signedIn && playing()) openPlayer()
    }

    private fun open(screen: Screen) {
        screens.lastOrNull()?.visibility = View.INVISIBLE
        screens.addLast(screen)
        root.addView(screen)
        screen.focus()
    }

    /** Shows the page below while this one is pulled aside. */
    fun peek(on: Boolean) {
        if (screens.size > 1) screens[screens.size - 2].visibility = if (on) View.VISIBLE else View.INVISIBLE
    }

    fun back() {
        if (screens.size <= 1) {
            moveTaskToBack(true) // the music goes on
            screens.lastOrNull()?.translationX = 0f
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
                result.problem == "network" -> "断开了，下次接着缓存"
                result.failed > 0 -> "已缓存 ${result.saved} 首，${result.failed} 首没成功"
                else -> "已缓存 ${result.saved} 首"
            }
        )
        refresh()
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_SHORT).show()

    // --- screens

    // What people do with a watch, in this order: see to the song that is playing,
    // start something without looking for it, take a known list, and only then look
    // for something. What is set up once is in the settings.
    private fun home() = ListScreen(this) {
        val song = app.engine.current
        val saved = app.saved
        val offline = app.network.active == null
        val here = Row("已缓存", icon = R.drawable.ic_watch, color = R.color.teal) { openSaved() }
        val today = Row("今日推荐", icon = R.drawable.ic_today, color = R.color.yellow) { playSoon("今日推荐") { nas.today() } }
        val likes = Row("收藏", icon = R.drawable.ic_like, color = R.color.pink) {
            openSongs("收藏") { nas.favourites().also { list -> app.likes = list.mapTo(HashSet()) { it.id } } }
        }
        val lists = Row("歌单", icon = R.drawable.ic_lists, color = R.color.blue) { openChoices("歌单", { nas.playlists() }) { nas.playlistSongs(it.id) } }
        val random = Row("随便听", icon = R.drawable.ic_shuffle, color = R.color.green) { playSoon("随便听") { nas.random() } }
        val search = Row("搜索", icon = R.drawable.ic_search, color = R.color.orange) { askForText() }
        val artists = Row("歌手", icon = R.drawable.ic_artist, color = R.color.violet) { openChoices("歌手", { nas.artists() }) { nas.artistSongs(it.id) } }
        val styles = Row("风格", icon = R.drawable.ic_style, color = R.color.teal) { openChoices("风格", { nas.genres() }) { nas.genreSongs(it.id) } }
        buildList {
            add(Row("", if (saved.total > 0) "正在缓存 ${saved.done} / ${saved.total}" else route(), heading = true))
            if (song != null) add(Row(song.title, song.artist, R.drawable.ic_quality, active = true) { openPlayer() })
            val other = app.elsewhere
            if (other != null && !offline && !playing()) {
                val at = "%d:%02d".format(other.position / 60, other.position % 60)
                add(Row("接着听《${other.title}》", "${other.name} · $at", R.drawable.ic_play, primary = true) { goOn() })
            }
            // Away from the NAS only the songs on the watch play.
            if (offline) add(Row("手表里的歌", "${saved.count} 首", R.drawable.ic_watch, primary = true) { openSaved() })
            add(Row("", tiles = listOf(today, likes)))
            add(Row("", tiles = if (offline) listOf(lists, random) else listOf(lists, here)))
            add(Row("", tiles = if (offline) listOf(search, artists) else listOf(random, search)))
            if (!offline) add(Row("", tiles = listOf(artists, styles)))
            add(Row("设置", app.newest?.let { "有新版 ${it.version}" } ?: "耳机、NAS、音质", R.drawable.ic_settings, R.color.grey) { open(settings()) })
        }
    }

    // A mix is not a list to choose from: it plays at once, and the queue shows it.
    private fun playSoon(title: String, load: () -> List<Song>) = whenLoaded(load) { list ->
        if (list.isEmpty()) songList(title) { list }
        else {
            app.play(list, 0)
            PlayerScreen(this)
        }
    }

    /** How the watch reaches the NAS now. */
    fun route() = when (app.network.active) {
        Network.Place.HOME, Network.Place.AWAY -> "直连 NAS"
        Network.Place.PHONE -> "经手机"
        null -> "没连上 NAS"
    }

    fun routeIcon() = when (app.network.active) {
        Network.Place.HOME, Network.Place.AWAY -> R.drawable.ic_nas
        Network.Place.PHONE -> R.drawable.ic_phone
        null -> R.drawable.ic_offline
    }

    /** Swiping left in a list: to the player, unless there is none or it is already below. */
    fun forward() {
        if (app.engine.current == null || screens.any { it is PlayerScreen }) return
        openPlayer()
    }

    // --- volume and earphones

    fun openSound() {
        if (screens.lastOrNull() !is SoundScreen) open(SoundScreen(this))
    }

    fun openOutputs() = open(ListScreen(this) {
        val now = sound.current()
        buildList {
            add(Row("声音从哪出", heading = true))
            for (device in sound.outputs()) {
                val used = device.id == now?.id
                val sign = if (device.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) R.drawable.ic_watch else R.drawable.ic_headphones
                add(Row(sound.name(device), if (used) "正在用" else "点一下换到这里", sign, R.color.blue, active = used) {
                    sound.choose(device)
                    refresh()
                })
            }
            add(Row("连接别的耳机", "打开手表的蓝牙", R.drawable.ic_bluetooth, R.color.violet) {
                if (!sound.openBluetooth()) toast("请在手表设置里连接耳机")
            })
            add(Row("系统的切换列表", "", R.drawable.ic_speaker, R.color.grey) {
                if (!sound.openSystemList()) toast("这只手表没有这个列表")
            })
        }
    })

    private val devices = object : AudioDeviceCallback() {
        private var known = false // the first call only lists what is there already

        override fun onAudioDevicesAdded(added: Array<AudioDeviceInfo>) {
            if (known) sound.check(added.any(sound::worn))
            known = true
            refresh()
        }

        override fun onAudioDevicesRemoved(removed: Array<AudioDeviceInfo>) {
            sound.check(false)
            refresh()
        }
    }

    // --- the song that is playing

    private fun loadLikes() {
        runCatching { app.likes = nas.favourites().mapTo(HashSet()) { it.id } }
    }

    fun toggleLike() {
        val song = app.engine.current ?: return
        val on = song.id !in app.likes
        app.likes = if (on) app.likes + song.id else app.likes - song.id
        refresh()
        worker.execute {
            if (runCatching { nas.like(song.id, on) }.isSuccess) return@execute
            app.likes = if (on) app.likes - song.id else app.likes + song.id
            runOnUiThread {
                toast("连不上 NAS，没有改成")
                refresh()
            }
        }
    }

    fun openMore() = open(ListScreen(this) {
        val engine = app.engine
        val song = engine.current
        val saved = app.saved
        buildList {
            add(Row(song?.title ?: "正在播放", heading = true))
            add(Row("播放列表", "${engine.queue.size} 首", R.drawable.ic_lists, R.color.blue) { openQueue() })
            val mode = when (engine.repeat) { "all" -> "列表循环"; "one" -> "单曲循环"; else -> "放完停止" }
            val sign = when (engine.repeat) { "all" -> R.drawable.ic_repeat; "one" -> R.drawable.ic_repeat_one; else -> R.drawable.ic_once }
            add(Row(mode, "点一下切换", sign, R.color.violet) {
                engine.setRepeat(when (engine.repeat) { "off" -> "all"; "all" -> "one"; else -> "off" })
                refresh()
            })
            if (song != null) {
                if (saved.has(song.id)) add(Row("从手表删除", "", R.drawable.ic_delete, R.color.pink) { saved.remove(listOf(song.id)) })
                else add(Row("缓存这首", if (saved.total > 0) "正在缓存 ${saved.done} / ${saved.total}" else "", R.drawable.ic_save, R.color.teal) {
                    saved.save(listOf(song), app.rate)
                })
            }
        }
    })

    private fun openQueue() {
        val songs = app.engine.queue
        val screen = ListScreen(this) {
            val saved = app.saved
            val missing = songs.filter { !saved.has(it.id) }
            val save = if (missing.isEmpty() || saved.total > 0) emptyList() else listOf(
                Row("全部缓存到手表", "${missing.size} 首", R.drawable.ic_save, R.color.teal) { saved.save(missing, app.rate) }
            )
            listOf(Row("播放列表", "${songs.size} 首", heading = true)) + save + songs.mapIndexed { i, song ->
                Row(song.title, song.artist, active = app.engine.current?.id == song.id) {
                    app.engine.playAt(i, true, 0)
                    back()
                    back() // to the player
                }
            }
        }
        open(screen)
        val above = screen.count - songs.size
        screen.reveal(songs.indexOfFirst { it.id == app.engine.current?.id } + above)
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
            add(Row("随机播放", "", R.drawable.ic_shuffle, R.color.green) { play(list.shuffled()) })
            if (saved.total > 0) {
                add(Row("正在缓存 ${saved.done} / ${saved.total}", "点一下停止", R.drawable.ic_stop, R.color.pink) { saved.stop() })
            } else if (missing.isNotEmpty()) {
                add(Row("缓存到手表", "${missing.size} 首", R.drawable.ic_save, R.color.teal) { saved.save(missing, app.rate) })
            }
            list.forEachIndexed { i, song ->
                val here = saved.has(song.id)
                add(Row(
                    song.title, song.artist, if (here) R.drawable.ic_saved else 0, R.color.teal,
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
        is IOException -> "连不上 NAS。\n在外面请让手机在旁边，并打开手机上的 Tailscale。\n手表里的歌照常能放。"
        else -> "读取失败：${error.message}"
    }

    private fun askForText() {
        val intent = RemoteInputIntentHelper.createActionRemoteInputIntent()
        RemoteInputIntentHelper.putRemoteInputsExtra(intent, listOf(RemoteInput.Builder("text").setLabel("歌名或歌手").build()))
        runCatching { voice.launch(intent) }.onFailure { toast("这只手表不支持输入") }
    }

    private fun settings() = ListScreen(this) {
        listOf(
            Row("设置", heading = true),
            Row("音量和耳机", if (sound.connected()) sound.name(sound.current()) else "耳机还没连上", R.drawable.ic_headphones, R.color.blue) { openSound() },
            Row("连接 NAS", route(), routeIcon(), R.color.green) {
                worker.execute {
                    app.network.recheck()
                    runOnUiThread(::refresh)
                }
            },
            Row("音质 ${app.rate}k", "点一下切换", R.drawable.ic_quality, R.color.orange) {
                app.rate = when (app.rate) { 128 -> 192; 192 -> 320; else -> 128 }
                refresh()
            },
            Row("每首歌一样响：${if (app.engine.evenly) "开" else "关"}", "点一下切换", R.drawable.ic_volume, R.color.teal) {
                app.engine.evenly = !app.engine.evenly
                refresh()
            },
            Row("删除手表里的歌", "${app.saved.count} 首 · ${app.saved.bytes / 1_000_000} MB", R.drawable.ic_delete, R.color.pink) {
                confirm("删除手表里的 ${app.saved.count} 首歌？\nNAS 上的还在。") { app.saved.clear() }
            },
            Row(app.newest?.let { "升级到 ${it.version}" } ?: "版本 ${app.installer.version}", upgrades(), R.drawable.ic_save, R.color.yellow, active = app.newest != null) { upgrade() },
            Row("退出登录", app.account.user, R.drawable.ic_logout, R.color.grey) {
                confirm("退出登录，并删除手表里的歌？") {
                    app.signOut()
                    refresh()
                }
            }
        )
    }

    // --- a newer version of this app; mostly it comes by itself, see UpgradeJob

    private var upgrading = ""

    private fun upgrades() = when {
        upgrading.isNotEmpty() -> upgrading
        app.installer.alone -> "充电时自动升级"
        Build.VERSION.SDK_INT >= 31 -> "点一下，允许自动升级"
        else -> "点一下检查"
    }

    /** Asked for once; without such a page the installer asks. */
    private fun allowed(): Boolean {
        if (Build.VERSION.SDK_INT < 31 || app.installer.alone || askedToAllow) return true
        askedToAllow = true
        toast("请打开“允许”，再返回")
        return runCatching {
            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
        }.isFailure
    }
    private var askedToAllow = false

    private fun say(text: String) = runOnUiThread {
        upgrading = text
        refresh()
    }

    private fun upgrade() {
        if (upgrading.startsWith("正在") || !allowed()) return
        app.installer.onAnswer = { question, problem ->
            when {
                question != null && runCatching { startActivity(question) }.isSuccess -> say("请在弹出的窗口点安装")
                problem == "stopped" -> say("没有安装，点一下再试")
                problem == "space" -> say("手表空间不够了")
                problem == "signature" -> say("签名不同，要卸载后重装")
                else -> say("手表不让安装，请用电脑装")
            }
        }
        say("正在查新版…")
        worker.execute {
            try {
                val found = app.installer.look()
                app.newest = found
                if (found == null) return@execute say("已是最新版")
                say("正在下载…")
                val file = app.installer.fetch(found.sum) { say("正在下载 $it%") }
                say("正在安装，装好再打开")
                app.installer.install(file)
            } catch (_: IOException) {
                say("没下载成，点一下再试")
            } catch (_: Exception) {
                say("手表不让安装，请用电脑装")
            }
        }
    }

    private fun confirm(question: String, action: () -> Unit) = open(ListScreen(this) {
        listOf(
            Row(question, heading = true),
            Row("确定", icon = R.drawable.ic_ok, primary = true) {
                back()
                action()
            },
            Row("取消", icon = R.drawable.ic_cancel) { back() }
        )
    })

    // --- signing in

    private fun welcome() = ListScreen(this) {
        listOf(
            Row("QNAP Music", "在手机的 QNAP Music 里登录，这里会自动登录。", heading = true),
            Row("和手机一样登录", icon = R.drawable.ic_phone, primary = true) {
                toast("正在问手机…")
                worker.execute {
                    app.likePhone()
                    runOnUiThread {
                        if (!app.account.signedIn) toast("手机没有回答。请打开手机上的 QNAP Music")
                        refresh()
                    }
                }
            },
            Row("在手表上登录", icon = R.drawable.ic_keyboard) { open(login()) }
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
        val address = field("NAS 地址，自动找", text or InputType.TYPE_TEXT_VARIATION_URI)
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
        // Most people do not know the address: look for the NAS in this Wi-Fi.
        worker.execute {
            val found = runCatching { app.network.find() }.getOrDefault(emptyList()).firstOrNull() ?: return@execute
            runOnUiThread { if (address.text.isEmpty()) address.setText(found.removePrefix("http://")) }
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
