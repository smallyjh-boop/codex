package dev.qnapmusic.shell

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback

class MainActivity : ComponentActivity() {
    private lateinit var webView: WebView
    private lateinit var errorPanel: View
    private lateinit var errorMessage: TextView

    private var requestedServer: Uri? = null
    private val appSettings by lazy {
        getSharedPreferences("qnap_music", MODE_PRIVATE)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webview)
        errorPanel = findViewById(R.id.error_panel)
        errorMessage = findViewById(R.id.error_message)
        findViewById<Button>(R.id.retry_button).setOnClickListener {
            showServerInput()
        }

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            userAgentString = "$userAgentString QnapMusicAndroid/0.1"
        }

        webView.setBackgroundColor(0xff111310.toInt())
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val target = request.url
                if (target.scheme == "http" || target.scheme == "https") {
                    return false
                }
                startActivity(Intent(Intent.ACTION_VIEW, target))
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                errorPanel.visibility = View.GONE
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (request.isForMainFrame) {
                    errorMessage.text =
                        "无法连接音乐服务器\n${error.description}\n\n请确认 NAS 地址与网络。"
                    errorPanel.visibility = View.VISIBLE
                }
            }
        }

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        finish()
                    }
                }
            }
        )

        loadServerOrInput()
    }

    private fun loadServerOrInput() {
        val saved = appSettings.getString("server_url", null)
        if (saved.isNullOrBlank()) {
            showServerInput()
        } else {
            requestedServer = Uri.parse(saved)
            loadStartPage()
        }
    }

    private fun showServerInput() {
        val input = EditText(this).apply {
            hint = "https://nas-name.tailnet-name.ts.net"
            setSingleLine(false)
            setText("http://")
            setSelection(text.length)
        }
        AlertDialog.Builder(this)
            .setTitle("连接音乐库")
            .setMessage("输入 QNAP Web 播放器地址。局域网可使用 NAS IP，外出可使用 Tailscale HTTPS 地址。")
            .setView(input)
            .setCancelable(false)
            .setPositiveButton("连接") { _, _ ->
                val value = input.text.toString().trim()
                if (value.startsWith("http://") || value.startsWith("https://")) {
                    requestedServer = Uri.parse(value)
                    appSettings.edit().putString("server_url", value).apply()
                    loadStartPage()
                } else {
                    errorMessage.text = "地址必须以 http:// 或 https:// 开头。"
                    errorPanel.visibility = View.VISIBLE
                    showServerInput()
                }
            }
            .setNegativeButton("取消") { _, _ ->
                errorMessage.text = "尚未配置音乐服务器。"
                errorPanel.visibility = View.VISIBLE
            }
            .show()
    }

    private fun loadStartPage() {
        val server = requestedServer ?: return
        val url = server.toString()
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            errorMessage.text = "服务器地址必须是 HTTP 或 HTTPS。"
            errorPanel.visibility = View.VISIBLE
            return
        }
        errorPanel.visibility = View.GONE
        webView.loadUrl(url)
    }
}
