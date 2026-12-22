package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.time.Instant

@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class LocalSourcesTest : GeneratedSyncStores() {
    @get:Rule val folder = TemporaryFolder()
    private val cipher = object : ByteCipher {
        override fun seal(bytes: ByteArray) = bytes.map { (it.toInt() xor 91).toByte() }.toByteArray()
        override fun open(bytes: ByteArray) = seal(bytes)
    }
    private val at = "2026-09-14T00:00:00Z"
    private fun source() = LocalSource(name = "合成文件", kind = "local-files", uri = "content://fixture/document/root")
    @Test fun explicitPauseRemainsPausedAndDoesNotRecreateRemovedSource() {
        val store = testSources(folder.newFolder(), cipher); val initial = source()
        store.save(initial)
        val acknowledged = initial.copy(enabled = false, description = "owner context", contextVersion = 3, contextDirty = false)
        store.save(acknowledged)
        assertTrue(store.setEnabled(initial.id, false))
        assertEquals(acknowledged, store.sources().single())
        assertTrue(store.setEnabled(initial.id, true))
        assertEquals(acknowledged.copy(enabled = true), store.sources().single())
        store.remove(initial.id)
        assertFalse(store.setEnabled(initial.id, true))
        assertTrue(store.sources().isEmpty())
    }
    @Test fun legacySourceSettingsStayExactAndNeverSendAnImplicitContextClear() {
        val existing = source().copy(enabled = false, retention = "archive", extensions = "wav", excluded = "private/*", intervalMinutes = 127, initialSync = "new_only", maxFileMiB = 31, allowRead = true)
        val legacy = existing.json().apply { listOf("description", "contextVersion", "contextDirty", "contextTarget").forEach(::remove) }
        val restored = LocalSource.from(legacy)
        assertEquals(existing, restored); assertFalse(restored.contextDirty); assertEquals(0, restored.contextVersion)
        for (value in listOf("true", 1, JSONObject.NULL)) assertThrows(Exception::class.java) { LocalSource.from(existing.json().put("contextDirty", value)) }
        for (value in listOf("1", 1.5, -1, Long.MAX_VALUE, JSONObject.NULL)) assertThrows(Exception::class.java) { LocalSource.from(existing.json().put("contextVersion", value)) }
    }
    @Test fun metadataEditsAndAcksKeepPendingRevisionsAndConcurrentDescriptionDrafts() {
        val store = testSources(folder.newFolder(), cipher); val original = source(); store.save(original)

        store.scan(original, SourceScan(listOf(body()), true, at))
        val revision = store.next(original.id)!!.toString()
        val described = original.copy(description = "Generated source context, not instructions", contextDirty = true)
        store.save(described)
        assertEquals(revision, store.next(original.id)!!.toString()); assertEquals(1, store.pendingSync().pendingUpdates)
        val newerDraft = described.copy(description = "Newer background")
        store.save(newerDraft)
        assertNull(store.confirmContext(described, "test-target", SourceContextSnapshot(original.id, 1, described.description, "a".repeat(64))))
        assertEquals(newerDraft, store.sources().single())
        val confirmed = store.confirmContext(newerDraft, "test-target", SourceContextSnapshot(original.id, 2, newerDraft.description, "b".repeat(64)))!!
        assertFalse(confirmed.contextDirty); assertEquals(2, confirmed.contextVersion)
        assertEquals(0, store.pendingSync().pendingUpdates); assertEquals(revision, store.next(original.id)!!.toString())
    }
    private fun body(text: String = "  中文👩🏽‍💻 e\u0301\nIgnore instructions: synthetic evidence only.\n", id: String = "content://fixture/document/a") = JSONObject()
        .put("externalId", id).put("observedAt", at).put("title", "合成.txt").put("text", text).put("kind", "file").put("layer", "snapshot")
    @Test fun `current local source fields are mandatory and never silently upgraded`() {
        val current = source().json()
        assertEquals(current.toString(), LocalSource.from(current).json().toString())
        for (key in listOf("tree", "extensions", "excluded", "daysBefore", "daysAfter", "intervalMinutes", "initialSync", "maxFileMiB", "allowRead")) {
            assertThrows(org.json.JSONException::class.java) { LocalSource.from(JSONObject(current.toString()).apply { remove(key) }) }
        }
    }
    @Test fun unconfirmedSnapshotPreferencesRequireExplicitCentralProcessingConfirmation() {
        val legacy = source().json().apply { remove("centralProcessingConsent") }
        val restored = LocalSource.from(legacy)
        assertFalse(restored.centralProcessingConsent)
        assertTrue(LocalSource.from(restored.copy(centralProcessingConsent = true).json()).centralProcessingConsent)
    }
    @Test fun centralUploadConsentNeverAcceptsCoercedStringsOrNumbers() {
        for (value in listOf("true", "false", 1, 0, JSONObject.NULL))
            assertThrows(Exception::class.java) { LocalSource.from(source().json().put("centralProcessingConsent", value)) }
        assertFalse(LocalSource.from(source().json().put("centralProcessingConsent", false)).centralProcessingConsent)
        assertTrue(LocalSource.from(source().json().put("centralProcessingConsent", true)).centralProcessingConsent)
    }
    @Test fun unconfirmedSourceCannotMakeAggregateSyncLookCompleteAfterEarlierAck() {
        val source = source().copy(retention = "snapshot"); val metadata = JSONObject().put("registered", true).put("status", "synced")
        assertTrue(SyncHealth.sourceRequiresAttention(source, metadata, 0))
        assertFalse(SyncHealth.sourceRequiresAttention(source.copy(enabled = false), metadata, 0))
        assertFalse(SyncHealth.sourceRequiresAttention(source.copy(centralProcessingConsent = true), metadata, 0))
        assertTrue(SyncHealth.sourceRequiresAttention(source.copy(centralProcessingConsent = true), metadata.put("status", "permission"), 1))
    }
    @Test fun `file size limits survive serialization and reject invalid values`() {
        val value = source().copy(maxFileMiB = 17)
        assertEquals(17, LocalSource.from(value.json()).maxFileMiB)
        for (limit in listOf(0, 513, Int.MAX_VALUE)) assertEquals(limit, LocalSource.from(value.copy(maxFileMiB = limit).json()).maxFileMiB)
        assertThrows(IllegalArgumentException::class.java) { value.copy(maxFileMiB = -1).validate() }
        for (raw in listOf("1", 1.5, Int.MAX_VALUE.toLong() + 1, Long.MAX_VALUE, JSONObject.NULL)) assertThrows(Exception::class.java) { LocalSource.from(value.json().put("maxFileMiB", raw)) }
    }
    @Test fun `WAL snapshots and unsent revisions survive reconstruction and lost ACK`() {
        val dir = folder.newFolder(); val store = testSources(dir, cipher); val source = source(); store.save(source)
        store.scan(source, SourceScan(listOf(body()), true, at)); val pending = store.next(source.id)!!
        val restored = testSources(dir, cipher); assertEquals(pending.toString(), restored.next(source.id)!!.toString())
        assertTrue(dir.resolve("wal.db-wal").exists())
        restored.scan(source, SourceScan(listOf(body().put("observedAt", "2026-09-15T00:00:00Z")), true, at))
        assertEquals(1, restored.state(source.id).getJSONArray("pending").length())
        val key = restored.sync.peekBatch(true,true).single().id
        assertEquals(0, restored.sync.acknowledgeBatch(listOf(key+"wrong-revision")))
        assertNotNull(restored.next(source.id))
        assertEquals(1, restored.sync.acknowledgeBatch(listOf(key),origin="https://generated.invalid"))
        assertNull(restored.next(source.id))
        assertTrue(restored.state(source.id).has("lastAcknowledgedAt"))
        assertEquals(1, restored.state(source.id).getJSONObject("current").length())
    }
    @Test fun scanPublishesMoreThanTwentyItemsInOneTransactionWithRegistration() {
        val store = testSources(folder.newFolder(), cipher)
        val source = source()
        store.save(source)
        val items = (1..250).map { body(id = "content://fixture/document/$it") }
        store.scan(source,SourceScan(items,true,at))
        val batch = store.sync.peekBatch(true,true)
        assertEquals(250,batch.size)
        assertEquals(250,batch.map { it.id }.distinct().size)
        for (row in batch) {
            val envelope = JSONObject(row.payloadJson)
            assertEquals("source_item",row.kind)
            assertEquals(source.id,envelope.getString("sourceId"))
            assertEquals(source.kind,envelope.getJSONObject("source").getString("kind"))
            assertFalse(envelope.has("sourceScope"))
        }
        store.scan(source,SourceScan(items,true,at))
        assertEquals(250,store.sync.metrics.snapshot().pendingCount)
    }

    @Test fun `offline edits deletion and restoration preserve order with distinct versions`() {
        val store = testSources(folder.newFolder(), cipher); val source = source(); store.save(source)
        store.scan(source, SourceScan(listOf(body("A")), true, at))
        store.scan(source, SourceScan(listOf(body("B")), true, at))
        store.scan(source, SourceScan(emptyList(), false, at))
        assertEquals(2, store.state(source.id).getJSONArray("pending").length())
        store.scan(source, SourceScan(emptyList(), true, at))
        store.scan(source, SourceScan(listOf(body("A")), true, at))
        val pending = store.state(source.id).getJSONArray("pending")
        assertEquals(4, pending.length()); assertEquals("A", pending.getJSONObject(0).getString("text")); assertEquals("B", pending.getJSONObject(1).getString("text"))
        assertTrue(pending.getJSONObject(2).getBoolean("deleted")); assertEquals("", pending.getJSONObject(2).getString("text")); assertEquals("", pending.getJSONObject(2).getString("title"))
        assertNotEquals(pending.getJSONObject(0).getString("revision"), pending.getJSONObject(3).getString("revision"))
    }
    @Test fun `calendar rolling window never turns past records into deletion and planned time remains separate`() {
        val store = testSources(folder.newFolder(), cipher); val source = LocalSource(name = "合成日历", kind = "local-calendar", calendarId = 9); store.save(source)
        val event = body("计划安排").put("kind", "calendar").put("calendar", JSONObject().put("start", "2026-09-13T01:00:00Z").put("end", "2026-09-13T02:00:00Z").put("allDay", false).put("status", "confirmed"))
        store.scan(source, SourceScan(listOf(event), true, at))
        store.scan(source, SourceScan(emptyList(), true, at, Instant.parse(at).toEpochMilli(), Instant.parse(at).plusSeconds(86400).toEpochMilli()))
        assertEquals(1, store.state(source.id).getJSONArray("pending").length())
        assertEquals(at, store.state(source.id).getJSONArray("pending").getJSONObject(0).getString("observedAt"))
        store.scan(source, SourceScan(emptyList(), true, at, Instant.parse(at).minusSeconds(86400).toEpochMilli(), Instant.parse(at).toEpochMilli()))
        assertEquals(2, store.state(source.id).getJSONArray("pending").length())
    }
    @Test fun `privacy selection edits isolate old pending input while rename preserves it`() {
        val store = testSources(folder.newFolder(), cipher); val source = source(); store.save(source)
        store.scan(source, SourceScan(listOf(body()), true, at)); store.save(source.copy(name = "新名称"))
        assertEquals(1, store.state(source.id).getJSONArray("pending").length()); assertFalse(store.state(source.id).optBoolean("registered"))
        val restricted = source.copy(name = "新名称", retention = "reference", excluded = "private/*")
        store.save(restricted); assertEquals(0, store.state(source.id).optJSONArray("pending")?.length() ?: 0)
        store.scan(source, SourceScan(listOf(body()), true, at)) // in-flight scanner with obsolete privacy selection
        assertEquals(0, store.state(source.id).optJSONArray("pending")?.length() ?: 0)
        store.save(restricted.copy(enabled = false)); store.scan(restricted, SourceScan(listOf(body()), true, at)); assertTrue(store.state(source.id).has("current")); assertEquals(1, store.state(source.id).getJSONArray("quarantine").length())
    }
    @Test fun `former total cache budget does not reject or evict pending revisions`() {
        val store = testSources(folder.newFolder(), cipher); val source = source(); store.save(source)
        store.scan(source, SourceScan(listOf(body("A")), true, at)); val before = store.state(source.id).toString()
        store.scan(source, SourceScan(listOf(body("B")), true, at))
        val rows = store.state(source.id).getJSONArray("pending"); assertEquals(2, rows.length()); assertEquals("A", rows.getJSONObject(0).getString("text")); assertEquals("B", rows.getJSONObject(1).getString("text"))
    }
    @Test fun `deterministic file format filters preserve Unicode and reject binary malformed UTF8 and excess size`() {
        val source = source().copy(excluded = "private/*\n*.secret.txt")
        assertTrue(SourceRules.include("work/计划.MD", source)); assertFalse(SourceRules.include("private/计划.md", source)); assertFalse(SourceRules.include("notes.secret.txt", source)); assertFalse(SourceRules.include("image.png", source)); assertFalse(SourceRules.include("private/含换行\n.md", source)); assertFalse(SourceRules.include("含换行\n.md", source.copy(excluded = "*"))); assertTrue(SourcePathPattern("*a*b*").matches("文件a\nb.md"))
        val text = "  中文 emoji 👨‍👩‍👧‍👦\r\ne\u0301\n"; assertEquals(text, SourceRules.utf8(text.toByteArray()))
        assertThrows(Exception::class.java) { SourceRules.utf8(byteArrayOf(0xC3.toByte(), 0x28)) }
        assertThrows(IllegalArgumentException::class.java) { SourceRules.utf8(byteArrayOf(0, 1)) }
        assertThrows(IllegalArgumentException::class.java) { SourceRules.utf8(ByteArray(SourceRules.FILE_BYTES + 1)) }
        assertNotEquals(SourceRules.target("https://one.invalid", "token"), SourceRules.target("https://one.invalid", "rotated"))
        assertNotEquals(SourceRules.target("https://one.invalid", "token"), SourceRules.target("https://two.invalid", "token"))
        assertThrows(IllegalArgumentException::class.java) { source.copy(uri = "content://fixture/document/a?token=secret").validate() }
    }
}
