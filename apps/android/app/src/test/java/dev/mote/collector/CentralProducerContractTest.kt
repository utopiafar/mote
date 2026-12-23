package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import dev.mote.collector.plugins.WorkspaceDecode
import dev.mote.collector.plugins.WorkspaceTemplate
import dev.mote.collector.meeting.MeetingArchiveTransfer
import dev.mote.collector.meeting.MeetingRecordingStore
import dev.mote.collector.meeting.MeetingWaveWriter
import java.io.File
import java.io.IOException
import java.net.URL
import java.security.MessageDigest
import java.util.UUID

/** Run by test-fixtures/central-kotlin-contract.ts against its private real Central. */
@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class CentralProducerContractTest : GeneratedSyncStores() {
    @get:Rule val folder = TemporaryFolder()
    private val origin = System.getenv("MOTE_KOTLIN_CONTRACT_ORIGIN").orEmpty()
    private val owner = System.getenv("MOTE_KOTLIN_CONTRACT_TOKEN").orEmpty()
    private val collector = System.getenv("MOTE_KOTLIN_CONTRACT_COLLECTOR").orEmpty()
    private val device = "generated-kotlin-phone"
    private val time = 1790848800000L
    private data class Exchange(val method: String, val path: String, val request: JSONObject?, val status: Int, val response: JSONObject?)
    private val exchanges = mutableListOf<Exchange>()

    @Before fun requireRealProducer() {
        // The dedicated runner makes absent/skipped cases a failure. Other JVM
        // unit selections do not implicitly launch Node or require npm inputs.
        assumeTrue("Use the Central Kotlin contract runner", origin.isNotEmpty())
        assertEquals("127.0.0.1", URL(origin).host)
        assertTrue(owner.isNotEmpty() && collector.isNotEmpty())
    }

    @org.robolectric.annotation.Config(application = MoteApplication::class,
        shadows = [AssistantHostApplicationShadow::class, AssistantHostSecretBoxShadow::class], sdk = [35])
    @Test fun foldedActivityAndClippedPageSurviveRealSyncBatchAndReplay() {
        val context = org.robolectric.RuntimeEnvironment.getApplication()
        val settings = Settings(context)
        settings.save(settings.read().copy(server = "", token = "", deviceName = "Generated phone", syncMode = "manual",
            appCollectionRules = AppCollectionRules.CONTENT_DEFAULT))
        settings.enabled = true
        val config = settings.read()
        val app = "fixture.article"
        val windows = WindowSnapshot(setOf(app), app, true)
        val queue = context.queue()
        val pipeline = CapturePipeline(context) {}
        val last = java.time.Instant.now().truncatedTo(java.time.temporal.ChronoUnit.MILLIS)
        try {
            org.robolectric.Shadows.shadowOf(context.getSystemService(android.app.AppOpsManager::class.java)).setMode(
                android.app.AppOpsManager.OPSTR_GET_USAGE_STATS, android.os.Process.myUid(), context.packageName, android.app.AppOpsManager.MODE_IGNORED)
            for (tick in 0..20) {
                pipeline.recordDuration(windows, config, CaptureObservation(at = last.minusSeconds((20 - tick) * 3L).toString(), elapsed = tick * 3000L))
            }
            val deadline = System.nanoTime() + 10_000_000_000L
            while (ConnectionGuard.processing.get() > 0 && System.nanoTime() < deadline) Thread.sleep(5)
            assertEquals(0, ConnectionGuard.processing.get())
            val activity = queue.peekBatch().single()
            assertEquals("activity", activity.getString("source"))
            assertEquals(last.toString(), activity.getString("capturedAt"))
            assertEquals(60_000L, activity.getLong("durationMs"))

            val viewport = AxBounds(0, 0, 400, 800)
            val root = AxNode(app, "android.widget.FrameLayout", bounds = viewport, children = listOf(
                AxNode(app, "android.widget.TextView", text = "Generated article", bounds = AxBounds(0, 20, 120, 50)),
                AxNode(app, "android.view.View", bounds = AxBounds(-100, -50, 35, 10))))
            val at = last.toString()
            val page = SemanticTreeBuilder.buildPage(root, app, "1", "Main", at, viewport, emptyList(), emptyList())!!
            val raw = RawUiTree.serialize(root, app)!!
            val event = JSONObject().put("id", UUID.randomUUID().toString()).put("deviceId", settings.deviceId)
                .put("deviceName", config.deviceName).put("platform", "android").put("source", "ui_page")
                .put("appId", app).put("appName", "Fixture article").put("durationMs", 0).put("capturedAt", at)
                .put("ocrText", UiPageRules.text(page)).put("privacy", JSONObject().put("collection", "content").put("mode", "local"))
                .put("metadata", JSONObject().put("version", 1).put("observedAt", at).put("rawUiTree", raw)
                    .put("collector", JSONObject().put("method", "accessibility")).put("uiPage", page))
            queue.enqueue(event, null)
            val batch = queue.queue.peekBatch(true, true)
            assertEquals(2, batch.size)
            val sync = SyncBatchClient()
            val accepted = sync.postBatch(origin, owner, batch)
            assertTrue(accepted.failed.toString(), accepted.failed.isEmpty())
            assertEquals(batch.map { it.id }.toSet(), accepted.acked.map { it.id }.toSet())
            assertTrue(accepted.duplicates.isEmpty())
            val replay = sync.postBatch(origin, owner, batch)
            assertEquals(batch.map { it.id }.toSet(), replay.duplicates.map { it.id }.toSet())
        } finally {
            pipeline.close()
            queue.queue.close()
        }
    }

    @Test fun executionSettingsFormSendsTheReadRevisionAndOnlyWritableLimits() {
        val api = client()
        val path = "/api/execution-settings"
        val current = api.get(path)
        val payload = CentralAdmin.executionSettings(current)
        assertEquals(setOf("revision", "interactiveConcurrency", "llmConcurrency", "memoryConcurrency"),
            payload.keys().asSequence().toSet())
        assertEquals(current.get("revision"), payload.get("revision"))
        val limit = if (current.getInt("interactiveConcurrency") == 2) 3 else 2
        val saved = api.put(path, payload.put("interactiveConcurrency", limit))
        assertTrue(saved.getLong("revision") > current.getLong("revision"))
        assertEquals(limit, api.get(path).getInt("interactiveConcurrency"))
        assertEquals(current.getInt("llmConcurrency"), saved.getInt("llmConcurrency"))
        assertEquals(current.getInt("memoryConcurrency"), saved.getInt("memoryConcurrency"))
    }

    @Test fun syncDiscoveryAllowsCollectorsButProjectionEventsRemainOwnerOnly() {
        val discovery = checkNotNull(EndpointRouter.discoverEndpoints(origin, owner))
        assertTrue(discovery.serverVersion.isNotBlank())
        assertTrue(discovery.lanUrls.isEmpty())
        val previous = HttpJson.onUnauthorized
        var rejected = false
        try {
            HttpJson.onUnauthorized = { _, _ -> rejected = true }
            // A paired collector may discover sync routes and upload its own
            // records. It cannot read the owner's foreground projections.
            assertEquals(discovery, EndpointRouter.discoverEndpoints(origin, collector))
            SyncHttpClient.newCall("GET", "$origin/api/events", mapOf("Authorization" to "Bearer $collector")).execute().use {
                assertEquals(403, it.code)
            }
            val sync = SyncBatchClient()
            val head = SyncHttpClient.head("$origin/api/sync/blobs/${"0".repeat(64)}",
                mapOf("Authorization" to "Bearer $collector"))
            assertEquals(404, head.first)
            assertFalse("An unknown blob must not sign out an active collector", rejected)
            val id = UUID.randomUUID().toString()
            val data = JSONObject().put("id", id).put("kind", "capture").put("source", "note")
                .put("deviceId", "generated-other-phone").put("deviceName", "Generated other phone")
                .put("capturedAt", java.time.Instant.now().toString()).put("durationMs", 0)
                .put("platform", "android").put("ocrText", "Generated scope probe").put("privacy",JSONObject().put("excluded",false))
            val denied = assertThrows(SyncHttpFailure::class.java) {
                sync.postBatch(origin, collector, listOf(SyncQueueItem(id, "capture", data.toString())))
            }
            assertEquals(403, denied.status)
            assertEquals("connection_scope_denied", denied.code)
            assertFalse(credentialRejected(denied.status,denied.code))
            assertFalse("Discovery, missing blobs and scope denials must preserve an active collector", rejected)
        } finally { HttpJson.onUnauthorized = previous }
    }

    /** Record exchanges through the app transport, omitting the ingress header only in the negative case. */
    private fun http(method: String, url: String, body: ByteArray?, credential: String, mime: String, ingress: Boolean = true): Pair<Int, JSONObject?> {
        val (status, response) = if (ingress) {
            HttpJson.requestBytes(method, url, body, credential, mime, maxResponseBytes = 8 * 1024 * 1024)
        } else {
            SyncHttpClient.newCall(method, url, mapOf("Authorization" to "Bearer $credential"), body, mime).execute().use { result ->
                result.code to result.body?.string()?.takeIf { it.isNotBlank() }?.let(::JSONObject)
            }
        }
        val request = if (mime == "application/json" && body != null) JSONObject(String(body, Charsets.UTF_8)) else null
        exchanges += Exchange(method, URL(url).path, request, status, response)
        return status to response
    }
    private fun client(token: String = owner, unauthorized: () -> Unit = {}) = CentralClient(origin, token,
        transport = { method, url, body, credential, mime -> http(method, url, body, credential, mime) }, unauthorized = unauthorized)
    private fun hash(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    private fun file(bytes: ByteArray = "Generated original body; no personal data.\n".toByteArray()) = folder.newFile().apply { writeBytes(bytes) }
    private fun upload(client: CentralClient, file: java.io.File, scope: String, deviceId: String = device, progress: (Int, Int) -> Unit = { _, _ -> }) =
        CentralAttachments.upload(client, file, "Generated original.txt", "text/plain", deviceId, { time }, identityScope = scope, progress = progress)
    private fun begins() = exchanges.filter { it.path == "/api/file-sync/v1/uploads" }

    @Test fun realMeetingAckWriteFailureKeepsAudioAndRestartUsesExactBeginAckWithoutRepeatingPartsOrCommit() {
        val root = folder.newFolder(); val state = File(root, "state.enc"); val preserved = File(root, "generated-before-failure.enc")
        var failAckWrite = false
        val cipher = object : ByteCipher {
            override fun open(bytes: ByteArray) = bytes
            override fun seal(bytes: ByteArray): ByteArray {
                if (failAckWrite && JSONObject(String(bytes)).getJSONArray("sessions").optJSONObject(0)?.optString("state") == "uploaded") {
                    check(state.renameTo(preserved)); check(state.mkdir())
                }
                return bytes
            }
        }
        val store = MeetingRecordingStore(root, cipher); val at = java.time.Instant.ofEpochMilli(time)
        val notice = store.acknowledgeNotice(at.minusSeconds(60)); val sessionId = UUID.randomUUID().toString()
        store.begin(sessionId, at, notice, origin)
        val audio = File(root, "meeting-$sessionId.wav")
        MeetingWaveWriter(audio, 16000, 1).apply { write(ShortArray(8000) { (it % 100).toShort() }, 8000); finish() }
        store.complete(sessionId, at.plusSeconds(1), 1000, true, false, audio.name, emptyList())
        val original = audio.readBytes(); val before = state.readBytes()
        fun transfer(records: MeetingRecordingStore) = MeetingArchiveTransfer(records, root, device, origin, client(collector), {}, { it() })
        failAckWrite = true
        try { assertThrows(IllegalStateException::class.java) { transfer(store).flush() } }
        finally { check(state.delete()); check(preserved.renameTo(state)); failAckWrite = false }
        assertArrayEquals(before, state.readBytes()); assertEquals("completed", store.sessions().single().state)
        assertNull(store.sessions().single().captureId); assertTrue(store.hasPendingConnectionWork()); assertArrayEquals(original, audio.readBytes())
        val committed = exchanges.single { it.path.endsWith("/commit") }.response!!
        assertTrue(transfer(MeetingRecordingStore(root, cipher)).flush())
        assertEquals(2, begins().size); assertEquals(1, exchanges.count { it.path.endsWith("/parts/0") }); assertEquals(1, exchanges.count { it.path.endsWith("/commit") })
        val manifest = begins().first().request!!
        assertEquals(manifest.toString(), begins().last().request!!.toString())
        assertEquals(committed.getString("id"), FileUploadConfirmation.canonicalId(manifest.getString("sourceId"), manifest, begins().last().response!!.getJSONObject("ack")))
        val saved = store.sessions().single()
        assertEquals("uploaded", saved.state); assertEquals(origin, saved.origin); assertEquals(committed.getString("id"), saved.captureId)
        assertEquals(hash(original), saved.archiveSha256); assertEquals(original.size.toLong(), saved.archiveSizeBytes); assertArrayEquals(original, audio.readBytes())
        val count = exchanges.size; assertTrue(transfer(MeetingRecordingStore(root, cipher)).flush()); assertEquals(count, exchanges.size)
    }

    @Test fun persistentCardsFeedTheNativeNotificationReaderWithoutLosingSuppressedCards() {
        val id = System.getenv("MOTE_KOTLIN_CONTRACT_NOTIFICATION").orEmpty()
        val evidence = System.getenv("MOTE_KOTLIN_CONTRACT_NOTIFICATION_EVIDENCE").orEmpty()
        val plain = System.getenv("MOTE_KOTLIN_CONTRACT_PLAIN_CARD").orEmpty()
        val api = client(); val reader = AssistantNotificationReader(api)
        val snapshot = reader.snapshot(); val event = AssistantNotice.snapshot(snapshot).single()
        assertEquals(id, event.id); assertEquals(2L, event.revision)
        assertEquals("Generated current notification result v2", reader.card(id).body)
        assertTrue(reader.page().items.any { it.id == plain && it.readAt == null })
        var cursor: AssistantNoticeCursor? = null; var posts = 0; var visible = false
        fun presenter() = AssistantNoticePresenter({ cursor }, { cursor = it }, { posts++; visible = true }, { visible = false })
        val denied = presenter(); denied.update(origin, snapshot, false)
        assertEquals(0, posts); assertNull(cursor); assertNull(reader.card(id).readAt)
        denied.update(origin, snapshot, true); denied.update(origin, reader.snapshot(), true)
        assertEquals(1, posts); denied.clear()
        val reconnected = presenter(); reconnected.update(origin, reader.snapshot(), true)
        assertEquals(1, posts); assertFalse(visible)
        assertNotNull(reader.card(id, true).readAt)
        assertTrue(AssistantNotice.snapshot(reader.snapshot()).isEmpty())
        assertTrue("Showing or reading one result never removes another useful card", reader.page().items.any { it.id == plain })
        api.delete("/api/captures/$evidence")
        reconnected.update(origin, reader.snapshot(), true); assertFalse(visible)
        val missing = assertThrows(CentralFailure::class.java) { reader.card(id) }
        assertEquals(404, missing.status)
    }



    @Test fun realAssistantProjectionsSupportBothWorkAndLifeFeedbackTasksAndWithdrawal() {
        val fixture = JSONObject(java.io.File(requireNotNull(System.getenv("MOTE_KOTLIN_CONTRACT_ASSISTANT"))).readText()).getJSONArray("items")
        assertEquals(2, fixture.length())
        for (index in 0 until fixture.length()) {
            val generated = fixture.getJSONObject(index)
            val scope = AssistantScope(generated.getJSONObject("scope"))
            val transport = client()
            val api = CentralAssistant(transport, scope, AssistantHttpBindings(transport))
            val disk = CentralStateFile(folder.newFolder(), "generated-assistant", object : ByteCipher {
                override fun seal(bytes: ByteArray) = bytes
                override fun open(bytes: ByteArray) = bytes
            })
            val model = AssistantFeedViewModel(api, disk::read, disk::write)
            model.refresh(); assertNull(model.error)
            assertEquals("Only this persona's five cards are visible in its exact selection", 5, model.cards.size)
            assertEquals(setOf("suggestion", "briefing", "activity"), model.cards.map { it.kind }.toSet())
            val card = model.cards.single { it.id == generated.getString("cardId") }
            assertEquals(generated.getString("cardId"), card.id)
            assertEquals("two", card.version); assertTrue(card.body.contains(generated.getString("kind")))
            assertEquals(generated.getString("evidenceId"), card.evidence.single().id)
            assertEquals(generated.getString("taskId"), card.acceptedTaskId)
            assertEquals(card.acceptedTaskId, model.tasks[card.id]!!.id)
            // Pending/blocked work is whatever Central reports; accepting a
            // suggestion did not manufacture a completed result on the phone.
            assertEquals(api.task(card.acceptedTaskId!!).state, model.tasks[card.id]!!.state)
            model.feedback(card.id, card.revision, "later"); assertNull(model.error)
            val later = model.cards.single { it.id == card.id }; assertEquals("later", later.feedback.last())
            model.feedback(card.id, later.revision, "ignore"); assertNull(model.error)
            assertEquals("ignore", model.cards.single { it.id == card.id }.feedback.last())
            assertEquals(card.evidence, model.cards.single { it.id == card.id }.evidence)
            assertEquals(2, model.history(card.id).getJSONArray("items").length())

            val matter = AssistantMatterDetail.read(generated.getJSONObject("matter"))
            assertEquals(card.matterId, matter.id); assertEquals(card.acceptedTaskId, matter.tasks.single().first)
            assertEquals(listOf(generated.getString("evidenceId")), matter.evidence.map { it.first })
            val commitment = AssistantCommitment.read(generated.getJSONObject("commitment"))
            assertEquals("confirmed", commitment.status); assertEquals("unknown", commitment.dueState)
            assertEquals(card.evidence.single().id, commitment.timeline.single().evidence.single().id)
            assertNull(commitment.timeline.single().occurredAt); assertEquals("proposal", commitment.timeline.single().origin)

            // Exact-ID selections can return a retired task when Central's
            // current derived read set changes. Consume that receipt verbatim;
            // acceptance never manufactures a work link or a completed result.
            val selected = model.cards.single { it.id == generated.getString("startCardId") }
            val selectedId = model.start(selected.id, selected.revision, "Generated selected Android goal")
            assertNull(model.error); assertNotNull(selectedId)
            val selectedReceipt = model.tasks.getValue(selected.id)
            val selectedWire = exchanges.last { it.path == "/api/assistant/tasks/$selectedId" }.response!!
            assertEquals(selectedId, selectedReceipt.id)
            assertEquals(selectedWire.getJSONObject("task").getString("state"), selectedReceipt.state)
            assertEquals(AssistantJson.optional(selectedWire, "workId"), selectedReceipt.workId)
            assertNotEquals("completed", selectedReceipt.state)

            // The production all-material entry also admits a new suggestion
            // with a saved device scope. This current task supplies a real work
            // link, matter commands, commitments and discovered rules over HTTP.
            val hostFixture = generated.getJSONObject("host")
            assertFalse("A restricted page cannot start the broader saved matter", model.canStart(hostFixture.getString("cardId")))
            val hostScope = AssistantScope(hostFixture.getJSONObject("scope"))
            val hostApi = CentralAssistant(transport, AssistantScope(JSONObject().put("kind", "all")), AssistantHttpBindings(transport))
            val hostDisk = CentralStateFile(folder.newFolder(), "generated-host-feed", object : ByteCipher {
                override fun seal(bytes: ByteArray) = bytes
                override fun open(bytes: ByteArray) = bytes
            })
            val host = AssistantFeedViewModel(hostApi, hostDisk::read, hostDisk::write)
            host.refresh(); assertNull(host.error)
            val suggestion = host.cards.single { it.id == hostFixture.getString("cardId") }
            assertTrue(host.canStart(suggestion.id)); assertTrue(suggestion.startable)
            assertTrue("The all-material entry uses the server's fixed task scope", requireNotNull(suggestion.taskScope).same(host.scope(suggestion.id)))
            assertFalse("Starting a suggestion must not read the broader matter", hostScope.same(host.scope(suggestion.id)))
            val started = host.start(suggestion.id, suggestion.revision, "Generated ${generated.getString("kind")} Android owner goal")
            assertNull(host.error); assertNotNull(started)
            assertEquals(started, host.start(suggestion.id, suggestion.revision, "Generated duplicate click"))
            val task = host.tasks.getValue(suggestion.id)
            assertEquals(started, task.id); assertNotEquals("completed", task.state)
            assertNotNull("Generated ${generated.getString("kind")} task must keep its current work link: $task", task.workId)
            val workId = requireNotNull(task.workId)
            val work = transport.get("/api/work-activity/" + java.net.URLEncoder.encode(workId, "UTF-8") + "?limit=20&cursor=0")
            assertEquals(workId, work.getString("id"))
            assertTrue(AssistantJson.rows(hostApi.questions(workId), "items", AssistantQuestionLink::read).all { it.workId == workId })
            val request = exchanges.last { it.method == "POST" && it.path == "/api/assistant/tasks" }.request!!
            assertEquals(suggestion.id, request.getString("cardId")); assertEquals(suggestion.revision, request.getLong("expectedRevision"))
            assertTrue(requireNotNull(suggestion.taskScope).same(AssistantScope(request.getJSONObject("scope"))))
            assertFalse(hostDisk.read().has("pending"))
            assertTrue(AssistantJson.rows(api.matters(), "items") { AssistantJson.id(it) }.contains(matter.id))
            val hostMatterId = hostFixture.getString("matterId")
            assertTrue(AssistantJson.rows(hostApi.matters(), "items") { AssistantJson.id(it) }.contains(hostMatterId))
            val detail = AssistantMatterViewModel(hostApi, hostMatterId)
            detail.refresh(); assertNull(detail.error); assertTrue(detail.canEdit)
            assertEquals(listOf(started), detail.detail!!.tasks.map { it.first })
            assertTrue(hostScope.same(detail.detail!!.scope))
            assertEquals(hostFixture.getString("commitmentId"), detail.commitments.single().id)
            val hostRule = AssistantRoutine.read(hostFixture.getJSONObject("routine"))
            assertEquals(hostRule.id, detail.routines.single().id)
            detail.edit(detail.detail!!.revision, "Generated Android edited matter")
            assertNull(detail.error); assertEquals("Generated Android edited matter", detail.detail!!.goal)
            detail.transition(detail.detail!!.revision, "pause")
            assertNull(detail.error); assertEquals("paused", detail.detail!!.state)
            assertTrue("Pausing a matter does not pause its rule", detail.routines.single().enabled)
            detail.transition(detail.detail!!.revision, "resume")
            assertNull(detail.error); assertEquals("active", detail.detail!!.state)
            detail.updateRoutine(hostRule.id, hostRule.revision, false)
            assertNull(detail.error); assertFalse(detail.routines.single().enabled); assertNull(detail.routines.single().nextDue)

            val rule = AssistantRoutine.read(generated.getJSONObject("routine"))
            assertEquals(rule.nextDue, api.routine(rule.id).nextDue)
            val paused = api.updateRoutine(rule.id, JSONObject().put("expectedRevision", rule.revision).put("enabled", false))
            assertFalse(paused.enabled); assertNull(paused.nextDue)
            assertEquals(409, assertThrows(CentralFailure::class.java) {
                api.updateRoutine(rule.id, JSONObject().put("expectedRevision", rule.revision).put("enabled", true))
            }.status)
            client().delete("/api/captures/" + generated.getString("evidenceId"))
            model.refresh(); assertNull(model.error); assertTrue(model.cards.isEmpty()); assertTrue(model.tasks.isEmpty())
            assertEquals(404, assertThrows(CentralFailure::class.java) { api.card(card.id) }.status)
        }
    }
    @Test fun everyRealWorkbenchTemplateOutputDecodesThroughTheProductionKotlinDecoder() {
        val path = System.getenv("MOTE_KOTLIN_CONTRACT_WORKBENCH").orEmpty()
        assertTrue("The contract runner must provide real workbench responses", path.isNotEmpty())
        val views = JSONArray(File(path).readText()).let { array ->
            assertEquals(4, array.length())
            (0 until array.length()).map { WorkspaceDecode.read(array.getJSONObject(it)) }
        }
        assertEquals(
            listOf(WorkspaceTemplate.PROJECT, WorkspaceTemplate.PERSON, WorkspaceTemplate.TRAVEL, WorkspaceTemplate.READING),
            views.map { it.request.template },
        )
        views.forEach { view ->
            assertEquals("declarative-view", view.descriptor.kind)
            assertTrue(view.descriptor.platforms.contains("android"))
            assertEquals(listOf("refresh"), view.commands.map { it.id })
            assertTrue(view.spec.components.isNotEmpty())
        }
    }


    @Test fun safReferenceManifestProducesTheSharedFileViewConsumedByKotlin() {
        val api = client(collector); val source = LocalSource(id = "generated-saf-" + UUID.randomUUID(), name = "Generated SAF", kind = "local-files",
            retention = "reference", uri = "content://generated/tree/root", tree = true, extensions = "txt")
        api.post("/api/sources", source.registration(device))
        val queue = testFiles(folder.newFolder())
        val doc = SafDocument("doc", "content://generated/tree/root/document/doc", "generated.txt", "text/plain", 7, time, false)
        queue.observe(source, doc.item(source, doc.uri), queue.configure(source).getString("generation"))
        val row = queue.prepare(source, { error("Reference must never open a provider stream") }, { error("Reference must not read bytes") })!!
        val manifest = row.getJSONObject("pending").getJSONObject("manifest")
        val ack = api.put("/api/file-sync/v1/revisions", manifest)
        queue.acknowledge(source.id, row, ack)
        val view = CentralFileView.read(client().get("/api/files/" + ack.getString("id") + "/view"))
        assertEquals(source.id, view.sourceId); assertEquals(doc.uri, view.externalId)
        assertEquals("reference", view.retention); assertFalse(view.hasOriginal); assertFalse(view.canOpenOriginal)
        assertEquals("unsupported", view.extraction.status); assertFalse(view.bodyAvailable)
        assertEquals(0, queue.pendingCount(source.id))
    }

    @Test fun newAuthorizedOriginConsumesImmediateReuseReceiptWithoutSendingBytes() {
        val bytes = ("Generated Kotlin reuse " + UUID.randomUUID()).toByteArray()
        val original = file(bytes); val api = client(collector)
        val first = upload(api, original, UUID.randomUUID().toString())
        val parts = exchanges.count { it.path.contains("/parts/") }
        val commits = exchanges.count { it.path.endsWith("/commit") }
        assertEquals(1, parts); assertEquals(1, commits)

        val second = upload(api, original, UUID.randomUUID().toString())
        assertNotEquals(first, second)
        val reuse = begins().last().response!!.getJSONObject("ack")
        assertFalse(reuse.getBoolean("duplicate"))
        assertEquals(second, reuse.getString("id"))
        assertEquals("received", reuse.getJSONObject("receipt").getString("state"))
        assertEquals(parts, exchanges.count { it.path.contains("/parts/") })
        assertEquals(commits, exchanges.count { it.path.endsWith("/commit") })
        val downloaded = java.io.ByteArrayOutputStream()
        client().download("/api/files/$second/content", downloaded, bytes.size.toLong())
        assertArrayEquals(bytes, downloaded.toByteArray())
    }

    @Test fun deviceContactProjectionKeepsReportedDeviceRowsReadableByCentralClient() {
        val result = client().get("/api/devices")
        val devices = result.getJSONArray("items")
        val device = (0 until devices.length()).map { devices.getJSONObject(it) }
            .single { it.getString("deviceId") == "generated-contact-contract" }
        assertEquals("capturing", device.getString("status"))
        assertEquals("interval", device.getJSONObject("sync").getString("mode"))
        assertFalse("Contact loss is a Central projection, not a reported device field", device.has("disconnected"))
        val lost = result.getJSONArray("disconnectedDeviceIds")
        assertTrue((0 until lost.length()).any { lost.getString(it) == "generated-contact-contract" })
        val denied = assertThrows(CentralFailure::class.java) { client(collector).get("/api/devices") }
        assertEquals(403, denied.status)
    }

    @Test fun realPartialAndLostFinalAcksResumeExactRevisionWithoutResendingConfirmedParts() {        val bytes = ByteArray(4 * 1024 * 1024 + 157) { (it % 251).toByte() }
        val original = file(bytes); val scope = UUID.randomUUID().toString()
        var losePart = true; var loseCommit = true
        val api = CentralClient(origin, collector, transport = { method, url, body, credential, mime ->
            val result = http(method, url, body, credential, mime)
            if (result.first in 200..299 && url.endsWith("/parts/0") && losePart) {
                losePart = false; throw IOException("Generated loss after Central stored part zero")
            }
            if (result.first in 200..299 && url.endsWith("/commit") && loseCommit) {
                loseCommit = false; throw IOException("Generated loss after Central committed the original")
            }
            result
        })
        assertThrows(IOException::class.java) { upload(api, original, scope) }
        val progress = mutableListOf<Pair<Int, Int>>()
        assertThrows(IOException::class.java) { upload(api, original, scope, progress = { part, total -> progress += part to total }) }
        val committed = exchanges.single { it.path.endsWith("/commit") }.response!!
        val id = upload(api, original, scope)
        assertEquals(committed.getString("id"), id)
        assertEquals(id, UUID.fromString(id).toString())
        assertEquals(listOf(1 to 2, 2 to 2), progress)
        assertEquals(1, exchanges.count { it.path.endsWith("/parts/0") })
        assertEquals(1, exchanges.count { it.path.endsWith("/parts/1") })
        assertEquals(1, exchanges.count { it.path.endsWith("/commit") })
        assertEquals(3, begins().size)
        val manifest = begins().first().request!!
        begins().forEach { assertEquals("Retry preserves the whole manifest", manifest.toString(), it.request!!.toString()) }
        assertEquals(hash(bytes), manifest.getJSONObject("item").getString("revision"))
        assertEquals(time, java.time.Instant.parse(manifest.getJSONObject("item").getString("observedAt")).toEpochMilli())
        val initial = begins()[0].response!!; val resumed = begins()[1].response!!
        assertEquals(initial.getString("uploadId"), resumed.getString("uploadId"))
        assertEquals(0, initial.getJSONArray("parts").length())
        assertEquals(1, resumed.getJSONArray("parts").length())
        val duplicate = begins()[2].response!!.getJSONObject("ack")
        assertTrue(duplicate.getJSONObject("receipt").getBoolean("duplicate"))
        assertEquals(id, FileUploadConfirmation.canonicalId(manifest.getString("sourceId"), manifest, duplicate))
        val detail = client().get("/api/files/$id")
        assertTrue(detail.getBoolean("hasOriginal"))
        assertEquals(hash(bytes), detail.getJSONObject("item").getString("revision"))
        assertEquals(manifest.getJSONObject("item").getString("externalId"), detail.getJSONObject("item").getString("externalId"))
        val view = CentralFileView.read(client().get("/api/files/$id/view"))
        assertEquals(id, view.captureId); assertTrue(view.hasOriginal); assertTrue(view.canOpenOriginal)
        assertEquals("pending", view.extraction.status); assertFalse(view.bodyAvailable)
        val downloaded = java.io.ByteArrayOutputStream()
        client().download("/api/files/$id/content", downloaded, bytes.size.toLong())
        assertArrayEquals(bytes, downloaded.toByteArray())
        val head = api.get("/api/file-sync/v1/head?sourceId=notes-$device&externalId=" + java.net.URLEncoder.encode(manifest.getJSONObject("item").getString("externalId"), "UTF-8"))
        assertEquals(hash(bytes), head.getString("revision")); assertFalse(head.getBoolean("forgotten"))
    }

    @Test fun realPermissionErrorsAreTypedAndOnlyUnauthorizedClearsTheSession() {
        var signedOut = 0
        val limited = client(collector) { signedOut++ }
        val forbidden = assertThrows(CentralFailure::class.java) { upload(limited, file(), UUID.randomUUID().toString(), "generated-other-device") }
        assertEquals(403, forbidden.status); assertEquals("connection_scope_denied", forbidden.code)
        assertEquals(0, signedOut); assertTrue(begins().isEmpty())
        val denied = assertThrows(CentralFailure::class.java) { limited.get("/api/files") }
        assertEquals(403, denied.status); assertEquals("connection_scope_denied", denied.code)
        assertEquals(0, signedOut)
        val invalid = client("generated-invalid-credential") { signedOut++ }
        val unauthorized = assertThrows(CentralFailure::class.java) { upload(invalid, file(), UUID.randomUUID().toString()) }
        assertEquals(401, unauthorized.status); assertEquals("unauthorized", unauthorized.code)
        assertEquals(1, signedOut)
        assertEquals(MoteI18n.text("访问凭据已失效，重新连接"), unauthorized.message)
    }

    @Test fun missingCurrentIngressCapabilityFailsBeforePartsOrFallback() {
        var signedOut = 0
        val outdated = CentralClient(origin, collector, transport = { method, url, body, credential, mime -> http(method, url, body, credential, mime, ingress = false) }, unauthorized = { signedOut++ })
        val failure = assertThrows(CentralFailure::class.java) { upload(outdated, file(), UUID.randomUUID().toString()) }
        assertEquals(426, failure.status); assertEquals("ingress_protocol_upgrade_required", failure.code)
        assertEquals(listOf("/api/sources", "/api/file-sync/v1/uploads"), exchanges.map { it.path })
        assertEquals(426, begins().single().status)
        assertEquals("2", begins().single().response!!.getString("requiredVersion"))
        assertEquals(0, signedOut)
    }

    @Test fun forgottenOriginalCannotBeConfirmedOrRecreatedBySameIdentityRetry() {
        val original = file(); val scope = UUID.randomUUID().toString(); val api = client()
        val id = upload(api, original, scope)
        api.delete("/api/files/$id")
        val writes = exchanges.count { it.path.contains("/parts/") || it.path.endsWith("/commit") }
        val gone = assertThrows(CentralFailure::class.java) { upload(api, original, scope) }
        assertEquals(410, gone.status)
        assertEquals(writes, exchanges.count { it.path.contains("/parts/") || it.path.endsWith("/commit") })
        val unavailable = assertThrows(CentralFailure::class.java) { api.get("/api/files/$id") }
        assertEquals(404, unavailable.status)
        assertArrayEquals("Generated original body; no personal data.\n".toByteArray(), original.readBytes())
    }

    @Test fun lateSuccessfulBeginAfterSessionInvalidationCannotStartPartOrCommit() {
        var active = true
        val api = CentralClient(origin, collector, transport = { method, url, body, credential, mime ->
            http(method, url, body, credential, mime).also { if (url.endsWith("/api/file-sync/v1/uploads")) active = false }
        }, active = { active })
        val failure = assertThrows(IllegalStateException::class.java) { upload(api, file(), UUID.randomUUID().toString()) }
        assertEquals(MoteI18n.text("登录会话已变更，重新打开中央页面"), failure.message)
        assertEquals(200, begins().single().status)
        assertEquals(0, exchanges.count { it.path.contains("/parts/") || it.path.endsWith("/commit") })
    }

    @Test fun ordinaryDeletionKeepsTheRealSavedAnswerButDeniesItsHistoricalReference() {
        val conversationId = System.getenv("MOTE_KOTLIN_CONTRACT_CONVERSATION").orEmpty()
        val evidenceId = System.getenv("MOTE_KOTLIN_CONTRACT_HISTORY_EVIDENCE").orEmpty()
        assertEquals(conversationId, UUID.fromString(conversationId).toString())
        assertEquals(evidenceId, UUID.fromString(evidenceId).toString())
        val api = client()
        assertTrue(CentralConversationReference.available(api, conversationId, evidenceId))
        assertFalse(CentralConversationReference.available(api, conversationId, UUID.randomUUID().toString()))
        assertThrows(CentralFailure::class.java) { CentralConversationReference.available(client(collector), conversationId, evidenceId) }
        api.delete("/api/captures/$evidenceId")
        val turn = api.get("/api/conversations/$conversationId").getJSONArray("turns").getJSONObject(0)
        val shown = CentralConversationPresentation.read(turn)
        assertEquals(MoteI18n.text("引用原文已删除，历史问答仍保留。"), shown.notice)
        assertEquals("Generated saved answer", shown.result!!.getString("answer"))
        assertEquals(evidenceId, shown.result.getJSONArray("citations").getJSONObject(0).getString("id"))
        assertFalse(CentralConversationReference.available(api, conversationId, evidenceId))
        assertEquals(404, assertThrows(CentralFailure::class.java) { api.get("/api/captures/$evidenceId") }.status)
        assertFalse(turn.optBoolean("evidenceDeleted"))
        assertEquals(evidenceId, turn.getJSONObject("scope").getJSONArray("evidenceIds").getString(0))
    }
}
