package dev.mote.collector

import android.app.DatePickerDialog
import android.view.Gravity
import android.widget.*
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** Explicit API schemas choose views; titles and captured text never choose actions. */
internal class CentralLibrary(private val screens: CentralScreens) {
    private val ui get() = screens.ui
    private val body get() = screens.body
    private val client get() = screens.client
    private fun enc(value: String) = CentralScreens.encode(value)
    private var day = ""
    private var source = ""
    private var query = ""
    private var rawSource = ""
    private var memoryDeletionNotice: Pair<CentralClient, String>? = null
    private val onboardingState by lazy { screens.stateFile("assistant-onboarding") }
    private var onboardingSession: AssistantOnboardingPresentation.Session? = null
    private var onboardingProgress: AssistantOnboardingPresentation.Progress? = null
    private val onboardingMaterials = linkedMapOf<String, AssistantOnboardingPresentation.Material>()
    private val onboardingSelected = linkedSetOf<String>()
    private var onboardingCursor: String? = null
    private var onboardingBusy = false
    private var onboardingVisible = false

    private var refreshList: (() -> Unit)? = null
    fun refreshPage(page: String) {
        refreshList?.invoke() ?: when (page) {
            "archive" -> archive()
            "files" -> ui.requestedFileId()?.let(::openFile)
            else -> Unit
        }
    }
    fun show(page: String) {
        refreshList = null
        onboardingVisible = false
        body.removeCallbacks(onboardingRefresh)
        when (page) {
            "archive" -> archive()
            "timeline" -> sessions()
            "materials", "coding" -> materials(page == "coding")
            "files" -> files()
            "sources" -> sources()
            "memories" -> memories()
            "insights" -> insights()
            MoteNavigation.SEARCH -> search()
        }
    }
    /** One search field over archived originals. The query goes to Central's evidence reader unchanged. */
    private fun search() {
        val form = ui.card()
        val field = ui.field(MoteI18n.text("搜索原文"), query, parent = form).apply {
            tag = "material-search-field"; isSingleLine = true; imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH
        }
        fun submit() { query = field.text.toString().trim(); screens.refresh() }
        field.setOnEditorActionListener { _, id, _ -> (id == android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH).also { if (it) submit() } }
        ui.button(MoteI18n.text("搜索"), parent = form) { submit() }.tag = "material-search-submit"
        if (query.isNotBlank()) searchResults("/api/context/search?limit=24&query=" + enc(query), ui.card())
        else field.post {
            field.requestFocus()
            ui.getSystemService(android.view.inputmethod.InputMethodManager::class.java).showSoftInput(field, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT)
        }
    }
    private fun searchResults(path: String, list: LinearLayout) = paged(path, list) { row, card ->
        ui.text(row.optString("title"), NativeFontRole.ROW, card); ui.text(row.optString("snippet"), parent = card)
        ui.button(MoteI18n.text("查看原文"), parent = card) { evidence(row.getString("ref")) }
    }
    private fun archive() {
        val api = client
        val path = "/api/library/catalog?limit=24" + (if (source.isNotBlank()) "&sourceId=" + enc(source) else "")
        ui.work(MoteI18n.text("正在读取…"), { api.get(path) }) { result ->
            val descriptor = CentralCatalogDescriptor.read(result)
            body.removeAllViews()
            ui.text(MoteI18n.text("全部资料"), NativeFontRole.TITLE_MOBILE)
            ui.text(MoteI18n.text("包括 Coding Agent 会话；可读内容不等待记忆整理。"))
            val filters = ui.card()
            val facets = result.optJSONArray("sources") ?: JSONArray()
            val choices = listOf("" to MoteI18n.text("全部来源")) + (0 until facets.length()).map { index ->
                facets.getJSONObject(index).let { it.getString("id") to it.getString("label") }
            }
            val selection = Spinner(ui).apply {
                adapter = ArrayAdapter(ui, android.R.layout.simple_spinner_dropdown_item, choices.map { it.second })
                setSelection(choices.indexOfFirst { it.first == source }.coerceAtLeast(0))
            }; filters.addView(selection)
            ui.button(MoteI18n.text("筛选"), parent = filters) { source = choices[selection.selectedItemPosition].first; screens.refresh() }
            ui.button(MoteI18n.text("原始采集记录"), parent = filters) { body.removeAllViews(); screens.setBack { screens.refresh() }; rawArchive() }
            ui.button(MoteI18n.text("上传与处理"), parent = filters) { body.removeAllViews(); screens.setBack { screens.refresh() }; codingStatus() }
            val target = ui.card()
            val render: (JSONObject, LinearLayout) -> Unit = { row, card ->
                val type = descriptor.type(row.optString("kind"), row.optInt("schemaVersion"))
                ui.text(row.getString("title"), NativeFontRole.ROW, card)
                ui.text(type?.let { MoteI18n.text(it.label) } ?: row.optString("kind"), parent = card)
                ui.text(row.optJSONObject("coverage")?.optString("state").orEmpty(), parent = card)
                ui.button(MoteI18n.text("查看原文"), parent = card) { material(row.getString("id"), row.getString("revision")) }.tag = "material-open:" + row.getString("id")
            }
            renderPage(path, target, null, result, render)
        }
    }
    private fun codingStatus() {
        ui.text(MoteI18n.text("上传与处理"), NativeFontRole.TITLE_MOBILE)
        ui.text(MoteI18n.text("接收成功即保留原件。正文发布、索引和记忆整理各有状态。"))
        paged("/api/coding/uploads?limit=20", ui.card()) { row, card ->
            val source = row.getJSONObject("source")
            ui.text(source.getString("name"), NativeFontRole.ROW, card)
            ui.text(MoteI18n.text("已接收事件") + ": " + row.getJSONObject("received").getInt("events"), parent = card)
            ui.text(MoteI18n.text("已发布资料") + ": " + row.getInt("materials"), parent = card)
            ui.text(MoteI18n.text("已索引资料") + ": " + row.getInt("indexedMaterials"), parent = card)
            ui.button(MoteI18n.text("查看聚合正文"), parent = card) { this.source = source.getString("id"); screens.refresh() }
        }
    }
    private fun rawArchive() {
        val filters = ui.card()
        val search = ui.field(MoteI18n.text("搜索原文"), query, parent = filters)
        ui.button(if (day.isBlank()) MoteI18n.text("全部日期") else day, parent = filters) {
            val date = day.takeIf { it.isNotBlank() }?.let(LocalDate::parse) ?: LocalDate.now()
            DatePickerDialog(ui, { _, year, month, dateOfMonth ->
                day = LocalDate.of(year, month + 1, dateOfMonth).toString(); body.removeAllViews(); rawArchive()
            }, date.year, date.monthValue - 1, date.dayOfMonth).show()
        }
        if (day.isNotBlank()) ui.button(MoteI18n.text("全部日期"), parent = filters) { day = ""; body.removeAllViews(); rawArchive() }
        val choices = listOf("" to "全部记录", "screen" to "截图", "ui_page" to "页面内容采集", "note" to "记录", "notification" to "通知", "file" to "文件")
        val choice = Spinner(ui).apply { adapter = ArrayAdapter(ui, android.R.layout.simple_spinner_dropdown_item, choices.map { MoteI18n.text(it.second) })
            setSelection(choices.indexOfFirst { it.first == rawSource }.coerceAtLeast(0)) }; filters.addView(choice)
        ui.button(MoteI18n.text("搜索"), parent = filters) { query = search.text.toString(); rawSource = choices[choice.selectedItemPosition].first; body.removeAllViews(); rawArchive() }
        ui.button(MoteI18n.text("刷新"), parent = filters) { body.removeAllViews(); rawArchive() }
        ui.button(MoteI18n.text("应用活动与媒体")) { activity() }
        val list = ui.card()
        val params = mutableListOf("limit=24")
        if (rawSource.isNotBlank()) params.add("source=" + enc(rawSource))
        if (day.isNotBlank()) {
            val date = LocalDate.parse(day); val zone = ZoneId.systemDefault()
            params.add("after=" + enc(date.atStartOfDay(zone).toInstant().toString()))
            params.add("before=" + enc(date.plusDays(1).atStartOfDay(zone).toInstant().toString()))
        }
        if (query.isNotBlank()) {
            // Search is delegated to the server's evidence reader, with no local intent classifier.
            searchResults("/api/context/search?" + params.filterNot { it.startsWith("source=") }.joinToString("&") + "&query=" + enc(query), list)
        } else paged("/api/capture-browser?" + params.joinToString("&"), list) { row, card ->
            ui.text(row.optString("appName"), NativeFontRole.ROW, card); ui.text(row.optString("capturedAt"), NativeFontRole.SUPPORT, card)
            ui.text(row.optString("textPreview"), parent = card)
            ui.button(MoteI18n.text("查看原文"), parent = card) { capture(row.getString("id")) }.tag = "archive-original:" + row.getString("id")
        }
    }
    private fun activity() {
        body.removeAllViews(); screens.setBack { ui.navigate("archive") }
        val params = if (day.isBlank()) "" else LocalDate.parse(day).let { date ->
            val zone = ZoneId.systemDefault()
            "?after=" + enc(date.atStartOfDay(zone).toInstant().toString()) + "&before=" + enc(date.plusDays(1).atStartOfDay(zone).toInstant().toString())
        }
        val api = client
        ui.work(MoteI18n.text("正在读取…"), { api.get("/api/activity" + params) to api.get("/api/media-activity" + params) }) { (apps, media) ->
            ui.text(MoteI18n.text("应用活动与媒体"), NativeFontRole.TITLE_MOBILE); values(apps, ui.card())
            ui.text(MoteI18n.text("媒体统计"), NativeFontRole.SECTION); values(media, ui.card())
        }
    }
    private fun sessions() {
        if (day.isBlank()) day = LocalDate.now().toString()
        ui.button(day) {
            val date = LocalDate.parse(day)
            DatePickerDialog(ui, { _, y, m, d -> day = LocalDate.of(y, m + 1, d).toString(); screens.refresh() }, date.year, date.monthValue - 1, date.dayOfMonth).show()
        }
        val date = LocalDate.parse(day); val zone = ZoneId.systemDefault()
        val path = "/api/capture-browser/sessions?limit=20&after=" + enc(date.atStartOfDay(zone).toInstant().toString()) +
            "&before=" + enc(date.plusDays(1).atStartOfDay(zone).toInstant().toString())
        paged(path, ui.card()) { row, card ->
            ui.text(row.optString("appName"), NativeFontRole.SECTION, card)
            ui.text(row.optString("firstAt") + " — " + row.optString("capturedAt"), parent = card)
            ui.button(MoteI18n.text("展开记录"), parent = card) {
                body.removeAllViews(); screens.setBack { ui.navigate("timeline") }
                paged(path + "&sessionId=" + enc(row.getString("id")) + "&deviceId=" + enc(row.getString("deviceId")), ui.card()) { item, child ->
                    ui.text(item.optString("capturedAt"), parent = child)
                    ui.button(MoteI18n.text("查看原文"), parent = child) { capture(item.getString("id")) }
                }
            }
        }
    }
    private fun materials(coding: Boolean) {
        if (coding) {
            paged("/api/coding/uploads?limit=30", ui.card()) { row, card ->
                val source = row.getJSONObject("source")
                ui.text(source.getString("name"), NativeFontRole.ROW, card); values(row, card)
                ui.button(MoteI18n.text("来源资料"), parent = card) {
                    body.removeAllViews(); screens.setBack { screens.refresh() }
                    paged("/api/materials?limit=20&sourceId=" + enc(source.getString("id")), ui.card()) { item, child ->
                        ui.button(item.getString("title"), parent = child) { material(item.getString("id"), item.getString("revision")) }
                    }
                }
            }
        } else paged("/api/materials?limit=20", ui.card()) { row, card ->
            ui.text(row.optString("title"), NativeFontRole.ROW, card); ui.text(row.optString("kind") + " · " + row.optJSONObject("coverage")?.optString("state"), parent = card)
            ui.button(MoteI18n.text("查看原文"), parent = card) { material(row.getString("id"), row.getString("revision")) }.tag="material-open:"+row.getString("id")
        }
    }
    fun captureEvidence(id: String, conversationId: String? = null, returnScroll: Int? = null, excerpt: String? = null, returnToConversation: (() -> Unit)? = null) { capture(id, conversationId = conversationId, returnScroll = returnScroll, returnToConversation = returnToConversation, citationExcerpt = excerpt) }
    private fun highlightCitation(view: TextView, excerpt: String?) {
        val range = ConversationCitationPresentation.locate(view.text?.toString().orEmpty(), excerpt ?: return) ?: return
        val styled = android.text.SpannableString(view.text)
        styled.setSpan(android.text.style.BackgroundColorSpan(NativeColorRole.TINT.color()), range.first, range.last + 1, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        view.text = styled
        ui.scrollToText(view, range.first)
    }
    fun evidence(reference: String, offset: Int = 0) {
        require(reference.isNotBlank() && reference.length <= 4096)
        val materialRef = Regex("^material:(mat_[a-f0-9]{64})(?:@([a-f0-9]{64}))?$").matchEntire(reference)
        if (materialRef != null) { material(materialRef.groupValues[1], materialRef.groupValues[2].takeIf { it.isNotBlank() }); return }
        val captureId = CentralEvidenceReference.captureId(reference)
        if (captureId != null) { capture(captureId); return }
        val api = client
        ui.work(MoteI18n.text("正在读取原文…"), {
            api.post("/api/context/read", JSONObject().put("refs", JSONArray().put(reference)).put("offset", offset).put("length", 4000))
        }) { result ->
            body.removeAllViews(); screens.setBack { screens.refresh() }
            val item = result.optJSONArray("items")?.optJSONObject(0)
            if (item == null) { ui.text(MoteI18n.text("资料不存在或已删除。")); return@work }
            val text = item.optString("text")
            readerHead("", item.optString("title"), text) {
                NativeOriginalDetail.more(ui.hostActivity(), listOfNotNull(text.takeIf(String::isNotBlank)?.let { value -> OriginalAction(MoteGlyph.COPY, MoteI18n.text("复制")) { NativeOriginalDetail.copy(ui, value) } }), null, null)
            }
            ui.text(text)
            val range = item.optJSONObject("textRange")
            if (range != null && !range.isNull("nextOffset")) ui.button(MoteI18n.text("继续展开")) { evidence(reference, range.getInt("nextOffset")) }
            val refs = item.optJSONArray("evidenceRefs") ?: JSONArray()
            for (i in 0 until refs.length()) ui.button(MoteI18n.text("查看原始记录") + " · " + refs.getString(i).takeLast(8)) { evidence(refs.getString(i)) }
        }
    }
    private fun capture(id: String, topicMemoryId: String? = null, accept: ((JSONObject) -> Boolean)? = null, conversationId: String? = null, returnScroll: Int? = null, returnToConversation: (() -> Unit)? = null, workMemory: WorkMemoryReference? = null, returnToWork: (() -> Unit)? = null, memoryFailure: ((Throwable) -> Unit)? = null, citationExcerpt: String? = null) {
        val api = client;val currentVisit=ui.readVisit()
        ui.work(MoteI18n.text("正在读取原文…"), { runCatching {
            workMemory?.verify(api,id)
            val row = api.get("/api/capture-browser/" + enc(id))
            check(row.getString("id")==id)
            val projected=NativeDerivedEvidencePresentation.load(row,currentVisit,api::get)
            if(projected!=null) {
                val current=api.get("/api/capture-browser/"+enc(id))
                check(current.getString("id")==id && current.optString("deviceId")==row.optString("deviceId") && current.optString("source")==row.optString("source") && current.optString("libraryVersion")==row.optString("libraryVersion") && current.optString("ocrText")==row.optString("ocrText")) { MoteI18n.text("分页内容已变化或游标无效，返回第一页重新读取") }
            }
            if(conversationId!=null)check(CentralConversationReference.available(api,conversationId,id)) { MoteI18n.text("引用原文已删除，历史问答仍保留。") }
            val memory=topicMemoryId?.let { api.get("/api/memories/" + enc(it)) }
            workMemory?.verify(api,id)
            Triple(row,memory,projected)
        } }) { result ->
            val (row,memory,projected)=result.getOrElse { error->if(memoryFailure!=null)memoryFailure(error) else ui.requestFailure(error);return@work }
            if (memory != null && accept != null && !accept(memory)) return@work
            if (dev.mote.collector.plugins.NativeLibraryPlugin.owner(ui).supportsCapture(row.optString("source"))) {
                check(row.getString("id") == id)
                ui.openCaptureReader(api.server,row,conversationId,returnScroll,workMemory,citationExcerpt)
                return@work
            }
            val memoryScroll=if(workMemory!=null)ui.contentScroll() else null
            val memoryViews=if(workMemory!=null) (0 until body.childCount).map{body.getChildAt(it)} else emptyList()
            if(workMemory!=null)screens.retainWorkMemoryForRecreation(workMemory.work)
            body.removeAllViews()
            screens.setBack {
                if(workMemory!=null && returnToWork!=null) {
                    body.visibility=android.view.View.INVISIBLE;body.removeAllViews();memoryViews.forEach(body::addView)
                    screens.setBack(returnToWork);screens.restoreWorkMemoryAfterReader(workMemory.work,requireNotNull(memoryScroll))
                } else returnToConversation?.invoke() ?: screens.refresh()
            }
            val file = row.optJSONObject("fileEvidence")
            val citation = if (file != null) ConversationCitationPresentation.read(JSONObject(row.toString())
                .put("excerpt", row.optString("ocrText")).put("title", row.optString("windowTitle"))) else null
            fun field(key: String) = row.optString(key).trim().takeIf { it.isNotEmpty() && !row.isNull(key) }
            val windowTitle = field("windowTitle")
            val appName = field("appName")
            val readable = projected?.text ?: row.optString("ocrText")
            val metadata = row.optJSONObject("metadata")
            val deletionKind = CentralDeletion.kind(row)
            val descriptions = NativeRecordDescription.read(row, true)
            fun confirmDeletion(kind: String) = screens.confirm(MoteI18n.text(if(kind == "file") "删除中央文件" else "删除中央记录"), MoteI18n.text(if(kind == "file") "删除中央保存的这份文件。不会删除设备上的原件，也不会改变来源同步策略。删除后无法恢复。" else "删除中央保存的这条记录。不会删除本机副本或来源原件，也不会改变来源同步策略。删除后无法恢复。")) {
                ui.work(MoteI18n.text("正在删除…"), { CentralDeletion.evidence(api,id,kind) }) { screens.refresh() }
            }
            readerHead(
                listOfNotNull(if (citation == null && windowTitle != null) appName else null, citation?.detail, field("capturedAt")?.let(::readerTime)).joinToString(" · "),
                citation?.name ?: windowTitle ?: appName ?: NativeOriginalDetail.sourceLabel(row.optString("source")),
                readable,
                details = { showDetail { NativeOriginalDetail.capture(row) } },
            ) {
                val actions = buildList {
                    add(OriginalAction(MoteGlyph.CLOCK, MoteI18n.text("详情"), chevron = true) { showDetail { NativeOriginalDetail.capture(row) } })
                    if (descriptions.isNotEmpty()) add(OriginalAction(MoteGlyph.COMPOSE, MoteI18n.text("资料说明"), chevron = true) { NativeOriginalDetail.description(ui.hostActivity(), descriptions) })
                    if (readable.isNotBlank()) add(OriginalAction(MoteGlyph.COPY, MoteI18n.text("复制")) { NativeOriginalDetail.copy(ui, readable) })
                }
                val remove = deletionKind?.let { kind -> OriginalAction(MoteGlyph.TRASH, MoteI18n.text(if (kind == "file") "删除文件" else "删除记录")) { confirmDeletion(kind) } }
                NativeOriginalDetail.more(ui.hostActivity(), actions, remove, if (deletionKind == null) MoteI18n.text("此引用不能直接删除原始记录。") else null)
            }
            if (row.optBoolean("hasImage") || !row.isNull("blobHash") && row.has("blobHash")) readerHero("/api/capture-browser/" + enc(id) + "/image")
            projected?.speaker?.let { ui.text(MoteI18n.text("说话人 {0}",it),NativeFontRole.SUPPORT) }
            val citedText = ui.text(readable).apply { tag="capture-reference-text" }
            highlightCitation(citedText, citationExcerpt)
            val attachments = metadata?.optJSONArray("attachments") ?: JSONArray()
            if (attachments.length() > 0) body.addView(MoteComponents.group(ui).apply {
                for (i in 0 until attachments.length()) {
                    if (i > 0) addView(MoteComponents.divider(ui))
                    addView(NativeOriginalDetail.actionRow(ui, MoteGlyph.FILE, MoteI18n.text("附件") + " " + (i + 1), chevron = true, danger = false) { file(attachments.getString(i)) }, LinearLayout.LayoutParams(-1, -2))
                }
            }, LinearLayout.LayoutParams(-1, -2).apply { topMargin = ui.moteDp(12); bottomMargin = ui.moteDp(12) })
            ui.disclosure(MoteI18n.text("技术详情")) { more ->
                if(projected!=null) {
                    ui.text(MoteI18n.text("原始文本"),NativeFontRole.SECTION,more)
                    ui.text(projected.canonical,parent=more).tag="capture-reference-canonical"
                    values(projected.locator,ui.card(more))
                }
                metadata?.let { values(it,ui.card(more)) }
            }
            readerAsk("capture-reference-ask") { screens.askAbout(id, NativeOriginalDetail.title(row)) }
            if (topicMemoryId != null) ui.scheduleMemoryTopicsPoll()
        }
    }
    private fun relationLabel(value: String): String = when (value) {
        "owner" -> MoteI18n.text("我的表达或经历")
        "third_party" -> MoteI18n.text("第三方内容")
        "mixed" -> MoteI18n.text("混合内容")
        else -> MoteI18n.text("归属未知")
    }
    private fun relationSelector(value: String, source: Boolean, card: LinearLayout): Pair<Spinner, List<String>> {
        val options = listOf("", "owner", "third_party", "mixed", "unknown")
        ui.text(MoteI18n.text("内容与我的关系"), parent = card)
        val selector = Spinner(ui).apply {
            adapter = ArrayAdapter(ui, android.R.layout.simple_spinner_dropdown_item, options.map { if (it.isEmpty()) { if (source) MoteI18n.text("不声明") else MoteI18n.text("跟随来源") } else relationLabel(it) })
            setSelection(options.indexOf(value).coerceAtLeast(0))
        }; card.addView(selector)
        ui.text(MoteI18n.text("告知模型归属：自述、第三方或混合。未知也可查询整理。"), parent = card)
        return selector to options
    }
    private fun material(id: String, revision: String?, offset: Int = 0, sourceBlock: Int = 0, sourceOffset: Int = 0) {
        val api = client
        ui.work(MoteI18n.text("正在读取原文…"), {
            val path = "/api/materials/" + enc(id)
            val value = api.get(path + "/read?offset=$offset&length=4000" + (revision?.let { "&revision=" + enc(it) } ?: ""))
            val item = value.getJSONObject("material")
            val current = api.get(path)
            val projected = if (hasSourceView(item)) {
                api.get(path + "/source-view?revision=" + enc(item.getString("revision")) + "&block=$sourceBlock&offset=$sourceOffset")
                    .also { check(it.getJSONObject("material").getString("ref") == item.getString("ref")) }
            } else null
            Triple(value, current, projected)
        }) { (value, current, projected) ->
            body.removeAllViews(); screens.setBack { screens.refresh() }
            val item = value.getJSONObject("material")
            val spans=value.getJSONArray("spans");val pageText=value.getString("text")
            fun literal(span: JSONObject) = span.getJSONObject("pageRange").let { pageText.substring(it.getInt("start"), it.getInt("end")) }
            fun noteMetadata(span: JSONObject) = item.optString("kind") == "mote.note" &&
                span.optString("blockId") == "record-metadata" && span.optString("format") == "json"
            val sourceItems = projected?.getJSONArray("items")
            val readable = if (sourceItems == null) {
                (0 until spans.length()).map(spans::getJSONObject).filter { it.getString("kind") == "text" && !noteMetadata(it) }
                    .map(::literal)
            } else (0 until sourceItems.length()).map { sourceItems.getJSONObject(it).optString("text") }
            val readableText = readable.filter(String::isNotEmpty).joinToString("\n\n")
            val reference="material:"+item.getString("id")+"@"+item.getString("revision")
            val descriptions = NativeRecordDescription.read(item, true)
            val historical = current.getString("revision") != item.getString("revision")
            val detail = NativeOriginalDetail.material(item)
            val title = item.getString("title").let {
                if (item.getString("kind") == "mote.state-series" && it == "device_event") MoteI18n.text("设备事件") else it
            }
            readerHead(MoteI18n.text("版本 {0}", item.opt("sequence")), title, readableText,
                details = { screens.showOriginalDetail(detail) }) {
                val actions = buildList {
                    add(OriginalAction(MoteGlyph.CLOCK, MoteI18n.text("详情"), chevron = true) { showDetail { NativeOriginalDetail.material(item) } })
                    if (descriptions.isNotEmpty()) add(OriginalAction(MoteGlyph.COMPOSE, MoteI18n.text("资料说明"), chevron = true) { NativeOriginalDetail.description(ui.hostActivity(), descriptions) })
                    if (readableText.isNotBlank()) add(OriginalAction(MoteGlyph.COPY, MoteI18n.text("复制")) { NativeOriginalDetail.copy(ui, readableText) })
                }
                NativeOriginalDetail.more(ui.hostActivity(), actions, null, null)
            }
            if (historical) {
                ui.text(MoteI18n.text("历史版本"), NativeFontRole.SUPPORT)
                ui.button(MoteI18n.text("查看当前版本")) { material(id, current.getString("revision")) }
            }
            if (!historical) current.optJSONObject("codingContext")?.let { context ->
                ui.button(MoteI18n.text("主会话") + " · " + context.getString("title")) { evidence(context.getString("ref")) }
                val requests = context.getJSONArray("requests")
                if (requests.length() > 0) ui.disclosure(MoteI18n.text("主会话的用户原话")) { section ->
                    for (index in 0 until requests.length()) {
                        val request = requests.getJSONObject(index)
                        val time = AssistantJson.optional(request, "recordedAt")?.let(::readerTime)
                        ui.button(listOfNotNull(MoteI18n.text("用户原文"), time).joinToString(" · "), parent = section) { captureEvidence(request.getString("id")) }
                        ui.text(request.getString("quote"), parent = section)
                    }
                }
            }
            if (readableText.isEmpty() && (sourceItems == null || sourceItems.length() == 0))
                ui.text(MoteI18n.text(if(item.optInt("blockCount")==item.optInt("assetCount"))"此版本暂无文字正文。" else "本页暂无文字正文。"))
            if (sourceItems != null) {
                val archived = item.optJSONArray("artifacts")?.let { artifacts ->
                    (0 until artifacts.length()).any { index ->
                        val artifact = artifacts.getJSONObject(index)
                        artifact.optString("key") == "original" && artifact.optString("state") == "ready"
                    }
                } == true
                renderSourceMaterial(sourceItems, archived) { material(id, item.getString("revision"), offset, sourceBlock, sourceOffset) }
            }
            else for(index in 0 until spans.length()) {
                val span=spans.getJSONObject(index)
                if(span.getString("kind")=="text" && !noteMetadata(span)) {
                    val literal=literal(span)
                    if(literal.isNotEmpty())ui.text(literal).tag="material-literal:"+span.getString("blockId")
                }
                span.optJSONObject("asset")?.let { asset ->
                    val card=ui.card();card.tag="material-asset:"+span.getString("blockId")
                    ui.text(item.getString("title"),NativeFontRole.SECTION,card)
                    ui.text(asset.getString("mimeType"),NativeFontRole.SUPPORT,card)
                    ui.text(MoteI18n.text(if(item.getJSONObject("retention").getString("original")=="retained")"原件已保留" else "原件不可用"),NativeFontRole.META,card)
                }
            }
            val range = value.getJSONObject("textRange")
            if (projected == null && !range.isNull("nextOffset")) ui.button(MoteI18n.text("继续展开")) { material(id, item.getString("revision"), range.getInt("nextOffset")) }
            projected?.optJSONObject("next")?.let { next ->
                ui.button(MoteI18n.text("继续展开")) {
                    material(id, item.getString("revision"), sourceBlock = next.getInt("block"), sourceOffset = next.getInt("offset"))
                }
            }
            ui.disclosure(MoteI18n.text("来源与处理")) { section ->
                paged("/api/materials/" + enc(id) + "/members?limit=20&revision="+enc(item.getString("revision")), ui.card(section)) { member, card ->
                    ui.button(MoteI18n.text("查看原文"), parent = card) { evidence(member.getString("ref")) }
                }
            }
            item.optJSONObject("attributionContext")?.let { context ->
                ui.disclosure(MoteI18n.text("内容与我的关系")) { section ->
                    val card = ui.card(section); ui.text(MoteI18n.text("内容与我的关系") + " · " + relationLabel(context.optString("ownerRelation")), parent = card)
                    val basis = when (context.optString("basis")) {
                        "owner_material" -> MoteI18n.text("你对这份资料的声明")
                        "owner_source" -> MoteI18n.text("你对来源的声明")
                        "connector" -> MoteI18n.text("来源提供的上下文")
                        else -> MoteI18n.text("尚无归属声明")
                    }; ui.text(MoteI18n.text("归属依据") + " · " + basis, parent = card)
                    if (current.getString("revision") == item.getString("revision")) {
                        ui.text(MoteI18n.text("纠正内容归属（可选）"), parent = card)
                        val (choice, options) = relationSelector(context.optJSONObject("correction")?.optString("ownerRelation").orEmpty().let { if (it == "null") "" else it }, false, card)
                        ui.button(MoteI18n.text("保存归属声明"), true, parent = card) {
                            val relation = options[choice.selectedItemPosition]
                            ui.work(MoteI18n.text("正在保存…"), { api.patch("/api/materials/" + enc(id) + "/context", JSONObject().put("expectedRevision", item.getString("revision")).put("ownerRelation", relation.ifEmpty { null } ?: JSONObject.NULL)) }) { updated -> material(id, updated.getString("revision")) }
                        }
                    }
                }
            }
            ui.disclosure(MoteI18n.text("技术详情")) { more ->
                values(item.getJSONObject("origin"), ui.card(more))
                if (projected != null) ui.text(pageText, parent = more)
                for (index in 0 until spans.length()) {
                    val span = spans.getJSONObject(index)
                    if (noteMetadata(span)) ui.text(literal(span), parent = more)
                    span.optJSONObject("asset")?.let { values(it, ui.card(more)) }
                }
            }
            readerAsk("material-ask") { screens.askAboutMaterial(reference, item.optString("title")) }
            ui.restoreContentScroll(0)
        }
    }

    private fun hasSourceView(item: JSONObject): Boolean {
        val version = item.optInt("schemaVersion")
        return when (item.optString("kind")) {
            "mote.capture-event", "mote.screen-segment", "mote.ui-page-object", "mote.state-series" -> version == 1
            "mote.notification" -> version == 2
            "mote.calendar", "mote.file", "mote.event", "mote.message", "mote.metric", "mote.memory" -> version in 1..2
            else -> false
        }
    }

    private fun renderSourceMaterial(items: JSONArray, archived: Boolean, returnToMaterial: () -> Unit) {
        for (index in 0 until items.length()) {
            val item = items.getJSONObject(index)
            val bodyText = item.optString("text")
            val ref = item.optString("sourceRef")
            if (item.optString("type") == "asset") {
                ui.text(MoteI18n.text("归档附件") + " · " + item.optString("mimeType"))
            }
            if (item.optBoolean("referenceOnly")) ui.text(MoteI18n.text("此来源仅保留引用与元数据，未导入正文。"))
            if (bodyText.isNotBlank()) ui.text(bodyText).apply { setTextIsSelectable(true); tag = "material-literal:" + item.getString("blockId") }
            if (ref.isNotBlank()) {
                val sourceType = item.optString("sourceType")
                val fileId = if (archived && sourceType == "file") CentralEvidenceReference.captureId(ref) else null
                val action = when {
                    fileId != null -> "查看文件详情"
                    sourceType == "screen" -> "查看原图"
                    else -> "查看原始记录"
                }
                ui.button(MoteI18n.text(action)) {
                    if (fileId == null) evidence(ref)
                    else file(fileId, returnTo = returnToMaterial)
                }
            }
        }
    }
    private fun files() {
        val search = ui.field(MoteI18n.text("文件名"), query)
        ui.button(MoteI18n.text("搜索")) { query = search.text.toString(); screens.refresh() }
        paged("/api/files?limit=30&query=" + enc(query), ui.card()) { row, card ->
            ui.text(row.getJSONObject("item").optString("title"), NativeFontRole.SECTION, card)
            ui.text(row.optJSONObject("job")?.optString("state").orEmpty(), parent = card)
            ui.button(MoteI18n.text("查看详情"), parent = card) { file(row.getString("captureId")) }.tag = "archive-file:" + row.getString("captureId")
        }
        ui.button(MoteI18n.text("处理设置")) { CentralAdmin(screens).fileSettings() }
    }
    fun openFile(id: String) { java.util.UUID.fromString(id); file(id) }
    private fun file(id: String, offset: Int = 0, returnTo: (() -> Unit)? = null) {
        val api = client
        // A revoked source must not leave a previously loaded body on screen.
        body.removeAllViews()
        ui.work(MoteI18n.text("正在读取文件…"), {
            val row = api.get("/api/files/" + enc(id))
            val rawView = api.get("/api/files/" + enc(id) + "/view")
            Triple(row, rawView, api.get("/api/files/" + enc(id) + "/chunks?offset=$offset"))
        }) { (row, rawView, chunks) ->
            body.removeAllViews(); screens.setBack { returnTo?.invoke() ?: screens.refresh() }
            ui.restoreContentScroll(0)
            val item = row.getJSONObject("item")
            val fileView = CentralFileView.forDetail(row, rawView)
            val mime = item.optString("mimeType")
            ui.text(item.optString("title"), NativeFontRole.TITLE_MOBILE)
            if (mime.isNotBlank()) ui.text(mime, NativeFontRole.META)
            if (fileView?.let { it.hasOriginal && it.canOpenOriginal } == true) {
                val path = "/api/files/" + enc(id) + "/content"
                if (mime.startsWith("image/")) readerHero(path, archivedFile = true)
                if (mime.startsWith("audio/")) {
                    val controls = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
                    ui.button(MoteI18n.text("播放录音")) {
                        controls.removeAllViews()
                        screens.playAudio(path, controls)
                    }
                    body.addView(controls)
                }
                ui.button(MoteI18n.text("保存原件")) { ui.saveCentral(path, item.optString("title", "mote-file"), mime.ifBlank { "application/octet-stream" }) }
            }
            item.optString("text").takeIf(String::isNotBlank)?.let { ui.text(it) }
            val job = row.optJSONObject("job")
            val jobState = job?.optString("state").orEmpty()
            val cancellation = row.optJSONObject("cancellation")
            if (jobState in setOf("waiting", "running", "failed")) {
                ui.text(processingState(jobState, job?.optString("error").orEmpty()), NativeFontRole.SUPPORT)
            }
            val items = chunks.optJSONArray("items") ?: JSONArray()
            for (i in 0 until items.length()) {
                val chunk = items.getJSONObject(i); val card = ui.card()
                val fileEvidence = chunk.optJSONObject("fileEvidence")
                val speaker = fileEvidence?.let { AssistantJson.optional(it, "speaker") }
                val original = chunk.optString("ocrText").let { text -> if (speaker == null) text else text.removePrefix("[$speaker] ") }
                if (speaker != null) {
                    val named = fileEvidence?.optJSONObject("speakerAttribution")?.let { AssistantJson.optional(it, "name") }
                    val index = speaker.takeIf { it.startsWith("SPEAKER_") }?.substringAfter("SPEAKER_")?.toIntOrNull()
                    val label = named ?: index?.takeIf { it in 0 until Int.MAX_VALUE }?.let { MoteI18n.text("说话人 {0}", it + 1) } ?: speaker
                    ui.text(label, NativeFontRole.META, card)
                }
                ui.text(original, parent = card)
                if (fileEvidence != null) ui.button(MoteI18n.text("纠正此段"), parent = card) {
                    val text = ui.field(MoteI18n.text("纠正此段文字"), original, multiline = true, parent = card)
                    ui.button(MoteI18n.text("保存纠正"), true, parent = card) {
                        val value = text.text.toString()
                        ui.work(MoteI18n.text("正在保存…"), {
                            api.post("/api/files/" + enc(id) + "/corrections", JSONObject().put("artifactId", fileEvidence.getString("artifactId"))
                                .put("chunkId", chunk.getString("id")).put("originalText", original).put("correctedText", value))
                        }) { file(id, offset, returnTo) }
                    }
                }
            }
            if (!chunks.isNull("nextOffset")) ui.button(MoteI18n.text("继续展开")) { file(id, chunks.getInt("nextOffset"), returnTo) }
            ui.disclosure(MoteI18n.text("处理详情")) { processing ->
                ui.text(MoteI18n.text("处理状态") + " · " + processingState(job?.optString("state").orEmpty(), job?.optString("error").orEmpty(), job == null), parent = processing)
                if (job != null) {
                    ui.text(MoteI18n.text("阶段") + " · " + job.optString("stage"), parent = processing)
                    ui.text(MoteI18n.text("摘要") + " · " + processingState(job.optString("summary_state"), job.optString("error")), parent = processing)
                    if (!job.isNull("error") && job.optString("error").isNotBlank()) ui.text(job.getString("error"), parent = processing)
                }
                if (fileView != null) FileViewPresentation.summary(fileView).lines.forEach { line -> ui.text(line, NativeFontRole.META, processing) }
                else if (row.optBoolean("originMissing")) ui.text(MoteI18n.text(" · 来源已不可见，中央归档仍可使用").trim(), parent = processing)
                if (fileView == null) ui.text(MoteI18n.text("原件状态暂不可确认；正文仍可读取。"), NativeFontRole.META, processing)
                when (cancellation?.optString("wait")) {
                    "running" -> ui.text(MoteI18n.text("已请求停止，外部结果待核实，远端工作仍可能运行。"), parent = processing)
                    "unknown" -> ui.text(MoteI18n.text("上次处理是否结束未知，重试可能重复执行。确认后继续。"), parent = processing)
                }
                if (job != null) ui.disclosure(MoteI18n.text("技术详情"), parent = processing) { target -> ui.text(job.toString(2), parent = target) }
                val artifacts = row.optJSONArray("artifacts") ?: JSONArray()
                if (item.optString("mimeType").startsWith("audio/") || (0 until artifacts.length()).any { artifacts.optJSONObject(it)?.let { value -> value.optString("kind") == "transcript" && value.optBoolean("providerSupplied") } == true }) {
                    listOf(AdvancedWebTarget.RecordingTool.SPEAKERS, AdvancedWebTarget.RecordingTool.COMPARE, AdvancedWebTarget.RecordingTool.RAW).forEach { tool ->
                        val target = AdvancedWebTarget.Recording(id, tool)
                        ui.button(ui.advancedWebLabel(target), parent = processing) { ui.openAdvancedWeb(target) }
                    }
                }
                ui.button(MoteI18n.text("导出"), parent = processing) {
                    ui.saveCentral("/api/files/" + enc(id) + "/export", "mote-file.tar.gz", "application/gzip")
                }
                if (cancellation?.optBoolean("canCancel") == true) ui.button(MoteI18n.text("停止处理"), parent = processing) {
                    ui.work(MoteI18n.text("正在停止处理…"), { api.post("/api/files/" + enc(id) + "/cancel") }) { file(id, offset, returnTo) }
                }
                if (cancellation?.optString("wait") != "running") listOf("transcribe" to "转写", "diarize" to "说话人分离", "summary" to "摘要").forEach { (stage, label) ->
                    ui.button(MoteI18n.text("重试") + " · " + MoteI18n.text(label), parent = processing) {
                        val retry = {
                            ui.work(MoteI18n.text("正在处理…"), { api.post("/api/files/" + enc(id) + "/retry", JSONObject().put("stage", stage).put("confirmUnknown", cancellation?.optString("wait") == "unknown")) }) { file(id, offset, returnTo) }
                        }
                        if (cancellation?.optString("wait") == "unknown") screens.confirm(MoteI18n.text("确认重试"), MoteI18n.text("上次处理是否结束未知，重试可能重复执行。确认后继续。"), retry) else retry()
                    }
                }
                ui.button(MoteI18n.text("删除文件"), parent = processing) { screens.confirm(MoteI18n.text("删除中央文件"), MoteI18n.text("删除中央保存的这份文件。不会删除设备上的原件，也不会改变来源同步策略。删除后无法恢复。")) {
                    ui.work(MoteI18n.text("正在删除…"), { CentralDeletion.delete(api,"/api/files/" + enc(id)) }) { screens.refresh() }
                } }
            }
        }
    }
    private fun processingState(state: String, reason: String = "", notScheduled: Boolean = false): String {
        val key = CentralProcessingPresentation.stateKey(state, reason, notScheduled) ?: when (state) {
            "waiting" -> "等待处理"
            "running" -> "运行中"
            "blocked" -> "受阻"
            "failed" -> "处理失败"
            "succeeded" -> "已完成"
            "cancelled" -> "已取消"
            "skipped" -> "已跳过"
            "stale" -> "来源变化待重验"
            else -> return state
        }
        return MoteI18n.text(key)
    }
    private val onboardingRefresh = Runnable { if (onboardingVisible && body.isAttachedToWindow) refreshOnboarding(silent = true) }
    private fun persistOnboarding() {
        runCatching {
            val session = onboardingSession
            onboardingState.write(if (session == null) JSONObject() else AssistantOnboardingPresentation.save(session))
        }
    }
    private fun onboarding() {
        onboardingVisible = true
        if (onboardingSession == null) {
            onboardingSession = runCatching { AssistantOnboardingPresentation.restore(onboardingState.read()) }.getOrNull()
            onboardingSession?.refs?.forEach(onboardingSelected::add)
        }
        body.removeAllViews(); screens.setBack { screens.refresh() }
        body.setPadding(ui.moteDp(16), 0, ui.moteDp(16), ui.moteDp(24))
        renderOnboarding()
        if (onboardingSession?.id != null) refreshOnboarding() else loadOnboardingMaterials()
    }
    private fun renderOnboarding() {
        onboardingVisible = true
        body.removeAllViews()
        ui.text(MoteI18n.text("初次认识"), NativeFontRole.TITLE_MOBILE)
        ui.text(MoteI18n.text("只处理你勾选的已同步资料；不会重新上传本机文件，也不会自动扩大来源范围。"), NativeFontRole.SUPPORT)
        ui.text(MoteI18n.text("初次认识会使用你已连接的模型处理所选资料。"), NativeFontRole.META)
        val progress = onboardingProgress
        if (progress != null) {
            ui.text(MoteI18n.text("状态") + " · " + AssistantOnboardingPresentation.progressStateLabel(progress.state), NativeFontRole.SECTION)
            ui.text(MoteI18n.text("同步") + " · " + AssistantOnboardingPresentation.coverageLabel(progress.sync))
            ui.text(MoteI18n.text("提取") + " · " + AssistantOnboardingPresentation.coverageLabel(progress.extraction))
            ui.text(MoteI18n.text("理解") + " · " + AssistantOnboardingPresentation.coverageLabel(progress.semantic))
            ui.text(MoteI18n.text("已完成 {0} 份，待补 {1} 份，失败 {2} 份", progress.completed, progress.pending, progress.failed), NativeFontRole.META)
            if (progress.items.isNotEmpty()) {
                val group = MoteComponents.group(ui); body.addView(group)
                progress.items.forEachIndexed { index, item ->
                    if (index > 0) group.addView(MoteComponents.divider(ui))
                    group.addView(MoteComponents.row(ui, null, item.title,
                        subtitle = AssistantOnboardingPresentation.stateLabel(item.state) + (item.reason?.let { " · " + it } ?: "")))
                }
            }
            if (!progress.terminal) ui.button(MoteI18n.text("取消这次认识")) { cancelOnboarding() }
            else ui.button(MoteI18n.text("重新选择资料")) { resetOnboarding() }
            ui.button(MoteI18n.text("刷新进度")) { refreshOnboarding() }
            if (!progress.terminal) scheduleOnboardingRefresh() else body.removeCallbacks(onboardingRefresh)
            return
        }
        if (onboardingSession?.id != null) {
            ui.text(MoteI18n.text("这次认识的进度暂不可读取；原任务仍保留。"), NativeFontRole.META)
            ui.button(MoteI18n.text("刷新进度")) { refreshOnboarding() }
            if (onboardingSession?.revision != null) ui.button(MoteI18n.text("取消这次认识")) { cancelOnboarding() }
            return
        }
        val materials = onboardingMaterials.values.toList()
        if (materials.isEmpty()) ui.text(MoteI18n.text("中央尚未返回可认识的资料。"), NativeFontRole.META)
        else {
            val group = MoteComponents.group(ui); body.addView(group)
            materials.forEachIndexed { index, material ->
                if (index > 0) group.addView(MoteComponents.divider(ui))
                val check = CheckBox(ui).apply {
                    text = material.title; isChecked = material.ref in onboardingSelected; minHeight = ui.moteDp(48)
                    setOnCheckedChangeListener { _, checked -> if (checked) onboardingSelected.add(material.ref) else onboardingSelected.remove(material.ref) }
                }
                group.addView(check)
                val state = when (material.state) {
                    "complete" -> MoteI18n.text("已完成"); "partial" -> MoteI18n.text("部分可用"); "failed" -> MoteI18n.text("失败")
                    else -> MoteI18n.text("待处理")
                }
                ui.text(MoteI18n.text("提取") + " · " + state, NativeFontRole.META, group)
            }
        }
        if (onboardingCursor != null) ui.button(MoteI18n.text("加载更多")) { loadOnboardingMaterials(onboardingCursor) }
        ui.text(MoteI18n.text("已选择 {0} 份资料", onboardingSelected.size), NativeFontRole.META)
        ui.button(MoteI18n.text("开始认识"), true) { startOnboarding() }
        ui.button(MoteI18n.text("刷新")) { loadOnboardingMaterials() }
    }
    private fun scheduleOnboardingRefresh() {
        body.removeCallbacks(onboardingRefresh)
        if (onboardingProgress?.terminal != true && onboardingSession?.id != null) body.postDelayed(onboardingRefresh, 4000)
    }
    private fun loadOnboardingMaterials(cursor: String? = null) {
        if (onboardingBusy) return
        onboardingBusy = true
        val api = client
        val path = "/api/materials?limit=30" + (cursor?.let { "&cursor=" + enc(it) } ?: "")
        ui.work(MoteI18n.text("正在读取…"), { runCatching { api.get(path) } }) { result ->
            onboardingBusy = false
            result.onSuccess { page ->
                AssistantOnboardingPresentation.materials(page).forEach { onboardingMaterials[it.ref] = it }
                onboardingCursor = page.optString("nextCursor").takeIf { it.isNotBlank() && it != "null" }
                if (onboardingSession == null) renderOnboarding()
            }.onFailure { error -> ui.notice(error.message ?: MoteI18n.text("操作失败")) }
        }
    }
    private fun startOnboarding() {
        if (onboardingBusy) return
        val selected = onboardingSelected.toList()
        if (selected.isEmpty()) { ui.notice(MoteI18n.text("尚未选择资料")); return }
        val session = onboardingSession
        val retry = session?.takeIf { it.canRetryStart && it.refs.toSet() == selected.toSet() }
        val scope = retry?.let { runCatching { AssistantOnboardingPresentation.scopeOf(it) }.getOrNull() }
            ?: runCatching {
                val chosen = selected.map { ref -> onboardingMaterials[ref] ?: error(MoteI18n.text("资料已变化，重新选择当前版本")) }
                AssistantOnboardingPresentation.scope(chosen)
            }.getOrElse { ui.notice(it.message ?: MoteI18n.text("操作失败")); return }
        val requestId = retry?.requestId ?: AssistantOnboardingPresentation.newRequestId()
        val refs = retry?.refs ?: selected
        val request = runCatching { AssistantOnboardingPresentation.request(requestId, refs, scope) }
            .getOrElse { ui.notice(it.message ?: MoteI18n.text("操作失败")); return }
        onboardingSession = AssistantOnboardingPresentation.Session(requestId, refs, scope.toString())
        persistOnboarding(); onboardingBusy = true
        val api = client
        ui.work(MoteI18n.text("正在开始认识…"), { runCatching { AssistantOnboardingPresentation.progress(api.post("/api/assistant/onboarding", request)) } }) { result ->
            onboardingBusy = false
            result.onSuccess { progress ->
                val accepted = onboardingSession?.accepted(progress) ?: return@onSuccess
                onboardingSession = accepted; onboardingProgress = progress; persistOnboarding(); renderOnboarding()
            }.onFailure { error ->
                // Keep the request id across transport loss so a retry cannot
                // create a second command; only rejected input starts over.
                if (error is CentralFailure && error.status in setOf(400, 409, 422)) { onboardingSession = null; persistOnboarding() }
                ui.notice(error.message ?: MoteI18n.text("操作失败"))
                renderOnboarding()
            }
        }
    }
    private fun refreshOnboarding(silent: Boolean = false) {
        if (onboardingBusy) return
        val session = onboardingSession ?: return
        val id = session.id ?: return
        val scope = runCatching { AssistantOnboardingPresentation.scopeOf(session) }.getOrElse { ui.notice(it.message ?: MoteI18n.text("操作失败")); return }
        onboardingBusy = true
        val api = client
        ui.work(if (silent) "" else MoteI18n.text("正在读取…"), {
            runCatching { AssistantOnboardingPresentation.progress(api.get("/api/assistant/onboarding/" + enc(id) + "?scope=" + enc(scope.toString()))) }
        }) { result ->
            onboardingBusy = false
            result.onSuccess { progress ->
                val accepted = session.accepted(progress) ?: return@onSuccess
                onboardingSession = accepted; onboardingProgress = progress; persistOnboarding(); renderOnboarding()
            }.onFailure { error ->
                if (error is CentralFailure && error.status in setOf(404, 410)) {
                    onboardingSession = session.copy(id = null, revision = null, state = null); onboardingProgress = null; persistOnboarding()
                    ui.notice(MoteI18n.text("这次认识已结束，重新选择资料"))
                } else if (error is CentralFailure && error.status == 409) {
                    onboardingProgress = null
                    ui.notice(MoteI18n.text("资料已变化，重新选择当前版本"))
                } else ui.notice(error.message ?: MoteI18n.text("操作失败"))
                renderOnboarding()
            }
        }
    }
    private fun cancelOnboarding() {
        if (onboardingBusy) return
        val session = onboardingSession ?: return
        val id = onboardingProgress?.id ?: session.id ?: return
        val revision = onboardingProgress?.revision ?: session.revision ?: run {
            ui.notice(MoteI18n.text("这次认识的进度暂不可读取；原任务仍保留。")); return
        }
        val scope = runCatching { AssistantOnboardingPresentation.scopeOf(session) }.getOrElse { ui.notice(it.message ?: MoteI18n.text("操作失败")); return }
        onboardingBusy = true
        val api = client
        ui.work(MoteI18n.text("正在取消这次认识…"), {
            runCatching { api.post("/api/assistant/onboarding/" + enc(id) + "/cancel", AssistantOnboardingPresentation.cancelRequest(id, revision, scope)) }
        }) { result ->
            onboardingBusy = false
            result.onSuccess {
                onboardingSession = null; onboardingProgress = null; onboardingSelected.clear(); onboardingMaterials.clear(); onboardingCursor = null
                persistOnboarding(); renderOnboarding(); loadOnboardingMaterials()
            }.onFailure { error -> ui.notice(error.message ?: MoteI18n.text("操作失败")) }
        }
    }
    private fun resetOnboarding() {
        body.removeCallbacks(onboardingRefresh)
        onboardingSession = null; onboardingProgress = null; onboardingSelected.clear(); persistOnboarding()
        renderOnboarding()
        if (onboardingMaterials.isEmpty()) loadOnboardingMaterials()
    }
    private fun sources() {
        onboardingVisible = false; body.removeCallbacks(onboardingRefresh)
        ui.button(MoteI18n.text("本机来源")) { ui.startActivity(android.content.Intent(ui, SourcesActivity::class.java)) }
        ui.button(MoteI18n.text("连接更多来源")) { CentralAdmin(screens).connectors() }
        ui.button(MoteI18n.text("初次认识已同步资料")) { onboarding() }.tag = "assistant-onboarding"
        ui.text(MoteI18n.text("只处理你勾选的已同步资料；不会重新上传本机文件，也不会自动扩大来源范围。"), NativeFontRole.META)
        paged("/api/sources", ui.card()) { row, card ->
            ui.text(row.optString("name"), NativeFontRole.SECTION, card); ui.text(row.optString("kind") + " · " + row.optString("deviceId"), parent = card)
            ui.button(MoteI18n.text("编辑来源"), parent = card) {
                val name = ui.field(MoteI18n.text("名称"), row.optString("name"), parent = card)
                ui.text(MoteI18n.text("来源内容归属（可选）"), parent = card)
                ui.text(MoteI18n.text("来源声明应用于已有和新资料；单份资料的声明优先。"), parent = card)
                val (relation, relations) = relationSelector(row.optString("ownerRelation"), true, card)
                val enabled = CheckBox(ui).apply { text = MoteI18n.text("启用"); isChecked = row.optBoolean("enabled") }; card.addView(enabled)
                val policies = listOf("archive", "snapshot", "reference")
                val policy = Spinner(ui).apply { adapter = ArrayAdapter(ui, android.R.layout.simple_spinner_dropdown_item, policies)
                    setSelection(policies.indexOf(row.optString("retention")).coerceAtLeast(0)) }; card.addView(policy)
                ui.button(MoteI18n.text("保存设置"), true, parent = card) {
                    val api = client; val request = JSONObject().put("name", name.text.toString()).put("enabled", enabled.isChecked).put("retention", policies[policy.selectedItemPosition]).put("ownerRelation", relations[relation.selectedItemPosition].ifEmpty { null } ?: JSONObject.NULL)
                    ui.work(MoteI18n.text("正在保存…"), { api.patch("/api/sources/" + enc(row.getString("id")), request) }) { screens.refresh() }
                }
            }
            ui.button(MoteI18n.text("来源资料"), parent = card) {
                body.removeAllViews(); screens.setBack { screens.refresh() }
                paged("/api/sources/" + enc(row.getString("id")) + "/items?limit=30", ui.card()) { item, child ->
                    ui.text(item.optString("title"), NativeFontRole.ROW, child); ui.text(item.optString("text"), parent = child)
                    item.optString("captureId").takeIf { it.isNotBlank() }?.let { id -> ui.button(MoteI18n.text("查看原文"), parent = child) { captureEvidence(id) } }
                    ui.button(MoteI18n.text("历史版本"), parent = child) {
                        val api = client
                        ui.work(MoteI18n.text("正在读取…"), { api.get("/api/sources/" + enc(row.getString("id")) + "/history?externalId=" + enc(item.getString("externalId"))) }) { history -> values(history, child) }
                    }
                }
            }
        }
    }
    private val topics by lazy { dev.mote.collector.plugins.NativeLibraryPlugin.owner(ui).topics(screens, { target, management ->
        if (management) ui.button(MoteI18n.text("记忆设置"), parent = target) { CentralAdmin(screens).memorySettings() }
        else {
            memoryDeletionNotice?.takeIf { it.first === client }?.let { ui.text(it.second, parent = target) }
            ui.button(MoteI18n.text("手动提取记忆"), parent = target) { CentralAdmin(screens).memoryJobs() }
        }
    }, ::memoryStatus) { id, back, accept -> memory(id, back, accept) } }
    private fun memories() = topics.show()
    fun saveTopics(out: android.os.Bundle) = topics.save(out)
    fun restoreTopics(value: android.os.Bundle) = topics.restore(value)
    fun refreshTopics() = topics.refresh()
    fun resumeTopics() = topics.resume()
    fun pollTopics() = topics.poll()
    fun clearTopics() {
        refreshList = null
        topics.clear()
    }
    private fun memoryStatus(row: JSONObject): String = when (row.optString("status")) {
                "proposed" -> MoteI18n.text("待重新处理")
                "published" -> when {
                    !row.isNull("supersededBy") && row.optString("supersededBy").isNotBlank() &&
                        (row.isNull("supersededAt") || java.time.Instant.parse(row.getString("supersededAt")).toEpochMilli() <= System.currentTimeMillis()) -> MoteI18n.text("已由新版本替代")
                    !row.isNull("validUntil") && java.time.Instant.parse(row.getString("validUntil")).toEpochMilli() <= System.currentTimeMillis() -> MoteI18n.text("已过期")
                    !row.isNull("validFrom") && java.time.Instant.parse(row.getString("validFrom")).toEpochMilli() > System.currentTimeMillis() -> MoteI18n.text("尚未生效")
                    else -> MoteI18n.text("已生效")
                }
                "stale" -> MoteI18n.text("需要重验")
                else -> row.optString("status")
    }
    fun openWorkMemory(id: String, returnTo: () -> Unit, accept: (JSONObject) -> Boolean, verify: (CentralClient) -> Boolean, reference: () -> WorkMemoryReference?, onOpened: () -> Unit, onFailure: (Throwable) -> Unit) = memory(id,returnTo,accept,verify,reference,onOpened,onFailure)
    private fun memory(id: String, returnTo: (() -> Unit)? = null, accept: ((JSONObject) -> Boolean)? = null, verify: ((CentralClient) -> Boolean)? = null, reference: (() -> WorkMemoryReference?)? = null, onOpened: (() -> Unit)? = null, onFailure: ((Throwable) -> Unit)? = null) {
        val api = client
        ui.work(MoteI18n.text("正在读取记忆…"), { runCatching {
            if(verify!=null && !verify(api))throw WorkMemoryUnavailable()
            val row=api.get("/api/memories/" + enc(id))
            if(verify!=null && !verify(api))throw WorkMemoryUnavailable()
            row
        } }) { result ->
            val row=result.getOrElse { error->if(onFailure!=null)onFailure(error) else ui.requestFailure(error);return@work }
            if (accept != null && !accept(row)) return@work
            body.removeAllViews(); screens.setBack { returnTo?.invoke() ?: screens.refresh() }
            val evidenceIds = row.optJSONArray("evidenceIds") ?: JSONArray()
            ui.text(row.getString("title"), NativeFontRole.TITLE_MOBILE)
            ui.text(memoryStatus(row) + " · " + evidenceIds.length() + " " + MoteI18n.text("条证据"))
            ui.text(row.optString("statement"))
            MemoryDetailPanel.validityRange(row).takeIf(String::isNotBlank)?.let { ui.text(it, NativeFontRole.META) }
            if (evidenceIds.length() > 0) {
                ui.text(MoteI18n.text("证据"), NativeFontRole.SECTION)
                for (i in 0 until evidenceIds.length()) ui.button(MoteI18n.text("查看原文依据") + " " + (i + 1)) {
                    if (returnTo == null) captureEvidence(evidenceIds.getString(i))
                    else if (verify == null) capture(evidenceIds.getString(i), id, accept)
                    else {
                        val exact=reference?.invoke() ?: return@button
                        capture(evidenceIds.getString(i), id, accept, workMemory = exact, returnToWork = returnTo, memoryFailure = onFailure)
                    }
                }
            }
            if (row.optString("uncertainty").isNotBlank()) {
                ui.text(MoteI18n.text("判断的边界"), NativeFontRole.SECTION)
                ui.text(row.optString("uncertainty"))
            }
            ui.disclosure(MoteI18n.text("更多"), eager = true) { more ->
                lateinit var correctionCard: LinearLayout
                lateinit var historyCard: LinearLayout
                lateinit var generatedCard: LinearLayout
                val menu = MoteComponents.group(ui)
                more.addView(menu, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = ui.moteDp(12) })
                fun menuRow(glyph: MoteGlyph, label: String, danger: Boolean = false, action: () -> Unit): android.view.View =
                    MoteComponents.row(ui, glyph, MoteI18n.text(label),
                        titleColor = if (danger) NativeColorRole.DANGER else NativeColorRole.INK, onClick = { action() })
                val correctRow = menuRow(MoteGlyph.COMPOSE, MemoryDetailPanel.moreItems[0]) {
                    correctionCard.visibility = if (correctionCard.visibility == android.view.View.VISIBLE) android.view.View.GONE else android.view.View.VISIBLE
                    historyCard.visibility = android.view.View.GONE; generatedCard.visibility = android.view.View.GONE
                }
                correctRow.tag = "memory-more-correct"
                menu.addView(correctRow)
                menu.addView(MoteComponents.divider(ui))
                val historyRow = menuRow(MoteGlyph.HISTORY, MemoryDetailPanel.moreItems[1]) {
                    val show = historyCard.visibility != android.view.View.VISIBLE
                    correctionCard.visibility = android.view.View.GONE; generatedCard.visibility = android.view.View.GONE
                    historyCard.visibility = if (show) android.view.View.VISIBLE else android.view.View.GONE
                    if (show && historyCard.childCount == 0) {
                        ui.text(MoteI18n.text("历史与有效时间"), NativeFontRole.SECTION, historyCard)
                        val versions = MoteComponents.group(ui)
                        historyCard.addView(versions, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = ui.moteDp(12) })
                        val currentRange = MemoryDetailPanel.validityRange(row)
                        versions.addView(MoteComponents.row(ui, null,
                            MoteI18n.text("当前版本") + " · " + row.getString("title"),
                            subtitle = currentRange.takeIf(String::isNotBlank)))
                        ui.work(MoteI18n.text("正在读取…"), { MemoryDetailPanel.history(api, id) }) { history ->
                            history.filter { it.optString("id") != id }.forEach { item ->
                                versions.addView(MoteComponents.divider(ui))
                                val range = MemoryDetailPanel.validityRange(item)
                                versions.addView(MoteComponents.row(ui, null,
                                    MoteI18n.text("历史版本") + " · " + item.optString("title"),
                                    subtitle = MoteI18n.text(if (item.has("correction") && !item.isNull("correction")) "用户纠正" else "模型生成") + " · " +
                                        MoteI18n.text("保存修订 {0}", item.optInt("version", 1)) + range.takeIf(String::isNotBlank)?.let { " · " + it }.orEmpty()))
                            }
                        }
                    }
                }
                historyRow.tag = "memory-more-history"
                menu.addView(historyRow)
                menu.addView(MoteComponents.divider(ui))
                val generationRow = menuRow(MoteGlyph.CLOCK, MemoryDetailPanel.moreItems[2]) {
                    val show = generatedCard.visibility != android.view.View.VISIBLE
                    correctionCard.visibility = android.view.View.GONE; historyCard.visibility = android.view.View.GONE
                    generatedCard.visibility = if (show) android.view.View.VISIBLE else android.view.View.GONE
                    if (show && generatedCard.childCount == 0) {
                        ui.text(MoteI18n.text("生成信息"), NativeFontRole.SECTION, generatedCard)
                        val info = MoteComponents.group(ui)
                        generatedCard.addView(info, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = ui.moteDp(12) })
                        val corrected = row.has("correction") && !row.isNull("correction")
                        row.optJSONObject("admission")?.let { admission ->
                            info.addView(MoteComponents.row(ui, null, MoteI18n.text("类型"),
                                value = MoteI18n.text(if (admission.optString("layer") == "memory") "精选记忆" else "事件与资料")))
                            info.addView(MoteComponents.divider(ui))
                            if (admission.optString("reason").isNotBlank()) { ui.text(admission.optString("reason"), parent = generatedCard) }
                            if (admission.optString("scope").isNotBlank()) { ui.text(admission.optString("scope"), parent = generatedCard) }
                            if (admission.optString("attribution").isNotBlank()) { ui.text(admission.getString("attribution"), parent = generatedCard) }
                        }
                        info.addView(MoteComponents.row(ui, null, MoteI18n.text("来源"),
                            value = MoteI18n.text(if (corrected) "用户纠正" else "模型生成")))
                        info.addView(MoteComponents.divider(ui))
                        info.addView(MoteComponents.row(ui, null, MoteI18n.text("生成时间"),
                            value = MemoryDetailPanel.displayTime(row.optString("createdAt"))))
                        if (!corrected) row.optString("model").takeIf(String::isNotBlank)?.let {
                            info.addView(MoteComponents.divider(ui))
                            info.addView(MoteComponents.row(ui, null, MoteI18n.text("模型"), value = it))
                        }
                        row.optString("skillVersion").takeIf(String::isNotBlank)?.let {
                            info.addView(MoteComponents.divider(ui))
                            info.addView(MoteComponents.row(ui, null, MoteI18n.text("Skill 版本"), value = it))
                        }
                        ui.text(MoteI18n.text(if (corrected) "这是你的主动纠正；原始说明和旧版本均已保留。" else "这是从原始资料中提取的模型判断。"), parent = generatedCard)
                        // Applicability, relationships and raw source metadata remain reachable.
                        listOf("coding", "scopeRefs", "relations", "supersededBy", "supersededAt", "staleReason").forEach { field ->
                            if (!row.isNull(field) && row.has(field)) values(JSONObject().put(field, row.get(field)), generatedCard)
                        }
                        ui.disclosure(MoteI18n.text("元数据"), parent = generatedCard) { target -> ui.text(row.toString(2), parent = target) }
                    }
                }
                generationRow.tag = "memory-more-generation"
                menu.addView(generationRow)
                menu.addView(MoteComponents.divider(ui))
                val deleteRow = menuRow(MoteGlyph.TRASH, MemoryDetailPanel.moreItems[3], danger = true) {
                    screens.confirm(MoteI18n.text(MemoryDetailPanel.deleteTitle), MoteI18n.text(MemoryDetailPanel.deleteMessage), MoteI18n.text(MemoryDetailPanel.deleteConfirm)) {
                        val exact=reference?.invoke()
                        if(reference!=null && exact==null) { onFailure?.invoke(WorkMemoryUnavailable());return@confirm }
                        val visit=ui.readVisit()
                        ui.work(MoteI18n.text("正在删除…"), { runCatching {
                            exact?.verify(api,evidenceIds.optString(0))
                            if(exact!=null)check(visit()) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
                            MemoryDetailPanel.delete(api, id)
                        } }) { result ->
                            val receipt=result.getOrElse { error->if(onFailure!=null)onFailure(error) else ui.requestFailure(error);return@work }
                            memoryDeletionNotice = api to MemoryDetailPanel.deletionNotice(receipt); returnTo?.invoke() ?: screens.refresh()
                        }
                    }
                }
                deleteRow.tag = "memory-more-delete"
                menu.addView(deleteRow)
                correctionCard = ui.card(more).apply { visibility = android.view.View.GONE }
                historyCard = ui.card(more).apply { visibility = android.view.View.GONE }
                generatedCard = ui.card(more).apply { visibility = android.view.View.GONE }
                ui.text(MoteI18n.text("纠正这条记忆"), NativeFontRole.SECTION, correctionCard)
                val title = ui.field(MoteI18n.text(MemoryDetailPanel.correctionFields[0]), row.optString("title"), parent = correctionCard)
                val statement = ui.field(MoteI18n.text(MemoryDetailPanel.correctionFields[1]), row.optString("statement"), multiline = true, parent = correctionCard)
                val uncertainty = ui.field(MoteI18n.text(MemoryDetailPanel.correctionFields[2]), row.optString("uncertainty"), multiline = true, parent = correctionCard)
                val validFrom = ui.field(MoteI18n.text(MemoryDetailPanel.correctionFields[3]), MemoryDetailPanel.editTime(MemoryDetailPanel.text(row, "validFrom")), parent = correctionCard)
                val validUntil = ui.field(MoteI18n.text(MemoryDetailPanel.correctionFields[4]), MemoryDetailPanel.editTime(MemoryDetailPanel.text(row, "validUntil")), parent = correctionCard)
                if (returnTo != null) {
                    statement.tag = MemoryTopicEdit(MoteI18n.text("纠正后的内容"), statement.text.toString(),"statement")
                    title.tag = MemoryTopicEdit(MoteI18n.text("标题"), title.text.toString(),"title")
                    uncertainty.tag = MemoryTopicEdit(MoteI18n.text("判断的边界"), uncertainty.text.toString(),"uncertainty")
                    validFrom.tag = MemoryTopicEdit(MoteI18n.text("生效时间"), validFrom.text.toString(),"validFrom")
                    validUntil.tag = MemoryTopicEdit(MoteI18n.text("失效时间"), validUntil.text.toString(),"validUntil")
                }
                val actions = LinearLayout(ui).apply { orientation = LinearLayout.HORIZONTAL; isBaselineAligned = false }
                fun saveCorrection() {
                    val corrected = runCatching {
                        MemoryDetailPanel.correctionRequest(title.text.toString(), statement.text.toString(), uncertainty.text.toString(),
                            validFrom.text.toString(), validUntil.text.toString(), row.optInt("version", 1))
                    }.getOrElse { error -> ui.notice(error.message ?: MoteI18n.text("操作失败")); return }
                    val exact=reference?.invoke()
                    if(reference!=null && exact==null) { onFailure?.invoke(WorkMemoryUnavailable());return }
                    val visit=ui.readVisit()
                    ui.work(MoteI18n.text("正在保存…"), { runCatching {
                        exact?.verify(api,evidenceIds.optString(0))
                        if(exact!=null)check(visit()) { MoteI18n.text("登录会话已变更，重新打开中央页面") }
                        MemoryDetailPanel.correct(api, id, corrected)
                    } }) { result ->
                        result.onSuccess {
                            if(reference!=null) { returnTo?.invoke();android.widget.Toast.makeText(ui,MoteI18n.text("已保存"),android.widget.Toast.LENGTH_SHORT).show() }
                            else memory(id, returnTo, accept, verify, reference, onOpened, onFailure)
                        }.onFailure { error->if(onFailure!=null)onFailure(error) else ui.requestFailure(error) }
                    }
                }
                val cancel = Button(ui).apply {
                    text = MoteI18n.text(MemoryDetailPanel.correctionCancel)
                    setOnClickListener { correctionCard.visibility = android.view.View.GONE }
                }
                MoteUi.button(cancel)
                actions.addView(cancel, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = ui.moteDp(8) })
                val save = Button(ui).apply {
                    text = MoteI18n.text(MemoryDetailPanel.correctionAction)
                    setOnClickListener { saveCorrection() }
                }
                MoteUi.button(save, true)
                actions.addView(save, LinearLayout.LayoutParams(0, -2, 1f))
                correctionCard.addView(actions, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = ui.moteDp(8) })
            }
            if (onOpened != null) onOpened() else if (returnTo != null) ui.scheduleMemoryTopicsPoll()
        }
    }
    private fun insights() = screens.showInsights()
    private fun readerHead(meta: String, title: String, share: String, details: (() -> Unit)? = null, more: () -> Unit) {
        val bar = LinearLayout(ui).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END or Gravity.CENTER_VERTICAL
            tag = "library-reader-bar"
        }
        details?.let { bar.addView(NativeOriginalDetail.barButton(ui, MoteGlyph.CLOCK, "来源与处理", "library-reader-details", it)) }
        if (share.isNotBlank()) bar.addView(NativeOriginalDetail.barButton(ui, MoteGlyph.SHARE, "分享", "library-reader-share") { NativeOriginalDetail.share(ui.hostActivity(), share) })
        bar.addView(NativeOriginalDetail.barButton(ui, MoteGlyph.MORE, "更多", "library-reader-more", more))
        body.addView(bar, LinearLayout.LayoutParams(-1, -2))
        ui.text(title, NativeFontRole.TITLE_MOBILE).setPadding(0, ui.moteDp(2), 0, ui.moteDp(4))
        if (meta.isNotBlank()) ui.text(meta, NativeFontRole.META).apply { MoteUi.textColor(this, NativeColorRole.MUTED) }
    }
    /** The record's image leads its words: full width, at most 360dp tall, a quiet tile while it loads. */
    private fun readerHero(path: String, archivedFile: Boolean = false) {
        val slot = FrameLayout(ui).apply { tag = "library-reader-hero" }
        body.addView(slot, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = ui.moteDp(12) })
        slot.addView(MoteComponents.skeletonTile(ui, MoteI18n.text("正在读取原图…")), FrameLayout.LayoutParams(-1, ui.moteDp(220)))
        ui.readerImage(path, archivedFile) { bitmap ->
            if (slot.parent == null) { bitmap?.recycle(); return@readerImage }
            slot.removeAllViews()
            if (bitmap == null) slot.addView(TextView(ui).apply { text = MoteI18n.text("图片暂不可用。"); MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.MUTED) })
            else slot.addView(ImageView(ui).apply {
                setImageBitmap(bitmap); scaleType = ImageView.ScaleType.FIT_CENTER; adjustViewBounds = true; maxHeight = ui.moteDp(360)
                contentDescription = MoteI18n.text("查看原图"); val edge = ui.moteDp(1); setPadding(edge, edge, edge, edge)
                setOnClickListener { if (slot.isAttachedToWindow) screens.showOriginalImage(bitmap) }
                NativePresentationStyles.bind(this, "reader-hero") { it.background = MoteUi.shape(ui, NativeColorRole.SURFACE_SUNKEN, NativeRadiusRole.CONTAINER, true, NativeColorRole.HAIR) }
                outlineProvider = android.view.ViewOutlineProvider.BACKGROUND; clipToOutline = true
            }, FrameLayout.LayoutParams(-1, -2))
        }
    }
    private fun readerAsk(key: String, action: () -> Unit) = ui.readerDock(NativeOriginalDetail.askBar(ui, key) { action() })
    private fun showDetail(detail: () -> OriginalDetailPresentation) {
        screens.showOriginalDetail(detail())
    }
    /** The time the phone reader shows for the same record. */
    private fun readerTime(value: String): String =
        runCatching { DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.MEDIUM).withLocale(MoteI18n.locale()).withZone(ZoneId.systemDefault()).format(Instant.parse(value)) }.getOrDefault(value)
    fun paged(path: String, target: LinearLayout, cursor: String? = null, render: (JSONObject, LinearLayout) -> Unit) {
        refreshList = { if (target.parent != null) paged(path, target, cursor, render) }
        val api = client
        ui.work(MoteI18n.text("正在读取…"), { api.get(path + (cursor?.let { (if (path.contains('?')) "&" else "?") + "cursor=" + enc(it) } ?: "")) }) { result ->
            renderPage(path, target, cursor, result, render)
        }
    }
    private fun renderPage(path: String, target: LinearLayout, cursor: String?, result: JSONObject, render: (JSONObject, LinearLayout) -> Unit) {
            target.removeAllViews()
            val items = result.optJSONArray("items") ?: result.optJSONArray("entries") ?: result.optJSONArray("jobs") ?: JSONArray()
            if (items.length() == 0) ui.text(MoteI18n.text("当前范围内暂无条目。未列出的记录仍可能存在。"), parent = target)
            for (i in 0 until items.length()) render(items.getJSONObject(i), ui.card(target))
            if (cursor != null) ui.button(MoteI18n.text("返回第一页"), parent = target) { paged(path, target, render = render) }
            CentralScreens.next(result)?.let { next -> ui.button(MoteI18n.text("下一页"), parent = target) { paged(path, target, next, render) } }
            if (!result.isNull("nextOffset") && result.has("nextOffset")) ui.button(MoteI18n.text("下一页"), parent = target) {
                val nextPath = if (Regex("[?&]offset=\\d+").containsMatchIn(path)) path.replace(Regex("offset=\\d+"), "offset=" + result.getInt("nextOffset"))
                    else path + (if (path.contains('?')) "&" else "?") + "offset=" + result.getInt("nextOffset")
                paged(nextPath, target, render = render)
            }
    }
    private fun values(value: JSONObject, target: LinearLayout) = CentralAdmin(screens).values(value, target)
}
