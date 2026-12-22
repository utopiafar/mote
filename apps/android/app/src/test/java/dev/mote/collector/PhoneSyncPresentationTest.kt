package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PhoneSyncPresentationTest {
    private val facts = PhoneSyncFacts(
        server = "https://generated.invalid", connected = true, sendPaused = false, syncState = "error",
        waitingReason = null, sendMethod = "定时发送", pending = 3, blocked = 0, sourceIssues = 0,
        activeUploads = 0, uploadBytesPerSec = 0.0, lastAcknowledgedAt = null,
    )

    @Test fun transientFailuresNeverDisconnectOrDisableManualRetry() {
        for (status in listOf(408, 429, 500, 502, 503, 504)) {
            var connected = true
            val client = CentralClient(facts.server, "generated", transport = { _, _, _, _, _ ->
                status to JSONObject().put("error", "unauthorized")
            }, unauthorized = { connected = false })
            val failure = assertThrows(CentralFailure::class.java) { client.get("/api/status") }
            assertEquals(status, failure.status)
            assertFalse(failure.message.orEmpty().contains("重新连接"))
            val view = PhoneSyncPresentation.project(facts.copy(connected = connected, uploadBytesPerSec = 256.0))
            assertTrue(view.connected)
            assertTrue(view.canSyncNow)
            assertFalse(view.needsConnect)
            assertEquals(PhoneSyncTone.NEUTRAL, view.tone)
            assertEquals(PhoneSyncStage.QUEUED, view.stage)
            assertEquals("等待网络或服务恢复", view.headline)
            assertEquals("待同步 3 条 · 稍后自动继续", view.detail)
        }
    }

    @Test fun missingNetworkAndNoPendingWorkKeepRetryAvailable() {
        for (state in listOf("waiting", "error")) for (pending in listOf(null, 0, 5)) {
            val view = PhoneSyncPresentation.project(facts.copy(syncState = state,
                waitingReason = "等待网络或服务恢复", offline = true, pending = pending))
            assertTrue(view.connected && view.canSyncNow)
            assertFalse(view.needsConnect)
            assertEquals(PhoneSyncTone.NEUTRAL, view.tone)
            assertEquals("等待网络或服务恢复", view.headline)
        }
        val manual = PhoneSyncPresentation.project(facts.copy(manual = true))
        assertEquals("再次点击立即同步", manual.detail)
        assertFalse(manual.pillLabel.contains("自动"))
    }

    @Test fun rejectedNodeCredentialsAndMissingPairingAreTheOnlyReconnectStates() {
        for (status in listOf(401, 403)) {
            for (code in listOf("", "unauthorized", "connection_revoked", "google_not_connected", "origin_denied", "connection_scope_denied")) {
                var connected = true
                val client = CentralClient(facts.server, "generated", transport = { _, _, _, _, _ ->
                    status to JSONObject().put("error", code)
                }, unauthorized = { connected = false })
                assertThrows(CentralFailure::class.java) { client.get("/api/status") }
                val rejected = code in listOf("", "unauthorized", "connection_revoked")
                val view = PhoneSyncPresentation.project(facts.copy(connected = connected))
                assertEquals(code, rejected, view.needsConnect)
                assertEquals(code, !rejected, view.canSyncNow)
                assertEquals(code, rejected, view.headline == "需要重新连接")
            }
        }
        val missing = PhoneSyncPresentation.project(facts.copy(connected = false))
        assertTrue(missing.needsConnect)
        assertFalse(missing.canSyncNow)
        val local = PhoneSyncPresentation.project(facts.copy(server = "", connected = false))
        assertEquals("仅保存在本机", local.headline)
    }

    @Test fun pauseAndStorageFailuresAreSeparateFromCredentialLoss() {
        val pause = PhoneSyncPresentation.project(facts.copy(sendPaused = true))
        assertTrue(pause.connected)
        assertFalse(pause.canSyncNow)
        assertFalse(pause.needsConnect)
        for (state in listOf(facts.copy(historyUnavailable = true), facts.copy(blocked = 2), facts.copy(syncState = "blocked"))) {
            val view = PhoneSyncPresentation.project(state)
            assertTrue(view.connected && view.canSyncNow)
            assertFalse(view.needsConnect)
            assertEquals(PhoneSyncTone.WARN, view.tone)
            assertFalse(view.headline.contains("网络"))
        }
    }
}
