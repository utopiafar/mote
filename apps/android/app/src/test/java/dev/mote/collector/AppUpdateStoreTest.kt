package dev.mote.collector

import android.content.Context
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.Spinner
import android.widget.TextView
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.io.File
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(application = android.app.Application::class, sdk = [35])
@LooperMode(LooperMode.Mode.PAUSED)
class AppUpdateStoreTest {
    private lateinit var app: Context

    @Before fun setUp() {
        app = RuntimeEnvironment.getApplication()
        MoteI18n.initialize(app)
        if (runCatching { NativeUiPacks.registry.theme() }.isFailure) NativeUiPacks.initialize(app)
        AppUpdateStore(app).apply {
            prefs.edit().clear().commit()
            directory.listFiles()?.forEach { it.delete() }
        }
    }

    @Test fun configNormalizesChannelPerProfileAndSaveClearsCandidateOnlyOnSourceChange() {
        val store = AppUpdateStore(app)
        store.prefs.edit().putString("channel", "stable").commit()
        assertEquals("dev", store.config(RuntimeProfile.DEV, "0.0.92-dev.48").channel)
        assertEquals("stable", store.config(RuntimeProfile.PROD, "0.0.92").channel)
        store.prefs.edit().putString("channel", "dev").commit()
        assertEquals("stable", store.config(RuntimeProfile.PROD, "0.0.92").channel)
        assertEquals("preview", store.config(RuntimeProfile.PROD, "0.1.0-beta.1").channel)

        store.save(UpdateConfig("utopiafar/mote", "stable", wifiOnly = true), RuntimeProfile.PROD)
        val asset = AppReleaseAsset(
            name = "mote-android-arm64-0.0.93.apk",
            url = "https://github.com/utopiafar/mote/releases/download/android-v0.0.93/mote-android-arm64-0.0.93.apk",
            size = 1024L,
            sha256 = "a".repeat(64),
            packageName = app.packageName,
            versionCode = 0L,
            versionName = "0.0.93",
        )
        val release = AppRelease(
            version = "0.0.93",
            channel = "stable",
            repository = "utopiafar/mote",
            tag = "android-v0.0.93",
            notesUrl = "https://github.com/utopiafar/mote/releases/tag/android-v0.0.93",
            assets = listOf(asset),
        )
        store.beginOperation("op-1", "update")
        store.publish(release, asset, "op-1")
        assertNotNull(store.candidate(RuntimeProfile.PROD))

        // Toggling wifiOnly keeps the published candidate intact.
        store.save(UpdateConfig("utopiafar/mote", "stable", wifiOnly = false), RuntimeProfile.PROD)
        assertNotNull(store.candidate(RuntimeProfile.PROD))
        assertEquals("0.0.93", store.prefs.getString("availableVersion", ""))

        // Switching channel clears the stale candidate so old channel assets cannot be downloaded.
        store.save(UpdateConfig("utopiafar/mote", "preview", wifiOnly = false), RuntimeProfile.PROD)
        assertNull(store.candidate(RuntimeProfile.PROD))
        assertEquals("", store.prefs.getString("availableVersion", ""))
    }

    @Test fun publishPreservesResumablePartAndCleansStaleArtifacts() {
        val store = AppUpdateStore(app)
        val profile = RuntimeProfile.DEV
        val staleApk = File(store.directory, "b".repeat(64) + ".apk").apply { writeText("old apk") }
        val stalePart = File(store.directory, "c".repeat(64) + ".part").apply { writeText("old part") }
        val nextRun = maxOf(49L, store.installedVersionCode() - AppReleaseVerifier.DEV_VERSION_CODE_BASE + 1L)
        val nextCode = AppReleaseVerifier.DEV_VERSION_CODE_BASE + nextRun
        val asset = AppReleaseAsset(
            name = "mote-android-dev-arm64-0.0.92-build.$nextRun.apk",
            url = "https://github.com/utopiafar/mote/releases/download/android-dev-$nextRun-abcdef012345/mote-android-dev-arm64-0.0.92-build.$nextRun.apk",
            size = 1024L,
            sha256 = "a".repeat(64),
            packageName = app.packageName,
            versionCode = nextCode,
            versionName = "0.0.92-dev.$nextRun",
        )
        val keepPart = store.part(asset).apply { writeBytes(ByteArray(300)) }
        val release = AppRelease(
            version = "0.0.92-dev.$nextRun",
            channel = "dev",
            repository = "utopiafar/mote",
            tag = "android-dev-$nextRun-abcdef012345",
            notesUrl = "https://github.com/utopiafar/mote/releases/tag/android-dev-$nextRun-abcdef012345",
            assets = listOf(asset),
        )
        store.beginOperation("op-dev", "update")
        store.publish(release, asset, "op-dev")

        assertFalse(staleApk.exists())
        assertFalse(stalePart.exists())
        assertTrue(keepPart.exists())
        assertEquals(300L, store.prefs.getLong("bytes", -1L))
        assertEquals(release to asset, store.candidate(profile))
        assertTrue(store.hasNewerCandidate())

        store.cleanupInstalledPackages()
        assertFalse(keepPart.exists())
        assertNull(store.candidate(profile))
    }

    @Test fun hasNewerCandidateHandlesProdSemverBeforeDownloadAndCodeAfterVerification() {
        val store = AppUpdateStore(app)
        store.prefs.edit().putString("availableVersion", "99.0.0").putLong("availableCode", 0L).commit()
        assertTrue(store.hasNewerCandidate())

        store.prefs.edit().putString("availableVersion", "0.0.1").putLong("availableCode", 0L).commit()
        assertFalse(store.hasNewerCandidate())

        store.recordVerifiedVersionCode(store.installedVersionCode() + 1)
        assertTrue(store.hasNewerCandidate())
    }

    @Test fun updatesActivityUsesNativeUpdaterForCurrentProfileWithoutBrowserRedirect() {
        val checkLabel = MoteI18n.text("检查更新")
        val devLabel = MoteI18n.text("开发版")
        val devChannelLabel = MoteI18n.text("更新渠道：开发版")
        val controller = Robolectric.buildActivity(AppUpdatesActivity::class.java).setup()
        val activity = controller.get()
        val deadline = System.nanoTime() + 5_000_000_000L
        while (System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            val buttons = views(activity.window.decorView).filterIsInstance<Button>().map { it.text.toString() }
            if (checkLabel in buttons) break
            Thread.sleep(20)
        }
        val allViews = views(activity.window.decorView)
        val texts = allViews.filterIsInstance<TextView>().map { it.text.toString() }
        val visibleButtons = allViews.filterIsInstance<Button>().filter { it.visibility == View.VISIBLE }.map { it.text.toString() }
        assertTrue("Expected native $checkLabel button, got $visibleButtons", checkLabel in visibleButtons)
        assertFalse("Must not show legacy DEV browser button", "打开构建页面" in texts || "Open builds page" in texts)
        if (RuntimeProfile.current == RuntimeProfile.DEV) {
            assertTrue("Expected DEV channel summary", texts.any { it.contains(devLabel) })
            assertTrue("Expected fixed DEV channel label in settings", texts.any { it == devChannelLabel })
            assertTrue("DEV build must not offer Prod channel spinner", allViews.filterIsInstance<Spinner>().isEmpty())
        } else {
            assertEquals("Non-DEV build should offer Prod channel spinner", 1, allViews.filterIsInstance<Spinner>().size)
        }
        controller.pause().stop().destroy()
    }

    private fun views(root: View): List<View> =
        listOf(root) + if (root is ViewGroup) (0 until root.childCount).flatMap { views(root.getChildAt(it)) } else emptyList()
}
