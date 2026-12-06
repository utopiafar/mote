package dev.mote.collector

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import dev.mote.collector.plugins.CapturePlugin
import java.util.concurrent.Executors

/** Shared projection consent policy & API 34+ MediaProjectionConfig builder. */
internal object ProjectionConsent {
    fun canRequestWithoutAccessibility(config: CollectorConfig): Boolean =
        config.projectionAllowStandaloneFullDisplay ||
            !AppCollectionRules.parse(config.appCollectionRules).requiresWindowIdentity(
                PrivacyRules.exclusions(config.excludedPackages),
                ScopeMode.from(config.screenScopeMode),
                AppScopePolicy.parsePackages(config.screenWhitelistPackages)
            )

    fun createIntent(manager: MediaProjectionManager, standalone: Boolean): Intent =
        if (Build.VERSION.SDK_INT >= 34) {
            manager.createScreenCaptureIntent(
                if (standalone) MediaProjectionConfig.createConfigForUserChoice()
                else MediaProjectionConfig.createConfigForDefaultDisplay()
            )
        } else {
            manager.createScreenCaptureIntent()
        }
}

/**
 * Lightweight 1-Tap transparent Activity launched from the interruption notification to request a
 * fresh API 34+ MediaProjection session without forcing the user through full app navigation.
 */
class ProjectionResumeActivity : Activity() {
    private val worker = Executors.newSingleThreadExecutor()
    private var requestedStamp: String? = null
    private var launched = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) {
            requestedStamp = savedInstanceState.getString(STATE_STAMP)
            launched = savedInstanceState.getBoolean(STATE_LAUNCHED, false)
            if (launched) {
                // Only wait for an outstanding consent result when its stamp is still active;
                // if process death occurred after onActivityResult cleared the stamp, finish cleanly.
                if (requestedStamp == null) finish()
                return
            }
        }
        if (CapturePlugin.controllers()?.active != true) {
            finish()
            return
        }
        val app = applicationContext
        worker.execute {
            val loaded = runCatching {
                val settings = Settings(app)
                settings to settings.read()
            }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                val pair = loaded.getOrNull()
                if (pair == null) {
                    finish()
                    return@runOnUiThread
                }
                val (_, config) = pair
                if (!config.screenCollectionEnabled || config.effectiveMode() != "projection") {
                    Toast.makeText(this, MoteI18n.text("先启用屏幕采集并保存投屏"), Toast.LENGTH_SHORT).show()
                    finish()
                    return@runOnUiThread
                }
                if (ProjectionService.running) {
                    Toast.makeText(this, MoteI18n.text("投屏会话正在运行"), Toast.LENGTH_SHORT).show()
                    finish()
                    return@runOnUiThread
                }
                val standalone = !CaptureAccessibilityService.connected
                if (standalone && !ProjectionConsent.canRequestWithoutAccessibility(config)) {
                    Toast.makeText(this, MoteI18n.text("分级采集须可靠识别窗口，先启用无障碍服务"), Toast.LENGTH_LONG).show()
                    startActivity(
                        Intent(this, MainActivity::class.java)
                            .putExtra("captureAction", CaptureOverview.Action.PERMISSIONS.name)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    )
                    finish()
                    return@runOnUiThread
                }
                val manager = getSystemService(MediaProjectionManager::class.java)
                val consentIntent = ProjectionConsent.createIntent(manager, standalone = standalone)
                requestedStamp = config.captureStamp()
                launched = true
                @Suppress("DEPRECATION")
                startActivityForResult(consentIntent, REQUEST_PROJECTION)
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(STATE_STAMP, requestedStamp)
        outState.putBoolean(STATE_LAUNCHED, launched)
    }

    @Deprecated("Platform consent result API retained for minimal transparent Activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_PROJECTION) {
            finish()
            return
        }
        val stamp = requestedStamp
        requestedStamp = null
        launched = false
        val app = applicationContext
        if (resultCode != RESULT_OK || data == null || stamp == null) {
            worker.execute {
                runCatching {
                    val settings = Settings(app)
                    val msg = MoteI18n.text("你未授予投屏权限，未开始截图") + if (settings.enabled) MoteI18n.text("；媒体采集继续运行") else ""
                    settings.status(if (settings.enabled) "capturing" else "permission_required", msg)
                }
                runOnUiThread { finish() }
            }
            return
        }
        val startProjection = {
            app.startForegroundService(
                Intent(app, ProjectionService::class.java)
                    .putExtra("result", resultCode)
                    .putExtra("consent", data)
                    .putExtra("configurationStamp", stamp)
            )
            Operations.record(app, OperationKind.CAPTURE_STARTED)
        }
        worker.execute {
            val started = runCatching {
                val settings = Settings(app)
                if (settings.enabled) {
                    ConnectionGuard.sync {
                        val c = settings.read()
                        if (stamp == c.captureStamp() && c.screenCollectionEnabled && c.effectiveMode() == "projection" && !ProjectionService.running) {
                            startProjection()
                            true
                        } else false
                    } == true
                } else {
                    ConnectionGuard.startCapture(app, stamp, startProjection)
                }
            }.getOrDefault(false)
            if (!started) {
                runCatching {
                    val settings = Settings(app)
                    settings.status(
                        if (settings.enabled) "capturing" else "permission_required",
                        MoteI18n.text("节点或采集配置已变化，本次授权已丢弃；重新点击开始")
                    )
                }
            }
            runOnUiThread { finish() }
        }
    }

    override fun onDestroy() {
        worker.shutdown()
        super.onDestroy()
    }

    companion object {
        private const val REQUEST_PROJECTION = 101
        private const val STATE_STAMP = "projection_stamp"
        private const val STATE_LAUNCHED = "projection_launched"
    }
}
