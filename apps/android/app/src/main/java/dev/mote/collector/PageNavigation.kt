package dev.mote.collector

import java.util.ArrayDeque

/** Page identity is not a parent relationship: back always follows the visited stack. */
internal enum class Page(val titleKey: String) {
    OVERVIEW("首页"), MANAGE("我的 Mote"), LIBRARY("资料库"), ASK("问一问"),
    FEED("动态"), IDEAS("点子"), GOALS("目标"), MEMORY("记忆"), SERVICES("连接"),
    ACTIVITY("活动"), NOTES("记录"), SOURCES("采集与同步"), SETTINGS("设置"),
    CONNECTION("连接与设备"), CAPTURE("采集与存储"), PROCESSING("图像质量与去重"),
    STORAGE("本机存储"), PRIVACY("采集范围"), PERMISSIONS("系统权限与后台运行"),
    APPEARANCE("外观与语言"), NOTIFICATIONS("通知"), ABOUT("关于、更新与反馈"),
    DEVELOPER("开发者选项"), DIAGNOSTICS("诊断与支持");

    val savedName get() = if (this == CAPTURE) "CAPTURE_ENGINE" else name

    companion object {
        fun requested(value: String?): Page? = when (value) {
            "CAPTURE", "CAPTURE_SCOPE", "OBSERVATIONS" -> PRIVACY
            "CAPTURE_ENGINE" -> CAPTURE
            "OVERVIEW", "MANAGE" -> ASK
            else -> entries.find { it.name == value }
        }
    }
}

internal enum class PageChange { PUSH, REFRESH, POP, TAB_ROOT, ENTRY }

internal data class PageEntry(
    val page: Page,
    val returnToCaller: Boolean = false,
    val returnToCentral: Boolean = false,
)

/** No Android dependencies, and no mutation until the Activity has confirmed departure. */
internal class PageNavigation {
    private val previousPages = ArrayDeque<Page>()
    var current: Page = Page.ASK
        private set
    var externalEntry: Page? = null
        private set
    var returnToCaller: Boolean = false
        private set
    var returnToCentral: Boolean = false
        private set
    val previous: Page? get() = previousPages.peekLast()
    val canGoBack: Boolean get() = previous != null || externalEntry != null

    fun change(page: Page, change: PageChange = PageChange.PUSH, entry: PageEntry? = null) {
        when (change) {
            PageChange.PUSH -> if (page != current) previousPages.addLast(current)
            PageChange.REFRESH -> require(page == current)
            PageChange.POP -> { require(page == previous); previousPages.removeLast() }
            PageChange.TAB_ROOT, PageChange.ENTRY -> {
                previousPages.clear()
                returnToCaller = change == PageChange.ENTRY && entry?.returnToCaller == true
                returnToCentral = change == PageChange.ENTRY && entry?.returnToCentral == true
                externalEntry = page.takeIf { returnToCaller || returnToCentral }
            }
        }
        current = page
    }

    data class Snapshot(
        val current: String,
        val previous: List<String>,
        val externalEntry: String?,
        val returnToCaller: Boolean,
        val returnToCentral: Boolean,
    )

    fun snapshot() = Snapshot(current.savedName, previousPages.map { it.savedName },
        externalEntry?.savedName, returnToCaller, returnToCentral)

    fun restore(snapshot: Snapshot) {
        val restored = Page.requested(snapshot.current)
        previousPages.clear()
        current = restored ?: Page.ASK
        if (restored != null) snapshot.previous.mapNotNull(Page::requested).forEach(previousPages::addLast)
        externalEntry = if (restored != null) Page.requested(snapshot.externalEntry) else null
        returnToCaller = externalEntry != null && snapshot.returnToCaller
        returnToCentral = externalEntry != null && snapshot.returnToCentral
        if (!returnToCaller && !returnToCentral) externalEntry = null
    }
}
