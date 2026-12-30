package dev.mote.collector

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Rect
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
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
    private var headerView: LinearLayout? = null
    private var titleText: TextView? = null
    private val task by lazy { UiTask(this) }
    private var targetRoute = ""
    private var targetTitle = ""
    private var embedMode = "mobile"
    private var boundServer = ""
    private var boundGeneration = -1L
    private var lastLoadedUrl = ""

    private fun hasBundledWebAssets(): Boolean = runCatching {
        assets.open("${CentralNativeBridgeContract.BUNDLED_ASSET_PREFIX}/index.html").close()
        true
    }.getOrDefault(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        registerGestureBack(::handleBack)
        targetRoute = intent.getStringExtra(EXTRA_ROUTE).orEmpty()
        targetTitle = intent.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { MoteI18n.text("插件页面") }
        embedMode = if (intent.getStringExtra(EXTRA_EMBED_MODE) == "shell") "shell" else "mobile"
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
        headerView = header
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
        if (embedMode != "shell") {
            root.addView(header, LinearLayout.LayoutParams(-1, -2))
            root.addView(MoteComponents.divider(this))
        }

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
        setContentView(PluginViewport(this, root))

        initWebView()
        if (!restoreWebSession(savedInstanceState)) {
            loadTarget()
        }
    }

    private fun restoreWebSession(savedInstanceState: Bundle?): Boolean {
        val webBundle = savedInstanceState?.getBundle(STATE_WEB_VIEW) ?: return false
        val savedServer = savedInstanceState.getString(STATE_BOUND_SERVER).orEmpty()
        val savedGen = savedInstanceState.getLong(STATE_BOUND_GENERATION, -1L)
        if (savedServer.isBlank() || savedGen < 0L) return false
        val current = CentralAccess.resolve(this)
        if (current.server != savedServer || current.generation != savedGen) return false
        boundServer = savedServer
        boundGeneration = savedGen
        val restored = webView?.restoreState(webBundle)
        val savedUrl = savedInstanceState.getString(STATE_CURRENT_URL).orEmpty()
        if (restored != null) {
            val restoredUrl = webView?.url.orEmpty()
            if (restoredUrl.isNotBlank() && !CentralWebOriginGuard.isAllowedSameOrigin(restoredUrl, boundServer)) {
                webView?.stopLoading()
                webView?.loadUrl("about:blank")
                webView?.clearHistory()
                clearWebSession()
                return false
            }
            if (restoredUrl.isNotBlank()) {
                lastLoadedUrl = restoredUrl
            } else if (savedUrl.isNotBlank() && CentralWebOriginGuard.isAllowedSameOrigin(savedUrl, boundServer)) {
                lastLoadedUrl = savedUrl
            }
            return true
        }
        if (savedUrl.isNotBlank() && CentralWebOriginGuard.isAllowedSameOrigin(savedUrl, boundServer)) {
            lastLoadedUrl = savedUrl
            webView?.loadUrl(savedUrl)
            return true
        }
        return false
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView?.let { view ->
            val webBundle = Bundle()
            view.saveState(webBundle)
            outState.putBundle(STATE_WEB_VIEW, webBundle)
            val currentUrl = view.url?.takeIf { it.isNotBlank() } ?: lastLoadedUrl
            if (currentUrl.isNotBlank()) outState.putString(STATE_CURRENT_URL, currentUrl)
        }
        if (boundServer.isNotBlank()) outState.putString(STATE_BOUND_SERVER, boundServer)
        if (boundGeneration >= 0L) outState.putLong(STATE_BOUND_GENERATION, boundGeneration)
        super.onSaveInstanceState(outState)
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

    @android.annotation.SuppressLint("GestureBackNavigation") // API 29–32 fallback for registerGestureBack.
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        handleBack()
    }

    private fun handleBack() {
        val view = webView
        if (view == null) {
            finish()
            return
        }
        view.evaluateJavascript("window.__moteHandleBack ? !!window.__moteHandleBack() : false") { result ->
            if (view !== webView || isFinishing || isDestroyed || result?.trim() == "true") return@evaluateJavascript
            if (view.canGoBack()) {
                view.goBack()
            } else {
                finish()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun initWebView() {
        val bridge = CentralNativeBridge(
            context = this,
            onGoBack = { runOnUiThread { finish() } },
            onThemeChanged = { _ -> /* System UI follows MoteActivity theme configuration. */ },
            onStartRecording = {
                runCatching {
                    startActivity(Intent(this, RecordEditorActivity::class.java))
                    true
                }.getOrDefault(false)
            },
        )
        val view = WebView(this).apply {
            MoteUi.backgroundColor(this, NativeColorRole.BACKGROUND)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.setSupportMultipleWindows(false)
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            addJavascriptInterface(bridge, "_moteAndroidBridge")
            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(v: WebView?, newProgress: Int) {
                    progressBar.progress = newProgress
                    progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(v: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                    val uri = request?.url ?: return null
                    if (boundServer.isBlank() || !CentralWebOriginGuard.isAllowedSameOrigin(uri.toString(), boundServer)) {
                        return null
                    }
                    if (uri.path == "/api" || uri.path?.startsWith("/api/") == true) return null
                    if (!request.method.equals("GET", ignoreCase = true)) return null
                    val assetPath = CentralNativeBridgeContract.bundledAssetPath(uri.path) ?: return null
                    return runCatching {
                        val stream = assets.open(assetPath)
                        val mime = CentralNativeBridgeContract.mimeTypeFor(assetPath)
                        val baseMime = mime.substringBefore(';').trim()
                        val encoding = if (mime.contains("charset=")) "utf-8" else null
                        WebResourceResponse(baseMime, encoding, stream)
                    }.getOrNull()
                }

                override fun onPageStarted(v: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                    super.onPageStarted(v, url, favicon)
                    v?.evaluateJavascript(CentralNativeBridgeContract.BOOTSTRAP_JS, null)
                }

                override fun onPageCommitVisible(v: WebView?, url: String?) {
                    super.onPageCommitVisible(v, url)
                    v?.evaluateJavascript(CentralNativeBridgeContract.BOOTSTRAP_JS, null)
                }

                override fun onPageFinished(v: WebView?, url: String?) {
                    super.onPageFinished(v, url)
                    // A theme switch can race the initial load or a history navigation.
                    if (v != null && v === webView) syncEmbedTheme(v)
                }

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

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        webView?.let(::syncEmbedTheme)
    }

    internal override fun onAdaptiveWindowChanged(state: AdaptiveWindowState) {
        super.onAdaptiveWindowChanged(state)
        headerView?.let {
            it.minimumHeight = moteDp(56)
            it.setPadding(moteDp(8), moteDp(4), moteDp(8), moteDp(4))
        }
        if (::root.isInitialized) root.requestLayout()
    }

    private fun syncEmbedTheme(view: WebView) {
        val url = view.url ?: return
        if (boundServer.isBlank() || !CentralWebOriginGuard.isAllowedSameOrigin(url, boundServer)) return
        view.evaluateJavascript(CentralNativeBridgeContract.embedThemeScript(isDarkMode(), NativeUiPacks.registry.theme()), null)
    }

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
        val token = Settings(this).read().connectionToken()
        if (hasBundledWebAssets() && token.isNotBlank()) {
            val theme = if (isDarkMode()) "dark" else "light"
            val lang = if (MoteI18n.locale().toLanguageTag().startsWith("en", ignoreCase = true)) "en" else "zh-CN"
            val bundledEntry = "${selected.server.trimEnd('/')}/?embed=$embedMode&theme=$theme&lang=$lang$targetRoute"
            if (CentralWebOriginGuard.isAllowedSameOrigin(bundledEntry, boundServer)) {
                errorSlot.visibility = View.GONE
                lastLoadedUrl = bundledEntry
                webView?.loadUrl(bundledEntry)
                return
            }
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
        val finalUrl = CentralWebOriginGuard.withEmbedParams(rawUrl, isDarkMode(), lang, embedMode)
        if (!CentralWebOriginGuard.isAllowedSameOrigin(finalUrl, boundServer)) {
            showError(MoteI18n.text("中央地址无效"))
            return
        }
        lastLoadedUrl = finalUrl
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
        private const val EXTRA_EMBED_MODE = "embed_mode"
        private const val STATE_WEB_VIEW = "webViewState"
        private const val STATE_CURRENT_URL = "webCurrentUrl"
        private const val STATE_BOUND_SERVER = "webBoundServer"
        private const val STATE_BOUND_GENERATION = "webBoundGeneration"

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
                .putExtra(EXTRA_EMBED_MODE, "mobile")
            if (!readyUrl.isNullOrBlank()) intent.putExtra(EXTRA_READY_URL, readyUrl)
            context.startActivity(intent)
        }

        fun launchShell(context: Context, route: String = "#/chat", title: String = MoteI18n.text("中央工作台")) {
            val safeRoute = if (CentralPluginPagesSnapshot.isSafeHashRoute(route)) route else "#/chat"
            val intent = Intent(context, CentralPluginWebActivity::class.java)
                .putExtra(EXTRA_ROUTE, safeRoute)
                .putExtra(EXTRA_TITLE, title)
                .putExtra(EXTRA_EMBED_MODE, "shell")
            context.startActivity(intent)
        }
    }
}

/** Keep the header and the live browser together in one unobstructed window pane. */
private class PluginViewport(private val owner: MoteActivity, private val content: View) : FrameLayout(owner) {
    private val pane = Rect()
    private val location = IntArray(2)

    init {
        addView(content)
        moteInsets()
    }

    private fun resolvePane(width: Int, height: Int) {
        // moteInsets already accounts for system bars, cutouts and the visible IME.
        pane.set(paddingLeft, paddingTop, width - paddingRight, height - paddingBottom)
        val state = owner.currentAdaptiveWindowState()
        val hinge = state.separatingHinge ?: return
        getLocationInWindow(location)
        val gap = state.dpToPx(AdaptiveWindowState.HINGE_BREATHING_DP)
        if (hinge.orientation == HingeOrientation.VERTICAL) {
            val left = hinge.bounds.left - location[0]
            val right = hinge.bounds.right - location[0]
            if (right <= pane.left || left >= pane.right) return
            if (left - pane.left >= pane.right - right) pane.right = left - gap
            else pane.left = right + gap
        } else {
            val top = hinge.bounds.top - location[1]
            val bottom = hinge.bounds.bottom - location[1]
            if (bottom <= pane.top || top >= pane.bottom) return
            // Prefer a usable upper screen so raising the keyboard doesn't move the page.
            val above = top - gap - pane.top
            if (above >= state.dpToPx(240) || above >= pane.bottom - bottom - gap) pane.bottom = top - gap
            else pane.top = bottom + gap
        }
    }

    private fun measurePane() {
        content.measure(
            MeasureSpec.makeMeasureSpec(pane.width().coerceAtLeast(0), MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(pane.height().coerceAtLeast(0), MeasureSpec.EXACTLY),
        )
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = getDefaultSize(suggestedMinimumWidth, widthMeasureSpec)
        val height = getDefaultSize(suggestedMinimumHeight, heightMeasureSpec)
        resolvePane(width, height)
        measurePane()
        setMeasuredDimension(width, height)
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        // The origin in window coordinates can change between measure and layout.
        resolvePane(right - left, bottom - top)
        if (content.measuredWidth != pane.width() || content.measuredHeight != pane.height()) measurePane()
        content.layout(pane.left, pane.top, pane.left + content.measuredWidth, pane.top + content.measuredHeight)
    }
}
