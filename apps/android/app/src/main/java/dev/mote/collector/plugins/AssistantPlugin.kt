package dev.mote.collector.plugins

import android.app.Activity
import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.Editable
import android.text.InputFilter
import android.text.TextUtils
import android.text.TextWatcher
import android.text.format.DateFormat
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.TextView
import dev.mote.collector.AdvancedWebTarget
import dev.mote.collector.AssistantCard
import dev.mote.collector.AssistantFeedViewModel
import dev.mote.collector.AssistantHttpBindings
import dev.mote.collector.AssistantJson
import dev.mote.collector.AssistantOpen
import dev.mote.collector.AssistantPresentation
import dev.mote.collector.AssistantProof
import dev.mote.collector.AssistantRoutine
import dev.mote.collector.AssistantScope
import dev.mote.collector.AssistantTaskView
import dev.mote.collector.CalendarActionsActivity
import dev.mote.collector.CalendarNeeds
import dev.mote.collector.CentralAccess
import dev.mote.collector.CentralAssistant
import dev.mote.collector.CentralContent
import dev.mote.collector.CentralDraftWrites
import dev.mote.collector.CentralFailure
import dev.mote.collector.CentralScreens
import dev.mote.collector.LibraryBrowseUi
import dev.mote.collector.MemoryDetailPanel
import dev.mote.collector.MoteApplication
import dev.mote.collector.MoteDialogBuilder
import dev.mote.collector.MoteI18n
import dev.mote.collector.MoteTheme
import dev.mote.collector.MoteUi
import dev.mote.collector.NativeColorRole
import dev.mote.collector.NativeFontRole
import dev.mote.collector.NativePresentationStyles
import dev.mote.collector.NativeRadiusRole
import dev.mote.collector.UiTask
import dev.mote.collector.moteDp
import dev.mote.collector.mountWorkbench
import dev.mote.collector.mountAssistant
import dev.mote.collector.openAssistantQuestion
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import org.json.JSONObject
import java.io.IOException
import java.lang.ref.WeakReference
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZonedDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.WeakHashMap
import java.util.concurrent.ConcurrentHashMap

/** Build-native position for the assistant domain. The package owns the
 * feed, matters and workbench routes; opening one mounts its Central screen into the
 * host slot. Registering the provider never starts work or performs a command. */
internal object AssistantPlugin {
    const val CAPABILITY = "mote.assistant"
    const val API_VERSION = "1"
    const val INSTANCE_ID = "dev.mote.assistant"
    const val WORKBENCH_ROUTE = "assistant.workbench"
    const val FEED_ROUTE = "assistant.feed"
    const val IDEAS_ROUTE = "assistant.ideas"
    const val GOALS_ROUTE = "assistant.goals"
    const val MATTERS_ROUTE = "assistant.matters"
    val PAGE_ROUTES = setOf(FEED_ROUTE, IDEAS_ROUTE, MATTERS_ROUTE, WORKBENCH_ROUTE, GOALS_ROUTE)
    private const val PACKAGE_ID = "dev.mote.assistant"
    private const val INSTALLATION_ID = "build-native"

    private val owners = ConcurrentHashMap<String, AssistantOwner>()
    private val screens = WeakHashMap<Activity, WeakReference<CentralScreens>>()

    fun register(registry: NativePluginRegistry, buildId: String) {
        registry.register(NativePluginProvider(CAPABILITY, API_VERSION, buildId = buildId))
    }

    fun requirement() = NativeRequirement(CAPABILITY, API_VERSION)

    /** The central page binds its current screen so the route factory can
     * mount the exact owner view without a second navigation tree. */
    internal fun bind(activity: Activity, screen: CentralScreens) {
        synchronized(screens) { screens[activity] = WeakReference(screen) }
    }

    internal fun screen(activity: Activity): CentralScreens? = synchronized(screens) { screens[activity]?.get() }

    /** Open the assistant scope before resolving a cold-start view link. This
     * declares the page route; it does not read data or run a command. */
    internal fun ensure(context: Context) {
        runCatching { owner(context) }
    }

    internal fun observeAccess(context: Context, access: CentralAccess.Selection?) {
        owners[context.applicationContext.noBackupFilesDir.absolutePath]?.observeAccess(access)
    }

    internal fun owner(context: Context): AssistantOwner {
        val app = context.applicationContext
        val key = app.noBackupFilesDir.absolutePath
        owners[key]?.takeIf { it.active }?.let { return it }
        return synchronized(owners) {
            owners[key]?.takeIf { it.active } ?: open(app).also { owners[key] = it }
        }
    }

    private fun open(app: Context): AssistantOwner {
        val host = (app as? MoteApplication)?.let { runCatching { it.pluginHost }.getOrNull() }
            ?: return AssistantOwner(null)
        if (host.scope(INSTANCE_ID) != null) host.stopScope(INSTANCE_ID)
        val identity = PluginInstanceIdentity(PACKAGE_ID, INSTALLATION_ID, INSTANCE_ID)
        val scope = when (val admitted = host.createScope(
            PluginInstanceDescriptor(identity, setOf(CAPABILITY), requires = listOf(requirement())),
        )) {
            is PluginResult.Ok -> admitted.value
            is PluginResult.Failed -> return AssistantOwner(null, running = false)
        }
        return when (val started = host.startPlugin(scope) { session -> AssistantOwner(session) }) {
            is PluginResult.Ok -> started.value
            is PluginResult.Failed -> {
                host.stopScope(INSTANCE_ID)
                AssistantOwner(null, running = false)
            }
        }
    }

    /** Test seam: the same owner on a real host scope. */
    internal fun open(host: NativeAppRuntime, scope: PluginOwnerSession): AssistantOwner {
        check(host.scope(INSTANCE_ID) === scope)
        return AssistantOwner(scope)
    }
}

/** Durable owner: the plugin scope owns the assistant routes. A stopped scope
 * withdraws the page and every declared command route. */
internal class AssistantOwner internal constructor(
    private val scope: PluginOwnerSession?,
    private val running: Boolean = true,
) {
    @Volatile private var closed = false
    private val ideaAcceptanceLock = Any()
    private var cache: AssistantSnapshots? = null

    internal fun snapshots(origin: String, generation: Long): AssistantSnapshots {
        val current = cache
        if (current != null && current.origin == origin && current.generation == generation) return current
        current?.clear()
        return AssistantSnapshots(origin, generation).also { cache = it }
    }

    internal fun observeAccess(access: CentralAccess.Selection?) {
        val current = cache ?: return
        if (access?.client == null || current.origin != access.server || current.generation != access.generation) {
            current.clear()
            cache = null
        }
    }

    init {
        if (scope != null) {
            scope.registerService(PluginServiceRegistration("assistant.workbench", "${AssistantPlugin.CAPABILITY}.workbench"))
            for (page in AssistantPlugin.PAGE_ROUTES) scope.registerRoute(page) { _, container ->
                val parent = container as? ViewGroup ?: error("assistant route needs a view container")
                val screen = when (val context = parent.context) {
                    is CentralContent -> context.assistantRouteScreen()
                    is Activity -> AssistantPlugin.screen(context) ?: error("assistant screen is not bound")
                    else -> error("assistant route needs an Activity")
                }
                when (page) {
                    AssistantPlugin.WORKBENCH_ROUTE -> screen.mountWorkbench(parent)
                    AssistantPlugin.GOALS_ROUTE -> AssistantGoalsPage(screen, parent, this)
                    AssistantPlugin.FEED_ROUTE -> AssistantFeedPage(screen, parent, this)
                    AssistantPlugin.IDEAS_ROUTE -> AssistantIdeasPage(screen, parent, ideaAcceptanceLock, this)
                    else -> screen.mountAssistant(page, parent)
                }
            }
            scope.defer { close() }
        }
    }

    internal val active get() = running && !closed && scope?.revoked != true

    internal fun close() {
        closed = true
        cache?.clear()
        cache = null
    }
}

/** Read time is never renewed by rendering, pagination or a failed refresh. */
internal class AssistantReadTime {
    val elapsed = SystemClock.elapsedRealtime()
    private val wall = System.currentTimeMillis()
    val zone = ZoneId.systemDefault()
    private val midnight = Instant.ofEpochMilli(wall).atZone(zone).toLocalDate()
        .plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
    fun remaining(): Long {
        val age = SystemClock.elapsedRealtime() - elapsed
        val now = System.currentTimeMillis()
        if (age < 0 || now < wall || zone != ZoneId.systemDefault()) return 0
        return minOf(86_400_000L - age, midnight - now)
    }
}

/** At most one typed snapshot per tab. Never retains an Activity, client or View. */
internal class AssistantSnapshots(val origin: String, val generation: Long) {
    data class Feed(val query: AssistantFeedQuery, val grouped: Boolean, val data: AssistantFeedData, val time: AssistantReadTime)
    data class Ideas(val filter: IdeasFilter, val search: String, val data: AssistantIdeasData, val calendar: List<CalendarNeedRow>, val time: AssistantReadTime)
    data class Goals(val grouping: GoalGrouping, val titles: List<String>, val time: AssistantReadTime)
    var feed: Feed? = null
        get() {
            if (field?.time?.remaining()?.let { it <= 0 } == true) field = null
            return field
        }
    var ideas: Ideas? = null
        get() {
            if (field?.time?.remaining()?.let { it <= 0 } == true) field = null
            return field
        }
    var goals: Goals? = null
        get() {
            if (field?.time?.remaining()?.let { it <= 0 } == true) field = null
            return field
        }

    // Order shared summaries on the UI thread. Each visible window still renders
    // its own result, and an abandoned read never supersedes a successful one.
    private var sequence = 0L
    private val published = mutableMapOf<String, Long>()
    fun nextOrder() = ++sequence

    fun publish(route: String, order: Long, save: () -> Unit) {
        if (order < (published[route] ?: 0L)) return
        published[route] = order
        save()
    }

    fun discard(route: String, order: Long = nextOrder()) = publish(route, order) {
        when (route) {
            AssistantPlugin.FEED_ROUTE -> feed = null
            AssistantPlugin.IDEAS_ROUTE -> ideas = null
            AssistantPlugin.GOALS_ROUTE -> goals = null
        }
    }

    // All mounted windows share the same authorization boundary, even if the
    // credential itself survives a scope denial. Listeners run on the UI thread.
    @Volatile var epoch = 0L
        private set
    private val listeners = java.util.WeakHashMap<(CentralFailure) -> Unit, Unit>()
    fun observe(listener: (CentralFailure) -> Unit) { listeners[listener] = Unit }
    fun remove(listener: (CentralFailure) -> Unit) { listeners.remove(listener) }

    fun clear(denied: CentralFailure? = null) {
        epoch++
        feed = null
        ideas = null
        goals = null
        if (denied != null) listeners.keys.toList().forEach { it(denied) }
    }
}

internal enum class FeedWindow(val wire: String, val label: String) {
    TODAY("today", "今天"), THREE_DAYS("3d", "3 天"), WEEK("week", "本周"), EARLIER("earlier", "更早"),
}

internal data class AssistantFeedQuery(
    val window: FeedWindow = FeedWindow.THREE_DAYS,
    val category: String? = null,
    val unread: Boolean = false,
    val search: String = "",
)

internal data class AssistantFeedRow(
    val id: String,
    val revision: Long,
    val kind: String,
    val title: String?,
    val summary: String?,
    val at: String?,
    val evidenceRef: String?,
    val readAt: String?,
    val subject: String? = null,
    val hasActivity: Boolean = false,
    val track: String = "main",
    val sourceApp: String? = null,
    val matterId: String? = null,
    val headline: String? = title,
    val preview: String? = summary,
) {
    val stale get() = title == null
    val discovery get() = kind == "discovery"
    val browsing get() = track == "browsing"
    val unread get() = !stale && !discovery && !browsing && readAt == null

    companion object {
        fun read(row: JSONObject, search: String = ""): AssistantFeedRow {
            val id = AssistantJson.id(row)
            val kind = AssistantJson.state(row, "kind", setOf("activity", "briefing", "artifact", "discovery"))
            if (row.getString("state") == "stale" || row.optBoolean("evidenceStale")) {
                return AssistantFeedRow(id, 0, kind, null, null, null, null, null)
            }
            val title = AssistantJson.string(row, "title")
            val subject = AssistantJson.optional(row, "subject")?.trim()?.takeIf(String::isNotEmpty)
            val heading = listOfNotNull(subject, AssistantJson.optional(row, "action"))
                .joinToString(" ").ifEmpty { title }
            val gist = AssistantJson.optional(row, "gist")
            val summary = gist ?: title.takeIf { heading != it }
                ?: AssistantJson.string(row, "body").take(120).replace('\n', ' ').replace('\r', ' ')
            val activity = row.optJSONObject("activity")
            val at = activity?.let { AssistantJson.optional(it, "at") } ?: AssistantJson.time(row, "createdAt")
            return AssistantFeedRow(
                id, if (kind == "discovery") 0 else AssistantJson.revision(row), kind, heading, summary,
                at, AssistantProof.cardEvidence(row).firstOrNull()?.ref,
                AssistantJson.nullable(row, "readAt"),
                subject = subject,
                preview = gist ?: title.takeIf { heading != it },
                hasActivity = activity != null,
                track = if (row.opt("track") == "browsing") "browsing" else "main",
                sourceApp = (row.opt("sourceApp") as? String)?.trim()?.takeIf(String::isNotEmpty),
                matterId = AssistantJson.optional(row, "matterId")?.let { AssistantJson.id(row, "matterId") },
                headline = when {
                    search.isBlank() || gist?.contains(search, ignoreCase = true) == true -> gist ?: title
                    title.contains(search, ignoreCase = true) -> title
                    subject?.contains(search, ignoreCase = true) == true -> subject + " · " + (gist ?: title)
                    else -> gist ?: title
                },
            )
        }
    }
}

internal data class AssistantFollowupStatus(
    val pendingCount: Int,
    val blockedCount: Int,
    val canRetry: Boolean,
) {
    val active get() = pendingCount > 0 || blockedCount > 0

    companion object {
        fun read(row: JSONObject): AssistantFollowupStatus = AssistantFollowupStatus(
            pendingCount = row.optInt("pendingCount", 0).coerceAtLeast(0),
            blockedCount = row.optInt("blockedCount", 0).coerceAtLeast(0),
            canRetry = row.optBoolean("canRetry", false),
        )
    }
}

internal data class AssistantActivityEntry(
    val version: String,
    val kind: String,
    val body: String,
    val at: String,
    val evidence: List<AssistantProof>,
    val evidenceStale: Boolean,
) {
    companion object {
        fun read(row: JSONObject): AssistantActivityEntry {
            val activity = row.optJSONObject("activity")
            val kind = activity?.let { AssistantJson.optional(it, "kind") } ?: "milestone"
            val at = activity?.let { AssistantJson.optional(it, "at") } ?: AssistantJson.time(row, "createdAt")
            return AssistantActivityEntry(
                version = AssistantJson.string(row, "version"),
                kind = kind,
                body = AssistantJson.string(row, "body"),
                at = at,
                evidence = AssistantProof.cardEvidence(row),
                evidenceStale = row.optBoolean("evidenceStale", false),
            )
        }
    }
}

internal data class AssistantActivityHistoryPage(
    val items: List<AssistantActivityEntry>,
    val nextCursor: String?,
)

/** The first browsing row holds the digest's position in server order.
 * Rebuild days from the whole loaded snapshot so an appended page shares it. */
internal class AssistantFeedDay(val date: LocalDate?, rows: List<AssistantFeedRow>) {
    val browsing = rows.filter { it.browsing }
    val entries = rows.filter { !it.browsing || it === browsing.firstOrNull() }
    val preview = browsing.mapNotNull { it.subject ?: it.headline }.distinct().take(3)
        .joinToString(" · ") { if (it.length > 18) it.take(18) + "…" else it }

    fun expanded(search: String, overrides: Map<LocalDate, Boolean>) =
        browsing.isNotEmpty() && (overrides[date] ?: search.isNotBlank())
}

internal data class AssistantFeedData(
    val revision: String,
    val items: List<AssistantFeedRow>,
    val nextCursor: String?,
    val categories: List<Pair<String, Int>>,
    val followupStatus: AssistantFollowupStatus? = null,
) {
    fun append(next: AssistantFeedData): AssistantFeedData {
        if (next.revision != revision) throw CentralFailure(409)
        return next.copy(items = (items + next.items).associateBy { it.id }.values.toList())
    }

    fun opened(row: AssistantFeedRow, unreadOnly: Boolean): AssistantFeedData = copy(items = items.mapNotNull {
        when {
            it.id != row.id -> it
            unreadOnly && !row.unread -> null
            else -> row
        }
    })

    fun timeline(zone: ZoneId): List<AssistantFeedDay> = items
        .groupBy { it.at?.let { at -> Instant.parse(at).atZone(zone).toLocalDate() } }
        .map { (date, group) -> AssistantFeedDay(date, group) }

    fun groupedBySubject(): List<Pair<String?, List<AssistantFeedRow>>> {
        if (items.isEmpty()) return emptyList()
        val bySubject = linkedMapOf<String?, MutableList<AssistantFeedRow>>()
        for (item in items) {
            val key = item.subject?.trim()?.takeIf(String::isNotEmpty)
            bySubject.getOrPut(key) { mutableListOf() }.add(item)
        }
        return bySubject.entries
            .map { (subject, group) -> subject to group.toList() }
            .sortedByDescending { (_, group) ->
                group.firstOrNull()?.at?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() } ?: Long.MIN_VALUE
            }
    }
}

internal class AssistantFeed(private val api: CentralAssistant) {
    fun read(query: AssistantFeedQuery, cursor: String? = null, zone: ZoneId = ZoneId.systemDefault()): AssistantFeedData {
        val path = buildString {
            append("/api/assistant-cards?scope=${api.scope.query()}&kinds=activity,briefing,artifact")
            if (!query.unread) append(",discovery")
            append("&window=${query.window.wire}&tz=${CentralScreens.encode(zone.id)}")
            if (query.unread) append("&unread=1")
            query.category?.let { append("&category=${CentralScreens.encode(it)}") }
            query.search.trim().takeIf(String::isNotEmpty)?.let { append("&q=${CentralScreens.encode(it)}") }
            cursor?.let { append("&cursor=${CentralScreens.encode(it)}") }
        }
        val page = api.client.get(path)
        return AssistantFeedData(
            AssistantJson.string(page, "revision"),
            AssistantJson.rows(page, "items") { AssistantFeedRow.read(it, query.search.trim()) },
            AssistantJson.cursor(page),
            AssistantJson.rows(page, "categories") { AssistantJson.string(it, "name") to it.getInt("count") },
            page.optJSONObject("followupStatus")?.let(AssistantFollowupStatus::read),
        )
    }

    /** The feedback response rechecks the exact revision and evidence before the row opens. */
    fun open(row: AssistantFeedRow): AssistantFeedRow {
        if (!row.unread) return row
        val current = api.feedback(row.id, row.revision, "read")
        if (current.stale || current.state == "stale") throw CentralFailure(409)
        check(current.id == row.id && current.readAt != null)
        return row.copy(readAt = current.readAt, revision = current.revision, evidenceRef = current.evidence.firstOrNull()?.ref)
    }

    fun retryBlocked() {
        api.client.post("/api/assistant/followup/retry-blocked", JSONObject())
    }

    fun activityDetail(id: String): AssistantCard = api.card(id)

    fun activityHistory(id: String, cursor: String? = null): AssistantActivityHistoryPage {
        val page = api.history(id, cursor)
        return AssistantActivityHistoryPage(
            items = AssistantJson.rows(page, "items", AssistantActivityEntry::read)
                .sortedByDescending { runCatching { java.time.Instant.parse(it.at).toEpochMilli() }.getOrDefault(0L) },
            nextCursor = AssistantJson.cursor(page),
        )
    }

    fun followActivity(cardId: String, expectedRevision: Long) {
        api.client.post(
            "/api/assistant/matter-commands",
            JSONObject()
                .put("type", "follow-activity")
                .put("cardId", cardId)
                .put("expectedRevision", expectedRevision),
        )
    }
}

internal enum class IdeaAction(val wire: String, val label: String) {
    START("start", "开始"), LATER("later", "稍后"), IGNORE("ignore", "忽略"), ANSWER("answer", "回答"),
}

internal sealed interface IdeasRow

internal data class AssistantIdeaRow(
    val id: String,
    val source: String,
    val title: String,
    val detail: String?,
    val revision: Long,
    val seq: Long,
    val actions: List<IdeaAction>,
) : IdeasRow {
    fun answer(): AdvancedWebTarget.ChatAbout {
        require(IdeaAction.ANSWER in actions)
        val kind = if (source == "owner-question") AdvancedWebTarget.ChatAbout.Kind.QUESTION else AdvancedWebTarget.ChatAbout.Kind.CARD
        return AdvancedWebTarget.ChatAbout(kind, id)
    }

    companion object {
        fun read(row: JSONObject): AssistantIdeaRow {
            val actions = row.getJSONArray("actions")
            return AssistantIdeaRow(
                AssistantJson.id(row), AssistantJson.state(row, "source", setOf("card", "owner-question")),
                AssistantJson.string(row, "title"), AssistantJson.optional(row, "detail"), AssistantJson.revision(row),
                row.getLong("seq"),
                (0 until actions.length()).map { index -> IdeaAction.entries.first { it.wire == actions.getString(index) } },
            )
        }
    }
}

internal data class StartedIdeaRow(val id: String, val title: String?, val state: String, val progress: String?) : IdeasRow {
    companion object {
        fun read(row: JSONObject): StartedIdeaRow {
            val id = AssistantJson.id(row, "taskId")
            val state = AssistantJson.string(row, "state")
            return if (state == "stale") StartedIdeaRow(id, null, state, null)
            else StartedIdeaRow(id, AssistantJson.string(row, "title"), state, AssistantJson.optional(row, "progress"))
        }
    }
}

internal data class CalendarNeedRow(val id: String, val title: String) : IdeasRow

internal enum class IdeasFilter(val label: String) { ALL("全部"), YOURS("需要你"), MINE("我来做"), STARTED("已开始") }

internal data class AssistantIdeasData(
    val revision: String,
    val watermark: Long,
    val questionWatermark: Long = 0L,
    val yours: List<AssistantIdeaRow>,
    val mine: List<AssistantIdeaRow>,
    val started: List<StartedIdeaRow>,
) {
    val pendingCount get() = yours.size + mine.size
    val canIgnoreAll get() = watermark > 0L || questionWatermark > 0L
    fun handled(row: AssistantIdeaRow) = copy(yours = yours - row, mine = mine - row)
}

internal fun AssistantIdeasData?.rows(
    filter: IdeasFilter,
    calendar: List<CalendarNeedRow>,
    query: String = "",
): List<IdeasRow> {
    val needle = query.trim().lowercase()
    fun matches(text: String?) = needle.isEmpty() || text?.lowercase()?.contains(needle) == true
    return buildList {
        if (filter == IdeasFilter.ALL || filter == IdeasFilter.YOURS) {
            addAll(calendar.filter { matches(it.title) })
            addAll(this@rows?.yours.orEmpty().filter { matches(it.title) || matches(it.detail) })
        }
        if (filter == IdeasFilter.ALL || filter == IdeasFilter.MINE) {
            addAll(this@rows?.mine.orEmpty().filter { matches(it.title) || matches(it.detail) })
        }
        if (filter == IdeasFilter.ALL || filter == IdeasFilter.STARTED) {
            addAll(this@rows?.started.orEmpty().filter { matches(it.title) })
        }
    }
}

internal class AssistantIdeas(
    private val api: CentralAssistant,
    private val start: (AssistantIdeaRow) -> Unit,
    private val now: () -> ZonedDateTime = ZonedDateTime::now,
) {
    fun read(): AssistantIdeasData {
        val view = api.client.get("/api/assistant/ideas?scope=${api.scope.query()}")
        return AssistantIdeasData(
            AssistantJson.string(view, "revision"),
            view.getLong("watermark"),
            view.optLong("questionWatermark", 0L).coerceAtLeast(0L),
            AssistantJson.rows(view, "yours", AssistantIdeaRow::read),
            AssistantJson.rows(view, "mine", AssistantIdeaRow::read),
            AssistantJson.rows(view, "started", StartedIdeaRow::read),
        )
    }

    fun calendarNeeds(): List<CalendarNeedRow> = CalendarNeeds.scan { cursor -> api.client.get("/api/actions?cursor=$cursor") }
        .map { row -> CalendarNeedRow(AssistantJson.id(row), AssistantJson.string(row.getJSONObject("event"), "title")) }

    fun handle(view: AssistantIdeasData, row: AssistantIdeaRow, action: IdeaAction): AssistantIdeasData {
        require(action in row.actions && (row in view.mine || row in view.yours))
        when (action) {
            IdeaAction.START -> start(row)
            IdeaAction.LATER, IdeaAction.IGNORE -> {
                val body = JSONObject().put("action", action.wire).put("expectedRevision", row.revision)
                if (action == IdeaAction.LATER) {
                    val tomorrow = now().plusDays(1)
                    body.put("until", tomorrow.toLocalDate().atTime(9, 0).atZone(tomorrow.zone).toInstant().toString())
                }
                val reply = api.client.post("/api/assistant-cards/${row.id}/feedback?scope=${api.scope.query()}", body)
                check(AssistantJson.id(reply) == row.id)
            }
            IdeaAction.ANSWER -> error("Answer is a chat destination")
        }
        return view.handled(row)
    }

    fun ignoreAll(view: AssistantIdeasData): AssistantIdeasData {
        require(view.canIgnoreAll)
        val payload = JSONObject()
            .put("upToSeq", view.watermark)
            .put("viewRevision", view.revision)
        if (view.questionWatermark > 0L) payload.put("upToQuestionAt", view.questionWatermark)
        val reply = api.client.post("/api/assistant/ideas/ignore-all", payload)
        val ignored = reply.getInt("ignored")
        val seen = (view.mine + view.yours).filter {
            IdeaAction.IGNORE in it.actions && (it.seq in 1..view.watermark || (it.source == "owner-question" && view.questionWatermark > 0L))
        }
        // Other clients may have acted since this snapshot. Re-read in that case.
        return if (ignored == seen.size) view.copy(mine = view.mine - seen.toSet(), yours = view.yours - seen.toSet(), watermark = 0, questionWatermark = 0)
        else view
    }
}

internal enum class AssistantTabStatus(val label: String) {
    LOADING("正在读取…"), STALE("已失效"), OFFLINE("已离线"), FAILED("读取失败"), PARTIAL("部分读取失败"),
    FEED_EMPTY("没有新动态"), IDEAS_EMPTY("没有新点子"), COMMAND_FAILED("操作失败"),
}

private fun withdrawn(error: Throwable?) = (error as? CentralFailure)?.status in setOf(401, 403, 404, 409, 410)

internal fun assistantTabStatus(empty: AssistantTabStatus, loaded: Boolean, rowCount: Int, error: Throwable? = null): AssistantTabStatus? =
    when {
        withdrawn(error) -> AssistantTabStatus.STALE
        error is IOException -> AssistantTabStatus.OFFLINE
        error != null && rowCount > 0 -> AssistantTabStatus.PARTIAL
        error != null -> AssistantTabStatus.FAILED
        !loaded -> AssistantTabStatus.LOADING
        rowCount == 0 -> empty
        else -> null
    }

private data class AssistantFilter(val id: String, val label: String, val selected: Boolean)

/** Route lifetime spans tab switches. A request, in contrast, belongs to one foreground visit. */
private abstract class AssistantRoutePage(
    protected val screen: CentralScreens,
    private val owner: AssistantOwner,
) : PluginViewContribution {
    protected val ui = screen.ui
    protected val activity = ui.hostActivity()
    protected var task = UiTask(activity)
        private set
    protected val cache = owner.snapshots(ui.server, ui.currentAccessGeneration)
    protected var routeVersion = ui.navigationRevision
    @Volatile private var disposed = false
    protected var loadedAt: AssistantReadTime? = null
        private set
    private val expiryHandler = Handler(Looper.getMainLooper())
    private val expire = Runnable {
        if (expireIfNeeded() && valid()) invalidate()
    }
    private var dirty = false
    private val revoked: (CentralFailure) -> Unit = {
        loadedAt = null
        dirty = false
        expiryHandler.removeCallbacks(expire)
        discardSnapshot(it)
    }
    private var refreshDone: (() -> Unit)? = null
    protected abstract val hasSnapshot: Boolean
    protected abstract fun reload()
    protected abstract fun discardSnapshot(denied: CentralFailure?)
    protected abstract fun showSummary()

    protected fun valid(): Boolean = ui.isRouteActive(routeVersion) && !disposed && owner.active &&
        runCatching { CentralAccess.resolve(ui) }.getOrNull()?.let {
            it.client != null && it.server == cache.origin && it.generation == cache.generation
        } == true

    init {
        cache.observe(revoked)
        ui.pruneAssistantSnapshot = {
            if (!expireIfNeeded() && loadedAt?.let { SystemClock.elapsedRealtime() - it.elapsed >= 30_000L } == true) {
                dirty = true
                showSummary()
            }
        }
        ui.assistantUpdates = { update ->
            val affected = when (routeId) {
                AssistantPlugin.FEED_ROUTE -> update.affects("assistant", "assistant-followup")
                AssistantPlugin.IDEAS_ROUTE -> update.affects("assistant", "ideas-base", "ideas-content", "ideas-started", "owner-questions")
                else -> update.affects("assistant", "actions", "memory-results")
            }
            if (affected || !update.online) invalidate()
        }
    }

    protected fun loaded(time: AssistantReadTime = AssistantReadTime()) {
        loadedAt = time
        expiryHandler.removeCallbacks(expire)
        expiryHandler.postDelayed(expire, time.remaining().coerceAtLeast(0))
    }

    protected fun expireIfNeeded(): Boolean {
        val time = loadedAt ?: return false
        if (time.remaining() > 0) return false
        loadedAt = null
        discardSnapshot(null)
        return true
    }

    protected fun invalidate() {
        dirty = true
        if (valid() && !task.busy) {
            dirty = false
            reload()
            finishIfIdle()
        }
    }

    override fun onPause() {
        if (task.busy) dirty = true
        refreshDone = null
    }

    override fun onResume() {
        // Nearby tab switches keep their warm rows. A paused application,
        // changed revision or stale offline snapshot needs a fresh read.
        expireIfNeeded()
        val last = loadedAt
        if (!hasSnapshot || dirty || last == null || !ui.eventsOnline && SystemClock.elapsedRealtime() - last.elapsed >= 30_000L) invalidate()
    }

    override fun onRefresh(onDone: () -> Unit) {
        if (!valid()) return onDone()
        refreshDone = onDone
        invalidate()
    }

    private fun finishIfIdle() {
        if (task.busy) return
        val done = refreshDone
        refreshDone = null
        done?.invoke()
    }

    // A user command can supersede a speculative read. Accepted writes are never cancelled.
    protected fun discardRead() {
        task.close()
        task = UiTask(activity)
    }

    protected fun <T> work(read: () -> T, result: (Result<T>, Long) -> Unit) {
        if (!valid() || task.busy) return
        val requestVisit = ui.readVisit()
        val epoch = cache.epoch
        val order = cache.nextOrder()
        task.start("", {}, { check(requestVisit() && valid() && cache.epoch == epoch); read() }) { outcome ->
            val failure = outcome.exceptionOrNull() as? CentralFailure
            if (epoch == cache.epoch && failure != null && failure.status in setOf(401, 403)) {
                cache.clear(failure)
                if (requestVisit() && !valid()) ui.recheckAccess()
            } else if (epoch == cache.epoch && requestVisit() && valid()) {
                // A missing item or a revision conflict invalidates that page,
                // without revoking unrelated commands in the same session.
                if (withdrawn(failure)) cache.discard(routeId, order)
                result(outcome, order)
            } else if (requestVisit() && !valid()) {
                ui.recheckAccess()
            }
            if (dirty && !task.busy && valid()) invalidate()
            finishIfIdle()
        }
    }

    override fun dispose() {
        disposed = true
        expiryHandler.removeCallbacks(expire)
        cache.remove(revoked)
        ui.pruneAssistantSnapshot = null
        ui.assistantUpdates = null
        refreshDone?.invoke()
        refreshDone = null
        task.close()
    }
}

private abstract class AssistantTabPage(
    screen: CentralScreens,
    parent: ViewGroup,
    override val routeId: String,
    owner: AssistantOwner,
) : AssistantRoutePage(screen, owner) {
    protected val api = CentralAssistant(screen.client, AssistantScope(JSONObject().put("kind", "all")), AssistantHttpBindings(screen.client))
    protected val root = LinearLayout(ui).apply {
        orientation = LinearLayout.VERTICAL
        tag = "assistant-page:$routeId"
    }
    private val filters = LinearLayout(ui)
    protected val rows = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
    private val status = LinearLayout(ui).apply {
        orientation = LinearLayout.VERTICAL
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
    }
    private var menu: PopupMenu? = null
    protected var dialog: android.app.AlertDialog? = null

    init {
        screen.clearBack()
        root.addView(HorizontalScrollView(ui).apply { isHorizontalScrollBarEnabled = false; addView(filters) })
        root.addView(status)
        root.addView(rows)
        parent.addView(root)
    }

    protected open val interactive get() = !task.busy

    protected fun watchRevisions() {
        var previous: Pair<String, Int?>? = null
        ui.assistantRevisionChanged = { revision ->
            val changed = previous != null && previous != revision
            previous = revision
            if (changed && (!ui.eventsOnline || revision.second != null)) invalidate()
        }
    }

    protected fun filters(choices: List<AssistantFilter>, select: (String, View) -> Unit) {
        filters.removeAllViews()
        for (choice in choices) filters.addView(TextView(ui).apply {
            text = choice.label
            tag = "$routeId:filter:${choice.id}"
            gravity = Gravity.CENTER
            setSingleLine()
            minimumHeight = ui.moteDp(MoteTheme.controlHeight)
            setPadding(ui.moteDp(12), 0, ui.moteDp(12), 0)
            MoteUi.type(this, NativeFontRole.ACTION)
            MoteUi.textColor(this, if (choice.selected) NativeColorRole.PRIMARY_INK else NativeColorRole.INK)
            NativePresentationStyles.bind(this, "assistant-filter") {
                val color = if (choice.selected) NativeColorRole.PRIMARY_BACKGROUND else NativeColorRole.FILL
                it.background = MoteUi.clickable(ui, color, NativeRadiusRole.PILL, false)
            }
            isSelected = choice.selected
            isFocusable = true
            setOnClickListener { if (valid() && interactive) select(choice.id, it) }
        }, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = ui.moteDp(6); bottomMargin = ui.moteDp(8) })
    }

    protected fun status(state: AssistantTabStatus?, retry: () -> Unit) {
        status.removeAllViews()
        when (state) {
            null -> Unit
            AssistantTabStatus.LOADING -> status.addView(MoteComponents.skeleton(ui, MoteI18n.text(state.label), rows = 1))
            AssistantTabStatus.FEED_EMPTY, AssistantTabStatus.IDEAS_EMPTY -> ui.text(MoteI18n.text(state.label), NativeFontRole.SUPPORT, status)
            else -> status.addView(MoteComponents.banner(ui, null, MoteI18n.text(state.label), actionLabel = MoteI18n.text("重试")) { retry() })
        }
    }

    protected fun showMenu(anchor: View, options: List<Pair<String, () -> Unit>>) {
        if (!valid() || !interactive || options.isEmpty()) return
        menu?.dismiss()
        menu = PopupMenu(anchor.context, anchor).apply {
            options.forEachIndexed { index, (label, _) -> this.menu.add(0, index, index, MoteI18n.text(label)) }
            setOnMenuItemClickListener { item ->
                if (valid() && interactive) options[item.itemId].second()
                true
            }
            show()
        }
    }

    protected fun row(
        title: String, detail: String?, icon: MoteGlyph,
        trailing: View? = null, time: String? = null, unread: Boolean? = null, onClick: (() -> Unit)? = null,
    ): LinearLayout = LinearLayout(ui).apply {
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = ui.moteDp(62)
        val inset = ui.moteDp(8)
        setPadding(0, inset, 0, inset)
        unread?.let {
            val dot = View(ui)
            NativePresentationStyles.bind(dot, "feed-read-dot") {
                it.background = MoteUi.shape(ui, NativeColorRole.ACCENT, NativeRadiusRole.PILL, false)
            }
            dot.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            dot.visibility = if (unread) View.VISIBLE else View.INVISIBLE
            dot.tag = "feed-unread"
            addView(dot, LinearLayout.LayoutParams(ui.moteDp(6), ui.moteDp(6)).apply { marginEnd = inset })
        }
        addView(MoteComponents.icon(ui, icon), LinearLayout.LayoutParams(ui.moteDp(20), ui.moteDp(20)).apply { marginEnd = ui.moteDp(12) })
        addView(LinearLayout(ui).apply {
            orientation = LinearLayout.VERTICAL
            addView(line(title, NativeFontRole.ROW, NativeColorRole.INK))
            if (time == null) {
                detail?.let { addView(line(it, NativeFontRole.META, NativeColorRole.MUTED)) }
            } else {
                addView(LinearLayout(ui).apply {
                    detail?.let {
                        addView(line(it, NativeFontRole.META, NativeColorRole.MUTED), LinearLayout.LayoutParams(-2, -2, 1f))
                    }
                    addView(line(time, NativeFontRole.META, NativeColorRole.MUTED), LinearLayout.LayoutParams(-2, -2).apply {
                        if (detail != null) marginStart = inset
                    })
                })
            }
        }, LinearLayout.LayoutParams(0, -2, 1f))
        trailing?.let { addView(it, LinearLayout.LayoutParams(-2, -2).apply { marginStart = inset }) }
        if (onClick != null) {
            NativePresentationStyles.bind(this, "assistant-row") {
                it.background = MoteUi.clickable(ui, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTAINER, false)
            }
            val label = if (unread == true) listOf(MoteI18n.text("未读"), title, detail, time) else listOf(title, detail, time)
            contentDescription = label.filterNotNull().joinToString(" · ")
            isFocusable = true
            setOnClickListener { if (valid() && interactive) onClick() }
        }
    }

    private fun line(value: String, role: NativeFontRole, color: NativeColorRole) = TextView(ui).apply {
        text = value
        MoteUi.type(this, role, medium = role == NativeFontRole.ROW)
        MoteUi.textColor(this, color)
        setSingleLine()
        ellipsize = TextUtils.TruncateAt.END
    }

    protected fun addRow(row: View) {
        rows.addView(MoteComponents.divider(ui))
        rows.addView(row, LinearLayout.LayoutParams(-1, -2))
    }

    protected fun dismissControls() {
        menu?.dismiss()
        dialog?.dismiss()
    }

    override fun dispose() {
        super.dispose()
        ui.assistantRevisionChanged = null
        ui.clearAssistantTabAction()
        dismissControls()
        (root.parent as? ViewGroup)?.removeView(root)
    }
}

private class AssistantFeedPage(screen: CentralScreens, parent: ViewGroup, owner: AssistantOwner) :
    AssistantTabPage(screen, parent, AssistantPlugin.FEED_ROUTE, owner) {
    private val feed = AssistantFeed(api)
    private var query = AssistantFeedQuery()
    private val expansion = mutableMapOf<LocalDate, Boolean>()
    private var snapshot: AssistantFeedData? = null
    private var readOnly = true
    override val hasSnapshot get() = snapshot != null && !readOnly
    private var error: Throwable? = null
    private var grouped = false
    private var initialWindow = true
    private var retryingFollowup = false
    private var activeActivityId: String? = null
    private var activityCard: AssistantCard? = null
    private var activityHistory: AssistantActivityHistoryPage? = null
    private var activityError: Throwable? = null
    private val followupBanner = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
    private val pollHandler = Handler(Looper.getMainLooper())
    private val pollTick = Runnable { if (!ui.eventsOnline && valid() && activeActivityId == null && !task.busy) refresh() }

    init {
        root.addView(followupBanner, 1)
        installListHeader()
        watchRevisions()
        cache.feed?.let {
            query = it.query
            grouped = it.grouped
            snapshot = it.data
            loaded(it.time)
            initialWindow = false
            render()
        }
        refresh()
    }

    override fun reload() { activeActivityId?.let { loadActivity(it) } ?: refresh() }

    override fun discardSnapshot(denied: CentralFailure?) {
        dismissControls()
        readOnly = true
        snapshot = null
        activityCard = null
        activityHistory = null
        retryingFollowup = false
        activityError = denied
        error = denied
        expansion.clear()
        pollHandler.removeCallbacks(pollTick)
        render()
    }

    override fun showSummary() {
        dismissControls()
        readOnly = true
        snapshot = cache.feed?.takeIf { it.query == query }?.let {
            loaded(it.time)
            it.data
        }
        activityCard = null
        activityHistory = null
        render()
    }

    private fun AssistantFeedRow.summaryRow() = copy(
        title = title?.take(160), summary = preview?.take(160), preview = null, evidenceRef = null,
        matterId = null, hasActivity = false, subject = subject?.take(160), headline = headline?.take(160),
    )

    // Keep only the first page's display fields. Search, older history, evidence
    // navigation, cursors and write controls always need a successful live read.
    private fun remember(page: AssistantFeedData, time: AssistantReadTime) {
        if (query.search.isNotBlank() || query.window == FeedWindow.EARLIER) {
            cache.feed = null
            return
        }
        val summaries = page.items.take(30).map { it.summaryRow() }
        cache.feed = AssistantSnapshots.Feed(query, grouped,
            page.copy(items = summaries, categories = page.categories.take(30), nextCursor = null, followupStatus = null), time)
    }

    private fun failedRead(failure: Throwable) {
        error = failure
        showSummary()
    }

    override fun onPause() {
        super.onPause()
        pollHandler.removeCallbacks(pollTick)
        retryingFollowup = false
    }

    override fun onResume() {
        scheduleFollowupPoll((snapshot?.followupStatus?.pendingCount ?: 0) > 0)
        super.onResume()
    }

    private fun installListHeader() {
        screen.clearBack()
        ui.assistantTabHeader(MoteI18n.text("动态"), MoteGlyph.SEARCH, "搜索动态") { search() }
    }

    private fun scheduleFollowupPoll(active: Boolean) {
        pollHandler.removeCallbacks(pollTick)
        if (!valid() || activeActivityId != null) return
        if (!ui.eventsOnline) pollHandler.postDelayed(pollTick, if (active) 5000L else 30_000L)
    }

    private fun refresh(more: Boolean = false) {
        if (!valid() || task.busy || activeActivityId != null) return
        expireIfNeeded()
        if (more && readOnly) return
        val previous = snapshot
        val cursor = if (more) previous?.nextCursor ?: return else null
        val selected = query
        val requested = AssistantReadTime()
        if (previous == null) render()
        work({
            val received = feed.read(selected, cursor, requested.zone)
            when {
                cursor == null -> received
                previous == null || previous.revision != received.revision -> feed.read(selected, zone = requested.zone)
                else -> previous.append(received)
            }
        }) { result, order ->
            if (requested.remaining() <= 0 || cursor != null && previous !== snapshot) {
                refresh()
                return@work
            }
            var fallback = false
            result.onSuccess { received ->
                error = null
                readOnly = false
                if (initialWindow && selected.window == FeedWindow.THREE_DAYS && !selected.unread &&
                    selected.category == null && selected.search.isBlank() && cursor == null
                ) {
                    initialWindow = false
                    fallback = received.items.isEmpty()
                }
                if (cursor == null || previous?.revision != received.revision) {
                    loaded(requested)
                    cache.publish(routeId, order) {
                        if (fallback) cache.feed = null else remember(received, requested)
                    }
                }
                snapshot = if (fallback) null else received
            }.onFailure(::failedRead)
            if (fallback) {
                query = query.copy(window = FeedWindow.WEEK)
                refresh()
                return@work
            }
            scheduleFollowupPoll(snapshot?.followupStatus?.pendingCount?.let { it > 0 } == true)
            if (result.isSuccess) render()
        }
    }

    private fun select(next: AssistantFeedQuery, explicitWindow: Boolean = false) {
        if (explicitWindow) initialWindow = false
        if (query == next) return
        query = next
        expansion.clear()
        cache.discard(routeId)
        snapshot = null
        error = null
        readOnly = true
        refresh()
    }

    private fun search() {
        if (!valid() || task.busy) return
        val field = MoteUi.field(EditText(activity).apply {
            setSingleLine()
            filters = arrayOf(InputFilter.LengthFilter(200))
            setText(query.search)
            hint = MoteI18n.text("搜索动态")
        })
        dialog = MoteDialogBuilder(activity).setField(field).setTitle(MoteI18n.text("搜索动态"))
            .setNegativeButton(MoteI18n.text("取消"), null)
            .setPositiveButton(MoteI18n.text("搜索")) { _, _ ->
                if (valid() && !task.busy) select(query.copy(search = field.text.toString().trim()))
            }.show()
    }

    private fun chooseWindow(anchor: View) {
        showMenu(anchor, FeedWindow.entries.map { window -> window.label to { select(query.copy(window = window), explicitWindow = true) } })
    }

    private fun retryBlocked() {
        if (!valid() || task.busy || retryingFollowup || readOnly || expireIfNeeded()) return
        retryingFollowup = true
        renderFollowupBanner()
        work({ feed.retryBlocked() }) { result, _ ->
            retryingFollowup = false
            result.onSuccess { refresh() }.onFailure(::failedRead)
        }
    }

    private fun renderFollowupBanner() {
        followupBanner.removeAllViews()
        if (activeActivityId != null || readOnly) return
        val followup = snapshot?.followupStatus ?: return
        if (!followup.active) return
        val message = if (followup.blockedCount > 0) {
            val base = MoteI18n.text("有 {0} 条近期资料暂未生成动态", followup.blockedCount)
            if (followup.pendingCount > 0) "$base · ${MoteI18n.text("另有 {0} 条正在整理", followup.pendingCount)}" else base
        } else {
            MoteI18n.text("正在整理 {0} 条近期资料…", followup.pendingCount)
        }
        val actionText = if (followup.blockedCount > 0 && followup.canRetry) {
            MoteI18n.text(if (retryingFollowup) "正在重新整理…" else "重试未生成项")
        } else null
        followupBanner.addView(MoteComponents.banner(ui, null, message, actionLabel = actionText) {
            retryBlocked()
        }.apply { tag = "feed-followup-status" })
    }

    private fun render() {
        if (activeActivityId != null) {
            renderActivityDetail()
            return
        }
        val view = snapshot
        val items = view?.items.orEmpty()
        filters(buildList {
            add(AssistantFilter("all", MoteI18n.text("全部"), query.category == null))
            for ((category, count) in view?.categories.orEmpty()) add(AssistantFilter("category:$category", "$category $count", query.category == category))
            add(AssistantFilter("unread", MoteI18n.text("未读"), query.unread))
            add(AssistantFilter("grouped", MoteI18n.text("按主题"), grouped))
            add(AssistantFilter("window", MoteI18n.text(query.window.label), false))
        }) { filter, anchor ->
            when (filter) {
                "all" -> select(query.copy(category = null))
                "unread" -> select(query.copy(unread = !query.unread))
                "grouped" -> {
                    grouped = !grouped
                    cache.feed?.takeIf { it.query == query }?.let { cache.feed = it.copy(grouped = grouped) }
                    render()
                }
                "window" -> chooseWindow(anchor)
                else -> select(query.copy(category = filter.removePrefix("category:")))
            }
        }
        renderFollowupBanner()
        status(assistantTabStatus(AssistantTabStatus.FEED_EMPTY, view != null, items.size, error)) { refresh() }
        rows.removeAllViews()
        if (grouped && view != null && items.isNotEmpty()) {
            for ((subject, groupItems) in view.groupedBySubject()) {
                addHeading(subject ?: MoteI18n.text("其他"), "feed-group:${subject ?: "other"}")
                for (item in groupItems) addFeedRow(item)
            }
        } else if (view != null) {
            val zone = ZoneId.systemDefault()
            val today = LocalDate.now(zone)
            val monthDay = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(MoteI18n.locale(), "MMMd"), MoteI18n.locale())
            val clock = DateTimeFormatter.ofPattern("HH:mm").withZone(zone)
            for (day in view.timeline(zone)) {
                day.date?.let { date ->
                    val label = when (date) {
                        today -> MoteI18n.text("今天")
                        today.minusDays(1) -> MoteI18n.text("昨天")
                        else -> date.format(monthDay)
                    }
                    addHeading(label, "feed-day:$date")
                }
                for (item in day.entries) {
                    if (item.browsing) addDigest(day, clock) else addFeedRow(item)
                }
            }
        }
        if (!readOnly && view?.nextCursor != null && error == null) {
            rows.addView(MoteComponents.button(ui, MoteI18n.text("加载更多")) { refresh(more = true) })
        }
    }

    private fun addHeading(label: String, key: String) {
        rows.addView(TextView(ui).apply {
            text = label
            tag = key
            isAccessibilityHeading = true
            MoteUi.type(this, NativeFontRole.SECTION, medium = true)
            MoteUi.textColor(this, NativeColorRole.MUTED)
            setPadding(0, ui.moteDp(12), 0, ui.moteDp(4))
        })
    }

    private fun addDigest(day: AssistantFeedDay, clock: DateTimeFormatter) {
        val date = day.date ?: return
        val expanded = day.expanded(query.search, expansion)
        val title = buildList {
            add(MoteI18n.text("手机见闻"))
            add(MoteI18n.text("{0} 条", day.browsing.size))
            if (day.browsing.any { it.matterId != null }) add(MoteI18n.text("有关联事项"))
        }.joinToString(" · ")
        val indicator = MoteComponents.icon(ui, MoteGlyph.DOWN).apply {
            rotation = if (expanded) 180f else 0f
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        addRow(row(title, day.preview, MoteGlyph.PHONE, trailing = indicator, unread = false) {
            expansion[date] = !expanded
            render()
        }.apply {
            tag = "feed-digest:$date"
            contentDescription = listOf(contentDescription, if (expanded) MoteI18n.text("收起") else MoteI18n.text("展开")).joinToString(" · ")
        })
        if (!expanded) return
        for (item in day.browsing) {
            val time = item.at?.let { clock.format(Instant.parse(it)) }
            val link = item.matterId?.let { matterLink(it) }
            val target: (() -> Unit)? = if (item.hasActivity || item.evidenceRef != null) ({ open(item) }) else null
            addRow(row(item.headline.orEmpty(), item.sourceApp, MoteGlyph.GLOBE, trailing = link, time = time, onClick = target).apply {
                tag = "feed-row:${item.id}"
                setPaddingRelative(ui.moteDp(22), paddingTop, paddingEnd, paddingBottom)
            })
        }
    }

    private fun matterLink(id: String) = MoteComponents.smallButton(ui, MoteI18n.text("查看事项")) {
        if (valid()) {
            screen.assistantWorkbench().selectMatter(id, WorkspaceTemplate.PROJECT)
            ui.navigate(AssistantPlugin.WORKBENCH_ROUTE)
        }
    }

    private fun addFeedRow(item: AssistantFeedRow) {
        val glyph = when (item.kind) {
            "discovery" -> MoteGlyph.BOLT
            "artifact" -> MoteGlyph.FILE
            else -> MoteGlyph.PULSE
        }
        val readable = !readOnly && !item.stale && (item.unread || item.discovery || item.hasActivity || item.evidenceRef != null)
        val target: (() -> Unit)? = if (readable) ({ open(item) }) else null
        addRow(row(
            item.title ?: MoteI18n.text("已失效"), item.summary, glyph, time = item.at?.let(MemoryDetailPanel::displayTime),
            unread = item.unread, onClick = target,
        ).apply {
            tag = "feed-row:${item.id}"
        })
    }

    private fun open(item: AssistantFeedRow) {
        if (readOnly || expireIfNeeded() || snapshot?.items?.contains(item) != true) return
        if (!item.unread) { openSource(item); return }
        work({ feed.open(item) }) { result, order ->
            result.onSuccess { current ->
                snapshot = snapshot?.opened(current, query.unread)
                cache.feed?.takeIf { it.query == query && it.data.revision == snapshot?.revision }?.let {
                    cache.publish(routeId, order) {
                        cache.feed = it.copy(data = it.data.opened(current.summaryRow(), query.unread))
                    }
                }
                render()
                openSource(current)
            }.onFailure(::failedRead)
        }
    }

    private fun openSource(item: AssistantFeedRow) {
        when {
            item.discovery -> ui.openInsight(item.id)
            item.hasActivity -> openActivity(item.id)
            else -> item.evidenceRef?.let { screen.openWorkEvidence(it) }
        }
    }

    private fun openActivity(id: String) {
        pollHandler.removeCallbacks(pollTick)
        activeActivityId = id
        activityCard = null
        activityHistory = null
        activityError = null
        filters(emptyList()) { _, _ -> }
        followupBanner.removeAllViews()
        ui.clearAssistantTabAction()
        ui.detailTitle(MoteI18n.text("动态详情"))
        screen.setBack { closeActivity() }
        routeVersion = ui.navigationRevision
        loadActivity(id)
    }

    private fun closeActivity() {
        activeActivityId = null
        activityCard = null
        activityHistory = null
        activityError = null
        installListHeader()
        render()
        if (!hasSnapshot) invalidate()
        else scheduleFollowupPoll(snapshot?.followupStatus?.pendingCount?.let { it > 0 } == true)
    }

    private fun loadActivity(id: String, cursor: String? = null) {
        if (!valid() || task.busy) return
        val previous = activityHistory
        activityError = null
        renderActivityDetail()
        work({
            val card = feed.activityDetail(id)
            val history = feed.activityHistory(id, cursor)
            val merged = if (cursor != null && previous != null) {
                history.copy(items = (previous.items + history.items).distinctBy { it.version })
            } else history
            card to merged
        }) { result, _ ->
            if (activeActivityId != id) return@work
            result.onSuccess { (card, history) ->
                activityCard = card
                activityHistory = history
            }.onFailure {
                activityError = it
                activityCard = null
                activityHistory = null
                failedRead(it)
            }
            renderActivityDetail()
        }
    }

    private fun followCurrentActivity(card: AssistantCard) {
        if (!valid() || task.busy || activityCard != card || activityError != null) return
        work({ feed.followActivity(card.id, card.revision) }) { result, _ ->
            result.onSuccess { loadActivity(card.id) }.onFailure {
                activityError = it
                activityCard = null
                activityHistory = null
                failedRead(it)
            }
        }
    }

    private fun renderActivityDetail() {
        val id = activeActivityId ?: return
        val card = activityCard
        val history = activityHistory
        status(when {
            activityError != null && card == null -> assistantTabStatus(AssistantTabStatus.FEED_EMPTY, false, 0, activityError)
            card == null -> AssistantTabStatus.LOADING
            else -> null
        }) { loadActivity(id) }
        rows.removeAllViews()
        if (activityError != null && card != null) {
            rows.addView(MoteComponents.banner(ui, null, activityError?.message ?: MoteI18n.text("操作失败"), actionLabel = MoteI18n.text("重试")) {
                loadActivity(id)
            })
        }
        if (card == null) return
        val header = LinearLayout(ui).apply {
            orientation = LinearLayout.VERTICAL
            tag = "feed-activity-detail:$id"
            setPadding(0, ui.moteDp(4), 0, ui.moteDp(12))
        }
        header.addView(TextView(ui).apply {
            text = card.title
            MoteUi.type(this, NativeFontRole.TITLE_MOBILE)
            MoteUi.textColor(this, NativeColorRole.INK)
        })
        val actionsBar = LinearLayout(ui).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, ui.moteDp(8), 0, 0)
        }
        if (card.matterId != null) {
            actionsBar.addView(matterLink(card.matterId).apply { tag = "feed-activity-matter" })
        } else if (card.state == "open") {
            actionsBar.addView(MoteComponents.button(ui, MoteI18n.text("跟进"), MoteUi.ButtonRole.PRIMARY) {
                followCurrentActivity(card)
            }.apply { tag = "feed-activity-follow" })
        }
        if (actionsBar.childCount > 0) header.addView(actionsBar)
        rows.addView(header)
        val entries = history?.items.orEmpty()
        for (entry in entries) {
            val block = ui.card(rows).apply {
                setPadding(ui.moteDp(14), ui.moteDp(10), ui.moteDp(14), ui.moteDp(10))
                tag = "feed-activity-entry:${entry.version}"
            }
            val kindLabel = MoteI18n.text(if (entry.kind == "detail") "补充材料" else "关键进展")
            val timeLabel = MemoryDetailPanel.displayTime(entry.at)
            ui.text("$kindLabel · $timeLabel", NativeFontRole.META, block).apply { MoteUi.textColor(this, NativeColorRole.MUTED) }
            ui.text(entry.body, NativeFontRole.BODY, block).apply { MoteUi.textColor(this, NativeColorRole.INK) }
            for (proof in entry.evidence) {
                if (proof.quote.isNotBlank()) {
                    ui.text(proof.quote, NativeFontRole.SUPPORT, block).apply {
                        MoteUi.textColor(this, NativeColorRole.MUTED)
                        maxLines = 4
                        ellipsize = TextUtils.TruncateAt.END
                    }
                }
                if (!entry.evidenceStale) {
                    val sourceName = proof.origin?.source
                    val label = if (sourceName != null) "${MoteI18n.text("查看原文")} · $sourceName" else MoteI18n.text("查看原文")
                    block.addView(MoteComponents.button(ui, label, MoteUi.ButtonRole.TEXT) {
                        if (valid()) screen.openWorkEvidence(proof.ref)
                    })
                }
            }
        }
        history?.nextCursor?.let { next ->
            rows.addView(MoteComponents.button(ui, MoteI18n.text("更多进展")) { loadActivity(id, next) })
        }
    }

    override fun dispose() {
        pollHandler.removeCallbacks(pollTick)
        super.dispose()
    }
}

private class AssistantIdeasPage(
    screen: CentralScreens, parent: ViewGroup, private val acceptanceLock: Any, owner: AssistantOwner,
) : AssistantTabPage(screen, parent, AssistantPlugin.IDEAS_ROUTE, owner) {
    private val store = screen.stateFile("assistant-feed")
    private val ideas = AssistantIdeas(api, { row -> withAcceptance { startIdea(row.id, row.revision, row.title) } })
    private var filter = IdeasFilter.ALL
    private var searchQuery = ""
    private var snapshot: AssistantIdeasData? = null
    private var readOnly = true
    override val hasSnapshot get() = snapshot != null && !readOnly
    private var calendar = emptyList<CalendarNeedRow>()
    private var calendarLive = false
    private var ideasError: Throwable? = null
    private var calendarError: Throwable? = null
    private var pendingStart: String? = null
    private var commandFailed = false
    private var reading = false
    private var commanding = false
    override val interactive get() = !commanding && (!reading || snapshot != null)
    private var taskDetail: AssistantTaskView? = null
    private val pollHandler = Handler(Looper.getMainLooper())
    private val pollTick = Runnable { if (!ui.eventsOnline && valid() && taskDetail == null && !task.busy) refresh() }

    init {
        cache.ideas?.let {
            filter = it.filter
            searchQuery = it.search
            snapshot = it.data
            calendar = it.calendar
            loaded(it.time)
            render()
        }
        val search = LibraryBrowseUi.search(ui, "搜索点子", searchQuery).apply {
            tag = "ideas-search"
            filters = arrayOf(InputFilter.LengthFilter(200))
        }
        search.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                val next = s?.toString().orEmpty()
                if (next == searchQuery) return
                searchQuery = next
                cache.ideas = cache.ideas?.copy(search = next)
                render()
            }
            override fun afterTextChanged(s: Editable?) = Unit
        })
        root.addView(search, 0, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = ui.moteDp(10) })
        ui.assistantTabHeader(MoteI18n.text("点子"), MoteGlyph.MORE, "更多") { anchor ->
            snapshot?.takeIf { !readOnly && it.canIgnoreAll }?.let { view ->
                showMenu(anchor, listOf("全部忽略" to { command(view) { ideas.ignoreAll(view) } }))
            }
        }
        watchRevisions()
        refresh(readCalendar = true)
    }

    override fun reload() { if (taskDetail == null) refresh(readCalendar = true) }

    override fun discardSnapshot(denied: CentralFailure?) {
        dismissControls()
        pollHandler.removeCallbacks(pollTick)
        readOnly = true
        reading = false
        commanding = false
        commandFailed = false
        snapshot = null
        calendar = emptyList()
        calendarLive = false
        calendarError = null
        pendingStart = null
        ideasError = denied
        if (taskDetail != null) {
            taskDetail?.close()
            taskDetail = null
            root.removeAllViews()
            root.addView(MoteComponents.banner(ui, null, MoteI18n.text("已失效"), actionLabel = MoteI18n.text("重试")) {
                if (valid()) ui.navigate(routeId, remember = false)
            })
        } else render()
    }

    private fun remember(data: AssistantIdeasData, time: AssistantReadTime) {
        val needs = calendar.take(30).map { it.copy(title = it.title.take(160)) }
        fun List<AssistantIdeaRow>.summaries(limit: Int) = take(limit).map {
            it.copy(actions = emptyList(), title = it.title.take(160), detail = it.detail?.take(160))
        }
        val yours = data.yours.summaries(30 - needs.size)
        val mine = data.mine.summaries(30 - needs.size - yours.size)
        val started = data.started.take(30 - needs.size - yours.size - mine.size).map {
            it.copy(title = it.title?.take(160), progress = null)
        }
        val summary = data.copy(watermark = 0, questionWatermark = 0, yours = yours, mine = mine, started = started)
        cache.ideas = AssistantSnapshots.Ideas(filter, searchQuery, summary, needs, time)
    }

    private fun restoreSummary() {
        dismissControls()
        readOnly = true
        calendarLive = false
        val saved = cache.ideas
        snapshot = saved?.data
        calendar = saved?.calendar.orEmpty()
        if (saved != null) loaded(saved.time)
    }

    override fun showSummary() {
        restoreSummary()
        if (taskDetail == null) render()
    }

    override fun onRefresh(onDone: () -> Unit) {
        taskDetail?.refresh(onDone) ?: super.onRefresh(onDone)
    }

    override fun onPause() {
        super.onPause()
        pollHandler.removeCallbacks(pollTick)
        taskDetail?.pause()
    }

    override fun onResume() {
        if (taskDetail != null) { taskDetail?.refresh(); return }
        if (commanding) { commanding = false; render() }
        scheduleLivePoll()
        super.onResume()
    }

    private fun scheduleLivePoll() {
        pollHandler.removeCallbacks(pollTick)
        if (ui.eventsOnline || taskDetail != null || !valid()) return
        if (ideasError is IOException || calendarError is IOException) pollHandler.postDelayed(pollTick, 30_000L)
        else if (snapshot?.started?.any { it.state in setOf("waiting", "running") } == true) {
            pollHandler.postDelayed(pollTick, 3000L)
        }
    }

    private fun <T> withAcceptance(run: AssistantFeedViewModel.() -> T): T = synchronized(acceptanceLock) {
        check(valid())
        val commands = AssistantFeedViewModel(api, { CentralDraftWrites.barrier(store::read) }, { value ->
            CentralDraftWrites.barrier { store.write(value) }
        })
        commands.run()
    }

    private fun refresh(readCalendar: Boolean = false) {
        if (!valid() || task.busy) return
        expireIfNeeded()
        val time = AssistantReadTime()
        val fetchCalendar = readCalendar || calendarError != null || cache.ideas == null
        ideasError = null
        commandFailed = false
        if (fetchCalendar) {
            calendarLive = false
            calendarError = null
        }
        reading = true
        if (snapshot == null) render()
        work({
            val remote = runCatching {
                val current = ideas.read()
                withAcceptance {
                    reconcileIdeaAcceptance()
                    Triple(current, pendingCardId, error)
                }
            }.onFailure { if (withdrawn(it)) throw it }
            val needs = if (fetchCalendar && valid()) runCatching { ideas.calendarNeeds() }
                .onFailure { if (withdrawn(it)) throw it } else null
            remote to needs
        }) { result, order ->
            reading = false
            if (time.remaining() <= 0) {
                refresh(readCalendar = true)
                return@work
            }
            // Only this page's live rows can stay clickable, never a shared summary.
            val retainedCalendarTime = loadedAt?.takeIf { !fetchCalendar && calendarLive && it.remaining() > 0 }
            result.onSuccess { (remote, needs) ->
                ideasError = remote.exceptionOrNull()
                if (needs != null) calendarError = needs.exceptionOrNull()
                remote.onSuccess { (data, pending, changed) ->
                    pendingStart = pending
                    changed?.let(ui::notice)
                    val prior = cache.ideas
                    if (retainedCalendarTime == null) calendar = needs?.getOrNull() ?: prior?.calendar.orEmpty()
                    // A live task poll cannot extend the lifetime of older calendar rows.
                    val readTime = if (calendar.isEmpty() || needs?.isSuccess == true) time
                        else retainedCalendarTime ?: prior?.time ?: time
                    loaded(readTime)
                    cache.publish(routeId, order) { remember(data, readTime) }
                    readOnly = false
                    snapshot = data
                }
            }.onFailure { ideasError = it }
            if (withdrawn(ideasError) || withdrawn(calendarError)) {
                readOnly = true
                snapshot = null
                calendar = emptyList()
                calendarLive = false
            } else {
                val freshCalendar = result.getOrNull()?.second?.getOrNull()
                if (ideasError is IOException || calendarError is IOException) restoreSummary()
                else calendarLive = freshCalendar != null || (ideasError == null && retainedCalendarTime != null)
                // A fresh calendar can stand alone without unlocking or renewing older ideas.
                if (ideasError != null && freshCalendar != null) {
                    calendar = freshCalendar
                    if (snapshot == null) loaded(time)
                }
            }
            if (taskDetail == null) render()
            scheduleLivePoll()
        }
    }

    private fun command(view: AssistantIdeasData, send: () -> AssistantIdeasData) {
        if (!valid() || readOnly || expireIfNeeded() || snapshot !== view || commanding) return
        if (reading) { discardRead(); reading = false }
        commanding = true
        render()
        work(send) { result, _ ->
            commanding = false
            result.onSuccess { updated ->
                snapshot = updated
                // Reads started before confirmation can still contain the handled ideas.
                // Remove only those rows from the shared summary, which may be newer than this window.
                cache.publish(routeId, cache.nextOrder()) {
                    val saved = cache.ideas ?: return@publish
                    val removed = (view.yours + view.mine) - (updated.yours + updated.mine).toSet()
                    fun handled(row: AssistantIdeaRow) = removed.any { it.source == row.source && it.id == row.id }
                    cache.ideas = saved.copy(data = saved.data.copy(
                        yours = saved.data.yours.filterNot(::handled), mine = saved.data.mine.filterNot(::handled),
                    ))
                }
                render()
                ui.ideasCountChanged?.invoke(updated.pendingCount)
                refresh()
            }.onFailure {
                if (withdrawn(it)) {
                    ideasError = it
                    snapshot = null
                    calendar = emptyList()
                    calendarLive = false
                    readOnly = true
                } else {
                    ideasError = it
                    commandFailed = it !is IOException
                    showSummary()
                    ui.notice(MoteI18n.text("结果尚未确认，检查或重试原请求"))
                    scheduleLivePoll()
                    return@onFailure
                }
                render()
            }
        }
    }

    private fun perform(view: AssistantIdeasData, row: AssistantIdeaRow, action: IdeaAction) {
        if (!valid() || readOnly || expireIfNeeded() || commanding || snapshot !== view) return
        if (action == IdeaAction.ANSWER) ui.openAdvancedWeb(row.answer()) else command(view) { ideas.handle(view, row, action) }
    }

    private fun render() {
        val view = snapshot
        val yours = view?.yours.orEmpty()
        val mine = view?.mine.orEmpty()
        val started = view?.started.orEmpty()
        val yourCount = yours.size + calendar.size
        val counts = listOf(yourCount + mine.size + started.size, yourCount, mine.size, started.size)
        filters(IdeasFilter.entries.zip(counts).map { (option, count) ->
            val label = if (view == null && calendar.isEmpty()) MoteI18n.text(option.label) else "${MoteI18n.text(option.label)} $count"
            AssistantFilter(option.name, label, option == filter)
        }) { selected, _ ->
            filter = IdeasFilter.valueOf(selected)
            cache.ideas = cache.ideas?.copy(filter = filter)
            render()
        }
        rows.removeAllViews()
        val shown = view.rows(filter, calendar, searchQuery)
        for (item in shown) when (item) {
            is CalendarNeedRow -> addRow(row(item.title, MoteI18n.text("时间待补充"), MoteGlyph.CALENDAR, onClick = if (!calendarLive) null else ({
                if (calendarLive && !expireIfNeeded() && calendar.any { it === item }) {
                    activity.startActivity(Intent(activity, CalendarActionsActivity::class.java).putExtra("actionId", item.id))
                }
            })).apply { tag = "ideas-calendar:${item.id}" })
            is AssistantIdeaRow -> addIdea(requireNotNull(view), item)
            is StartedIdeaRow -> {
                val progress = item.title?.let { MoteI18n.text("已开始") + " · " + (item.progress ?: AssistantPresentation.operation(item.state)) }
                val check = item.title?.let { MoteComponents.icon(ui, MoteGlyph.CHECK, NativeColorRole.SUCCESS) }
                val openTask: (() -> Unit)? = if (item.title == null || readOnly) null else ({ openTask(item.id) })
                addRow(row(item.title ?: MoteI18n.text("已失效"), progress, MoteGlyph.FILE, trailing = check, onClick = openTask).apply {
                    tag = "ideas-started:${item.id}"
                })
            }
        }
        val state = when {
            commandFailed -> AssistantTabStatus.COMMAND_FAILED
            ideasError is IOException || calendarError is IOException -> AssistantTabStatus.OFFLINE
            view != null && calendarError != null -> AssistantTabStatus.PARTIAL
            else -> assistantTabStatus(AssistantTabStatus.IDEAS_EMPTY, view != null, shown.size, ideasError ?: calendarError)
        }
        status(state) {
            refresh(readCalendar = calendarError != null)
        }
    }

    private fun addIdea(view: AssistantIdeasData, item: AssistantIdeaRow) {
        fun label(action: IdeaAction) =
            if (action == IdeaAction.START && item.id == pendingStart) "重试同一请求" else action.label
        val actions = LinearLayout(ui).apply {
            gravity = Gravity.CENTER_VERTICAL
            for (action in item.actions) {
                val tap: (View) -> Unit = { perform(view, item, action) }
                val control = if (action == IdeaAction.IGNORE) MoteComponents.iconButton(ui, MoteGlyph.CLOSE, action.label, onClick = tap)
                else MoteComponents.button(ui, MoteI18n.text(label(action)), MoteUi.ButtonRole.TEXT, tap).apply {
                    minimumWidth = 0
                    minWidth = 0
                    setPadding(ui.moteDp(8), 0, ui.moteDp(8), 0)
                }
                control.tag = "ideas-action:${item.id}:${action.wire}"
                control.isEnabled = !readOnly && !commanding
                addView(control, LinearLayout.LayoutParams(-2, -2))
            }
        }
        val icon = if (IdeaAction.ANSWER in item.actions) MoteGlyph.ASK else MoteGlyph.BOLT
        val row = row(item.title, item.detail, icon, trailing = actions).apply {
            tag = "ideas-row:${item.id}"
            if (!readOnly && item.actions.isNotEmpty()) setOnLongClickListener { anchor ->
                showMenu(anchor, item.actions.map { label(it) to { perform(view, item, it) } })
                true
            }
        }
        addRow(row)
    }

    private fun openTask(id: String) {
        if (readOnly || expireIfNeeded() || !valid()) return
        if (reading) { discardRead(); reading = false }
        pollHandler.removeCallbacks(pollTick)
        screen.setBack { ui.navigate(routeId, remember = false) }
        ui.assistantRevisionChanged = null
        ui.detailTitle(MoteI18n.text("任务状态"))
        routeVersion = ui.navigationRevision
        val current = { valid() }
        root.removeAllViews()
        taskDetail = AssistantTaskView(activity, api, id, current) { destination ->
            when (destination) {
                is AssistantOpen.Question -> screen.openAssistantQuestion(destination, current)
                is AssistantOpen.Evidence -> screen.openWorkEvidence(destination.ref)
                is AssistantOpen.Task -> openTask(destination.id)
            }
        }.also {
            root.addView(it, LinearLayout.LayoutParams(-1, -2))
            it.refresh()
        }
    }

    override fun dispose() {
        pollHandler.removeCallbacks(pollTick)
        taskDetail?.close()
        super.dispose()
    }
}

internal enum class GoalAction(val wire: String) {
    COMPLETE("complete"), DISMISS("dismiss"), REJECT("reject"), FOLLOW("follow"),
}

internal enum class GoalGrouping(val wire: String) { MATTER("matter"), PERSON("person") }

internal data class GoalRow(
    val id: String,
    val kind: String,
    val title: String,
    val revision: Long,
    val actions: Set<GoalAction>,
    val inferred: Boolean,
    val followed: Boolean,
    val due: String?,
    val dueState: String?,
    val progress: String?,
    val evidence: String?,
    val direction: String = "mine",
) {
    companion object {
        fun read(row: JSONObject): GoalRow {
            val json = AssistantJson
            val actions = row.getJSONArray("actions")
            val progress = row.optJSONObject("lastProgress")
            return GoalRow(json.id(row), json.state(row, "kind", setOf("commitment", "todo", "event")),
                json.string(row, "title"), json.revision(row),
                (0 until actions.length()).map { index -> GoalAction.entries.first { it.wire == actions.getString(index) } }.toSet(),
                json.bool(row, "inferred"), row.optJSONObject("followup")?.let { json.bool(it, "followed") } == true,
                row.optJSONObject("due")?.let { json.string(it, "text") }, json.optional(row, "dueState"),
                progress?.let { json.string(it, "summary") }, progress?.takeIf { it.has("evidenceId") }?.let { json.id(it, "evidenceId") },
                direction = row.optString("direction").ifBlank { "mine" })
        }
    }
}

internal data class GoalMatterSummary(
    val id: String,
    val revision: Long,
    val goal: String,
    val template: WorkspaceTemplate,
    val evidenceCount: Int,
) {
    companion object {
        fun read(row: JSONObject): GoalMatterSummary = GoalMatterSummary(
            id = AssistantJson.id(row),
            revision = AssistantJson.revision(row),
            goal = AssistantJson.string(row, "goal"),
            template = WorkspaceTemplate.from(AssistantJson.optional(row, "template") ?: "project")
                .let { if (it == WorkspaceTemplate.PERSON) WorkspaceTemplate.PROJECT else it },
            evidenceCount = row.optJSONArray("evidenceIds")?.length() ?: 0,
        )
    }
}

internal data class GoalRecordingRow(
    val id: String,
    val kind: String,
    val title: String,
    val body: String,
    val recordedAt: String,
    val evidenceId: String,
    val revision: Long,
    val dueText: String?,
    val sourceLabel: String?,
    val caveat: String?,
    val progressSummary: String?,
    val progressAt: String?,
    val progressEvidenceId: String?,
) {
    companion object {
        fun read(row: JSONObject): GoalRecordingRow {
            val json = AssistantJson
            val progress = row.optJSONObject("lastProgress")
            return GoalRecordingRow(
                id = json.id(row),
                kind = json.state(row, "kind", setOf("plan", "topic")),
                title = json.string(row, "title"),
                body = json.string(row, "body"),
                recordedAt = json.string(row, "recordedAt"),
                evidenceId = json.id(row, "evidenceId"),
                revision = json.revision(row),
                dueText = json.optional(row, "dueText"),
                sourceLabel = json.optional(row, "sourceLabel"),
                caveat = json.optional(row, "caveat"),
                progressSummary = progress?.let { json.string(it, "summary") },
                progressAt = progress?.let { json.string(it, "at") },
                progressEvidenceId = progress?.takeIf { it.has("evidenceId") }?.let { json.id(it, "evidenceId") },
            )
        }
    }
}

internal data class GoalGroup(
    val title: String?,
    val matterId: String?,
    val template: WorkspaceTemplate?,
    val sections: List<List<GoalRow>>,
    val recordingItems: List<GoalRecordingRow> = emptyList(),
)

internal data class GoalsSnapshot(val revision: String, val groups: List<GoalGroup>) {
    fun apply(row: GoalRow, change: GoalChange): GoalsSnapshot = copy(groups = groups.map { group ->
        group.copy(sections = group.sections.map { section -> section.mapNotNull { item ->
            if (item != row) item else when (change) {
                GoalChange.REMOVED -> null
                GoalChange.FOLLOWED -> item.copy(followed = true, actions = item.actions - GoalAction.FOLLOW)
                GoalChange.UNCHANGED -> item
            }
        } })
    }.filter { group -> group.matterId != null || group.recordingItems.isNotEmpty() || group.sections.any { it.isNotEmpty() } })
}

internal enum class GoalChange { REMOVED, FOLLOWED, UNCHANGED }

/** The page reads GO1 and sends only actions and revisions present in its current view. */
internal class AssistantGoals(private val get: (String) -> JSONObject, private val post: (String, JSONObject) -> JSONObject) {
    fun read(group: GoalGrouping, zone: ZoneId = ZoneId.systemDefault()): GoalsSnapshot {
        val view = get("/api/assistant/goals?group=${group.wire}&scope=%7B%22kind%22%3A%22all%22%7D&tz=${CentralScreens.encode(zone.id)}")
        val groups = AssistantJson.rows(view, "groups") { value ->
            val key = value.getJSONObject("key")
            val kind = AssistantJson.state(key, "kind", setOf("matter", "person", "none"))
            val sections = listOf("theirs", "mine", "unconfirmed").map { AssistantJson.rows(value, it, GoalRow::read) }
            val recordingItems = if (value.has("recordingItems") && !value.isNull("recordingItems")) {
                AssistantJson.rows(value, "recordingItems", GoalRecordingRow::read)
            } else emptyList()
            when (kind) {
                "matter" -> GoalGroup(AssistantJson.string(key, "title"), AssistantJson.id(key),
                    WorkspaceTemplate.from(AssistantJson.optional(key, "template") ?: "project").also { require(it != WorkspaceTemplate.PERSON) }, sections, recordingItems)
                "person" -> GoalGroup(AssistantJson.string(key, "name"), null, null, sections, recordingItems)
                else -> GoalGroup(null, null, null, sections, recordingItems)
            }
        }
        return GoalsSnapshot(AssistantJson.string(view, "revision"), groups)
    }

    fun run(row: GoalRow, action: GoalAction): GoalChange {
        require(action in row.actions)
        val path = "/api/assistant/goals/${row.id}"
        val body = JSONObject().put("expectedRevision", row.revision)
        if (action == GoalAction.FOLLOW) {
            val result = post("$path/follow", body)
            check(AssistantJson.bool(result, "followed"))
            return GoalChange.FOLLOWED
        }
        val result = post("$path/action", body.put("kind", row.kind).put("action", action.wire))
        check(AssistantJson.id(result) == row.id && AssistantJson.string(result, "kind") == row.kind)
        return if (AssistantJson.string(result, "status") in setOf("completed", "cancelled", "dismissed")) GoalChange.REMOVED else GoalChange.UNCHANGED
    }

    fun create(title: String, due: LocalDateTime?) {
        val body = JSONObject().put("title", title)
        due?.let { body.put("due", JSONObject().put("text", dueLabel(it)).put("at", it.atZone(ZoneId.systemDefault()).toInstant().toString())) }
        post("/api/assistant/goals", body)
    }

    fun matters(): Map<String, GoalMatterSummary> {
        val page = get("/api/assistant/matters?scope=%7B%22kind%22%3A%22all%22%7D&limit=100")
        return AssistantJson.rows(page, "items", GoalMatterSummary::read).associateBy { it.id }
    }

    fun routines(): List<AssistantRoutine> {
        val page = get("/api/assistant/routines?scope=%7B%22kind%22%3A%22all%22%7D&limit=100")
        return AssistantJson.rows(page, "items", AssistantRoutine::read)
    }

    fun toggleRoutine(rule: AssistantRoutine): AssistantRoutine {
        val result = post(
            "/api/assistant/routines/${rule.id}",
            JSONObject().put("expectedRevision", rule.revision).put("enabled", !rule.enabled),
        )
        return AssistantRoutine.read(result)
    }

    fun matterCommand(command: JSONObject) {
        post("/api/assistant/matter-commands", command)
    }
}

private fun dueLabel(due: LocalDateTime) = due.format(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).withLocale(MoteI18n.locale()))

private class AssistantGoalsPage(screen: CentralScreens, parent: ViewGroup, owner: AssistantOwner) :
    AssistantRoutePage(screen, owner) {
    override val routeId = AssistantPlugin.GOALS_ROUTE
    private val client = screen.client
    private val api = AssistantGoals(client::get) { path, body -> client.post(path, body) }
    private val root = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
    private val status = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
    private val rows = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
    private var grouping = GoalGrouping.MATTER
    private var snapshot: GoalsSnapshot? = null
    override val hasSnapshot get() = snapshot != null
    private var matters = emptyMap<String, GoalMatterSummary>()
    private var routines = emptyList<AssistantRoutine>()
    private var routinesError: Throwable? = null
    private var commandPending = false
    private var latestRevision: Pair<String, String>? = null
    private var editor: android.app.Dialog? = null
    private var picker: android.app.Dialog? = null
    private var matterMenu: PopupMenu? = null
    private val expandedRecordings = mutableSetOf<String>()
    private val tabs = MoteComponents.MoteSegmented(ui, listOf("matter" to "按事项", "person" to "按人")) { selected ->
        select(GoalGrouping.entries.first { it.wire == selected })
    }

    init {
        parent.addView(root)
        screen.clearBack()
        ui.assistantTabHeader(MoteI18n.text("目标"), MoteGlyph.PLUS, MoteI18n.text("新建目标")) { if (valid() && !task.busy && snapshot != null) create() }
        ui.goalsRevisionChanged = { revision ->
            val previous = latestRevision
            latestRevision = revision
            if (!ui.eventsOnline && previous != null && previous != revision) invalidate()
        }
        root.addView(tabs)
        root.addView(status)
        root.addView(rows)
        cache.goals?.let {
            grouping = it.grouping
            showSummary()
        }
        tabs.select(grouping.wire)
        refresh()
    }

    override fun reload() = refresh()

    override fun showSummary() {
        snapshot = null
        matters = emptyMap()
        routines = emptyList()
        rows.removeAllViews()
        cache.goals?.takeIf { it.grouping == grouping }?.let { saved ->
            loaded(saved.time)
            saved.titles.forEach { label(rows, it, NativeFontRole.ROW) }
        }
    }

    override fun discardSnapshot(denied: CentralFailure?) {
        commandPending = false
        editor?.dismiss()
        picker?.dismiss()
        matterMenu?.dismiss()
        snapshot = null
        matters = emptyMap()
        routines = emptyList()
        expandedRecordings.clear()
        rows.removeAllViews()
        if (denied != null) failure(denied)
    }

    override fun onPause() {
        super.onPause()
        if (commandPending) editor?.dismiss()
        commandPending = false
    }

    private fun select(next: GoalGrouping) {
        if (grouping == next || commandPending) return
        cache.discard(routeId)
        grouping = next
        tabs.select(grouping.wire)
        snapshot = null
        rows.removeAllViews()
        refresh()
    }

    private data class GoalsBundle(
        val snapshot: GoalsSnapshot,
        val matters: Map<String, GoalMatterSummary>,
        val routines: Result<List<AssistantRoutine>>,
    )

    private fun refresh() {
        if (!valid()) return
        if (task.busy) { invalidate(); return }
        val selected = grouping
        val time = AssistantReadTime()
        val previousMatters = matters
        if (snapshot == null) {
            status.removeAllViews()
            status.addView(MoteComponents.skeleton(ui, MoteI18n.text("正在读取…")))
        }
        work({
            val goals = api.read(selected)
            val loadedMatters = runCatching { api.matters() }.getOrElse { if (withdrawn(it)) throw it else previousMatters }
            val loadedRoutines = runCatching { api.routines() }.onFailure { if (withdrawn(it)) throw it }
            GoalsBundle(goals, loadedMatters, loadedRoutines)
        }) { result, order ->
            if (selected != grouping || time.remaining() <= 0) { refresh(); return@work }
            result.onSuccess { bundle ->
                status.removeAllViews()
                loaded(time)
                snapshot = bundle.snapshot
                matters = bundle.matters
                routines = bundle.routines.getOrDefault(routines)
                routinesError = bundle.routines.exceptionOrNull()
                cache.publish(routeId, order) {
                    val titles = bundle.snapshot.groups.asSequence().flatMap { it.sections.asSequence() }
                        .flatMap { it.asSequence() }.map { it.title } + bundle.routines.getOrNull().orEmpty().asSequence().map { it.goal }
                    cache.goals = AssistantSnapshots.Goals(grouping, titles.take(30).map { it.take(160) }.toList(), time)
                }
                render()
            }.onFailure(::failure)
        }
    }

    private fun failure(error: Throwable) {
        val code = (error as? CentralFailure)?.status
        val invalid = code in setOf(401, 403, 404, 409, 410)
        if (invalid) { snapshot = null; matters = emptyMap(); routines = emptyList(); rows.removeAllViews() }
        if (error is IOException) showSummary()
        status.removeAllViews()
        val message = when {
            code == 409 -> MoteI18n.text("目标已变化")
            invalid -> MoteI18n.text("已失效")
            error is IOException -> MoteI18n.text("已离线")
            else -> MoteI18n.text("读取失败")
        }
        status.addView(MoteComponents.banner(ui, null, message, actionLabel = "重试") { refresh() })
    }

    private fun command(row: GoalRow, action: GoalAction) {
        if (!valid() || task.busy || snapshot?.groups?.none { group -> group.sections.any { row in it } } != false) return
        commandPending = true
        work({ api.run(row, action) }) { result, _ ->
            commandPending = false
            result.onSuccess { change ->
                if (change == GoalChange.REMOVED) cache.discard(routeId)
                snapshot = snapshot?.apply(row, change)
                render()
                refresh()
            }.onFailure(::failure)
        }
    }

    private fun runMatterCommand(command: JSONObject) {
        if (!valid() || task.busy) return
        commandPending = true
        work({ api.matterCommand(command) }) { result, _ ->
            commandPending = false
            result.onSuccess { refresh() }.onFailure(::failure)
        }
    }

    private fun toggleRoutine(rule: AssistantRoutine) {
        if (!valid() || task.busy) return
        commandPending = true
        work({ api.toggleRoutine(rule) }) { result, _ ->
            commandPending = false
            result.onSuccess { updated ->
                routines = routines.map { if (it.id == updated.id) updated else it }
                render()
                refresh()
            }.onFailure(::failure)
        }
    }

    private fun editMatterGoal(matter: GoalMatterSummary) {
        if (!valid() || task.busy) return
        val form = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; setPadding(ui.moteDp(20), 0, ui.moteDp(20), 0) }
        val field = ui.field(MoteI18n.text("目标"), matter.goal, multiline = true, parent = form).apply {
            filters = arrayOf(InputFilter.LengthFilter(8000))
        }
        val dialog = MoteDialogBuilder(activity).setTitle(MoteI18n.text("编辑事项")).setView(form)
            .setNegativeButton(MoteI18n.text("取消"), null)
            .setPositiveButton(MoteI18n.text("保存")) { _, _ ->
                val text = field.text.toString().trim()
                if (text.isNotEmpty() && valid() && !task.busy) {
                    runMatterCommand(JSONObject().put("type", "edit").put("matterId", matter.id).put("expectedRevision", matter.revision).put("goal", text))
                }
            }.show()
        editor = dialog
    }

    private fun chooseMatterTemplate(matter: GoalMatterSummary) {
        if (!valid() || task.busy) return
        val templates = listOf(WorkspaceTemplate.PROJECT to "项目", WorkspaceTemplate.TRAVEL to "旅行", WorkspaceTemplate.READING to "阅读")
        val labels = templates.map { MoteI18n.text(it.second) }.toTypedArray()
        val checked = templates.indexOfFirst { it.first == matter.template }.coerceAtLeast(0)
        editor = MoteDialogBuilder(activity).setTitle(MoteI18n.text("模板"))
            .setSingleChoiceItems(labels, checked) { dlg, which ->
                dlg.dismiss()
                val chosen = templates[which].first
                if (chosen != matter.template && valid() && !task.busy) {
                    runMatterCommand(JSONObject().put("type", "edit").put("matterId", matter.id).put("expectedRevision", matter.revision).put("template", chosen.wire))
                }
            }
            .setNegativeButton(MoteI18n.text("取消"), null)
            .show()
    }

    private fun showMatterMenu(anchor: View, matter: GoalMatterSummary) {
        if (!valid() || task.busy) return
        matterMenu?.dismiss()
        matterMenu = PopupMenu(anchor.context, anchor).apply {
            val entries = listOf(
                MoteI18n.text("编辑") to { editMatterGoal(matter) },
                MoteI18n.text("模板") to { chooseMatterTemplate(matter) },
                MoteI18n.text("暂停") to { runMatterCommand(JSONObject().put("type", "pause").put("matterId", matter.id).put("expectedRevision", matter.revision)) },
                MoteI18n.text("归档") to { runMatterCommand(JSONObject().put("type", "archive").put("matterId", matter.id).put("expectedRevision", matter.revision)) },
            )
            entries.forEachIndexed { index, (title, _) -> menu.add(0, index, index, title) }
            setOnMenuItemClickListener { item ->
                if (valid() && !task.busy) entries[item.itemId].second()
                true
            }
            show()
        }
    }

    private fun render() {
        rows.removeAllViews()
        val groups = snapshot?.groups.orEmpty().filter { group -> group.recordingItems.isNotEmpty() || group.sections.any { it.isNotEmpty() } }
        if (groups.isEmpty() && routines.isEmpty() && routinesError == null) label(rows, MoteI18n.text("没有待办"), NativeFontRole.BODY)
        val keys = listOf(MoteI18n.text("等别人"), MoteI18n.text("我要做"), MoteI18n.text("待确认"))
        for (group in groups) {
            val card = ui.card(rows).apply { setPadding(ui.moteDp(14), ui.moteDp(10), ui.moteDp(14), ui.moteDp(10)) }
            val matterId = group.matterId
            val matter = matterId?.let { matters[it] }
            val itemCount = group.recordingItems.size + group.sections.sumOf { it.size }
            val headerRow = LinearLayout(ui).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val heading = TextView(ui).apply {
                text = group.title ?: MoteI18n.text("其他")
                MoteUi.type(this, NativeFontRole.SECTION, medium = true)
                MoteUi.textColor(this, if (matterId != null) NativeColorRole.ACCENT else NativeColorRole.INK)
                setTextIsSelectable(false)
                if (matterId != null) {
                    isFocusable = true
                    setOnClickListener {
                        if (valid()) {
                            screen.assistantWorkbench().selectMatter(matterId, group.template ?: matter?.template ?: WorkspaceTemplate.PROJECT)
                            ui.navigate(AssistantPlugin.WORKBENCH_ROUTE)
                        }
                    }
                }
            }
            headerRow.addView(heading, LinearLayout.LayoutParams(0, -2, 1f))
            headerRow.addView(TextView(ui).apply {
                text = MoteI18n.text("{0} 件", itemCount)
                MoteUi.type(this, NativeFontRole.META)
                MoteUi.textColor(this, NativeColorRole.MUTED)
            }, LinearLayout.LayoutParams(-2, -2).apply { marginStart = ui.moteDp(8) })
            if (matter != null) {
                headerRow.addView(MoteComponents.smallButton(ui, "去聊") {
                    if (valid()) ui.openAdvancedWeb(AdvancedWebTarget.ChatAbout(AdvancedWebTarget.ChatAbout.Kind.MATTER, matter.id))
                }.apply { tag = "goal-matter-chat:${matter.id}" }, LinearLayout.LayoutParams(-2, -2).apply { marginStart = ui.moteDp(6) })
                headerRow.addView(MoteComponents.smallButton(ui, "更多") { anchor ->
                    showMatterMenu(anchor, matter)
                }.apply { tag = "goal-matter-more:${matter.id}" }, LinearLayout.LayoutParams(-2, -2).apply { marginStart = ui.moteDp(4) })
            }
            card.addView(headerRow, LinearLayout.LayoutParams(-1, -2))
            for ((kind, titleKey) in listOf("plan" to "待办", "topic" to "待做议题")) {
                val items = group.recordingItems.filter { it.kind == kind }
                if (items.isNotEmpty()) {
                    label(card, MoteI18n.text(titleKey), NativeFontRole.META)
                    items.forEach { item -> card.addView(MoteComponents.divider(ui)); renderRecordingRow(card, item) }
                }
            }
            group.sections.forEachIndexed { index, items ->
                if (items.isNotEmpty()) {
                    label(card, keys[index], NativeFontRole.META)
                    items.forEach { row -> card.addView(MoteComponents.divider(ui)); renderRow(card, group, row) }
                }
            }
        }
        if (routines.isNotEmpty() || routinesError != null) {
            renderRoutines()
        }
    }

    private fun renderRoutines() {
        val card = ui.card(rows).apply {
            setPadding(ui.moteDp(14), ui.moteDp(10), ui.moteDp(14), ui.moteDp(10))
            tag = "goals-routines"
        }
        val header = LinearLayout(ui).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        header.addView(TextView(ui).apply {
            text = MoteI18n.text("例行")
            MoteUi.type(this, NativeFontRole.SECTION, medium = true)
            MoteUi.textColor(this, NativeColorRole.INK)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        if (routines.isNotEmpty()) {
            header.addView(TextView(ui).apply {
                text = MoteI18n.text("{0} 件", routines.size)
                MoteUi.type(this, NativeFontRole.META)
                MoteUi.textColor(this, NativeColorRole.MUTED)
            })
        }
        card.addView(header, LinearLayout.LayoutParams(-1, -2))
        routinesError?.let {
            card.addView(MoteComponents.banner(ui, null, it.message ?: MoteI18n.text("读取失败"), actionLabel = MoteI18n.text("重试")) {
                refresh()
            })
        }
        for (rule in routines) {
            card.addView(MoteComponents.divider(ui))
            val nextText = rule.nextDue?.let { "${MoteI18n.text("下次到期")} · ${MemoryDetailPanel.displayTime(it)}" } ?: MoteI18n.text("已暂停")
            val detail = "$nextText · ${rule.scope.description()}"
            val toggle = MoteComponents.switch(ui, rule.enabled, rule.goal) { _ ->
                toggleRoutine(rule)
            }.apply { tag = "goal-routine-switch:${rule.id}" }
            card.addView(MoteComponents.row(ui, MoteGlyph.CLOCK, rule.goal, subtitle = detail, trailing = toggle).apply {
                tag = "goal-routine:${rule.id}"
            })
        }
    }

    private fun renderRecordingRow(card: LinearLayout, item: GoalRecordingRow) {
        val body = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; tag = "goal-recording:${item.id}" }
        card.addView(body)
        item.dueText?.let { label(body, it, NativeFontRole.META, NativeColorRole.ACCENT) }
        label(body, item.title, NativeFontRole.ROW, NativeColorRole.INK)
        val longBody = item.body.length > 110
        val expanded = item.id in expandedRecordings
        label(body, item.body, NativeFontRole.BODY, NativeColorRole.MUTED).apply {
            if (longBody && !expanded) {
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
            }
        }
        item.progressSummary?.let { summary ->
            val at = item.progressAt?.let(MemoryDetailPanel::displayTime)
            val prefix = listOfNotNull(MoteI18n.text("最近进展"), at).joinToString(" · ")
            label(body, "$prefix · $summary", NativeFontRole.META, NativeColorRole.MUTED)
            item.progressEvidenceId?.takeIf { it != item.evidenceId }?.let { progressEv ->
                action(body, "查看原文") { if (valid()) screen.openWorkEvidence("capture:$progressEv") }
            }
        }
        val metaParts = listOfNotNull(MemoryDetailPanel.displayTime(item.recordedAt).takeIf { it.isNotBlank() }, item.sourceLabel)
        if (metaParts.isNotEmpty()) {
            label(body, metaParts.joinToString(" · "), NativeFontRole.META, NativeColorRole.MUTED)
        }
        item.caveat?.let { note ->
            label(body, MoteI18n.text("注：{0}", note), NativeFontRole.META, NativeColorRole.WARNING).apply {
                tag = "goal-recording-caveat:${item.id}"
            }
        }
        val footer = LinearLayout(ui).apply { gravity = android.view.Gravity.CENTER_VERTICAL }
        if (longBody) {
            action(footer, if (expanded) "收起" else "展开") {
                if (expanded) expandedRecordings.remove(item.id) else expandedRecordings.add(item.id)
                render()
            }
        }
        action(footer, "查看原文") { if (valid()) screen.openWorkEvidence("capture:${item.evidenceId}") }
        body.addView(footer)
    }

    private fun renderRow(card: LinearLayout, group: GoalGroup, row: GoalRow) {
        val body = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; tag = "goal:${row.id}" }
        card.addView(body)
        val who = when {
            row.direction == "mine" -> MoteI18n.text("我")
            grouping == GoalGrouping.PERSON && !group.title.isNullOrBlank() -> group.title
            else -> MoteI18n.text("别人")
        }
        val titleRow = LinearLayout(ui).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        titleRow.addView(TextView(ui).apply {
            text = who
            tag = "goal-who:${row.id}"
            MoteUi.type(this, NativeFontRole.META, medium = true)
            MoteUi.textColor(this, NativeColorRole.ACCENT)
        }, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = ui.moteDp(6) })
        titleRow.addView(TextView(ui).apply {
            text = row.title
            MoteUi.type(this, NativeFontRole.ROW)
            MoteUi.textColor(this, NativeColorRole.INK)
            setTextIsSelectable(false)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        body.addView(titleRow)
        row.due?.let { label(body, it, NativeFontRole.META, if (row.dueState == "overdue") NativeColorRole.WARNING else NativeColorRole.MUTED) }
        row.progress?.let { label(body, it, NativeFontRole.META) }
        row.evidence?.let { evidence -> action(body, "查看原文") { if (valid()) screen.openWorkEvidence("capture:$evidence") } }
        if (row.followed) label(body, MoteI18n.text("已交给 Mote"), NativeFontRole.META).tag = "goal-followed"
        if (GoalAction.FOLLOW in row.actions && !row.followed) {
            val line = LinearLayout(ui).apply { gravity = android.view.Gravity.CENTER_VERTICAL }
            body.addView(line)
            label(line, MoteI18n.text("交给 Mote 盯着"), NativeFontRole.META)
            action(line, "照做") { command(row, GoalAction.FOLLOW) }.tag = "goal-follow"
        }
        val actions = LinearLayout(ui).apply { gravity = android.view.Gravity.CENTER_VERTICAL }
        for (available in row.actions - GoalAction.FOLLOW) {
            val key = when (available) {
                GoalAction.REJECT -> "推断 ×"
                GoalAction.COMPLETE -> "完成"
                GoalAction.DISMISS -> "不需要"
                GoalAction.FOLLOW -> error("Unexpected follow action")
            }
            action(actions, key) { command(row, available) }.apply {
                tag = "goal-${available.wire}"
                if (available == GoalAction.REJECT) contentDescription = MoteI18n.text("否定推断")
            }
        }
        action(actions, "去聊") {
            if (!valid()) return@action
            val target = when {
                row.kind == "commitment" -> AdvancedWebTarget.ChatAbout(AdvancedWebTarget.ChatAbout.Kind.COMMITMENT, row.id)
                group.matterId != null -> AdvancedWebTarget.ChatAbout(AdvancedWebTarget.ChatAbout.Kind.MATTER, group.matterId)
                row.kind == "todo" -> AdvancedWebTarget.ChatAbout(AdvancedWebTarget.ChatAbout.Kind.TODO, row.id)
                else -> null
            }
            when {
                target != null -> ui.openAdvancedWeb(target)
                row.evidence != null -> screen.askAbout(row.evidence, row.title)
                else -> ui.navigate("ask")
            }
        }.tag = "goal-chat:${row.id}"
        if (row.inferred && GoalAction.REJECT !in row.actions) label(actions, MoteI18n.text("推断"), NativeFontRole.META)
        if (actions.childCount > 0) body.addView(actions)
    }

    private fun label(parent: LinearLayout, text: String, role: NativeFontRole, tone: NativeColorRole = NativeColorRole.MUTED) =
        ui.text(text, role, parent).apply { MoteUi.textColor(this, tone); setTextIsSelectable(false) }

    private fun action(parent: LinearLayout, key: String, click: () -> Unit): View =
        MoteComponents.smallButton(ui, key) { click() }.also { parent.addView(it) }

    private fun create() {
        val form = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL; setPadding(ui.moteDp(20), 0, ui.moteDp(20), 0) }
        val title = ui.field(MoteI18n.text("标题"), parent = form).apply { filters = arrayOf(InputFilter.LengthFilter(80)) }
        var due: LocalDateTime? = null
        val dueButton = MoteComponents.button(ui, MoteI18n.text("期限")) {
            val initial = due ?: LocalDateTime.now()
            picker = DatePickerDialog(activity, { _, year, month, day ->
                picker = TimePickerDialog(activity, { _, hour, minute ->
                    due = LocalDateTime.of(year, month + 1, day, hour, minute)
                    (it as TextView).text = dueLabel(requireNotNull(due))
                }, initial.hour, initial.minute, DateFormat.is24HourFormat(ui)).also { it.show() }
            }, initial.year, initial.monthValue - 1, initial.dayOfMonth).also { it.show() }
        }
        form.addView(dueButton)
        val dialog = MoteDialogBuilder(activity).setTitle(MoteI18n.text("新建目标")).setView(form)
            .setNegativeButton(MoteI18n.text("取消"), null).setPositiveButton(MoteI18n.text("保存"), null).show()
        editor = dialog
        val save = dialog.getButton(android.content.DialogInterface.BUTTON_POSITIVE)
        save.setOnClickListener {
            val name = title.text.toString().trim()
            if (name.isEmpty() || !valid() || task.busy) return@setOnClickListener
            commandPending = true
            save.isEnabled = false
            val deadline = due
            work({ api.create(name, deadline) }) { result, _ ->
                commandPending = false
                save.isEnabled = true
                result.onSuccess { dialog.dismiss(); refresh() }.onFailure {
                    title.error = MoteI18n.text("操作失败")
                    if (withdrawn(it)) failure(it)
                }
            }
        }
    }

    override fun dispose() {
        super.dispose()
        ui.goalsRevisionChanged = null
        matterMenu?.dismiss()
        picker?.dismiss()
        editor?.dismiss()
        ui.clearAssistantTabAction()
        (root.parent as? ViewGroup)?.removeView(root)
    }
}
