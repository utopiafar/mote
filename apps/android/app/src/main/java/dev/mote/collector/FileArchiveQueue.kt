package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

/** SAF/MediaStore scan facts. Only sync_items owns pending versions, originals and ACKs. */
class FileArchiveQueue(
    internal val sync: SyncQueueStore,
    internal val blobs: SyncBlobStore,
    private val sourceHost: LocalSourceStore?,
    private val deviceId: String = requireNotNull(sourceHost).deviceId,
) {
    companion object {
        const val MAX_BYTES = 64L * 1024 * 1024
        private val lock = SourceRuntime.lock
        private val preparations = mutableSetOf<String>()
    }
    private val db get() = sync.db
    private fun key(id: String) = db.path + ":" + id
    fun state(id: String) = synchronized(lock) {
        db.rawQuery("SELECT facts FROM file_scans WHERE source=?",arrayOf(id)).use {
            if (it.moveToFirst()) JSONObject(it.getString(0)) else JSONObject()
        }
    }
    fun saveState(id: String, state: JSONObject) = synchronized(lock) {
        db.execSQL("INSERT OR REPLACE INTO file_scans VALUES(?,?)",arrayOf(id,state.toString()))
    }
    internal fun updateState(id: String, mutate: (JSONObject) -> Unit) = synchronized(lock) {
        state(id).also { mutate(it); saveState(id,it) }
    }
    private fun raw(id: String, external: String) = db.rawQuery(
        "SELECT facts FROM file_catalog WHERE source=? AND external=?",arrayOf(id,external)
    ).use { if (it.moveToFirst()) JSONObject(it.getString(0)) else JSONObject() }

    private fun project(row: JSONObject): JSONObject {
        val key = row.optString("syncId").ifBlank { return row }
        val receipt = sync.receipt(key) ?: return row
        if (receipt.status == "quarantined") {
            return row.put("isolated",true)
        }
        if (receipt.hold == "revoked") row.put("quarantine",SourceAdmission.quarantine())
        if (receipt.status == "acked") {
            row.put("captureId",receipt.captureId).put("acknowledgedAt",Instant.ofEpochMilli(receipt.at).toString())
                .put("archiveOrigin",receipt.origin)
        } else {
            if (key in sync.sendingFiles) row.put("syncPhase","UPLOADING")
            if (receipt.failure != 0) row.put("syncFailure",JSONObject().put("phase","upload").put("httpStatus",receipt.failure))
            val manifest = row.optJSONObject("version")
            if (manifest != null) row.put("pending",JSONObject().put("manifest",manifest).put("sourceScope",row.opt("sourceScope")))
        }
        return row
    }

    internal fun row(id: String, external: String) = synchronized(lock) { project(raw(id,external)) }
    fun candidate(id: String, external: String): JSONObject? = raw(id,external).optJSONObject("candidate")
    private fun catalog(id: String, clause: String = "") = db.rawQuery(
        "SELECT facts FROM file_catalog WHERE source=? $clause",arrayOf(id)
    ).use { c -> buildList { while (c.moveToNext()) add(JSONObject(c.getString(0))) } }
    fun rows(id: String) = synchronized(lock) { catalog(id).map(::project) }
    private fun dirty(row: JSONObject): Boolean {
        if (row.optBoolean("baseline") || row.has("quarantine") || row.optBoolean("forgotten")) return false
        val current = signature(row.getJSONObject("candidate"))
        return row.optString("gateRejectedSignature") != current && (row.optBoolean("recheck") || row.optString("signature") != current)
    }
    fun saveRow(id: String, row: JSONObject) = synchronized(lock) {
        val facts = JSONObject(row.toString())
        listOf("pending","captureId","acknowledgedAt","archiveOrigin","syncPhase","isolated").forEach(facts::remove)
        if (facts.optJSONObject("syncFailure")?.optString("phase") == "upload") facts.remove("syncFailure")
        val candidate = facts.getJSONObject("candidate")
        // Use ordinary indexed columns so pre-Android 13 SQLite needs no JSON extension.
        db.execSQL("INSERT OR REPLACE INTO file_catalog VALUES(?,?,?,?,?,?,?,?,?)",arrayOf<Any?>(id,
            candidate.getString("externalId"), facts.toString(), if (dirty(facts)) 1 else 0,
            facts.optString("syncId").ifEmpty { null }, facts.optLong("nextPrepareAt"), facts.optLong("stableSince"),
            if (candidate.optBoolean("deleted")) 1 else 0, if (facts.has("quarantine")) 1 else 0))
        LocalStateChanges.changed(records = true,storage = false)
    }
    internal fun recentRows(source: LocalSource, limit: Int) = rows(source.id)
        .sortedByDescending { it.getJSONObject("candidate").optString("observedAt") }.take(limit).map { presentationRow(source,it) }
    internal fun libraryRows(source: LocalSource, after: String, before: String, cursor: Pair<String,String>?, limit: Int): List<JSONObject> {
        val start = Instant.parse(after); val end = Instant.parse(before)
        return rows(source.id).map { row ->
            val item = row.getJSONObject("candidate")
            row.put("libraryKey",source.id + ":" + SourceRules.hash(item.getString("externalId")))
        }.filter { row ->
            val at = Instant.parse(row.getJSONObject("candidate").getString("observedAt"))
            at >= start && at < end && (cursor == null || at < Instant.parse(cursor.first) ||
                at == Instant.parse(cursor.first) && row.getString("libraryKey") > cursor.second)
        }.sortedWith(compareByDescending<JSONObject> { Instant.parse(it.getJSONObject("candidate").getString("observedAt")) }
            .thenBy { it.getString("libraryKey") }).take(limit).map { presentationRow(source,it) }
    }
    internal fun progress(source: LocalSource, now: Long = System.currentTimeMillis()) = FileSyncProgress(
        rows(source.id).filterNot { it.optBoolean("isolated") }.groupingBy { row ->
            val entry = FileSyncEntry.from(row,!source.tree && !source.syncContinuously)
            entry.phase(now,entry.live(row))
        }.eachCount(),
        state(source.id).optBoolean("scanComplete"))
    internal fun presentationRow(source: LocalSource, row: JSONObject) =
        JSONObject(row.toString()).put("syncImmediately",!source.tree && !source.syncContinuously)

    private fun allowed(source: LocalSource, item: JSONObject): Boolean {
        val path = item.optString("_relativePath", item.optString("title"))
        val parts = path.split('/')
        return SourceRules.include(path, source) && parts.indices.none { index ->
            SourceRules.patterns(source.excluded).any { it.matches(parts.take(index + 1).joinToString("/")) }
        }
    }
    private fun permitted(source: LocalSource, lease: SourceLease?): Boolean = source.enabled &&
        (sourceHost == null || lease != null && lease.source == source && sourceHost.current(lease))
    internal fun sourceLease(source: LocalSource) = sourceHost?.lease(source)
    private fun scanCurrent(source: LocalSource, generation: String, lease: SourceLease?) =
        permitted(source, lease) && state(source.id).optString("generation") == generation
    /** A checkpoint can only resume while the same process is watching the provider. */
    internal fun beginScan(source: LocalSource, watcher: String, lease: SourceLease? = sourceLease(source)): JSONObject = synchronized(lock) {
        val state = configure(source, lease)
        if (state.has("stack") && state.optString("watcher") != watcher) {
            state.remove("stack"); state.put("generation", UUID.randomUUID().toString())
        }
        state.put("watcher", watcher).put("scanComplete", false); saveState(source.id, state); state
    }
    internal fun interruptScan(source: LocalSource, generation: String, lease: SourceLease? = sourceLease(source)) = synchronized(lock) {
        if (scanCurrent(source, generation, lease)) {
            val state = state(source.id)
            state.remove("stack"); state.remove("watcher")
            state.put("generation", UUID.randomUUID().toString()).put("scanComplete", false); saveState(source.id, state)
        }
    }
    /** An invalidated traversal cannot publish absences; retained content is rechecked. */
    internal fun providerChanged(source: LocalSource, lease: SourceLease? = sourceLease(source)) = synchronized(lock) {
        if (!permitted(source, lease)) return@synchronized
        val state = state(source.id)
        state.remove("stack"); state.put("generation", UUID.randomUUID().toString()).put("scanComplete", false)
        saveState(source.id, state)
        if (source.retention != "reference") rows(source.id).forEach { row ->
            if (!row.optBoolean("baseline") && !row.getJSONObject("candidate").optBoolean("deleted") && (row.has("pending") || row.optString("revision").isNotBlank())) {
                row.put("recheck", true); saveRow(source.id, row)
            }
        }
    }
    internal fun externalId(source: LocalSource, uri: String): String = synchronized(lock) {
        val identity = SafIdentity.document(uri) ?: return@synchronized uri
        rows(source.id).firstOrNull { row -> SafIdentity.document(row.getJSONObject("candidate").optString("uri")) == identity }
            ?.getJSONObject("candidate")?.getString("externalId") ?: uri
    }
    fun checkpoint(source: LocalSource, snapshot: JSONObject, generation: String, lease: SourceLease? = sourceLease(source)) = synchronized(lock) {
        if (scanCurrent(source, generation, lease)) {
            // A traversal snapshot must not replace concurrent transport/ACK state.
            val current = state(source.id).put("scanComplete", false)
            current.put("stack", snapshot.getJSONArray("stack")); saveState(source.id, current)
        }
    }
    fun captured(source: LocalSource, lease: SourceLease? = sourceLease(source)) = synchronized(lock) {
        if (permitted(source, lease)) saveState(source.id, state(source.id).put("importCaptured", true))
    }
    fun configure(source: LocalSource, lease: SourceLease? = sourceLease(source)): JSONObject = synchronized(lock) {
        if (!permitted(source, lease)) throw SourceLeaseRevoked()
        val state = state(source.id)
        fun policy(uri: String?) = SourceRules.hash(listOf(uri, source.tree, source.maxFileMiB, source.extensions, source.excluded, source.retention, source.allowRead, "central-snapshot-v1").joinToString("\u0000"))
        val policy = policy(source.uri)
        if (state.optString("policy") != policy) {
            sync.restrictSource(source.id, source)
            if (state.has("policy")) catalog(source.id,"AND dirty=1").forEach { row ->
                if (!SourceAdmission.permits(source,row.getJSONObject("candidate"),row.optJSONObject("sourceScope"))) {
                    saveRow(source.id,row.put("quarantine",SourceAdmission.quarantine()))
                }
            }
            val previousUri = state.optString("sourceUri").takeIf(String::isNotBlank)
            if (previousUri != null && previousUri != source.uri && SafIdentity.root(previousUri, source.tree) != SafIdentity.root(source.uri, source.tree)) state.remove("initialized")
            state.remove("importCaptured"); state.remove("stack"); state.remove("lastScan")
            state.put("generation", UUID.randomUUID().toString()).put("scanComplete", false)
            state.put("policy", policy)
        }
        if (source.initialSync == "all" && state.optString("initialSync") == "new_only") rows(source.id).filter { it.optBoolean("baseline") }.forEach { it.put("baseline", false); saveRow(source.id, it) }
        if (!state.has("generation")) state.put("generation", UUID.randomUUID().toString())
        // A process can stop after committing the immutable manifest but before its
        // completion marker. Restore that marker before any provider is consulted.
        if (!source.tree && !source.syncContinuously && !state.optBoolean("importCaptured") && rows(source.id).any { row ->
                val manifest = row.optJSONObject("pending")?.optJSONObject("manifest")
                row.optString("contentPolicy") == policy && manifest?.optString("sourceId") == source.id && manifest.optJSONObject("item")?.optString("revision")?.isNotBlank() == true
            }) state.put("importCaptured", true)
        state.put("initialSync", source.initialSync).put("sourceUri", source.uri); saveState(source.id, state); state
    }
    fun signature(item: JSONObject) = SourceRules.fileSignature(item)
    fun observe(source: LocalSource, item: JSONObject, generation: String, now: Long = System.currentTimeMillis(), lease: SourceLease? = sourceLease(source)) = synchronized(lock) {
        if (!scanCurrent(source, generation, lease)) return@synchronized
        require(allowed(source, item)) { "File excluded by current source policy" }
        SourcePrivacyGate.validate(source, item)
        val external = item.getString("externalId"); var row = raw(source.id,external)
        // Never revive a Central 410 forgotten tombstone on subsequent incremental or full scans.
        if (row.optBoolean("forgotten")) return@synchronized
        if (row.has("quarantine") || row.optString("syncId").takeIf { it.isNotBlank() }?.let { sync.receipt(it)?.hold } == "revoked") row = JSONObject()
        if (!row.has("pending") && row.has("revision") && !SourceAdmission.permits(source, item, row.optJSONObject("sourceScope"))) {
            row.remove("signature"); row.remove("contentHash"); row.remove("snapshotRecovery")
        }
        if (row.optJSONObject("candidate")?.let { signature(it) } != signature(item)) {
            row.put("stableSince", now); row.remove("nextPrepareAt"); row.remove("syncFailure")
        }
        row.put("candidate", item).put("seen", generation).put("sourceScope", SourceAdmission.capture(source))
        if (source.initialSync == "new_only" && !state(source.id).optBoolean("initialized")) row.put("baseline", true)
        saveRow(source.id, row)
    }
    fun finish(source: LocalSource, generation: String, lease: SourceLease? = sourceLease(source), absent: (String) -> Boolean): Boolean {
        val candidates = synchronized(lock) {
            if (!scanCurrent(source, generation, lease)) return false
            catalog(source.id).filter { it.optString("seen") != generation && !it.optBoolean("baseline") && !it.getJSONObject("candidate").optBoolean("deleted") }.map { it.toString() }
        }
        // Absence probes can block in a provider, just like opening a stream.
        val missing = candidates.filter { absent(JSONObject(it).getJSONObject("candidate").getString("externalId")) }
        synchronized(lock) {
            if (!scanCurrent(source, generation, lease)) return false
            missing.forEach { selected ->
                val row = JSONObject(selected); val item = row.getJSONObject("candidate")
                if (raw(source.id,item.getString("externalId")).toString() == selected) {
                    item.put("deleted", true).put("observedAt", Instant.now().toString())
                    row.put("candidate", item); saveRow(source.id, row)
                }
            }
            val state = state(source.id).put("initialized", true).put("scanComplete", true).put("lastScan", Instant.now().toString()).put("generation", UUID.randomUUID().toString())
            state.remove("stack"); state.remove("watcher"); saveState(source.id, state)
        }
        return true
    }
    fun pendingPage(id: String, offset: Int, limit: Int = 30, source: LocalSource? = null): JSONObject = synchronized(lock) {
        require(offset >= 0 && limit in 1..60); state(id)
        val all = rows(id).filter { dirty(it) || it.has("pending") || it.has("quarantine") }
        val items = all.drop(offset).take(limit).map { row ->
            val item = row.optJSONObject("candidate") ?: JSONObject()
            JSONObject().put("name", item.optString("title", item.optString("externalId")))
                .put("size", item.optLong("size")).put("status", LocalContentPresentation.fileStatus(presentationRow(source ?: LocalSource(id = id, name = "", kind = "local-files"), row)))
        }
        JSONObject().put("total", all.size).put("items", JSONArray(items))
    }
    fun pendingCount(id: String) = sync.sourcePending(id) + db.compileStatement(
        "SELECT count(*) FROM file_catalog WHERE source=? AND (dirty=1 OR held=1 AND sync_id IS NULL)"
    ).use { it.bindString(1,id); it.simpleQueryForLong().toInt() }

    fun needsPreparation(id: String) = db.compileStatement(
        "SELECT EXISTS(SELECT 1 FROM file_catalog WHERE source=? AND dirty=1)"
    ).use { it.bindString(1,id); it.simpleQueryForLong() != 0L }

    fun prepare(
        source: LocalSource,
        open: (JSONObject) -> InputStream,
        unchanged: (JSONObject) -> Boolean,
        now: Long = System.currentTimeMillis(),
        captureImmediately: Boolean = false,
        onSelected: ((JSONObject) -> Unit)? = null,
        lease: SourceLease? = sourceLease(source),
        cancelled: () -> Boolean = { false },
        stabilityMs: Long = 60000L,
        reviewStaged: ((JSONObject, () -> InputStream) -> String)? = null
    ): JSONObject? {
        if (cancelled()) return null
        val id = source.id
        val preparation = key(id) + ":" + state(id).optString("generation")
        val selected = synchronized(lock) {
            if (!permitted(source,lease) || preparation in preparations) return null
            val state = configure(source,lease)
            val immediate = source.retention == "reference" || captureImmediately && !source.tree && !source.syncContinuously
            val candidate = catalog(id,"""AND dirty=1 AND next_prepare <= $now
                AND ($immediate OR deleted=1 OR stable_since <= ${now-stabilityMs})
                ORDER BY rowid LIMIT 1""").firstOrNull() ?: return null
            preparations += preparation
            candidate.toString() to state.getString("generation")
        }
        val row = JSONObject(selected.first)
        val candidate = row.getJSONObject("candidate")
        val external = candidate.getString("externalId")
        val item = JSONObject(candidate.toString()).apply { remove("_relativePath"); remove("_mediaFingerprint") }
        val proof = row.getJSONObject("sourceScope")
        fun current() = !cancelled() && permitted(source,lease) && state(id).optString("generation") == selected.second &&
            raw(id,external).toString() == selected.first
        fun commit(meta: BlobMeta?, publish: () -> Unit): JSONObject? = synchronized(lock) {
            if (!current()) return null
            val signature = signature(candidate)
            if (meta != null && meta.sha256 == row.optString("contentHash") && signature == row.optString("signature")) {
                row.remove("recheck"); saveRow(id,row); return null
            }
            val previous = row.optString("revision").takeIf(String::isNotBlank)
            val revision = SourceRules.hash(listOf(signature,meta?.sha256,previous,proof.getString("id")).joinToString(":"))
            item.put("revision",revision)
            if (item.optBoolean("deleted")) item.put("layer","reference")
            val path = candidate.optString("_relativePath",item.optString("title"))
            val manifest = JSONObject().put("sourceId",id).put("item",item).put("relativePath",path)
                .put("previousRevision",previous ?: JSONObject.NULL).put("sha256",meta?.sha256).put("sizeBytes",meta?.size ?: item.optJSONObject("metadata")?.optJSONObject("file")?.optLong("sizeBytes") ?: 0)
            val queued = if (meta == null) SyncEnvelopes.source(source,deviceId,item,proof)
                else SyncEnvelopes.file(id,item,previous,path,meta,proof)
            row.put("version",manifest).put("revision",revision).put("signature",signature).put("contentHash",meta?.sha256)
                .put("syncId",queued.id).put("contentPolicy",state(id).optString("policy"))
            listOf("nextPrepareAt","syncFailure","recheck").forEach(row::remove)
            sync.publishFile(queued, publish) { saveRow(id,row) }
            if (!source.syncContinuously && !source.tree) captured(source,lease)
            project(row)
        }
        fun reject(decision: String) = synchronized(lock) {
            if (current()) {
                if (decision == "drop") row.put("gateRejectedSignature",signature(candidate))
                else row.put("quarantine",SourceAdmission.quarantine("upload_review_held"))
                saveRow(id,row)
            }
        }
        try {
            onSelected?.invoke(JSONObject(selected.first))
            if (!synchronized(lock) { current() }) return null
            if (!SourceAdmission.permits(source,candidate,proof)) { reject("hold"); return null }
            if (source.retention == "reference" || item.optBoolean("deleted")) return commit(null) {}
            // Sync-1 only accepts retained original file bytes. Never silently upgrade
            // a transient snapshot grant to archive retention.
            if (source.retention != "archive") { reject("hold"); return null }
            check(unchanged(candidate)) { MoteI18n.text("文件正在变化，稍后重新扫描") }
            val limit = if (source.maxFileMiB > 0) minOf(MAX_BYTES,source.maxFileMiB * 1048576L) else MAX_BYTES
            val generation = SourceRuntime.generation.get()
            return open(candidate).use { input ->
                val guarded = object : java.io.FilterInputStream(input) {
                    var total = 0L
                    override fun read(bytes: ByteArray, off: Int, len: Int): Int {
                        if (cancelled() || generation != SourceRuntime.generation.get() && !permitted(source,lease)) throw SourceLeaseRevoked()
                        val n = super.read(bytes,off,len)
                        if (n > 0) total += n
                        check(total <= limit) { MoteI18n.text("文件超过此来源的大小上限") }
                        return n
                    }
                }
                blobs.stage(guarded) { meta, temp, publish ->
                    check(unchanged(candidate)) { MoteI18n.text("复制期间文件已变化，保留原文件并稍后重试") }
                    val decision = reviewStaged?.invoke(candidate) { temp.inputStream() } ?: "allow"
                    if (decision == "allow") commit(meta,publish) else { reject(decision); null }
                }
            }
        } catch (_: SourceLeaseRevoked) {
            return null
        } catch (e: Exception) {
            synchronized(lock) {
                if (current()) saveRow(id,JSONObject(selected.first).put("nextPrepareAt",now + 60000)
                    .put("syncFailure",JSONObject().put("phase","prepare").put("blocked",false)))
            }
            throw e
        } finally { synchronized(lock) { preparations.remove(preparation) } }
    }

    // Multiple immutable revisions of the same SAF document can be awaiting receipt.
    private fun pendingOriginal(id: String, external: String, revision: String): JSONObject? {
        val key = SyncEnvelopes.key("file",id,external,revision)
        return db.rawQuery("SELECT payload_json FROM sync_items WHERE id=? AND status='pending'",arrayOf(key)).use {
            if (it.moveToFirst()) JSONObject(it.getString(0)) else null
        }
    }
    fun pendingPreview(id: String, external: String, revision: String): Pair<String, Boolean>? = synchronized(lock) {
        val manifest = pendingOriginal(id, external, revision) ?: return@synchronized null
        val mime = manifest.optString("mime")
        if (!mime.startsWith("text/") && mime !in setOf("application/json", "application/xml")) return@synchronized null
        val bytes = if (manifest.getLong("size") == 0L) byteArrayOf() else blobs.fileFor(manifest.getString("blobSha256")).inputStream().use { inputStream -> inputStream.readBytesLimited() }
        val decoder = Charsets.UTF_8.newDecoder().onMalformedInput(java.nio.charset.CodingErrorAction.REPORT).onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
        val input = java.nio.ByteBuffer.wrap(bytes); val output = java.nio.CharBuffer.allocate(100000)
        val completeBytes = bytes.size.toLong() == manifest.getLong("size")
        val decoded = decoder.decode(input, output, completeBytes)
        if (decoded.isError) return@synchronized null
        output.flip(); output.toString() to (completeBytes && decoded.isUnderflow)
    }
    fun exportPending(id: String, external: String, revision: String, output: java.io.OutputStream) = synchronized(lock) {
        val manifest = checkNotNull(pendingOriginal(id, external, revision))
        val hash = MessageDigest.getInstance("SHA-256")
        val total = blobs.fileFor(manifest.getString("blobSha256")).inputStream().use {
            java.security.DigestInputStream(it,hash).copyTo(output)
        }
        check(total == manifest.getLong("size") && hash.digest().joinToString("") { "%02x".format(it) } == manifest.getString("blobSha256"))
        output.flush()
    }
    private fun InputStream.readBytesLimited(): ByteArray {
        val data = ByteArray(400_000)
        var offset = 0
        while (offset < data.size) {
            val n = read(data,offset,data.size-offset)
            if (n < 0) break
            offset += n
        }
        return data.copyOf(offset)
    }
    fun remove(id: String) = synchronized(lock) {
        sync.restrictSource(id,null)
        db.delete("file_catalog","source=?",arrayOf(id))
        db.delete("file_scans","source=?",arrayOf(id))
        LocalStateChanges.changed(records = true, sources = true)
    }
}
