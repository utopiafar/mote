package dev.mote.collector

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView

/** Secondary in-page choices. Selection is presentation only; the host owns routes and data. */
internal class NativeSectionTabs(context: Context, choices: List<Pair<String, String>>, identity: String, private val changed: (String) -> Unit, private val choiceStyle:Boolean=false) : LinearLayout(context) {
    private val linePaint = Paint()
    private val entries = choices.map { (id, label) -> id to TextView(context).apply {
        text = MoteI18n.text(label); contentDescription = text; tag = identity + ":" + id
        gravity = Gravity.CENTER; minHeight = context.moteDp(MoteTheme.controlHeight); isFocusable = true
        minWidth = context.moteDp(MoteTheme.controlHeight)
        if (!choiceStyle) background = MoteUi.clickable(context, NativeColorRole.TRANSPARENT, NativeRadiusRole.CONTROL, false)
        setPadding(context.moteDp(if(choiceStyle)11 else 0),context.moteDp(if(choiceStyle)7 else 8),context.moteDp(if(choiceStyle)11 else 0),context.moteDp(if(choiceStyle)7 else 11))
        MoteUi.type(this,if(choiceStyle)11 else 13,medium=true)
        setOnClickListener { changed(id) }
    } }
    init {
        orientation = HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; tag = identity
        setWillNotDraw(false)
        entries.forEachIndexed { index, (_, view) -> addView(view,LayoutParams(-2,-2).apply { if(index<entries.lastIndex)marginEnd=context.moteDp(if(choiceStyle)6 else 22) }) }
    }
    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (choiceStyle) return
        linePaint.color = MoteTheme.divider
        canvas.drawRect(0f, height - context.moteDp(1).toFloat(), width.toFloat(), height.toFloat(), linePaint)
    }
    override fun dispatchDraw(canvas: Canvas) {
        super.dispatchDraw(canvas)
        if (choiceStyle) return
        val selected = entries.firstOrNull { it.second.isSelected }?.second ?: return
        linePaint.color = MoteTheme.accent
        canvas.drawRect(selected.left.toFloat(), selected.bottom - context.moteDp(2).toFloat(),
            selected.right.toFloat(), selected.bottom.toFloat(), linePaint)
    }
    fun select(value: String) {
        invalidate()
        entries.forEach { (id, view) ->
            view.isSelected=id==value
            MoteUi.textColor(view,if(choiceStyle&&view.isSelected)NativeColorRole.ACCENT else if(view.isSelected)NativeColorRole.INK else NativeColorRole.MUTED)
            if (choiceStyle) NativePresentationStyles.bind(view, "location-choice") { node ->
                node.background = MoteUi.clickable(context, if (node.isSelected) NativeColorRole.TINT else NativeColorRole.SURFACE,
                    NativeRadiusRole.CONTROL, true, if (node.isSelected) NativeColorRole.ACCENT else NativeColorRole.BORDER)
            }
            view.invalidate()
        }
    }
}
