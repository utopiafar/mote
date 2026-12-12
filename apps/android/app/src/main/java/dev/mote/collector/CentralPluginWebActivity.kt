package dev.mote.collector

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import org.json.JSONObject

/** Controlled in-app WebView host for Central plugin pages and rich Central
 * management surfaces. Locks navigation to the active Central origin, boots
 * via the existing one-time short-lived loginTicket handoff, and clears
 * WebView session storage whenever the owner node or session generation changes. */
class CentralPluginWebActivity : MoteActivity() {
    private lateinit var root: LinearLayout
    private lateinit var progressBar: ProgressBar
    private lateinit var errorSlot: LinearLayout
    private lateinit var webSlot: FrameLayout
    private var webView: WebView? = null
    private var titleText: TextView? = null
    private val task by lazy { UiTask(this) }
    private var targetRoute = ""
    private var targetTitle = ""
    private var boundServer = ""
    private var boundGeneration = -1L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        targetRoute = intent.getStringExtra(EXTRA_ROUTE).orEmpty()
        targetTitle = intent.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { MoteI18n.text("插件页面") }
        if (!CentralPluginPagesSnapshot.isSafeHashRoute(targetRoute)) {
            finish()
            return
        }

        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            MoteUi.backgroundColor(this, NativeColorRole.BACKGROUND)
        }
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = moteDp(56)
            setPadding(moteDp(8), moteDp(4), moteDp(8), moteDp(4))
            MoteUi.backgroundColor(this, NativeColorRole.SURFACE)
        }
        header.addView(MoteComponents.iconButton(this, MoteGlyph.BACK, MoteI18n.text("返回")) { handleBack() })
        titleText = TextView(this).apply {
            text = targetTitle
            MoteUi.type(this, NativeFontRole.SECTION, medium = true)
            MoteUi.textColor(this, NativeColorRole.INK)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
        }.also { header.addView(it, LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = moteDp(4) }) }
        header.addView(MoteComponents.iconButton(this, MoteGlyph.REFRESH, MoteI18n.text("刷新")) { reloadSession() })
        header.addView(MoteComponents.iconButton(this, MoteGlyph.EXTERNAL, MoteI18n.text("在浏览器中打开")) { openExternally() })
        root.addView(header, LinearLayout.LayoutParams(-1, -2))
        root.addView(MoteComponents.divider(this))

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = false
            max = 100
            visibility = View.GONE
        }
        root.addView(progressBar, LinearLayout.LayoutParams(-1, moteDp(3)))

        errorSlot = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(moteDp(16), moteDp(16), moteDp(16), moteDp(16))
            visibility = View.GONE
        }
        root.addView(errorSlot, LinearLayout.LayoutParams(-1, -2))

        webSlot = FrameLayout(this)
        root.addView(webSlot, LinearLayout.LayoutParams(-1, 0, 1f))
        root.moteInsets()
        setContentView(root)

        initWebView()
        loadTarget()
    }

    override fun onResume() {
        super.onResume()
        val current = CentralAccess.resolve(this)
        if (boundGeneration >= 0 && (current.server != boundServer || current.generation != boundGeneration || current.client == null)) {
            clearWebSession()
            finish()
        }
    }

    override fun onDestroy() {
        webView?.let { view ->
            webSlot.removeView(view)
            view.stopLoading()
            view.destroy()
        }
        webView = null
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        handleBack()
    }

    private fun handleBack() {
        val view = webView
        if (view != null && view.canGoBack()) {
            view.goBack()
        } else {
            finish()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun initWebView() {
        val view = WebView(this).apply {
            MoteUi.backgroundColor(this, NativeColorRole.BACKGROUND)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.setSupportMultipleWindows(false)
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(v: WebView?, newProgress: Int) {
                    progressBar.progress = newProgress
                    progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(v: WebView?, request: WebResourceRequest?): Boolean {
                    val targetUrl = request?.url?.toString() ?: return true
                    if (boundServer.isNotBlank() && CentralWebOriginGuard.isAllowedSameOrigin(targetUrl, boundServer)) {
                        return false
                    }
                    val scheme = request.url?.scheme?.lowercase()
                    if (scheme in setOf("http", "https")) {
                        runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                    }
                    return true
                }

                override fun onReceivedError(v: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                    if (request?.isForMainFrame == true) {
                        showError(MoteI18n.text("无法加载中央页面，请检查连接后重试。"))
                    }
                }
            }
        }
        webView = view
        webSlot.removeAllViews()
        webSlot.addView(view, FrameLayout.LayoutParams(-1, -1))
    }

    private fun showError(message: String) {
        errorSlot.removeAllViews()
        errorSlot.visibility = View.VISIBLE
        errorSlot.addView(MoteComponents.banner(this, null, message, actionLabel = MoteI18n.text("重试")) {
            errorSlot.visibility = View.GONE
            loadTarget()
        })
    }

    private fun isDarkMode(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    private fun reloadSession() {
        val view = webView
        if (view != null && !view.url.isNullOrBlank()) {
            errorSlot.visibility = View.GONE
            view.reload()
        } else {
            loadTarget()
        }
    }

    private fun loadTarget() {
        val selected = CentralAccess.resolve(this)
        if (selected.server.isBlank()) {
            showError(MoteI18n.text("尚未连接中央"))
            return
        }
        if (boundServer.isNotBlank() && (boundServer != selected.server || boundGeneration != selected.generation)) {
            clearWebSession()
        }
        boundServer = selected.server
        boundGeneration = selected.generation
        val access = AdvancedWebAccess(selected.server, selected.generation, selected.client != null, Settings(this).read().authExpiresAt)
        val target = AdvancedWebTarget.PluginPage(targetRoute, targetTitle)
        val preSigned = intent.getStringExtra(EXTRA_READY_URL)?.takeIf { it.isNotBlank() && CentralWebOriginGuard.isAllowedSameOrigin(it, selected.server) }
        if (preSigned != null) {
            intent.removeExtra(EXTRA_READY_URL)
            openEmbeddedUrl(preSigned)
            return
        }
        errorSlot.visibility = View.GONE
        progressBar.visibility = View.VISIBLE
        progressBar.progress = 20
        task.start(
            "",
            {},
            {
                AdvancedWebNavigation.prepare(target, access, {
                    val now = CentralAccess.resolve(this)
                    AdvancedWebAccess(now.server, now.generation, now.client != null, Settings(this).read().authExpiresAt)
                }, { !isFinishing && !isDestroyed }) {
                    val body = JSONObject()
                    if (access.expiresAt > 0) body.put("expiresAt", access.expiresAt)
                    requireNotNull(selected.client).post("/api/login/ticket", body)
                }
            },
        ) { result ->
            result.onSuccess { outcome ->
                when (outcome) {
                    is AdvancedWebResult.Ready -> {
                        val current = CentralAccess.resolve(this)
                        val currentAccess = AdvancedWebAccess(current.server, current.generation, current.client != null, Settings(this).read().authExpiresAt)
                        runCatching {
                            outcome.launch({ currentAccess }, { !isFinishing && !isDestroyed }) { url -> openEmbeddedUrl(url) }
                        }.onFailure { showError(it.message ?: MoteI18n.text("登录会话已变更，重新打开中央页面")) }
                    }
                    is AdvancedWebResult.LoginRequired -> showError(MoteI18n.text("请先在连接页重新登录中央"))
                }
            }.onFailure { error ->
                progressBar.visibility = View.GONE
                showError(error.message ?: MoteI18n.text("无法打开中央页面"))
            }
        }
    }

    private fun openEmbeddedUrl(rawUrl: String) {
        val lang = MoteI18n.locale().toLanguageTag()
        val finalUrl = CentralWebOriginGuard.withEmbedParams(rawUrl, isDarkMode(), lang)
        if (!CentralWebOriginGuard.isAllowedSameOrigin(finalUrl, boundServer)) {
            showError(MoteI18n.text("中央地址无效"))
            return
        }
        webView?.loadUrl(finalUrl)
    }

    private fun openExternally() {
        val origin = boundServer.trimEnd('/')
        if (origin.isBlank()) return
        val publicUrl = "$origin/$targetRoute"
        if (CentralWebOriginGuard.isAllowedSameOrigin(publicUrl, boundServer)) {
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(publicUrl))) }
        }
    }

    companion object {
        private const val EXTRA_ROUTE = "route"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_READY_URL = "ready_url"

        fun clearWebSession() {
            runCatching {
                CookieManager.getInstance().removeAllCookies(null)
                CookieManager.getInstance().flush()
                WebStorage.getInstance().deleteAllData()
            }
        }

        fun launch(context: Context, route: String, title: String, readyUrl: String? = null) {
            if (!CentralPluginPagesSnapshot.isSafeHashRoute(route)) return
            val intent = Intent(context, CentralPluginWebActivity::class.java)
                .putExtra(EXTRA_ROUTE, route)
                .putExtra(EXTRA_TITLE, title)
            if (!readyUrl.isNullOrBlank()) intent.putExtra(EXTRA_READY_URL, readyUrl)
            context.startActivity(intent)
        }
    }
}
