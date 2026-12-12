package dev.mote.collector

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MemoryBrowseCriteriaTest {
    @Test fun `filters use the existing model assigned personal and episodic dimensions`() {
        val nav = MemoryTopicNavigation()
        assertEquals("/api/memories?limit=30&level=detail", MemoryBrowseCriteria.path(nav, "", false))
        nav.next("old page")
        MemoryBrowseCriteria.select(nav, "personal")
        assertEquals("/api/context-trees/topics/nodes/personal?limit=30&query=%E6%8A%BC%E9%87%91&includeHistory=true", MemoryBrowseCriteria.path(nav, " 押金 ", true))
        assertFalse(nav.canGoBack)
        nav.next("cursor+/=")
        assertTrue(MemoryBrowseCriteria.path(nav, "押金", true).contains("cursor=cursor%2B%2F%3D"))
        MemoryBrowseCriteria.select(nav, "event")
        assertEquals("/api/context-trees/knowledge/nodes/episodic?limit=30", MemoryBrowseCriteria.path(nav, "", false))
        MemoryBrowseCriteria.select(nav, "all")
        assertEquals("/api/memories?limit=30&level=detail", MemoryBrowseCriteria.path(nav, "", false))
    }

    @Test fun `six memory categories unified chat search and quick remember payloads match Central API`() {
        assertEquals(
            "/api/memories?level=detail&includeHistory=false&includeStale=false&layer=memory&limit=30",
            MemoryPageActions.listPath(MemoryCategory.ALL, "", false),
        )
        assertEquals(
            "/api/memories?level=detail&includeHistory=true&includeStale=false&layer=memory&limit=30&category=proposed&query=%E9%A1%B9%E7%9B%AE&offset=30",
            MemoryPageActions.listPath(MemoryCategory.PROPOSED, " 项目 ", true, 30),
        )
        assertEquals("/api/context/search?query=abc&limit=30", MemoryPageActions.chatSearchPath(" abc "))
        val hits = MemoryPageActions.parseChatHits(org.json.JSONObject("""
            {"items":[
              {"ref":"conversation:1","title":"周会讨论","snippet":"方案C","kind":"message"},
              {"ref":"capture:2","title":"跳过非聊天","kind":"capture"}
            ]}
        """.trimIndent()))
        assertEquals(1, hits.size)
        assertEquals("conversation:1", hits.single().ref)

        val note = MemoryPageActions.quickNotePayload("10000000-0000-4000-8000-000000000001", "2026-12-12T10:00:00Z", "记住明天十点开会", "dev-1", "Pixel")
        assertEquals("android", note.getString("platform"))
        assertEquals("manual", note.getJSONObject("metadata").getJSONObject("noteOrigin").getString("kind"))
        val job = MemoryPageActions.quickMemoryJobPayload("10000000-0000-4000-8000-000000000001", "Asia/Shanghai")
        assertEquals("mote.personal-memory-direct", job.getJSONArray("recipes").getJSONObject(0).getString("id"))

        val calls = mutableListOf<Triple<String, String, org.json.JSONObject?>>()
        val client = CentralClient("https://generated.invalid", "generated-token", transport = { method, url, bytes, _, _ ->
            calls += Triple(method, java.net.URI(url).path, bytes?.let { org.json.JSONObject(String(it)) })
            200 to org.json.JSONObject().put("ok", true)
        })
        MemoryPageActions.publish(client, "mem-1", 2)
        MemoryPageActions.deny(client, "mem-2")
        assertEquals("POST", calls[0].first)
        assertEquals("/api/memories/mem-1/publish", calls[0].second)
        assertEquals(2, calls[0].third?.getInt("version"))
        assertEquals("DELETE", calls[1].first)
        assertEquals("/api/memories/mem-2", calls[1].second)
    }
}
