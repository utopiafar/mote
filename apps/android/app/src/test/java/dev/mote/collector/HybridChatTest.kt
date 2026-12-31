package dev.mote.collector

import android.content.Intent
import android.os.Looper
import android.view.View
import android.widget.Button
import android.widget.EditText
import dev.mote.collector.AndroidUxFixture.Companion.CHAT
import dev.mote.collector.AndroidUxFixture.Companion.ID
import dev.mote.collector.AndroidUxFixture.Companion.TIME
import dev.mote.collector.plugins.NativeAskPlugin
import dev.mote.collector.plugins.NotesPlugin
import dev.mote.collector.plugins.SyncPlugin
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.io.File
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.Duration
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(application = MoteApplication::class, sdk = [35],
    shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class])
@LooperMode(LooperMode.Mode.PAUSED)
class HybridChatTest {
    private val app get() = RuntimeEnvironment.getApplication() as MoteApplication
    private val main get() = shadowOf(Looper.getMainLooper())
    private val origin = "https://generated.invalid"
    private val mainPath = "/api/conversations/main"
    private val tasks = "GET $CHAT/assistant-tasks"
    private val question = "Generated question"
    private val original = SyncHttpClient.client
    private val calls = CopyOnWriteArrayList<String>()
    private val sent = CopyOnWriteArrayList<JSONObject>()
    private val replies = ConcurrentHashMap<String, () -> Pair<Int, JSONObject>>()
    private val journal by lazy {
        NativeAskPlugin.owner(app).controller(File(app.noBackupFilesDir, "central-native/" + SourceRules.hash(origin)))
    }
    private lateinit var host: ActivityController<CentralActivity>
    private val chat get() = host.get()
    private val root get() = chat.window.decorView
    private val input get() = requireNotNull(root.findViewWithTag<EditText>("ask-input"))
    private fun shown(tag: String) = root.findViewWithTag<View>(tag)?.isShown == true

    @Before fun setUp() {
        // Terminate every request in memory, including the foreground event stream.
        SyncHttpClient.client = original.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            val cursor = request.url.queryParameter("cursor")
            val route = "${request.method} ${request.url.encodedPath}" + (cursor?.let { "?cursor=$it" } ?: "")
            calls += route
            val (code, body) = replies[route]?.invoke() ?: when (route) {
                "GET $mainPath" -> 200 to JSONObject().put("id", ID)
                "GET $CHAT" -> 200 to page(0..0)
                tasks, "GET /api/events" -> 200 to AssistantFixtures.page()
                "POST /api/conversations/messages" -> {
                    val buffer = Buffer()
                    requireNotNull(request.body).writeTo(buffer)
                    sent += JSONObject(buffer.readUtf8())
                    throw IOException("Generated lost reply")
                }
                else -> 404 to JSONObject().put("error", "not_found")
            }
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(code).message("Generated")
                .body(body.toString().toResponseBody("application/json".toMediaType())).build()
        }.build()
        SyncPlugin.start(app, app.pluginHost)
        val settings = Settings(app)
        settings.save(settings.read().copy(server = origin, token = UUID.randomUUID().toString(),
            deviceName = "Generated phone", syncPaused = true), confirmCentralEndpoint = true)
    }

    @After fun tearDown() {
        try {
            if (::host.isInitialized) host.pause().stop().destroy()
            main.idle()
            CentralDraftWrites.barrier {}
            assertTrue(app.pluginHost.quit().isEmpty())
        } finally { SyncHttpClient.client = original }
    }

    private fun open(intent: Intent = Intent(app, CentralActivity::class.java)) {
        host = Robolectric.buildActivity(CentralActivity::class.java, intent).setup()
    }

    // Drain worker deliveries without advancing the clock into a scheduled poll.
    private fun await(label: String, ready: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        do {
            main.idle()
            if (ready()) return
            Thread.yield()
        } while (System.nanoTime() < deadline)
        fail("$label, requests $calls")
    }

    private fun turnId(seq: Int) = UUID.nameUUIDFromBytes("turn-$seq".toByteArray()).toString()
    private fun page(rows: IntRange, revision: Int = 1, receiptAt: Int? = null): JSONObject {
        val turns = rows.map { seq ->
            val requestId = if (seq == receiptAt) sent.first().getString("clientRequestId")
                else UUID.nameUUIDFromBytes("other-$seq".toByteArray()).toString()
            JSONObject().put("id", turnId(seq)).put("seq", seq).put("version", 1).put("createdAt", TIME)
                .put("status", "completed").put("question", question).put("clientRequestId", requestId)
        }
        return JSONObject().put("id", ID).put("revision", revision).put("turns", JSONArray(turns))
            .put("nextCursor", rows.first.takeIf { it > 0 }?.toString())
    }

    private fun rendered(seq: Int = 0) = await("Rendered turn $seq") {
        !chat.isWorking && shown("ask-turn:${turnId(seq)}")
    }

    private fun awaitAutomaticRead(seq: Int) {
        val before = calls.size
        main.idleFor(Duration.ofSeconds(5))
        rendered(seq)
        assertTrue("The poll must fetch the conversation", "GET $CHAT" in calls.drop(before))
    }

    private fun send() {
        input.setText(question)
        val button = requireNotNull(root.findViewWithTag<View>("ask-send"))
        assertTrue(button.isShown && button.isEnabled && button.performClick())
        await("Submission settled") { sent.isNotEmpty() && !chat.isWorking }
    }

    @Test fun taskScopeDenialPreservesUnsentImagesForTheSameLogin() {
        journal.editQuestion(question)
        val images = journal.stageImageReferences(listOf("content://generated/failed", "content://generated/unknown"))
        // The second upload was interrupted and recovers as unconfirmed.
        journal.mergeImage(JSONObject(images.first().toString()).put("status", "failed"))
        journal.persistNow()
        open()
        rendered()
        val retries = images.map { "ask-image-retry:${it.getString("selectionId")}" }
        assertTrue(retries.all(::shown))
        val generation = CentralAccess.resolve(app).generation
        val before = calls.size
        // Inject a refusal on the ancillary read only, with the original login still valid.
        replies[tasks] = { 403 to JSONObject().put("error", "connection_scope_denied") }
        root.uxViews().filterIsInstance<MotePullToRefreshLayout>().single { it.isShown }.triggerRefresh()
        await("Denied task refresh delivered") { !chat.isWorking && tasks in calls.drop(before) }
        assertEquals(generation, CentralAccess.resolve(app).generation)
        assertFalse(shown("ask-turn:${turnId(0)}"))
        replies.remove(tasks)
        host.recreate()
        rendered()
        val draft = journal.readDraft()
        assertEquals(question, draft.getString("question"))
        val saved = NativeAskImages.pending(draft).let { rows -> (0 until rows.length()).map(rows::getJSONObject) }
        assertEquals(images.map { it.getString("uri") }, saved.map { it.getString("uri") })
        assertEquals(listOf("failed", "unconfirmed"), saved.map { it.getString("status") })
        assertTrue(retries.all(::shown))
        assertTrue(calls.all { it.startsWith("GET ") })
    }

    @Test fun recordHandoffSurvivesPausingDuringMainLookup() {
        journal.attachConversation(ID)
        assertTrue(journal.selectEvidence(AssistantFixtures.life, only = true))
        journal.persistNow()
        AndroidUxFixture.Hold(mainPath).use { gate ->
            replies["GET ${gate.path}"] = {
                gate.started.countDown()
                check(gate.release.await(20, TimeUnit.SECONDS))
                200 to JSONObject().put("id", ID)
            }
            open(Intent(app, CentralActivity::class.java).putExtra("page", "ask")
                .putExtra("evidenceOrigin", origin).putExtra("evidenceId", AssistantFixtures.evidence)
                .putExtra("evidenceLabel", "Generated record"))
            await("First main lookup in flight") { gate.started.count == 0L }
            host.pause()
        }
        host.resume()
        rendered()
        send()
        val request = sent.single()
        val anchors = request.optJSONArray("anchorEvidenceIds")
        assertEquals(AssistantFixtures.evidence, anchors?.optString(0))
        assertEquals(1, anchors?.length() ?: 0)
        assertFalse(request.getJSONObject("scope").has("evidenceIds"))
    }

    @Test fun olderPageConfirmsTheLostSubmission() = checkReceipt(conflict = false)

    @Test fun freshHeadAfterPagingConflictConfirmsTheLostSubmission() = checkReceipt(conflict = true)

    private fun checkReceipt(conflict: Boolean) {
        open()
        rendered()
        send()
        replies["GET $CHAT"] = { 200 to page(3..22, 23) }
        awaitAutomaticRead(22)
        // Identical text with other request IDs must leave the composer locked.
        val pending = journal.readDraft().getJSONObject("pending")
        assertEquals(sent.single().getString("clientRequestId"), pending.getString("clientRequestId"))
        assertTrue(shown("chat-pending"))
        assertFalse(input.isEnabled)
        val older = "GET $CHAT?cursor=3"
        val accepted = if (conflict) 23 else 1
        if (conflict) {
            replies[older] = { 200 to page(0..2, 24) }
            replies["GET $CHAT"] = { 200 to page(4..23, 24, accepted) }
        } else replies[older] = { 200 to page(0..2, 23, accepted) }
        val more = root.uxViews().filterIsInstance<Button>().single {
            it.isShown && it.text.toString() == MoteI18n.text("加载更早的对话")
        }
        val before = calls.size
        assertTrue(more.isEnabled && more.performClick())
        rendered(accepted)
        val pages = calls.drop(before).filter { it == older || it == "GET $CHAT" }
        assertEquals(if (conflict) listOf(older, "GET $CHAT") else listOf(older), pages)
        assertEquals(1, sent.size)
        val draft = journal.readDraft()
        assertFalse("Fresh receipt must settle the persisted request", draft.has("pending"))
        assertEquals(turnId(accepted), draft.getString("messageId"))
        assertFalse(shown("chat-pending"))
        assertTrue(input.isEnabled && input.text.isEmpty())
    }

    @Test fun automaticReconnectRestoresLocalReceiptsAlongsideTheMainConversation() {
        open()
        rendered()
        fun record(text: String) = NotesPlugin.owner(app).submitStandalone(text, JSONArray(),
            JSONObject().put("kind", "manual"), "", null).also {
            NativeAskPlugin.localChat(app).rememberCapture(it, origin, System.currentTimeMillis())
        }
        fun receipts(id: String) = root.uxViews().count { it.isShown && it.tag == "chat-capture:$id" }
        val first = record("Generated local note")
        val before = calls.size
        replies["GET $mainPath"] = { throw SocketTimeoutException("Generated outage") }
        host.recreate()
        await("Offline composer") { !chat.isWorking && shown("ask-input") && "GET $mainPath" in calls.drop(before) }
        assertNull(chat.selectedAskConversationId)
        assertEquals(1, receipts(first))
        val second = record("Generated while offline")
        replies.remove("GET $mainPath")
        awaitAutomaticRead(0)
        assertEquals(1, receipts(first))
        assertEquals(1, receipts(second))
        assertEquals(Settings(app).connectionGeneration(), journal.readDraft().getString("homeConnection"))
        assertTrue(calls.all { it.startsWith("GET ") })
    }
}
