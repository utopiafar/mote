package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.util.UUID

@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class FileArchiveQueueTest : GeneratedSyncStores() {
    @Test fun reauthorizingTheSameProviderTreePreservesAnImmutablePendingUpload() {
        val dir = folder.newFolder(); val queue = testFiles(dir)
        val original = source("archive").copy(centralProcessingConsent = true)
        val bytes = "Generated pending file".toByteArray()
        queue.observe(original, item(layer = "original", size = bytes.size.toLong()), queue.configure(original).getString("generation"), 0)
        val pending = queue.prepare(original, { ByteArrayInputStream(bytes) }, { true }, 61000)!!
        // The system may return an equivalent document-under-tree URI when the
        // same provider root is granted again. It is not a different source.
        val reauthorized = original.copy(uri = "content://fixture/tree/root/document/root")
        val restarted = testFiles(dir)
        restarted.configure(reauthorized)
        assertEquals(pending.getJSONObject("pending").toString(), restarted.next(original.id)?.getJSONObject("pending")?.toString())
        assertArrayEquals(bytes, restarted.queuedOriginal(original.id))
    }
    @Test fun reauthorizingTheSameSingleDocumentKeepsItsExternalIdAndPendingBytes() {
        val queue = testFiles(folder.newFolder())
        val original = source("archive").copy(tree = false, uri = "content://fixture/document/same", centralProcessingConsent = true)
        val bytes = "Generated".toByteArray()
        val document = item(layer = "original", size = bytes.size.toLong()).put("externalId", original.uri).put("uri", original.uri)
        queue.observe(original, document, queue.configure(original).getString("generation"), 0)
        val pending = queue.prepare(original, { ByteArrayInputStream(bytes) }, { true }, 61000)!!
        val renewed = original.copy(uri = "content://fixture/tree/root/document/same")
        queue.configure(renewed)
        assertEquals(pending.getJSONObject("pending").toString(), queue.next(original.id)!!.getJSONObject("pending").toString())
        assertEquals(original.uri, queue.externalId(renewed, renewed.uri!!)); assertArrayEquals(bytes, queue.queuedOriginal(original.id))
    }
    @Test fun firstReauthorizationCanIdentifyThePriorTreeFromItsSavedDocument() {
        val queue = testFiles(folder.newFolder()); val source = source("archive").copy(centralProcessingConsent = true)
        val bytes = "Generated".toByteArray(); val uri = "content://fixture/tree/root/document/one"
        queue.observe(source, item(layer = "original", size = bytes.size.toLong()).put("externalId", uri).put("uri", uri), queue.configure(source).getString("generation"), 0)
        val pending = queue.prepare(source, { ByteArrayInputStream(bytes) }, { true }, 61000)!!
        queue.saveState(source.id, queue.state(source.id).apply { remove("sourceUri") })
        queue.configure(source.copy(uri = "content://fixture/tree/root/document/root"))
        assertEquals(pending.getJSONObject("pending").toString(), queue.next(source.id)!!.getJSONObject("pending").toString())
        assertArrayEquals(bytes, queue.queuedOriginal(source.id))
    }
    @Test fun changingToAnotherRootWithNewOnlyDoesNotUploadItsExistingFiles() {
        val queue = testFiles(folder.newFolder()); val first = source("reference", "new_only")
        val generation = queue.configure(first).getString("generation")
        queue.observe(first, item("before", "reference"), generation, 0); queue.finish(first, generation) { false }
        val other = first.copy(uri = "content://fixture/tree/other")
        val next = queue.configure(other).getString("generation")
        queue.observe(other, item("existing", "reference"), next, 0); queue.finish(other, next) { false }
        assertEquals(0, queue.pendingCount(other.id))
        assertNull(queue.prepare(other, { error("New-only baseline must not open") }, { true }))
    }
    @Test fun libraryPaginationOrdersEquivalentOffsetsAndFractionalSecondsByInstant() {
        val queue = testFiles(folder.newFolder()); val source = source("snapshot"); val generation = queue.configure(source).getString("generation")
        listOf("2026-10-01T00:00:00Z", "2026-10-01T00:00:00.001Z", "2026-10-01T01:00:00+01:00").forEachIndexed { index, at -> queue.observe(source, item("instant-$index", "snapshot", 10).put("observedAt", at), generation, 0) }
        val first = queue.libraryRows(source, "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", null, 1)
        assertEquals("2026-10-01T00:00:00.001Z", first.single().getJSONObject("candidate").getString("observedAt"))
        val next = queue.libraryRows(source, "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", first.single().getJSONObject("candidate").getString("observedAt") to first.single().getString("libraryKey"), 20)
        assertEquals(2, next.size)
    }
    @Test fun libraryPaginationReadsAllEqualTimeFilesWithoutMutatingReceipts() {
        val queue = testFiles(folder.newFolder()); val source = source("snapshot")
        val generation = queue.configure(source).getString("generation")
        repeat(25) { queue.observe(source, item("page-$it", "snapshot", 10).put("observedAt", "2026-10-01T00:00:00Z"), generation, 0) }
        val before = queue.rows(source.id).associate { it.getJSONObject("candidate").getString("externalId") to it.toString() }
        val first = queue.libraryRows(source, "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", null, 20)
        val last = first.last()
        val second = queue.libraryRows(source, "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z", last.getJSONObject("candidate").getString("observedAt") to last.getString("libraryKey"), 20)
        assertEquals(20, first.size); assertEquals(5, second.size)
        assertEquals(25, (first + second).map { it.getJSONObject("candidate").getString("externalId") }.toSet().size)
        assertEquals(before, queue.rows(source.id).associate { it.getJSONObject("candidate").getString("externalId") to it.toString() })
    }
    @Test fun contextEditsDoNotResetCapturedImportOrReuploadItsOriginalBytes() {
        val store = testSources(folder.newFolder(), cipher); val queue = testFiles(folder.newFolder())
        val original = source("archive").copy(tree = false, syncContinuously = false, centralProcessingConsent = true)
        val bytes = "Generated original audio".toByteArray(); store.save(original)
        queue.observe(original, item(layer = "original", size = bytes.size.toLong()), queue.configure(original).getString("generation"), 0)
        val pending = queue.prepare(original, { ByteArrayInputStream(bytes) }, { true }, captureImmediately = true)!!
        val captured = queue.state(original.id).getBoolean("importCaptured")
        val edited = original.copy(description = "This is my synthetic call recording", contextDirty = true)
        store.save(edited); queue.configure(edited)
        assertTrue(captured); assertTrue(queue.state(original.id).getBoolean("importCaptured")); assertEquals(pending.toString(), queue.next(original.id).toString())
        assertArrayEquals(bytes, queue.queuedOriginal(original.id))
        queue.acknowledge(original.id, pending, ack(pending))
        val afterAck = edited.copy(description = "Corrected background", contextVersion = 1, contextDirty = true, contextTarget = "fixture-target")
        store.save(afterAck); queue.configure(afterAck)
        assertTrue(queue.state(original.id).getBoolean("importCaptured")); assertEquals(0, queue.pendingCount(original.id)); assertNull(queue.next(original.id))
    }
    @Test fun completedImportsDoNotLimitNewSelectionsOrChangeAnOfflinePendingManifest() {
        val configDir = folder.newFolder(); val archiveDir = folder.newFolder()
        var store = testSources(configDir, cipher); var queue = testFiles(archiveDir)
        val bytes = "Generated one-time archive".toByteArray()
        repeat(21) { index ->
            val selected = source("archive").copy(id = "completed-$index", tree = false, syncContinuously = false, centralProcessingConsent = true, uri = "content://fixture/document/$index")
            store.save(selected)
            val generation = queue.configure(selected).getString("generation")
            queue.observe(selected, item("$index", "original", bytes.size.toLong()), generation, 0)
            val pending = queue.prepare(selected, { ByteArrayInputStream(bytes) }, { true }, captureImmediately = true)!!
            queue.acknowledge(selected.id, pending, ack(pending))
            assertTrue(queue.state(selected.id).getBoolean("importCaptured"))
            assertEquals(0, queue.pendingCount(selected.id))
            store = testSources(configDir, cipher); queue = testFiles(archiveDir)
        }
        val offline = source("archive").copy(id = "offline-new", tree = false, syncContinuously = false, centralProcessingConsent = true)
        store.save(offline)
        queue.observe(offline, item("offline", "original", bytes.size.toLong()), queue.configure(offline).getString("generation"), 0)
        val pending = queue.prepare(offline, { ByteArrayInputStream(bytes) }, { true }, captureImmediately = true)!!
        store.save(offline.copy(name = "Renamed pending fixture"))
        store = testSources(configDir, cipher); queue = testFiles(archiveDir)
        assertEquals(22, store.sources().size)
        queue.configure(store.sources().single { it.id == offline.id })
        assertEquals(pending.toString(), queue.next(offline.id).toString())
        assertArrayEquals(bytes, queue.queuedOriginal(offline.id))
        assertEquals(1, queue.pendingSync().count)
        queue.acknowledge(offline.id, pending, ack(pending))
        assertEquals(0, queue.pendingSync().count)
    }
    @Test fun delayedAnchorCannotPublishAChangedCandidateOrRevokedPolicy() {
        val q = testFiles(folder.newFolder()); val s = source("reference"); val generation = q.configure(s).getString("generation")
        q.observe(s, item(layer = "reference"), generation)
        assertNull(q.prepare(s, { error("Reference never opens") }, { true }, onSelected = {
            q.observe(s, item(layer = "reference", size = 1234), generation)
        }))
        assertNull(q.next(s.id)); assertEquals(1, q.pendingCount(s.id))
        val newer = q.prepare(s, { error("Reference never opens") }, { true })!!
        assertEquals(1234, newer.getJSONObject("pending").getJSONObject("manifest").getLong("sizeBytes"))
        assertTrue(newer.getJSONObject("pending").getJSONObject("manifest").isNull("previousRevision"))
        q.acknowledge(s.id, newer, ack(newer)); q.remove(s.id)
        q.observe(s, item(layer = "reference", size = 2345), q.configure(s).getString("generation"))
        assertNull(q.prepare(s, { error("Revoked policy never opens") }, { true }, onSelected = {
            q.configure(s.copy(excluded = "a.wav"))
        }))
        assertNull(q.next(s.id)); assertEquals(1, q.pendingCount(s.id))
    }
    @get:Rule val folder = TemporaryFolder()
    private val cipher = object : ByteCipher { override fun seal(bytes: ByteArray) = bytes.map { (it.toInt() xor 91).toByte() }.toByteArray(); override fun open(bytes: ByteArray) = seal(bytes) }
    private fun source(mode: String = "archive", initial: String = "all") = LocalSource(id = "file-test", name = "Generated", kind = "local-files", retention = mode, uri = "content://fixture/tree/root", tree = true, extensions = "wav,txt", initialSync = initial)
    private fun item(id: String = "a", layer: String = "original", size: Long = 200000) = JSONObject().put("externalId", "content://fixture/$id").put("uri", "content://fixture/$id").put("title", "$id.wav").put("kind", "file").put("layer", layer).put("text", "").put("mimeType", "audio/wav").put("observedAt", "2026-09-15T00:00:00Z").put("metadata", JSONObject().put("version", 1).put("file", JSONObject().put("sizeBytes", size)))
    private fun ack(pending: JSONObject): JSONObject {
        val m = pending.getJSONObject("pending").getJSONObject("manifest"); val i = m.getJSONObject("item")
        val id = UUID.randomUUID().toString(); val sourceId = m.getString("sourceId"); val externalId = i.getString("externalId"); val revision = i.getString("revision")
        return JSONObject().put("id", id).put("sourceId", sourceId).put("externalId", externalId).put("revision", revision)
            .put("duplicate", false).put("sha256", m.optString("sha256")).put("sizeBytes", m.getLong("sizeBytes"))
            .put("receipt", JSONObject().put("version", 2).put("id", id).put("kind", "file-revision").put("state", "received")
                .put("duplicate", false).put("sourceId", sourceId).put("externalId", externalId).put("revision", revision))
    }

    @Test fun changedExclusionsIsolatePendingBytesWithoutDiscardingTheOriginal() {
        val queue = testFiles(folder.newFolder()); val s = source()
        val generation = queue.configure(s).getString("generation")
        queue.observe(s, item().put("_relativePath", "private/a.wav"), generation, 0)
        val pending = queue.prepare(s, { ByteArrayInputStream(byteArrayOf(1, 2)) }, { true }, 61000)!!
        val changed = s.copy(excluded = "private")
        queue.configure(changed)
        assertNull(queue.next(s.id)); assertEquals(1, queue.pendingCount(s.id))
        val retained = java.io.ByteArrayOutputStream(); queue.exportPending(s.id,pending.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item").getString("externalId"),pending.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item").getString("revision"),retained); assertArrayEquals(byteArrayOf(1,2),retained.toByteArray())
        assertNull(queue.prepare(changed, { error("Excluded content must never open") }, { true }, 62000))
        assertTrue(queue.sync.peekBatch(true,true).isEmpty())
    }

    @Test fun exclusionsPreserveAllowedNewOnlyBaselines() {
        val queue = testFiles(folder.newFolder()); val s = source(initial = "new_only")
        val generation = queue.configure(s).getString("generation")
        queue.observe(s, item("old"), generation, 0); queue.finish(s, generation) { false }
        val changed = s.copy(excluded = "private")
        val next = queue.configure(changed).getString("generation")
        queue.observe(changed, item("old"), next, 0)
        assertEquals(0, queue.pendingCount(s.id))
        assertNull(queue.prepare(changed, { error("Baseline must not upload") }, { true }, 62000))
    }

    @Test fun newOnlyBaselineSpansPartialScansAndCanLaterBeBackfilled() {
        val dir = folder.newFolder(); var q = testFiles(dir); val s = source(initial = "new_only"); val g = q.configure(s).getString("generation")
        q.observe(s, item("old1"), g, 0); q = testFiles(dir); q.observe(s, item("old2"), g, 0); assertEquals(0, q.pendingCount(s.id))
        q.finish(s, g) { false }; val next = q.state(s.id).getString("generation"); q.observe(s, item("new"), next, 0)
        assertEquals(1, q.pendingCount(s.id)); q.configure(s.copy(initialSync = "all")); assertEquals(3, q.pendingCount(s.id))
    }

    @Test fun referenceNeverOpensOrHashesEvenHugeFiles() {
        val q = testFiles(folder.newFolder()); val s = source("reference"); val g = q.configure(s).getString("generation")
        q.observe(s, item(layer = "reference", size = 1000000000000), g)
        val pending = q.prepare(s, { error("must not open") }, { error("must not read") })!!
        assertFalse(pending.getJSONObject("pending").getJSONObject("manifest").has("sha256")); q.acknowledge(s.id, pending, ack(pending))
    }

    @Test fun changingFileDuringStagingIsRetriedWithoutAnImmutableManifest() {
        val q = testFiles(folder.newFolder()); val s = source(); val g = q.configure(s).getString("generation"); q.observe(s, item(size = 2), g, 0)
        var checks = 0
        assertThrows(IllegalStateException::class.java) { q.prepare(s, { ByteArrayInputStream(byteArrayOf(1, 2)) }, { ++checks == 1 }, 61000) }
        assertNull(q.next(s.id)); assertEquals(1, q.pendingCount(s.id))
    }

    @Test fun localRemovalCreatesARevisionOnlyWhenAbsenceWasConfirmed() {
        val q = testFiles(folder.newFolder()); val s = source("reference"); val g = q.configure(s).getString("generation"); q.observe(s, item(layer = "reference"), g)
        val original = q.prepare(s, { error("no read") }, { true })!!; q.acknowledge(s.id, original, ack(original)); q.finish(s, g) { false }
        val next = q.state(s.id).getString("generation"); q.finish(s, next) { false }; assertEquals(0, q.pendingCount(s.id))
        q.finish(s, q.state(s.id).getString("generation")) { true }; val deletion = q.prepare(s, { error("no read") }, { true })!!
        assertTrue(deletion.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item").getBoolean("deleted"))
        assertEquals(original.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item").getString("revision"), deletion.getJSONObject("pending").getJSONObject("manifest").getString("previousRevision"))
    }

    @Test fun acknowledgingAnOlderPendingCopyPreservesALaterObservationAndItsRevisionAnchor() {
        val q = testFiles(folder.newFolder()); val s = source("reference"); val g = q.configure(s).getString("generation")
        q.observe(s, item(layer = "reference"), g)
        val pending = q.prepare(s, { error("no read") }, { true })!!
        assertTrue(pending.getJSONObject("pending").getJSONObject("manifest").isNull("previousRevision"))
        q.observe(s, item(layer = "reference", size = 1234), g)
        q.acknowledge(s.id, pending, ack(pending)); assertEquals(1, q.pendingCount(s.id))
        val next = q.prepare(s, { error("no read") }, { true })!!
        assertEquals(1234, next.getJSONObject("pending").getJSONObject("manifest").getLong("sizeBytes"))
        assertEquals(ack(pending).getString("revision"), next.getJSONObject("pending").getJSONObject("manifest").getString("previousRevision"))
    }

    @Test fun snapshotConsentNeverAuthorizesAStoredOriginal() {
        val files = testFiles(folder.newFolder())
        val source = source("snapshot").copy(centralProcessingConsent = true)
        files.observe(source, item(layer = "snapshot"), files.configure(source).getString("generation"), 0)
        assertNull(files.prepare(source, { error("No archive grant") }, { true }, 61000))
        assertTrue(files.sync.peekBatch(true,true).isEmpty())
        assertTrue(files.rows(source.id).single().has("quarantine"))
    }
}
