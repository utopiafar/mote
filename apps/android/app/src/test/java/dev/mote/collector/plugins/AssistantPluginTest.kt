package dev.mote.collector.plugins

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AssistantPluginTest {
    private fun host() = NativeAppRuntime(NativePluginRegistry().apply { AssistantPlugin.register(this, "generated-build") })

    private fun scope(host: NativeAppRuntime): PluginOwnerSession {
        val identity = PluginInstanceIdentity("dev.mote.assistant", "generated-install", AssistantPlugin.INSTANCE_ID)
        return (host.createScope(PluginInstanceDescriptor(identity, setOf(AssistantPlugin.CAPABILITY), requires = listOf(AssistantPlugin.requirement()))) as PluginResult.Ok).value
    }

    @Test fun `assistant routes are declared by the assistant package and withdrawn on stop`() {
        val host = host()
        val scope = scope(host)
        val owner = AssistantPlugin.open(host, scope)
        assertTrue(owner.active)
        for (page in AssistantPlugin.PAGE_ROUTES) assertNotNull(host.route("dev.mote.assistant", page))
        assertEquals(setOf("assistant.feed", "assistant.ideas", "assistant.matters", "assistant.workbench", "assistant.goals"), scope.routes.keys)
        assertEquals(setOf("assistant.workbench"), scope.services.keys)
        host.stopScope(AssistantPlugin.INSTANCE_ID)
        for (page in AssistantPlugin.PAGE_ROUTES) assertNull(host.route("dev.mote.assistant", page))
    }

    private val goalId = "10000000-0000-4000-8000-000000000001"
    private val matterId = "20000000-0000-4000-8000-000000000002"

    private fun goals(vararg actions: String, template: String? = null): JSONObject {
        val row = JSONObject().put("id", goalId).put("kind", "commitment").put("title", "Generated inferred goal")
            .put("direction", "theirs").put("revision", 17).put("actions", JSONArray(actions.toList()))
            .put("inferred", true).put("followup", JSONObject().put("followed", false))
        val key = JSONObject().put("kind", "matter").put("id", matterId).put("title", "Generated matter")
        template?.let { key.put("template", it) }
        val group = JSONObject().put("key", key).put("theirs", JSONArray()).put("mine", JSONArray()).put("unconfirmed", JSONArray().put(row))
        return JSONObject().put("revision", "generated-page-revision").put("groups", JSONArray().put(group))
    }

    @Test fun rejectingAnInferredGoalRemovesItAfterTheRevisionedReply() {
        val api = AssistantGoals({ goals("reject", "follow", template = "travel") }) { path, body ->
            assertEquals("/api/assistant/goals/$goalId/action", path)
            assertEquals("reject", body.getString("action"))
            assertEquals("commitment", body.getString("kind"))
            assertEquals(17L, body.getLong("expectedRevision"))
            JSONObject().put("id", goalId).put("kind", "commitment").put("revision", 18).put("status", "cancelled")
        }
        val snapshot = api.read(GoalGrouping.MATTER)
        val group = snapshot.groups.single()
        assertEquals(matterId, group.matterId)
        assertEquals(WorkspaceTemplate.TRAVEL, group.template)
        val inferred = group.sections[2].single()
        assertTrue(inferred.inferred)
        assertThrows(IllegalArgumentException::class.java) { api.run(inferred, GoalAction.COMPLETE) }
        val changed = snapshot.apply(inferred, api.run(inferred, GoalAction.REJECT))
        assertTrue(changed.groups.single().sections.all { it.isEmpty() })
    }

    @Test fun followingAGoalShowsTheConfirmedHandoffAndWithdrawsTheAction() {
        val api = AssistantGoals({ path -> assertTrue(path.contains("group=person")); goals("follow") }) { path, body ->
            assertEquals("/api/assistant/goals/$goalId/follow", path)
            assertEquals(setOf("expectedRevision"), body.keys().asSequence().toSet())
            assertEquals(17L, body.getLong("expectedRevision"))
            JSONObject().put("followed", true).put("routineId", "30000000-0000-4000-8000-000000000003")
        }
        val snapshot = api.read(GoalGrouping.PERSON)
        val row = snapshot.groups.single().sections[2].single()
        assertFalse(row.followed)
        val followed = snapshot.apply(row, api.run(row, GoalAction.FOLLOW)).groups.single().sections[2].single()
        assertTrue(followed.followed)
        assertFalse(GoalAction.FOLLOW in followed.actions)
        assertEquals(WorkspaceTemplate.PROJECT, snapshot.groups.single().template)
    }

    @Test fun recordingGoalItemsPreserveStructuredFieldsAndSurviveCommitmentUpdates() {
        val recordingId = "40000000-0000-4000-8000-000000000004"
        val evidenceId = "50000000-0000-4000-8000-000000000005"
        val progressEvId = "60000000-0000-4000-8000-000000000006"
        val payload = JSONObject().put("revision", "gen-rec-rev").put(
            "groups",
            JSONArray().put(
                JSONObject()
                    .put("key", JSONObject().put("kind", "none"))
                    .put("theirs", JSONArray())
                    .put("mine", JSONArray())
                    .put("unconfirmed", JSONArray())
                    .put(
                        "recordingItems",
                        JSONArray().put(
                            JSONObject()
                                .put("id", recordingId)
                                .put("kind", "plan")
                                .put("title", "收尾项目重构")
                                .put("body", "重构还没跑完，先把这轮改动收尾。")
                                .put("recordedAt", "2026-12-06T16:12:36.437Z")
                                .put("evidenceId", evidenceId)
                                .put("revision", 2)
                                .put("dueText", "周日上午")
                                .put("sourceLabel", "飞书妙记")
                                .put("caveat", "术语名待确认")
                                .put(
                                    "lastProgress",
                                    JSONObject()
                                        .put("summary", "已收口第一轮改动")
                                        .put("at", "2026-12-08T10:00:00.000Z")
                                        .put("evidenceId", progressEvId),
                                ),
                        ),
                    ),
            ),
        )
        val api = AssistantGoals({ payload }) { _, _ -> JSONObject() }
        val snapshot = api.read(GoalGrouping.MATTER)
        val group = snapshot.groups.single()
        assertNull(group.matterId)
        assertEquals(1, group.recordingItems.size)
        val item = group.recordingItems.single()
        assertEquals("plan", item.kind)
        assertEquals("收尾项目重构", item.title)
        assertEquals("飞书妙记", item.sourceLabel)
        assertEquals("术语名待确认", item.caveat)
        assertEquals("周日上午", item.dueText)
        assertEquals("已收口第一轮改动", item.progressSummary)
        assertEquals(progressEvId, item.progressEvidenceId)
    }

    @Test fun goalsMattersRoutinesAndMatterCommandsUseExactOwnerEndpoints() {
        val routineId = "70000000-0000-4000-8000-000000000007"
        val posts = mutableListOf<Pair<String, JSONObject>>()
        val routineJson = JSONObject()
            .put("id", routineId)
            .put("revision", 3)
            .put("enabled", true)
            .put("goal", "每周五汇总进度")
            .put("scope", JSONObject().put("kind", "all"))
            .put("nextDue", "2026-12-18T09:00:00Z")
            .put("schedule", JSONObject()
                .put("revision", 1)
                .put("timeZone", "Asia/Shanghai")
                .put("trigger", JSONObject().put("kind", "weekly").put("weekday", 5).put("localTime", "09:00")))
        val matterJson = JSONObject()
            .put("id", matterId)
            .put("revision", 5)
            .put("goal", "整理年底复盘")
            .put("template", "reading")
            .put("evidenceIds", JSONArray().put(goalId))
        val api = AssistantGoals({ path ->
            when {
                path.startsWith("/api/assistant/matters") -> JSONObject().put("items", JSONArray().put(matterJson)).put("nextCursor", JSONObject.NULL)
                path.startsWith("/api/assistant/routines") -> JSONObject().put("items", JSONArray().put(routineJson)).put("nextCursor", JSONObject.NULL)
                else -> goals("complete")
            }
        }) { path, body ->
            posts += path to body
            if (path == "/api/assistant/routines/$routineId") {
                JSONObject(routineJson.toString()).put("enabled", body.getBoolean("enabled")).put("revision", 4)
            } else JSONObject()
        }

        val matters = api.matters()
        assertEquals("整理年底复盘", matters[matterId]?.goal)
        assertEquals(WorkspaceTemplate.READING, matters[matterId]?.template)
        assertEquals(1, matters[matterId]?.evidenceCount)

        val routines = api.routines()
        assertEquals(1, routines.size)
        assertTrue(routines.single().enabled)
        val toggled = api.toggleRoutine(routines.single())
        assertFalse(toggled.enabled)
        assertEquals(4L, toggled.revision)

        api.matterCommand(JSONObject().put("type", "pause").put("matterId", matterId).put("expectedRevision", 5))
        assertEquals("/api/assistant/routines/$routineId", posts[0].first)
        assertEquals(3L, posts[0].second.getLong("expectedRevision"))
        assertFalse(posts[0].second.getBoolean("enabled"))
        assertEquals("/api/assistant/matter-commands", posts[1].first)
        assertEquals("pause", posts[1].second.getString("type"))
    }
}
