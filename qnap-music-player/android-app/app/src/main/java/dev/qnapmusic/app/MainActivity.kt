package dev.qnapmusic.app

import android.annotation.SuppressLint
import android.content.ComponentName
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.Gravity
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import java.io.ByteArrayInputStream
import java.io.IOException
import org.json.JSONObject

/** Shows the player screens, which are packed in the app and open without the NAS. */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private val main = Handler(Looper.getMainLooper())
    private var controller: ListenableFuture<MediaController>? = null
    private val app get() = application as MusicApp

    private val askAudio = registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        picked { if (allowed) app.local.addPhone(); allowed }
    }
    private val askFolder = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree: Uri? ->
        picked { tree?.let(app.local::addFolder) != null }
    }
    private val askFiles = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { files: List<Uri> ->
        picked { app.local.addFiles(files); files.isNotEmpty() }
    }

    fun pickMusic(kind: String) {
        // Some e-readers come without the system's file picker.
        runCatching {
            when (kind) {
                "phone" -> askAudio.launch(app.local.permission)
                "folder" -> askFolder.launch(null)
                else -> askFiles.launch(arrayOf("audio/*", "application/ogg", "application/octet-stream"))
            }
        }.onFailure { picked { false } }
    }

    // Copying files takes a while.
    private fun picked(action: () -> Boolean) = Thread {
        val done = runCatching(action).getOrDefault(false)
        send(JSONObject().put("type", "local").put("picked", done))
    }.start()

    /** What the first screen already said about the last stop, see [Bridge.stopped]. */
    var why = ""

    override fun onStop() {
        app.crashes.opened()
        super.onStop()
    }

    val upgrade by lazy { Upgrade(this, app) }

    override fun onResume() {
        super.onResume()
        upgrade.resumed()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (app.crashes.pending) tellWhy() else start()
    }

    // Drawn without the web page: that may be what stopped the app.
    private fun tellWhy() {
        why = app.crashes.news()
        val space = (24 * resources.displayMetrics.density).toInt()
        setContentView(ScrollView(this).apply {
            setBackgroundColor(Color.WHITE)
            fitsSystemWindows = true
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(space, space, space, space)
                addView(TextView(context).apply {
                    text = getString(R.string.stopped, why)
                    textSize = 18f
                    setTextColor(Color.BLACK)
                    setTextIsSelectable(true)
                })
                addView(Button(context).apply {
                    setText(R.string.go_on)
                    textSize = 20f
                    setOnClickListener { start() }
                })
            })
        })
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun start() {
        app.crashes.opening()
        main.postDelayed(app.crashes::opened, 20_000)
        web = WebView(this)
        // The usual way is the graphics chip, whose driver runs inside this app.
        if (app.crashes.bare) web.setLayerType(View.LAYER_TYPE_SOFTWARE, null)
        web.setBackgroundColor(getColor(R.color.background))
        val root = FrameLayout(this)
        root.addView(web, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setContentView(root)

        // Keep clear of the status bar, navigation bar and keyboard.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = !night
            isAppearanceLightNavigationBars = !night
        }

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            textZoom = 100
            useWideViewPort = true // the page sets its own width, larger on e-readers
            loadWithOverviewMode = true
        }
        web.addJavascriptInterface(Bridge(this, app), "QnapNative")
        web.webViewClient = Pages()
        app.engine.onEvent = ::send
        app.saved.listeners.add(saving)
        app.saved.resume()
        val version = Regex("Chrome/(\\d+)").find(web.settings.userAgentString)?.groupValues?.get(1)?.toInt()
        if (version != null && version < OLDEST_WEBVIEW) {
            // The page would stay blank, so say why.
            root.addView(TextView(this).apply {
                text = getString(R.string.webview_too_old, version)
                textSize = 18f
                setTextColor(if (night) Color.WHITE else Color.BLACK)
                val space = (24 * resources.displayMetrics.density).toInt()
                setPadding(space, space, space, space)
            })
        } else {
            // Browsers of e-readers are years old: they get pages made for them.
            val old = version != null && version < NEW_PAGES
            web.loadUrl(if (old) "$ORIGIN/old/index.html" else "$ORIGIN/index.html")
        }

        // Connecting starts the service that owns the notification and lock-screen controls.
        if (!app.crashes.bare) {
            controller = MediaController.Builder(
                this, SessionToken(this, ComponentName(this, PlaybackService::class.java))
            ).buildAsync()
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // The page closes an open panel first; otherwise keep playing in the background.
                web.evaluateJavascript("window.qnapBack ? window.qnapBack() : false") { handled ->
                    if (handled != "true") moveTaskToBack(true)
                }
            }
        })
    }

    override fun onDestroy() {
        app.engine.onEvent = null
        app.saved.listeners.remove(saving)
        controller?.let(MediaController::releaseFuture)
        main.removeCallbacksAndMessages(null)
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    private val saving = object : SavedSongs.Listener {
        override fun onSaved(id: String?) = progress { if (id != null) put("id", id).put("bytes", app.saved.size(id)) }

        override fun onFinished(result: SavedSongs.Result) = progress {
            put(
                "finished",
                JSONObject().put("saved", result.saved).put("failed", result.failed)
                    .put("problem", result.problem).put("stopped", result.stopped)
            )
        }

        private fun progress(fill: JSONObject.() -> Unit) = send(
            JSONObject().put("type", "saved").put("done", app.saved.done).put("total", app.saved.total).apply(fill)
        )
    }

    fun send(event: JSONObject) = runOnUiThread {
        if (!isDestroyed && ::web.isInitialized && web.isAttachedToWindow) web.evaluateJavascript("window.qnapEvent && window.qnapEvent($event)", null)
    }

    private inner class Pages : WebViewClient() {
        // If the page's process dies, rebuild the page; the music keeps playing.
        // Dying again at once means that the device cannot take it: no endless loop.
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            val now = SystemClock.elapsedRealtime()
            val again = now - gone < 30_000
            gone = now
            app.crashes.note(if (detail.didCrash()) "页面崩溃" else "系统内存不够，关掉了页面")
            if (!again) {
                recreate()
                return true
            }
            (view.parent as? ViewGroup)?.apply {
                removeView(view)
                addView(TextView(context).apply {
                    setText(R.string.page_gone)
                    textSize = 20f
                    gravity = Gravity.CENTER
                    setOnClickListener { recreate() }
                }, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            }
            return true
        }

        // Only the packed pages may run here, because they can reach the bridge.
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.url.toString().startsWith("$ORIGIN/")) return false
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (!url.toString().startsWith("$ORIGIN/")) return null
            val path = url.path.orEmpty()
            if (path.startsWith("/local/")) return fromPhone(url)
            return if (path.startsWith("/rest/")) fromNas("$path?${url.encodedQuery}") else fromApp(path)
        }
    }

    private fun fromApp(path: String): WebResourceResponse = try {
        val type = TYPES[path.substringAfterLast('.')] ?: throw IOException("not a page file")
        WebResourceResponse(type, "utf-8", assets.open(path.trimStart('/')))
    } catch (_: IOException) {
        failure(404, "Not Found")
    }

    private fun fromNas(pathAndQuery: String): WebResourceResponse = try {
        val answer = app.network.get(pathAndQuery)
        val type = answer.contentType.orEmpty().substringBefore(';').ifEmpty { "application/octet-stream" }
        val body = (if (answer.responseCode < 400) answer.inputStream else answer.errorStream)
            ?: ByteArrayInputStream(ByteArray(0))
        val headers = answer.getHeaderField("Cache-Control")?.let { mapOf("Cache-Control" to it) }.orEmpty()
        WebResourceResponse(type, "utf-8", answer.responseCode, answer.responseMessage.orEmpty().ifEmpty { "OK" }, headers, body)
    } catch (_: IOException) {
        failure(504, "NAS unreachable")
    }

    // Lists of songs and the parts of files that hold their names.
    private fun fromPhone(url: Uri): WebResourceResponse = try {
        if (url.path == "/local/list") {
            WebResourceResponse("application/json", "utf-8", app.local.list().toString().byteInputStream())
        } else {
            val from = url.getQueryParameter("from")?.toLongOrNull() ?: 0
            val length = url.getQueryParameter("length")?.toLongOrNull() ?: Long.MAX_VALUE
            val part = app.local.open(url.getQueryParameter("id").orEmpty(), from, length) ?: throw IOException("not listed")
            WebResourceResponse("application/octet-stream", null, part)
        }
    } catch (_: Exception) {
        failure(404, "Not Found")
    }

    private fun failure(code: Int, reason: String) =
        WebResourceResponse("text/plain", "utf-8", code, reason, emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private companion object {
        /** When the page's process died the last time. */
        var gone = -60_000L
        /** Reserved by Google for in-app pages; never leaves the phone. */
        const val ORIGIN = "https://appassets.androidplatform.net"
        /** First version that understands everything the page uses. */
        const val NEW_PAGES = 88
        /** What tools/old-web.mjs makes the pages for. */
        const val OLDEST_WEBVIEW = 61
        val TYPES = mapOf(
            "html" to "text/html", "js" to "text/javascript", "css" to "text/css",
            "svg" to "image/svg+xml", "png" to "image/png", "webmanifest" to "application/manifest+json"
        )
    }
}
