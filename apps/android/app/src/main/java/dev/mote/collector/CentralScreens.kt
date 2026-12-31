package dev.mote.collector

import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.provider.OpenableColumns
import android.text.Editable
import android.text.InputFilter
import android.text.TextWatcher
import android.text.style.ReplacementSpan
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.*
import dev.mote.collector.plugins.AssistantPlugin
import dev.mote.collector.plugins.CapturePlugin
import dev.mote.collector.plugins.NativeAdministrationPlugin
import dev.mote.collector.plugins.NativeAskPlugin
import dev.mote.collector.plugins.NativeAskLocalChat
import dev.mote.collector.plugins.NativeWorkDiscoveryPlugin
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import dev.mote.collector.ui.MoteIconButtonStyle
import dev.mote.collector.ui.moteDisclosureGlyph
import dev.mote.collector.ui.moteGlyph
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

internal class CentralScreens(val ui: CentralContent, val body: LinearLayout, private val directory: File) {
    val client get() = requireNotNull(ui.client)
    private val cipher = ui.secretBox()
    private val askOwner = NativeAskPlugin.owner(ui)
    private val ask = askOwner.controller(directory)
    private val localChat by lazy { NativeAskPlugin.localChat(ui) }
    private val noteStore = CentralNoteStore(directory, cipher)
    private val importStore = CentralImports(File(directory, "import-pending"), cipher)
    private val attachmentStore = CentralStateFile(directory, "attachment-times", cipher)
    private val insightStore = CentralStateFile(directory, "insight-request", cipher)
    private val draftFailure = java.util.concurrent.atomic.AtomicReference<Throwable?>(null)
    var importInstruction = ""
    private var player: android.media.MediaPlayer? = null
    private var originalImage: android.app.Dialog? = null
    @Volatile private var audioFile: File? = null
    private var askStreamRunId: String? = null
    private var askStreamCancelled = java.util.concurrent.atomic.AtomicBoolean(true)
    private val askStreamText = linkedMapOf<String, String>()
    private val askStreamViews = linkedMapOf<String, TextView>()
    fun close() { body.removeCallbacks(expireReceipts); stopAskStream(); askFailureDialog?.dismiss(); askFailureDialog = null; originalImage?.dismiss(); originalImage = null; player?.release(); player = null; audioFile?.delete(); audioFile = null; admin.close() }
    private val askState get() = ask.state
    private val noteWriter = LatestWriter<JSONObject>(CentralDraftWrites.executor) {
        runCatching { noteStore.edit(it.getString("text"), it.getString("mood"), it.getJSONArray("attachments")) }
            .onSuccess { draftFailure.set(null) }.onFailure(draftFailure::set)
    }
    private var currentPage = "ask"
    private var question: EditText? = null
    private var preset: Spinner? = null
    private var model: EditText? = null
    private var modelSettings = JSONObject()
    private var mainConversationId: String? = null
    private var lastConversation: JSONObject? = null
    private var lastConversationCursor: String? = null
    private var chatTasks = emptyList<JSONObject>()
    private var supplementLabel: TextView? = null
    private var supplementBox: LinearLayout? = null
    private var chatDetails = emptyMap<String, ChatDetails>()
    private var messages: LinearLayout? = null
    private var scopeBox: LinearLayout? = null
    private var scopeChip: LinearLayout? = null
    private var scopeIcon: ImageView? = null
    private var scopeLabel: TextView? = null
    private var scopeClear: ImageButton? = null
    private var askFailureAction: TextView? = null
    private var askFailureDialog: android.app.AlertDialog? = null
    private var askOffline = false
    private var offlineNotice: LinearLayout? = null
    private var send: android.view.View? = null
    private var voice: View? = null
    private var checkRun: Button? = null
    private var retryRun: Button? = null
    private var askImagesView: LinearLayout? = null
    private var chatAdd: View? = null
    private var localMessage: NativeAskLocalChat.Message? = null
    private var captureReceipts = emptyList<ChatCaptureReceipt>()
    private val expireReceipts = Runnable { pruneChatReceipts() }
    internal val loadingHome get() = currentPage == "ask" && detailBack == null && question == null
    private var noteText: EditText? = null
    private var noteMood: EditText? = null
    private var noteDraft = JSONObject().put("text", "").put("mood", "").put("attachments", JSONArray())
    private var detailBack: (() -> Unit)? = null
    private var noteHistory = JSONObject()
    private val library = dev.mote.collector.plugins.NativeLibraryPlugin.owner(ui).library(this)
    private val admin = NativeAdministrationPlugin.owner(ui).centralAdmin(this)
    // Work and discovery pages are plugin-owned; this screen only routes to them.
    private val workDiscovery = NativeWorkDiscoveryPlugin.owner(ui)
    private val activity = workDiscovery.work(this)
    private val insights = workDiscovery.insights(this)
    private val workbench by lazy { AssistantWorkbench(this) }
    private val assistant by lazy { AssistantPages(this) }

    init {
        AssistantPlugin.owner(ui)
        if (!ui.hostsGoalsTab) AssistantPlugin.bind(ui.hostActivity(), this)
    }

    /** The assistant route factory mounts this same controller into the host
     * slot; it is not a second navigation tree. */
    internal fun assistantWorkbench(): AssistantWorkbench = workbench
    internal fun assistantPages(): AssistantPages = assistant
    fun saveAssistantState() = assistant.save()
    fun restoreAssistantState(value: JSONObject) = assistant.restore(value)

    fun show(page: String) {
        if (page != "ask") stopAskStream()
        currentPage = page; detailBack = null; question = null; messages = null; noteText = null; noteMood = null
        when (page) {
            "ask" -> loadAsk()
            "notes" -> loadNotes()
            "activity" -> activity.show()
            "files" -> ui.requestedFileId()?.let { id ->
                if (ui.requestedFileOriginMatches()) library.openFile(id) else ui.text(MoteI18n.text("访问凭据已失效，重新连接"))
            } ?: library.show(page)
            "archive", "timeline", "materials", "coding", "memories", "insights", "sources", MoteNavigation.SEARCH -> library.show(page)
            in AssistantPlugin.PAGE_ROUTES -> if (!ui.pluginRoute(page, body)) {
                ui.text(MoteI18n.text("助理功能") + " · " + MoteI18n.text("已停用"))
                ui.button(MoteI18n.text("插件")) { ui.navigate("plugins") }
            }
            else -> if (!ui.pluginRoute(page, body)) admin.show(page)
        }
    }
    fun back(): Boolean = detailBack?.let { detailBack = null; it(); true } ?: false
    fun setBack(action: () -> Unit) { ui.enterDetail(); detailBack = action; question = null; messages = null; close() }
    fun clearBack() { detailBack = null }
    /** Encrypted screen state owned by the same profile as Central drafts. */
    fun stateFile(name: String) = CentralStateFile(directory, name, cipher)
    fun manualRefresh() {
        when (currentPage) {
            "ask" -> if (detailBack == null && question != null) {
                val id = askState.optString("conversationId")
                if (id.isBlank() || (mainConversationId == null && !ask.hasPending())) recoverMain() else loadConversation(id)
            }
            "memories" -> library.refreshTopics()
            "activity" -> activity.poll()
            "insights" -> insights.refresh()
            "archive", "files", "sources", "timeline", "materials", "coding", MoteNavigation.SEARCH -> library.refreshPage(currentPage)
        }
    }

    fun resume() {
        when (currentPage) {
            "ask" -> ui.scheduleAskPoll()
            "plugins", "extensions" -> admin.resume()
            "activity" -> ui.scheduleActivityPoll()
            "memories" -> library.resumeTopics()
            "insights" -> insights.resume()
            AssistantPlugin.WORKBENCH_ROUTE -> workbench.resume()
        }
    }
    fun pollMemoryTopics() { if (currentPage == "memories") library.pollTopics() }
    fun saveMemoryTopics(out: android.os.Bundle) = library.saveTopics(out)
    fun restoreMemoryTopics(value: android.os.Bundle) = library.restoreTopics(value)
    fun showInsights() = insights.show()
    fun selectInsight(id: String) = insights.select(id)
    fun pollInsight() = insights.poll()
    fun pauseInsights() = insights.pause()
    fun saveInsightState(out: android.os.Bundle) = insights.save(out)
    fun restoreInsightState(value: android.os.Bundle) = insights.restore(value)
    fun pollWorkActivity() { if (currentPage == "activity") activity.poll() }
    internal val isWorkActivityPage get() = currentPage == "activity"
    fun saveWorkState(out: android.os.Bundle) = activity.saveState(out)
    fun restoreWorkState(value: android.os.Bundle, allowMemoryResult: Boolean) = activity.restoreState(value,allowMemoryResult)
    fun selectWork(id: String) = activity.selectWork(id)
    fun openWorkEvidence(ref: String, conversationId: String? = null) {
        val normalized=CentralEvidenceReference.normalize(ref)
        val captureId=CentralEvidenceReference.captureId(normalized)
        if (captureId != null && conversationId != null) library.captureEvidence(captureId,conversationId) else library.evidence(normalized)
    }
    fun openWorkMemory(id: String, returnTo: () -> Unit, accept: (JSONObject) -> Boolean, verify: (CentralClient) -> Boolean, reference: () -> WorkMemoryReference?, onOpened: () -> Unit, onFailure: (Throwable) -> Unit) = library.openWorkMemory(id,returnTo,accept,verify,reference,onOpened,onFailure)
    fun restoreWorkMemoryAfterReader(work: String, scroll: Int) = activity.restoreMemoryAfterReader(work,scroll)
    fun retainWorkMemoryForRecreation(work: String) = activity.retainMemoryForRecreation(work)
    fun clearPrivateState(clearDraftImages: Boolean = true) {
        detailBack=null
        assistant.clear()
        workbench.clear()
        WorkMemoryDrafts.clear()
        askFailureDialog?.dismiss(); askFailureDialog = null; askFailureAction = null
        if (clearDraftImages) ask.clearImageReferences()
        askImagesView?.removeAllViews();askImagesView=null;chatAdd=null;voice=null
        askOffline = false; offlineNotice = null; localMessage = null; captureReceipts = emptyList()
        scopeBox=null;scopeChip=null;scopeIcon=null;scopeLabel=null;scopeClear=null
        ask.reset()
        modelSettings = JSONObject(); mainConversationId = null
        lastConversation = null; chatDetails = emptyMap(); chatTasks = emptyList(); question = null; messages = null; noteText = null; noteMood = null; admin.clearPrivateState(); activity.clearPrivateState(); library.clearTopics(); insights.clear(); body.removeAllViews()
    }
    fun refresh() { if (currentPage == "insights") insights.returnFromEvidence(); ui.navigate(currentPage) }
    fun showOriginalDetail(detail: OriginalDetailPresentation) {
        NativeOriginalDetail.show(ui.hostActivity(), detail)
    }
    fun showOriginalImage(bitmap: android.graphics.Bitmap) {
        originalImage?.dismiss()
        originalImage = NativeOriginalDetail.image(ui.hostActivity(), bitmap)
    }
    fun insightRequest(prompt: String): JSONObject = CentralDraftWrites.barrier {
        val saved = insightStore.read()
        if (saved.has("requestId")) saved else JSONObject().put("requestId", UUID.randomUUID().toString())
            .put("timeZone", java.time.ZoneId.systemDefault().id).apply { if (prompt.isNotBlank()) put("prompt", prompt) }
            .also(insightStore::write)
    }
    fun pendingInsightRequest(): JSONObject = CentralDraftWrites.barrier { insightStore.read() }
    fun insightAccepted() = CentralDraftWrites.barrier { insightStore.write(JSONObject()) }
    fun askAbout(id: String, label: String? = null) {
        UUID.fromString(id)
        if (!ask.beginEvidence(id, label)) { ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答")); return }
        persistAsk(); ui.navigate("ask")
    }
    fun askAboutMaterial(reference: String, label: String? = null) {
        if(ask.busy()) { ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答")); return }
        verifyMaterial(reference,loadDraft=true) { state ->
            ask.replace(state)
            if(!ask.beginMaterial(reference,label)) { ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答")); return@verifyMaterial }
            persistAsk(); ui.navigate("ask")
        }
    }
    private fun verifyMaterial(reference: String, loadDraft: Boolean=false, done: (JSONObject) -> Unit) {
        val match=Regex("material:(mat_[a-f0-9]{64})@([a-f0-9]{64})").matchEntire(reference) ?: return
        val api=client; val id=match.groupValues[1]; val revision=match.groupValues[2]
        ui.work(MoteI18n.text("正在读取原文…"), {
            try {
                val read=api.get("/api/materials/"+encode(id)+"/read?revision="+encode(revision)+"&offset=0&length=1").getJSONObject("material")
                val current=api.get("/api/materials/"+encode(id))
                check(read.getString("id")==id && read.getString("revision")==revision && current.getString("revision")==revision) { MoteI18n.text("所选资料版本已变更或不可用。清除参考或重新选择，草稿已保留。") }
                if(loadDraft) ask.readDraft() else JSONObject()
            } catch(error:CentralFailure) {
                if(error.status in setOf(404,409))throw IllegalStateException(MoteI18n.text("所选资料版本已变更或不可用。清除参考或重新选择，草稿已保留。"),error)
                throw error
            }
        }) { done(it) }
    }
    private fun persistAsk() = ask.persist()
    private fun watch(field: EditText, changed: () -> Unit) {
        field.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = changed()
            override fun afterTextChanged(s: Editable?) = Unit
        })
    }

    internal val selectedAskConversationId get()=askState.optString("conversationId").takeIf { it.isNotBlank() && lastConversation?.optString("id")==it }
    private fun loadAsk() {
        val api = client
        val origin = ui.server
        val requested = ui.requestedAskConversation()
        captureReceipts = emptyList()
        val label = MoteI18n.text("正在读取对话…")
        // Two UI deliveries. The local rows are visible before starting the
        // network read and cannot authorize opening evidence or sending a turn.
        ui.work(label, {
            localChat.bindOrigin(origin)
            val draft = ask.readDraft()
            val receipts = if (requested == null) readCaptureReceipts(origin) else emptyList()
            draft to receipts
        }) { (draft, local) ->
            ask.restore(draft)
            localMessage = null
            lastConversation = null
            lastConversationCursor = null
            mainConversationId = null
            val evidence = ui.takeAskEvidence()
            val refused = evidence != null && !ask.beginEvidence(evidence.id, evidence.label)
            // The intent is consumed even if a pause drops the main lookup's callback.
            if (evidence != null && !refused) persistAsk()
            val home = requested == null && evidence == null && plainHome() &&
                (askState.optString("conversationId").isBlank() || askState.optString("homeConnection") == ui.connectionStamp)
            captureReceipts = if (home) local else emptyList()
            if (captureReceipts.isNotEmpty()) {
                messages = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }.also(body::addView)
                renderCaptureReceipts(requireNotNull(messages), readOnly = true)
            }
            ui.work(label, {
                runCatching { api.get("/api/conversations/main").optString("id") }
                    .onFailure { if (it is CentralFailure && it.status in setOf(401, 403)) throw it }
            }) { main ->
                mainConversationId = main.getOrNull()?.let(MoteLink::uuidId)
                if (requested == null && askState.optString("conversationId").isBlank() &&
                    !ask.hasPending() && !askState.has("activeRequest")) {
                    mainConversationId?.let(ask::attachConversation)
                }
                val id = askState.optString("conversationId")
                if (main.isSuccess) {
                    bindHomeReceipts(local)
                    clearOffline()
                }
                persistAsk()
                buildAsk()
                renderCaptureReceipts(requireNotNull(messages), readOnly = true)
                renderPendingAdmission()
                if (refused) ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答"))
                if (main.isFailure) ui.requestFailure(requireNotNull(main.exceptionOrNull()))
                else if (id.isNotBlank()) loadConversation(id)
                ui.requestedAskConversation()?.let { selectConversation(it, fromIntent = true) }
                ui.scheduleAskPoll()
            }
        }
    }
    private fun buildAsk() {
        body.removeAllViews()
        body.setPadding(ui.moteDp(20), ui.moteDp(10), ui.moteDp(20), ui.moteDp(24))
        messages = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }.also(body::addView)
        val conversationId = askState.optString("conversationId")
        val conversation = conversationId.isNotBlank()
        ui.restoreAskHeader(conversation && mainConversationId != null && conversationId != mainConversationId)
        if (!conversation) ui.text(MoteI18n.text("想从留下的内容里找什么？"), NativeFontRole.TITLE_MOBILE, messages!!)
        val compose = ui.askComposer()
        offlineNotice = offlineRow().also(compose::addView)
        askImagesView=LinearLayout(ui).apply { orientation=LinearLayout.VERTICAL }.also(compose::addView)
        supplementBox = LinearLayout(ui).apply { gravity = Gravity.CENTER_VERTICAL }.also(compose::addView)
        supplementLabel = TextView(ui).apply {
            maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
            MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.INK)
        }.also { supplementBox!!.addView(it, LinearLayout.LayoutParams(0, -2, 1f)) }
        supplementBox!!.addView(MoteComponents.iconButton(ui, MoteGlyph.CLOSE, "取消", MoteIconButtonStyle.MUTED) {
            ask.selectSupplement(null); controlsAsk()
        })
        scopeBox = LinearLayout(ui).apply { orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.START or android.view.Gravity.CENTER_VERTICAL }.also(compose::addView)
        val chipFrame = android.widget.FrameLayout(ui).apply {
            minimumHeight = ui.moteDp(48)
            // The chip stays visually compact while its clear action can receive 48dp of touch area.
            setPadding(0, 0, ui.moteDp(22), 0)
        }
        scopeChip = LinearLayout(ui).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.CENTER_VERTICAL
            minimumHeight = ui.moteDp(30); setPadding(ui.moteDp(12), 0, ui.moteDp(4), 0)
        }.also { chipFrame.addView(it, android.widget.FrameLayout.LayoutParams(-2, ui.moteDp(30)).apply { gravity = android.view.Gravity.START or android.view.Gravity.CENTER_VERTICAL }) }
        scopeIcon = MoteComponents.icon(ui, MoteGlyph.PLUS, NativeColorRole.MUTED, 16).also {
            scopeChip!!.addView(it, LinearLayout.LayoutParams(ui.moteDp(16), ui.moteDp(16)).apply { marginEnd = ui.moteDp(6) })
        }
        scopeLabel = TextView(ui).apply {
            MoteUi.type(this, 13)
            gravity = android.view.Gravity.CENTER_VERTICAL; isFocusable = true
            maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; maxWidth = ui.moteDp(220)
            setOnClickListener {
                if(ui.isWorking)return@setOnClickListener
                ask.material()?.let { reference ->
                    MoteDialogBuilder(ui).setTitle(MoteI18n.text("调整参考范围")).setItems(arrayOf(MoteI18n.text("查看所选资料版本"),MoteI18n.text("清除范围"))) { _,index ->
                        if(index==0)library.evidence(reference)
                        else if(ask.clearScope()) { persistAsk(); updateScope() } else ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答"))
                    }.show(); return@setOnClickListener
                }
                val id = (askState.optJSONArray("anchorEvidenceIds") ?: askState.optJSONArray("evidenceIds"))?.optString(0)
                if (id.isNullOrBlank()) { ui.navigate("archive"); return@setOnClickListener }
                val labels = listOf("参考这条记录，自动查找相关上下文", "仅查这条记录", "清除范围")
                MoteDialogBuilder(ui).setTitle(MoteI18n.text("调整参考范围")).setItems(labels.map { MoteI18n.text(it) }.toTypedArray()) { _, index ->
                    val accepted = when (index) { 0 -> ask.selectEvidence(id, label = ask.scopeLabel()); 1 -> ask.selectEvidence(id, only = true, label = ask.scopeLabel()); else -> ask.clearScope() }
                    if (accepted) { persistAsk(); updateScope() } else ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答"))
                }.show()
            }
        }.also { scopeChip!!.addView(it, LinearLayout.LayoutParams(-2,-2)) }
        scopeClear = MoteComponents.iconButton(ui, MoteGlyph.CLOSE, "清除范围", MoteIconButtonStyle.MUTED) {
            if(ui.isWorking)return@iconButton
            if(ask.clearScope()) { persistAsk(); updateScope() } else ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答"))
        }.apply {
            tag="scope-clear"
            minimumWidth=ui.moteDp(26); minimumHeight=ui.moteDp(30); scaleType=android.widget.ImageView.ScaleType.CENTER
            NativePresentationStyles.bind(this, "scope-clear-tint") { value ->
                (value as ImageButton).imageTintList = android.content.res.ColorStateList.valueOf(MoteUi.accent)
            }
        }.also { scopeChip!!.addView(it, LinearLayout.LayoutParams(ui.moteDp(26), ui.moteDp(30))) }
        scopeClear!!.addOnLayoutChangeListener { view, _, _, _, _, _, _, _, _ ->
            val bounds = android.graphics.Rect()
            view.getDrawingRect(bounds)
            chipFrame.offsetDescendantRectToMyCoords(view, bounds)
            bounds.right = bounds.left + ui.moteDp(48)
            bounds.top = 0; bounds.bottom = ui.moteDp(48)
            chipFrame.touchDelegate = android.view.TouchDelegate(bounds, view)
        }
        scopeBox!!.addView(chipFrame, LinearLayout.LayoutParams(-2, ui.moteDp(48)))
        updateScope()

        val input = buildChatInput(ui, compose, askState.optString("question"), { submitAsk() }, {
            showChatEntries(ui, imageEnabled = askOffline || ask.imageCount() < 4) { entry ->
                ui.openChatEntry(entry, attachImage = !askOffline)
            }
        }) {
            ask.editQuestion(it); persistAsk(); controlsAsk()
        }
        question = input.field
        chatAdd = input.add
        send = input.send
        voice = input.voice

        val meta = LinearLayout(ui).apply { orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.CENTER_VERTICAL }.also(compose::addView)
        fun action(label: String, description: String = label): TextView = TextView(ui).apply {
            text = label; contentDescription = MoteI18n.text(description); MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.MUTED)
            isFocusable = true; minHeight = ui.moteDp(48); gravity = android.view.Gravity.CENTER; setPadding(ui.moteDp(8), 0, ui.moteDp(8), 0)
        }
        val modelRow = action(MoteI18n.text("本次模型"), "本次模型").apply {
            tag = "ask-model-toggle"
            moteDisclosureGlyph(expanded = false, gapDp = 4)
        }
        meta.addView(modelRow, LinearLayout.LayoutParams(-2, ui.moteDp(48)))
        modelRow.setOnClickListener { modelBoxVisibility(label = modelRow) }
        val freshRow = action(MoteI18n.text("新上下文"), "新上下文").apply {
            tag = "ask-fresh-context"
            fun syncTone() {
                val active = ask.freshContext()
                isSelected = active
                MoteUi.textColor(this, if (active) NativeColorRole.ACCENT else NativeColorRole.MUTED)
            }
            syncTone()
            setOnClickListener {
                if (ui.isWorking) return@setOnClickListener
                if (ask.setFreshContext(!ask.freshContext())) {
                    syncTone()
                    updateScope()
                } else {
                    ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答"))
                }
            }
        }
        meta.addView(freshRow, LinearLayout.LayoutParams(-2, ui.moteDp(48)).apply { marginStart = ui.moteDp(4) })
        if (conversation) {
            val searchRow = action(MoteI18n.text("搜索聊天"), "搜索聊天").apply {
                tag = "ask-chat-search"
                setOnClickListener { if (!ui.isWorking) openChatSearch() }
            }
            meta.addView(searchRow, LinearLayout.LayoutParams(-2, ui.moteDp(48)).apply { marginStart = ui.moteDp(4) })
        }
        val box = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; visibility = android.view.View.GONE }
        modelBox = box
        compose.addView(box, LinearLayout.LayoutParams(-1, -2))
        ui.text(MoteI18n.text("模型预设"), NativeFontRole.SUPPORT, box)
        preset = Spinner(ui).also(box::addView)
        bindModelProfiles()
        model = ui.field(MoteI18n.text("模型 ID（留空跟随预设）"), askState.optString("modelOverride"), parent = box).apply { filters = arrayOf(InputFilter.LengthFilter(512)) }
        watch(model!!) { askState.put("modelOverride", model!!.text.toString()); persistAsk() }
        renderAskImages()
        retryRun = ui.button(MoteI18n.text("重试同一请求"), parent = compose) {
            if (ask.hasPending() && !askOffline) submitAsk(retry = true)
        }
        checkRun = ui.button(MoteI18n.text("检查结果"), parent = compose) { pollAsk() }
        updateAskFailureAction()
        controlsAsk()
        ui.applyChatSpeech(input.field)
    }

    private fun stopAsk(conversationId: String, id: String) {
        val api = client
        ui.work(MoteI18n.text("正在停止回答…"), {
            ask.cancelMessage(conversationId, id) { path -> api.post(path) }
        }) { message ->
            if (ask.messageId() == id && !ask.hasPending()) receiveRun(message)
            else loadConversation(conversationId, lastConversationCursor)
        }
    }

    /** The offline action only reads Central. Sending needs a separate tap. */
    private fun offlineRow(): LinearLayout = LinearLayout(ui).apply {
        orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.CENTER_VERTICAL
        minimumHeight = ui.moteDp(48); visibility = if (askOffline) android.view.View.VISIBLE else android.view.View.GONE
        setPadding(ui.moteDp(16), 0, ui.moteDp(5), 0)
        NativePresentationStyles.bind(this, "ask-offline") {
            it.background = MoteUi.shape(ui, NativeColorRole.WARNING_TINT, NativeRadiusRole.PILL, false)
        }
        addView(MoteComponents.icon(ui, MoteGlyph.ALERT, NativeColorRole.WARNING, 20),
            LinearLayout.LayoutParams(ui.moteDp(20), ui.moteDp(20)).apply { marginEnd = ui.moteDp(10) })
        addView(TextView(ui).apply {
            text = MoteI18n.text("已离线"); MoteUi.type(this, NativeFontRole.ROW); MoteUi.textColor(this, NativeColorRole.INK)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        // The visible pill stays 34dp like every notice action; the inset keeps
        // the whole 48dp Android touch target.
        addView(TextView(ui).apply {
            text = MoteI18n.text("重试"); contentDescription = MoteI18n.text("重试")
            MoteUi.type(this, 13, medium = true); MoteUi.textColor(this, NativeColorRole.INK)
            gravity = android.view.Gravity.CENTER; isFocusable = true; maxLines = 1
            minimumWidth = ui.moteDp(48); minimumHeight = ui.moteDp(48)
            setPadding(ui.moteDp(12), 0, ui.moteDp(12), 0)
            NativePresentationStyles.bind(this, "ask-offline-retry") {
                it.background = android.graphics.drawable.InsetDrawable(
                    MoteUi.clickable(ui, NativeColorRole.FILL, NativeRadiusRole.PILL, false),
                    0, ui.moteDp(7), 0, ui.moteDp(7),
                )
            }
            setOnClickListener { if (!ui.isWorking && askOffline) ui.retryAsk() }
        }, LinearLayout.LayoutParams(-2, ui.moteDp(48)))
    }.also { row -> row.layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = ui.moteDp(8) } }

    internal fun showOffline() {
        if (currentPage != "ask") return
        askOffline = true
        stopAskStream()
        lastConversation = null
        lastConversationCursor = null
        chatTasks = emptyList()
        chatDetails = emptyMap()
        captureReceipts = captureReceipts.map { it.copy(preview = null) }
        messages?.let {
            it.removeAllViews()
            renderCaptureReceipts(it, readOnly = true)
        }
        offlineNotice?.visibility = android.view.View.VISIBLE
        controlsAsk()
        renderPendingAdmission()
    }

    internal fun clearOffline() {
        askOffline = false
        offlineNotice?.visibility = android.view.View.GONE
    }
    private var modelBox: LinearLayout? = null
    private fun bindModelProfiles() {
        val spinner = preset ?: return
        val profiles = modelSettings.optJSONArray("profiles") ?: JSONArray()
        val storedProfile = askState.optString("modelProfileId")
        val knownProfiles = (0 until profiles.length()).map { profiles.getJSONObject(it).getString("id") }
        val missingSelection = storedProfile.isNotBlank() && storedProfile !in knownProfiles
        val ids = listOf("") + knownProfiles + if (missingSelection) listOf(storedProfile) else emptyList()
        val names = listOf(MoteI18n.text("跟随功能默认")) + (0 until profiles.length()).map { profiles.getJSONObject(it).getString("name") } + if (missingSelection) listOf(storedProfile) else emptyList()
        spinner.onItemSelectedListener = null
        spinner.adapter = MoteUi.choiceAdapter(ui, names)
        spinner.setSelection(ids.indexOf(storedProfile).coerceAtLeast(0))
        spinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: android.view.View?, position: Int, id: Long) {
                askState.put("modelProfileId", ids[position])
                persistAsk()
            }
            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
        }
    }

    private fun modelBoxVisibility(label: TextView) {
        val box = modelBox ?: return
        val show = box.visibility != android.view.View.VISIBLE
        box.visibility = if (show) android.view.View.VISIBLE else android.view.View.GONE
        label.moteDisclosureGlyph(show, gapDp = 4)
        if (show && modelSettings.optJSONArray("profiles") == null && !ui.isWorking) {
            val api = client
            ui.work("", { runCatching { RuntimeStatusReceipt.parse(api.get("/api/agent-runtime-settings"))?.saved }.getOrNull() }) { loaded ->
                if (loaded != null) {
                    modelSettings = loaded
                    bindModelProfiles()
                }
            }
        }
    }

    private data class ChatSearchHit(val turnId: String, val excerpt: String, val createdAt: String)
    private data class ChatSearchOutcome(val hits: List<ChatSearchHit>, val mergedConversation: JSONObject)

    private fun openChatSearch() {
        val head = lastConversation ?: return
        val conversationId = head.optString("id").takeIf(String::isNotBlank) ?: return
        val input = MoteUi.field(EditText(ui).apply {
            setSingleLine()
            filters = arrayOf(InputFilter.LengthFilter(200))
            hint = MoteI18n.text("搜索聊天")
        })
        MoteDialogBuilder(ui).setField(input).setTitle(MoteI18n.text("搜索聊天"))
            .setNegativeButton(MoteI18n.text("取消"), null)
            .setPositiveButton(MoteI18n.text("搜索")) { _, _ ->
                val term = input.text.toString().trim()
                if (term.isEmpty()) return@setPositiveButton
                val api = client
                ui.work(MoteI18n.text("正在搜索…"), { runCatching { searchConversation(api, head, conversationId, term) } }) { result ->
                    result.onFailure { ui.notice(MoteI18n.text("搜索失败")) }.onSuccess { outcome ->
                        if (outcome.hits.isEmpty()) {
                            ui.notice(MoteI18n.text("没有匹配的消息"))
                            return@onSuccess
                        }
                        val labels = outcome.hits.map { hit ->
                            val time = hit.createdAt.takeIf(String::isNotBlank)?.let(MemoryDetailPanel::displayTime)
                            if (time != null) "${hit.excerpt}\n$time" else hit.excerpt
                        }.toTypedArray()
                        MoteDialogBuilder(ui).setTitle(MoteI18n.text("搜索聊天"))
                            .setItems(labels) { _, which ->
                                val chosen = outcome.hits[which]
                                lastConversation = outcome.mergedConversation
                                renderConversation(outcome.mergedConversation)
                                messages?.post {
                                    val targetView = messages?.findViewWithTag<View>("ask-answer:${chosen.turnId}")
                                        ?: messages?.findViewWithTag<View>("ask-turn:${chosen.turnId}")
                                    targetView?.let { view ->
                                        ui.restoreContentScroll(view.top)
                                    }
                                }
                            }
                            .setNegativeButton(MoteI18n.text("关闭"), null)
                            .show()
                    }
                }
            }.show()
    }

    private fun searchConversation(api: CentralClient, head: JSONObject, conversationId: String, query: String): ChatSearchOutcome {
        val needle = query.lowercase()
        val hits = mutableListOf<ChatSearchHit>()
        var merged = JSONObject(head.toString())
        val seenCursors = mutableSetOf<String>()
        var page = head
        while (hits.size < 20) {
            val turns = page.optJSONArray("turns") ?: JSONArray()
            for (index in turns.length() - 1 downTo 0) {
                val turn = turns.getJSONObject(index)
                val questionText = turn.optString("question")
                val answerText = if (turn.optBoolean("evidenceDeleted")) "" else turn.optJSONObject("result")?.optString("answer").orEmpty()
                val source = listOf(questionText, answerText).firstOrNull { it.lowercase().contains(needle) } ?: continue
                val start = source.lowercase().indexOf(needle)
                val excerpt = source.substring((start - 30).coerceAtLeast(0), (start + needle.length + 70).coerceAtMost(source.length))
                hits.add(ChatSearchHit(turn.getString("id"), excerpt, turn.optString("createdAt")))
                if (hits.size >= 20) break
            }
            val cursor = next(page) ?: break
            if (hits.size >= 20 || !seenCursors.add(cursor)) break
            page = api.get("/api/conversations/" + encode(conversationId) + "?limit=20&cursor=" + encode(cursor))
            merged = runCatching { ConversationPaging.merge(merged, page) }.getOrDefault(merged)
        }
        return ChatSearchOutcome(hits, merged)
    }

    private fun askBusy() = ask.busy()
    private fun selectConversation(id: String, discardConfirmed: Boolean = false, fromIntent:Boolean=false, then: (() -> Unit)? = null) {
        if(fromIntent && ui.requestedAskConversation()!=id)return
        if (runCatching { UUID.fromString(id) }.isFailure) { ui.notice(MoteI18n.text("请求的资源不存在或已删除。")); return }
        if (askState.optString("conversationId") == id) { ui.acceptAskConversation(id); if (then != null) then() else refresh(); return }
        if (ask.busy()) {
            ui.notice(MoteI18n.text("先等待当前回答完成，或停止回答")); return
        }
        if (!discardConfirmed && ask.hasDraft()) {
            val selected=CentralAccess.resolve(ui);val expected=selected.server to selected.generation
            fun current():Boolean=CentralAccess.resolve(ui).let { (it.server to it.generation)==expected } && (!fromIntent || ui.requestedAskConversation()==id)
            MoteDialogBuilder(ui).setTitle(MoteI18n.text("还有未发送的内容"))
                .setMessage(MoteI18n.text("切换对话会舍弃当前输入和图片。可留在这里继续编辑。"))
                .setNegativeButton(MoteI18n.text("继续编辑")) { _,_->if(current()&&fromIntent){ui.clearAskConversationIntent();controlsAsk()} }
                .setPositiveButton(MoteI18n.text("舍弃并切换")) { _, _ -> if(current())selectConversation(id, true,fromIntent,then) }.show()
            return
        }
        if(fromIntent)ui.acceptAskConversation(id)else ui.clearAskConversationIntent()
        ask.selectConversation(id)
        question?.setText(""); persistAsk(); if (then != null) then() else refresh()
    }

    internal fun askFailurePresentation(error: Throwable): String? {
        if (currentPage != "ask" || detailBack != null || (!askBusy() && askState.optString("runStatus") != "failed")) return null
        if (error is CentralFailure && error.status in setOf(401,403)) return null
        val chain = JSONArray(); var value: Throwable? = error
        val seen = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Throwable,Boolean>())
        while (value != null && seen.add(value)) {
            val current=value
            chain.put(JSONObject().put("message",current.message.orEmpty()).apply { if(current is CentralFailure) { put("status",current.status);put("code",current.code);put("detail",current.detail) } });value=current.cause
        }
        val requestId=ask.currentId()
        val details=askState.optJSONObject("failureDetails")?.takeIf { it.optString("requestId")==requestId }?.let { JSONObject(it.toString()) } ?: JSONObject().put("requestId",requestId)
        val errors=details.optJSONArray("errors") ?: JSONArray()
        for(index in 0 until chain.length())errors.put(chain.getJSONObject(index))
        askState.put("failureDetails",details.put("errors",errors));persistAsk();updateAskFailureAction()
        return MoteI18n.text(if(askBusy()) "结果尚未确认，检查或重试原请求" else "回答未完成")
    }
    private fun updateAskFailureAction() {
        val target=messages ?: return
        if (askFailureAction?.parent !== target) askFailureAction=conversationAction(target,"查看详情") {
            askState.optJSONObject("failureDetails")?.let { showAskFailureDetails(it,true) }
        }.apply { tag="ask-error-details" }
        askFailureAction?.visibility=if(askState.optJSONObject("failureDetails")?.optString("requestId")==ask.currentId()) android.view.View.VISIBLE else android.view.View.GONE
    }
    private fun showAskFailureDetails(details:JSONObject,currentRequest:Boolean=false) {
        val content=LinearLayout(ui).apply { orientation=LinearLayout.VERTICAL;setPadding(ui.moteDp(20),ui.moteDp(12),ui.moteDp(20),ui.moteDp(20)) }
        ui.text(details.toString(2),NativeFontRole.SUPPORT,content)
        if(currentRequest && details.optString("requestId")==ask.currentId()) (askState.optJSONObject("pending") ?: askState.optJSONObject("activeRequest"))?.let { ui.text(it.toString(2),NativeFontRole.SUPPORT,content).tag="ask-error-original-request" }
        askFailureDialog?.dismiss();askFailureDialog=MoteDialogBuilder(ui).setTitle(MoteI18n.text("查看详情")).setView(ScrollView(ui).apply { addView(content) }).setPositiveButton(MoteI18n.text("关闭"),null).show()
    }
    private fun controlsAsk() {
        val requested = ui.requestedAskConversation()
        val supplement = ask.supplementTask()
        supplementBox?.visibility = if (supplement != null) View.VISIBLE else View.GONE
        supplementLabel?.text = supplement?.let { MoteI18n.text("补充任务") + " · " + it.optString("title") }
        val state = AskGenerationPresentation.read(
            askState,
            question?.text?.toString().orEmpty(),
            ask.pendingImages().length() > 0 || supplement != null && ask.imageCount() > 0,
            askOffline,
            (requested == null || askState.optString("conversationId") == requested) && askState.optString("conversationId").isNotBlank(),
        )
        val locked = state.busy
        val hasText = question?.text?.isNotBlank() == true
        val local = askState.optString("conversationId").isBlank() && requested == null && !ask.hasScopedInput()
        val canSend = state.canSend || (!state.offline && supplement == null && !locked && hasText && local)
        question?.isEnabled = !locked
        preset?.isEnabled = !locked; model?.isEnabled = !locked
        send?.isEnabled = canSend
        send?.visibility = if (canSend) View.VISIBLE else View.GONE
        voice?.isEnabled = !locked
        chatAdd?.isEnabled = !locked && supplement == null
        askImagesView?.let { host -> fun update(view:android.view.View) { if(view is Button)view.isEnabled=!locked && (view.tag?.toString()?.startsWith("ask-image-remove:")==true || !ui.isWorking);if(view is android.view.ViewGroup)for(i in 0 until view.childCount)update(view.getChildAt(i)) };update(host) }
        retryRun?.visibility = if (state.retry && currentConversationRead()) View.VISIBLE else View.GONE
        checkRun?.visibility = if (state.check) android.view.View.VISIBLE else android.view.View.GONE
        offlineNotice?.visibility = if (state.offline) android.view.View.VISIBLE else android.view.View.GONE
        askFailureAction?.visibility=if(askState.optJSONObject("failureDetails")?.optString("requestId")==ask.currentId()) android.view.View.VISIBLE else android.view.View.GONE
    }
    private fun updateScope() {
        val strict = (askState.optJSONArray("evidenceIds")?.length() ?: 0) > 0
        val anchored = (askState.optJSONArray("anchorEvidenceIds")?.length() ?: 0) > 0
        val material=ask.material()
        val scoped = material != null || strict || anchored
        val fallback = when {
            material != null -> MoteI18n.text("参考整份资料")
            strict -> MoteI18n.text("仅查这条记录")
            anchored -> MoteI18n.text("参考这条记录，自动查找相关上下文")
            else -> MoteI18n.text("参考资料")
        }
        val label = if (scoped) ask.scopeLabel() ?: fallback else fallback
        scopeBox?.visibility = if (scoped || askState.optString("conversationId").isBlank()) android.view.View.VISIBLE else android.view.View.GONE
        scopeChip?.let { chip ->
            NativePresentationStyles.bind(chip, "scope-chip") { value ->
                (value as LinearLayout).apply {
                    background = if (scoped) MoteUi.shape(ui, NativeColorRole.TINT, NativeRadiusRole.PILL, false) else null
                    setPadding(ui.moteDp(if (scoped) 12 else 0), 0, 0, 0)
                }
            }
        }
        scopeIcon?.let { icon ->
            icon.visibility = android.view.View.VISIBLE
            NativePresentationStyles.bind(icon, "scope-glyph") { value ->
                (value as ImageView).apply {
                    setImageResource((if (scoped) MoteGlyph.FILE else MoteGlyph.PLUS).drawable)
                    imageTintList = android.content.res.ColorStateList.valueOf((if (scoped) NativeColorRole.ACCENT else NativeColorRole.MUTED).color())
                }
            }
        }
        scopeLabel?.let { view ->
            view.text = label
            view.contentDescription = material ?: label
            NativePresentationStyles.bind(view, "scope-text") { value -> (value as TextView).setTextColor(if (scoped) MoteUi.accent else MoteUi.muted) }
        }
        scopeClear?.visibility = if (scoped) android.view.View.VISIBLE else android.view.View.GONE
    }
    private data class AskAdmission(val message:JSONObject?=null,val rejection:String?=null)
    private fun plainHome() = !ask.hasScopedInput() && ask.supplementTask() == null
    private fun currentConversationRead() = lastConversation?.optString("id") == askState.optString("conversationId")

    private fun submitAsk(validatedMaterial: String? = null, retry: Boolean = false) {
        if (askOffline || ask.hasPending() != retry) return
        if (retry && !currentConversationRead()) {
            pollAsk()
            return
        }
        if (ui.isWorking) {
            ui.notice(MoteI18n.text(if (retry) "结果尚未确认，检查或重试原请求" else "草稿已保留，确认当前内容后重新发送"))
            return
        }
        val target=ui.requestedAskConversation()
        if(!askState.has("pending") && target!=null && target!=askState.optString("conversationId")) { selectConversation(target,fromIntent=true);return }
        val origin = ui.server
        if (!ask.hasPending() && askState.optString("conversationId").isBlank() && !ask.hasScopedInput()) {
            val draft = question ?: return
            saveLocalChatText(ui, draft, origin) {
                ui.scheduleAskPoll(0)
            }
            return
        }
        if(!askState.has("pending") && ask.pendingImages().length()>0) { ui.notice(MoteI18n.text("先重试或移除尚未上传完成的图片"));return }
        val reference=ask.material()
        if(!askState.has("pending") && ask.supplementTask()==null && reference!=null && validatedMaterial!=reference) {
            val draft=askState.toString()
            verifyMaterial(reference) {
                if(askState.toString()==draft)submitAsk(reference)
                else ui.notice(MoteI18n.text("草稿已保留，确认当前内容后重新发送"))
            }; return
        }
        val request = askState.optJSONObject("pending") ?: run {
            val text = question?.text?.toString()?.trim().orEmpty()
            if (text.isBlank()) { ui.notice(MoteI18n.text("输入问题（最多 8000 字）")); return }
            ask.admission(text, java.time.ZoneId.systemDefault().id) ?: run {
                ui.notice(MoteI18n.text(if (askState.optString("conversationId").isBlank()) "对话暂不可读取，稍后重试" else "请求尚未确认，可重试同一请求。"))
                return
            }
        }
        postAdmission(request)
    }

    private fun postAdmission(request: JSONObject, saved: NativeAskLocalChat.Message? = null) {
        val api = client
        val origin = api.server
        if (saved == null) persistAsk()
        controlsAsk()
        val snapshot = JSONObject(askState.toString())
        val requestId = request.getString("clientRequestId")
        val local = requestId == snapshot.optString("localRequestId")
        renderPendingAdmission()
        ui.work<AskAdmission?>(MoteI18n.text("正在提交问题…"), {
            // Reserve a previously unsent local message only in the worker
            // about to submit it. A stale preview loses to the other window.
            if (saved != null && localChat.first(origin, request.getString("conversationId"), saved) == null) {
                return@work null
            }
            ask.persistNow(snapshot)
            // Retrying preserves the client request id even when the first response was lost.
            try {
                val receipt = api.post("/api/conversations/messages", request)
                ask.validate(receipt, request)
                if (local) localChat.settle(origin, requestId)
                AskAdmission(message = receipt)
            } catch(error:Exception) {
                if(error is CentralFailure && error.status in setOf(401,403))throw error
                if(error is CentralFailure && error.status in setOf(400,409,413,422)) {
                    if (local) localChat.settle(origin, requestId, rejected = true)
                    val message = if(error.status==409 && error.code=="context_evidence_restricted" && ask.material(request)!=null)
                        MoteI18n.text("所选资料版本已变更或不可用。清除参考或重新选择，草稿已保留。")
                    else error.message ?: MoteI18n.text("请求尚未确认，可重试同一请求。")
                    return@work AskAdmission(rejection=message)
                }
                throw IllegalStateException(MoteI18n.text("请求尚未确认，可重试同一请求。")+"\n"+error.message.orEmpty(),error)
            }
        }) { admission ->
            if (admission == null) {
                refresh()
                return@work
            }
            if (admission.rejection != null) {
                if (local) localMessage = localMessage?.copy(rejected = true)
                ask.rejectedAdmission(); controlsAsk(); renderPendingAdmission(); ui.notice(admission.rejection)
                if (local) ui.scheduleAskPoll()
            } else {
                if (local) localMessage = null
                receiveRun(admission.message!!, request)
            }
        }
    }

    private fun sendSavedText(selected: NativeAskLocalChat.Message) {
        val main = mainConversationId ?: return
        if (askBusy() || askOffline || localMessage != selected || ui.isWorking || !plainHome() || !currentConversationRead() ||
            askState.optString("conversationId") != main || ui.requestedAskConversation() != null) return
        if (!ask.admitLocal(main, selected, java.time.ZoneId.systemDefault().id)) return
        localMessage = selected.copy(conversationId = main)
        postAdmission(askState.getJSONObject("pending"), selected)
    }

    fun pollAsk() {
        if (currentPage != "ask" || detailBack != null || ui.client == null || question == null) return
        if (ui.isWorking) { ui.scheduleAskPoll(); return }
        val conversationId = askState.optString("conversationId")
        if (conversationId.isBlank()) { recoverMain(); return }
        if (ask.hasPending()) {
            // Reconcile only against a fresh page, never a retained turn or the POST endpoint.
            loadConversation(conversationId)
            return
        }
        val id = ask.messageId()
        if (id.isBlank() || ask.status() in NativeAskRunState.terminal) {
            // A restored conversation ID alone cannot identify the authorized
            // main thread after the initial main lookup failed.
            if (mainConversationId == null) { recoverMain(); return }
            // A conversation opened on another device can already contain accepted
            // turns. Refresh the page while any turn is still pending.
            val turns = lastConversation?.takeIf { it.optString("id") == conversationId }?.optJSONArray("turns")
            if (turns == null || (0 until turns.length()).any { turns.getJSONObject(it).optString("status") in NativeAskRunState.active } || hasRunningChatTask()) {
                loadConversation(conversationId, lastConversationCursor)
            }
            return
        }
        // Returning to a tab must not replay a completed message and clear the next unsent draft.
        val api = client
        ui.work(MoteI18n.text("正在读取回答进度…"), {
            try { api.get("/api/conversations/" + encode(conversationId) + "/messages/" + encode(id)) } catch (error: CentralFailure) {
                if (error.status == 404) JSONObject().put("id", id).put("status", "missing") else throw error
            }
        }) { message ->
            if (message.optString("status") == "missing") {
                val retryable=ask.missingRun()
                persistAsk(); controlsAsk(); ui.notice(MoteI18n.text(if(retryable) "请求尚未确认，可重试同一请求。" else "刷新检查结果，避免重复发送"))
            } else receiveRun(message)
        }
    }
    private fun bindHomeReceipts(local: List<ChatCaptureReceipt>) {
        val matched = askState.optString("conversationId") == mainConversationId &&
            ui.requestedAskConversation() == null && plainHome()
        if (matched) askState.put("homeConnection", ui.connectionStamp) else askState.remove("homeConnection")
        captureReceipts = if (matched) local else emptyList()
    }

    private fun recoverMain() {
        val api = client
        val selected = askState.optString("conversationId")
        val home = ui.requestedAskConversation() == null && plainHome()
        ui.work("", {
            val id = api.get("/api/conversations/main").getString("id")
            check(UUID.fromString(id).toString() == id)
            val local = if (home && (selected.isBlank() || selected == id)) readCaptureReceipts(api.server) else emptyList()
            id to local
        }) { (id, local) ->
            mainConversationId = id
            if (askState.optString("conversationId").isBlank() && ui.requestedAskConversation() == null) {
                ask.attachConversation(id)
                updateScope()
            }
            bindHomeReceipts(local)
            persistAsk()
            messages?.let { renderCaptureReceipts(it, readOnly = true) }
            controlsAsk()
            val activeId = askState.optString("conversationId")
            ui.restoreAskHeader(activeId.isNotBlank() && activeId != id)
            activeId.takeIf(String::isNotBlank)?.let {
                loadConversation(it, lastConversationCursor)
            }
        }
    }
    private fun receiveRun(message: JSONObject, admitted: JSONObject?=null) {
        val conversationId = askState.optString("conversationId")
        if (conversationId.isNotBlank() && message.optString("conversationId") != conversationId) return
        val pending = askState.optJSONObject("pending")?.optString("clientRequestId").orEmpty()
        if (pending.isNotBlank()) {
            if (message.optString("clientRequestId") != pending) return
        } else {
            val current = ask.messageId()
            if (current.isNotBlank() && message.optString("id") != current) return
        }
        clearOffline()
        val update = ask.receive(message, admitted)
        if (update.clearDraft) question?.setText("")
        controlsAsk()
        if (currentPage == "ask") update.conversationId?.let {
            if (askState.optString("conversationId") == it) loadConversation(it, lastConversationCursor) {
                if (update.status in NativeAskRunState.active) ui.scheduleAskPoll()
            }
        }
    }
    private fun loadConversation(id: String, cursor: String? = null, afterLoad: (() -> Unit)? = null) {
        val api = client
        val current = lastConversation
        val main = mainConversationId == id
        val local = if (main) captureReceipts else emptyList()
        val pending = askState.optJSONObject("pending")?.let { JSONObject(it.toString()) }
        val localId = askState.optString("localRequestId")
        ui.work(MoteI18n.text("正在读取对话…"), {
            val page = api.get("/api/conversations/" + encode(id) + "?limit=20" + (cursor?.let { "&cursor=" + encode(it) } ?: ""))
            // An older page is prepended only while the same revision is current.
            var conflict = false
            val conversation = if (cursor != null) {
                val base = current?.takeIf { it.optString("id") == id }
                if (base == null) page else runCatching { ConversationPaging.merge(base, page) }.getOrElse {
                    conflict = true
                    api.get("/api/conversations/" + encode(id) + "?limit=20")
                }
            } else page
            val material = conversation.optJSONObject("scope")?.optString("anchorMaterialRef").orEmpty()
                .takeIf { it.matches(Regex("^material:mat_[a-f0-9]{64}@[a-f0-9]{64}$")) }
            val label = material?.let { reference ->
                val materialId = reference.substringAfter("material:").substringBefore('@')
                optionalChatRead { api.get("/api/materials/" + encode(materialId)).optString("title") }
            }
            val tasks = optionalChatRead { readChatTasks(api, "/api/conversations/" + encode(id) + "/assistant-tasks") }
            check(conversation.getString("id") == id)
            val receipt = if (pending != null) {
                // Only the fetched page (or its replacement head) can confirm a submission.
                val fresh = if (conflict) conversation else page
                val turns = fresh.getJSONArray("turns")
                val requestId = pending.getString("clientRequestId")
                val match = (0 until turns.length()).mapNotNull(turns::optJSONObject)
                    .firstOrNull { it.optString("clientRequestId") == requestId }
                match?.let { CentralConversationMessage.fromTurn(it, id) }?.also {
                    NativeAskRunState.validate(it, pending)
                    if (localId == requestId) localChat.settle(api.server, localId)
                }
            } else null
            val saved = if (main) localChat.peek(api.server, id) else null
            ChatPage(conversation, label, conflict, readChatDetails(api, conversation), tasks, receipt, saved, withPreviews(local))
        }) { (conversation, label, conflict, details, tasks, receipt, saved, previews) ->
            if (askState.optString("conversationId") != id) return@work
            captureReceipts = if (main && plainHome()) previews else emptyList()
            localMessage = saved
            if (receipt != null && pending != null &&
                askState.optJSONObject("pending")?.optString("clientRequestId") == pending.getString("clientRequestId")) {
                if (ask.receive(receipt, pending).clearDraft) question?.setText("")
            }
            val scroll = if (lastConversation?.optString("id") == id) ui.askScrollPosition() else askState.optInt("scroll", Int.MAX_VALUE)
            clearOffline()
            lastConversation = JSONObject(conversation.toString())
            lastConversationCursor = if (conflict) null else cursor
            chatDetails = details
            if (tasks != null || current?.optString("id") != id) chatTasks = tasks.orEmpty()
            renderConversation(conversation, label)
            ui.restoreContentScroll(scroll)
            if (conflict) ui.notice(MoteI18n.text("对话状态已变化，重新读取后继续"))
            afterLoad?.invoke()
            // Each confirmed admission reloads the main conversation before
            // advancing to the next explicit local send. A pending POST blocks it.
            if (main && cursor == null && saved?.awaitingFirstSend == true && !ask.hasPending()) {
                sendSavedText(saved)
            }
        }
    }
    private fun renderConversation(conversation: JSONObject, materialLabel: String? = null) {
        val target = messages ?: return
        val id = conversation.getString("id")
        if (id != mainConversationId) captureReceipts = emptyList()
        pruneChatReceipts()
        ask.restoreScope(conversation); ask.scopeLabel(materialLabel); persistAsk(); updateScope()
        target.removeAllViews(); askFailureAction = null; askStreamViews.clear()
        val turns = conversation.getJSONArray("turns")
        var activeStreamRunId: String? = null
        if (turns.length() == 0 && captureReceipts.isEmpty() && !ask.hasPending()) {
            ui.text(MoteI18n.text("想从留下的内容里找什么？"), NativeFontRole.TITLE_MOBILE, target).tag = "chat-empty"
        }
        val receipts = ArrayDeque(captureReceipts)
        val citationNumbers = linkedMapOf<String, Int>()
        val shownCitationIds = mutableSetOf<String>()
        val footerTasks = chatTasks.mapTo(mutableSetOf()) { it.getJSONObject("task").getString("id") }
        for (i in 0 until turns.length()) {
            val turn = turns.getJSONObject(i)
            val sentAt = runCatching { java.time.Instant.parse(turn.optString("createdAt")).toEpochMilli() }.getOrDefault(0L)
            while (receipts.firstOrNull()?.let { it.at <= sentAt } == true) renderCaptureReceipt(target, receipts.removeFirst())
            val turnId = turn.getString("id")
            val beforeBubble = target.childCount
            questionBubble(target, turn.getString("question"), turn.optJSONArray("attachments"))
            if (target.childCount > beforeBubble) target.getChildAt(beforeBubble).tag = "ask-turn:$turnId"
            val details = chatDetails[turnId]
            val presentation = ask.readTurn(turn)
            presentation.notice?.let { ui.text(it, NativeFontRole.SUPPORT, target) }
            val amendment = turn.optJSONObject("taskSteering")
            val supplementsTask = amendment != null || turn.optString("supplementTaskId").isNotBlank()
            if (supplementsTask && presentation.status !in setOf("failed", "cancelled")) {
                val status = amendment?.optString("state")
                ui.text(MoteI18n.text(when {
                    status == "accepted" || status == "continuation" && presentation.status == "completed" -> "已应用"
                    status == "unknown" -> "发送结果待确认"
                    else -> "已收到"
                }), NativeFontRole.SUPPORT, target)
            }
            if (presentation.result == null && (presentation.status in NativeAskRunState.active && !supplementsTask || presentation.status == "cancelled")) {
                val runId = turn.optString("runId").takeIf { presentation.status in NativeAskRunState.active && !supplementsTask && MoteLink.runId(it) }
                if (runId != null) {
                    activeStreamRunId = runId
                    val streamView = ui.text("", parent = target).apply {
                        tag = "ask-stream:$turnId"
                        MoteUi.type(this, 16)
                        MoteUi.textColor(this, NativeColorRole.INK)
                        NativePresentationStyles.bind(this, "ask-answer-lines") { view ->
                            (view as TextView).apply {
                                includeFontPadding = false
                                lineHeight = (textSize * 1.7f).toInt()
                            }
                        }
                        setPadding(0, ui.moteDp(16), 0, ui.moteDp(8))
                        setTextIsSelectable(true)
                    }
                    askStreamViews[runId] = streamView
                    applyAskStreamText(streamView, askStreamText[runId].orEmpty())
                }
                progressRow(target, id, turnId, presentation.status, details?.progress)
            }
            presentation.result?.takeUnless { supplementsTask }?.let { answer ->
                val sourceCitations = answer.optJSONArray("citations") ?: JSONArray()
                val citations = (0 until sourceCitations.length()).map { sourceCitations.getJSONObject(it) }.distinctBy { it.getString("id") }
                citations.forEach { citation -> val id = citation.getString("id"); if (id !in citationNumbers) citationNumbers[id] = citationNumbers.size + 1 }
                val display = ask.formatAnswer(answer.optString("answer"), citationNumbers.keys.toList())
                val styled = android.text.SpannableString(display.text)
                display.emphasis.forEach { span -> styled.setSpan(android.text.style.StyleSpan(if (span.bold) android.graphics.Typeface.BOLD else android.graphics.Typeface.ITALIC), span.start, span.end, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE) }
                display.citations.forEach { span ->
                    styled.setSpan(CitationChipSpan(ui, span.number), span.start, span.end, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                var touchScroll: Int? = null
                if (details?.calendarExpected == true) {
                    calendarReceipt(target, id, details.calendar)
                    if (details.calendar?.optString("status") == "stale") return@let
                } else ui.text("", parent = target).apply {
                    tag = "ask-answer:" + turn.getString("id"); text = styled; MoteUi.type(this, 16); MoteUi.textColor(this, NativeColorRole.INK)
                    NativePresentationStyles.bind(this, "ask-answer-lines") { view ->
                        (view as TextView).apply {
                            includeFontPadding = false
                            lineHeight = (textSize * 1.7f).toInt()
                        }
                    }
                    setPadding(0, ui.moteDp(16), 0, ui.moteDp(16)); setTextIsSelectable(true)
                    setOnTouchListener { view, event ->
                        when (event.actionMasked) {
                            android.view.MotionEvent.ACTION_DOWN -> touchScroll = ui.contentScroll()
                            android.view.MotionEvent.ACTION_CANCEL -> touchScroll = null
                            android.view.MotionEvent.ACTION_UP -> {
                                val start = touchScroll; touchScroll = null
                                val textView = view as TextView
                                val layout = textView.layout
                                if (layout != null && !ui.isWorking) {
                                    val offset = layout.getOffsetForHorizontal(
                                        layout.getLineForVertical((event.y - textView.totalPaddingTop + textView.scrollY).toInt().coerceAtLeast(0)),
                                        (event.x - textView.totalPaddingLeft + textView.scrollX).coerceAtLeast(0f),
                                    )
                                    display.citations.firstOrNull { offset in it.start until it.end }?.let { span ->
                                        val citation = citations.firstOrNull { it.optString("id") == span.id }
                                        openAskCitation(id, turn.getString("id"), span.id, start, citation?.let { ConversationCitationPresentation.read(it).excerpt })
                                    }
                                }
                            }
                        }
                        false
                    }
                }
                details?.tasksPath?.let { taskPath -> renderChatTasks(target, id, taskPath, details.tasks?.filter { it.getJSONObject("task").getString("id") !in footerTasks }) }
                if (citations.isNotEmpty()) {
                    val newCitations = citations.filter { shownCitationIds.add(it.getString("id")) }
                    if (newCitations.isNotEmpty()) citationCards(target, newCitations, citationNumbers) { citation -> openAskCitation(id,turn.getString("id"),citation.getString("id")) }
                }
                val actions = LinearLayout(ui).apply { gravity = android.view.Gravity.START or android.view.Gravity.CENTER_VERTICAL; setPadding(0, 0, 0, ui.moteDp(16)) }.also(target::addView)
                val save = TextView(ui).apply {
                    text = MoteI18n.text("保存为记录"); contentDescription = text
                    MoteUi.type(this, 14); MoteUi.textColor(this, NativeColorRole.ACCENT)
                    NativePresentationStyles.bind(this, "ask-action-weight") { (it as TextView).typeface = android.graphics.Typeface.create(android.graphics.Typeface.create(MoteTheme.fontFamily(false), android.graphics.Typeface.NORMAL), 500, false) }
                    val icon = ui.getDrawable(MoteGlyph.MEMORY.drawable)!!.mutate().apply { setBounds(0, 0, ui.moteDp(16), ui.moteDp(16)) }
                    setCompoundDrawables(icon, null, null, null)
                    compoundDrawablePadding = ui.moteDp(6)
                    setCompoundDrawableTintList(android.content.res.ColorStateList.valueOf(MoteUi.accent))
                    minHeight = ui.moteDp(48); gravity = android.view.Gravity.CENTER; isFocusable = true
                    setPadding(0, 0, ui.moteDp(14), 0)
                    setOnClickListener {
                        if (!ui.isWorking) {
                            val original = turn.getString("question") + "\n\n" + answer.optString("answer")
                            if (original.length > 100000) ui.notice(MoteI18n.text("文字目前最多 100000 字符。"))
                            else ui.recordConversation(original, id, turn.getString("id"), turn.getString("question"), citations.map { it.getString("id") })
                        }
                    }
                }
                actions.addView(save, LinearLayout.LayoutParams(-2, ui.moteDp(48)))
                actions.addView(MoteComponents.iconButton(ui, MoteGlyph.COPY, "复制", MoteIconButtonStyle.MUTED) {
                    if (!ui.isWorking) {
                        val clipboard = ui.getSystemService(android.content.ClipboardManager::class.java)
                        clipboard?.setPrimaryClip(android.content.ClipData.newPlainText(MoteI18n.text("回答"), answer.optString("answer")))
                    }
                }, LinearLayout.LayoutParams(ui.moteDp(48), ui.moteDp(48)))
                actions.addView(MoteComponents.iconButton(ui, MoteGlyph.MORE, "更多", MoteIconButtonStyle.MUTED) {
                    if (!ui.isWorking) showTurnDetails(id,turn.getString("id"),answer,citations)
                }, LinearLayout.LayoutParams(ui.moteDp(48), ui.moteDp(48)))
            }
            turn.optJSONObject("error")?.let { error ->
                ui.text(MoteI18n.text("回答未完成"),NativeFontRole.SUPPORT,target)
                error.optString("message").takeIf(String::isNotBlank)?.let { ui.text(it, NativeFontRole.SUPPORT, target) }
                conversationAction(target,"查看详情") { showAskFailureDetails(error) }.tag="ask-turn-error-details:"+turn.getString("id")
                if (!supplementsTask) ui.button(MoteI18n.text("再次提问"), parent = target) { retryQuestion(turn.getString("question")) }
            }
        }
        if (activeStreamRunId != null) ensureAskStream(id, activeStreamRunId!!)
        else stopAskStream()
        if ((0 until turns.length()).any { turns.getJSONObject(it).optString("status") in NativeAskRunState.active } || hasRunningChatTask()) ui.scheduleAskPoll()
        next(conversation)?.let { older -> ui.button(MoteI18n.text("加载更早的对话"), parent = target) { loadConversation(id, older) } }
        receipts.forEach { renderCaptureReceipt(target, it) }
        renderChatTasks(target, id, null, chatTasks)
        renderPendingAdmission()
        if(askBusy())updateAskFailureAction()
        controlsAsk()
    }
    private fun applyAskStreamText(view: TextView, rawText: String) {
        if (rawText.isBlank()) {
            view.text = ""
            view.visibility = View.GONE
            return
        }
        val display = ask.formatAnswer(rawText, emptyList())
        val styled = android.text.SpannableString(display.text)
        display.emphasis.forEach { span ->
            styled.setSpan(
                android.text.style.StyleSpan(if (span.bold) android.graphics.Typeface.BOLD else android.graphics.Typeface.ITALIC),
                span.start,
                span.end,
                android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
        }
        view.text = styled
        view.visibility = View.VISIBLE
    }
    private fun stopAskStream() {
        askStreamCancelled.set(true)
        askStreamRunId = null
        askStreamViews.clear()
        askStreamText.clear()
    }
    private fun ensureAskStream(conversationId: String, runId: String) {
        if (askStreamRunId == runId && !askStreamCancelled.get()) return
        askStreamCancelled.set(true)
        val cancelFlag = java.util.concurrent.atomic.AtomicBoolean(false)
        askStreamCancelled = cancelFlag
        askStreamRunId = runId
        val api = ui.client ?: return
        Thread({
            val accumulator = QueryRunStreamAccumulator()
            runCatching {
                api.streamQueryRun(runId, cancelled = { cancelFlag.get() }) { event ->
                    when (event) {
                        is QueryRunStreamEvent.Snapshot, is QueryRunStreamEvent.Delta, QueryRunStreamEvent.Reset -> {
                            if (accumulator.apply(event)) {
                                val nextText = accumulator.text
                                body.post {
                                    if (cancelFlag.get() || askStreamRunId != runId) return@post
                                    askStreamText[runId] = nextText
                                    askStreamViews[runId]?.let { applyAskStreamText(it, nextText) }
                                }
                            }
                        }
                        is QueryRunStreamEvent.Done -> {
                            body.post {
                                if (cancelFlag.get() || askStreamRunId != runId) return@post
                                stopAskStream()
                                if (currentPage == "ask" && askState.optString("conversationId") == conversationId && !ui.isWorking) {
                                    loadConversation(conversationId, lastConversationCursor)
                                }
                            }
                        }
                        is QueryRunStreamEvent.Progress -> Unit
                    }
                }
            }
        }, "mote-ask-stream").start()
    }
    private fun retryQuestion(text: String) {
        if (askBusy() || question == null) return
        question!!.setText(text)
        askState.put("question", text)
        persistAsk()
        submitAsk()
    }
    private fun questionBubble(parent: LinearLayout, question: String, attachments: JSONArray? = null) {
        val row = LinearLayout(ui).apply { gravity = android.view.Gravity.END }
        val maxWidth = (ui.resources.displayMetrics.widthPixels * 0.78f).toInt()
        val bubble = LinearLayout(ui).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(ui.moteDp(15), ui.moteDp(10), ui.moteDp(15), ui.moteDp(10))
            NativePresentationStyles.bind(this, "ask-question-bubble") {
                it.background = MoteUi.shape(ui, NativeColorRole.TINT, 20, false)
            }
            addView(TextView(ui).apply {
                text = question; MoteUi.type(this, 15); MoteUi.textColor(this, NativeColorRole.INK)
                this.maxWidth = (maxWidth - ui.moteDp(40)).coerceAtLeast(ui.moteDp(120))
            })
        }
        attachments?.let { items ->
            for (index in 0 until items.length()) {
                val attachment = items.optJSONObject(index) ?: continue
                val name = attachment.optString("name").ifBlank { MoteI18n.text("图片") }
                val id = attachment.optString("id")
                if (MoteLink.runId(id)) bubble.addView(MoteComponents.row(ui, MoteGlyph.PHOTO, name, iconSizeDp = 16) {
                    if (!ui.isWorking) library.captureEvidence(id)
                })
            }
        }
        row.addView(bubble, LinearLayout.LayoutParams(-2, -2))
        parent.addView(row, LinearLayout.LayoutParams(-1, -2))
    }

    private data class ChatPage(
        val conversation: JSONObject, val label: String?, val conflict: Boolean,
        val details: Map<String, ChatDetails>, val tasks: List<JSONObject>?,
        val receipt: JSONObject?, val saved: NativeAskLocalChat.Message?, val previews: List<ChatCaptureReceipt>,
    )
    private data class ChatDetails(
        val progress: JSONObject? = null,
        val calendarExpected: Boolean = false,
        val calendar: JSONObject? = null,
        val tasksPath: String? = null,
        val tasks: List<JSONObject>? = null,
    )

    private inline fun <T> optionalChatRead(read: () -> T): T? = runCatching(read).getOrElse {
        if (it is CentralFailure && it.status in setOf(401, 403)) throw it
        null
    }

    private fun readChatDetails(api: CentralClient, conversation: JSONObject): Map<String, ChatDetails> {
        val id = conversation.getString("id")
        val turns = conversation.getJSONArray("turns")
        return (0 until turns.length()).associate { index ->
            val turn = turns.getJSONObject(index)
            val turnId = turn.getString("id")
            val result = ask.readTurn(turn).result?.takeUnless { (turn.optJSONArray("supersededBy")?.length() ?: 0) > 0 }
            val reference = result?.optJSONObject("currentAction")
                ?.takeIf { it.optString("kind") in calendarKinds && MoteLink.runId(it.optString("id")) }
            val calendar = reference?.let {
                optionalChatRead { api.get("/api/actions/" + encode(it.getString("id"))) }?.takeIf { action ->
                    val source = action.optJSONObject("ownerInstruction")
                    action.optString("id") == it.optString("id") && action.optString("kind") == it.optString("kind") &&
                        source?.optString("conversationId") == id && source.optString("messageId") == turnId &&
                        (action.optString("status") == "stale" || action.optJSONObject("event")?.has("title") == true)
                }
            }
            val runId = turn.optString("runId").takeIf { turn.optString("status") in NativeAskRunState.active && MoteLink.runId(it) }
            val progress = runId?.let {
                val workId = "query:$it"
                optionalChatRead { api.get("/api/work-activity/" + encode(workId)) }
                    ?.takeIf { work -> work.optString("id") == workId }?.optJSONObject("progress")
            }
            val tasksPath = result?.optJSONObject("draft")?.optJSONObject("scope")?.let {
                "/api/conversations/${encode(id)}/messages/${encode(turnId)}/assistant-tasks?scope=${encode(it.toString())}"
            }
            turnId to ChatDetails(progress, reference != null, calendar, tasksPath,
                tasksPath?.let { optionalChatRead { readChatTasks(api, it) } })
        }
    }

    private fun progressRow(target: LinearLayout, conversationId: String, id: String, status: String, progress: JSONObject?) {
        val active = status in NativeAskRunState.active
        val label = CentralConversationMessage.statusLabel(status) ?: return
        val detail = when {
            progress?.optString("mode") == "determinate" -> MoteI18n.text("读取资料 {0}/{1}", progress.optInt("completed"), progress.optInt("total"))
            progress?.optString("stage") == "searching" -> MoteI18n.text("读取资料")
            else -> null
        }
        val cancel = if (active) MoteComponents.button(ui, MoteI18n.text("取消"), MoteUi.ButtonRole.TEXT) {
            if (!ui.isWorking) stopAsk(conversationId, id)
        }.apply {
            tag = if (id == ask.messageId()) "ask-stop" else "chat-cancel:$id"
            contentDescription = MoteI18n.text("停止这条回答")
        } else null
        val row = MoteComponents.row(ui, if (active) null else MoteGlyph.CLOSE, label, detail, trailing = cancel) as LinearLayout
        if (active) row.addView(ProgressBar(ui, null, android.R.attr.progressBarStyleSmall).apply {
            isIndeterminate = true
            NativePresentationStyles.bind(this, "chat-progress") {
                (it as ProgressBar).indeterminateTintList = android.content.res.ColorStateList.valueOf(MoteTheme.muted)
            }
        }, 0, LinearLayout.LayoutParams(ui.moteDp(20), ui.moteDp(20)).apply { marginEnd = ui.moteDp(12) })
        chatCard(target, row).tag = "ask-turn-status:$id"
    }

    private fun renderPendingAdmission() {
        val target = messages ?: return
        target.findViewWithTag<View>("chat-pending")?.let(target::removeView)
        target.findViewWithTag<View>("chat-saved")?.let(target::removeView)
        val pending = askState.optJSONObject("pending")
        if (pending == null) {
            val saved = localMessage ?: return
            if (askOffline || !plainHome() || !currentConversationRead() || mainConversationId != askState.optString("conversationId")) return
            val panel = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; tag = "chat-saved" }
            ui.text(MoteI18n.text("还有未发送的内容"), NativeFontRole.SUPPORT, panel)
            questionBubble(panel, saved.text)
            ui.button(MoteI18n.text(if (saved.awaitingFirstSend) "发送" else "重试同一请求"), parent = panel) {
                sendSavedText(saved)
            }
            target.addView(panel)
            return
        }
        target.findViewWithTag<View>("chat-empty")?.let(target::removeView)
        val group = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; tag = "chat-pending" }
        questionBubble(group, pending.getString("question"))
        chatCard(group, MoteComponents.row(ui, MoteGlyph.CLOCK, MoteI18n.text("结果尚未确认，检查或重试原请求")))
        target.addView(group)
    }

    private fun calendarReceipt(target: LinearLayout, id: String, action: JSONObject?) {
        if (action == null) {
            chatCard(target, MoteComponents.row(ui, MoteGlyph.CALENDAR, MoteI18n.text("日程读取失败"), trailing =
                MoteComponents.button(ui, MoteI18n.text("重试"), MoteUi.ButtonRole.TEXT) {
                    if (!ui.isWorking) loadConversation(id, lastConversationCursor)
                })).tag = "chat-calendar-error"
            return
        }
        val status = action.optString("status")
        if (status == "stale") {
            ui.text(MoteI18n.text("已失效"), NativeFontRole.SUPPORT, target)
            return
        }
        val event = action.getJSONObject("event")
        val actionId = action.getString("id")
        val kind = action.getString("kind")
        val resolution = action.optString("resolution")
        val state = if (kind == "calendar.create" && status == "succeeded" && resolution.isBlank()) MoteI18n.text("已创建")
            else CalendarActionPresentation.stateKey(kind, status, resolution, action.optJSONObject("managed")?.optString("state").orEmpty())
                ?.let { MoteI18n.text(it) }
        val start = event.optString("start").takeIf(String::isNotBlank)
        val detail = listOfNotNull(start?.let { formatChatEventTime(event, it) }, state).joinToString(" · ")
        chatCard(target, MoteComponents.row(ui, MoteGlyph.CALENDAR, event.getString("title"), detail, trailing =
            MoteComponents.button(ui, MoteI18n.text("查看"), MoteUi.ButtonRole.TEXT) {
                if (!ui.isWorking) ui.startActivity(android.content.Intent(ui, CalendarActionsActivity::class.java).putExtra("actionId", actionId))
            })).tag = "chat-calendar:$actionId"
    }

    private fun formatChatEventTime(event: JSONObject, start: String): String {
        val end = event.optString("end")
        if (event.optBoolean("allDay")) return "$start – $end · " + MoteI18n.text("全天")
        return runCatching {
            val zone = java.time.ZoneId.of(event.optString("timeZone", "UTC"))
            val first = java.time.Instant.parse(start).atZone(zone)
            val last = java.time.Instant.parse(end).atZone(zone)
            val dateTime = java.time.format.DateTimeFormatter.ofLocalizedDateTime(java.time.format.FormatStyle.SHORT).withLocale(MoteI18n.locale())
            val time = java.time.format.DateTimeFormatter.ofLocalizedTime(java.time.format.FormatStyle.SHORT).withLocale(MoteI18n.locale())
            first.format(dateTime) + " – " + last.format(if (last.toLocalDate() == first.toLocalDate()) time else dateTime)
        }.getOrDefault(MoteI18n.text("时间待补充"))
    }

    private fun readChatTasks(api: CentralClient, path: String): List<JSONObject> =
        api.get(path).getJSONArray("items").let { rows -> (0 until rows.length()).map(rows::getJSONObject) }

    private fun hasRunningChatTask() = chatTasks.any { it.getJSONObject("task").optString("state") in setOf("waiting", "running", "needs_input") } || chatDetails.values.any { details ->
        details.tasks.orEmpty().any { it.optJSONObject("task")?.optString("state") in setOf("waiting", "running") }
    }

    private fun renderChatTasks(target: LinearLayout, conversationId: String, path: String?, rows: List<JSONObject>?) {
        if (rows == null) {
            ui.text(MoteI18n.text("读取失败"), NativeFontRole.SUPPORT, target)
            return
        }
        for (row in rows) {
            val task = row.getJSONObject("task")
            val status = task.getString("state")
            val title = task.optString("goal").ifBlank { MoteI18n.text("结果") }
            val id = task.getString("id")
            val taskScope = task.optJSONObject("scope")
            val subtitle = when {
                row.optString("error") == "no_usable_evidence" -> MoteI18n.text("当前范围没有可用正文，任务尚未执行。")
                status == "stale" -> MoteI18n.text("已失效")
                else -> MoteI18n.text(CentralWorkPresentation.state(status))
            }
            val actions = LinearLayout(ui).apply { gravity = Gravity.CENTER_VERTICAL or Gravity.END }
            if (status == "completed" && (row.optBoolean("resultAvailable") || row.has("result")) && (path != null || taskScope != null)) {
                val resultPath = path ?: "/api/assistant/tasks/" + encode(id) + "?scope=" + encode(requireNotNull(taskScope).toString())
                actions.addView(MoteComponents.button(ui, MoteI18n.text("打开"), MoteUi.ButtonRole.TEXT) {
                    if (!ui.isWorking) openChatResult(resultPath, id, title, path == null)
                })
            }
            if ((path != null || row.optString("turnId").isNotBlank()) && status in setOf("waiting", "running", "needs_input") && taskScope != null && row.optString("error") != "no_usable_evidence") {
                actions.addView(MoteComponents.button(ui, MoteI18n.text("补充"), MoteUi.ButtonRole.TEXT) {
                    ask.selectSupplement(task); controlsAsk(); question?.requestFocus()
                }.apply { tag = "chat-task-supplement:$id" })
            }
            if (status == "needs_input" && row.optString("workId").isNotBlank() && row.optString("error") != "no_usable_evidence") {
                actions.addView(MoteComponents.button(ui, MoteI18n.text("待补充"), MoteUi.ButtonRole.TEXT) {
                    activity.selectWork(row.getString("workId")); ui.navigate("activity")
                })
            }
            if (status in setOf("waiting", "running", "needs_input", "failed")) {
                actions.addView(MoteComponents.button(ui, MoteI18n.text("停止"), MoteUi.ButtonRole.TEXT) {
                    if (!ui.isWorking) ui.work("", {
                        client.post("/api/conversations/" + encode(conversationId) + "/assistant-tasks/" + encode(id) + "/cancel").also {
                            check(it.optString("id") == id && it.optString("state") == "cancelled")
                        }
                    }) { loadConversation(conversationId, lastConversationCursor) }
                }
                )
            }
            val card = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
            card.addView(MoteComponents.row(ui, if (status in setOf("waiting", "running")) MoteGlyph.CLOCK else MoteGlyph.FILE, title, subtitle))
            if (actions.childCount > 0) card.addView(actions)
            chatCard(target, card).tag = "chat-task:$id"
        }
    }

    private fun openChatResult(path: String, id: String, title: String, direct: Boolean) {
        val api = client
        ui.work(MoteI18n.text("正在读取…"), {
            val rows = if (direct) listOf(api.get(path)) else readChatTasks(api, path)
            rows.singleOrNull { row ->
                row.getJSONObject("task").let { it.optString("id") == id && it.optString("state") == "completed" }
            }?.optJSONObject("result")
        }) { result ->
            if (result == null) { ui.notice(MoteI18n.text("已失效")); return@work }
            val items = result.optJSONArray("citations") ?: JSONArray()
            val citations = (0 until items.length()).map(items::getJSONObject)
            val ids = citations.map { it.getString("id") }
            val panel = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; setPadding(ui.moteDp(20), 0, ui.moteDp(20), 0) }
            ui.text(ask.formatAnswer(result.getString("answer"), ids).text, parent = panel)
            val dialog = MoteDialogBuilder(ui).setTitle(title).setView(ScrollView(ui).apply { addView(panel) })
                .setPositiveButton(MoteI18n.text("关闭"), null).create()
            if (citations.isNotEmpty()) citationCards(panel, citations, emptyMap()) { citation ->
                dialog.dismiss()
                library.captureEvidence(citation.getString("id"), excerpt = ConversationCitationPresentation.read(citation).excerpt)
            }
            dialog.show()
        }
    }

    fun rememberAskScroll() {
        if (currentPage == "ask" && detailBack == null && lastConversation?.optString("id") == askState.optString("conversationId")) {
            askState.put("scroll", ui.askScrollPosition())
            persistAsk()
        }
    }

    private data class ChatCaptureReceipt(
        val id: String, val at: Long, val receipt: CapturePlugin.ChatReceipt, val preview: android.graphics.Bitmap?,
        val expires: Long,
    ) {
        fun remaining(): Long {
            val age = System.currentTimeMillis() - at
            if (age < 0) return 0
            return minOf(NativeAskLocalChat.RECEIPT_LIFETIME - age, expires - android.os.SystemClock.elapsedRealtime())
        }
    }

    internal fun pruneChatReceipts() {
        body.removeCallbacks(expireReceipts)
        if (currentPage != "ask") return
        captureReceipts = captureReceipts.filter { capture ->
            if (capture.remaining() > 0) true else {
                messages?.let { target ->
                    target.findViewWithTag<View>("chat-capture:${capture.id}")?.let(target::removeView)
                }
                false
            }
        }
        captureReceipts.minOfOrNull { it.remaining() }?.let { body.postDelayed(expireReceipts, it.coerceAtLeast(1)) }
    }

    private fun readCaptureReceipts(origin: String): List<ChatCaptureReceipt> {
        val recent = localChat.captures(origin)
        val records = ui.recordDraftStore().records(recent.map { it.first })
        return recent.mapNotNull { (id, at) ->
            val record = records[id] ?: return@mapNotNull null
            if (record.getString("server") != origin) return@mapNotNull null
            val receipt = CapturePlugin.chatReceipt(record)
            val remaining = NativeAskLocalChat.RECEIPT_LIFETIME - (System.currentTimeMillis() - at)
            ChatCaptureReceipt(id, at, receipt, null, android.os.SystemClock.elapsedRealtime() + remaining)
        }.sortedBy { it.at }
    }

    private fun withPreviews(receipts: List<ChatCaptureReceipt>) = receipts.map { capture ->
        val attachment = capture.receipt.attachmentId
        if (attachment == null || capture.preview != null || capture.remaining() <= 0) capture
        else capture.copy(preview = runCatching { CapturePreview.decode(ui.recordDraftStore().bytes(attachment), 256) }.getOrNull())
    }

    fun refreshChatCaptures() {
        if (currentPage != "ask" || messages == null) return
        if (ui.requestedAskConversation() != null || !plainHome() ||
            askState.optString("conversationId").let { it.isNotBlank() && it != mainConversationId }) return
        val origin = ui.server
        val confirmed = lastConversation != null && !askOffline
        ui.work("", {
            val local = readCaptureReceipts(origin)
            if (confirmed) withPreviews(local) else local
        }) {
            captureReceipts = it
            val current = lastConversation?.takeIf { it.optString("id") == askState.optString("conversationId") }
            if (current != null) renderConversation(current, ask.scopeLabel())
            else messages?.let { target -> renderCaptureReceipts(target, readOnly = true) }
            ui.restoreContentScroll(Int.MAX_VALUE)
        }
    }

    private fun renderCaptureReceipts(target: LinearLayout, readOnly: Boolean = askOffline) {
        pruneChatReceipts()
        for (index in target.childCount - 1 downTo 0) {
            if (target.getChildAt(index).tag?.toString()?.startsWith("chat-capture:") == true) target.removeViewAt(index)
        }
        captureReceipts.forEach { renderCaptureReceipt(target, it, readOnly) }
    }

    private fun renderCaptureReceipt(target: LinearLayout, capture: ChatCaptureReceipt, readOnly: Boolean = false) {
        val (id, _, receipt, preview) = capture
        val label = MoteI18n.text("已记下")
        val open = {
            if (!ui.isWorking) ui.startActivity(android.content.Intent(ui, CaptureRecordsActivity::class.java).putExtra("recordId", id))
        }
        if (preview != null && !readOnly) {
            val photo = LinearLayout(ui).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.END; tag = "chat-capture:$id"
                addView(ImageView(ui).apply {
                    tag = "chat-photo:$id"; contentDescription = MoteI18n.text("图片")
                    setImageBitmap(preview); scaleType = ImageView.ScaleType.CENTER_CROP
                    background = MoteUi.shape(ui, NativeColorRole.SURFACE, NativeRadiusRole.CONTROL, false)
                    clipToOutline = true; isFocusable = true
                    setOnClickListener { open() }
                }, LinearLayout.LayoutParams(ui.moteDp(124), ui.moteDp(92)))
                val saved = LinearLayout(ui).apply {
                    gravity = Gravity.CENTER_VERTICAL; setPadding(0, ui.moteDp(4), 0, ui.moteDp(8))
                    addView(MoteComponents.icon(ui, MoteGlyph.CHECK, NativeColorRole.MUTED, 14),
                        LinearLayout.LayoutParams(ui.moteDp(14), ui.moteDp(14)).apply { marginEnd = ui.moteDp(4) })
                    addView(TextView(ui).apply { text = label; MoteUi.type(this, NativeFontRole.META); MoteUi.textColor(this, NativeColorRole.MUTED) })
                }
                addView(saved)
            }
            target.addView(photo, LinearLayout.LayoutParams(-1, -2).apply { topMargin = ui.moteDp(8) })
            return
        }
        val title = when (receipt.glyph) {
            MoteGlyph.MIC -> MoteI18n.text("录音")
            MoteGlyph.PHOTO -> MoteI18n.text("图片")
            else -> receipt.name.orEmpty().ifBlank { MoteI18n.text("记录") }
        }
        chatCard(target, MoteComponents.row(ui, receipt.glyph, title, value = label,
            chevron = !readOnly, onClick = if (readOnly) null else ({ _: View -> open() }))).tag = "chat-capture:$id"
    }

    private fun chatCard(target: LinearLayout, row: View): LinearLayout = MoteComponents.group(ui).apply {
        addView(row, LinearLayout.LayoutParams(-1, -2))
        target.addView(this, LinearLayout.LayoutParams(-1, -2).apply { topMargin = ui.moteDp(8); bottomMargin = ui.moteDp(8) })
    }
    private fun citationCards(parent: LinearLayout, citations: List<JSONObject>, numbers: Map<String, Int>, open: (JSONObject) -> Unit) {
        val group = MoteComponents.group(ui)
        citations.forEachIndexed { index, citation ->
            if (index > 0) group.addView(MoteComponents.divider(ui))
            val number = numbers[citation.getString("id")] ?: (index + 1)
            val presentation = ConversationCitationPresentation.read(citation)
            val name = presentation.name
            val row = LinearLayout(ui).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.CENTER_VERTICAL
                minimumHeight = ui.moteDp(48); setPadding(ui.moteDp(14), ui.moteDp(9), ui.moteDp(14), ui.moteDp(9))
                isFocusable = true; contentDescription = MoteI18n.text("查看引用 {0}", number) + " · " + name
                background = MoteUi.clickable(ui, NativeColorRole.TRANSPARENT, 0, false)
                setOnClickListener { if (!ui.isWorking) open(citation) }
            }
            row.addView(TextView(ui).apply {
                text = number.toString(); gravity = android.view.Gravity.CENTER; MoteUi.type(this, 11, medium = true)
                MoteUi.textColor(this, NativeColorRole.ACCENT)
                background = MoteUi.shape(ui, NativeColorRole.TINT, NativeRadiusRole.PILL, false)
            }, LinearLayout.LayoutParams(ui.moteDp(18), ui.moteDp(18)).apply { marginEnd = ui.moteDp(10) })
            val labels = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
            labels.addView(TextView(ui).apply {
                text = name; MoteUi.type(this, 14); MoteUi.textColor(this, NativeColorRole.INK)
                NativePresentationStyles.bind(this, "citation-title-weight") { (it as TextView).typeface = android.graphics.Typeface.create(android.graphics.Typeface.create(MoteTheme.fontFamily(false), android.graphics.Typeface.NORMAL), 500, false) }
                maxLines = 2; ellipsize = android.text.TextUtils.TruncateAt.END
            })
            labels.addView(TextView(ui).apply {
                text = presentation.detail; MoteUi.type(this, 12); MoteUi.textColor(this, NativeColorRole.MUTED)
                setPadding(0, ui.moteDp(2), 0, 0)
            })
            row.addView(labels, LinearLayout.LayoutParams(0, -2, 1f))
            group.addView(row, LinearLayout.LayoutParams(-1, -2))
        }
        parent.addView(group, LinearLayout.LayoutParams(-1, -2))
    }
    private fun conversationAction(parent: LinearLayout, label: String, action: () -> Unit) = TextView(ui).apply {
        text = MoteI18n.text(label); contentDescription = text; MoteUi.type(this,NativeFontRole.SUPPORT); MoteUi.textColor(this,NativeColorRole.MUTED)
        minHeight = ui.moteDp(44); gravity = android.view.Gravity.CENTER; setPadding(ui.moteDp(10),0,ui.moteDp(10),0); isFocusable = true
        setOnClickListener { if (!ui.isWorking) action() }
    }.also { parent.addView(it,LinearLayout.LayoutParams(-2,-2)) }
    private fun citationRow(parent: LinearLayout, number: Int, citation: JSONObject, open: () -> Unit) {
        val row = LinearLayout(ui).apply { gravity = android.view.Gravity.CENTER_VERTICAL; minimumHeight = ui.moteDp(48); setPadding(0,ui.moteDp(7),0,ui.moteDp(7)); isFocusable = true; setOnClickListener { if (!ui.isWorking) open() } }
        val name = citation.optString("title").ifBlank { citation.optString("appName").ifBlank { MoteI18n.text("查看原文依据") } }
        row.contentDescription = MoteI18n.text("查看引用 {0}",number) + " · " + name
        row.addView(TextView(ui).apply { text = number.toString(); MoteUi.type(this,NativeFontRole.META); MoteUi.textColor(this,NativeColorRole.MUTED) },LinearLayout.LayoutParams(ui.moteDp(24),-2))
        val labels = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
        labels.addView(TextView(ui).apply { text = name; MoteUi.type(this,NativeFontRole.SUPPORT); MoteUi.textColor(this,NativeColorRole.INK) })
        citation.optString("capturedAt").takeIf { it.isNotBlank() }?.let { time -> labels.addView(TextView(ui).apply { text = runCatching { java.time.Instant.parse(time).atZone(java.time.ZoneId.systemDefault()).format(java.time.format.DateTimeFormatter.ofLocalizedDateTime(java.time.format.FormatStyle.SHORT).withLocale(MoteI18n.locale())) }.getOrDefault(time); MoteUi.type(this,NativeFontRole.META); MoteUi.textColor(this,NativeColorRole.MUTED) }) }
        row.addView(labels,LinearLayout.LayoutParams(0,-2,1f))
        row.addView(MoteComponents.icon(ui, MoteGlyph.EXTERNAL), LinearLayout.LayoutParams(ui.moteDp(20), ui.moteDp(20)))
        parent.addView(row,LinearLayout.LayoutParams(-1,-2))
        parent.addView(android.view.View(ui).apply { MoteUi.backgroundColor(this,NativeColorRole.DIVIDER) },LinearLayout.LayoutParams(-1,ui.moteDp(1)))
    }
    private fun showTurnDetails(conversationId: String, turnId: String, answer: JSONObject, citations: List<JSONObject>) {
        val content = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; setPadding(ui.moteDp(20),ui.moteDp(12),ui.moteDp(20),ui.moteDp(20)) }
        val usage = answer.optJSONObject("usage")
        fun fact(label: String, value: String) {
            val row = LinearLayout(ui).apply { tag = "turn-detail:$label"; setPadding(0,ui.moteDp(9),0,ui.moteDp(9)); gravity = android.view.Gravity.TOP; isBaselineAligned = false }
            row.addView(TextView(ui).apply { text = MoteI18n.text(label); MoteUi.type(this,NativeFontRole.SUPPORT); MoteUi.textColor(this,NativeColorRole.MUTED) },LinearLayout.LayoutParams(ui.moteDp(100),-2))
            row.addView(TextView(ui).apply { text = value; MoteUi.type(this,NativeFontRole.SUPPORT); MoteUi.textColor(this,NativeColorRole.INK) },LinearLayout.LayoutParams(0,-2,1f)); content.addView(row,LinearLayout.LayoutParams(-1,-2))
        }
        val actualModel = answer.optJSONObject("modelSelection")?.optString("model").orEmpty().ifBlank { usage?.optString("model").orEmpty() }.ifBlank { MoteI18n.text("未记录") }
        fact("使用模型", actualModel)
        fact("检索", if (citations.isEmpty()) MoteI18n.text("没有档案引用") else MoteI18n.text("{0} 份已引用资料",citations.size))
        val cost = usage?.opt("estimatedCost") as? Number
        val estimate = cost?.toDouble()?.takeIf { it.isFinite() && it >= 0 }
        fact("费用", if (estimate == null) MoteI18n.text("未提供估价") else java.text.NumberFormat.getNumberInstance(MoteI18n.locale()).apply { maximumFractionDigits = 6 }.format(estimate) + " " + usage.optString("currency"))
        val evidence = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; visibility = android.view.View.GONE }
        var dialog: android.app.AlertDialog? = null
        conversationAction(content,"已读取的依据") { evidence.visibility = if (evidence.visibility == android.view.View.VISIBLE) android.view.View.GONE else android.view.View.VISIBLE }
        if (citations.isEmpty()) ui.text(MoteI18n.text("没有档案引用"),NativeFontRole.SUPPORT,evidence)
        citations.forEachIndexed { index, citation -> citationRow(evidence,index + 1,citation) { dialog?.dismiss(); openAskCitation(conversationId,turnId,citation.getString("id")) } }
        content.addView(evidence)
        dialog = MoteDialogBuilder(ui).setTitle(MoteI18n.text("本轮详情")).setView(ScrollView(ui).apply { addView(content) }).setPositiveButton(MoteI18n.text("关闭"),null).show()
    }
    private fun openAskCitation(conversationId: String, turnId: String, evidenceId: String, initialScroll: Int? = null, excerpt: String? = null) {
        val api = client; val cursor = lastConversationCursor; val scroll = initialScroll ?: ui.contentScroll()
        val selected = CentralAccess.resolve(ui); val expected = selected.server to selected.generation
        fun stillCurrent(): Boolean {
            val current = runCatching { CentralAccess.resolve(ui) }.getOrNull() ?: return false
            val page = lastConversation?.takeIf { it.optString("id") == conversationId } ?: return false
            val turns = page.optJSONArray("turns") ?: return false
            val turn = (0 until turns.length()).mapNotNull(turns::optJSONObject).singleOrNull { it.optString("id") == turnId } ?: return false
            val citations = turn.optJSONObject("result")?.optJSONArray("citations") ?: return false
            return currentPage == "ask" && ui.client === api && askState.optString("conversationId") == conversationId && (current.server to current.generation) == expected &&
                (0 until citations.length()).any { citations.optJSONObject(it)?.optString("id") == evidenceId }
        }
        if (!stillCurrent()) return
        // LinkMovementMethod can scroll its TextView while taking focus on ACTION_DOWN.
        // Keep the position from the user's tap even when the reference is unavailable.
        if (initialScroll != null) ui.restoreContentScroll(scroll)
        data class AvailableCitation(val available: Boolean, val excerpt: String?)
        ui.work(MoteI18n.text("正在读取…"), {
            val fresh = api.get("/api/conversations/" + encode(conversationId) + "?limit=20" + (cursor?.let { "&cursor=" + encode(it) } ?: ""))
            val turns = fresh.optJSONArray("turns") ?: JSONArray()
            val turn = if (fresh.optString("id") == conversationId) (0 until turns.length()).mapNotNull(turns::optJSONObject).singleOrNull { it.optString("id") == turnId } else null
            val citations = turn?.takeUnless { it.optBoolean("evidenceDeleted") }?.optJSONObject("result")?.optJSONArray("citations")
            val freshCitation = citations?.let { rows -> (0 until rows.length()).mapNotNull(rows::optJSONObject).firstOrNull { it.optString("id") == evidenceId } }
            val inTurn = freshCitation != null
            AvailableCitation(
                inTurn && CentralConversationReference.available(api,conversationId,evidenceId),
                freshCitation?.let { ConversationCitationPresentation.read(it).excerpt } ?: excerpt,
            )
        }) { result ->
            if (!stillCurrent()) return@work
            if (!result.available) { ui.restoreContentScroll(scroll); showUnavailableCitation(); return@work }
            library.captureEvidence(evidenceId,conversationId,scroll,excerpt = result.excerpt) {
                val current = runCatching { CentralAccess.resolve(ui) }.getOrNull()
                if (currentPage == "ask" && ui.client === api && askState.optString("conversationId") == conversationId && current != null && (current.server to current.generation) == expected) {
                    ui.restoreAskHeader(true); buildAsk()
                    loadConversation(conversationId,cursor) { ui.restoreContentScroll(scroll) }
                } else refresh()
            }
        }
    }
    private fun showUnavailableCitation() {
        MoteDialogBuilder(ui).setTitle(MoteI18n.text("引用不可用")).setMessage(MoteI18n.text("引用原文已删除，历史问答仍保留。"))
            .setPositiveButton(MoteI18n.text("返回原对话"), null).show()
    }
    fun openConversationEvidence(conversationId: String, evidenceId: String, open: () -> Unit) {
        val api = client
        ui.work(MoteI18n.text("正在读取…"), { CentralConversationReference.available(api, conversationId, evidenceId) }) { available ->
            if (available) open()
            else showUnavailableCitation()
        }
    }

    private fun loadNotes() {
        val api = client
        ui.work(MoteI18n.text("正在读取记录…"), {
            CentralDraftWrites.barrier { draftFailure.get()?.let { throw it }; noteStore.read() } to runCatching { api.get("/api/notes?limit=30") }
        }) { (state, history) ->
            noteDraft = state.getJSONObject("draft"); noteHistory = history.getOrDefault(JSONObject()); buildNotes(state, noteHistory)
            history.exceptionOrNull()?.let(ui::requestFailure)
        }
    }
    private fun persistNote() {
        noteDraft.put("text", noteText?.text?.toString() ?: noteDraft.optString("text"))
        noteDraft.put("mood", noteMood?.text?.toString() ?: noteDraft.optString("mood"))
        noteWriter.submit(JSONObject(noteDraft.toString()))
    }
    private fun buildNotes(state: JSONObject, history: JSONObject) {
        body.removeAllViews()
        ui.button(MoteI18n.text("记下"), true) { ui.recordNew() }
        val pending = state.getJSONArray("pending")
        if (pending.length() > 0) {
            ui.text(MoteI18n.text("待同步 {0} 条", pending.length()), NativeFontRole.SECTION)
            ui.button(MoteI18n.text("重试同步")) {
                syncNotes(enqueue = false)
            }
            for (i in 0 until pending.length()) ui.text(pending.getJSONObject(i).getString("text"))
        }
        ui.text(MoteI18n.text("已经留下的心绪与杂事"), NativeFontRole.SECTION)
        ui.button(MoteI18n.text("刷新")) { refresh() }
        val items = history.optJSONArray("items") ?: JSONArray()
        for (i in 0 until items.length()) {
            val note = items.getJSONObject(i); val card = ui.card()
            ui.text(note.optString("capturedAt"), NativeFontRole.SUPPORT, card); ui.text(note.optString("ocrText"), parent = card)
            ui.button(MoteI18n.text("查看原文"), parent = card) { library.captureEvidence(note.getString("id")) }
        }
        next(history)?.let { cursor -> ui.button(MoteI18n.text("加载更早的记录")) {
            val api = client
            ui.work(MoteI18n.text("正在读取记录…"), { api.get("/api/notes?limit=30&cursor=" + encode(cursor)) }) { noteHistory = it; buildNotes(state, it) }
        } }
    }

    private fun syncNotes(enqueue: Boolean) {
        val api = client
        ui.work(MoteI18n.text("正在保存记录…"), {
            val state = CentralDraftWrites.barrier {
                draftFailure.get()?.let { throw it }
                if (enqueue) noteStore.enqueue(Settings(ui).deviceId, Settings(ui).read().deviceName)
                noteStore.read()
            }
            val outcome = runCatching {
                val items = state.getJSONArray("pending")
                for (i in 0 until items.length()) {
                    val note = items.getJSONObject(i)
                    val response = api.post("/api/notes", note)
                    CentralDraftWrites.barrier { noteStore.acknowledge(note.getString("id"), response) }
                }
            }
            CentralDraftWrites.barrier { noteStore.read() } to outcome
        }) { (state, outcome) ->
            noteDraft = state.getJSONObject("draft"); buildNotes(state, noteHistory)
            outcome.onFailure(ui::requestFailure).onSuccess { refresh() }
        }
    }

    private fun renderAskImages() {
        val host=askImagesView ?: return;host.removeAllViews()
        val ready=askState.optJSONArray("attachments") ?: JSONArray()
        val pending=ask.pendingImages()
        fun row(item:JSONObject,upload:Boolean) {
            val id=item.getString(if(upload)"selectionId" else "id")
            val container=LinearLayout(ui).apply { orientation=LinearLayout.HORIZONTAL;gravity=android.view.Gravity.CENTER_VERTICAL;isBaselineAligned=false;background=MoteUi.shape(ui,NativeColorRole.SURFACE_RAISED,7,true);setPadding(ui.moteDp(8),ui.moteDp(8),ui.moteDp(8),ui.moteDp(8));tag="ask-image:$id" }
            host.addView(container,LinearLayout.LayoutParams(-1,-2).apply { bottomMargin=ui.moteDp(8) })
            val preview=ImageView(ui).apply { contentDescription=MoteI18n.text("图片")+" · "+item.optString("name");scaleType=ImageView.ScaleType.CENTER_CROP }
            item.optString("preview").takeIf(String::isNotBlank)?.let { encoded -> runCatching { android.util.Base64.decode(encoded,android.util.Base64.NO_WRAP).let { android.graphics.BitmapFactory.decodeByteArray(it,0,it.size) } }.getOrNull()?.let(preview::setImageBitmap) }
            container.addView(preview,LinearLayout.LayoutParams(ui.moteDp(52),ui.moteDp(52)).apply { marginEnd=ui.moteDp(8) })
            val copy=LinearLayout(ui).apply { orientation=LinearLayout.VERTICAL };container.addView(copy,LinearLayout.LayoutParams(0,-2,1f))
            ui.text(item.optString("name"),NativeFontRole.SUPPORT,copy)
            ui.text(MoteI18n.text(if(!upload)"已添加" else when(item.optString("status")){"uploading"->"正在上传";"failed"->"图片上传失败";else->"上传结果尚未确认"}),NativeFontRole.META,copy)
            val actions=LinearLayout(ui).apply { orientation=LinearLayout.HORIZONTAL;gravity=android.view.Gravity.CENTER_VERTICAL;isBaselineAligned=false };container.addView(actions)
            fun imageAction(label:String,tagValue:String,action:()->Unit)=MoteUi.action(Button(ui).apply {
                text=MoteI18n.text(label);tag=tagValue;contentDescription=if(label=="移除")MoteI18n.text("移除附件：{0}",item.optString("name")) else text
                setOnClickListener { if(!askBusy())action() }
            },MoteUi.ButtonRole.TEXT).also { actions.addView(it,LinearLayout.LayoutParams(-2,-2)) }
            if(upload && item.optString("status")!="uploading") imageAction("重试上传","ask-image-retry:$id") {
                if(!ui.isWorking){item.put("status","uploading");persistAsk();renderAskImages();uploadAskImages(listOf(JSONObject(item.toString())))}
            }
            imageAction("移除","ask-image-remove:$id") {
                if(upload)ask.removeImage(id)
                else ask.removeAttachment(id)
                persistAsk();renderAskImages();controlsAsk()
            }
        }
        for(i in 0 until ready.length())row(ready.getJSONObject(i),false)
        for(i in 0 until pending.length())row(pending.getJSONObject(i),true)
    }
    private fun uploadAskImages(selected:List<JSONObject>) {
        val api=client;val device=Settings(ui).deviceId
        controlsAsk()
        ui.work(MoteI18n.text("正在上传附件…"), { progress ->
            selected.map { selection -> ask.uploadImage(ui.contentResolver,selection,api,directory,device,resolveTime={ key ->
                CentralDraftWrites.barrier { val times=attachmentStore.read();if(!times.has(key)){times.put(key,System.currentTimeMillis());attachmentStore.write(times)};times.getLong(key) }
            }) { done,total -> progress.message=MoteI18n.text("正在上传附件 {0}/{1}",done,total) } }
        }) { results ->
            results.forEach { ask.mergeImage(it) };persistAsk();renderAskImages();controlsAsk()
            if(ask.pendingImages().length()>0 && results.any { it.optString("status")!="ready" })ui.notice(MoteI18n.text("先重试或移除尚未上传完成的图片"))
        }
    }
    fun addAttachments(uris: List<Uri>, chat: Boolean) {
        if(chat) {
            if(askBusy())return
            if(uris.isEmpty())return
            if(ask.imageCount()+uris.size>4){ui.notice(MoteI18n.text("最多添加 4 张图片"));return}
            // Reuse the exact URIs granted by this picker result. No broader or
            // persistent permission is requested; an expired grant requires reselection.
            val selected=runCatching { ask.stageImageReferences(uris.map(Uri::toString)) }.getOrElse { ui.notice(it.message.orEmpty());return };persistAsk();renderAskImages();uploadAskImages(selected);return
        }
        val api = client
        val previous = noteDraft.getJSONArray("attachments")
        if (previous.length() + uris.size > 10) { ui.notice(MoteI18n.text("最多 10 个附件")); return }
        val draftSnapshot = JSONObject(noteDraft.toString())
        ui.work(MoteI18n.text("正在上传附件…"), { progress -> runCatching {
            val settings = Settings(ui)
            for (uri in uris) {
                val mime = ui.contentResolver.getType(uri).orEmpty()
                val name = ui.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null } ?: "attachment"
                directory.mkdirs()
                val spool = File(directory, "attachment-" + UUID.randomUUID() + ".tmp")
                try {
                    ui.contentResolver.openInputStream(uri)!!.use { input -> spool.outputStream().use { output ->
                        val buffer = ByteArray(65536); var total = 0
                        while (true) { val n = input.read(buffer); if (n < 0) break; total += n
                            require(total <= CentralAttachments.MAX_BYTES) { MoteI18n.text("附件必须是图片或音频，且每个文件最多 50 MiB。") }
                            output.write(buffer, 0, n)
                        }
                    } }
                    // The original digest makes resuming an ambiguous upload idempotent.
                    val id = CentralAttachments.upload(api, spool, name, mime, settings.deviceId, resolveTime = { key ->
                        CentralDraftWrites.barrier {
                            val times = attachmentStore.read()
                            if (!times.has(key)) { times.put(key, System.currentTimeMillis()); attachmentStore.write(times) }
                            times.getLong(key)
                        }
                    }) { done, total ->
                        progress.message = MoteI18n.text("正在上传附件 {0}/{1}", done, total)
                    }
                    draftSnapshot.getJSONArray("attachments").put(id)
                    CentralDraftWrites.barrier { noteStore.edit(draftSnapshot.getString("text"), draftSnapshot.getString("mood"), draftSnapshot.getJSONArray("attachments")) }
                } finally { spool.delete() }
            }
        } }) { outcome ->
            noteDraft = draftSnapshot
            refresh(); outcome.exceptionOrNull()?.let(ui::requestFailure)
        }
    }

    fun importFile(uri: Uri) {
        val api = client; val instruction = importInstruction
        ui.work(MoteI18n.text("正在导入文件…"), { progress ->
            runCatching { importStore.stage(ui, uri, instruction)
                importStore.send(api) { done, total -> progress.message = MoteI18n.text("正在上传附件 {0}/{1}", done, total) } }
        }) { result -> result.onSuccess { admin.importDetail(it.getString("id")) }.onFailure { refresh(); ui.requestFailure(it) } }
    }
    fun importPending(target: LinearLayout) {
        ui.work(MoteI18n.text("正在读取…"), { importStore.pending() }) { saved ->
            if (saved.has("manifest")) {
                ui.text(saved.getJSONObject("manifest").getString("name"), parent = target)
                saved.optString("archivedFileId").takeIf { it.matches(Regex("[a-fA-F0-9-]{36}")) }?.let { id ->
                    ui.text(MoteI18n.text("原件已保留"), parent = target)
                    ui.button(MoteI18n.text("保存原件"), parent = target) { ui.saveCentral("/api/archived-files/$id/content", saved.getJSONObject("manifest").getString("name"), saved.getJSONObject("manifest").optString("mimeType", "application/octet-stream")) }
                }
                ui.button(MoteI18n.text("重试同一请求"), parent = target) {
                    val api = client
                    ui.work(MoteI18n.text("正在导入文件…"), { progress ->
                        runCatching { importStore.send(api) { done, total -> progress.message = MoteI18n.text("正在上传附件 {0}/{1}", done, total) } }
                    }) { result -> result.onSuccess { admin.importDetail(it.getString("id")) }.onFailure { refresh(); ui.requestFailure(it) } }
                }
                ui.button(MoteI18n.text("放弃待导入文件"), parent = target) {
                    confirm(MoteI18n.text("放弃待导入文件"), MoteI18n.text("中央已接收的原件仍保留。")) {
                        ui.work(MoteI18n.text("正在处理…"), { importStore.discard() }) { refresh() }
                    }
                }
            }
        }
    }
    fun playAudio(path: String, target: LinearLayout) {
        close(); val api = client; val revision = ui.navigationRevision
        ui.work(MoteI18n.text("正在读取录音…"), {
            val file = File.createTempFile("central-audio-", ".tmp", ui.cacheDir)
            audioFile = file
            try {
                file.outputStream().use { api.download(path, it, 256 * 1024 * 1024L) }
                check(!ui.isDestroyed && !ui.isFinishing && ui.navigationRevision == revision)
                file
            }
            catch (error: Throwable) { file.delete(); throw error }
        }) { file ->
            audioFile = file
            val current = android.media.MediaPlayer(); player = current
            var ready = false
            val toggle = ui.button(MoteI18n.text("播放或暂停"), parent = target) {
                if (player === current && ready) { if (current.isPlaying) current.pause() else current.start() }
            }.apply { isEnabled = false }
            val seek = SeekBar(ui).apply { max = 1000; contentDescription = MoteI18n.text("播放进度")
                isEnabled = false
                setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                    override fun onProgressChanged(bar: SeekBar?, value: Int, fromUser: Boolean) {
                        if (fromUser && player === current && ready) current.seekTo((current.duration.toLong() * value / 1000).toInt())
                    }
                    override fun onStartTrackingTouch(bar: SeekBar?) = Unit
                    override fun onStopTrackingTouch(bar: SeekBar?) = Unit
                })
            }; target.addView(seek)
            current.setOnPreparedListener { if (player === current) { ready = true; toggle.isEnabled = true; seek.isEnabled = true; it.start() } }
            current.setOnErrorListener { _, _, _ ->
                ready = false; toggle.isEnabled = false; seek.isEnabled = false
                ui.notice(MoteI18n.text("无法播放此录音")); if (player === current) close(); true
            }
            try { file.inputStream().use { current.setDataSource(it.fd) }; current.prepareAsync() }
            catch (error: Throwable) { close(); throw error }
        }
    }

    fun confirm(title: String, message: String, action: () -> Unit) =
        confirm(title, message, MoteI18n.text("确认"), action)
    fun confirm(title: String, message: String, positive: String, action: () -> Unit) {
        MoteDialogBuilder(ui).setTitle(title).setMessage(message).setNegativeButton(MoteI18n.text("取消"), null)
            .setPositiveButton(positive) { _, _ -> action() }.show()
    }
    companion object {
        private val calendarKinds = setOf("calendar.create", "calendar.update", "calendar.cancel", "calendar.complete")
        fun showLocalChat(ui: CentralContent, origin: String) {
            if (origin.isNotBlank()) ui.work("", { NativeAskPlugin.localChat(ui).bindOrigin(origin) }) {}
            val restored = ui.consumeLocalChatDraft()
            val input = buildChatInput(ui, ui.askComposer(), restored?.first.orEmpty(), {
                val field = ui.root.findViewWithTag<EditText>("ask-input") ?: return@buildChatInput
                saveLocalChatText(ui, field, origin) {
                    Toast.makeText(ui, MoteI18n.text("已记下"), Toast.LENGTH_SHORT).show()
                }
            }, {
                showChatEntries(ui) { ui.openChatEntry(it, attachImage = false) }
            })
            if (restored != null && restored.second >= 0 && restored.third >= 0) {
                val len = input.field.length()
                input.field.setSelection(restored.second.coerceIn(0, len), restored.third.coerceIn(0, len))
            }
            ui.applyChatSpeech(input.field)
        }

        fun encode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8")
        fun next(value: JSONObject): String? = if (value.isNull("nextCursor") || !value.has("nextCursor")) null else value.opt("nextCursor").toString()
        val pages = listOf(
            "archive" to "资料库", MoteNavigation.SEARCH to "搜索资料", MoteNavigation.CHAT to "聊天", "activity" to "活动", "notes" to "记录",
            "materials" to "正式资料", "coding" to "Coding 会话同步状态", "timeline" to "片段", "files" to "文件与录音",
            "memories" to "记忆", "insights" to "洞察", "actions" to "行动",
            AssistantPlugin.WORKBENCH_ROUTE to "工作台", AssistantPlugin.GOALS_ROUTE to "目标",
            AssistantPlugin.FEED_ROUTE to "动态与建议", AssistantPlugin.MATTERS_ROUTE to "事项与规则",
            "sources" to "来源", "devices" to "设备", "connections" to "对外授权", "lark" to "飞书",
            "statistics" to "运行状态", "processing" to "处理任务", "plugins" to "插件", "settings" to "模型与服务",
            "usage" to "用量与费用", "vault" to "存储与索引", "developer" to "诊断与更新", "about" to "设置", "imports" to "导入", "help" to "帮助与反馈"
        )
    }
}

private data class ChatInput(val field: EditText, val add: View, val send: View, val voice: View)

private fun buildChatInput(
    ui: CentralContent,
    parent: LinearLayout,
    draft: String,
    submit: () -> Unit,
    add: () -> Unit,
    changed: (String) -> Unit = {},
): ChatInput {
    val row = LinearLayout(ui).apply {
        gravity = Gravity.CENTER_VERTICAL; isBaselineAligned = false
    }
    val size = ui.moteDp(48)
    val addButton = MoteComponents.iconButton(ui, MoteGlyph.PLUS, style = MoteIconButtonStyle.FILLED) {
        if (!ui.isWorking) add()
    }.apply { tag = "chat-add" }
    row.addView(addButton, LinearLayout.LayoutParams(size, size).apply { marginEnd = ui.moteDp(8) })
    val field = EditText(ui).apply {
        tag = "ask-input"; hint = MoteI18n.text("发消息"); contentDescription = MoteI18n.text("你的问题")
        isSaveEnabled = false
        MoteUi.textInput(this, android.text.InputType.TYPE_CLASS_TEXT, multiline = false)
        filters = arrayOf(InputFilter.LengthFilter(8000)); setText(draft); setSelection(length())
        MoteUi.type(this, 15); MoteUi.textColor(this, NativeColorRole.INK)
        setHintTextColor(MoteTheme.muted)
        setPadding(ui.moteDp(14), 0, ui.moteDp(14), 0); includeFontPadding = false
        setSingleLine(true)
        imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_SEND
        NativePresentationStyles.bind(this, "chat-input") {
            it.background = MoteUi.shape(ui, NativeColorRole.SURFACE, NativeRadiusRole.PILL, true, NativeColorRole.CONTROL_BORDER)
        }
    }
    row.addView(field, LinearLayout.LayoutParams(0, size, 1f))
    val voice = MoteComponents.iconButton(ui, MoteGlyph.MIC, "语音输入", MoteIconButtonStyle.FILLED) {
        if (!ui.isWorking) ui.startChatSpeech()
    }.apply { tag = "chat-voice" }
    row.addView(voice, LinearLayout.LayoutParams(size, size).apply { marginStart = ui.moteDp(8) })
    val send = MoteComponents.iconButton(ui, MoteGlyph.UP, "发送", MoteIconButtonStyle.SOLID) {
        if (!ui.isWorking) submit()
    }.apply {
        tag = "ask-send"
        isEnabled = draft.isNotBlank()
        visibility = if (isEnabled) View.VISIBLE else View.GONE
    }
    row.addView(send, LinearLayout.LayoutParams(size, size))
    field.setOnEditorActionListener { _, action, _ ->
        if (action != android.view.inputmethod.EditorInfo.IME_ACTION_SEND) false
        else {
            if (send.isEnabled && send.visibility == View.VISIBLE) send.performClick()
            true
        }
    }
    field.addTextChangedListener(object : TextWatcher {
        override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
        override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
            send.isEnabled = !s.isNullOrBlank()
            send.visibility = if (send.isEnabled) View.VISIBLE else View.GONE
            changed(s.toString())
        }
        override fun afterTextChanged(s: Editable?) = Unit
    })
    parent.addView(row, LinearLayout.LayoutParams(-1, -2))
    return ChatInput(field, addButton, send, voice)
}

private fun saveLocalChatText(ui: CentralContent, field: EditText, origin: String, saved: () -> Unit) {
    val text = field.text.toString()
    if (text.isBlank()) return
    ui.saveChatText(origin, text) {
        if (field.text.toString() == text) field.setText("")
        saved()
    }
}

private fun showChatEntries(ui: CentralContent, imageEnabled: Boolean = true, select: (CapturePlugin.ChatEntry) -> Unit) {
    val dialog = android.app.Dialog(ui.hostActivity())
    val row = LinearLayout(ui).apply { isBaselineAligned = false }
    for (entry in CapturePlugin.ChatEntry.entries) {
        val label = MoteI18n.text(entry.label)
        val allowed = entry != CapturePlugin.ChatEntry.IMAGE || imageEnabled
        row.addView(LinearLayout(ui).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
            isFocusable = true; contentDescription = label; isEnabled = allowed
            alpha = if (allowed) 1f else 0.5f
            tag = "chat-entry:${entry.name.lowercase(java.util.Locale.ROOT)}"
            val image = MoteComponents.icon(ui, entry.glyph, NativeColorRole.INK, 24).apply {
                scaleType = ImageView.ScaleType.CENTER
                NativePresentationStyles.bind(this, "chat-entry-icon") {
                    it.background = MoteUi.shape(ui, NativeColorRole.FILL, NativeRadiusRole.CONTROL, false)
                }
            }
            addView(image, LinearLayout.LayoutParams(ui.moteDp(52), ui.moteDp(52)))
            addView(TextView(ui).apply {
                text = label; gravity = Gravity.CENTER; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                MoteUi.type(this, NativeFontRole.SUPPORT); MoteUi.textColor(this, NativeColorRole.INK)
                setPadding(0, ui.moteDp(8), 0, ui.moteDp(4))
            }, LinearLayout.LayoutParams(-1, -2))
            setOnClickListener { dialog.dismiss(); if (allowed) select(entry) }
        }, LinearLayout.LayoutParams(0, -2, 1f))
    }
    dialog.setContentView(MoteComponents.sheet(ui, row).apply { tag = "chat-entries" })
    AdaptiveSheets.applyWindow(ui.hostActivity(), dialog, secure = true)
    dialog.show()
    AdaptiveSheets.applyWindow(ui.hostActivity(), dialog, secure = true)
}

/** Draws the verified citation marker as a compact tint chip while the stored
 * answer keeps its exact `[n]` text for copy, save and accessibility. */
internal class CitationChipSpan(private val context: android.content.Context, private val number: Int) : ReplacementSpan() {
    private val density get() = context.resources.displayMetrics.density
    private var measured = 0f
    override fun getSize(paint: Paint, text: CharSequence, start: Int, end: Int, fm: Paint.FontMetricsInt?): Int {
        val oldSize = paint.textSize
        paint.textSize = 11f * density
        paint.typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
        measured = paint.measureText(number.toString()) + 10f * density
        paint.textSize = oldSize
        return kotlin.math.ceil(measured.toDouble()).toInt()
    }
    override fun draw(canvas: Canvas, text: CharSequence, start: Int, end: Int, x: Float, top: Int, baseline: Int, bottom: Int, paint: Paint) {
        val oldSize = paint.textSize; val oldColor = paint.color; val oldTypeface = paint.typeface; val oldStyle = paint.style
        val label = number.toString()
        paint.textSize = 11f * density
        paint.typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
        paint.style = Paint.Style.FILL
        paint.color = MoteTheme.tint
        val height = 18f * density
        val chipTop = baseline - 14f * density
        canvas.drawRoundRect(x, chipTop, x + measured, chipTop + height, 9f * density, 9f * density, paint)
        paint.color = MoteTheme.accent
        canvas.drawText(label, x + (measured - paint.measureText(label)) / 2f, baseline - 2f * density, paint)
        paint.textSize = oldSize; paint.color = oldColor; paint.typeface = oldTypeface; paint.style = oldStyle
    }
}
