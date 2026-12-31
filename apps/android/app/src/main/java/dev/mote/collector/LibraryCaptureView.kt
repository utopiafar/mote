package dev.mote.collector

import android.app.DatePickerDialog
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.widget.*
import dev.mote.collector.plugins.LibrarySourceFilter
import dev.mote.collector.plugins.NativeLibraryPlugin
import dev.mote.collector.ui.MoteComponents
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** Pagination gating so empty or loading views never show a spurious "加载更多" button. */
internal object LibraryPaginationRules {
    fun hasMoreForLocation(
        location: String,
        localMore: Boolean,
        remoteMore: Boolean,
        sourceLocalMore: Boolean,
        sourceRemoteMore: Boolean,
    ): Boolean = when (location) {
        "local" -> localMore || sourceLocalMore
        "central" -> remoteMore || sourceRemoteMore
        else -> localMore || remoteMore || sourceLocalMore || sourceRemoteMore
    }

    fun showLoadMore(entryCount: Int, loadingInitial: Boolean, hasMoreForVisibleScope: Boolean): Boolean =
        entryCount > 0 && !loadingInitial && hasMoreForVisibleScope
}

/** The native library joins exact capture identities; other resource types keep their existing readers. */
internal class LibraryCaptureView(
    private val activity: MoteActivity,
    parent: LinearLayout,
    state: Bundle?,
    private val capture: (LinearLayout, JSONObject, Boolean, String, String) -> Unit,
    openPhone: (LibraryPhoneFeed.Original) -> Unit,
) {
    private val task = UiTask(activity)
    private val projection = dev.mote.collector.plugins.NativeLibraryPlugin.owner(activity).captureProjection()
    private val readState = LibraryReadState()
    private val status = TextView(activity)
    private val host = parent
    private val rows = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    private val phoneFeed = LibraryPhoneFeedView(activity, openPhone).apply { visibility = View.GONE }
    private val more = Button(activity)
    private val retrySearch = MoteComponents.smallButton(activity, "重试") { refresh() }.apply { visibility = View.GONE }
    private var selectedSource = if (state?.getBoolean("thisPhone") == true) LibrarySourceFilter.Phone else LibrarySourceFilter.All
    private val sourceBar = NativeLibraryPlugin.owner(activity).sourceBar(activity, selectedSource, ::selectSource)
    private var deniedOrigin: String? = null
    private val sourceView by lazy { LibrarySourceView(activity, { render(); checkCompletion() }, { origin ->
        deniedOrigin = origin; projection.clearCentral(origin); remoteCursor = null; remoteMore = false; render()
    }, { origin -> deniedOrigin != origin }, readState) }
    private val searchView by lazy { LibrarySearchView(activity) { render(); checkCompletion() } }
    private var searchTick: Runnable? = null
    private var category = state?.getString("category")?.takeIf { it in setOf("all", "records", "images", "notifications", "files") } ?: "all"
    private var source = when (category) { "records" -> "note"; "notifications" -> "notification"; else -> "" }
    private var location = state?.getString("location")?.takeIf { it in setOf("local", "central", "") } ?: ""
    private var query = state?.getString("query").orEmpty()
    private var day = state?.getString("day").orEmpty()
    private var localCursor: String? = null
    private var remoteCursor: String? = null
    // Deepest range merged into the projection, independent of remoteCursor.
    private var remoteBoundary: LibraryRefreshPolicy.Position? = null
    private var localMore = true
    private var remoteMore = true
    @Volatile private var stamp = 0
    private var refreshPending = false
    private var session: Pair<String, Long>? = null
    private var authorized = false
    private data class Filter(val source: LibrarySourceFilter, val query: String, val category: String, val day: String, val location: String)
    private fun filter() = Filter(selectedSource, query, category, day, location)
    private var displayedFilter: Filter? = null
    private var active = false
    private var revisionPending = false
    private var replaceOnSuccess = false
    private var completion: (() -> Unit)? = null
    private var libraryRevision: String? = null
    private var files = emptyList<JSONObject>()
    @Volatile private var verifiedConnection: Pair<String, Long>? = null
    private val refreshPolicy = LocalStatusProducer.get(activity).state.value.let { dev.mote.collector.plugins.NativeLibraryPlugin.owner(activity).refreshPolicy(it.revision.records, it.active?.records?.takeIf { _ -> it.error == null }) }
    private val uiHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private val checkConnection = Runnable {
        discardStaleSearchAccess(runCatching { CentralAccess.resolve(activity) }.getOrNull())
    }
    private val stopObservingConnection = Settings(activity).observeConnection { uiHandler.post(checkConnection) }
    private var incrementalScheduled = false
    private var incrementalPending = false
    private var pendingFullRefresh = false
    private var pendingInsertions = 0
    private val renderedRows = mutableMapOf<LibraryCaptureProjection.Identity, Pair<String, android.view.View>>()
    private val incrementalTick = Runnable { incrementalScheduled = false; incrementalRefresh() }
    private var visibilityObserver: android.view.ViewTreeObserver? = null
    private val recordsVisible = android.view.ViewTreeObserver.OnPreDrawListener {
        if (!hasPendingRecords()) stopWaitingForVisibility()
        else if (host.isShown && host.windowVisibility == android.view.View.VISIBLE) {
            stopWaitingForVisibility()
            if (!incrementalScheduled) { incrementalScheduled = true; uiHandler.post(incrementalTick) }
        }
        true
    }
    private var before = Instant.now().plusSeconds(1).toString()
    private var pages = 0
    private var restorePages = state?.getInt("pages", 1)?.coerceIn(1, 50) ?: 1
    private var anchor = state?.getString("anchor")
    private var anchorTop = state?.getInt("anchorTop") ?: 0
    init {
        parent.addView(sourceBar, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(8) })
        val search = LibraryBrowseUi.search(activity, "搜索资料", query)
        parent.addView(search, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(16) })
        search.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                query = s?.toString().orEmpty().take(500)
                searchTick?.let(uiHandler::removeCallbacks)
                searchView.clear()
                if (query.isNotBlank()) {
                    retireBrowse()
                    phoneFeed.pause(); phoneFeed.visibility = View.GONE
                    status.visibility = View.GONE; retrySearch.visibility = View.GONE; more.visibility = View.GONE
                    showSearchLoading()
                }
                searchTick = Runnable { searchTick = null; refreshContent() }.also { uiHandler.postDelayed(it, 300) }
            }
            override fun afterTextChanged(s: Editable?) = Unit
        })
        search.setOnEditorActionListener { _, _, _ -> refresh(); true }
        sourceView.restore(state?.getBundle("sourceView"))
        parent.addView(status); parent.addView(retrySearch); parent.addView(rows); parent.addView(phoneFeed)
        more.text = MoteI18n.text("加载更多"); more.visibility = View.GONE; more.setOnClickListener { if (scopedList()) searchView.more() else { if (!task.busy) load(); sourceView.load() } }; parent.addView(MoteUi.button(more))
    }

    private fun phoneRecent() = selectedSource == LibrarySourceFilter.Phone && query.isBlank() && category == "all" && day.isBlank()
    private fun scopedList() = !phoneRecent() && (query.isNotBlank() || selectedSource != LibrarySourceFilter.All)
    private fun browse() = !phoneRecent() && !scopedList()
    private fun offlineForCurrentFilter() = authorized && displayedFilter == filter() && when {
        selectedSource == LibrarySourceFilter.Phone -> false
        scopedList() -> searchView.offline
        else -> deniedOrigin == null && readState.offline()
    }

    private fun selectSource(value: LibrarySourceFilter) {
        if (selectedSource == value) return
        selectedSource = value
        phoneFeed.pause()
        retireBrowse()
        refreshContent()
    }

    private fun retireBrowse() {
        stamp++
        refreshPending = false
        projection.clear()
        renderedRows.clear()
        sourceView.invalidate()
    }

    private fun selectLocation(value: String) {
        if (location == value) return
        location = value
        if (query.isNotBlank()) refresh() else { render(); resetFilter() }
    }
    fun showFilters() = LibraryBrowseUi.filters(activity, listOf("all" to "全部", "records" to "记录", "images" to "截图与照片", "notifications" to "通知", "files" to "网页与文件"), category, { value ->
        category = value; source = when (value) { "records" -> "note"; "notifications" -> "notification"; else -> "" }; resetFilter()
    }, date = {
        val current = day.takeIf(String::isNotBlank)?.let(LocalDate::parse) ?: LocalDate.now()
        DatePickerDialog(activity, { _, year, month, dateOfMonth -> day = LocalDate.of(year, month + 1, dateOfMonth).toString(); resetFilter() }, current.year, current.monthValue - 1, current.dayOfMonth).apply {
            setButton(android.content.DialogInterface.BUTTON_NEUTRAL, MoteI18n.text("全部日期")) { _, _ -> day = ""; resetFilter() }
        }.show()
    }, dateLabel = day, location = if (selectedSource == LibrarySourceFilter.All) location to ::selectLocation else null, refresh = ::refresh)
    fun saveState(): Bundle = Bundle().apply {
        putBoolean("thisPhone", selectedSource == LibrarySourceFilter.Phone)
        putBundle("sourceView", sourceView.save()); putString("category", category); putString("location", location); putString("query", query); putString("day", day); putInt("pages", pages.coerceAtLeast(1))
        val row = descendants(rows).firstOrNull { it.transitionName != null && it.getGlobalVisibleRect(android.graphics.Rect()) }
        putString("anchor", row?.transitionName)
        val position = IntArray(2); row?.getLocationInWindow(position); putInt("anchorTop", position[1])
    }
    private fun descendants(view: View): List<View> = listOf(view) + if (view is android.view.ViewGroup) (0 until view.childCount).flatMap { descendants(view.getChildAt(it)) } else emptyList()
    private fun resetFilter() { pages = 0; restorePages = 1; anchor = null; refresh() }
    fun discardStaleSearchAccess(selection: CentralAccess.Selection?) {
        if (scopedList() && searchView.discardStaleAccess(selection)) renderSearch()
        val current = selection?.let { it.server to it.generation }
        if (session != null && (session != current || authorized && selection?.client == null)) {
            retireBrowse()
            session = null
            authorized = false
            verifiedConnection = null
            searchView.clear()
            files = emptyList()
            rows.removeAllViews()
            if (active && selection != null) refreshContent()
        }
    }

    fun resume() {
        active = true
        sourceBar.resume()
        val current = CentralAccess.resolve(activity)
        when {
            session != (current.server to current.generation) || displayedFilter != filter() -> refreshContent()
            revisionPending || phoneRecent() || offlineForCurrentFilter() -> refreshContent(preserveVisible = true)
            !incrementalScheduled && hasPendingRecords() -> waitForRecordsVisibility()
        }
        discardStaleSearchAccess(current)
    }
    fun pause() {
        active = false
        sourceBar.pause(); phoneFeed.pause()
        searchTick?.let(uiHandler::removeCallbacks); searchTick = null
        finishRefresh()
    }

    fun manualRefresh(onDone: () -> Unit) {
        completion = onDone
        sourceBar.refresh(force = true)
        refreshContent(preserveVisible = true)
    }

    private fun finishRefresh() {
        val done = completion
        completion = null
        done?.invoke()
    }

    // Source reads can schedule another page while publishing the current one.
    private fun checkCompletion() {
        if (completion == null) return
        uiHandler.post {
            if (scopedList() && !searchView.loading ||
                browse() && !refreshPending && !task.busy && !sourceView.isLoading) finishRefresh()
        }
    }
    fun updateSourceStatus() { sourceBar.updatePhone() }
    fun connectionsChanged(reconnect: Boolean) {
        sourceBar.connectionsChanged()
        // Fold recovery into the reconnect's nav read, even if the revision is unchanged.
        if (reconnect && offlineForCurrentFilter()) revisionPending = true
    }
    fun centralRevisions(library: String, sources: String, online: Boolean) {
        sourceBar.sourcesRevision(sources, online)
        val previous = libraryRevision
        libraryRevision = library
        if (previous != null && previous != library && selectedSource != LibrarySourceFilter.Phone) revisionPending = true
        if (active && revisionPending) refreshContent(preserveVisible = true)
    }
    private fun hasPendingRecords() = pendingFullRefresh || pendingInsertions > 0
    private fun waitForRecordsVisibility() {
        // onResume can precede window visibility. Consume the invalidation at
        // the next visible frame, without background polling or hidden reads.
        if (visibilityObserver?.isAlive != true) {
            visibilityObserver = host.viewTreeObserver.also { it.addOnPreDrawListener(recordsVisible) }
        }
        host.postInvalidateOnAnimation()
    }
    private fun stopWaitingForVisibility() {
        visibilityObserver?.takeIf { it.isAlive }?.removeOnPreDrawListener(recordsVisible)
        visibilityObserver = null
    }
    /** Every committed record change lands here; only a proven pure-insert burst merges into the loaded pages. */
    fun recordsChanged(revision: Long, count: Int?) {
        when (refreshPolicy.recordsChanged(revision, count)) {
            LibraryRefreshPolicy.Action.NONE -> return
            LibraryRefreshPolicy.Action.FULL -> pendingFullRefresh = true
            LibraryRefreshPolicy.Action.INCREMENTAL -> pendingInsertions += refreshPolicy.insertions
        }
        if (!incrementalScheduled) {
            incrementalScheduled = true; uiHandler.postDelayed(incrementalTick, LibraryRefreshPolicy.DEBOUNCE_MILLIS)
        }
    }
    private fun cancelIncremental() { incrementalScheduled = false; incrementalPending = false; pendingFullRefresh = false; pendingInsertions = 0; uiHandler.removeCallbacks(incrementalTick); stopWaitingForVisibility() }
    private fun incrementalRefresh() {
        if (!hasPendingRecords()) { incrementalPending = false; stopWaitingForVisibility(); return }
        if (!host.isShown || host.windowVisibility != android.view.View.VISIBLE) {
            if (hasPendingRecords()) waitForRecordsVisibility()
            return
        }
        if (!browse()) { refreshContent(preserveVisible = true); return }
        val current = CentralAccess.resolve(activity)
        if (session != (current.server to current.generation)) { refresh(); return }
        if (task.busy) { incrementalPending = true; return }
        if (pendingFullRefresh || pendingInsertions !in 1..20) { refresh(); return }
        if (projection.scopedIdentities(current.server).size + pendingInsertions > 100) { refresh(); return }
        // A busy completion can drain a burst before its newer debounce tick.
        // Retire that tick before consuming, so it cannot later reload an empty
        // batch. A subsequent mutation starts its own fresh five-second window.
        incrementalScheduled = false; uiHandler.removeCallbacks(incrementalTick)
        incrementalPending = false; stopWaitingForVisibility()
        if (pages > 0) { val saved = saveState(); anchor = saved.getString("anchor"); anchorTop = saved.getInt("anchorTop") }
        val insertions = pendingInsertions; pendingInsertions = 0
        incrementalLoad(insertions)
    }
    fun refresh() {
        sourceBar.resume()
        refreshContent(preserveVisible = scopedList())
    }
    private fun refreshContent(preserveVisible: Boolean = false) {
        val current = CentralAccess.resolve(activity)
        val identity = current.server to current.generation
        val changed = session != identity || authorized && current.client == null
        val keep = preserveVisible && !changed && displayedFilter == filter()
        if (!keep) {
            if (changed) {
                renderedRows.clear()
                projection.clear()
                sourceView.invalidate()
                searchView.clear()
                phoneFeed.clear()
                rows.removeAllViews()
            }
            if (!preserveVisible) finishRefresh()
        }
        session = identity
        authorized = current.client != null
        displayedFilter = filter()
        revisionPending = false
        cancelIncremental()
        searchTick?.let(uiHandler::removeCallbacks); searchTick = null
        if (phoneRecent()) {
            searchView.clear()
            status.visibility = View.GONE; retrySearch.visibility = View.GONE; rows.visibility = View.GONE; more.visibility = View.GONE
            phoneFeed.visibility = View.VISIBLE
            if (!keep) phoneFeed.clear()
            phoneFeed.refresh(::finishRefresh)
            return
        }
        phoneFeed.pause()
        phoneFeed.visibility = View.GONE
        rows.visibility = View.VISIBLE
        if (scopedList()) {
            val selectedLocation = when (selectedSource) {
                LibrarySourceFilter.All -> location
                LibrarySourceFilter.Phone -> "local"
                else -> "central"
            }
            searchView.reset(query, category, day, selectedLocation, selectedSource, preserveVisible = keep)
            return
        }
        searchView.clear()
        retrySearch.visibility = View.GONE
        LocalStatusProducer.get(activity).state.value.let { refreshPolicy.baseline(it.revision.records, it.active?.records?.takeIf { _ -> it.error == null }) }
        if (task.busy && keep) {
            refreshPending = true
            return
        }
        if (pages > 0) {
            val saved = saveState(); anchor = saved.getString("anchor"); anchorTop = saved.getInt("anchorTop"); restorePages = pages
        }
        deniedOrigin = null
        stamp++; readState.begin()
        replaceOnSuccess = keep && (pages > 0 || rows.childCount > 0)
        if (!replaceOnSuccess) { projection.clear(); files = emptyList() }
        localCursor = null; remoteCursor = null; remoteBoundary = null
        localMore = true; remoteMore = true; pages = 0; before = Instant.now().plusSeconds(1).toString()
        sourceView.refresh(source, day, preserveVisible = keep); render()
        if (task.busy) refreshPending = true else load()
    }
    private data class Loaded(val local: JSONObject?, val central: Result<JSONObject>?, val files: List<JSONObject>, val needsFullRefresh: Boolean = false)
    private data class AppendRead(val insertions: Int, val priorLocal: Set<Pair<String, String>>)
    private fun remotePosition(items: JSONArray) = if (items.length() == 0) null else items.getJSONObject(items.length() - 1).let { LibraryRefreshPolicy.Position(it.getString("capturedAt"), it.getString("id")) }
    private fun load() {
        if (task.busy || !browse()) return
        val selection = CentralAccess.resolve(activity)
        val identity = selection.server to selection.generation
        if (session != identity || authorized && selection.client == null) { refreshContent(); return }
        val generation = stamp; val readEpoch = readState.epoch
        val filter = source; val selectedDay = day; val bound = before
        val after = selectedDay.takeIf(String::isNotBlank)?.let { LocalDate.parse(it).atStartOfDay(ZoneId.systemDefault()).toInstant().toString() } ?: "1970-01-01T00:00:00Z"
        val until = selectedDay.takeIf(String::isNotBlank)?.let { LocalDate.parse(it).plusDays(1).atStartOfDay(ZoneId.systemDefault()).toInstant().toString() } ?: bound
        val nextLocal = localCursor; val nextRemote = remoteCursor
        val readLocal = localMore; val readRemote = remoteMore
        val previousFiles = files
        val firstPage = pages == 0
        val priorCandidates = if (replaceOnSuccess) emptyList() else projection.candidates(selection.server)
        // An empty first page waits as a skeleton; render() replaces it on every outcome.
        val placeholder = if (firstPage && query.isBlank() && rows.childCount == 0) MoteComponents.skeleton(activity, MoteI18n.text("正在读取…")).also(rows::addView) else null
        more.isEnabled = false
        task.start(MoteI18n.text("正在读取…"), if (placeholder == null) MoteComponents.progress(status) else { _: String -> }, {
            requestPage(selection, identity, generation, readEpoch, filter, after, until, nextLocal, nextRemote, readLocal, readRemote, priorCandidates)
        }) { result ->
            if (!browse()) return@start
            val current = CentralAccess.resolve(activity)
            if (generation == stamp && selection.client != null && current.client == null) {
                discardStaleSearchAccess(current)
            } else if (generation == stamp && identity == (current.server to current.generation)) {
                result.onSuccess { loaded ->
                    val central = loaded.central
                    // Commit a replacement only after the new first page is available.
                    if (replaceOnSuccess && (central?.isFailure != true || selection.client == null)) projection.clear()
                    replaceOnSuccess = false
                    files = loaded.files
                    applyLocal(loaded.local)
                    readState.localSettled(readEpoch, LibraryReadState.Stream.CAPTURES)
                    if (central == null) readState.centralSkipped(readEpoch, LibraryReadState.Stream.CAPTURES)
                    central?.onSuccess { page ->
                        if (deniedOrigin == selection.server) return@onSuccess
                        readState.centralReadable(readEpoch, LibraryReadState.Stream.CAPTURES)
                        val items = page.getJSONArray("items")
                        repeat(items.length()) { projection.central(items.getJSONObject(it), selection.server) }
                        val matches = page.getJSONArray("matches")
                        repeat(matches.length()) { val match = matches.getJSONObject(it); projection.availability(selection.server, match.getString("deviceId"), match.getString("id"), match.getString("state") == "readable", match.optInt("observationCount"), match.optString("libraryVersion")) }
                        remoteCursor = page.optString("nextCursor").takeUnless { it.isBlank() || it == "null" }; remoteMore = remoteCursor != null
                        remoteBoundary = if (remoteMore) refreshPolicy.extendCentralCoverage(remoteBoundary, remotePosition(items)) else null
                    }?.onFailure {
                        readState.centralFailed(readEpoch, LibraryReadState.Stream.CAPTURES,
                            LibraryReadState.centralFailure(it, CentralAccess.resolve(activity).client == null))
                        if (LibraryReadState.withdrawn(it)) {
                            deniedOrigin = selection.server; sourceView.clearRemote()
                            projection.clearCentral(selection.server); remoteCursor = null
                        } else if (it is java.io.IOException) {
                            projection.clearCentral(selection.server)
                            remoteCursor = null
                        }
                        if (it is CentralFailure && it.status == 409 && nextRemote != null) { refreshPending = true; pages = 0; restorePages = 1 }
                        remoteMore = false
                    }
                    if (filter in setOf("file", "source", "material")) remoteMore = false
                    pages++; render()
                    if (pages < restorePages && (localMore || remoteMore)) load() else restoreAnchor()
                }.onFailure {
                    readState.localFailed(readEpoch, LibraryReadState.Stream.CAPTURES, MoteI18n.text("资料暂不可读取，稍后重试"))
                    status.text = MoteI18n.text("资料暂不可读取，稍后重试"); more.isEnabled = true; render()
                }
            } else if (identity != (current.server to current.generation)) {
                projection.clear(); files = emptyList(); refreshPending = true
            }
            if (refreshPending) { refreshPending = false; incrementalPending = false; refreshContent(preserveVisible = true) }
            else if (incrementalPending) { incrementalPending = false; incrementalRefresh() }
            checkCompletion()
        }
    }
    /** A proven insert burst merges a fresh local page and a Central prefix that covers the retained range. */
    private fun incrementalLoad(insertions: Int) {
        if (task.busy) return
        val selection = CentralAccess.resolve(activity)
        val identity = selection.server to selection.generation
        if (session != identity || authorized && selection.client == null) { refresh(); return }
        val generation = stamp; val readEpoch = readState.epoch
        val filter = source; val selectedDay = day
        val after = selectedDay.takeIf(String::isNotBlank)?.let { LocalDate.parse(it).atStartOfDay(ZoneId.systemDefault()).toInstant().toString() } ?: "1970-01-01T00:00:00Z"
        val until = selectedDay.takeIf(String::isNotBlank)?.let { LocalDate.parse(it).plusDays(1).atStartOfDay(ZoneId.systemDefault()).toInstant().toString() } ?: Instant.now().plusSeconds(1).toString()
        val priorCandidates = projection.candidates(selection.server)
        val priorLocal = projection.localIdentities()
        val priorRemote = projection.remoteVersions(selection.server)
        val boundary = remoteBoundary; val hadMore = remoteMore
        more.isEnabled = false
        task.start(MoteI18n.text("正在读取…"), MoteComponents.progress(status), {
            requestPage(selection, identity, generation, readEpoch, filter, after, until, null, null, readLocal = true, readRemote = true, priorCandidates, AppendRead(insertions, priorLocal))
        }) { result ->
            if (!browse()) return@start
            val current = CentralAccess.resolve(activity)
            if (generation == stamp && selection.client != null && current.client == null) {
                discardStaleSearchAccess(current)
            } else if (generation == stamp && identity == (current.server to current.generation)) {
                result.onSuccess { loaded ->
                    if (loaded.needsFullRefresh) { refreshPending = true; return@onSuccess }
                    val remotePage = loaded.central?.getOrNull()
                    if (remotePage != null) {
                        val remoteItems = remotePage.getJSONArray("items")
                        val hasMore = remotePage.optString("nextCursor").let { it.isNotBlank() && it != "null" }
                        if (!refreshPolicy.centralRangeCovers(boundary, hadMore, remotePosition(remoteItems), hasMore)) { refreshPending = true; return@onSuccess }
                        val supplied = (0 until remoteItems.length()).map { remoteItems.getJSONObject(it) }.associateBy { it.getString("deviceId") to it.getString("id") }
                        val matches = remotePage.getJSONArray("matches")
                        val observations = (0 until matches.length()).map { matches.getJSONObject(it) }.associateBy { it.getString("deviceId") to it.getString("id") }
                        if (priorRemote.any { (id, version) ->
                            val observed = observations[id]
                            observed == null || observed.getString("state") == "readable" && id !in supplied && (version.isNullOrBlank() || observed.optString("libraryVersion") != version)
                        }) { refreshPending = true; return@onSuccess }
                    }
                    applyLocal(loaded.local, updateCursor = false)
                    val central = loaded.central
                    if (central == null) readState.centralSkipped(readEpoch, LibraryReadState.Stream.CAPTURES)
                    central?.onSuccess { page ->
                        if (deniedOrigin == selection.server) return@onSuccess
                        readState.centralReadable(readEpoch, LibraryReadState.Stream.CAPTURES)
                        val items = page.getJSONArray("items")
                        repeat(items.length()) { projection.central(items.getJSONObject(it), selection.server) }
                        val matches = page.getJSONArray("matches")
                        repeat(matches.length()) { val match = matches.getJSONObject(it); projection.availability(selection.server, match.getString("deviceId"), match.getString("id"), match.getString("state") == "readable", match.optInt("observationCount"), match.optString("libraryVersion")) }
                        if (page.optString("nextCursor").let { it.isBlank() || it == "null" }) { remoteCursor = null; remoteBoundary = null; remoteMore = false }
                        else remoteBoundary = refreshPolicy.extendCentralCoverage(remoteBoundary, remotePosition(items))
                    }?.onFailure {
                        // A previous successful read cannot claim current Central
                        // availability after this read failed. Keep local originals
                        // and the cursors so a later append can revalidate the range.
                        readState.centralFailed(readEpoch, LibraryReadState.Stream.CAPTURES,
                            LibraryReadState.centralFailure(it, CentralAccess.resolve(activity).client == null))
                        projection.clearCentral(selection.server)
                        if (LibraryReadState.withdrawn(it)) {
                            deniedOrigin = selection.server; sourceView.clearRemote()
                            remoteCursor = null; remoteMore = false
                        }
                        if (it is CentralFailure && it.status == 409) { refreshPending = true; pages = 0; restorePages = 1 }
                    }
                    render(); restoreAnchor()
                }.onFailure {
                    readState.localFailed(readEpoch, LibraryReadState.Stream.CAPTURES, MoteI18n.text("资料暂不可读取，稍后重试"))
                    status.text = MoteI18n.text("资料暂不可读取，稍后重试"); more.isEnabled = localMore || remoteMore; render()
                }
            } else if (identity != (current.server to current.generation)) {
                projection.clear(); files = emptyList(); refreshPending = true
            }
            if (refreshPending) { refreshPending = false; incrementalPending = false; refreshContent(preserveVisible = true) }
            else if (incrementalPending) { incrementalPending = false; incrementalRefresh() }
            checkCompletion()
        }
    }
    private fun requestPage(selection: CentralAccess.Selection, identity: Pair<String, Long>, generation: Int, readEpoch: Int, filter: String, after: String, until: String, nextLocal: String?, nextRemote: String?, readLocal: Boolean, readRemote: Boolean, priorCandidates: List<LibraryCaptureProjection.Identity>, append: AppendRead? = null): Loaded {
        val context = activity.applicationContext
        val local = if (readLocal && filter !in setOf("file", "source", "material")) context.withNativeNotePreviews(context.queue().capturePage(after, until, nextLocal, source = filter, libraryBindings = true, libraryVersion = context::captureLibraryVersion)) else null
        val localFiles = emptyList<JSONObject>()
        if (append != null) {
            val items = local?.getJSONArray("items")
            val deviceId = Settings(context).deviceId
            val added = if (items == null) 0 else (0 until items.length()).map { items.getJSONObject(it) }
                .count { (it.optString("deviceId").ifBlank { deviceId } to it.getString("id")) !in append.priorLocal }
            if (!refreshPolicy.firstPageCovers(append.insertions, added)) return Loaded(local, null, localFiles, needsFullRefresh = true)
        }
        // Local originals remain usable while an offline Central request waits.
        activity.runOnUiThread {
            val current = CentralAccess.resolve(activity)
            if (generation == stamp && identity == (current.server to current.generation)) {
                if (append == null) {
                    if (replaceOnSuccess) return@runOnUiThread
                    files = localFiles
                    applyLocal(local); readState.localSettled(readEpoch, LibraryReadState.Stream.CAPTURES); render()
                    MoteComponents.reading(status, MoteI18n.text("正在读取…"), prefix = status.text.toString() + "\n")
                } else {
                    applyLocal(local, updateCursor = false); readState.localSettled(readEpoch, LibraryReadState.Stream.CAPTURES); render(); restoreAnchor(keep = true)
                }
            }
        }
        val candidates = JSONArray()
        priorCandidates.forEach { candidates.put(JSONObject().put("deviceId", it.deviceId).put("id", it.id)) }
        local?.let { page -> val bindings = page.getJSONObject("bindings"); val items = page.getJSONArray("items")
            repeat(items.length()) { index -> val item = items.getJSONObject(index)
                if (bindings.optString(item.getString("id")) == selection.server && selection.server.isNotBlank() && candidates.length() < 100)
                    candidates.put(JSONObject().put("deviceId", item.optString("deviceId").ifBlank { Settings(context).deviceId }).put("id", item.getString("id")))
            }
        }
        val central = if (readRemote && generation == stamp && filter !in setOf("file", "source", "material")) runCatching {
            val api = selection.client ?: error(MoteI18n.text("先登录中央，各页面会共用这次登录"))
            // The owner-scope check is per connection generation; device-view still authorizes each response.
            if (verifiedConnection != identity) {
                if (api.get("/api/connections/self").getJSONObject("credential").getString("scope") != "owner") throw CentralFailure(403, "connection_scope_denied")
                verifiedConnection = identity
            }
            // A bounded fresh prefix must cover the retained remote cursor range;
            // overlap alone cannot account for cross-device backfills into deep pages.
            val body = JSONObject().put("after", after).put("before", until).put("limit", if (append == null) 20 else 60).put("candidates", candidates)
            if (filter.isNotBlank()) body.put("source", filter)
            nextRemote?.let { body.put("cursor", it) }
            api.post("/api/library/device-view", body)
        } else null
        return Loaded(local, central, localFiles)
    }
    private fun applyLocal(page: JSONObject?, updateCursor: Boolean = true) {
        page?.let {
            val bindings = it.getJSONObject("bindings"); val versions = it.getJSONObject("versions"); val items = it.getJSONArray("items")
            repeat(items.length()) { index -> val item = items.getJSONObject(index); item.put("libraryVersion", versions.getString(item.getString("id"))); projection.local(item, bindings.optString(item.getString("id")), Settings(activity).deviceId) }
            if (updateCursor) { localCursor = it.optString("nextCursor").takeUnless { value -> value.isBlank() || value == "null" }; localMore = localCursor != null }
        } ?: run { if (updateCursor) localMore = false }
    }
    private fun render() {
        if (phoneRecent()) return
        if (scopedList()) { renderSearch(); return }
        rows.removeAllViews()
        val (visible, originals) = sourceView.project(projection, location) { item ->
            LibraryBrowseRules.matches(item, category) && LibraryBrowseRules.matchesText(item, query)
        }
        renderedRows.keys.retainAll(visible.map { it.identity }.toSet())
        data class Entry(val at: String, val capture: LibraryCaptureProjection.Row? = null, val original: LibrarySourceProjection.Row? = null)
        val entries = (visible.map { Entry(it.sortAt, capture = it) } + originals.map { Entry(it.item.getString("sortAt"), original = it) }).sortedByDescending { Instant.parse(it.at) }
        var lastDay: LocalDate? = null
        var group: LinearLayout? = null
        entries.forEach { entry ->
            val currentDay = LibraryBrowseRules.day(entry.at, ZoneId.systemDefault())
            if (lastDay != currentDay) {
                val today = LocalDate.now()
                val caption = when (currentDay) {
                    today -> MoteI18n.text("今天")
                    today.minusDays(1) -> MoteI18n.text("昨天")
                    else -> java.time.format.DateTimeFormatter.ofLocalizedDate(java.time.format.FormatStyle.MEDIUM).withLocale(activity.resources.configuration.locales[0]).format(currentDay)
                }
                rows.addView(TextView(activity).apply { text = caption; MoteUi.type(this, NativeFontRole.SUPPORT, medium = true); MoteUi.textColor(this, NativeColorRole.MUTED); setPadding(activity.moteDp(14), activity.moteDp(12), 0, activity.moteDp(10)) })
                group = MoteComponents.group(activity).also { rows.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(12) }) }
                lastDay = currentDay
            } else group?.addView(MoteComponents.divider(activity))
            val parent = requireNotNull(group)
            if (entry.original != null) { sourceView.renderItem(parent, entry.original); return@forEach }
            renderCapture(parent, requireNotNull(entry.capture), cache = true)
        }
        val message = readState.status()
        status.text = message; status.visibility = if (message.isBlank()) View.GONE else View.VISIBLE
        val visibleMore = LibraryPaginationRules.hasMoreForLocation(
            location, localMore, remoteMore, sourceView.localMorePages, sourceView.remoteMorePages,
        )
        val loadingInitial = pages == 0 && (task.busy || sourceView.isLoading)
        if (entries.isEmpty()) {
            val filtered = category != "all" || day.isNotBlank() || source.isNotBlank()
            val localHasMore = localMore || sourceView.localMorePages
            readState.emptyText(location, filtered, localHasMore, visibleMore)?.let { empty ->
                if (readState.waitingForCentral(location, filtered)) {
                    rows.addView(MoteComponents.skeleton(activity, empty))
                } else {
                    rows.addView(emptyCard(empty, filtered || location.isNotBlank()))
                }
            }
        }
        more.visibility = if (LibraryPaginationRules.showLoadMore(entries.size, loadingInitial, visibleMore)) View.VISIBLE else View.GONE
        more.isEnabled = !task.busy && !sourceView.isLoading
    }
    private fun emptyCard(message: String, canResetFilter: Boolean): View = MoteComponents.group(activity).apply {
        tag = "library-empty-state"
        val inner = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER_HORIZONTAL
            setPadding(activity.moteDp(16), activity.moteDp(24), activity.moteDp(16), activity.moteDp(24))
        }
        inner.addView(TextView(activity).apply {
            text = message
            gravity = android.view.Gravity.CENTER
            MoteUi.type(this, NativeFontRole.BODY)
            MoteUi.textColor(this, NativeColorRole.MUTED)
        }, LinearLayout.LayoutParams(-1, -2))
        if (canResetFilter) {
            inner.addView(MoteComponents.smallButton(activity, "清除筛选") {
                category = "all"; source = ""; day = ""; location = ""
                resetFilter()
            }.apply { tag = "library-clear-filters" }, LinearLayout.LayoutParams(-2, -2).apply { topMargin = activity.moteDp(10) })
        }
        addView(inner, LinearLayout.LayoutParams(-1, -2))
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = activity.moteDp(12) }
    }
    private fun renderCapture(parent: LinearLayout, row: LibraryCaptureProjection.Row, cache: Boolean) {
        val label = when {
            row.local == null -> MoteI18n.text("中央可读")
            row.remote == LibraryCaptureProjection.Remote.OTHER_VERSION -> MoteI18n.text("本机可读 · 中央另有版本")
            row.remote == LibraryCaptureProjection.Remote.READABLE -> MoteI18n.text("本机与中央可读")
            row.remote == LibraryCaptureProjection.Remote.UNAVAILABLE -> MoteI18n.text("本机可读 · 中央暂无此记录")
            else -> MoteI18n.text("本机可读 · 中央状态未知")
        }
        val signature = SourceRules.canonical(row.item) + ":" + row.central?.let(SourceRules::canonical) + ":" + label
        if (cache) renderedRows[row.identity]?.takeIf { it.first == signature }?.let { cached -> (cached.second.parent as? android.view.ViewGroup)?.removeView(cached.second); parent.addView(cached.second); return }
        capture(parent, row.item, row.remoteOnly, label, row.identity.scope)
        val card = parent.getChildAt(parent.childCount - 1)
        if (cache) renderedRows[row.identity] = signature to card
        card.transitionName = JSONArray(listOf(row.identity.scope, row.identity.deviceId, row.identity.id)).toString()
        if (row.remote == LibraryCaptureProjection.Remote.OTHER_VERSION) {
            // A same-ID older/newer observation is not the local version.
            val centralVersion = row.central
            if (centralVersion != null) (card as? LinearLayout)?.addView(Button(activity).apply {
                text = MoteI18n.text("查看中央版本")
                setOnClickListener { activity.startActivity(android.content.Intent(activity, CaptureRecordsActivity::class.java)
                    .putExtra("recordId", row.identity.id).putExtra("recordRemote", true).putExtra("recordOrigin", row.identity.scope)
                    .putExtra("recordDeviceId", row.identity.deviceId).putExtra("recordObservationCount", dev.mote.collector.plugins.NativeLibraryPlugin.observations(centralVersion)).putExtra("recordVersion", dev.mote.collector.plugins.NativeLibraryPlugin.version(centralVersion))
                    .putExtra("recordSource", centralVersion.optString("source"))) }
            })
        }
    }
    private fun renderSearch() {
        rows.removeAllViews()
        val notice = searchView.notice()
        status.text = notice.orEmpty(); status.visibility = if (notice != null) View.VISIBLE else View.GONE
        retrySearch.visibility = if (notice != null && !searchView.loading) View.VISIBLE else View.GONE
        val results = searchView.results()
        val empty = !searchView.loading && !searchView.hasMore && notice == null
        if (selectedSource == LibrarySourceFilter.Phone) {
            val phone = results.captures.map { LibraryPhoneFeed.original(it.item, remote = false, saved = true) }
            phoneFeed.visibility = View.VISIBLE
            phoneFeed.show(phone, showEmpty = empty)
            if (phone.isEmpty() && searchView.loading) showSearchLoading()
            more.visibility = if (LibraryPaginationRules.showLoadMore(phone.size, searchView.loading, searchView.hasMore)) View.VISIBLE else View.GONE
            more.isEnabled = !searchView.loading
            return
        }
        data class Entry(val at: String, val capture: LibraryCaptureProjection.Row? = null, val original: LibrarySearchView.Original? = null)
        val entries = (results.captures.map { Entry(it.item.getString("capturedAt"), capture = it) } +
            results.originals.map { Entry(it.item.getString("sortAt"), original = it) }).sortedByDescending { Instant.parse(it.at) }
        var lastDay: LocalDate? = null
        var group: LinearLayout? = null
        val sourceKeys = LibrarySourceProjection()
        entries.forEach { entry ->
            val date = LibraryBrowseRules.day(entry.at, ZoneId.systemDefault())
            if (date != lastDay) {
                val today = LocalDate.now()
                val label = when (date) { today -> MoteI18n.text("今天"); today.minusDays(1) -> MoteI18n.text("昨天"); else -> java.time.format.DateTimeFormatter.ofLocalizedDate(java.time.format.FormatStyle.MEDIUM).withLocale(activity.resources.configuration.locales[0]).format(date) }
                rows.addView(TextView(activity).apply { text = label; MoteUi.type(this, NativeFontRole.SUPPORT, medium = true); MoteUi.textColor(this, NativeColorRole.MUTED); setPadding(activity.moteDp(14), activity.moteDp(12), 0, activity.moteDp(10)) })
                group = MoteComponents.group(activity).also { rows.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.moteDp(12) }) }
                lastDay = date
            } else group?.addView(MoteComponents.divider(activity))
            val parent = requireNotNull(group)
            entry.capture?.let { renderCapture(parent, it, cache = false) }
            entry.original?.let { hit ->
                val key = sourceKeys.key(hit.scope, hit.item)
                sourceView.renderItem(parent, if (hit.remote) LibrarySourceProjection.Row(key, central = hit.item) else LibrarySourceProjection.Row(key, local = hit.item))
            }
        }
        if (entries.isEmpty() && searchView.loading) showSearchLoading()
        else if (entries.isEmpty() && empty) rows.addView(emptyCard(MoteI18n.text("暂无记录"), category != "all" || day.isNotBlank()))
        more.visibility = if (LibraryPaginationRules.showLoadMore(entries.size, searchView.loading, searchView.hasMore)) View.VISIBLE else View.GONE
        more.isEnabled = !searchView.loading
    }
    private fun showSearchLoading() {
        rows.visibility = View.VISIBLE
        rows.removeAllViews()
        rows.addView(MoteComponents.skeleton(activity, MoteI18n.text("正在读取…")))
    }
    private fun restoreAnchor(keep: Boolean = false) {
        restorePages = 1
        anchor?.let { value -> rows.post {
            descendants(rows).firstOrNull { it.transitionName == value }?.let { row ->
                var parent = rows.parent
                while (parent is android.view.View && parent !is ScrollView) parent = parent.parent
                (parent as? ScrollView)?.let { scroll -> val position = IntArray(2); row.getLocationInWindow(position); scroll.scrollBy(0, position[1] - anchorTop) }
            }
        } }
        if (!keep) anchor = null
    }
    fun close() {
        stopObservingConnection()
        uiHandler.removeCallbacks(checkConnection)
        pause(); cancelIncremental(); stamp++; task.close(); sourceView.close(); searchView.close(); phoneFeed.close(); sourceBar.close()
    }
}
