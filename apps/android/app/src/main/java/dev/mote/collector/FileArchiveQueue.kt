package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

/** Local per-file journal. A pending manifest and its bytes never change during retry. */
class FileArchiveQueue(private val directory: File, private val cipher: ByteCipher, private val sourceHost: LocalSourceStore? = null) {
    companion object { const val PART_BYTES = FileTransfer.PART_BYTES; const val MAX_BYTES = FileTransfer.MAX_BYTES; private val lock = SourceRuntime.lock; private val preparations = mutableMapOf<String, String>(); private val progressEntries = mutableMapOf<String, MutableMap<String, FileSyncEntry>>() }
    init {
        synchronized(lock) {
            directory.mkdirs()
            sourceHost?.attachArchiveDirectory(directory)
            // Abandoned attempts have no manifest; active attempts own their cleanup.
            directory.listFiles()?.filter { it.name.startsWith(".staging-") && it.name.removePrefix(".staging-") !in preparations.values }?.forEach { it.deleteRecursively() }
        }
    }
    private fun root(id: String): File { require(id.matches(Regex("[A-Za-z0-9_.:-]{1,128}"))); return File(directory, id) }
    private fun stateFile(id: String) = File(root(id), "state.enc")
    private fun itemFile(id: String, external: String) = File(root(id), "item-${SourceRules.hash(external)}.enc")
    private fun read(file: File) = if (file.exists()) JSONObject(String(cipher.open(file.readBytes()), Charsets.UTF_8)) else JSONObject()
    private fun write(file: File, value: JSONObject) {
        file.parentFile!!.mkdirs()
        val temp = File(file.parentFile, UUID.randomUUID().toString() + ".tmp")
        try { FileOutputStream(temp).use { it.write(cipher.seal(value.toString().toByteArray(Charsets.UTF_8))); it.fd.sync() }; check(temp.renameTo(file)) } finally { temp.delete() }
    }
    fun state(id: String): JSONObject = synchronized(lock) {
        val file = stateFile(id)
        if (!file.exists()) return@synchronized JSONObject().put("transportQueueVersion", LocalDataFormat.VERSION)
        read(file).also { check(it.has("transportQueueVersion") && it.getInt("transportQueueVersion") == LocalDataFormat.VERSION) { MoteI18n.text(LocalDataFormat.RESET_MESSAGE) } }
    }
    private fun progressInventory(id: String): MutableMap<String, FileSyncEntry> = progressEntries.getOrPut(root(id).absolutePath) {
        rows(id).associate { row -> FileSyncEntry.from(row).let { it.key to it } }.toMutableMap()
    }
    internal fun recentRows(source: LocalSource, limit: Int): List<JSONObject> = synchronized(lock) {
        progressInventory(source.id).values.sortedByDescending { it.observedAt }.take(limit).map { entry ->
            presentationRow(source, read(File(root(source.id), "item-${entry.key}.enc")))
        }
    }
    internal fun libraryRows(source: LocalSource, after: String, before: String, cursor: Pair<String, String>?, limit: Int): List<JSONObject> = synchronized(lock) {
        progressInventory(source.id).values.filter { entry ->
            val at = java.time.Instant.parse(entry.observedAt)
            val key = source.id + ":" + entry.key
            at >= java.time.Instant.parse(after) && at < java.time.Instant.parse(before) &&
                (cursor == null || at < java.time.Instant.parse(cursor.first) || at == java.time.Instant.parse(cursor.first) && key > cursor.second)
        }.sortedWith(compareByDescending<FileSyncEntry> { java.time.Instant.parse(it.observedAt) }.thenBy { it.key }).take(limit).map { entry ->
            presentationRow(source, read(File(root(source.id), "item-${entry.key}.enc"))).put("libraryKey", source.id + ":" + entry.key)
        }
    }
    internal fun progress(source: LocalSource, now: Long = System.currentTimeMillis()): FileSyncProgress = synchronized(lock) {
        val sourceKey = root(source.id).absolutePath
        // Read the inventory once per process on a background thread; mutations update only their entry.
        val entries = progressInventory(source.id)
        val active = FileSyncTransfers.get(sourceKey)
        val immediate = !source.tree && !source.syncContinuously
        val counts = entries.values.groupingBy { entry -> (if (immediate) entry.copy(stableAt = 0) else entry).phase(now, active) }.eachCount().toMutableMap()
        counts[FileSyncPhase.BLOCKED] = (counts[FileSyncPhase.BLOCKED] ?: 0) + quarantinedRows(source.id).size
        FileSyncProgress(counts, state(source.id).optBoolean("scanComplete"))
    }
    internal fun presentationRow(source: LocalSource, row: JSONObject): JSONObject = JSONObject(row.toString()).apply {
        put("syncImmediately", !source.tree && !source.syncContinuously)
        FileSyncTransfers.get(root(source.id).absolutePath)?.takeIf { it.key == SourceRules.hash(row.getJSONObject("candidate").getString("externalId")) }?.let { put("syncPhase", it.phase.name) }
    }
    internal fun transferKey(id: String) = root(id).absolutePath
    internal fun recordFailure(source: LocalSource, observed: JSONObject, phase: String, httpStatus: Int? = null, blocked: Boolean = false) = synchronized(lock) {
        if (!permitted(source, sourceLease(source))) return@synchronized
        val path = itemFile(source.id, observed.getJSONObject("candidate").getString("externalId"))
        if (!path.exists()) return@synchronized
        val row = read(path)
        if (signature(row.getJSONObject("candidate")) != signature(observed.getJSONObject("candidate")) || !dirty(row)) return@synchronized
        row.put("syncFailure", JSONObject().put("phase", phase).put("blocked", blocked).put("httpStatus", httpStatus ?: JSONObject.NULL))
        saveRow(source.id, row)
    }
    internal fun clearFailure(id: String, observed: JSONObject) = synchronized(lock) {
        val path = itemFile(id, observed.getJSONObject("candidate").getString("externalId"))
        if (!path.exists()) return@synchronized
        val row = read(path)
        if (row.has("syncFailure") && signature(row.getJSONObject("candidate")) == signature(observed.getJSONObject("candidate"))) {
            row.remove("syncFailure"); saveRow(id, row)
        }
    }
    fun saveState(id: String, state: JSONObject) = synchronized(lock) { check(!state.has("transportQueueVersion") || state.getInt("transportQueueVersion") == LocalDataFormat.VERSION); write(stateFile(id), state.put("transportQueueVersion", LocalDataFormat.VERSION)) }
    internal fun updateState(id: String, mutate: (JSONObject) -> Unit): JSONObject = synchronized(lock) {
        val current = state(id)
        mutate(current)
        write(stateFile(id), current.put("transportQueueVersion", LocalDataFormat.VERSION))
        current
    }
    internal fun row(id: String, external: String): JSONObject = synchronized(lock) { read(itemFile(id, external)) }
    fun candidate(id: String, external: String): JSONObject? = synchronized(lock) { read(itemFile(id, external)).optJSONObject("candidate") }
    fun rows(id: String): List<JSONObject> = synchronized(lock) { root(id).listFiles()?.filter { it.name.startsWith("item-") && it.name.endsWith(".enc") }?.map { read(it) } ?: emptyList() }
    private fun quarantinedRows(id: String): List<JSONObject> = root(id).listFiles()?.filter { it.name.startsWith("quarantine-") && it.extension == "enc" }?.map { read(it) } ?: emptyList()
    private fun spool(id: String, row: JSONObject): File {
        val name = row.getJSONObject("pending").optString("spool", "spool")
        require(name == "spool" || name.matches(Regex("spool-[a-f0-9-]{36}")))
        return File(root(id), name)
    }
    private fun quarantine(id: String, row: JSONObject) {
        if (!row.has("quarantine")) { row.put("quarantine", SourceAdmission.quarantine()); saveRow(id, row) }
    }
    /** Terminal Central 410 forgotten tombstone: immediately releases staged encrypted bytes and
     *  prevents future incremental or full scans from resurrecting the forgotten externalId. */
    internal fun markForgotten(source: LocalSource, observed: JSONObject) = synchronized(lock) {
        val external = observed.getJSONObject("candidate").getString("externalId")
        val path = itemFile(source.id, external)
        if (!path.exists()) return@synchronized
        val row = read(path)
        val staged = if (row.has("pending")) spool(source.id, row) else null
        val retainedHash = row.optJSONObject("pending")?.optJSONObject("manifest")?.optString("sha256")?.takeIf(String::isNotBlank)
            ?: observed.optJSONObject("pending")?.optJSONObject("manifest")?.optString("sha256")?.takeIf(String::isNotBlank)
            ?: row.optString("contentHash").takeIf(String::isNotBlank)
        if (retainedHash != null) row.put("contentHash", retainedHash)
        row.put("forgotten", true).put("forgottenAt", Instant.now().toString())
        row.remove("pending"); row.remove("recheck"); row.remove("nextPrepareAt"); row.remove("syncFailure"); row.remove("snapshotRecovery")
        saveRow(source.id, row)
        staged?.deleteRecursively()
    }
    internal fun reconcileScope(id: String, source: LocalSource?) = synchronized(lock) {
        rows(id).forEach { row ->
            val proof = if (row.has("pending")) row.getJSONObject("pending").optJSONObject("sourceScope") else row.optJSONObject("sourceScope")
            if (dirty(row) && (source == null || !SourceAdmission.permits(source, row.getJSONObject("candidate"), proof))) quarantine(id, row)
        }
    }
    private fun dirty(row: JSONObject): Boolean {
        if (row.optBoolean("forgotten")) return false
        if (row.has("pending")) return true
        if (row.optBoolean("baseline")) return false
        val currentSig = signature(row.getJSONObject("candidate"))
        if (row.optString("gateRejectedSignature") == currentSig) return false
        return row.optBoolean("recheck") || row.optString("signature") != currentSig
    }
    private fun markers(id: String) = root(id).listFiles()?.filter { it.name.matches(Regex("todo-[a-f0-9]{64}")) } ?: emptyList()
    private fun mark(id: String, row: JSONObject) {
        val marker = File(root(id), "todo-" + SourceRules.hash(row.getJSONObject("candidate").getString("externalId")))
        if (dirty(row)) { marker.parentFile!!.mkdirs(); if (!marker.exists()) FileOutputStream(marker).use { it.fd.sync() } } else marker.delete()
    }
    fun saveRow(id: String, row: JSONObject) = synchronized(lock) {
        val external = row.getJSONObject("candidate").getString("externalId"); val state = state(id); val key = SourceRules.hash(external)
        // The marker precedes the journal write; a crash may leave extra work, never conceal pending bytes.
        if (dirty(row)) mark(id, row)
        if (row.has("pending") && !row.has("quarantine")) { state.put("activeKey", key); saveState(id, state) }
        else if (row.has("quarantine") && state.optString("activeKey") == key) { state.remove("activeKey"); saveState(id, state) }
        write(itemFile(id, external), row)
        progressEntries[root(id).absolutePath]?.put(key, FileSyncEntry.from(row))
        LocalStateChanges.changed(records = true, storage = false)
        if (!dirty(row)) mark(id, row)
        if (!row.has("pending") && state.optString("activeKey") == key) { state.remove("activeKey"); saveState(id, state) }
    }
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
    fun assertCurrent(source: LocalSource, row: JSONObject, lease: SourceLease? = sourceLease(source)) = synchronized(lock) {
        check(permitted(source, lease)) { "Source configuration changed or was disabled" }
        check(allowed(source, row.getJSONObject("candidate"))) { "File excluded by current source policy" }
        val current = read(itemFile(source.id, row.getJSONObject("candidate").getString("externalId")))
        check(!current.has("quarantine") && current.optJSONObject("pending")?.toString() == row.optJSONObject("pending")?.toString() && current.has("pending")) { "File policy or pending revision changed" }
        check(SourceAdmission.permits(source, current.getJSONObject("candidate"), current.getJSONObject("pending").optJSONObject("sourceScope"))) { "File admission is no longer authorized" }
    }
    fun configure(source: LocalSource, lease: SourceLease? = sourceLease(source)): JSONObject = synchronized(lock) {
        if (!permitted(source, lease)) throw SourceLeaseRevoked()
        reconcileScope(source.id, source)
        val state = state(source.id)
        fun policy(uri: String?) = SourceRules.hash(listOf(uri, source.tree, source.maxFileMiB, source.extensions, source.excluded, source.retention, source.allowRead, "central-snapshot-v1").joinToString("\u0000"))
        val policy = policy(source.uri)
        if (state.optString("policy") != policy) {
            val previousUri = state.optString("sourceUri").takeIf(String::isNotBlank)
            if (previousUri != null && previousUri != source.uri && SafIdentity.root(previousUri, source.tree) != SafIdentity.root(source.uri, source.tree)) state.remove("initialized")
            state.remove("importCaptured"); state.remove("stack"); state.remove("lastScan")
            state.put("generation", UUID.randomUUID().toString()).put("scanComplete", false)
            state.put("policy", policy)
        }
        rows(source.id).forEach { row ->
            if (row.has("pending") && !SourceAdmission.permits(source, row.getJSONObject("candidate"), row.getJSONObject("pending").optJSONObject("sourceScope"))) quarantine(source.id, row)
            else if (row.has("pending") && !row.has("quarantine") && row.optString("contentPolicy") != policy) { row.put("contentPolicy", policy); saveRow(source.id, row) }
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
    /** Remote IDs only invalidate an already-authorized current local version; no remote path is opened. */
    fun requestSnapshotRecovery(source: LocalSource, items: org.json.JSONArray) = synchronized(lock) {
        require(source.retention == "snapshot" && items.length() <= 200)
        configure(source)
        repeat(items.length()) { index ->
            val item = items.getJSONObject(index); val external = item.getString("externalId")
            val path = itemFile(source.id, external)
            if (path.exists()) {
                val row = read(path)
                if (!row.has("pending") && !row.optBoolean("baseline") && row.optString("revision") == item.getString("revision") && row.optString("contentPolicy") == state(source.id).optString("policy") && allowed(source, row.getJSONObject("candidate"))) {
                    require(item.getString("captureId").matches(Regex("[a-fA-F0-9-]{36}")) && item.getString("sha256").matches(Regex("[a-f0-9]{64}")) && item.getLong("sizeBytes") in 0..MAX_BYTES)
                    Instant.parse(item.getString("observedAt"))
                    row.put("snapshotRecovery", JSONObject(item.toString()).put("candidateSignature", row.optString("signature").ifBlank { row.optJSONObject("snapshotRecovery")?.optString("candidateSignature") ?: "" })); row.remove("signature"); row.remove("nextPrepareAt"); saveRow(source.id, row)
                }
            }
        }
    }
    fun signature(item: JSONObject) = SourceRules.fileSignature(item)
    fun observe(source: LocalSource, item: JSONObject, generation: String, now: Long = System.currentTimeMillis(), lease: SourceLease? = sourceLease(source)) = synchronized(lock) {
        if (!scanCurrent(source, generation, lease)) return@synchronized
        require(allowed(source, item)) { "File excluded by current source policy" }
        SourcePrivacyGate.validate(source, item)
        val path = itemFile(source.id, item.getString("externalId")); var row = read(path)
        // Never revive a Central 410 forgotten tombstone on subsequent incremental or full scans.
        if (row.optBoolean("forgotten")) return@synchronized
        if (row.has("quarantine")) {
            val held = File(root(source.id), "quarantine-" + SourceRules.hash(SourceRules.canonical(row.optJSONObject("pending") ?: row)) + ".enc")
            write(held, row)
            progressEntries.remove(root(source.id).absolutePath)
            row = JSONObject()
        }
        // A fresh authorized observation may create a new privacy representation
        // of an acknowledged file. It never revives a quarantined pending version.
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
            rows(source.id).filter { it.optString("seen") != generation && !it.optBoolean("baseline") && !it.getJSONObject("candidate").optBoolean("deleted") }.map { it.toString() }
        }
        // Absence probes can block in a provider, just like opening a stream.
        val missing = candidates.filter { absent(JSONObject(it).getJSONObject("candidate").getString("externalId")) }
        synchronized(lock) {
            if (!scanCurrent(source, generation, lease)) return false
            missing.forEach { selected ->
                val row = JSONObject(selected); val item = row.getJSONObject("candidate")
                if (read(itemFile(source.id, item.getString("externalId"))).toString() == selected) {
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
        val all = markers(id).sortedBy { it.name }.map { read(File(root(id), "item-${it.name.removePrefix("todo-")}.enc")) } + quarantinedRows(id)
        val items = all.drop(offset).take(limit).map { row ->
            val item = row.optJSONObject("candidate") ?: JSONObject()
            JSONObject().put("name", item.optString("title", item.optString("externalId")))
                .put("size", item.optLong("size")).put("status", LocalContentPresentation.fileStatus(presentationRow(source ?: LocalSource(id = id, name = "", kind = "local-files"), row)))
        }
        JSONObject().put("total", all.size).put("items", JSONArray(items))
    }
    fun pendingCount(id: String): Int = synchronized(lock) { state(id); markers(id).size + quarantinedRows(id).size }
    fun transportReady(id: String, now: Long = System.currentTimeMillis(), stabilityMs: Long = 60000L): Boolean = synchronized(lock) {
        state(id); rows(id).any { !it.has("quarantine") && dirty(it) && now >= it.optLong("nextPrepareAt") && (it.has("pending") || it.getJSONObject("candidate").optString("layer") == "reference" || it.getJSONObject("candidate").optBoolean("deleted") || now - it.optLong("stableSince", now) >= stabilityMs) }
    }
    fun pendingSync(): PendingSync = synchronized(lock) {
        var count = 0; var oldest: Long? = null
        directory.listFiles()?.filter { it.isDirectory && !it.name.startsWith(".staging-") }?.forEach { dir -> val n = pendingCount(dir.name); count += n; if (n > 0) oldest = minOf(oldest ?: Long.MAX_VALUE, dir.lastModified()) }
        PendingSync(count, oldest)
    }
    fun next(id: String): JSONObject? = synchronized(lock) {
        state(id); val state = state(id); var key = state.optString("activeKey")
        if (!key.matches(Regex("[a-f0-9]{64}"))) {
            val pending = rows(id).firstOrNull { it.has("pending") && !it.has("quarantine") } ?: return@synchronized null
            key = SourceRules.hash(pending.getJSONObject("candidate").getString("externalId")); state.put("activeKey", key); saveState(id, state)
        }
        val row = read(File(root(id), "item-$key.enc"))
        if (row.has("pending") && !row.has("quarantine")) row else { state.remove("activeKey"); saveState(id, state); null }
    }
    /** Open is called for archive or transient snapshot bytes, after stability and baseline checks. */
    fun prepare(
        source: LocalSource,
        open: (JSONObject) -> InputStream,
        unchanged: (JSONObject) -> Boolean,
        now: Long = System.currentTimeMillis(),
        anchor: ((String) -> String?)? = null,
        captureImmediately: Boolean = false,
        onSelected: ((JSONObject) -> Unit)? = null,
        lease: SourceLease? = sourceLease(source),
        cancelled: () -> Boolean = { false },
        stabilityMs: Long = 60000L,
        reviewStaged: ((JSONObject, () -> InputStream) -> String)? = null
    ): JSONObject? {
        val attempt = UUID.randomUUID().toString()
        val preparationKey = root(source.id).absolutePath
        if (cancelled()) return null
        val selected = synchronized(lock) {
            if (!permitted(source, lease)) return null
            configure(source, lease)
            next(source.id)?.let { assertCurrent(source, it); return it }
            val row = markers(source.id).asSequence().mapNotNull { marker ->
                val file = File(root(source.id), "item-${marker.name.removePrefix("todo-")}.enc")
                if (!file.exists()) { marker.delete(); null } else read(file).let { row ->
                    if (row.has("quarantine")) null
                    else if (!allowed(source, row.getJSONObject("candidate"))) { quarantine(source.id, row); null }
                    else row.also { if (!dirty(it)) marker.delete() }
                }
            }.firstOrNull { dirty(it) && now >= it.optLong("nextPrepareAt") && (source.retention == "reference" || it.getJSONObject("candidate").optBoolean("deleted") || (captureImmediately && !source.tree && !source.syncContinuously) || now - it.optLong("stableSince", now) >= stabilityMs) } ?: return null
            val state = state(source.id)
            if (preparations.containsKey(preparationKey)) return null
            preparations[preparationKey] = attempt
            Triple(row.toString(), state.getString("policy"), state.getString("generation"))
        }
        val selectedRow = JSONObject(selected.first)
        val spool = File(directory, ".staging-$attempt")
        fun currentLocked(): Boolean = permitted(source, lease) && preparations[preparationKey] == attempt &&
                state(source.id).optString("policy") == selected.second && state(source.id).optString("generation") == selected.third &&
                read(itemFile(source.id, selectedRow.getJSONObject("candidate").getString("externalId"))).toString() == selected.first
        fun current(): Boolean = !cancelled() && synchronized(lock) { currentLocked() }
        val row = JSONObject(selected.first)
        val candidate = row.getJSONObject("candidate")
        val item = JSONObject(candidate.toString()).apply {
            remove("_relativePath")
            remove("_mediaFingerprint")
        }
        try {
            onSelected?.invoke(selectedRow)
            // All callbacks and provider operations run outside the shared metadata lock.
            val anchoredRevision = if (!row.has("revision")) anchor?.invoke(candidate.getString("externalId")) else null
            if (!current()) return null
            anchoredRevision?.let { row.put("revision", it) }
            SourcePrivacyGate.validate(source, item)
            check(spool.mkdirs())
            var size = candidate.optJSONObject("metadata")?.optJSONObject("file")?.optLong("sizeBytes", 0) ?: 0L
            var hash: String? = null
            var stagedParts = 0L
            if (source.retention in setOf("archive", "snapshot") && !item.optBoolean("deleted")) {
                check(unchanged(candidate)) { MoteI18n.text("文件正在变化，稍后重新扫描") }
                val digest = MessageDigest.getInstance("SHA-256"); size = 0; var part = 0L
                open(candidate).use { input ->
                    while (true) {
                        val buffer = ByteArray(PART_BYTES); var length = 0
                        while (length < buffer.size) { if (!current()) throw SourceLeaseRevoked(); val n = input.read(buffer, length, buffer.size - length); if (n < 0) break; if (n == 0) continue; length += n }
                        if (length == 0) break
                        size += length; check(size <= MAX_BYTES && (source.maxFileMiB == 0 || size <= source.maxFileMiB * 1024L * 1024)) { MoteI18n.text("文件超过此来源的大小上限") }
                        val bytes = buffer.copyOf(length); digest.update(bytes)
                        FileOutputStream(File(spool, part.toString())).use { it.write(cipher.seal(bytes)); it.fd.sync() }; part++
                    }
                }
                check(unchanged(candidate)) { MoteI18n.text("复制期间文件已变化，保留原文件并稍后重试") }
                hash = digest.digest().joinToString("") { "%02x".format(it) }
                stagedParts = part
            }
            if (reviewStaged != null && hash != null && stagedParts > 0L) {
                val decision = reviewStaged(candidate) { StagedPartInputStream(spool, stagedParts, cipher) }
                if (decision == "drop") {
                    return synchronized(lock) {
                        if (currentLocked()) {
                            row.put("gateRejectedSignature", signature(candidate))
                            row.put("gateRejectedAt", Instant.now().toString())
                            row.remove("recheck"); row.remove("nextPrepareAt"); row.remove("syncFailure")
                            saveRow(source.id, row)
                        }
                        null
                    }
                }
                if (decision == "hold") {
                    return synchronized(lock) {
                        if (currentLocked()) {
                            row.put("quarantine", SourceAdmission.quarantine("upload_review_held"))
                            row.put("syncFailure", JSONObject().put("phase", "review").put("blocked", true).put("httpStatus", JSONObject.NULL))
                            row.remove("recheck"); row.remove("nextPrepareAt")
                            saveRow(source.id, row)
                        }
                        null
                    }
                }
            }
            if (row.optBoolean("recheck") && hash != null && hash == row.optString("contentHash") && row.optString("signature") == signature(candidate)) {
                return synchronized(lock) {
                    if (currentLocked()) { row.remove("recheck"); saveRow(source.id, row) }
                    null
                }
            }
            if (source.retention == "snapshot" && !item.optBoolean("deleted")) {
                FileSnapshotMetadata.pending(item, hash ?: signature(candidate), source)
            }
            if (item.optBoolean("deleted") && item.optString("layer") == "snapshot") item.put("layer", "reference")
            SourcePrivacyGate.validate(source, item)
            val manifest = JSONObject().put("sourceId", source.id).put("previousRevision", row.optString("revision").takeIf { it.isNotBlank() } ?: JSONObject.NULL)
                .put("item", item).put("relativePath", candidate.optString("_relativePath", item.optString("title"))).put("sizeBytes", size)
            hash?.let { manifest.put("sha256", it) }
            val recovery = row.optJSONObject("snapshotRecovery")
            val matchesRecovery = recovery != null && recovery.optString("candidateSignature") == signature(candidate) && row.optString("contentPolicy") == selected.second && source.retention == "snapshot" && !item.optBoolean("deleted") && hash == recovery.getString("sha256") && size == recovery.getLong("sizeBytes") && row.optString("revision") == recovery.getString("revision")
            val admission = row.optJSONObject("sourceScope") ?: SourceAdmission.capture(source)
            item.put("revision", if (matchesRecovery) recovery!!.getString("revision") else SourceRules.hash(SourceRules.canonical(manifest) + "\u0000" + admission.getString("id")))
            if (matchesRecovery) item.put("observedAt", recovery!!.getString("observedAt"))
            row.put("pending", JSONObject().put("manifest", manifest).put("signature", signature(candidate)).put("sourceScope", admission).put("spool", "spool-$attempt").apply { if (matchesRecovery) put("recoveryCaptureId", recovery!!.getString("captureId")) })
            row.remove("nextPrepareAt"); row.remove("syncFailure"); row.remove("snapshotRecovery"); row.remove("recheck"); row.put("contentPolicy", selected.second)
            if (!current()) return null
            return synchronized(lock) {
                if (!currentLocked()) return@synchronized null
                // Publish complete staged bytes before the immutable manifest journal.
                val published = File(root(source.id), "spool-$attempt")
                root(source.id).mkdirs()
                check(spool.renameTo(published))
                try {
                    saveRow(source.id, row)
                    if (!source.syncContinuously && !source.tree) captured(source, lease)
                    row
                } catch (error: Exception) {
                    // The row may have committed before a later marker failed. Retain
                    // its bytes whenever the durable manifest references this attempt.
                    if (read(itemFile(source.id, candidate.getString("externalId"))).optJSONObject("pending")?.toString() != row.optJSONObject("pending")?.toString()) published.deleteRecursively()
                    throw error
                }
            }
        } catch (error: Exception) {
            if (error !is FileIngressRejection || error.httpStatus != 410) {
                val stillCurrent = current()
                synchronized(lock) {
                    if (stillCurrent && currentLocked()) {
                        val failed = JSONObject(selected.first).put("nextPrepareAt", now + 60000).put("syncFailure", JSONObject().put("phase", "prepare").put("blocked", false))
                        saveRow(source.id, failed)
                    }
                }
            }
            if (error is SourceLeaseRevoked) return null
            throw error
        } finally {
            spool.deleteRecursively()
            synchronized(lock) { if (preparations[preparationKey] == attempt) preparations.remove(preparationKey) }
        }
    }
    fun part(id: String, part: Int): ByteArray = synchronized(lock) { require(part >= 0); cipher.open(File(spool(id, checkNotNull(next(id))), part.toString()).readBytes()) }
    fun acknowledge(id: String, row: JSONObject, ack: JSONObject, origin: String? = null) = synchronized(lock) {
        val pending = row.getJSONObject("pending"); val manifest = pending.getJSONObject("manifest"); val item = manifest.getJSONObject("item")
        val canonicalId = FileUploadConfirmation.canonicalId(id, manifest, ack)
        val current = read(itemFile(id, item.getString("externalId")))
        check(!current.has("quarantine") && current.optJSONObject("pending")?.toString() == pending.toString())
        val staged = spool(id, current)
        if (origin != null) current.put("archiveOrigin", origin)
        current.put("captureId", canonicalId).put("acknowledgedAt", Instant.now().toString()).put("signature", pending.getString("signature")).put("revision", item.getString("revision")).apply { remove("pending"); remove("syncFailure"); remove("nextPrepareAt"); if (manifest.has("sha256")) put("contentHash", manifest.getString("sha256")) else remove("contentHash") }
        saveRow(id, current); saveState(id, state(id).put("lastAcknowledgedAt", Instant.now().toString())); staged.deleteRecursively()
    }
    internal fun acknowledgeExact(source: LocalSource, identity: ItemUploadIdentity, captureId: String): Boolean = synchronized(lock) {
        val row = read(itemFile(source.id,identity.externalId))
        if (row.length()==0) return@synchronized true
        val pending = row.optJSONObject("pending")
        if (pending==null) return@synchronized row.optString("revision")==identity.revision && row.optString("captureId")==captureId
        val manifest = pending.getJSONObject("manifest")
        if (SourceRules.hash(SourceRules.canonical(manifest))!=identity.fingerprint) return@synchronized false
        assertCurrent(source,row)
        acknowledge(source.id,row,FileUploadConfirmation.envelope(identity,captureId),identity.origin)
        true
    }
    /** Preview/export only the immutable saved version, never the provider's current URI. */
    private fun retainedRow(id: String, external: String, revision: String): JSONObject {
        val current = read(itemFile(id, external))
        if (current.optJSONObject("pending")?.optJSONObject("manifest")?.optJSONObject("item")?.optString("revision") == revision) return current
        return quarantinedRows(id).firstOrNull { it.optJSONObject("pending")?.optJSONObject("manifest")?.optJSONObject("item")?.let { item -> item.optString("externalId") == external && item.optString("revision") == revision } == true } ?: JSONObject()
    }
    fun pendingPreview(id: String, external: String, revision: String): Pair<String, Boolean>? = synchronized(lock) {
        val row = retainedRow(id, external, revision); val manifest = row.optJSONObject("pending")?.optJSONObject("manifest") ?: return@synchronized null
        check(manifest.getJSONObject("item").getString("revision") == revision)
        if (!manifest.has("sha256")) return@synchronized null
        val mime = manifest.getJSONObject("item").optString("mimeType")
        if (!mime.startsWith("text/") && mime !in setOf("application/json", "application/xml")) return@synchronized null
        val bytes = if (manifest.getLong("sizeBytes") == 0L) byteArrayOf() else cipher.open(File(spool(id, row), "0").readBytes())
        val decoder = Charsets.UTF_8.newDecoder().onMalformedInput(java.nio.charset.CodingErrorAction.REPORT).onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
        val input = java.nio.ByteBuffer.wrap(bytes); val output = java.nio.CharBuffer.allocate(100000)
        val completeBytes = bytes.size.toLong() == manifest.getLong("sizeBytes")
        val decoded = decoder.decode(input, output, completeBytes)
        if (decoded.isError) return@synchronized null
        output.flip(); output.toString() to (completeBytes && decoded.isUnderflow)
    }
    fun exportPending(id: String, external: String, revision: String, output: java.io.OutputStream) = synchronized(lock) {
        val row = retainedRow(id, external, revision); val manifest = row.getJSONObject("pending").getJSONObject("manifest")
        check(manifest.getJSONObject("item").getString("revision") == revision && manifest.has("sha256"))
        val total = manifest.getLong("sizeBytes"); val hash = MessageDigest.getInstance("SHA-256"); var written = 0L; var index = 0
        while (written < total) {
            val bytes = cipher.open(File(spool(id, row), (index++).toString()).readBytes())
            check(written + bytes.size <= total); output.write(bytes); hash.update(bytes); written += bytes.size
        }
        check(hash.digest().joinToString("") { "%02x".format(it) } == manifest.getString("sha256"))
        output.flush()
    }
    fun remove(id: String) = synchronized(lock) {
        preparations.remove(root(id).absolutePath)
        val pending = rows(id).filter { it.has("pending") }
        pending.forEach { quarantine(id, it) }
        if (pending.isEmpty() && quarantinedRows(id).isEmpty()) root(id).deleteRecursively()
        progressEntries.remove(root(id).absolutePath); LocalStateChanges.changed(records = true, storage = false)
    }
}

/** Streams decrypted bytes sequentially across encrypted staged parts without buffering whole files in memory. */
internal class StagedPartInputStream(
    private val spoolDir: File,
    private val totalParts: Long,
    private val cipher: ByteCipher
) : InputStream() {
    private var nextPart = 0L
    private var current: ByteArray = ByteArray(0)
    private var offset = 0

    private fun ensureBuffer(): Boolean {
        while (offset >= current.size) {
            if (nextPart >= totalParts) return false
            val partFile = File(spoolDir, nextPart.toString())
            nextPart++
            current = cipher.open(partFile.readBytes())
            offset = 0
        }
        return true
    }

    override fun read(): Int {
        if (!ensureBuffer()) return -1
        return current[offset++].toInt() and 0xFF
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        if (!ensureBuffer()) return -1
        val count = minOf(len, current.size - offset)
        System.arraycopy(current, offset, b, off, count)
        offset += count
        return count
    }
}
