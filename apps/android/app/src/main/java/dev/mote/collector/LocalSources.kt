package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

data class LocalSource(
    val id: String = "android-${UUID.randomUUID()}", val name: String, val kind: String,
    val retention: String = if (kind == "local-files" || kind == MediaAlbumSources.KIND) "archive" else "snapshot", val enabled: Boolean = true,
    val calendarId: Long? = null, val uri: String? = null, val tree: Boolean = false,
    val extensions: String = "md,txt,json,csv,ics", val excluded: String = "",
    val daysBefore: Int = 30, val daysAfter: Int = 90, val intervalMinutes: Int = 60, val initialSync: String = "all", val maxFileMiB: Int = 0, val allowRead: Boolean = false,
    val centralProcessingConsent: Boolean = false, val syncContinuously: Boolean = true,
    val description: String = "", val contextVersion: Int = 0, val contextDirty: Boolean = false, val contextTarget: String = ""
) {
    fun validate() {
        require(id.matches(Regex("[A-Za-z0-9_.:-]{1,128}")) && name.isNotBlank() && name.length <= 200) { MoteI18n.text("检查来源名称") }
        require(kind.matches(Regex("[a-z][a-z0-9-]{0,63}(?:\\.[a-z][a-z0-9-]{0,63})*")) && retention in setOf("snapshot", "reference", "archive") && initialSync in setOf("all", "new_only"))
        require(daysBefore in 0..365 && daysAfter in 1..365 && intervalMinutes in 15..1440) { MoteI18n.text("窗口为过去 0–365 天、未来 1–365 天，间隔 15–1440 分钟") }
        SourceAdapters.default.forKind(kind).validateConfiguration(this)
        require(!tree || syncContinuously) { "Folder sources must sync continuously" }
        require(syncContinuously || initialSync == "all") { "One-time file imports require the selected file" }
        require(maxFileMiB >= 0)
        require(description.length <= 12000 && contextVersion >= 0) { MoteI18n.text("资料说明最多 12000 字符") }
        SourceRules.extensions(extensions); SourceRules.patterns(excluded)
    }
    fun json() = JSONObject().put("syncContinuously", syncContinuously).put("centralProcessingConsent", centralProcessingConsent).put("allowRead", allowRead).put("id", id).put("name", name).put("kind", kind).put("retention", retention).put("enabled", enabled)
        .put("calendarId", calendarId).put("uri", uri).put("tree", tree).put("extensions", extensions).put("excluded", excluded)
        .put("maxFileMiB", maxFileMiB).put("initialSync", initialSync).put("daysBefore", daysBefore).put("daysAfter", daysAfter).put("intervalMinutes", intervalMinutes)
        .put("description", description).put("contextVersion", contextVersion).put("contextDirty", contextDirty).put("contextTarget", contextTarget)
    fun registration(deviceId: String) = JSONObject().put("id", id).put("name", name).put("kind", if (kind == MediaAlbumSources.KIND) "local-files" else kind).put("deviceId", deviceId)
        .put("platform", "android").put("initialSync", initialSync).put("retention", retention).put("enabled", true)
    companion object {
        private fun fileLimit(value: JSONObject): Int { val limit = FileTransfer.number(value, "maxFileMiB"); require(limit <= Int.MAX_VALUE); return limit.toInt() }
        private fun contextVersion(value: JSONObject): Int {
            if (!value.has("contextVersion")) return 0
            val version = value.get("contextVersion") as? Number ?: error("contextVersion must be numeric")
            require(version.toDouble() in 0.0..Int.MAX_VALUE.toDouble() && version.toDouble() == version.toInt().toDouble()) { "Invalid source context version" }
            return version.toInt()
        }
        fun from(v: JSONObject) = LocalSource(v.getString("id"), v.getString("name"), v.getString("kind"), v.getString("retention"), v.getBoolean("enabled"),
            if (v.has("calendarId")) v.getLong("calendarId") else null, if (v.has("uri")) v.getString("uri") else null,
            v.getBoolean("tree"), v.getString("extensions"), v.getString("excluded"),
            v.getInt("daysBefore"), v.getInt("daysAfter"), v.getInt("intervalMinutes"), v.getString("initialSync"), fileLimit(v), v.getBoolean("allowRead"), if (!v.has("centralProcessingConsent")) false else v.get("centralProcessingConsent") as? Boolean ?: error(MoteI18n.text("来源上传确认必须为布尔值")), if (v.has("syncContinuously")) v.get("syncContinuously") as? Boolean ?: error("syncContinuously must be boolean") else true,
            if (v.has("description")) v.get("description") as? String ?: error("description must be text") else "",
            contextVersion(v),
            if (v.has("contextDirty")) v.get("contextDirty") as? Boolean ?: error("contextDirty must be boolean") else false,
            if (v.has("contextTarget")) v.get("contextTarget") as? String ?: error("contextTarget must be text") else "").also { it.validate() }
    }
}

/** Literal path patterns with only '*' wildcard; includes newlines and avoids regex backtracking. */
class SourcePathPattern(private val pattern: String) {
    fun matches(value: String): Boolean {
        var offset = 0; var p = 0; var star = -1; var retry = 0
        while (offset < value.length) {
            when {
                p < pattern.length && pattern[p] == '*' -> { star = p++; retry = offset }
                p < pattern.length && pattern[p] == value[offset] -> { p++; offset++ }
                star >= 0 -> { p = star + 1; offset = ++retry }
                else -> return false
            }
        }
        while (p < pattern.length && pattern[p] == '*') p++
        return p == pattern.length
    }
}

object SourceRules {
    const val FILE_BYTES = 100 * 1024
    const val SCAN_ITEMS = 200
    const val SCAN_BYTES = 4 * 1024 * 1024
    fun hash(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    fun target(server: String, token: String) = hash(server.trim().trimEnd('/') + "\u0000" + token)
    fun extensions(value: String): Set<String> = value.split(',').map { it.trim().lowercase() }.filter { it.isNotBlank() }.toSet().also {
        require(it.isNotEmpty() && it.size <= 20 && it.all { v -> v.matches(Regex("[a-z0-9]{1,12}")) }) { MoteI18n.text("扩展名使用逗号分隔，如 md,txt,json,csv,ics") }
    }
    fun patterns(value: String): List<SourcePathPattern> = value.lines().filter { it.isNotBlank() }.also {
        require(it.size <= 40 && it.all { v -> v.length <= 200 }) { MoteI18n.text("排除路径最多 40 行，每行 200 字符") }
    }.map { SourcePathPattern(it) }
    fun include(path: String, source: LocalSource): Boolean = path.substringAfterLast('.', "").lowercase() in extensions(source.extensions) && patterns(source.excluded).none { it.matches(path) }
    fun utf8(bytes: ByteArray): String {
        require(bytes.size <= FILE_BYTES) { MoteI18n.text("文件超过 100 KiB") }
        val text = Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
        require(!text.contains('\u0000') && text.length <= 100000) { MoteI18n.text("只支持 UTF-8 文本，最多 100000 字符") }
        return text.removePrefix("\uFEFF")
    }
    fun canonical(value: Any?): String = when (value) {
        is JSONObject -> value.keys().asSequence().toList().sorted().joinToString(",", "{", "}") { JSONObject.quote(it) + ":" + canonical(value.get(it)) }
        is JSONArray -> (0 until value.length()).joinToString(",", "[", "]") { canonical(value.get(it)) }
        null, JSONObject.NULL -> "null"
        is String -> JSONObject.quote(value)
        else -> value.toString()
    }
    fun fileSignature(item: JSONObject) = hash(canonical(JSONObject(item.toString()).apply { remove("observedAt"); remove("revision") }))
    fun contentHash(body: JSONObject): String = hash(canonical(JSONObject(body.toString()).apply { remove("observedAt"); remove("revision") }))
    fun withinWindow(body: JSONObject, from: Long?, until: Long?): Boolean {
        if (from == null || until == null) return true
        val calendar = body.optJSONObject("calendar") ?: return false
        return Instant.parse(calendar.getString("start")).toEpochMilli() < until && Instant.parse(calendar.getString("end")).toEpochMilli() >= from
    }
}

data class SourceScan(val items: List<JSONObject>, val complete: Boolean, val observedAt: String, val from: Long? = null, val until: Long? = null, val skipped: Int = 0)

/** A process-local permission to publish work for one exact source configuration. */
class SourceLease internal constructor(internal val hostKey: String, val source: LocalSource, val revision: Long)
// Both stores use this one metadata lock: config validation and queue publication
// cannot race, and there is no source-lock/archive-lock inversion. Provider I/O
// must never hold it. Configuration remains the durable authority after restart.
internal object SourceRuntime {
    val lock = Any()
    val revisions = mutableMapOf<String, Long>()
    val generation = java.util.concurrent.atomic.AtomicLong()
}
internal class SourceLeaseRevoked : IllegalStateException("Source configuration changed or was disabled")

/** Local snapshots plus immutable pending revisions. State changes are atomic and ACKs target-specific. */
class LocalSourceStore(private val directory: File, private val cipher: ByteCipher, internal val sync: SyncQueueStore, internal val deviceId: String) {
    internal var onMutation: (() -> Unit)? = null
    init { directory.mkdirs() }
    fun sources(): List<LocalSource> = synchronized(lock) {
        val array = read(File(directory, "config.enc")).optJSONArray("sources") ?: JSONArray()
        (0 until array.length()).map { LocalSource.from(array.getJSONObject(it)) }
    }
    private fun runtimeKey(id: String) = directory.absolutePath + ":" + id
    private fun reconcile(id: String, source: LocalSource?) {
        SourceRuntime.generation.incrementAndGet()
        sync.restrictSource(id, source)
    }
    internal fun lease(source: LocalSource): SourceLease? = synchronized(lock) {
        if (!source.enabled || sources().none { it == source }) null
        else SourceLease(runtimeKey(source.id), source, SourceRuntime.revisions[runtimeKey(source.id)] ?: 0L)
    }
    internal fun current(lease: SourceLease): Boolean = synchronized(lock) {
        lease.hostKey == runtimeKey(lease.source.id) && lease.source.enabled && sources().any { it == lease.source } &&
            (SourceRuntime.revisions[runtimeKey(lease.source.id)] ?: 0L) == lease.revision
    }
    private fun invalidate(id: String) {
        val key = runtimeKey(id); SourceRuntime.revisions[key] = (SourceRuntime.revisions[key] ?: 0L) + 1
    }
    fun save(source: LocalSource) = synchronized(lock) {
        source.validate(); val all = sources().toMutableList(); val old = all.find { it.id == source.id }
        if (old != source) invalidate(source.id)
        if (old != source) reconcile(source.id, source)
        all.removeAll { it.id == source.id }; all.add(source)
        write(File(directory, "config.enc"), JSONObject().put("sources", JSONArray(all.map { it.json() })))
    }
    /** Apply the action shown to the owner; a stale Pause button must never resume a source. */
    fun setEnabled(id: String, enabled: Boolean): Boolean = synchronized(lock) {
        val current = sources().find { it.id == id } ?: return@synchronized false
        if (current.enabled != enabled) save(current.copy(enabled = enabled))
        true
    }
    /** Context ACKs only update metadata. A concurrent edit remains pending and never loses its draft. */
    fun confirmContext(expected: LocalSource, target: String, snapshot: SourceContextSnapshot): LocalSource? = synchronized(lock) {
        if (sources().find { it.id == expected.id } != expected) return@synchronized null
        val next = expected.copy(description = snapshot.description, contextVersion = snapshot.version, contextDirty = false, contextTarget = target)
        save(next)
        val state = facts(next.id); state.remove("contextConflict"); write(file(next.id), state)
        next
    }
    fun contextConflict(id: String, snapshot: SourceContextSnapshot) = synchronized(lock) {
        if (sources().none { it.id == id && it.enabled }) return@synchronized
        val state = facts(id); state.put("contextConflict", snapshot.json()).put("status", "context-conflict"); write(file(id), state)
    }
    fun remove(id: String) = synchronized(lock) {
        invalidate(id)
        reconcile(id, null)
        write(File(directory, "config.enc"), JSONObject().put("sources", JSONArray(sources().filterNot { it.id == id }.map { it.json() })))
    }

    private fun facts(id: String) = read(file(id))
    fun state(id: String): JSONObject = synchronized(lock) {
        val value = facts(id)
        val pending = JSONArray()
        val revoked = JSONArray()
        sync.db.rawQuery("""SELECT payload_json,hold FROM sync_items WHERE source_id=? AND kind='source_item'
            AND status='pending' ORDER BY created_at_ms,rowid""",arrayOf(id)).use { c ->
            while (c.moveToNext()) {
                val item = JSONObject(c.getString(0)).getJSONObject("item")
                if (c.getString(1) == "revoked") revoked.put(JSONObject().put("item", item))
                else pending.put(item)
            }
        }
        value.put("pending", pending).put("quarantine", revoked)
        sync.lastReceiptAt(id)?.let { value.put("lastAcknowledgedAt", it) }
        value
    }
    fun status(id: String, code: String, at: String = Instant.now().toString(), lease: SourceLease? = null) = synchronized(lock) {
        if (sources().none { it.id == id } || lease != null && (lease.source.id != id || !current(lease))) return@synchronized
        require(code in setOf("ready", "scanned", "partial", "synced", "offline", "permission", "paused", "configuration", "storage", "provider", "http", "ack", "consent", "context-conflict", "context-http"))
        val state = facts(id); state.put("status", code).put("statusAt", at); write(file(id), state)
    }
    fun pendingSync(): PendingSync {
        val counts = sync.metrics.snapshot()
        val updates = sources().count { it.enabled && it.contextDirty }
        return PendingSync(counts.sourcePending,counts.oldestAt,updates)
    }

    fun requeueRetained(origin: String): Int = synchronized(lock) {
        require(origin.isNotBlank())
        sync.edit { db ->
            sources().filter { it.enabled }.sumOf { source ->
                db.compileStatement("""UPDATE sync_items SET status='pending',acked_at_ms=NULL,batch_id=NULL
                    WHERE source_id=? AND status='acked' AND origin=? AND hold IS NULL""").use {
                    it.bindString(1, source.id); it.bindString(2,origin.trimEnd('/')); it.executeUpdateDelete()
                }
            }
        }
    }
    fun scan(source: LocalSource, result: SourceScan, lease: SourceLease? = lease(source)) = synchronized(lock) {
        if (lease == null || lease.source != source || !current(lease)) return@synchronized
        result.items.forEach { SourcePrivacyGate.validate(source, it) }
        val state = facts(source.id); val current = state.optJSONObject("current") ?: JSONObject(); val pending = mutableListOf<SyncQueueItem>()
        val baseline = state.optJSONArray("baseline") ?: JSONArray()
        if (source.initialSync == "new_only" && !state.optBoolean("initialized") && current.length() == 0) {
            val ids = (0 until baseline.length()).map { baseline.getString(it) }.toMutableSet()
            result.items.forEach { ids.add(it.getString("externalId")) }
            state.put("baseline", JSONArray(ids.toList())).put("initialized", result.complete).put("scanComplete", result.complete).put("lastScan", result.observedAt)
            write(file(source.id), state); return@synchronized
        }
        val ignored = if (source.initialSync == "new_only") (0 until baseline.length()).map { baseline.getString(it) }.toSet() else emptySet()
        if (source.initialSync == "all") state.remove("baseline")
        if (result.complete) state.put("initialized", true)

        val seen = mutableSetOf<String>()
        fun accept(input: JSONObject) {
            val body = JSONObject(input.toString()); val external = body.getString("externalId"); require(external.length <= 1000)
            val hash = SourceRules.contentHash(body); val previous = current.optJSONObject(external)
            if (previous?.optString("hash") == hash) {
                val key = SyncEnvelopes.key("source_item",source.id,external,previous.getJSONObject("body").getString("revision"))
                if (sync.receipt(key)?.hold != "revoked") return
            }
            // The predecessor distinguishes deletion/restoration with identical original content.
            body.put("revision", SourceRules.hash(hash + ":" + (previous?.getJSONObject("body")?.optString("revision") ?: "")))
            val proof = SourceAdmission.capture(source, result.observedAt)
            pending += SyncEnvelopes.source(source,deviceId,body,proof)
            current.put(external, JSONObject().put("hash", hash).put("body", body).put("sourceScope", proof))
        }
        result.items.forEach { body -> seen.add(body.getString("externalId")); if (body.getString("externalId") !in ignored) accept(body) }
        if (result.complete) for (external in current.keys().asSequence().toList()) {
            val previous = current.getJSONObject(external).getJSONObject("body")
            if (external !in seen && !previous.optBoolean("deleted") && SourceRules.withinWindow(previous, result.from, result.until)) {
                val deleted = JSONObject().put("externalId", external).put("observedAt", result.observedAt).put("title", "").put("text", "")
                    .put("kind", previous.getString("kind")).put("layer", previous.getString("layer")).put("deleted", true)
                if (previous.getString("kind") == "file") {
                    val known = previous.optJSONObject("metadata")?.optJSONObject("file")?.let { JSONObject(it.toString()) } ?: JSONObject()
                    known.put("deletionObservedAt", result.observedAt)
                    deleted.put("metadata", JSONObject().put("version", 1).put("file", known))
                    if (previous.has("modifiedAt")) deleted.put("modifiedAt", previous.getString("modifiedAt"))
                }
                accept(deleted)
            }
        }
        // Publish first. A process death before the scanner checkpoint can only repeat
        // the same content/predecessor key, never skip a revision.
        if (pending.isNotEmpty()) sync.enqueueBatch(pending)
        state.put("current", current).put("lastScan", result.observedAt)
            .put("status", if (result.complete) "scanned" else "partial")
            .put("skipped", result.skipped).put("scanComplete", result.complete)
        write(file(source.id), state)
    }
    private fun file(id: String): File { require(id.matches(Regex("[A-Za-z0-9_.:-]{1,128}"))); return File(directory, "source-$id.enc") }
    private fun read(file: File) = if (file.exists()) JSONObject(String(cipher.open(file.readBytes()), Charsets.UTF_8)) else JSONObject()
    private fun write(file: File, body: JSONObject) = writeBytes(file, cipher.seal(body.toString().toByteArray(Charsets.UTF_8)))
    private fun writeBytes(file: File, bytes: ByteArray) {
        val temp = File(directory, "${UUID.randomUUID()}.tmp")
        try { FileOutputStream(temp).use { it.write(bytes); it.fd.sync() }; check(temp.renameTo(file)) { MoteI18n.text("无法保存来源状态") }; onMutation?.invoke() } finally { temp.delete() }
    }
    companion object { private val lock = SourceRuntime.lock }
}
