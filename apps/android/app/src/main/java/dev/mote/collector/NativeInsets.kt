package dev.mote.collector

import android.os.Build
import android.view.View
import android.view.WindowInsets

/**
 * Applies system-bar insets. The main shell asks for the top-bar variant: the platform
 * status-bar frame can also reserve a tall display cutout, while the 56dp bar keeps its
 * interactive content below that cutout and only needs the design's 36dp top area.
 */
fun View.moteInsets(topBar: Boolean = false) {
    val left = paddingLeft; val top = paddingTop; val right = paddingRight; val bottom = paddingBottom
    setOnApplyWindowInsetsListener { view, insets ->
        if (Build.VERSION.SDK_INT >= 30) {
            val bars = insets.getInsets(WindowInsets.Type.systemBars())
            val cutout = insets.getInsets(WindowInsets.Type.displayCutout())
            val ime = insets.getInsets(WindowInsets.Type.ime())
            val safeLeft = maxOf(bars.left, cutout.left)
            val safeTop = maxOf(bars.top, cutout.top)
            val safeRight = maxOf(bars.right, cutout.right)
            val safeBottom = maxOf(bars.bottom, cutout.bottom)
            // Target 35+ draws edge-to-edge: adjustResize alone does not move content above the keyboard.
            // On wide/foldable displays with a corner camera hole (e.g., Pixel Fold inner display),
            // clear the corner cutout height so trailing app-bar buttons never collide with the lens.
            val cornerTopCutout = insets.displayCutout?.boundingRectTop?.let { rect ->
                if (rect.isEmpty) false
                else {
                    val winW = view.width.takeIf { it > 0 } ?: view.resources.displayMetrics.widthPixels
                    winW > 0 && (rect.left < winW / 4 || rect.right > (winW * 3) / 4)
                }
            } ?: false
            val topInset = if (topBar) {
                // Keep interactive top-bar controls strictly below the system status bar so SystemUI
                // never intercepts center taps (e.g. Pixel Fold's 152px cover status bar), while also
                // clearing corner camera cutouts on wide inner displays.
                val baseTop = maxOf(bars.top, TabFrame.topBarTop(safeTop, resources.displayMetrics.density))
                if (cornerTopCutout) maxOf(baseTop, cutout.top) else baseTop
            } else safeTop
            val shell = view as? NativeAppShell
            if (shell != null) {
                shell.systemBars(safeLeft, topInset, safeRight, safeBottom)
                shell.keyboard(ime.bottom)
            } else {
                val keyboard = maxOf(0, ime.bottom - safeBottom)
                view.setPadding(left + safeLeft, top + topInset, right + safeRight, bottom + safeBottom + keyboard)
            }
        } else {
            val cutout = insets.displayCutout
            @Suppress("DEPRECATION") val safeLeft = maxOf(insets.systemWindowInsetLeft, cutout?.safeInsetLeft ?: 0)
            @Suppress("DEPRECATION") val safeTop = maxOf(insets.systemWindowInsetTop, cutout?.safeInsetTop ?: 0)
            @Suppress("DEPRECATION") val safeRight = maxOf(insets.systemWindowInsetRight, cutout?.safeInsetRight ?: 0)
            @Suppress("DEPRECATION") val safeBottom = maxOf(insets.systemWindowInsetBottom, cutout?.safeInsetBottom ?: 0)
            @Suppress("DEPRECATION")
            val topInset = if (topBar) maxOf(insets.systemWindowInsetTop, TabFrame.topBarTop(safeTop, resources.displayMetrics.density)) else safeTop
            view.setPadding(left + safeLeft, top + topInset, right + safeRight, bottom + safeBottom)
        }; insets
    }
}
