package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.UUID

class IngressV2ProtocolTest {
    private fun ack(kind: String, sourceId: String? = null): JSONObject {
        val id = UUID.randomUUID().toString()
        val inner = JSONObject().put("version", 2).put("id", id).put("kind", kind)
            .put("state", "received").put("duplicate", false)
        val outer = JSONObject().put("id", id).put("duplicate", false)
        if (sourceId != null) {
            for ((key, value) in mapOf("sourceId" to sourceId, "externalId" to "generated-item", "revision" to "generated-revision")) {
                inner.put(key, value); outer.put(key, value)
            }
        }
        return outer.put("receipt", inner)
    }

    @Test fun `upload writes carry version while reads do not`() {
        for (path in listOf("/api/captures", "/api/captures/bundle", "/api/capture-browser/reconcile", "/api/sources", "/api/sources/id/items", "/api/file-sync/v1/commit")) {
            assertTrue(IngressV2Protocol.uploadWrite("POST", "http://127.0.0.1:47842$path"))
        }
        assertFalse(IngressV2Protocol.uploadWrite("GET", "http://127.0.0.1:47842/api/captures"))
        assertFalse(IngressV2Protocol.uploadWrite("POST", "http://127.0.0.1:47842/api/devices/heartbeat"))
    }

    @Test fun fileReceiptIsBoundToExactRevision() {
        val valid = ack("file-revision","files")
        val item = JSONObject().put("externalId","generated-item").put("revision","generated-revision")
        assertTrue(IngressV2Protocol.validFile("files",item,valid))
        assertFalse(IngressV2Protocol.validFile("files",item.put("revision","wrong"),valid))
    }
}
