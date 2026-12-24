package dev.mote.collector

import dev.mote.collector.ui.MoteGlyph
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CentralPluginPagesTest {
    private val samplePayload = JSONObject()
        .put("schemaVersion", 1)
        .put("revision", 7)
        .put("pinnedPages", JSONArray().put("spending-ledger").put("disabled-plugin"))
        .put(
            "pages",
            JSONArray()
                .put(
                    JSONObject()
                        .put("pageId", "climate-map")
                        .put("packageId", "mote.climate-map")
                        .put("buildId", "mote.climate-map.build")
                        .put("label", "气候地图")
                        .put("navLabel", "心情")
                        .put("icon", "cloud-sun")
                        .put("route", "#/climate-map")
                        .put("group", "insight")
                        .put("pinnable", true)
                        .put("enabled", true),
                )
                .put(
                    JSONObject()
                        .put("pageId", "spending-ledger")
                        .put("packageId", "mote.spending-ledger")
                        .put("buildId", "mote.spending-ledger.build")
                        .put("label", "消费账本")
                        .put("route", "#/spending-ledger")
                        .put("group", "insight")
                        .put("pinnable", true)
                        .put("enabled", true),
                )
                .put(
                    JSONObject()
                        .put("pageId", "disabled-plugin")
                        .put("packageId", "mote.disabled")
                        .put("buildId", "mote.disabled.build")
                        .put("label", "已停用")
                        .put("route", "#/disabled")
                        .put("group", "insight")
                        .put("pinnable", true)
                        .put("enabled", false),
                )
                .put(
                    JSONObject()
                        .put("pageId", "evil-route")
                        .put("packageId", "mote.evil")
                        .put("buildId", "mote.evil.build")
                        .put("label", "恶意路由")
                        .put("route", "https://evil.example/#/x")
                        .put("group", "custom")
                        .put("pinnable", true)
                        .put("enabled", true),
                ),
        )

    @Test fun agentViewIsContextualAndCarriesOnlyTheEncodedRunToTheBundledWebRoute() {
        val page = JSONObject().put("pageId", "agentView").put("packageId", "mote.agent-view")
            .put("buildId", "bundled:agent-view").put("label", "Agent view").put("group", "system")
            .put("route", "#/connections/access/agent").put("pinnable", false).put("enabled", true)
        val work = JSONObject().put("evidence", JSONObject().put("runId", "trace:one &two"))
            .put("technical", JSONObject().put("runId", "fallback"))
        fun snapshot() = CentralPluginPagesSnapshot.parse(JSONObject().put("schemaVersion", 1)
            .put("pinnedPages", JSONArray().put("agentView")).put("pages", JSONArray().put(page)))
        assertTrue(snapshot().quickAccessPages().isEmpty())
        assertEquals("#/connections/access/agent?tab=input&runId=trace%3Aone%20%26two", snapshot().agentViewTarget(work)?.hash())
        work.remove("evidence")
        assertEquals("#/connections/access/agent?tab=input&runId=fallback", snapshot().agentViewTarget(work)?.hash())
        assertEquals(null, snapshot().agentViewTarget(JSONObject()))
        assertEquals(null, CentralPluginPagesSnapshot.parse(samplePayload).agentViewTarget(work))
        page.put("enabled", false)
        assertEquals(null, snapshot().agentViewTarget(work))
        page.put("enabled", true).put("packageId", "mote.generated")
        assertEquals(null, snapshot().agentViewTarget(work))
        page.put("packageId", "mote.agent-view").put("route", "#/another-page")
        assertEquals(null, snapshot().agentViewTarget(work))
    }

    @Test fun parsesEnabledAndPinnedPagesWhileDroppingUnsafeRoutes() {
        val snapshot = CentralPluginPagesSnapshot.parse(samplePayload)
        assertEquals(7L, snapshot.revision)
        assertEquals(listOf("climate-map", "spending-ledger"), snapshot.enabledPages().map { it.pageId })
        assertEquals(listOf("spending-ledger"), snapshot.pinnedEnabledPages().map { it.pageId })
        assertEquals(listOf("spending-ledger"), snapshot.quickAccessPages().map { it.pageId })
        assertTrue(snapshot.isPinned("spending-ledger"))
        assertFalse(snapshot.isPinned("climate-map"))
        val climate = snapshot.enabledPages().first { it.pageId == "climate-map" }
        val spending = snapshot.enabledPages().first { it.pageId == "spending-ledger" }
        assertEquals("心情", climate.compactLabel())
        assertEquals(MoteGlyph.PULSE, climate.glyph())
        assertEquals("消费账本", spending.compactLabel())
        assertEquals(MoteGlyph.PLUG, spending.glyph())
    }

    @Test fun fallsBackToEnabledInsightPagesWhenNoneArePinned() {
        val unpinned = JSONObject(samplePayload.toString()).put("pinnedPages", JSONArray())
        val snapshot = CentralPluginPagesSnapshot.parse(unpinned)
        assertEquals(listOf("climate-map", "spending-ledger"), snapshot.quickAccessPages().map { it.pageId })
    }

    @Test fun togglePinnedPayloadCarriesExactRevision() {
        val snapshot = CentralPluginPagesSnapshot.parse(samplePayload)
        val added = snapshot.togglePinnedPayload("climate-map")
        assertEquals(7L, added.getLong("revision"))
        val next = added.getJSONObject("value").getJSONArray("pinnedPages")
        assertEquals(listOf("spending-ledger", "disabled-plugin", "climate-map"), (0 until next.length()).map { next.getString(it) })

        val removed = snapshot.togglePinnedPayload("spending-ledger")
        val afterRemove = removed.getJSONObject("value").getJSONArray("pinnedPages")
        assertEquals(listOf("disabled-plugin"), (0 until afterRemove.length()).map { afterRemove.getString(it) })
    }

    @Test fun sameOriginGuardAllowsOnlyConfiguredCentralOrigin() {
        assertTrue(CentralWebOriginGuard.isAllowedSameOrigin("https://mote.example/#/spending-ledger?embed=mobile", "https://mote.example"))
        assertTrue(CentralWebOriginGuard.isAllowedSameOrigin("https://mote.example:443/#/climate-map", "https://mote.example"))
        assertTrue(CentralWebOriginGuard.isAllowedSameOrigin("http://127.0.0.1:47843/#/connections", "http://127.0.0.1:47843/"))
        assertFalse(CentralWebOriginGuard.isAllowedSameOrigin("https://evil.example/#/spending-ledger", "https://mote.example"))
        assertFalse(CentralWebOriginGuard.isAllowedSameOrigin("http://mote.example/#/spending-ledger", "https://mote.example"))
        assertFalse(CentralWebOriginGuard.isAllowedSameOrigin("javascript:alert(1)", "https://mote.example"))
        assertFalse(CentralWebOriginGuard.isAllowedSameOrigin("file:///etc/passwd", "https://mote.example"))
    }

    @Test fun pluginPageTargetValidatesHashAndUsesCleanTicketDelimiter() {
        assertThrows(IllegalArgumentException::class.java) {
            AdvancedWebTarget.PluginPage("https://evil.example", "Bad")
        }
        assertThrows(IllegalArgumentException::class.java) {
            AdvancedWebTarget.PluginPage("#/ok?loginTicket=abc", "Injected")
        }
        val target = AdvancedWebTarget.PluginPage("#/spending-ledger", "消费账本")
        val access = AdvancedWebAccess("https://mote.example", 1L, true)
        val ticket = "a".repeat(43)
        val result = AdvancedWebNavigation.prepare(target, access, { access }, { true }) {
            JSONObject().put("code", ticket)
        } as AdvancedWebResult.Ready
        assertEquals("https://mote.example/#/spending-ledger?loginTicket=$ticket", result.url)
        assertEquals(
            "https://mote.example/#/spending-ledger?loginTicket=$ticket&embed=mobile&theme=dark&lang=en",
            CentralWebOriginGuard.withEmbedParams(result.url, dark = true, lang = "en-US"),
        )
    }
}
