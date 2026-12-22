package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

class SemanticTreeBuilderTest {
    private val viewport = AxBounds(0, 0, 1080, 2400)
    private val observedAt = "2026-10-24T09:00:00Z"

    private fun frame(
        pkg: String = "dev.generated.app",
        bounds: AxBounds = viewport,
        text: String = "",
        desc: String = "",
        children: List<AxNode> = emptyList()
    ) = AxNode(
        packageName = pkg,
        className = "android.widget.FrameLayout",
        text = text,
        contentDescription = desc,
        bounds = bounds,
        children = children
    )

    private fun textNode(
        text: String,
        bounds: AxBounds = AxBounds(40, 300, 1000, 400),
        pkg: String = "dev.generated.app",
        className: String = "android.widget.TextView",
        desc: String = "",
        password: Boolean = false,
        editable: Boolean = false,
        sensitive: Boolean = false,
        visible: Boolean = true,
        checked: Boolean = false,
        selected: Boolean = false,
        checkable: Boolean = false,
        children: List<AxNode> = emptyList()
    ) = AxNode(
        packageName = pkg,
        className = className,
        text = text,
        contentDescription = desc,
        bounds = bounds,
        visibleToUser = visible,
        password = password,
        editable = editable,
        accessibilityDataSensitive = sensitive,
        checked = checked,
        selected = selected,
        checkable = checkable,
        children = children
    )

    private fun wrapUiPageEvent(page: JSONObject, appId: String = "dev.generated.app"): JSONObject =
        JSONObject()
            .put("id", UUID.randomUUID().toString())
            .put("deviceId", "android-test-device")
            .put("deviceName", "Generated Phone")
            .put("platform", "android")
            .put("capturedAt", observedAt)
            .put("durationMs", 0L)
            .put("appId", appId)
            .put("appName", "Generated App")
            .put("source", "ui_page")
            .put("ocrText", UiPageRules.text(page))
            .put("privacy", JSONObject().put("excluded", false).put("redacted", true).put("mode", "local").put("collection", "content"))
            .put("metadata", JSONObject()
                .put("version", 1)
                .put("observedAt", observedAt)
                .put("collector", JSONObject().put("method", "accessibility"))
                .put("uiPage", page))

    @Test fun emitsValidV3OutlineAndFlattensLayoutContainers() {
        val tree = frame(
            children = listOf(
                frame(
                    bounds = AxBounds(0, 100, 1080, 2200),
                    children = listOf(
                        AxNode(
                            packageName = "dev.generated.app",
                            className = "androidx.recyclerview.widget.RecyclerView",
                            bounds = AxBounds(0, 200, 1080, 2000),
                            children = listOf(
                                textNode("Quarterly planning notes", AxBounds(40, 240, 1000, 320)),
                                textNode("", AxBounds(40, 340, 200, 420), className = "android.widget.ImageButton", desc = "Share note"),
                                textNode("Dark theme", AxBounds(40, 440, 600, 520), className = "android.widget.Switch", checkable = true, checked = true)
                            )
                        )
                    )
                )
            )
        )

        val page = SemanticTreeBuilder.buildPage(tree, "dev.generated.app", "8.0.51", "dev.generated.app.MainActivity", observedAt, viewport, emptyList(), emptyList())
        assertNotNull(page)
        val nonNull = page!!
        assertEquals(3, nonNull.getInt("version"))
        assertEquals("mote.semantic-tree", nonNull.getString("adapterId"))
        assertEquals("1", nonNull.getString("adapterVersion"))
        assertEquals("8.0.51", nonNull.getString("appVersion"))
        assertEquals("ok", nonNull.getString("status"))
        assertFalse(nonNull.getBoolean("truncated"))
        assertEquals("page_outline", nonNull.getJSONArray("objects").getJSONObject(0).getString("kind"))

        val outline = UiPageRules.text(nonNull)
        assertTrue(outline.contains("- [list]"))
        assertTrue(outline.contains("- [text] Quarterly planning notes"))
        assertTrue(outline.contains("- [button] (Share note)"))
        assertTrue(outline.contains("- [toggle] Dark theme {checked}"))
        assertFalse("empty layout wrappers must be flattened", outline.contains("[group]"))

        UiPageRules.validateEvent(wrapUiPageEvent(nonNull))
    }

    @Test fun prunesPasswordEditableSensitiveCrossPackageAndPreventsAncestorLeak() {
        // Composite TextInputLayout-like container mirrors its hidden child's secret in its own text & contentDescription.
        val passwordContainer = AxNode(
            packageName = "dev.generated.app",
            className = "com.google.android.material.textfield.TextInputLayout",
            text = "Password: super-secret-pass",
            contentDescription = "Mirrored super-secret-pass",
            bounds = AxBounds(40, 200, 1000, 360),
            children = listOf(
                textNode("super-secret-pass", AxBounds(50, 220, 990, 340), className = "android.widget.EditText", password = true, editable = true)
            )
        )
        val draftContainer = AxNode(
            packageName = "dev.generated.app",
            className = "android.widget.LinearLayout",
            text = "Draft mirror: unsent private draft",
            bounds = AxBounds(40, 400, 1000, 560),
            children = listOf(
                textNode("unsent private draft", AxBounds(50, 420, 990, 540), className = "android.widget.EditText", editable = true)
            )
        )
        val sensitiveNode = textNode("One-time banking code 994411", AxBounds(40, 600, 1000, 680), sensitive = true)
        val crossPkgNode = textNode("Foreign overlay password", AxBounds(40, 700, 1000, 780), pkg = "com.other.overlay")
        val publicSibling = textNode("Public reading paragraph", AxBounds(40, 820, 1000, 940))

        val root = frame(
            text = "Root mirror: super-secret-pass",
            desc = "Root desc: super-secret-pass",
            children = listOf(passwordContainer, draftContainer, sensitiveNode, crossPkgNode, publicSibling)
        )

        val page = SemanticTreeBuilder.buildPage(root, "dev.generated.app", "1.0.0", "dev.generated.app.AuthActivity", observedAt, viewport, emptyList(), emptyList())
        assertNotNull(page)
        val outline = UiPageRules.text(page!!)
        assertTrue(outline.contains("Public reading paragraph"))
        assertFalse(outline.contains("super-secret-pass"))
        assertFalse(outline.contains("unsent private draft"))
        assertFalse(outline.contains("994411"))
        assertFalse(outline.contains("Foreign overlay"))
        assertFalse(outline.contains("Root mirror"))
        assertFalse(outline.contains("Draft mirror"))
    }

    @Test fun partialTopMaskAndCornerOcclusionHideCoveredTextWithoutDroppingBodyChildren() {
        val topMask = AxBounds(0, 0, 1080, 192) // Top 8% mask intersecting full-screen root FrameLayout
        val cornerOcclusion = AxBounds(800, 1200, 1080, 1500) // Floating PiP/toast overlay

        val root = frame(
            text = "Full screen container text that overlaps mask",
            children = listOf(
                textNode("Top masked account header", AxBounds(40, 40, 700, 140)),
                textNode("Visible article headline", AxBounds(40, 300, 1000, 420)),
                textNode("Occluded floating corner", AxBounds(820, 1250, 1060, 1450)),
                textNode("Visible article footer", AxBounds(40, 1800, 1000, 1920))
            )
        )

        val page = SemanticTreeBuilder.buildPage(
            root = root,
            appId = "dev.generated.app",
            appVersion = "2.0.0",
            activity = "dev.generated.app.ReaderActivity",
            observedAt = observedAt,
            viewport = viewport,
            masks = listOf(topMask),
            occlusions = listOf(cornerOcclusion)
        )
        assertNotNull("Top-bar mask must not drop entire screen", page)
        val outline = UiPageRules.text(page!!)
        assertTrue(outline.contains("Visible article headline"))
        assertTrue(outline.contains("Visible article footer"))
        assertFalse(outline.contains("Top masked account header"))
        assertFalse(outline.contains("Occluded floating corner"))
        assertFalse(outline.contains("Full screen container text"))

        // Landscape rotation shifts mask coordinates: ensure landscape viewport & mask clip rotated header.
        val landscapeViewport = AxBounds(0, 0, 2400, 1080)
        val landscapeTopMask = AxBounds(0, 0, 2400, 160)
        val landscapeRoot = frame(
            bounds = landscapeViewport,
            children = listOf(
                textNode("Landscape masked header", AxBounds(40, 20, 1200, 120)),
                textNode("Landscape visible body", AxBounds(40, 240, 2200, 400))
            )
        )
        val landscapePage = SemanticTreeBuilder.buildPage(landscapeRoot, "dev.generated.app", "2.0.0", "dev.generated.app.ReaderActivity", observedAt, landscapeViewport, listOf(landscapeTopMask), emptyList())
        assertNotNull(landscapePage)
        val landscapeOutline = UiPageRules.text(landscapePage!!)
        assertTrue(landscapeOutline.contains("Landscape visible body"))
        assertFalse(landscapeOutline.contains("Landscape masked header"))
    }

    @Test fun enforcesLeafOnlySafeContentDescriptionGate() {
        val nonLeafWithDesc = AxNode(
            packageName = "dev.generated.app",
            className = "android.widget.TextView",
            contentDescription = "Container description must be ignored",
            bounds = AxBounds(40, 200, 1000, 400),
            children = listOf(textNode("Child visible text", AxBounds(50, 220, 900, 320)))
        )
        val unsafeRoleLeaf = textNode(
            text = "",
            bounds = AxBounds(40, 440, 1000, 520),
            className = "android.widget.LinearLayout",
            desc = "Unsafe container role desc"
        )
        val safeLeafDuplicate = textNode(
            text = "Submit",
            bounds = AxBounds(40, 560, 400, 640),
            className = "android.widget.Button",
            desc = "Submit"
        )
        val page = SemanticTreeBuilder.buildPage(frame(children = listOf(nonLeafWithDesc, unsafeRoleLeaf, safeLeafDuplicate)), "dev.generated.app", "1.0", "Main", observedAt, viewport, emptyList(), emptyList())
        assertNotNull(page)
        val outline = UiPageRules.text(page!!)
        assertTrue(outline.contains("Child visible text"))
        assertFalse(outline.contains("Container description must be ignored"))
        assertFalse(outline.contains("Unsafe container role desc"))
        assertTrue(outline.contains("- [button] Submit"))
        assertFalse("duplicate description should not repeat text", outline.contains("(Submit)"))
    }

    @Test fun enforcesNodeAndUtf8ByteBudgetsWithoutSplittingMultiByteOrSurrogateCharacters() {
        // 1. Node count overflow (> 256 semantic nodes)
        val manyChildren = (1..300).map { i -> textNode("Item $i", AxBounds(40, 100 + i, 1000, 105 + i)) }
        val nodeOverflow = SemanticTreeBuilder.buildPage(frame(children = manyChildren), "dev.generated.app", "1.0", "Feed", observedAt, viewport, emptyList(), emptyList())!!
        assertEquals("partial", nodeOverflow.getString("status"))
        assertTrue(nodeOverflow.getBoolean("truncated"))
        assertEquals(SemanticTreeBuilder.MAX_SEMANTIC_NODES, UiPageRules.text(nodeOverflow).lines().size)
        UiPageRules.validateEvent(wrapUiPageEvent(nodeOverflow))

        // 2. UTF-8 byte ceiling (16,384 bytes) with 4-byte emoji + 3-byte CJK
        val emojiUnit = "汉字😀" // 3 + 3 + 4 = 10 UTF-8 bytes, includes UTF-16 surrogate pair
        val hugeText = emojiUnit.repeat(2_000) // 20,000 UTF-8 bytes
        val byteOverflow = SemanticTreeBuilder.buildPage(frame(children = listOf(textNode(hugeText))), "dev.generated.app", "1.0", "Doc", observedAt, viewport, emptyList(), emptyList())!!
        assertEquals("partial", byteOverflow.getString("status"))
        assertTrue(byteOverflow.getBoolean("truncated"))
        val outline = UiPageRules.text(byteOverflow)
        assertTrue(outline.toByteArray(Charsets.UTF_8).size <= SemanticTreeBuilder.MAX_OUTLINE_UTF8_BYTES)
        assertFalse("clipped string must not end with dangling high surrogate", outline.last().isHighSurrogate())
        UiPageRules.validateEvent(wrapUiPageEvent(byteOverflow))

        // 3. Upstream raw scan truncation propagates to status=partial, truncated=true
        val rawTruncatedPage = SemanticTreeBuilder.buildPage(frame(children = listOf(textNode("Short visible text"))), "dev.generated.app", "1.0", "Doc", observedAt, viewport, emptyList(), emptyList(), rawTruncated = true)!!
        assertEquals("partial", rawTruncatedPage.getString("status"))
        assertTrue(rawTruncatedPage.getBoolean("truncated"))

        // 4. Budget truncation suppresses ancestor text/state so parent signals cannot summarize dropped descendants
        val parentWithOverflowingChildren = AxNode(
            packageName = "dev.generated.app",
            className = "androidx.recyclerview.widget.RecyclerView",
            text = "Ancestor summary that must be stripped on child overflow",
            selected = true,
            bounds = viewport,
            children = manyChildren
        )
        val overflowedParent = SemanticTreeBuilder.buildPage(parentWithOverflowingChildren, "dev.generated.app", "1.0", "Feed", observedAt, viewport, emptyList(), emptyList())!!
        val overflowedOutline = UiPageRules.text(overflowedParent)
        assertTrue(overflowedParent.getBoolean("truncated"))
        assertEquals("partial", overflowedParent.getString("status"))
        assertFalse(overflowedOutline.contains("Ancestor summary"))
        assertFalse(overflowedOutline.contains("{selected}"))
        assertTrue(overflowedOutline.contains("Item 1"))

        // 5. Uninspected invisible or off-screen descendants block ancestor text/description/state
        val invisibleChildContainer = AxNode(
            packageName = "dev.generated.app",
            className = "android.widget.LinearLayout",
            text = "Ancestor mirroring hidden child",
            selected = true,
            bounds = AxBounds(40, 200, 1000, 400),
            children = listOf(textNode("Hidden secret", AxBounds(50, 220, 900, 300), visible = false))
        )
        val offscreenChildContainer = AxNode(
            packageName = "dev.generated.app",
            className = "android.widget.LinearLayout",
            text = "Ancestor mirroring offscreen child",
            bounds = AxBounds(40, 500, 1000, 700),
            children = listOf(textNode("Offscreen secret", AxBounds(50, 3000, 900, 3200)))
        )
        val partiallyOffscreenContainer = AxNode(
            packageName = "dev.generated.app",
            className = "android.widget.LinearLayout",
            text = "Ancestor mirroring clipped child",
            bounds = AxBounds(40, 2100, 1000, 2380),
            children = listOf(textNode("Partially offscreen secret", AxBounds(50, 2200, 900, 2500)))
        )
        val uninspectedPage = SemanticTreeBuilder.buildPage(
            frame(children = listOf(invisibleChildContainer, offscreenChildContainer, partiallyOffscreenContainer, textNode("Safe sibling text", AxBounds(40, 900, 1000, 1000)))),
            "dev.generated.app", "1.0", "Main", observedAt, viewport, emptyList(), emptyList()
        )!!
        val uninspectedOutline = UiPageRules.text(uninspectedPage)
        assertTrue(uninspectedOutline.contains("Safe sibling text"))
        assertFalse(uninspectedOutline.contains("Ancestor mirroring hidden child"))
        assertFalse(uninspectedOutline.contains("Ancestor mirroring offscreen child"))
        assertFalse(uninspectedOutline.contains("Ancestor mirroring clipped child"))
        assertFalse(uninspectedOutline.contains("Hidden secret"))
        assertFalse(uninspectedOutline.contains("Offscreen secret"))
        assertFalse(uninspectedOutline.contains("Partially offscreen secret"))
    }

    @Test fun recentCommittedPagesSurviveWindowChangesButExpireWithoutSlidingTheTtl() {
        var now = 0L
        val cache = SemanticTreeDedupe { now }
        val body = (0 until 150).joinToString("") { (0x4e00 + it).toChar().toString() }
        fun page(text: String) = SemanticTreeBuilder.buildPage(frame(children = listOf(textNode(text))),
            "dev.generated.app", "1.0", "Main", observedAt, viewport, emptyList(), emptyList())!!
        val original = page("$body 8")
        cache.accepted("Main", "a", original)
        assertFalse(cache.isDuplicate("Main", "b", original))
        cache.accepted("Main", "b", original)
        cache.accepted("Main", "a", page("other page"))
        now = 299_999
        assertTrue(cache.isDuplicate("Main", "a", original))
        assertTrue(cache.isDuplicate("Main", "a", page("$body 9")))
        assertTrue(cache.isDuplicate("Main", "a", page("${body.drop(24)} 8")))
        assertFalse(cache.isDuplicate("Main", "a", page("$body 8 Important new message")))
        assertFalse(cache.isDuplicate("Main", "a", page("${body.drop(12)} New appointment")))
        assertFalse(cache.isDuplicate("Main", "a", JSONObject(original.toString()).put("appVersion", "2")))
        now++
        assertFalse(cache.isDuplicate("Main", "a", original))
    }

    @Test fun lruEvictsBothAppsAndPagesAndHitsProtectRecentlyReadEntries() {
        val cache = SemanticTreeDedupe { 0L }
        fun page(i: Int) = SemanticTreeBuilder.buildPage(frame(children = listOf(textNode("Page $i"))),
            "dev.generated.app", "1.0", "Main", observedAt, viewport, emptyList(), emptyList())!!
        repeat(16) { cache.accepted("Main", "app0", page(it)) }
        assertTrue(cache.isDuplicate("Main", "app0", page(0)))
        cache.accepted("Main", "app0", page(16))
        assertFalse(cache.isDuplicate("Main", "app0", page(1)))
        for (i in 1..31) cache.accepted("Main", "app$i", page(0))
        assertTrue(cache.isDuplicate("Main", "app0", page(0)))
        cache.accepted("Main", "app32", page(0))
        assertFalse(cache.isDuplicate("Main", "app1", page(0)))
        assertTrue(cache.isDuplicate("Main", "app0", page(0)))
    }

    @Test fun semanticDedupeUsesExactNormalizedHashAndPrivacyGenerationIgnoresContentTicks() {
        val page1 = SemanticTreeBuilder.buildPage(frame(children = listOf(textNode("Timer 12:01"))), "dev.generated.app", "1.0", "Main", observedAt, viewport, emptyList(), emptyList())!!
        val page1Same = SemanticTreeBuilder.buildPage(frame(children = listOf(textNode("Timer   12:01"))), "dev.generated.app", "1.0", "Main", observedAt, viewport, emptyList(), emptyList())!!
        val page2DiffNumber = SemanticTreeBuilder.buildPage(frame(children = listOf(textNode("Timer 12:02"))), "dev.generated.app", "1.0", "Main", observedAt, viewport, emptyList(), emptyList())!!

        val dedupe = SemanticTreeDedupe()
        assertFalse(dedupe.isDuplicate("1:dev.generated.app:Main", "dev.generated.app", page1))
        dedupe.accepted("1:dev.generated.app:Main", "dev.generated.app", page1)
        assertTrue("identical normalized outline in same context must dedupe", dedupe.isDuplicate("1:dev.generated.app:Main", "dev.generated.app", page1Same))
        assertFalse("different numbers/timestamps must NOT be heuristically stripped", dedupe.isDuplicate("1:dev.generated.app:Main", "dev.generated.app", page2DiffNumber))
        assertFalse("different activity context must NOT dedupe", dedupe.isDuplicate("1:dev.generated.app:Other", "dev.generated.app", page1Same))
        dedupe.reset()
        assertFalse(dedupe.isDuplicate("1:dev.generated.app:Main", "dev.generated.app", page1Same))

        val gen = CapturePrivacyGeneration()
        val initial = gen.current()
        assertFalse(CapturePrivacyGeneration.isPrivacyRelevantEvent(2048)) // TYPE_WINDOW_CONTENT_CHANGED
        assertFalse(CapturePrivacyGeneration.isPrivacyRelevantEvent(4096)) // TYPE_VIEW_SCROLLED
        assertTrue(CapturePrivacyGeneration.isPrivacyRelevantEvent(CapturePrivacyGeneration.TYPE_WINDOW_STATE_CHANGED))
        assertTrue(CapturePrivacyGeneration.isPrivacyRelevantEvent(CapturePrivacyGeneration.TYPE_WINDOWS_CHANGED))
        assertTrue(gen.isCurrent(initial))
        gen.bump()
        assertFalse(gen.isCurrent(initial))
    }

    @Test fun wildcardRuleGrammarAndPrecedenceMatchSharedContract() {
        assertTrue(UiPageRules.isValidAppVersionPattern("*"))
        assertTrue(UiPageRules.isValidAppVersionPattern("8.0.*"))
        assertTrue(UiPageRules.isValidAppVersionPattern("8.0.50"))
        for (bad in listOf("8.*.1", ".*", "*8", "8.0.**", " 8.0.* ", "\uFEFF8.0.*", "8.0.*\u00A0", "\t8.0.*", "")) {
            assertFalse(bad, UiPageRules.isValidAppVersionPattern(bad))
        }
        for (blankInstalled in listOf("", "   ", "\t\n", "\uFEFF", "\u00A0")) {
            assertEquals(0, UiPageRules.appVersionSpecificity("*", blankInstalled))
        }
        assertEquals(0, UiPageRules.appVersionSpecificity("8.0.*", "8.01.0"))

        val snapshot = JSONObject()
            .put("appId", "dev.generated.reader")
            .put("appVersion", "8.0.50")
            .put("activity", "dev.generated.reader.DetailActivity")
            .put("observedAt", observedAt)
            .put("truncated", false)
            .put("nodes", JSONArray()
                .put(JSONObject().put("id", "t").put("resourceId", "dev.generated.reader:id/title").put("role", "android.widget.TextView").put("text", "Wildcard Article"))
                .put(JSONObject().put("id", "b").put("resourceId", "dev.generated.reader:id/body").put("role", "android.widget.TextView").put("text", "Body content")))

        fun rule(id: String, version: String, activity: String? = null) = JSONObject()
            .put("formatVersion", 3).put("id", id).put("version", "1").put("platform", "android")
            .put("appId", "dev.generated.reader").put("appVersion", version).put("kind", "article")
            .apply { if (activity != null) put("activity", activity) }
            .put("fields", JSONObject()
                .put("title", JSONObject().put("select", JSONObject().put("resourceId", "dev.generated.reader:id/title")).put("required", true))
                .put("body", JSONObject().put("select", JSONObject().put("resourceId", "dev.generated.reader:id/body")).put("required", true)))

        val rules = UiPageRules.parse(JSONArray()
            .put(rule("z.catchall", "*"))
            .put(rule("m.prefix", "8.0.*"))
            .put(rule("a.exact", "8.0.50", "dev.generated.reader.DetailActivity"))
            .toString())

        val exactOut = UiPageRules.extractAll(snapshot, rules, observedAt)
        assertEquals(1, exactOut.size)
        assertEquals("a.exact", exactOut.single().getString("adapterId"))
        assertEquals("8.0.50", exactOut.single().getString("appVersion"))

        val bumped = JSONObject(snapshot.toString()).put("appVersion", "8.0.51")
        val prefixOut = UiPageRules.extractAll(bumped, rules, observedAt)
        assertEquals(1, prefixOut.size)
        assertEquals("m.prefix", prefixOut.single().getString("adapterId"))
        assertEquals("8.0.51", prefixOut.single().getString("appVersion"))

        val majorBumped = JSONObject(snapshot.toString()).put("appVersion", "9.0.0")
        val catchAllOut = UiPageRules.extractAll(majorBumped, rules, observedAt)
        assertEquals(1, catchAllOut.size)
        assertEquals("z.catchall", catchAllOut.single().getString("adapterId"))
        assertEquals("9.0.0", catchAllOut.single().getString("appVersion"))
    }
}
