package dev.mote.collector

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import java.util.concurrent.Executors

/** Variant A shared native sync UI: quiet Library header pill, half-screen status sheet, and 4-stage sync overview card. */
internal object PhoneSyncUi {
    private fun toneColors(tone: PhoneSyncTone): Pair<NativeColorRole, NativeColorRole> = when (tone) {
        PhoneSyncTone.ACCENT -> NativeColorRole.TINT to NativeColorRole.ACCENT
        PhoneSyncTone.WARN -> NativeColorRole.WARNING_TINT to NativeColorRole.WARNING
        PhoneSyncTone.OK -> NativeColorRole.FILL to NativeColorRole.MUTED
        PhoneSyncTone.NEUTRAL -> NativeColorRole.FILL to NativeColorRole.MUTED
    }

    private fun stageColor(tone: PhoneSyncTone): NativeColorRole = when (tone) {
        PhoneSyncTone.WARN -> NativeColorRole.WARNING
        PhoneSyncTone.OK -> NativeColorRole.SUCCESS
        PhoneSyncTone.ACCENT -> NativeColorRole.ACCENT
        PhoneSyncTone.NEUTRAL -> NativeColorRole.MUTED
    }

    private fun pillGlyph(view: PhoneSyncView): MoteGlyph = when {
        view.tone == PhoneSyncTone.WARN && view.sendPaused -> MoteGlyph.PAUSE
        view.tone == PhoneSyncTone.WARN -> MoteGlyph.ALERT
        view.stage == PhoneSyncStage.UPLOADING -> MoteGlyph.REFRESH
        view.stage == PhoneSyncStage.CONFIRMED -> MoteGlyph.CHECK
        else -> MoteGlyph.REFRESH
    }

    /** Compact 34dp pill inside a 48dp touch target for the Library header. */
    fun syncPill(context: Context, onClick: () -> Unit): FrameLayout {
        val pill = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
            setPadding(context.moteDp(10), 0, context.moteDp(11), 0)
            tag = "library-sync-pill-visual"
        }
        val icon = ImageView(context).apply {
            tag = "library-sync-pill-icon"
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        val label = TextView(context).apply {
            tag = "library-sync-pill-label"
            maxLines = 1
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.END
            includeFontPadding = false
            MoteUi.type(this, NativeFontRole.META, medium = true)
        }
        pill.addView(icon, LinearLayout.LayoutParams(context.moteDp(14), context.moteDp(14)).apply {
            marginEnd = context.moteDp(5)
        })
        pill.addView(label, LinearLayout.LayoutParams(-2, -2))
        return FrameLayout(context).apply {
            tag = "library-sync-pill"
            minimumHeight = context.moteDp(48)
            minimumWidth = context.moteDp(48)
            isFocusable = true
            isClickable = true
            contentDescription = MoteI18n.text("同步状态")
            setOnClickListener { onClick() }
            addView(pill, FrameLayout.LayoutParams(-2, context.moteDp(34)).apply {
                gravity = Gravity.CENTER_VERTICAL
            })
        }
    }

    fun bindSyncPill(container: View, state: PhoneSyncView) {
        val pill = container.findViewWithTag<View>("library-sync-pill-visual") ?: return
        val icon = container.findViewWithTag<ImageView>("library-sync-pill-icon") ?: return
        val label = container.findViewWithTag<TextView>("library-sync-pill-label") ?: return
        val (fill, ink) = toneColors(state.tone)
        val glyph = pillGlyph(state)
        NativePresentationStyles.bind(pill, "sync-pill-bg") {
            it.background = MoteUi.shape(container.context, fill, NativeRadiusRole.PILL, false)
        }
        icon.setImageResource(glyph.drawable)
        NativePresentationStyles.bind(icon, "sync-pill-icon") {
            (it as ImageView).imageTintList = ColorStateList.valueOf(ink.color())
        }
        label.text = state.pillLabel
        MoteUi.textColor(label, ink)
        container.contentDescription = MoteI18n.text("同步状态") + "，" + state.headline
    }

    /** 4-stage pipeline: 扫描 → 待传 → 上传 → 已确认 + determinate 3dp progress track. */
    fun stageBar(context: Context, state: PhoneSyncView): LinearLayout = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        tag = "phone-sync-stages"
        val activeColor = stageColor(state.tone)
        val dotsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
            setPadding(context.moteDp(18), 0, context.moteDp(18), 0)
        }
        val labelsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
        }
        PhoneSyncStage.entries.forEachIndexed { index, stage ->
            val reached = index <= state.stage.stepIndex
            val current = index == state.stage.stepIndex
            val dot = View(context).apply {
                val role = if (reached) activeColor else NativeColorRole.BORDER
                NativePresentationStyles.bind(this, "stage-dot") {
                    it.background = MoteUi.shape(context, role, NativeRadiusRole.PILL, false)
                }
            }
            val dotSize = if (current) 10 else 8
            dotsRow.addView(dot, LinearLayout.LayoutParams(context.moteDp(dotSize), context.moteDp(dotSize)))
            if (index < PhoneSyncStage.entries.lastIndex) {
                val connector = View(context).apply {
                    val lit = index < state.stage.stepIndex
                    val role = if (lit) activeColor else NativeColorRole.HAIR
                    NativePresentationStyles.bind(this, "stage-connector") { it.setBackgroundColor(role.color()) }
                }
                dotsRow.addView(connector, LinearLayout.LayoutParams(0, context.moteDp(2), 1f).apply {
                    marginStart = context.moteDp(6)
                    marginEnd = context.moteDp(6)
                })
            }
            labelsRow.addView(TextView(context).apply {
                text = stage.label()
                maxLines = 1
                gravity = when (index) {
                    0 -> Gravity.START
                    PhoneSyncStage.entries.lastIndex -> Gravity.END
                    else -> Gravity.CENTER_HORIZONTAL
                }
                MoteUi.type(this, NativeFontRole.META, medium = current)
                MoteUi.textColor(this, if (reached) NativeColorRole.INK else NativeColorRole.MUTED)
            }, LinearLayout.LayoutParams(0, -2, 1f))
        }
        addView(dotsRow, LinearLayout.LayoutParams(-1, context.moteDp(14)))
        addView(labelsRow, LinearLayout.LayoutParams(-1, -2).apply { topMargin = context.moteDp(4) })

        val track = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            weightSum = 100f
            NativePresentationStyles.bind(this, "sync-progress-track") {
                it.background = MoteUi.shape(context, NativeColorRole.FILL, NativeRadiusRole.PILL, false)
            }
        }
        val pct = state.progressPercent.coerceIn(0, 100).toFloat()
        if (pct > 0f) {
            track.addView(View(context).apply {
                NativePresentationStyles.bind(this, "sync-progress-fill") {
                    it.background = MoteUi.shape(context, activeColor, NativeRadiusRole.PILL, false)
                }
            }, LinearLayout.LayoutParams(0, -1, pct))
        }
        addView(track, LinearLayout.LayoutParams(-1, context.moteDp(3).coerceAtLeast(3)).apply {
            topMargin = context.moteDp(10)
        })
    }

    /** Shared Variant A overview card for the bottom sheet, Connections "这台手机" section, and SourcesActivity top. */
    fun syncOverviewCard(
        context: Context,
        state: PhoneSyncView,
        title: String? = null,
        syncBusy: Boolean = false,
        onSyncNow: (() -> Unit)? = null,
        onTogglePause: ((Boolean) -> Unit)? = null,
        onConnect: (() -> Unit)? = null,
        onOpenQueue: (() -> Unit)? = null,
        onOpenSources: (() -> Unit)? = null,
    ): LinearLayout {
        val card = MoteComponents.group(context)
        val inner = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(context.moteDp(14), context.moteDp(14), context.moteDp(14), context.moteDp(14))
        }
        val header = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
        }
        val dotRole = stageColor(state.tone)
        header.addView(View(context).apply {
            NativePresentationStyles.bind(this, "sync-card-dot") {
                it.background = MoteUi.shape(context, dotRole, NativeRadiusRole.PILL, false)
            }
        }, LinearLayout.LayoutParams(context.moteDp(9), context.moteDp(9)).apply { marginEnd = context.moteDp(8) })
        header.addView(TextView(context).apply {
            text = title ?: state.headline
            MoteUi.type(this, NativeFontRole.SECTION, medium = true)
            MoteUi.textColor(this, NativeColorRole.INK)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }, LinearLayout.LayoutParams(0, -2, 1f))
        header.addView(TextView(context).apply {
            text = if (title != null) state.headline else state.host
            MoteUi.type(this, NativeFontRole.META, medium = title != null)
            MoteUi.textColor(this, if (title != null && state.tone == PhoneSyncTone.WARN) NativeColorRole.WARNING else if (title != null && state.tone == PhoneSyncTone.ACCENT) NativeColorRole.ACCENT else NativeColorRole.MUTED)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }, LinearLayout.LayoutParams(-2, -2).apply { marginStart = context.moteDp(8) })
        inner.addView(header, LinearLayout.LayoutParams(-1, -2))

        val subText = if (title != null) listOf(state.host, state.detail).filter(String::isNotBlank).joinToString(" · ") else state.detail
        if (subText.isNotBlank()) {
            inner.addView(TextView(context).apply {
                text = subText
                MoteUi.type(this, NativeFontRole.META)
                MoteUi.textColor(this, if (state.tone == PhoneSyncTone.WARN) NativeColorRole.WARNING else NativeColorRole.MUTED)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
            }, LinearLayout.LayoutParams(-1, -2).apply { topMargin = context.moteDp(4) })
        }

        inner.addView(stageBar(context, state), LinearLayout.LayoutParams(-1, -2).apply { topMargin = context.moteDp(12) })

        val actions = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
        }
        if (state.needsConnect && onConnect != null) {
            actions.addView(MoteComponents.button(context, MoteI18n.text("连接"), MoteUi.ButtonRole.PRIMARY) { onConnect() }.apply {
                tag = "sync-card-connect"
            }, LinearLayout.LayoutParams(0, -2, 1f))
        } else {
            if (onSyncNow != null) {
                actions.addView(MoteComponents.button(
                    context,
                    if (syncBusy) MoteI18n.text("正在同步") else MoteI18n.text("立即同步"),
                    MoteUi.ButtonRole.PRIMARY,
                ) { onSyncNow() }.apply {
                    tag = "sync-card-sync-now"
                    isEnabled = state.canSyncNow && !syncBusy
                }, LinearLayout.LayoutParams(0, -2, 1f))
            }
            if (onTogglePause != null && state.connected) {
                actions.addView(MoteComponents.button(
                    context,
                    if (state.sendPaused) MoteI18n.text("继续发送") else MoteI18n.text("暂停发送"),
                    MoteUi.ButtonRole.SECONDARY,
                ) { onTogglePause(!state.sendPaused) }.apply {
                    tag = "sync-card-pause"
                    isEnabled = !syncBusy
                }, LinearLayout.LayoutParams(-2, -2).apply { marginStart = context.moteDp(8) })
            }
        }
        if (actions.childCount > 0) {
            inner.addView(actions, LinearLayout.LayoutParams(-1, -2).apply { topMargin = context.moteDp(12) })
        }
        card.addView(inner)

        if (onOpenQueue != null) {
            card.addView(MoteComponents.divider(context))
            card.addView(MoteComponents.row(
                context, MoteGlyph.HISTORY, MoteI18n.text("队列与历史"),
                value = state.pending?.takeIf { it > 0 }?.let { MoteI18n.text("待同步 {0} 条", it) },
                iconSizeDp = 20,
            ) { onOpenQueue() }.apply { tag = "sync-card-queue" })
        }
        if (onOpenSources != null) {
            card.addView(MoteComponents.divider(context))
            card.addView(MoteComponents.row(
                context, MoteGlyph.SLIDERS, MoteI18n.text("采集与同步"),
                iconSizeDp = 20,
            ) { onOpenSources() }.apply { tag = "sync-card-sources" })
        }
        return card
    }

    /** Half-screen bottom sheet opened from the Library top-bar sync pill. Live-refreshes while visible. */
    fun showSyncSheet(
        activity: Activity,
        onSyncNow: (() -> Unit) -> Unit,
        onTogglePause: (Boolean, () -> Unit) -> Unit,
        onConnect: () -> Unit,
        onOpenQueue: () -> Unit,
        onOpenSources: () -> Unit,
    ): Dialog {
        val dialog = Dialog(activity)
        val sheet = MoteComponents.sheet(activity).apply { tag = "phone-sync-sheet" }
        val heading = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
            setPadding(activity.moteDp(20), 0, activity.moteDp(6), 0)
            addView(TextView(activity).apply {
                text = MoteI18n.text("手机同步状态")
                gravity = Gravity.CENTER_VERTICAL
                MoteUi.type(this, NativeFontRole.SECTION, medium = true)
                MoteUi.textColor(this, NativeColorRole.INK)
            }, LinearLayout.LayoutParams(0, activity.moteDp(48), 1f).apply { gravity = Gravity.CENTER_VERTICAL })
            addView(MoteComponents.iconButton(activity, MoteGlyph.CLOSE, "关闭") { dialog.dismiss() },
                LinearLayout.LayoutParams(activity.moteDp(48), activity.moteDp(48)))
        }
        sheet.addView(heading)

        val body = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(activity.moteDp(16), activity.moteDp(4), activity.moteDp(16), activity.moteDp(24))
        }
        val scroll = android.widget.ScrollView(activity).apply {
            isFillViewport = false
            addView(body)
        }
        sheet.addView(scroll, LinearLayout.LayoutParams(-1, -2))

        val worker = Executors.newSingleThreadExecutor()
        val handler = Handler(Looper.getMainLooper())
        var closed = false
        var actionBusy = false
        var lastSignature: String? = null

        lateinit var refreshNow: () -> Unit
        val ticker = object : Runnable {
            override fun run() {
                if (closed || !dialog.isShowing) return
                refreshNow()
                handler.postDelayed(this, 1500)
            }
        }

        fun render(state: PhoneSyncView) {
            val signature = state.toString() + ":" + actionBusy
            if (signature == lastSignature) return
            lastSignature = signature
            body.removeAllViews()
            body.addView(syncOverviewCard(
                context = activity,
                state = state,
                syncBusy = actionBusy,
                onSyncNow = {
                    if (actionBusy) return@syncOverviewCard
                    actionBusy = true; lastSignature = null; render(state)
                    onSyncNow {
                        actionBusy = false; lastSignature = null
                        if (!closed) refreshNow()
                    }
                },
                onTogglePause = { paused ->
                    if (actionBusy) return@syncOverviewCard
                    actionBusy = true; lastSignature = null; render(state)
                    onTogglePause(paused) {
                        actionBusy = false; lastSignature = null
                        if (!closed) refreshNow()
                    }
                },
                onConnect = { dialog.dismiss(); onConnect() },
                onOpenQueue = { dialog.dismiss(); onOpenQueue() },
                onOpenSources = { dialog.dismiss(); onOpenSources() },
            ), LinearLayout.LayoutParams(-1, -2))

            if (state.sources.isNotEmpty()) {
                body.addView(TextView(activity).apply {
                    text = MoteI18n.text("各来源同步进度")
                    MoteUi.type(this, NativeFontRole.META, medium = true)
                    MoteUi.textColor(this, NativeColorRole.MUTED)
                    setPadding(activity.moteDp(4), activity.moteDp(16), 0, activity.moteDp(8))
                })
                val group = MoteComponents.group(activity)
                state.sources.forEachIndexed { idx, src ->
                    if (idx > 0) group.addView(MoteComponents.divider(activity))
                    group.addView(MoteComponents.row(
                        context = activity,
                        icon = glyphFor(src.kind),
                        title = src.title,
                        subtitle = src.detail,
                        value = src.status,
                        valueColor = when {
                            src.warn -> NativeColorRole.WARNING
                            src.active -> NativeColorRole.ACCENT
                            else -> NativeColorRole.MUTED
                        },
                        iconSizeDp = 20,
                    ) { dialog.dismiss(); onOpenQueue() })
                }
                body.addView(group, LinearLayout.LayoutParams(-1, -2))
            }
        }

        refreshNow = {
            if (!closed && !worker.isShutdown) {
                worker.execute {
                    val view = runCatching { PhoneSyncPresentation.project(PhoneSyncPresentation.readFacts(activity)) }.getOrNull()
                    handler.post {
                        if (!closed && dialog.isShowing && view != null) render(view)
                    }
                }
            }
        }

        dialog.setOnDismissListener {
            closed = true
            handler.removeCallbacks(ticker)
            worker.shutdown()
        }
        dialog.setContentView(sheet)
        dialog.window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            setDimAmount(0.32f)
            setGravity(Gravity.BOTTOM)
            setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT)
        }
        dialog.show()
        dialog.window?.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.WRAP_CONTENT)
        refreshNow()
        handler.postDelayed(ticker, 1500)
        return dialog
    }

    private fun glyphFor(kind: CaptureSyncPresentation.SourceKind): MoteGlyph = when (kind) {
        CaptureSyncPresentation.SourceKind.SCREEN -> MoteGlyph.SCREEN
        CaptureSyncPresentation.SourceKind.MEETING -> MoteGlyph.MIC
        CaptureSyncPresentation.SourceKind.OBSERVATIONS -> MoteGlyph.BELL
        CaptureSyncPresentation.SourceKind.MEDIA -> MoteGlyph.PLAY
        CaptureSyncPresentation.SourceKind.ALBUMS -> MoteGlyph.PHOTO
        CaptureSyncPresentation.SourceKind.FILES -> MoteGlyph.FOLDER
        CaptureSyncPresentation.SourceKind.CALENDAR -> MoteGlyph.CALENDAR
    }
}
