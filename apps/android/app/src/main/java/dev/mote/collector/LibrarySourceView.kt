package dev.mote.collector

import android.content.Intent
import android.os.Bundle
import android.widget.*
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

internal class LibrarySourceView(private val activity: MoteActivity, private val changed: () -> Unit, private val denied: (String) -> Unit, private val allowsCentral: (String) -> Boolean, private val readState: LibraryReadState) {
    private val task = UiTask(activity)
    private val localTask = UiTask(activity)
    private val candidates = java.util.ArrayDeque<List<JSONObject>>()
    private var activeCriteria = emptyList<String>()
    private var localPending = false
    private var remoteRequested = false
    private var remotePages = 0
    private var retained: LibrarySourceProjection? = null
    private var projection = dev.mote.collector.plugins.NativeLibraryPlugin.owner(activity).sourceProjection()
    private var stamp = 0
    private var identity: Pair<String, Long>? = null
    private var localCursor: Pair<String,String>? = null
    private var originalCursor: String? = null
    private var materialCursor: String? = null
    private var localMore = true
    private var originalMore = true
    private var materialMore = true
    private var pages = 0
    private var restore = 1
    private var filter = ""
    private var day = ""
    private var source = ""
    private var before = ""
    private var pendingRefresh = false
    private data class Loaded(val originals: JSONObject?, val materials: JSONObject?)
    private var sourceSelector: Spinner? = null
    private var sourceChoices = listOf("" to MoteI18n.text("全部来源"))
    fun controls(parent: LinearLayout) {
        sourceSelector = Spinner(activity).apply { contentDescription = MoteI18n.text("来源（已加载）") }
        parent.addView(sourceSelector); updateSources()
    }
    private fun updateSources() {
        val choices = linkedMapOf("" to MoteI18n.text("全部来源"))
        projection.visible("").forEach { row ->
            val item = row.item
            val id = if (row.key.type == "material") item.optJSONObject("origin")?.optString("sourceId").orEmpty() else row.key.source
            if (id.isNotBlank()) choices[id] = item.optString("sourceName").ifBlank { MoteI18n.text("未命名来源") }
        }
        if (source.isNotBlank() && !choices.containsKey(source)) choices[source] = sourceChoices.firstOrNull { it.first == source }?.second ?: MoteI18n.text("已选来源")
        val next = choices.toList(); val spinner = sourceSelector ?: return
        if (next == sourceChoices && spinner.adapter != null) return
        sourceChoices = next; spinner.onItemSelectedListener = null
        spinner.adapter = ArrayAdapter(activity, android.R.layout.simple_spinner_dropdown_item, next.map { it.second })
        spinner.setSelection(next.indexOfFirst { it.first == source }.coerceAtLeast(0))
        spinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
            override fun onItemSelected(parent: AdapterView<*>?, view: android.view.View?, position: Int, id: Long) {
                val selected = next[position].first
                if (source != selected) { source = selected; pages = 0; restore = 1; refresh(filter, day) }
            }
        }
    }
    fun matchesCapture(item: JSONObject) = source.isBlank() || item.optJSONObject("provenance")?.optString("sourceId") == source
    val isLoading get() = task.busy || localTask.busy
    fun count(location: String) = entries(location).size
    fun save() = Bundle().apply { putInt("pages", maxOf(pages, remotePages, 1)); putString("sourceId", source) }
    fun restore(state: Bundle?) { restore = state?.getInt("pages", 1)?.coerceIn(1,50) ?: 1 }
    fun invalidate() {
        stamp++; activeCriteria = emptyList(); candidates.clear(); retained = null; projection.clear()
        pendingRefresh = false; localPending = false; remoteRequested = false
    }
    fun refresh(kind: String, selectedDay: String, preserveVisible: Boolean = false) {
        val access = CentralAccess.resolve(activity)
        val scope = access.server to access.generation
        val criteria = listOf(kind, selectedDay, source)
        if ((task.busy || localTask.busy) && identity == scope && activeCriteria == criteria) { pendingRefresh = true; return }
        if (kind == filter && selectedDay == day && pages > 0) restore = pages else if (kind != filter || selectedDay != day) restore = 1
        retained = if (preserveVisible && identity == scope) retained ?: projection else null
        projection = dev.mote.collector.plugins.NativeLibraryPlugin.owner(activity).sourceProjection()
        stamp++; filter = kind; day = selectedDay; identity = scope; activeCriteria = criteria
        candidates.clear(); localCursor = null; originalCursor = null; materialCursor = null
        localMore = kind != "material"; originalMore = kind != "material"; materialMore = kind.isBlank() || kind == "material"
        pages = 0; remotePages = 0; before = Instant.now().plusSeconds(1).toString(); remoteRequested = true
        changed(); load()
    }
    fun clearRemote() { retained = null; projection.clearCentral(); candidates.clear(); remoteRequested = false; originalCursor = null; materialCursor = null; originalMore = false; materialMore = false; sourceChoices = listOf("" to MoteI18n.text("全部来源")); changed() }
    fun project(captures: LibraryCaptureProjection, location: String, include: (JSONObject) -> Boolean) =
        (retained ?: projection).project(captures, location, ::matchesCapture, include)
    private fun range(): Pair<String,String> {
        val after = day.takeIf(String::isNotBlank)?.let { LocalDate.parse(it).atStartOfDay(ZoneId.systemDefault()).toInstant().toString() } ?: "1970-01-01T00:00:00Z"
        val until = day.takeIf(String::isNotBlank)?.let { LocalDate.parse(it).plusDays(1).atStartOfDay(ZoneId.systemDefault()).toInstant().toString() } ?: before
        return after to until
    }
    /** Local pages never wait behind a socket, including while changing a filter offline. */
    fun load() {
        remoteRequested = true
        if (!localMore) { readState.localSettled(readState.epoch, LibraryReadState.Stream.SOURCES); fetchRemote(); return }
        if (localTask.busy) { localPending = true; return }
        val generation = stamp; val readEpoch = readState.epoch; val access = CentralAccess.resolve(activity); val scope = access.server to access.generation
        val (after, until) = range(); val kind = filter; val sourceId = source; val cursor = localCursor
        localTask.start("", {}, { dev.mote.collector.plugins.NativeLibraryPlugin.owner(activity).localPage(activity.applicationContext, after, until, cursor, kind, sourceId) }) { result ->
            val current = CentralAccess.resolve(activity)
            if (generation == stamp && scope == current.server to current.generation) {
                result.onSuccess { page ->
                    page.items.forEach { projection.local(access.server.ifBlank { "local:" + Settings(activity).deviceId }, it) }
                    localCursor = page.cursor; localMore = page.cursor != null; pages++
                    readState.localSettled(readEpoch, LibraryReadState.Stream.SOURCES)
                    if (page.items.isNotEmpty()) candidates.addLast(page.items)
                    changed(); fetchRemote()
                    if (pages < restore && localMore) load()
                }.onFailure {
                    readState.localFailed(readEpoch, LibraryReadState.Stream.SOURCES, MoteI18n.text("资料暂不可读取，稍后重试"))
                    localMore = false; changed(); fetchRemote()
                }
            } else if (generation == stamp) { refresh(filter, day) }
            if (localPending) { localPending = false; load() }
            if (!isLoading) settled()
        }
    }
    private fun fetchRemote() {
        if (task.busy) return
        val access = CentralAccess.resolve(activity); val scope = access.server to access.generation
        if (!allowsCentral(access.server)) {
            readState.centralSkipped(readState.epoch, LibraryReadState.Stream.SOURCES)
            candidates.clear(); remoteRequested = false; return
        }
        if (!remoteRequested && candidates.isEmpty() && remotePages >= restore) return
        val local = if (candidates.isEmpty()) emptyList() else candidates.removeFirst()
        if (!originalMore && !materialMore && local.isEmpty()) {
            readState.centralSkipped(readState.epoch, LibraryReadState.Stream.SOURCES)
            return
        }
        remoteRequested = false
        val generation = stamp; val readEpoch = readState.epoch; val (after, until) = range(); val kind = filter; val sourceId = source
        val originalPosition = originalCursor; val materialPosition = materialCursor
        val readOriginals = originalMore; val readMaterials = materialMore
        readState.centralPending(readEpoch, LibraryReadState.Stream.SOURCES)
        task.start("", {}, {
            val matches = JSONArray()
            local.filter { !it.optBoolean("provisional") }.forEach { row ->
                matches.put(JSONObject().put("sourceId", row.getString("sourceId")).put("externalId", row.getString("externalId")).put("revision", row.getString("revision")).put("deviceId", row.getString("deviceId")).apply { row.optString("captureId").takeIf(String::isNotBlank)?.let { put("captureId", it) } })
            }
            val api = access.client ?: throw IllegalStateException(MoteI18n.text("先登录中央，各页面会共用这次登录"))
            fun remote(stream: String, cursor: String?): JSONObject {
                val q = JSONObject().put("after", after).put("before", until).put("stream", stream).put("limit", 20)
                if (stream == "originals") q.put("candidates", matches)
                cursor?.let { q.put("cursor", it) }; if (sourceId.isNotBlank()) q.put("sourceId", sourceId)
                if (kind.isNotBlank() && kind !in setOf("source", "material")) q.put("kind", kind)
                val page = api.post("/api/library/source-view", q)
                if (stream == "originals") CentralFileView.enrichOriginals(page) { id -> api.get("/api/files/" + android.net.Uri.encode(id) + "/view") }
                return page
            }
            Loaded(if (readOriginals || matches.length() > 0) remote("originals", originalPosition) else null, if (readMaterials) remote("materials", materialPosition) else null)
        }) { result ->
            val current = CentralAccess.resolve(activity)
            if (generation == stamp && scope == current.server to current.generation) {
                result.onSuccess { data ->
                    fun apply(page: JSONObject?) { page ?: return; val items = page.getJSONArray("items"); repeat(items.length()) { projection.central(access.server, items.getJSONObject(it)) }; val matches = page.getJSONArray("matches"); repeat(matches.length()) { matches.getJSONObject(it).optJSONObject("original")?.let { projection.central(access.server, it) } } }
                    if (allowsCentral(access.server)) {
                        readState.centralReadable(readEpoch, LibraryReadState.Stream.SOURCES)
                        apply(data.originals); apply(data.materials)
                        data.originals?.let { originalCursor = it.optString("nextCursor").takeUnless { value -> value.isBlank() || value == "null" }; originalMore = originalCursor != null }
                        data.materials?.let { materialCursor = it.optString("nextCursor").takeUnless { value -> value.isBlank() || value == "null" }; materialMore = materialCursor != null }
                    } else {
                        readState.centralSkipped(readEpoch, LibraryReadState.Stream.SOURCES)
                        clearRemote()
                    }
                    remotePages++; changed()
                }.onFailure { error ->
                    readState.centralFailed(readEpoch, LibraryReadState.Stream.SOURCES,
                        LibraryReadState.centralFailure(error, CentralAccess.resolve(activity).client == null))
                    val withdrawn = error is CentralFailure && (error.status in setOf(401, 403, 404, 409, 410) || error.code == "connection_revoked")
                    if (!withdrawn && retained != null && current.client != null) {
                        projection = requireNotNull(retained)
                        retained = null
                        originalMore = false; materialMore = false; candidates.clear()
                    } else clearRemote()
                    if (withdrawn) denied(access.server)
                    changed()
                    if (error is CentralFailure && error.status == 409 && (originalPosition != null || materialPosition != null)) { restore = 1; pendingRefresh = true }
                }
            } else if (generation == stamp) { refresh(filter, day) }
            fetchRemote()
            if (!isLoading) settled()
        }
    }
    private fun settled() {
        retained = null
        if (pendingRefresh) {
            pendingRefresh = false
            refresh(filter, day, preserveVisible = true)
        } else changed()
    }
    fun entries(location: String) = (retained ?: projection).visible(location)
    val localMorePages get() = localMore
    val remoteMorePages get() = originalMore || materialMore
    val hasMore get() = localMore || originalMore || materialMore
    fun renderItem(parent: LinearLayout, row: LibrarySourceProjection.Row) {
            val item = row.item
            val card = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL; transitionName = row.key.toString()
                minimumHeight = activity.moteDp(60)
                background = MoteUi.clickable(activity, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false); setPadding(activity.moteDp(14), activity.moteDp(10), activity.moteDp(14), activity.moteDp(10))
                isFocusable = true
            }
            card.addView(TextView(activity).apply { text = item.optString("title"); MoteUi.type(this, NativeFontRole.ROW, medium = true); MoteUi.textColor(this, NativeColorRole.INK) })
            val otherVersion = projection.visible("").any { other -> row.local != null && other.central != null && other.key.origin == row.key.origin && other.key.type == row.key.type && other.key.source == row.key.source && other.key.external == row.key.external && other.key.device == row.key.device && other.key.revision != row.key.revision }
            val label = if (row.key.type == "material") MoteI18n.text("整理资料") else if (row.localReadable) MoteI18n.text(if (row.centralReadable) "本机与中央可读" else if (otherVersion) "本机可读 · 中央另有版本" else "本机可读 · 中央状态未知") else MoteI18n.text(if (row.centralReadable) "中央可读" else "仅目录信息")
            val at = runCatching { java.time.format.DateTimeFormatter.ofLocalizedTime(java.time.format.FormatStyle.SHORT).withLocale(activity.resources.configuration.locales[0]).withZone(ZoneId.systemDefault()).format(Instant.parse(item.getString("sortAt"))) }.getOrDefault(item.optString("sortAt"))
            card.addView(TextView(activity).apply { text = at + " · " + item.optString("sourceName").ifBlank { MoteI18n.text("文件") }; MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.MUTED) })
            val fileDetail = FileViewPresentation.listDetail(row)
            if (fileDetail != null) card.addView(TextView(activity).apply {
                text = label + " · " + fileDetail; MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.MUTED); maxLines = 3
            })
            card.contentDescription = item.optString("title") + "，" + at + "，" + label + (fileDetail?.let { "，" + it } ?: "")
            card.setOnClickListener {
                if (row.local?.optBoolean("localFile") == true) activity.startActivity(Intent(activity, FileContentActivity::class.java).putExtra("sourceId", row.key.source).putExtra("externalId", row.key.external).putExtra("sourceRevision", row.key.revision))
                else LibrarySourceReaderActivity.open(activity, row.key.origin, row.key.type, row.key.source, row.key.external, row.key.device, row.key.revision, row.central?.optString("captureId").orEmpty(), row.local != null)
            }
            if (row.central != null && row.local != null) card.addView(MoteUi.button(Button(activity).apply { text = MoteI18n.text("查看中央版本"); setOnClickListener { LibrarySourceReaderActivity.open(activity, row.key.origin, row.key.type, row.key.source, row.key.external, row.key.device, row.key.revision, row.central.optString("captureId"), false) } }))
            parent.addView(card)
    }
    fun close() { stamp++; task.close(); localTask.close() }
}
