package dev.mote.collector

import android.Manifest
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.WorkManager
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.time.Instant
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class ConnectionInstrumentedTest {
    private fun currentNodePrefix(server: String = "") = MoteI18n.text("当前节点：{0}\n设备 ID：{1}\n已有设备由中央生成绑定此设备 ID 的邀请；设备身份不会重置。", server, "").substringBefore('\n')
    private fun previewPrefix(server: String = "") = MoteI18n.text("将连接：{0}\n有效至：{1}\n确认后连接", server, "").substringBefore('\n')
    @Test fun connectionPageRefreshesSavedNodeAndSecondScanReplacesFirstPreview() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val preferences = context.getSharedPreferences("mote", 0); val original = preferences.all.toMap()
        require(!Settings(context).enabled)
        fun invitation(server: String) = JSONObject().put("format", "mote.connection").put("version", 1).put("serverUrl", server)
            .put("code", "A".repeat(43)).put("expiresAt", Instant.ofEpochMilli(System.currentTimeMillis() + 600_000).toString()).toString()
        try {
            ActivityScenario.launch(ConnectionActivity::class.java).awaitUiText(currentNodePrefix()).use { scenario ->
                scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
                Settings(context).saveConnection("https://generated-new.invalid", "synthetic-owner-token-no-network-123456789", "合成设备", false)
                scenario.resumeGeneratedTask()
                scenario.awaitUiText(currentNodePrefix("https://generated-new.invalid"))
                for (server in listOf("https://first.generated.invalid", "https://second.generated.invalid")) {
                    scenario.onActivity { activity ->
                        ConnectionActivity::class.java.getDeclaredMethod("armPicker", Int::class.javaPrimitiveType).apply { isAccessible = true }.invoke(activity, 1)
                        ConnectionActivity::class.java.getDeclaredMethod("onActivityResult", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType, Intent::class.java)
                            .apply { isAccessible = true }.invoke(activity, 1, android.app.Activity.RESULT_OK, Intent().putExtra("invitation", invitation(server)))
                    }
                    scenario.awaitUiText(previewPrefix(server))
                    assertEquals("https://generated-new.invalid", Settings(context).read().server)
                }
                scenario.onActivity { activity ->
                    ConnectionActivity::class.java.getDeclaredMethod("armPicker", Int::class.javaPrimitiveType).apply { isAccessible = true }.invoke(activity, 1)
                    ConnectionActivity::class.java.getDeclaredMethod("onActivityResult", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType, Intent::class.java)
                        .apply { isAccessible = true }.invoke(activity, 1, android.app.Activity.RESULT_OK, Intent().putExtra("invitation", "invalid generated invitation"))
                }
                scenario.awaitUiText(ConnectionActivity.message("invitation"))
                scenario.onActivity { activity ->
                    fun hasPreview(v: android.view.View): Boolean = (v is android.widget.TextView && v.text.startsWith(previewPrefix())) ||
                        (v is android.view.ViewGroup && (0 until v.childCount).any { hasPreview(v.getChildAt(it)) })
                    assertFalse(hasPreview(activity.window.decorView))
                }
            }
        } finally {
            val editor = preferences.edit().clear()
            original.forEach { (key, value) -> when (value) { is String -> editor.putString(key, value); is Boolean -> editor.putBoolean(key, value); is Int -> editor.putInt(key, value); is Long -> editor.putLong(key, value); is Float -> editor.putFloat(key, value) } }; editor.commit()
        }
    }
    @Test fun pairingReturnThenManualServerEditClearsPreviousCredential() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val preferences = context.getSharedPreferences("mote", 0); val original = preferences.all.toMap()
        require(!Settings(context).enabled)
        try {
            ActivityScenario.launch(MainActivity::class.java).awaitMainUi().use { scenario ->
                scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
                Settings(context).saveConnection("https://generated-new.invalid", "synthetic-owner-token-no-network-123456789", "合成设备", false)
                scenario.resumeGeneratedTask()
                scenario.onActivity { activity ->
                    fun views(v: android.view.View): List<android.view.View> = listOf(v) + if (v is android.view.ViewGroup) (0 until v.childCount).flatMap { views(v.getChildAt(it)) } else emptyList()
                    views(activity.window.decorView).filterIsInstance<android.widget.TextView>().single { it.isShown && it.isClickable && it.text.toString() == MoteI18n.text("设置") }.performClick()
                    views(activity.window.decorView).single { it.isShown && it.tag == "menu:${MoteI18n.text("连接与同步")}" }.performClick()
                }
                scenario.awaitUiText("https://generated-new.invalid")
                scenario.onActivity { activity ->
                    fun disclosure(v: android.view.View): android.view.View? = if(v.tag=="connection-settings-toggle") v else if(v is android.view.ViewGroup) (0 until v.childCount).firstNotNullOfOrNull { disclosure(v.getChildAt(it)) } else null
                    requireNotNull(disclosure(activity.window.decorView)).performClick()
                    val fields = mutableListOf<android.widget.EditText>()
                    fun walk(v: android.view.View) { if (v is android.widget.EditText) fields += v; if (v is android.view.ViewGroup) repeat(v.childCount) { walk(v.getChildAt(it)) } }
                    walk(activity.window.decorView)
                    val server = fields.single { it.hint?.toString() == "https://mote.example.com" }
                    val token = fields.single { it.hint?.toString() == MoteI18n.text("建议通过邀请获取本设备凭据") }
                    assertTrue(token.text.isEmpty()); assertEquals(android.view.View.GONE, token.visibility)
                    server.setText("https://another-generated.invalid"); assertTrue(token.isShown); assertTrue(token.text.isEmpty())
                    token.setText("generated-draft-token-12345678901234567890")
                    server.setText("https://third-generated.invalid"); assertTrue(token.text.isEmpty())
                    assertEquals("https://generated-new.invalid", Settings(context).read().server)
                }
            }
        } finally {
            val editor = preferences.edit().clear()
            original.forEach { (key, value) -> when (value) { is String -> editor.putString(key, value); is Boolean -> editor.putBoolean(key, value); is Int -> editor.putInt(key, value); is Long -> editor.putLong(key, value); is Float -> editor.putFloat(key, value) } }; editor.commit()
        }
    }
    @Test fun externalInvitationOpensReviewOnlyAndDoesNotRequestCamera() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val before = Settings(context).read(); val camera = context.checkSelfPermission(Manifest.permission.CAMERA)
        val raw = JSONObject().put("format", "mote.connection").put("version", 1).put("serverUrl", "https://generated.invalid")
            .put("code", "A".repeat(43)).put("expiresAt", Instant.ofEpochMilli(System.currentTimeMillis() + 600_000).toString())
        val uri = "mote://connect?data=" + Base64.getUrlEncoder().withoutPadding().encodeToString(raw.toString().toByteArray())
        ActivityScenario.launch<ConnectionActivity>(Intent(context, ConnectionActivity::class.java).setData(Uri.parse(uri))).awaitUiText(MoteI18n.text("确认连接此节点")).use { scenario ->
            scenario.onActivity { activity ->
                val labels = mutableListOf<String>()
                fun walk(v: android.view.View) { if (v is android.widget.TextView) labels += v.text.toString(); if (v is android.view.ViewGroup) repeat(v.childCount) { walk(v.getChildAt(it)) } }
                walk(activity.window.decorView); assertTrue(labels.contains(MoteI18n.text("确认连接此节点"))); assertTrue(labels.contains(MoteI18n.text("扫描连接二维码")))
                assertTrue(activity.window.attributes.flags and android.view.WindowManager.LayoutParams.FLAG_SECURE != 0)
            }
        }
        assertEquals(before, Settings(context).read()); assertEquals(camera, context.checkSelfPermission(Manifest.permission.CAMERA))
    }
    @Test fun activeSyncBlocksConnectionMutationWithoutWaitingForNetwork() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val held = CountDownLatch(1); val release = CountDownLatch(1); val done = CountDownLatch(1)
        Thread { try { ConnectionGuard.sync { held.countDown(); release.await(10, TimeUnit.SECONDS) } } finally { done.countDown() } }.start()
        try { assertTrue(held.await(5, TimeUnit.SECONDS)); assertEquals("busy", assertThrows(ConnectionFailure::class.java) { ConnectionGuard.change(context, Settings(context).read().server) { error("Must not run") } }.category) }
        finally { release.countDown(); assertTrue(done.await(5, TimeUnit.SECONDS)) }
    }
    @Test fun pendingCaptureConsentCannotStartDuringConnectionChangeOrAfterConfigChange() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val settings = Settings(context); require(!settings.enabled)
        val stamp = ConnectionGuard.configurationStamp(context)
        val held = CountDownLatch(1); val release = CountDownLatch(1); val done = CountDownLatch(1)
        Thread { try { ConnectionGuard.change(context, settings.read().server) { held.countDown(); release.await(10, TimeUnit.SECONDS) } } finally { done.countDown() } }.start()
        try {
            assertTrue(held.await(5, TimeUnit.SECONDS))
            assertFalse(ConnectionGuard.startCapture(context, stamp) { error("No capture may start") }); assertFalse(settings.enabled)
        } finally { release.countDown(); assertTrue(done.await(5, TimeUnit.SECONDS)) }
        assertFalse(ConnectionGuard.startCapture(context, "stale-config") { error("No stale consent may start") })
        assertFalse(settings.enabled)
    }
    @Test fun ownerHandshakeRejectsRetiredCollectorAndMcpBeforeSavingCredentials() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        require(context.packageName == "dev.mote.collector.dev" && android.os.Build.FINGERPRINT.startsWith("google/sdk_gphone64_arm64/emu64a:"))
        val settings = Settings(context)
        require(!settings.enabled && context.queue().depth() == 0 && QuickNotes.draft(context).read().text.isEmpty())
        val pending = File(context.noBackupFilesDir, "connection-pending.enc"); require(!pending.exists())
        val previous = listOf("mote", "connection").associateWith { context.getSharedPreferences(it, 0).all.toMap() }
        val listener = ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))
        val node = "http://127.0.0.1:${listener.localPort}"
        val requests = CopyOnWriteArrayList<String>()
        val scope = java.util.concurrent.atomic.AtomicReference("owner")
        val token = "generated-owner-handshake-token-12345678901234567890"
        val worker = Thread {
            while (!listener.isClosed) {
                val socket = try { listener.accept() } catch (_: java.io.IOException) { break }
                socket.use {
                    it.soTimeout = 10_000
                    val reader = it.getInputStream().bufferedReader(); val request = reader.readLine() ?: return@use
                    val path = request.split(' ')[1]; var length = 0
                    while (true) {
                        val line = reader.readLine() ?: break; if (line.isEmpty()) break
                        if (line.startsWith("Content-Length:", ignoreCase = true)) length = line.substringAfter(':').trim().toInt()
                    }
                    repeat(length) { reader.read() }; requests += path
                    val response = if (path == "/api/connections/redeem") JSONObject().put("serverUrl", node).put("scope", scope.get()).put("token", token).put("credentialId", "generated-owner-credential")
                    else JSONObject().put("credential", JSONObject().put("id", "generated-owner-credential").put("scope", scope.get()).put("deviceId", settings.deviceId).put("platform", "android").put("serverUrl", node))
                        .put("node", JSONObject().put("protocol", JSONObject().put("min", 1).put("max", 1)))
                        .put("capabilities", JSONObject().put("ingest", true).put("ingressVersion", 2).put("ownSources", true).put("archiveRead", true))
                    val body = response.toString().toByteArray()
                    it.getOutputStream().apply {
                        write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray())
                        write(body); flush()
                    }
                }
            }
        }.apply { isDaemon = true; start() }
        try {
            settings.save(settings.read().copy(server = node, token = token, debugHttp = true, syncMode = "manual"))
            val before = settings.read(); val client = ConnectionClient(context)
            assertEquals("owner", client.test())
            for (retired in listOf("collector", "mcp-read", "mcp-write")) {
                scope.set(retired)
                assertEquals("identity", assertThrows(ConnectionFailure::class.java) { client.test() }.category)
                assertEquals(before, settings.read()); assertFalse(pending.exists())
                val invitation = ConnectionInvitation.parse(JSONObject().put("format", "mote.connection").put("version", 1).put("serverUrl", node)
                    .put("code", "A".repeat(43)).put("expiresAt", Instant.ofEpochMilli(System.currentTimeMillis() + 600_000).toString()).toString(), true, true)
                val start = requests.size
                assertEquals("response", assertThrows(ConnectionFailure::class.java) { client.connect(invitation, "Generated owner", true) }.category)
                assertEquals(listOf("/api/connections/redeem"), requests.drop(start))
                assertEquals(before, settings.read()); assertFalse(pending.exists())
            }
        } finally {
            listener.close(); worker.join(5000)
            previous.forEach { (name, values) ->
                val edit = context.getSharedPreferences(name, 0).edit().clear()
                values.forEach { (key, value) -> when (value) {
                    is String -> edit.putString(key, value); is Boolean -> edit.putBoolean(key, value); is Int -> edit.putInt(key, value)
                    is Long -> edit.putLong(key, value); is Float -> edit.putFloat(key, value)
                } }; edit.commit()
            }
        }
    }
    @Test fun optionalGeneratedCentralRePairPreservesOfflineQueueAndPreparedNote() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val input = File(context.filesDir, "connection-live-fixture.json")
        assumeTrue("Needs explicit generated-only central fixture", input.exists())
        require(context.packageName == "dev.mote.collector.dev" && android.os.Build.FINGERPRINT.startsWith("google/sdk_gphone64_arm64/emu64a:"))
        val fixture = JSONObject(input.readText()); require(fixture.getBoolean("generatedOnly"))
        val server = fixture.getString("serverUrl"); require(server.startsWith("http://127.0.0.1:"))
        val owner = fixture.getString("token"); val settings = Settings(context)
        require(!settings.enabled && context.queue().depth() == 0 && QuickNotes.draft(context).read().text.isEmpty())
        val original = context.getSharedPreferences("mote", 0).all.toMap(); val deviceId = settings.deviceId
        val manager = WorkManager.getInstance(context)
        fun stopUploads() { manager.cancelUniqueWork("mote-upload").result.get(5, TimeUnit.SECONDS); manager.cancelUniqueWork("mote-upload-recovery").result.get(5, TimeUnit.SECONDS) }
        fun waitUntil(test: () -> Boolean) { val deadline = android.os.SystemClock.elapsedRealtime() + 45000; while (!test()) { check(android.os.SystemClock.elapsedRealtime() < deadline) { "Generated fixture deadline" }; Thread.sleep(100) } }
        fun mint(): ConnectionInvitation {
            val (code, body) = HttpJson.post("$server/api/connections/invitations", JSONObject().put("serverUrl", server).put("label", "合成 Android 连接验证").put("deviceId", deviceId), owner)
            check(code in 200..299); return ConnectionInvitation.parse(body!!.getJSONObject("invitation").toString(), true, true)
        }
        fun connectThroughRuntime(client: ConnectionClient, invitation: ConnectionInvitation) {
            val done = CountDownLatch(1); var result: Result<RuntimeSettings.Applied>? = null
            InstrumentationRegistry.getInstrumentation().runOnMainSync {
                RuntimeSettings.apply(context, settings.read(), bindLocal = true, nextServer = invitation.serverUrl, change = {
                    client.connect(invitation, "合成连接设备", true, bindLocal = true)
                    // New workers must not start behind the reconfiguration gate and enter backoff.
                    for (name in listOf("mote-upload", "mote-upload-timer", "mote-upload-recovery", SyncSchedule.MEDIA_WORK)) {
                        assertTrue("No upload enqueued before reconfiguration resumes: $name", manager.getWorkInfosForUniqueWork(name).get(5, TimeUnit.SECONDS).all { it.state.isFinished })
                    }
                }) { result = it; done.countDown() }
            }
            assertTrue("Runtime connection callback", done.await(45, TimeUnit.SECONDS))
            assertFalse(result!!.getOrThrow().projectionConsentRequired)
            assertFalse(ConnectionGuard.changing())
        }
        fun event(source: String, text: String) = JSONObject().put("id", UUID.randomUUID().toString()).put("source", source).put("deviceId", deviceId).put("deviceName", "合成连接设备")
            .put("platform", "android").put("capturedAt", Instant.now().toString()).put("durationMs", 0).put("appId", "dev.mote.generated").put("appName", "合成测试")
            .put("ocrText", text).put("privacy", JSONObject().put("excluded", false).put("redacted", false).put("mode", "none"))
        try {
            stopUploads()
            val baseline = Operations.ledger(context).read().getJSONObject("counts")
            val first = mint(); val client = ConnectionClient(context)
            connectThroughRuntime(client, first)
            waitUntil { ConnectionGuard.sync { true } == true }; stopUploads()
            assertEquals("owner", client.test()); assertEquals(deviceId, settings.deviceId)
            val config = settings.read().copy(networkPolicy = SyncNetworkPolicy.ANY_NETWORK, diagnosticsEnabled = false, syncMode = "manual"); settings.save(config)
            val credential = context.getSharedPreferences("connection", 0).getString("credentialId", "")!!
            assertEquals(410, HttpJson.post("$server/api/connections/redeem", JSONObject().put("code", first.code).put("deviceId", deviceId).put("deviceName", "合成").put("platform", "android")).first)
            assertEquals(200, HttpJson.get("$server/api/configuration", config.token).first)
            assertTrue(HttpJson.request("DELETE", "$server/api/connections/$credential", JSONObject(), owner).first in 200..299)
            val queued = event("note", "仅合成离线笔记 👩🏽‍💻\n等待重新配对")
            context.queue().enqueue(queued, null); context.queue().enqueue(queued, null)
            QuickNotes.draft(context).update("合成已准备提交草稿 e\u0301", "")
            val prepared = QuickNotes.draft(context).prepare(server) { event("note", it.text) }.prepared!!
            val queueBefore = context.queue().peek()!!.toString(); val preparedBefore = prepared.toString()
            // A read-lock probe can succeed while another reader still prevents a connection change.
            // Wait on the guarded operation itself, retaining the required pending-data rejection.
            var wrongOriginFailure: ConnectionFailure? = null
            waitUntil {
                wrongOriginFailure = assertThrows(ConnectionFailure::class.java) { ConnectionGuard.change(context, "https://another.generated.invalid") { error("Must not run") } }
                wrongOriginFailure!!.category != "busy"
            }
            assertEquals("pending", wrongOriginFailure!!.category)
            context.getSharedPreferences("sync-heartbeat", 0).edit().clear().commit()
            assertThrows(IllegalStateException::class.java) { SyncHeartbeat.send(context, settings, settings.read(), context.queue()) }
            stopUploads(); assertEquals(queueBefore, context.queue().peek()!!.toString())
            val revokedEvents = Operations.ledger(context).read().getJSONArray("events")
            assertTrue((0 until revokedEvents.length()).any { revokedEvents.getJSONObject(it).let { e -> e.optString("reason") == "AUTH" && e.optInt("httpStatus") == 401 } })
            // Match-origin, owner-bound invitation refreshes credentials without rotating identity or deleting pending data.
            val second = mint()
            waitUntil { runCatching { ConnectionGuard.change(context, server) { true } }.getOrDefault(false) }
            connectThroughRuntime(client, second)
            assertEquals(deviceId, settings.deviceId); assertNotEquals(config.token, settings.read().token)
            assertEquals(preparedBefore, QuickNotes.draft(context).read().prepared!!.toString())
            val noteId = QuickNotes.save(context, QuickNotes.draft(context).read().text, "") { }
            assertEquals(prepared.getString("id"), noteId)
            val imageEvent = event("screen", "纯生成图片 fixture").put("imageMime", "image/png")
            val bitmap = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.BLUE) }
            val bytes = ByteArrayOutputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it); it.toByteArray() }; bitmap.recycle()
            context.queue().enqueue(imageEvent, bytes)
            UploadWorker.schedule(context, settings.read(), true); waitUntil { context.queue().pendingSync().count == 0 }
            val after = Operations.ledger(context).read(); val counts = after.getJSONObject("counts")
            assertEquals(2, counts.getLong("NOTE_QUEUED") - baseline.getLong("NOTE_QUEUED")); assertEquals(2, counts.getLong("NOTE_ACK") - baseline.getLong("NOTE_ACK"))
            assertEquals(1, counts.getLong("SCREEN_QUEUED") - baseline.getLong("SCREEN_QUEUED")); assertEquals(1, counts.getLong("SCREEN_ACK") - baseline.getLong("SCREEN_ACK"))
            val events = after.getJSONArray("events")
            assertTrue((0 until events.length()).any { events.getJSONObject(it).let { e -> e.optString("kind") == "NOTE_ACK" && e.optString("recordId") == queued.getString("id") } })
            assertFalse(after.toString().contains("仅合成离线笔记")); assertFalse(after.toString().contains(config.token)); assertFalse(after.toString().contains(owner))
            ActivityScenario.launch(ActivityStatsActivity::class.java).use { scenario ->
                Thread.sleep(2500)
                scenario.onActivity { activity ->
                    val view = activity.window.decorView
                    val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                    view.draw(android.graphics.Canvas(bitmap))
                    File(context.filesDir, "connection-stats-ui.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }; bitmap.recycle()
                }
            }
            File(context.filesDir, "connection-live-result.json").writeText(JSONObject().put("deviceIdentityPreserved", true).put("redeemReplayRejected", true).put("ownerAdminAllowed", true)
                .put("otherOriginPendingBlocked", true).put("revokedHeartbeat401Visible", true).put("sameOriginRePairPreservedPreparedNote", true)
                .put("screenAcknowledged", 1).put("notesAcknowledged", 2).put("duplicateQueueNotCounted", true).put("diagnosticsDisabled", true).put("contentFreeStats", true).toString())
        } finally {
            stopUploads(); QuickNotes.draft(context).clear(); input.delete()
            context.queue().dedupeIds().forEach { context.queue().removeGeneratedRecord(it) }
            val editor = context.getSharedPreferences("mote", 0).edit().clear()
            original.forEach { (key, value) -> when (value) { is String -> editor.putString(key, value); is Boolean -> editor.putBoolean(key, value); is Int -> editor.putInt(key, value); is Long -> editor.putLong(key, value); is Float -> editor.putFloat(key, value) } }; editor.commit()
        }
    }
}
