package dev.mote.collector

import android.content.Context
import org.json.JSONObject
import org.json.JSONArray
import java.time.Instant
import java.util.Base64
import java.util.UUID

fun Context.queue() = CaptureStore(SyncQueueStore.get(this), SyncBlobStore(this), Settings(this).dataOrigin())

/** Retained-library view over sync_items. Owner decisions never travel on the wire. */
class CaptureStore(
    internal val queue: SyncQueueStore,
    private val blobs: SyncBlobStore,
    val archiveOrigin: String = "",
    private val shelf: Boolean = false,
) {
    private val db get() = queue.db
    private val where = "kind='capture' AND shelved=" + if (shelf) 1 else 0
    fun decisionShelf() = CaptureStore(queue, blobs, archiveOrigin, true)

    companion object {
        private val localFields = listOf("_archiveOrigin", "_archiveAcknowledgment", "_centralDerived", "_reviewHeld",
            "_uploaded", "_archiveMissing", "_uploadConflict", ReleasedCapture.FIELD)
        private fun isDuplicate(event: JSONObject): Boolean {
            val dedupe = event.optJSONObject("metadata")?.optJSONObject("capture")?.optJSONObject("deduplication") ?: return false
            return event.optString("source") == "screen" && dedupe.optBoolean("duplicate") &&
                dedupe.optString("mode") in setOf("exact", "conservative", "balanced", "aggressive") &&
                event.optString("ocrText").isEmpty() && event.optJSONObject("ocr")?.optString("status") == "disabled" &&
                !event.has("imageMime") && !event.has("imageBase64")
        }
        internal fun validate(event: JSONObject, image: ByteArray?) {
            LocalDataFormat.validateEvent(event)
            require(!event.has("imageBase64") && !event.has("blobSha256") && !event.has("kind") && event.keys().asSequence().none { it.startsWith("_") })
            if (image != null) require(image.isNotEmpty() && event.optString("imageMime").isNotBlank())
            require(!event.getJSONObject("privacy").optBoolean("excluded")) { "Excluded captures must never be queued" }
            fun requireAppName(value: JSONObject) {
                if (value.optString("appId").isNotEmpty()) require(value.opt("appName") is String && value.getString("appName").isNotBlank() && value.getString("appName").length <= 200) { MoteI18n.text("应用标识必须同时包含应用名称") }
            }
            requireAppName(event)
            event.optJSONObject("metadata")?.optJSONObject("media")?.optJSONArray("sessions")?.let { sessions ->
                for (i in 0 until sessions.length()) requireAppName(sessions.getJSONObject(i))
            }
            require(UUID.fromString(event.getString("id")).toString() == event.getString("id"))
            Instant.parse(event.getString("capturedAt"))
            val source = event.optString("source", "screen")
            if (image == null) require((source in setOf("note", "activity", "media", "notification", "device_event", "ui_page") || isDuplicate(event)) && !event.has("imageMime") && !event.has("imageBase64")) { "Only notes, activity or media can omit images" }
            if (source == "activity") {
                require(image == null && event.getJSONObject("privacy").optString("collection") == "activity" && event.optString("appId").isNotBlank())
                require(listOf("ocrText", "title", "windowTitle", "mood", "provenance", "imageMime", "imageBase64").none(event::has)) { "Activity must not contain content" }
                event.optJSONObject("metadata")?.optJSONObject("capture")?.let { require(it.keys().asSequence().all { key -> key == "intervalMs" }) }
            }
            if (source == "ui_page") { require(image == null); UiPageRules.validateEvent(event) }
            if (source in SystemEventRules.sources) { require(image == null); SystemEventRules.validate(event) }
            if (source == "media") { require(image == null); MediaPrivacy.validateEvent(event) }
            if (source == "activity") event.optJSONObject("metadata")?.optJSONObject("media")?.optJSONArray("sessions")?.let { sessions ->
                for (i in 0 until sessions.length()) require(MediaPrivacy.contentKeys.none(sessions.getJSONObject(i)::has))
            }
        }
    }

    fun enqueue(rawEvent: JSONObject, image: ByteArray?, reviewHeld: Boolean = false, dependencies: List<String> = emptyList()): String {
        check(!shelf)
        validate(rawEvent, image)
        val event = CaptureMetadata.event(rawEvent)
        val id = event.getString("id")
        val at = event.getString("capturedAt")
        val summary = JSONObject().put("id", id).put("capturedAt", at)
            .put("lastCapturedAt", event.optJSONObject("stateSeries")?.optJSONArray("samples")?.let { it.optJSONObject(it.length()-1)?.optString("at") } ?: at)
            .put("source", event.optString("source", "screen")).put("appId", event.optString("appId"))
            .put("appName", event.optString("appName"))
        val hold = when {
            reviewHeld -> "review"
            dependencies.isNotEmpty() -> "attachments"
            else -> null
        }
        if (dependencies.isNotEmpty()) summary.put("dependencies", JSONArray(dependencies))
        val local = SyncLocal(summary = summary.toString(), hold = hold, origin = archiveOrigin.ifBlank { null },
            capturedAt = Instant.parse(at).toEpochMilli(), channel = summary.getString("source"),
            lastCapturedAt = Instant.parse(summary.getString("lastCapturedAt")).toEpochMilli())
        fun item(meta: BlobMeta?) = SyncQueueItem(id, "capture",
            event.put("kind", "capture").put("blobSha256", meta?.sha256).toString(),
            blobSha256 = meta?.sha256, blobSize = meta?.size ?: 0L, hasMedia = meta != null ||
                dependencies.isNotEmpty() || event.optJSONObject("metadata")?.has("attachments") == true, local = local)
        val inserted = if (image == null) queue.enqueue(item(null))
            else image.inputStream().use { queue.enqueueWithBlob(blobs, it) { meta -> item(meta) } }
        if (!inserted) {
            val existing = requireNotNull(original(id))
            val expected = JSONObject(event.toString()).apply { remove("kind"); put("_blob", remove("blobSha256")) }
            if (dependencies.isNotEmpty()) existing.optJSONObject("metadata")?.remove("attachments")
            check(CaptureUploadVersion.of(existing) == CaptureUploadVersion.of(expected)) { MoteI18n.text("备份中存在同 ID 内容冲突，未导入") }
        }
        if (dependencies.isNotEmpty()) queue.resolveWaitingNotes()
        return id
    }

    private fun original(id: String): JSONObject? = db.rawQuery("""
        SELECT payload_json,origin,status,acked_at_ms,hold,derived FROM sync_items WHERE id=? AND $where
    """.trimIndent(), arrayOf(id)).use { row ->
        if (!row.moveToFirst()) return null
        JSONObject(row.getString(0)).apply {
            remove("kind")
            put("_blob", remove("blobSha256"))
            val origin = row.getString(1)
            if (!origin.isNullOrBlank()) put("_archiveOrigin", origin)
            if (row.getString(2) == "acked") {
                put("_uploaded", true)
                if (!origin.isNullOrBlank() && !has(ReleasedCapture.FIELD)) {
                    put("_archiveAcknowledgment", JSONObject().put("at", row.getLong(3))
                        .put("origin", origin).put("version", CaptureUploadVersion.of(this)))
                }
            }
            when (row.getString(4)) {
                "review" -> put("_reviewHeld", true).put("_uploadConflict", true)
                "missing", "released_missing" -> put("_archiveMissing", true)
            }
            row.getString(5)?.let { put("_centralDerived", JSONObject(it)) }
        }
    }

    private fun display(original: JSONObject): JSONObject {
        val release = original.optJSONObject(ReleasedCapture.FIELD)
        val event = if (release != null) ReleasedCapture.light(original, release) else original
        release?.let { event.put("localContentRelease", JSONObject(it.toString())) }
        original.optJSONObject("_archiveAcknowledgment")?.let { event.put("archiveAcknowledgment", JSONObject(it.toString())).put("receivedAt", java.time.Instant.ofEpochMilli(it.getLong("at")).toString()) }
        val hash = event.optString("_blob")
        event.put("sizeBytes", event.optString("ocrText").toByteArray().size.toLong() + if (hash.matches(Regex("[a-f0-9]{64}"))) blobs.fileFor(hash).length() else 0L)
        event.put("retainedUntil", 0L)
        event.put("hasImage", event.optString("_blob").isNotBlank()).put("uploaded", event.optBoolean("_uploaded"))
        if (event.optBoolean("_uploadConflict")) event.put("syncError", "upload_conflict")
        if (original.optBoolean("_archiveMissing")) event.put("syncError", "archive_missing").put("ocr", JSONObject().put("status", "failed"))
        event.optJSONObject("_centralDerived")?.let { result ->
            event.put("centralProcessing", result.optJSONArray("perceptionJobs"))
            if (result.optJSONObject("ocr")?.optString("status") == "completed") {
                event.put("ocrText", result.optString("textPreview")); event.put("ocr", result.getJSONObject("ocr"))
                event.put("centralTextLength", result.optInt("textLength")); event.put("centralPreview", true)
            }
        }
        event.remove("_blob"); localFields.forEach(event::remove)
        return event
    }
    fun capture(id: String) = original(id)?.let(::display)
    private fun imageFor(event: JSONObject): ByteArray? = event.optString("_blob").takeIf(String::isNotEmpty)?.let { hash ->
        blobs.fileFor(hash).readBytes().also { bytes ->
            check(java.security.MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) } == hash) {
                MoteI18n.text("图片校验失败，原记录已保留")
            }
        }
    }
    fun image(id: String) = original(id)?.let(::imageFor)
    fun archiveRecord(id: String) = original(id)?.let { it to imageFor(it) }
    internal fun captureExactVersion(id: String, version: String) = original(id)?.takeIf { CaptureUploadVersion.of(it) == version }?.let {
        it.remove("_centralDerived")
        val bytes = imageFor(it)
        display(it) to bytes
    }
    fun thumbnail(id: String): ByteArray? = db.rawQuery("SELECT thumbnail FROM sync_items WHERE id=? AND $where", arrayOf(id)).use {
        if (it.moveToFirst()) it.getBlob(0) else null
    }
    fun cacheThumbnail(id: String, bytes: ByteArray) {
        require(bytes.size <= 256 * 1024)
        db.execSQL("UPDATE sync_items SET thumbnail=? WHERE id=? AND $where AND blob_sha256 IS NOT NULL", arrayOf(bytes,id))
    }
    fun cacheCentralDerived(item: JSONObject) {
        db.execSQL("UPDATE sync_items SET derived=? WHERE id=? AND $where AND status='acked' AND origin=? AND hold IS NULL",
            arrayOf(item.toString(), item.getString("id"), archiveOrigin))
    }

    fun inventory() = queue.metrics.snapshot().let { if (shelf) it.shelf else it.active }
    fun depth() = inventory().records
    fun anyStored() = depth() > 0
    fun diskBytes() = inventory().diskBytes
    fun syncInventory() = inventory().run {
        JSONObject().put("retained", records).put("pending", pending).put("blocked", blocked)
            .put("awaitingOcr", 0).put("uploadedRetained", count("status='acked'"))
    }
    private fun count(filter: String) = db.compileStatement("SELECT count(*) FROM sync_items WHERE $where AND $filter").use { it.simpleQueryForLong().toInt() }
    fun hasPendingConnectionWork() = db.compileStatement(
        "SELECT EXISTS(SELECT 1 FROM sync_items WHERE shelved=" + (if (shelf) 1 else 0) + " AND (status!='acked' OR hold IN ('review','missing')))"
    ).use { it.simpleQueryForLong() != 0L }
    fun hasUnboundRecords() = count("origin IS NULL") > 0
    fun pinRetainedOrigin(origin: String) {
        require(origin.isNotBlank())
        check(!hasPendingConnectionWork())
        db.execSQL("UPDATE sync_items SET origin=? WHERE origin IS NULL AND status='acked'", arrayOf(origin))
    }
    fun syncIds(after: String? = null, limit: Int = 100) = ids("AND (origin IS NULL OR origin=?) AND id>? ORDER BY id LIMIT ?",
        arrayOf(archiveOrigin,after.orEmpty(),limit.toString()))
    fun requeueRetained(): Int = queue.edit {
        it.compileStatement("UPDATE sync_items SET status='pending',acked_at_ms=NULL,batch_id=NULL WHERE $where AND status='acked' AND origin=? AND hold IS NULL").use { stmt ->
            stmt.bindString(1,archiveOrigin); stmt.executeUpdateDelete()
        }
    }
    fun holdForReview(id: String) = hold(id,"review")
    fun archiveMissing(id: String) = queue.edit {
        it.execSQL("""UPDATE sync_items SET hold=CASE WHEN hold='released' THEN 'released_missing' ELSE 'missing' END
            WHERE id=? AND $where AND (hold IS NULL OR hold='released')""", arrayOf(id))
    }
    private fun hold(id: String, reason: String) = queue.edit {
        it.execSQL("UPDATE sync_items SET hold=? WHERE id=? AND $where AND hold IS NULL", arrayOf(reason,id))
    }
    fun retryConflict(id: String) = queue.edit { db ->
        db.compileStatement("UPDATE sync_items SET hold=NULL WHERE id=? AND $where AND hold='review' AND (origin IS NULL OR origin=?)").use {
            it.bindString(1,id); it.bindString(2,archiveOrigin); it.executeUpdateDelete() > 0
        }
    }

    private fun ids(clause: String = "", args: Array<String>? = null) = db.rawQuery(
        "SELECT id FROM sync_items WHERE $where $clause", args
    ).use { c -> buildList { while(c.moveToNext()) add(c.getString(0)) } }
    fun dedupeIds() = ids()
    private fun metadata(clause: String = "", args: Array<String>? = null) = db.rawQuery("""
        SELECT local_json,blob_sha256,payload_bytes,created_at_ms,status,hold,blob_size
        FROM sync_items WHERE $where AND local_json IS NOT NULL $clause
    """.trimIndent(), args).use { c ->
        buildList {
            while (c.moveToNext()) add(JSONObject(c.getString(0)).apply {
                remove("dependencies")
                put("blob", c.getString(1).orEmpty()).put("hasImage", !c.isNull(1))
                put("bytes", c.getLong(2)).put("modified", c.getLong(3)).put("uploaded", c.getString(4) == "acked")
                put("blocked", c.getString(5) in setOf("review","missing")).put("sizeBytes", c.getLong(6))
            })
        }
    }
    fun dedupeRow(id: String) = metadata("AND id=?",arrayOf(id)).firstOrNull()
    fun latestCapturedAt() = metadata().groupBy { it.getString("source") }.mapValues { (_, rows) -> rows.maxOf { it.getString("capturedAt") } }
    fun pendingPage(offset: Int = 0, limit: Int = 30): JSONObject {
        require(offset >= 0 && limit in 1..60)
        val filter = "(status='pending' OR hold IN ('review','missing'))"
        val items = metadata("AND $filter ORDER BY created_at_ms,rowid LIMIT ? OFFSET ?", arrayOf(limit.toString(),offset.toString()))
        items.forEach { it.put("status", if (it.optBoolean("blocked")) MoteI18n.text("需处理") else MoteI18n.text("等待上传")) }
        return JSONObject().put("total", count(filter)).put("items", JSONArray(items))
    }
    fun syncIssues(limit: Int = 20) = metadata("AND hold IN ('review','missing') LIMIT ?",arrayOf(limit.toString())).map {
        val review = original(it.getString("id"))?.optBoolean("_reviewHeld") == true
        it.put("reviewHeld", review).put("retryable",review)
            .put("reason", if (review) MoteI18n.text("上传审查待复核") else MoteI18n.text("中央不可用 / 已删除"))
    }
    fun resolveDedupe(id: String, hash: String, referenceId: String?, referenceHash: String?, destination: CaptureStore?): Boolean =
        synchronized(queue.writer) {
            if (original(id)?.optString("_blob") != hash) return false
            if (referenceId != null) {
                require(referenceId != id)
                if (original(referenceId)?.optString("_blob") != referenceHash) return false
                requireNotNull(image(referenceId))
            }
            if (destination != null) {
                require(destination.queue === queue && destination.shelf != shelf)
                val event = requireNotNull(original(id))
                if (!destination.shelf && event.has("_archiveOrigin") && event.getString("_archiveOrigin") != destination.archiveOrigin) return false
                requireNotNull(imageFor(event))
                queue.edit { it.execSQL("UPDATE sync_items SET shelved=? WHERE id=? AND $where",arrayOf<Any>(if (shelf) 0 else 1,id)) }
            } else {
                queue.edit { it.delete("sync_items", "id=? AND $where",arrayOf(id)) }
                unlinkUnused(hash)
            }
            true
        }

    private fun unlinkUnused(hash: String) {
        if (hash.isBlank()) return
        db.compileStatement("SELECT EXISTS(SELECT 1 FROM sync_items WHERE blob_sha256=?)").use {
            it.bindString(1,hash)
            if (it.simpleQueryForLong() == 0L) check(!blobs.fileFor(hash).exists() || blobs.delete(hash))
        }
    }
    internal fun releaseContent(id: String, expectedVersion: String, libraryVersion: String, authorize: () -> Unit) = synchronized(queue.writer) {
        authorize()
        check(!shelf)
        val event = requireNotNull(original(id))
        val ack = event.getJSONObject("_archiveAcknowledgment")
        check(archiveOrigin.isNotBlank() && ack.getString("origin") == archiveOrigin && ack.getString("version") == expectedVersion)
        require(libraryVersion.matches(syncBlobHash))
        val release = event.optJSONObject(ReleasedCapture.FIELD) ?: JSONObject().put("at", System.currentTimeMillis())
            .put("version", expectedVersion).put("libraryVersion", libraryVersion).put("pending", true)
            .put("imageSha256", event.opt("_blob"))
        if (!release.getBoolean("pending")) return@synchronized
        fun persist() {
            val json = ReleasedCapture.light(event, release).toString()
            authorize()
            queue.edit { database ->
                val n = database.compileStatement("""UPDATE sync_items SET payload_json=?,payload_bytes=?,blob_sha256=NULL,blob_size=0,
                    derived=NULL,thumbnail=NULL,hold='released' WHERE id=? AND status='acked' AND (hold IS NULL OR hold='released') AND $where""").use {
                    it.bindString(1,json); it.bindLong(2,json.toByteArray().size.toLong()); it.bindString(3,id); it.executeUpdateDelete()
                }
                check(n == 1)
            }
        }
        persist()
        authorize()
        unlinkUnused(release.optString("imageSha256"))
        release.put("pending",false)
        persist()
    }
    internal fun restoreReleased(event: JSONObject) {
        ReleasedCapture.validate(event)
        val ack = event.getJSONObject("_archiveAcknowledgment")
        check(ack.getString("origin") == archiveOrigin && event.getJSONObject(ReleasedCapture.FIELD).getBoolean("cleared"))
        val json = event.toString()
        val summary = JSONObject().also { value -> for (k in listOf("id","source","capturedAt","appId","appName")) value.put(k,event.optString(k)) }
        queue.edit { it.execSQL("""INSERT INTO sync_items(id,kind,payload_json,payload_bytes,created_at_ms,status,acked_at_ms,origin,local_json,captured_at,hold)
            VALUES(?,'capture',?,?,?,'acked',?,?,?,?,'released')""",arrayOf(event.getString("id"),json,json.toByteArray().size,
                ack.getLong("at"),ack.getLong("at"),archiveOrigin,summary.toString(),Instant.parse(event.getString("capturedAt")).toEpochMilli())) }
    }
    fun screenPage(after: String, before: String, cursor: String? = null, limit: Int = 20) = capturePage(after, before, cursor, limit, "screen")
    /** The newest retained originals for Home, independent of capture-date windows. */
    fun recentPage(limit: Int = 30): JSONObject {
        return run {
            require(limit in 1..60)
            val selected = metadata("ORDER BY captured_at DESC,id DESC LIMIT ?", arrayOf(limit.toString()))
                .sortedWith(compareByDescending<JSONObject> { it.getString("capturedAt") }.thenByDescending { it.getString("id") })
                .take(limit)
            val items = selected.map { row -> requireNotNull(original(row.getString("id"))) }
            val bindings = JSONObject()
            items.forEach { event -> bindings.put(event.getString("id"), event.optString("_archiveOrigin", archiveOrigin.trim().trimEnd('/'))) }
            JSONObject().put("items", JSONArray(items.map { event ->
                display(JSONObject(event.toString())).apply { put("textPreview", optString("ocrText").take(160)); remove("ocrText") }
            })).put("bindings", bindings)
        }
    }
    fun capturePage(after: String, before: String, cursor: String? = null, limit: Int = 20, source: String = "screen", onCount: ((Int) -> Unit)? = null, libraryBindings: Boolean = false, libraryVersion: ((JSONObject, String?) -> String)? = null): JSONObject {
        val (items, result) = run {
            require(limit in 1..60)
            require(source in setOf("", "screen", "media", "notification", "device_event", "note", "activity", "ui_page"))
            val start = java.time.Instant.parse(after); val end = java.time.Instant.parse(before)
            val position = cursor?.let { JSONObject(String(Base64.getUrlDecoder().decode(it), Charsets.UTF_8)) }
            val at = position?.getString("at")?.let(java.time.Instant::parse); val id = position?.getString("id")
            val matching = metadata("AND captured_at<=? AND coalesce(last_captured_at,captured_at)>=CAST(? AS INTEGER)",
                arrayOf(end.toEpochMilli().toString(),start.toEpochMilli().toString())).asSequence()
                .filter { source.isBlank() || it.optString("source") == source }
                .map { it to java.time.Instant.parse(it.getString("capturedAt")) }
                .filter { (row, date) -> java.time.Instant.parse(row.optString("lastCapturedAt", row.getString("capturedAt"))) >= start && date < end }
                .sortedWith(compareByDescending<Pair<JSONObject, java.time.Instant>> { it.second }.thenByDescending { it.first.getString("id") }).toList()
            onCount?.invoke(matching.size)
            val page = matching.filter { (row, date) -> at == null || date < at || (date == at && row.getString("id") < id!!) }.take(limit + 1)
            val items = page.take(limit).map { requireNotNull(original(it.first.getString("id"))) }
            val next = if (page.size <= limit) null else items.last().let {
                Base64.getUrlEncoder().withoutPadding().encodeToString(JSONObject().put("at", it.getString("capturedAt")).put("id", it.getString("id")).toString().toByteArray())
            }
            val bindings = JSONObject()
            if (libraryBindings) items.forEach { event -> bindings.put(event.getString("id"), event.optString("_archiveOrigin", archiveOrigin.trim().trimEnd('/'))) }
            // Display projection mutates its input; keep the original facts and blob hash for versioning.
            items to JSONObject().put("items", JSONArray(items.map { display(JSONObject(it.toString())).apply { put("textPreview", optString("ocrText").take(160)); remove("ocrText") } }))
                .apply { if (libraryBindings) put("bindings", bindings) }
                .put("totalCount", matching.size).put("nextCursor", next ?: JSONObject.NULL)
        }
        if (libraryBindings) {
            val versions = JSONObject()
            items.forEach { event -> versions.put(event.getString("id"), (libraryVersion ?: CaptureLibraryVersion::of)(event, event.optString("_blob"))) }
            result.put("versions", versions)
        }
        return result
    }
    /** Album/grid paths never deserialize full capture records or OCR text. */
    fun albumPage(after: String, before: String, cursor: String? = null): JSONObject {
        return run {
            CaptureAlbums.page(browseRows(after, before), cursor)
        }
    }
    fun sessionPage(after: String, before: String, cursor: String? = null, sessionId: String? = null): JSONObject {
        return run {
            val rows = browseRows(after, before)
            if (sessionId == null) CaptureSessions.page(rows, cursor) else CaptureSessions.images(rows, sessionId, cursor)
        }
    }
    private fun browseRows(after: String, before: String): List<JSONObject> {
        val start = java.time.Instant.parse(after); val end = java.time.Instant.parse(before)
        require(start < end)
        return metadata("AND captured_at BETWEEN ? AND ?",arrayOf(start.toEpochMilli().toString(),end.toEpochMilli().toString())).filter {
            val at = java.time.Instant.parse(it.getString("capturedAt"))
            it.optString("source") == "screen" && at >= start && at < end
        }
    }
    fun albumImages(after: String, before: String, appId: String, cursor: String? = null, limit: Int = 20): JSONObject {
        return run {
            require(limit in 1..60)
            val position = cursor?.let { JSONObject(String(Base64.getUrlDecoder().decode(it), Charsets.UTF_8)) }
            val at = position?.getString("at")?.let(java.time.Instant::parse); val id = position?.getString("id")
            val rows = browseRows(after, before).filter { it.optString("appId") == appId }
                .sortedWith(compareByDescending<JSONObject> { java.time.Instant.parse(it.getString("capturedAt")) }.thenByDescending { it.getString("id") })
            val page = rows.filter { at == null || java.time.Instant.parse(it.getString("capturedAt")) < at ||
                java.time.Instant.parse(it.getString("capturedAt")) == at && it.getString("id") < id!! }.take(limit + 1)
            val items = page.take(limit).map { row -> JSONObject().apply {
                for (key in listOf("id", "capturedAt", "source", "appId", "appName", "hasImage")) put(key, row.get(key))
                val hash = row.optString("blob")
                if (hash.matches(Regex("[a-f0-9]{64}"))) put("sizeBytes", row.getLong("sizeBytes"))
            } }
            JSONObject().put("items", org.json.JSONArray(items)).put("totalCount", rows.size)
                .put("nextCursor", if (page.size > limit) Base64.getUrlEncoder().withoutPadding().encodeToString(JSONObject()
                    .put("at", items.last().getString("capturedAt")).put("id", items.last().getString("id")).toString().toByteArray()) else JSONObject.NULL)
        }
    }
    fun summary(): JSONObject {
        val rows = metadata("ORDER BY created_at_ms LIMIT 100")
        fun total(vararg kinds: String) = rows.count { it.optString("source") in kinds }
        return JSONObject().put("total",depth()).put("pages",total("ui_page")).put("screens",total("screen"))
            .put("notes",total("note")).put("activities",total("activity")).put("media",total("media"))
            .put("systemEvents",total("notification","device_event")).put("unreadable",0)
            .put("uninspected",(depth()-100).coerceAtLeast(0)).put("bytes",diskBytes()).put("reservedOcrBytes",0)
            .put("pending",JSONArray(rows.map { row ->
                JSONObject().put("id",row.getString("id")).put("kind",row.getString("source")).put("createdAt",row.getString("capturedAt"))
                    .put("bytes",row.getLong("bytes")).put("uploaded",row.optBoolean("uploaded"))
            }))
    }
}
