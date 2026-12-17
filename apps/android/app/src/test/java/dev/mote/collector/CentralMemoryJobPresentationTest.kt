package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CentralMemoryJobPresentationTest {
    @Test fun sourceRevisionMakesTheHistoricalTaskReadableWithoutRetryControls() {
        val job = JSONObject("""{"status":"superseded","failedBatches":0,"supersededBatches":1,"errorCode":"evidence_changed"}""")
        assertTrue(CentralMemoryJobPresentation.superseded(job))
        assertEquals("已更新至新版本", CentralMemoryJobPresentation.status(job))
        val notice = CentralMemoryJobPresentation.notice(job).orEmpty()
        assertTrue("The history is retained", notice.contains("历史结果保留"))
        assertTrue("The notice points to current material", notice.contains("当前资料"))
        assertTrue(CentralMemoryJobPresentation.controls(job).isEmpty())
    }

    @Test fun aMixedTaskKeepsItsActualProcessingFailureAndRetry() {
        val job = JSONObject("""{"status":"failed","failedBatches":1,"supersededBatches":1,"errorCode":"memory_capacity_saturated"}""")
        assertFalse(CentralMemoryJobPresentation.superseded(job))
        assertEquals("failed", CentralMemoryJobPresentation.status(job))
        assertNull(CentralMemoryJobPresentation.notice(job))
        assertTrue(CentralMemoryJobPresentation.controls(job).any { it.first == "retry" })
    }

    @Test fun olderCentralReceiptsAreNotReclassifiedFromErrorCodesOrCounts() {
        val job = JSONObject("""{"status":"failed","failedBatches":1,"supersededBatches":1,"errorCode":"evidence_changed"}""")
        assertFalse(CentralMemoryJobPresentation.superseded(job))
        assertEquals("failed", CentralMemoryJobPresentation.status(job))
        assertNull(CentralMemoryJobPresentation.notice(job))
        assertEquals(listOf("pause", "resume", "cancel", "retry"), CentralMemoryJobPresentation.controls(job).map { it.first })
    }
}
