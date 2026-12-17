package dev.mote.collector

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CentralNativeBridgeTest {
    @Test fun `authJson normalizes trailing slash and returns null when incomplete`() {
        assertEquals("null", CentralNativeBridgeContract.authJson("", "tok", 0))
        assertEquals("null", CentralNativeBridgeContract.authJson("https://mote.example", "", 0))
        val parsed = JSONObject(CentralNativeBridgeContract.authJson("https://mote.example///", "secret-tok", 9999L))
        assertEquals("https://mote.example", parsed.getString("baseUrl"))
        assertEquals("secret-tok", parsed.getString("token"))
        assertEquals(9999L, parsed.getLong("serverExpiresAt"))
    }

    @Test fun `captureStatusJson clamps negative counts and omits zero policyRevision`() {
        val initial = JSONObject(CentralNativeBridgeContract.captureStatusJson(false, true, -3, 0L))
        assertEquals(false, initial.getBoolean("capturing"))
        assertEquals(true, initial.getBoolean("paused"))
        assertEquals(0, initial.getInt("pendingUploads"))
        assertFalse(initial.has("policyRevision"))

        val active = JSONObject(CentralNativeBridgeContract.captureStatusJson(true, false, 4, 12L))
        assertEquals(12L, active.getLong("policyRevision"))
    }

    @Test fun `bundledAssetPath resolves static files and blocks api or traversal`() {
        assertEquals("mote-web/index.html", CentralNativeBridgeContract.bundledAssetPath("/"))
        assertEquals("mote-web/index.html", CentralNativeBridgeContract.bundledAssetPath(null))
        assertEquals("mote-web/assets/shell.js", CentralNativeBridgeContract.bundledAssetPath("/assets/shell.js?v=1"))
        assertNull(CentralNativeBridgeContract.bundledAssetPath("/api/memories"))
        assertNull(CentralNativeBridgeContract.bundledAssetPath("/api"))
        assertNull(CentralNativeBridgeContract.bundledAssetPath("/assets/../secret.txt"))
        assertNull(CentralNativeBridgeContract.bundledAssetPath("/assets\\win.js"))
    }

    @Test fun `mimeTypeFor maps web asset extensions and bootstrap exposes android bridge`() {
        assertEquals("text/html; charset=utf-8", CentralNativeBridgeContract.mimeTypeFor("mote-web/index.html"))
        assertEquals("text/javascript; charset=utf-8", CentralNativeBridgeContract.mimeTypeFor("mote-web/assets/a.mjs"))
        assertEquals("text/css; charset=utf-8", CentralNativeBridgeContract.mimeTypeFor("mote-web/assets/a.css"))
        assertEquals("image/svg+xml", CentralNativeBridgeContract.mimeTypeFor("mote-web/favicon.svg"))
        assertTrue(CentralNativeBridgeContract.BOOTSTRAP_JS.contains("platform: 'android'"))
        assertTrue(CentralNativeBridgeContract.BOOTSTRAP_JS.contains("window.moteNative"))
    }
}
