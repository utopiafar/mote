package dev.mote.collector

import android.app.Activity
import android.content.Intent
import android.view.HapticFeedbackConstants
import android.webkit.JavascriptInterface
import org.json.JSONObject

/** Pure-JVM helpers for the Android `window.moteNative` bridge payload and
 * bundled offline static asset path validation. */
internal object CentralNativeBridgeContract {
    const val BUNDLED_ASSET_PREFIX = "mote-web"

    /** Match the embed preference read by boot.ts and update the mounted theme
     * without reloading a plugin's form, scroll state or navigation history. */
    fun embedThemeScript(dark: Boolean, theme: NativeThemeSnapshot): String {
        val scheme = if (dark) "dark" else "light"
        val colors = theme.schemes[scheme].orEmpty().filterValues { it.startsWith("#") }
        return """
            (() => {
              const root = document.documentElement;
              if (!root || !['mobile', 'shell'].includes(root.dataset.embed)) return;
              const scheme = '${scheme}';
              try { sessionStorage.setItem('mote.embed.theme', scheme); } catch (_) {}
              if (root.dataset.colorScheme === scheme || root.dataset.uiTheme !== ${JSONObject.quote(theme.identity.id)}) return;
              const colors = ${JSONObject(colors)};
              if (!colors.background) return;
              for (const [key, value] of Object.entries(colors)) root.style.setProperty('--mote-' + key, value);
              root.dataset.colorScheme = scheme;
              root.style.colorScheme = scheme;
              root.style.backgroundColor = colors.background;
              const meta = document.querySelector('meta[name="theme-color"]');
              if (meta) meta.content = colors.background;
            })();
        """.trimIndent()
    }

    fun authJson(baseUrl: String, token: String, serverExpiresAt: Long): String {
        val normalized = baseUrl.trim().trimEnd('/')
        if (normalized.isBlank() || token.isBlank()) return "null"
        return JSONObject().apply {
            put("baseUrl", normalized)
            put("token", token)
            if (serverExpiresAt > 0L) put("serverExpiresAt", serverExpiresAt)
        }.toString()
    }

    fun captureStatusJson(capturing: Boolean, paused: Boolean, pendingUploads: Int, policyRevision: Long): String =
        JSONObject().apply {
            put("capturing", capturing)
            put("paused", paused)
            put("pendingUploads", pendingUploads.coerceAtLeast(0))
            if (policyRevision > 0L) put("policyRevision", policyRevision)
        }.toString()

    /** Resolves a request path against `assets/mote-web/` while rejecting
     * traversal, backslashes, and `/api/` endpoints so API traffic always hits
     * Central rather than static assets. */
    fun bundledAssetPath(rawPath: String?): String? {
        val clean = (rawPath ?: "/").substringBefore('?').substringBefore('#')
        if (clean.startsWith("/api/") || clean == "/api") return null
        if (clean.contains("..") || clean.contains('\\') || clean.contains('\u0000')) return null
        val relative = clean.trimStart('/').ifEmpty { "index.html" }
        return "$BUNDLED_ASSET_PREFIX/$relative"
    }

    fun mimeTypeFor(assetPath: String): String = when (assetPath.substringAfterLast('.', "").lowercase()) {
        "html", "htm" -> "text/html; charset=utf-8"
        "js", "mjs" -> "text/javascript; charset=utf-8"
        "css" -> "text/css; charset=utf-8"
        "json" -> "application/json; charset=utf-8"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "ico" -> "image/x-icon"
        "woff2" -> "font/woff2"
        "woff" -> "font/woff"
        else -> "application/octet-stream"
    }

    /** Wraps Android's method-only `@JavascriptInterface` object into the exact
     * `window.moteNative` shape consumed by `apps/web/src/native-bridge.ts`. */
    const val BOOTSTRAP_JS: String = """
(function(){
  if (window.moteNative && window.moteNative.platform === 'android') return;
  var host = window._moteAndroidBridge;
  if (!host) return;
  window.moteNative = Object.freeze({
    platform: 'android',
    version: '1',
    getAuthConfig: function(){ return JSON.parse(host.getAuthConfig() || 'null'); },
    goBack: function(){ return !!host.goBack(); },
    onThemeChange: function(theme){ host.onThemeChange(String(theme || '')); },
    startRecording: function(){ return !!host.startRecording(); },
    share: function(payload){ return !!host.share(JSON.stringify(payload || {})); },
    haptic: function(style){ host.haptic(String(style || 'light')); },
    captureStatus: function(){ return JSON.parse(host.captureStatus() || 'null'); }
  });
})();
"""
}

internal class CentralNativeBridge(
    private val context: Activity,
    private val onGoBack: () -> Unit,
    private val onThemeChanged: (String) -> Unit,
    private val onStartRecording: () -> Boolean,
) {
    @JavascriptInterface
    fun getAuthConfig(): String {
        val selected = CentralAccess.resolve(context)
        val config = Settings(context).read()
        val token = config.connectionToken()
        if (selected.server.isBlank() || token.isBlank()) return "null"
        return CentralNativeBridgeContract.authJson(selected.server, token, config.authExpiresAt)
    }

    @JavascriptInterface
    fun goBack(): Boolean {
        onGoBack()
        return true
    }

    @JavascriptInterface
    fun onThemeChange(theme: String) {
        if (theme == "light" || theme == "dark") onThemeChanged(theme)
    }

    @JavascriptInterface
    fun startRecording(): Boolean = onStartRecording()

    @JavascriptInterface
    fun share(payloadJson: String): Boolean {
        val obj = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return false
        val title = obj.optString("title").trim()
        val text = obj.optString("text").trim()
        val url = obj.optString("url").trim()
        val body = listOf(text, url).filter(String::isNotBlank).joinToString("\n")
        if (body.isBlank() && title.isBlank()) return false
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            if (title.isNotBlank()) putExtra(Intent.EXTRA_SUBJECT, title)
            putExtra(Intent.EXTRA_TEXT, body.ifBlank { title })
        }
        return runCatching {
            context.startActivity(Intent.createChooser(shareIntent, title.ifBlank { null }).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        }.getOrDefault(false)
    }

    @JavascriptInterface
    fun haptic(style: String) {
        // Use the window's feedback policy, including the user's system setting.
        val effect = when (style) {
            "heavy" -> HapticFeedbackConstants.LONG_PRESS
            "medium" -> HapticFeedbackConstants.VIRTUAL_KEY
            "selection" -> HapticFeedbackConstants.CLOCK_TICK
            else -> HapticFeedbackConstants.KEYBOARD_TAP
        }
        context.runOnUiThread {
            if (!context.isFinishing && !context.isDestroyed) context.window.decorView.performHapticFeedback(effect)
        }
    }

    @JavascriptInterface
    fun captureStatus(): String {
        val config = Settings(context).read()
        val pending = runCatching { SyncQueueStore.get(context).metrics.snapshot().pendingCount }.getOrDefault(0)
        val policy = runCatching { CapturePolicySync.current(context) }.getOrNull()
        val anyEnabled = config.screenCollectionEnabled || config.notificationCollectionEnabled || config.mediaCollectionEnabled || config.deviceEventCollectionEnabled
        return CentralNativeBridgeContract.captureStatusJson(
            capturing = anyEnabled && !config.syncPaused,
            paused = config.syncPaused,
            pendingUploads = pending,
            policyRevision = policy?.revision ?: 0L,
        )
    }
}
