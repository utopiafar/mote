package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(application = android.app.Application::class, sdk = [35])
class SourceAdmissionTest : GeneratedSyncStores() {
    @get:Rule val folder = TemporaryFolder()
    private val cipher = object : ByteCipher { override fun seal(bytes: ByteArray) = bytes; override fun open(bytes: ByteArray) = bytes }
    private val at = "2026-11-17T01:00:00Z"
    private fun source() = LocalSource(id = "generated-admission", name = "Generated", kind = "local-files", uri = "content://fixture/root", extensions = "txt,wav")
    private fun item() = JSONObject().put("externalId", "content://fixture/a").put("uri", "content://fixture/a").put("title", "a.txt")
        .put("kind", "file").put("layer", "original").put("text", "").put("mimeType", "text/plain").put("observedAt", at)
    private fun ack(row: JSONObject): JSONObject {
        val manifest = row.getJSONObject("pending").getJSONObject("manifest"); val item = manifest.getJSONObject("item"); val id = UUID.randomUUID().toString()
        return JSONObject().put("id", id).put("captureId", id).put("sourceId", manifest.getString("sourceId")).put("externalId", item.getString("externalId"))
            .put("revision", item.getString("revision")).put("sha256", manifest.getString("sha256")).put("sizeBytes", manifest.getLong("sizeBytes"))
            .put("receipt", JSONObject().put("version", 2).put("id", id).put("kind", "file-revision").put("state", "received").put("duplicate", false)
                .put("sourceId", manifest.getString("sourceId")).put("externalId", item.getString("externalId")).put("revision", item.getString("revision")))
    }
    private fun export(queue: FileArchiveQueue, source: LocalSource, row: JSONObject): ByteArray {
        val item = row.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item")
        return ByteArrayOutputStream().also { queue.exportPending(source.id, item.getString("externalId"), item.getString("revision"), it) }.toByteArray()
    }

    @Test fun immediateNarrowThenWidenSurvivesRestartAndRequiresANewAdmissionWithoutClobberingOldSpool() {
        val config = folder.newFolder(); val root = folder.newFolder(); val store = testSources(config, cipher, root); val source = source(); store.save(source)
        val queue = testFiles(root, store); val oldLease = store.lease(source)!!
        queue.observe(source, item(), queue.configure(source).getString("generation"), 0)
        val bytes = "Generated quarantined original".toByteArray()
        val pending = queue.prepare(source, { ByteArrayInputStream(bytes) }, { true }, 61000)!!
        store.save(source.copy(excluded = "a.txt")); store.save(source) // No worker runs between these edits.
        val restartedStore = testSources(config, cipher, root); val restarted = testFiles(root, restartedStore)
        assertNull(restarted.next(source.id)); assertEquals(1, restarted.pendingCount(source.id))
        assertArrayEquals(bytes, export(restarted, source, pending))
        assertNull(restarted.prepare(source, { error("A widening does not revive old quarantined input") }, { true }, 62000))
        assertFalse(restartedStore.current(oldLease!!))
        restarted.observe(source, item(), restarted.configure(source).getString("generation"), 62000)
        val freshBytes = "Generated new admitted original".toByteArray()
        val fresh = restarted.prepare(source, { ByteArrayInputStream(freshBytes) }, { true }, 123000)!!
        assertNotEquals(pending.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item").getString("revision"), fresh.getJSONObject("pending").getJSONObject("manifest").getJSONObject("item").getString("revision"))
        assertArrayEquals(bytes, export(restarted, source, pending)); assertArrayEquals(freshBytes, export(restarted, source, fresh))
        restarted.acknowledge(source.id, fresh, ack(fresh), "https://generated.invalid")
        assertNull(restarted.next(source.id)); assertEquals(1, restarted.pendingCount(source.id))
        assertArrayEquals(bytes, export(restarted, source, pending))
        assertEquals("https://generated.invalid", restarted.row(source.id, item().getString("externalId")).getString("archiveOrigin"))
    }

    @Test fun narrowingUnrelatedExtensionsResumesTheExactStillAllowedManifestWithUnchangedPrivacy() {
        val root = folder.newFolder(); val store = testSources(folder.newFolder(), cipher, root); val source = source(); store.save(source)
        val queue = testFiles(root, store)
        queue.observe(source, item(), queue.configure(source).getString("generation"), 0)
        val pending = queue.prepare(source, { ByteArrayInputStream("Generated".toByteArray()) }, { true }, 61000)!!
        val allowed = source.copy(extensions = "txt", excluded = "private/*")
        store.save(allowed); queue.configure(allowed)
        assertEquals(pending.getJSONObject("pending").toString(), queue.next(source.id)!!.getJSONObject("pending").toString())
        assertTrue(queue.sync.peekBatch(true,true).any { it.id == pending.getString("syncId") })
        queue.acknowledge(source.id, pending, ack(pending)); assertEquals(0, queue.pendingSync().count)
    }

    @Test fun indexedScopeRevocationKeepsOldInputAndFreshScanCreatesANewRevisionAndActualAckIdentity() {
        val root = folder.newFolder(); val store = testSources(root, cipher)
        val source = source().copy(retention = "snapshot", centralProcessingConsent = true)
        val body = item().put("layer", "snapshot").put("text", "Generated immutable text")
        store.save(source); store.scan(source, SourceScan(listOf(body), true, at))
        val pending = store.next(source.id)!!
        store.save(source.copy(uri = "content://fixture/another-root")); store.save(source)
        val restarted = testSources(root, cipher); assertNull(restarted.next(source.id))
        assertEquals(0, restarted.requeueRetained("https://generated.invalid")); assertEquals(1, restarted.state(source.id).getJSONArray("quarantine").length())
        assertEquals(pending.toString(), restarted.state(source.id).getJSONArray("quarantine").getJSONObject(0).getJSONObject("item").toString())
        restarted.scan(source, SourceScan(listOf(body), true, at)); val fresh = restarted.next(source.id)!!
        assertNotEquals(pending.getString("revision"), fresh.getString("revision"))
        val canonical = UUID.randomUUID().toString()
        val key = SyncEnvelopes.key("source_item", source.id, fresh.getString("externalId"), fresh.getString("revision"))
        val origin = "https://generated.invalid"
        assertEquals(1, restarted.sync.acknowledgeBatch(listOf(key), origin=origin, receipts=mapOf(key to canonical)))
        assertEquals(0, restarted.sync.acknowledgeBatch(listOf(key), origin=origin, receipts=mapOf(key to UUID.randomUUID().toString())))
        assertEquals(canonical, restarted.sync.receipt(key)?.captureId)
        assertEquals(origin, restarted.sync.receipt(key)?.origin)
        assertNull(restarted.next(source.id))
        assertEquals(1, restarted.state(source.id).getJSONArray("quarantine").length())
    }

}
