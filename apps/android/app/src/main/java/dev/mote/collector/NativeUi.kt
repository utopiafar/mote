package dev.mote.collector

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.*
import dev.mote.collector.ui.MoteComponents
import dev.mote.collector.ui.MoteGlyph
import dev.mote.collector.ui.MoteIconButtonStyle
import dev.mote.collector.ui.moteGlyph

internal fun Activity.registerGestureBack(back: () -> Unit) {
    if (android.os.Build.VERSION.SDK_INT >= 33) {
        onBackInvokedDispatcher.registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, back)
    }
}

internal fun Context.textAction() = TextView(this).apply {
    accessibilityDelegate = object : View.AccessibilityDelegate() {
        override fun onInitializeAccessibilityNodeInfo(host: View, info: android.view.accessibility.AccessibilityNodeInfo) {
            super.onInitializeAccessibilityNodeInfo(host, info)
            info.className = Button::class.java.name
        }
    }
}

/** Shared, native presentation for the collector and its detail screens. */
internal object MoteUi {
    val background get() = MoteTheme.background
    val ink get() = MoteTheme.ink
    val muted get() = MoteTheme.muted
    val accent get() = MoteTheme.accent
    val tint get() = MoteTheme.tint
    val border get() = MoteTheme.border
    val controlBorder get() = MoteTheme.controlBorder
    val divider get() = MoteTheme.divider

    val containerRadius get() = MoteTheme.radiusContainerMobile
    val readingRadius get() = MoteTheme.radiusReading
    val actionRadius get() = MoteTheme.radiusPill

    /** Typography and color replay only authored roles; business controls keep identity and listeners. */
    fun type(view: TextView, role: NativeFontRole = NativeFontRole.BODY, medium: Boolean = false) = view.apply {
        NativePresentationStyles.bind(this, "type") { value -> applyType(value as TextView, role.size(), medium, role.isHeading) }
    }
    fun type(view: TextView, size: Int, medium: Boolean = false) = view.apply {
        NativePresentationStyles.bind(this, "type") { value -> applyType(value as TextView, size, medium, false) }
    }
    private fun applyType(view: TextView, size: Int, medium: Boolean, heading: Boolean) = view.apply {
        textSize = size.toFloat()
        typeface = Typeface.create(Typeface.create(MoteTheme.fontFamily(heading), Typeface.NORMAL), if (heading) MoteTheme.titleWeight else if (medium) MoteTheme.sectionWeight else MoteTheme.bodyWeight, false)
        setLineSpacing(0f, MoteTheme.lineBody); letterSpacing = if (heading) MoteTheme.letterTitle else 0f
        setTag(R.id.mote_type, size)
    }
    private fun enabledColors(color: Int) = ColorStateList(arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()), intArrayOf(MoteTheme.muted, color))
    fun textColor(view: TextView, role: NativeColorRole) { NativePresentationStyles.bind(view, "text-color") { (it as TextView).setTextColor(enabledColors(role.color())) } }
    fun backgroundColor(view: View, role: NativeColorRole) { NativePresentationStyles.bind(view, "background-color") { it.setBackgroundColor(role.color()) } }
    fun shape(context: Context, fill: NativeColorRole = NativeColorRole.SURFACE, radius: NativeRadiusRole = NativeRadiusRole.CONTAINER, outline: Boolean? = null, strokeColor: NativeColorRole = NativeColorRole.BORDER): GradientDrawable =
        NativeThemeShape(context.resources.displayMetrics.density, fill, { radius.dp() }, outline, strokeColor)
    fun shape(context: Context, fill: NativeColorRole, radius: Int, outline: Boolean? = null, strokeColor: NativeColorRole = NativeColorRole.BORDER): GradientDrawable =
        NativeThemeShape(context.resources.displayMetrics.density, fill, { radius }, outline, strokeColor)
    fun shape(context: Context, fill: Int, radius: Int = containerRadius, outline: Boolean = true, strokeColor: Int = border) = GradientDrawable().apply {
        setColor(fill); cornerRadius = context.moteDp(radius).toFloat()
        if (outline) setStroke(context.moteDp(MoteTheme.borderWidth), strokeColor)
    }
    fun clickable(context: Context, fill: NativeColorRole = NativeColorRole.SURFACE, radius: NativeRadiusRole = NativeRadiusRole.CONTAINER, outline: Boolean? = null, strokeColor: NativeColorRole = NativeColorRole.BORDER) = RippleDrawable(
        ColorStateList.valueOf(Color.argb(32, Color.red(accent), Color.green(accent), Color.blue(accent))), shape(context, fill, radius, outline, strokeColor), shape(context, NativeColorRole.SURFACE, radius, false)
    )
    fun clickable(context: Context, fill: NativeColorRole, radius: Int, outline: Boolean? = null, strokeColor: NativeColorRole = NativeColorRole.BORDER) = RippleDrawable(
        ColorStateList.valueOf(Color.argb(32, Color.red(accent), Color.green(accent), Color.blue(accent))), shape(context, fill, radius, outline, strokeColor), shape(context, NativeColorRole.SURFACE, radius, false)
    )
    fun clickable(context: Context, fill: Int, radius: Int = containerRadius, outline: Boolean = true, strokeColor: Int = border) = RippleDrawable(
        ColorStateList.valueOf(Color.argb(32, Color.red(accent), Color.green(accent), Color.blue(accent))), shape(context, fill, radius, outline, strokeColor), shape(context, NativeColorRole.SURFACE, radius, false)
    )

    enum class ButtonRole { PRIMARY, SECONDARY, DANGER, TEXT }

    fun button(button: Button, primary: Boolean = false, radius: Int = actionRadius) = action(button, if (primary) ButtonRole.PRIMARY else ButtonRole.SECONDARY, radius)

    fun action(button: Button, role: ButtonRole = ButtonRole.SECONDARY, radius: Int = actionRadius, applyPadding: Boolean = true): Button = button.apply {
        NativePresentationStyles.remember(this, "action") { action(it as Button, role, MoteTheme.radiusPill, false) }
        val primary = role == ButtonRole.PRIMARY
        isAllCaps = false; type(this, NativeFontRole.ACTION, medium = true); minHeight = context.moteDp(MoteTheme.controlHeight)
        minimumHeight = minHeight; elevation = 0f; stateListAnimator = null
        val label = when (role) { ButtonRole.PRIMARY -> MoteTheme.primaryInk; ButtonRole.DANGER -> MoteTheme.danger; else -> ink }
        setTextColor(ColorStateList(arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()), intArrayOf(muted, label)))
        setTag(R.id.mote_primary, primary)
        setTag(R.id.mote_button_role, role)
        backgroundTintList = null; background = android.graphics.drawable.StateListDrawable().apply {
            addState(intArrayOf(-android.R.attr.state_enabled), shape(context, if (role == ButtonRole.TEXT) NativeColorRole.TRANSPARENT else NativeColorRole.FILL, radius, false))
            addState(intArrayOf(), clickable(context, when (role) { ButtonRole.PRIMARY -> NativeColorRole.PRIMARY_BACKGROUND; ButtonRole.TEXT -> NativeColorRole.TRANSPARENT; else -> NativeColorRole.FILL }, radius, false))
        }
        if (applyPadding) setPadding(context.moteDp(MoteTheme.spacePanel), context.moteDp(MoteTheme.spaceInline), context.moteDp(MoteTheme.spacePanel), context.moteDp(MoteTheme.spaceInline))
    }

    private fun inputColors(field: EditText) = field.apply {
        highlightColor = MoteTheme.tint; setHintTextColor(MoteTheme.muted)
        // Native text editing drawables are retained by the View; retint them in place.
        listOf(textCursorDrawable, textSelectHandle, textSelectHandleLeft, textSelectHandleRight).filterNotNull().forEach { it.mutate().setTint(MoteTheme.accent) }
    }
    /** Field surface: resting control border, or a 2dp accent ring when focused (Base canvas). */
    fun fieldShape(context: Context, focused: Boolean): GradientDrawable =
        if (focused) shape(context,NativeColorRole.SURFACE,NativeRadiusRole.CONTROL,true,NativeColorRole.ACCENT).apply { setStroke(context.moteDp(2*MoteTheme.borderWidth),NativeColorRole.ACCENT.color()) }
        else shape(context,NativeColorRole.SURFACE,NativeRadiusRole.CONTROL,true,NativeColorRole.CONTROL_BORDER)
    private fun inputBackground(field:EditText) {
        field.backgroundTintList=null
        field.background=android.graphics.drawable.StateListDrawable().apply {
            addState(intArrayOf(-android.R.attr.state_enabled),shape(field.context,NativeColorRole.BACKGROUND,NativeRadiusRole.CONTROL,true,NativeColorRole.CONTROL_BORDER))
            addState(intArrayOf(android.R.attr.state_focused),fieldShape(field.context,focused=true))
            addState(intArrayOf(),fieldShape(field.context,focused=false))
        }
    }
    fun field(field: EditText): EditText = field.apply {
        NativePresentationStyles.remember(this,"field") { value -> (value as EditText).apply {
            MoteUi.textColor(this,NativeColorRole.INK);inputColors(this);inputBackground(this);minimumHeight=context.moteDp(MoteTheme.controlHeight)
        } }
        textColor(this,NativeColorRole.INK);inputColors(this);type(this,NativeFontRole.BODY);inputBackground(this)
        setPadding(context.moteDp(MoteTheme.spacePanel),context.moteDp(MoteTheme.spaceItem),context.moteDp(MoteTheme.spacePanel),context.moteDp(MoteTheme.spaceItem))
        minimumHeight=context.moteDp(MoteTheme.controlHeight)
    }

    fun select(spinner: Spinner): Spinner = spinner.apply {
        NativePresentationStyles.remember(this, "select") { select(it as Spinner) }
        val existing = adapter
        if (existing != null && existing !is NativeSpinnerAdapter) {
            val selected = selectedItemPosition
            adapter = NativeSpinnerAdapter(existing)
            if (selected >= 0) setSelection(selected)
        }
        backgroundTintList = null
        background = android.graphics.drawable.LayerDrawable(arrayOf(
            shape(context, NativeColorRole.SURFACE, NativeRadiusRole.CONTROL, true, NativeColorRole.CONTROL_BORDER),
            MoteNavigationIcon(context, "dropdown", false)
        )).apply {
            setLayerSize(1, context.moteDp(20), context.moteDp(20))
            setLayerGravity(1, Gravity.END or Gravity.CENTER_VERTICAL)
            setLayerInset(1, 0, 0, context.moteDp(MoteTheme.spaceInline), 0)
        }
        setPadding(context.moteDp(MoteTheme.spaceInline), 0, context.moteDp(36), 0)
        minimumHeight = context.moteDp(MoteTheme.controlHeight)
        setPopupBackgroundDrawable(shape(context, NativeColorRole.SURFACE_RAISED))
    }

    fun styleSelects(view: View) {
        if (view is Spinner) select(view)
        else {
            if (view is CompoundButton) compound(view)
            if (view is ProgressBar) progress(view)
            if (view is ViewGroup) for (index in 0 until view.childCount) styleSelects(view.getChildAt(index))
        }
    }
    private fun compound(view: CompoundButton) { NativePresentationStyles.bind(view, "compound") { value -> (value as CompoundButton).apply {
        setTextColor(enabledColors(MoteTheme.ink)); type(this, NativeFontRole.BODY); buttonTintList = enabledColors(MoteTheme.accent); minHeight = context.moteDp(MoteTheme.controlHeight)
    } } }
    private fun progress(view: ProgressBar) { NativePresentationStyles.bind(view, "progress") { value -> (value as ProgressBar).apply {
        indeterminateTintList = ColorStateList.valueOf(MoteTheme.accent); progressTintList = ColorStateList.valueOf(MoteTheme.accent)
    } } }

    /** A selected scope or retention choice must remain fully readable, including at 130%. */
    fun choiceAdapter(context: Context, labels: List<String>) = object : ArrayAdapter<String>(context, android.R.layout.simple_spinner_dropdown_item, labels) {
        private fun present(view: View, popup: Boolean): View = view.apply {
            (this as? TextView)?.let {
                type(it, NativeFontRole.BODY); textColor(it, NativeColorRole.INK)
                if(popup) MoteUi.backgroundColor(it, NativeColorRole.SURFACE_RAISED) else NativePresentationStyles.bind(it,"background-color") { selected -> selected.setBackgroundColor(Color.TRANSPARENT) }
                it.isSingleLine = false; it.maxLines = Int.MAX_VALUE; it.ellipsize = null
                it.gravity = Gravity.CENTER_VERTICAL; it.minHeight = context.moteDp(MoteTheme.controlHeight)
                it.setPadding(context.moteDp(MoteTheme.spaceInline), context.moteDp(MoteTheme.spaceInline), context.moteDp(MoteTheme.spaceInline), context.moteDp(MoteTheme.spaceInline))
            }
        }
        override fun getView(position: Int, convertView: View?, parent: ViewGroup): View = present(super.getView(position, convertView, parent),false)
        override fun getDropDownView(position: Int, convertView: View?, parent: ViewGroup): View = present(super.getDropDownView(position, convertView, parent),true)
    }

    /** Set line behavior before inputType: setSingleLine replaces password transformation. */
    fun textInput(field: EditText, type: Int, multiline: Boolean = false) = field.apply {
        setSingleLine(!multiline)
        if (multiline) { minLines = 2; gravity = Gravity.TOP }
        inputType = if (multiline) android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE else type
        // Password input applies a platform monospace face; retain masking and the shared type face.
        typeface = Typeface.create(MoteTheme.fontFamily(false), Typeface.NORMAL)
    }

    /** Apply the same controls to dynamic native lists and dialog forms. */
    fun styleTree(view: View) {
        when (view) {
            is Spinner -> select(view)
            // A compact action already owns a padded touch target around its visual label.
            is Button -> if (view !is CompoundButton && !NativePresentationStyles.hasRole(view, "small-button")) {
                action(view, view.getTag(R.id.mote_button_role) as? ButtonRole ?: if (view.getTag(R.id.mote_primary) == true) ButtonRole.PRIMARY else ButtonRole.SECONDARY)
                (view.layoutParams as? LinearLayout.LayoutParams)?.let {
                    // A bottom margin in a vertically centered horizontal row shifts
                    // the child above its parent and clips its top border.
                    it.bottomMargin = if ((view.parent as? LinearLayout)?.orientation == LinearLayout.VERTICAL) view.context.moteDp(8) else 0
                }
                // The native dialog bar bottom-aligns actions. Baseline alignment also
                // subtracts the custom bottom margin, moving their top into its padding.
                if (view.id in setOf(android.R.id.button1, android.R.id.button2, android.R.id.button3))
                    (view.parent as? LinearLayout)?.isBaselineAligned = false
            }
            is EditText -> field(view)
            is ProgressBar -> progress(view)
            is CheckedTextView -> {
                type(view, NativeFontRole.BODY); textColor(view, NativeColorRole.INK)
                NativePresentationStyles.bind(view, "checkmark") { (it as CheckedTextView).checkMarkTintList = ColorStateList.valueOf(MoteTheme.accent) }
            }
            is TextView -> if (view.getTag(R.id.mote_type) == null) {
                val dialogTitle = view.resources.getIdentifier("alertTitle", "id", "android")
                type(view, if (view.id == dialogTitle) NativeFontRole.TITLE_MOBILE else NativeFontRole.BODY, view.id == dialogTitle)
                textColor(view, NativeColorRole.INK)
            }
        }
        if (view is CompoundButton) compound(view)
        if (view is ViewGroup) for (index in 0 until view.childCount) styleTree(view.getChildAt(index))
    }
}

/** Native adapters retain their data and selection semantics while the provider owns presentation. */
private class NativeSpinnerAdapter(private val delegate: SpinnerAdapter) : SpinnerAdapter by delegate {
    private fun present(view: View, popup: Boolean): View = view.apply {
        if (this is TextView) {
            MoteUi.type(this); MoteUi.textColor(this, NativeColorRole.INK)
            if(popup) MoteUi.backgroundColor(this, NativeColorRole.SURFACE_RAISED) else NativePresentationStyles.bind(this,"background-color") { selected -> selected.setBackgroundColor(Color.TRANSPARENT) }
            minHeight = context.moteDp(MoteTheme.controlHeight)
            isSingleLine = false; maxLines = Int.MAX_VALUE; ellipsize = null
        }
    }
    override fun getView(position: Int, convertView: View?, parent: ViewGroup): View = present(delegate.getView(position, convertView, parent),false)
    override fun getDropDownView(position: Int, convertView: View?, parent: ViewGroup): View = present(delegate.getDropDownView(position, convertView, parent),true)
}

fun Context.moteDp(value: Int) = (value * resources.displayMetrics.density).toInt()

/** Line icons come from the shared lucide-family vector set; tint follows the active role. */
class MoteNavigationIcon(context: Context, kind: String, private val active: Boolean) : Drawable() {
    private val size = context.moteDp(23)
    private val glyph = checkNotNull(context.getDrawable(MoteGlyph.forKind(kind).drawable))
    override fun getIntrinsicWidth() = size
    override fun getIntrinsicHeight() = size
    override fun draw(canvas: Canvas) {
        glyph.setTint(if (active) MoteTheme.accent else MoteTheme.muted)
        glyph.bounds = bounds; glyph.draw(canvas)
    }
    override fun setAlpha(alpha: Int) { glyph.alpha = alpha }
    override fun setColorFilter(colorFilter: ColorFilter?) { glyph.colorFilter = colorFilter }
    @Deprecated("Drawable opacity") override fun getOpacity() = PixelFormat.TRANSLUCENT
}

/** The phone home keeps Ask and the quick records in the thumb zone; management and detail pages have no persistent tabs. */
class MotePrimaryNavigation(private val activity: Activity, private val onSelect: (MotePrimaryTab) -> Unit) : NativeDockedNavigation(activity) {
    private var selected = MotePrimaryTab.HOME
    private var hasDraft = false
    private var navigationBarInset = 0
    private lateinit var record: LinearLayout
    private lateinit var recordLabel: TextView
    init { setWillNotDraw(false); refreshPresentation() }
    /** The dock surface owns its own bottom inset instead of leaving a background strip below it. */
    override fun navigationBarInset(value: Int) {
        if (navigationBarInset == value) return
        navigationBarInset = value
        applyDockPadding()
    }
    private fun applyDockPadding() {
        setPadding(activity.moteDp(16), activity.moteDp(12), activity.moteDp(16), activity.moteDp(24) + navigationBarInset)
    }
    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val line = Paint().apply { color = NativeColorRole.HAIR.color(); strokeWidth = resources.displayMetrics.density }
        canvas.drawLine(0f, 0f, width.toFloat(), 0f, line)
    }
    override fun refreshPresentation() {
        removeAllViews()
        orientation = VERTICAL; isBaselineAligned = false
        // H02: a full-width Ask capsule, then the ink record action and the two icon-only capture entries.
        applyDockPadding()
        MoteUi.backgroundColor(this, NativeColorRole.SURFACE)
        contentDescription = MoteI18n.text("记录与提问")
        val ask = LinearLayout(activity).apply {
            tag = "home-ask-action"; gravity = Gravity.CENTER; minimumHeight = activity.moteDp(MoteTheme.controlHeight)
            background = MoteUi.clickable(activity, NativeColorRole.FILL, NativeRadiusRole.PILL, false)
            contentDescription = MoteI18n.text("问一问"); isFocusable = true
            setOnClickListener { onSelect(MotePrimaryTab.ASK) }
        }
        ask.addView(MoteComponents.icon(activity, MoteGlyph.ASK, NativeColorRole.INK, 20),
            LayoutParams(activity.moteDp(20), activity.moteDp(20)).apply { marginEnd = activity.moteDp(8) })
        ask.addView(TextView(activity).apply {
            text = MoteI18n.text("问一问"); MoteUi.type(this, NativeFontRole.BODY, medium = true); MoteUi.textColor(this, NativeColorRole.INK)
        }, LayoutParams(-2, -2))
        addView(ask, LayoutParams(-1, activity.moteDp(MoteTheme.controlHeight)))
        // Off-screen moments are recorded by hand; on-screen content is already covered by background capture.
        val actions = LinearLayout(activity).apply { orientation = HORIZONTAL; isBaselineAligned = false }
        record = LinearLayout(activity).apply {
            orientation = HORIZONTAL; gravity = Gravity.CENTER; tag = "home-record-action"
            minimumHeight = activity.moteDp(MoteTheme.controlHeight); setPadding(activity.moteDp(16), 0, activity.moteDp(16), 0)
            background = MoteUi.clickable(activity, NativeColorRole.PRIMARY_BACKGROUND, NativeRadiusRole.PILL, false)
            isFocusable = true; setOnClickListener { activity.openRecordEditor() }
        }
        record.addView(MoteComponents.icon(activity, MoteGlyph.COMPOSE, NativeColorRole.PRIMARY_INK, 20),
            LayoutParams(activity.moteDp(20), activity.moteDp(20)).apply { marginEnd = activity.moteDp(8) })
        recordLabel = TextView(activity).apply {
            MoteUi.type(this, NativeFontRole.BODY, medium = true); MoteUi.textColor(this, NativeColorRole.PRIMARY_INK)
        }
        record.addView(recordLabel, LayoutParams(-2, -2))
        actions.addView(record, LayoutParams(0, activity.moteDp(MoteTheme.controlHeight), 1f))
        TabFrame.captureEntries.forEach { entry ->
            val glyph = when (entry) { MoteQuickEntry.PHOTO -> MoteGlyph.CAMERA; MoteQuickEntry.AUDIO -> MoteGlyph.MIC; else -> error("Unexpected capture entry: ${entry.id}") }
            val quick = MoteComponents.iconButton(activity, glyph, entry.labelKey, MoteIconButtonStyle.FILLED) {
                activity.openRecordEditor(media = TabFrame.startMedia(entry))
            }
            quick.tag = "home-${entry.id}-action"
            actions.addView(quick, LayoutParams(activity.moteDp(MoteTheme.controlHeight), activity.moteDp(MoteTheme.controlHeight)).apply {
                marginStart = activity.moteDp(8)
            })
        }
        addView(actions, LayoutParams(-1, activity.moteDp(MoteTheme.controlHeight)).apply { topMargin = activity.moteDp(10) })
        updateDraft(hasDraft); select(selected)
    }
    fun updateDraft(value: Boolean) {
        hasDraft = value
        recordLabel.text = TabFrame.recordLabel(value)
        record.contentDescription = recordLabel.text
    }
    fun select(tab: MotePrimaryTab) { selected = tab; visibility = if (tab == MotePrimaryTab.HOME) VISIBLE else GONE }
}

fun Activity.openMoteLocalPage(page: String) {
    startActivity(Intent(this, MainActivity::class.java).putExtra("page", page)
        .putExtra(MainActivity.EXTRA_RETURN_TO_CALLER,
            Page.requested(page) !in setOf(Page.ASK, Page.FEED, Page.IDEAS, Page.GOALS, Page.LIBRARY)))
}

fun Activity.openMotePrimary(tab: MotePrimaryTab) {
    openMoteLocalPage(tab.localPage)
}

private fun Activity.detailTab(): MotePrimaryTab? = when (this) {
    is MainActivity, is CentralActivity -> null
    is CaptureRecordsActivity, is FileContentActivity -> MotePrimaryTab.LIBRARY
    is SourcesActivity, is FileTaskActivity, is ConnectionActivity -> MotePrimaryTab.SOURCES
    else -> MotePrimaryTab.LIBRARY
}

fun Activity.moteDetailPage(
    primary: MotePrimaryTab? = detailTab(),
    title: String? = null,
    headerAction: View? = null,
    maxWidthDp: Int = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP,
    avoidVerticalHinge: Boolean = true,
    onBack: () -> Unit = { finish() },
): LinearLayout =
    moteDetailPageContent(primary, title, headerAction, maxWidthDp, avoidVerticalHinge, onBack) { body ->
        AdaptiveScrollView(this, maxContentWidthDp = maxWidthDp, avoidVerticalHinge = avoidVerticalHinge).apply {
            isFillViewport = true
            addView(body)
        }
    }

internal fun Activity.moteDetailPageContent(
    primary: MotePrimaryTab? = detailTab(),
    title: String? = null,
    headerAction: View? = null,
    maxWidthDp: Int = AdaptiveWindowState.DEFAULT_READABLE_MAX_WIDTH_DP,
    avoidVerticalHinge: Boolean = true,
    onBack: () -> Unit = { finish() },
    buildContent: (LinearLayout) -> View,
): LinearLayout {
    val body = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(moteDp(MoteTheme.spacePage), moteDp(MoteTheme.spaceItem), moteDp(MoteTheme.spacePage), moteDp(MoteTheme.spaceGroup))
    }
    val root = NativeAppShell(this).apply { moteInsets() }
    val header = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL; minimumHeight = moteDp(if (title == null) 66 else 48) }
    header.addView(if (title == null) TextView(this).apply {
        text = MoteI18n.text("返回上级")
        moteGlyph(MoteGlyph.BACK, NativeColorRole.MUTED, 20, atStart = true)
        MoteUi.type(this, NativeFontRole.ACTION); MoteUi.textColor(this, NativeColorRole.MUTED)
        gravity = Gravity.CENTER_VERTICAL; minHeight = moteDp(48)
        setPadding(moteDp(16), moteDp(4), moteDp(16), moteDp(4))
        tag = "local-back"
        contentDescription = MoteI18n.text("返回上一页"); isFocusable = true; setOnClickListener { onBack() }
    } else MoteComponents.iconButton(this, MoteGlyph.BACK, MoteI18n.text("返回上一页")) { onBack() }, if (title == null) LinearLayout.LayoutParams(0, -2, 1f) else LinearLayout.LayoutParams(moteDp(48), moteDp(48)).apply { marginStart = moteDp(6) })
    if (title != null) header.addView(TextView(this).apply {
        text = title; tag = "detail-title"; MoteUi.type(this, NativeFontRole.APPBAR, medium = true); MoteUi.textColor(this, NativeColorRole.INK)
        setPadding(0, moteDp(MoteTheme.spaceInline), moteDp(MoteTheme.spaceInline), moteDp(MoteTheme.spaceInline))
    }, LinearLayout.LayoutParams(0, -2, 1f))
    headerAction?.let { header.addView(it, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = moteDp(20) }) }
    val headerHost = AdaptiveContentFrame(this, maxWidthDp = maxWidthDp, avoidVerticalHinge = avoidVerticalHinge).apply {
        addView(header, FrameLayout.LayoutParams(-1, -2))
    }
    root.header(headerHost)
    root.content(buildContent(body))
    setContentView(root)
    return body
}

/** Dynamic dialogs use the same fields/buttons and outside-field keyboard dismissal. */
class MoteDialogBuilder(context: Context) : android.app.AlertDialog.Builder(context) {
    /** A custom input gets no horizontal inset from the platform alert panel. */
    fun setField(field: EditText): MoteDialogBuilder = apply {
        val side = context.moteDp(20)
        val gap = context.moteDp(MoteTheme.spaceInline)
        setView(FrameLayout(context).apply {
            setPadding(side, gap, side, gap)
            addView(field, FrameLayout.LayoutParams(-1, -2))
        })
    }

    override fun create(): android.app.AlertDialog = super.create().also { dialog ->
        dialogs.add(java.lang.ref.WeakReference(dialog))
        val window = dialog.window ?: return@also
        window.decorView.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
        override fun onViewDetachedFromWindow(view: View) = Unit
        override fun onViewAttachedToWindow(view: View) {
        window.setBackgroundDrawable(MoteUi.shape(context, NativeColorRole.SURFACE_RAISED, NativeRadiusRole.PANEL))
        MoteUi.styleTree(window.decorView)
        // Some platform dialogs wrap stacked actions in a ScrollView whose
        // minimum height reserves only one action. Keep every styled action
        // visible and let the existing message area take the remaining height.
        val actions = listOf(android.content.DialogInterface.BUTTON_POSITIVE, android.content.DialogInterface.BUTTON_NEGATIVE,
            android.content.DialogInterface.BUTTON_NEUTRAL).mapNotNull(dialog::getButton).firstOrNull()?.parent as? View
        val panel = actions?.parent as? ScrollView
        fun reserveActions() {
            if (panel == null || actions == null) return
            val required = actions.measuredHeight + panel.paddingTop + panel.paddingBottom
            if (required > 0 && panel.minimumHeight != required) {
                panel.minimumHeight = required
                // A request raised from the child's layout can be suppressed
                // during the dialog's second layout pass. Queue the real pass.
                panel.post { panel.requestLayout() }
            }
        }
        actions?.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> reserveActions() }
        reserveActions()
        val original = window.callback
        window.callback = object : android.view.Window.Callback by original {
            override fun dispatchTouchEvent(event: android.view.MotionEvent): Boolean {
                if (event.action == android.view.MotionEvent.ACTION_DOWN) {
                    val field = window.currentFocus as? EditText
                    if (field != null) {
                        val bounds = android.graphics.Rect(); field.getGlobalVisibleRect(bounds)
                        if (!bounds.contains(event.rawX.toInt(), event.rawY.toInt())) {
                            field.clearFocus()
                            context.getSystemService(android.view.inputmethod.InputMethodManager::class.java).hideSoftInputFromWindow(field.windowToken, 0)
                        }
                    }
                }
                return original.dispatchTouchEvent(event)
            }
        }
        }
        })
    }
    companion object {
        private val dialogs = mutableListOf<java.lang.ref.WeakReference<android.app.AlertDialog>>()
        fun refreshOwned(activity: Activity) {
            dialogs.removeAll { it.get() == null }
            dialogs.mapNotNull { it.get() }.filter { it.isShowing }.forEach { dialog ->
                var owner: Context = dialog.context
                while (owner is android.content.ContextWrapper && owner !is Activity && owner.baseContext !== owner) owner = owner.baseContext
                if (owner === activity) dialog.window?.let { window ->
                    window.setBackgroundDrawable(MoteUi.shape(activity, NativeColorRole.SURFACE_RAISED, NativeRadiusRole.PANEL))
                    NativePresentationStyles.refresh(window.decorView)
                }
            }
        }
    }

}

/** Every Add entry uses this same action set and real native flows. */
enum class MoteAddAction(val titleKey: String, val subtitleKey: String, val icon: String) {
    FOLDER("同步文件夹", "持续收集文件夹里的新内容与修改", "folder"),
    FILE("导入文件", "导入一次，不跟踪后续修改。", "import"),
    SCREEN("记录屏幕", "先选择应用范围，再按需授权", "capture"),
    NOTE("记录", "离线也能留下想法与片段", "notes"),
    FEISHU("连接飞书文档", "由中央收集文档与活动线索", "library")
}
fun Activity.openMoteAdd(action: MoteAddAction) {
    if (this is MainActivity) { addContent(action); return }
    when (action) {
        MoteAddAction.FOLDER, MoteAddAction.FILE -> startActivity(Intent(this, FileTaskActivity::class.java).putExtra("addAction", action.name))
        MoteAddAction.SCREEN -> openMoteLocalPage("PRIVACY")
        MoteAddAction.NOTE -> openRecordEditor()
        MoteAddAction.FEISHU -> startActivity(Intent(this, CentralActivity::class.java).putExtra("page", "lark"))
    }
}
fun Activity.showMoteAddActions() {
    MoteDialogBuilder(this).setTitle(MoteI18n.text("添加内容"))
        .setItems(MoteAddAction.entries.map { MoteI18n.text(it.titleKey) }.toTypedArray()) { _, index -> openMoteAdd(MoteAddAction.entries[index]) }
        .setNegativeButton(MoteI18n.text("取消"), null).show()
}

// U07: declarative plugin surface — maps a strictly-parsed spec into real
// Views. Only declared command actions can fire; the invoker carries the
// same revision the DOMAIN issued.
fun Context.workspaceSpecView(
    spec: dev.mote.collector.plugins.WorkspaceSpec,
    data: org.json.JSONObject,
    label: (String) -> String,
    busy: () -> Boolean,
    onCommand: (String, org.json.JSONObject) -> Unit,
    onItem: ((String, org.json.JSONObject) -> Unit)? = null,
): LinearLayout {
    val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    fun surfaceCard(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = MoteUi.shape(this@workspaceSpecView, NativeColorRole.SURFACE, NativeRadiusRole.CONTAINER, outline = true)
    }.also { body.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(10) }) }
    fun sectionHeading(title: String) {
        body.addView(TextView(this).apply {
            text = title
            MoteUi.type(this, NativeFontRole.SECTION, medium = true)
            MoteUi.textColor(this, NativeColorRole.INK)
        }, LinearLayout.LayoutParams(-1, -2).apply { topMargin = moteDp(12); bottomMargin = moteDp(6) })
    }
    fun hairline(parent: LinearLayout) {
        parent.addView(View(this).apply { MoteUi.backgroundColor(this, NativeColorRole.HAIR) }, LinearLayout.LayoutParams(-1, moteDp(1).coerceAtLeast(1)))
    }
    for (component in spec.components) when (component) {
        is dev.mote.collector.plugins.WorkspaceBlock.Status -> {
            val card = surfaceCard()
            card.addView(TextView(this).apply {
                text = component.textKey?.let(label) ?: component.state.name.lowercase()
                MoteUi.type(this, NativeFontRole.SUPPORT)
                MoteUi.textColor(this, if (component.state == dev.mote.collector.plugins.WorkspaceStatusState.ERROR) NativeColorRole.DANGER else NativeColorRole.MUTED)
                setPadding(moteDp(14), moteDp(12), moteDp(14), moteDp(12))
            })
        }
        is dev.mote.collector.plugins.WorkspaceBlock.Listing -> {
            val heading = label(component.itemKey)
            if (heading.isNotBlank() && heading != component.itemKey) sectionHeading(heading)
            val card = surfaceCard()
            val items = data.optJSONArray(component.itemKey) ?: org.json.JSONArray()
            if (items.length() == 0) {
                card.addView(TextView(this).apply {
                    text = label("empty")
                    MoteUi.type(this, NativeFontRole.SUPPORT)
                    MoteUi.textColor(this, NativeColorRole.MUTED)
                    setPadding(moteDp(14), moteDp(12), moteDp(14), moteDp(12))
                })
            }
            for (i in 0 until items.length()) {
                val row = items.optJSONObject(i) ?: continue
                if (i > 0) hairline(card)
                val summary = component.fields.joinToString(" · ") { f -> label(f.labelKey ?: f.key) + " " + (row.opt(f.key)?.takeUnless { it === org.json.JSONObject.NULL }?.toString() ?: "—") }
                val rowView = TextView(this).apply {
                    text = summary
                    MoteUi.type(this, NativeFontRole.ACTION)
                    MoteUi.textColor(this, NativeColorRole.INK)
                    setLineSpacing(moteDp(2).toFloat(), 1f)
                    setPadding(moteDp(14), moteDp(12), moteDp(14), moteDp(12))
                    if (onItem != null) {
                        isClickable = true
                        isFocusable = true
                        contentDescription = summary
                        background = MoteUi.clickable(this@workspaceSpecView, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTROL, outline = false)
                        setOnClickListener { if (!busy()) onItem(component.itemKey, row) }
                    }
                }
                card.addView(rowView, LinearLayout.LayoutParams(-1, -2))
            }
        }
        is dev.mote.collector.plugins.WorkspaceBlock.Detail -> {
            val card = surfaceCard()
            component.fields.forEachIndexed { index, f ->
                if (index > 0) hairline(card)
                val value = data.opt(f.key)?.takeUnless { it === org.json.JSONObject.NULL }?.toString()?.takeIf(String::isNotBlank) ?: "—"
                card.addView(TextView(this).apply {
                    text = label(f.labelKey ?: f.key) + " " + value
                    MoteUi.type(this, NativeFontRole.ACTION)
                    MoteUi.textColor(this, NativeColorRole.INK)
                    setPadding(moteDp(14), moteDp(11), moteDp(14), moteDp(11))
                }, LinearLayout.LayoutParams(-1, -2))
            }
        }
        is dev.mote.collector.plugins.WorkspaceBlock.Form -> {
            val card = surfaceCard().apply { setPadding(moteDp(14), moteDp(12), moteDp(14), moteDp(12)) }
            val inputs = component.fields.map { f ->
                if (f.input == "boolean") CheckBox(this).apply {
                    text = label(f.labelKey ?: f.key)
                    MoteUi.type(this, NativeFontRole.ACTION)
                    MoteUi.textColor(this, NativeColorRole.INK)
                    card.addView(this, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(8) })
                } to f
                else MoteUi.field(EditText(this).apply {
                    hint = label(f.labelKey ?: f.key)
                    if (f.input == "number") inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_FLAG_DECIMAL
                }).also {
                    card.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = moteDp(8) })
                } to f
            }
            component.submitCommand?.let { command ->
                // The same android-free dispatch the JVM tests exercise:
                // Ready is the only path to onCommand, Rejected marks the
                // offending control, Busy reads nothing and submits nothing.
                card.addView(MoteUi.button(Button(this).apply { text = label(command); isEnabled = !busy(); setOnClickListener {
                    when (val outcome = dev.mote.collector.plugins.WorkspaceSubmit.dispatch(component.fields, { f ->
                        inputs.firstOrNull { it.second === f }?.first?.let { view ->
                            if (f.input == "boolean") (view as CheckBox).isChecked else (view as EditText).text.toString()
                        }
                    }, busy)) {
                        is dev.mote.collector.plugins.WorkspaceFormSubmit.Ready -> onCommand(command, outcome.input)
                        is dev.mote.collector.plugins.WorkspaceFormSubmit.Rejected -> inputs.getOrNull(outcome.index)?.first?.let { view ->
                            if (view is EditText) view.error = label(view.hint?.toString() ?: outcome.field)
                            view.requestFocus()
                        }
                        dev.mote.collector.plugins.WorkspaceFormSubmit.Busy -> Unit
                    }
                } }, primary = true), LinearLayout.LayoutParams(-1, -2).apply { topMargin = moteDp(4) })
            }
        }
        is dev.mote.collector.plugins.WorkspaceBlock.Action -> body.addView(MoteUi.button(Button(this).apply {
            text = component.labelKey?.let(label) ?: component.command
            isEnabled = !busy()
            // Actions share the same production gate (zero-field dispatch).
            setOnClickListener {
                if (dev.mote.collector.plugins.WorkspaceSubmit.dispatch(emptyList(), { null }, busy) is dev.mote.collector.plugins.WorkspaceFormSubmit.Ready)
                    onCommand(component.command, org.json.JSONObject())
            }
        }), LinearLayout.LayoutParams(-1, -2).apply { topMargin = moteDp(8); bottomMargin = moteDp(8) })
    }
    return body
}
