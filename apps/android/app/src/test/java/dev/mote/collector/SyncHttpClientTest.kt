package dev.mote.collector

import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.Dns
import okhttp3.Protocol
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Loopback HTTP/1.1, TLS with HTTP/2, and same-call fallback from LAN. */
class SyncHttpClientTest {
    private val originalClient = SyncHttpClient.client
    private val originalRouter = EndpointRouter.instance
    private val originalUnauthorized = HttpJson.onUnauthorized
    private val executor = Executors.newCachedThreadPool()
    private val server = MockWebServer()
    private val origin get() = "http://127.0.0.1:${server.port}"
    private val lan get() = "http://192.168.1.8:${server.port}"
    private val token = "generated-http-fixture"
    private val requests = CopyOnWriteArrayList<Seen>()
    private val rejected = CopyOnWriteArrayList<String>()
    private val unblock = CountDownLatch(1)
    private val lanStarted = CountDownLatch(1)
    @Volatile private var lanStatus = 200
    @Volatile private var healthStatus = 200
    @Volatile private var healthBody = """{"ok":true}"""
    @Volatile private var wifi: Long? = 5L
    private data class Seen(val method: String, val path: String, val host: String, val sequence: Int,
        val auth: String?, val ingress: String?, val contentType: String?, val body: ByteArray)

    @Before fun start() {
        EndpointRouter.instance = null
        // Map only the fixture's LAN name to the local listener. No LAN or external network is contacted.
        SyncHttpClient.client = originalClient.newBuilder().dns(object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                check(hostname == "127.0.0.1" || hostname == "192.168.1.8.mote-lan.invalid")
                return listOf(InetAddress.getByName("127.0.0.1"))
            }
        }).build()
        HttpJson.onUnauthorized = { url, credential -> rejected += "$url $credential" }
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = respond(request)
        }
        server.start(InetAddress.getByName("127.0.0.1"), 0)
    }

    @After fun close() {
        unblock.countDown()
        server.shutdown()
        executor.shutdownNow()
        EndpointRouter.instance = originalRouter
        SyncHttpClient.client = originalClient
        HttpJson.onUnauthorized = originalUnauthorized
    }

    private fun respond(request: RecordedRequest): MockResponse {
        val path = checkNotNull(request.path)
        val host = checkNotNull(request.getHeader("Host"))
        requests += Seen(checkNotNull(request.method), path, host, request.sequenceNumber,
            request.getHeader("Authorization"), request.getHeader(IngressV2Protocol.HEADER),
            request.getHeader("Content-Type"), request.body.readByteArray())
        val response = MockResponse().setHeader("ETag", "generated-revision")
        val onLan = host == lan.removePrefix("http://")
        var code = 200
        val reply = when {
            path == "/api/sync/endpoints" -> """{"serverVersion":"fixture-1","lanUrls":["$lan"]}"""
            path == "/api/health" -> { code = healthStatus; healthBody }
            path == "/api/redirect" -> { code = 302; response.setHeader("Location", "$origin/api/destination"); "" }
            path == "/api/large" -> "x".repeat(8193)
            path == "/api/slow" || path.startsWith("/api/assistant-notifications?") -> { unblock.await(5, TimeUnit.SECONDS); "{}" }
            path.startsWith("/api/failure/") -> { code = path.substringAfterLast('/').toInt(); """{"error":"unauthorized"}""" }
            path == "/api/scope" -> { code = 403; """{"error":{"code":"connection_scope_denied"}}""" }
            onLan && path == "/api/inflight" -> {
                lanStarted.countDown()
                unblock.await(6, TimeUnit.SECONDS)
                """{"route":"lan"}"""
            }
            onLan && path == "/api/delayed" -> {
                response.setBodyDelay(1, TimeUnit.SECONDS)
                """{"route":"lan"}"""
            }
            onLan && lanStatus == -1 -> return response.setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
            onLan && lanStatus == -2 -> return response.setBody("{").setHeader("Content-Length", 20)
                .setSocketPolicy(SocketPolicy.DISCONNECT_AT_END)
            onLan -> { code = lanStatus; """{"route":"lan"}""" }
            else -> """{"route":"configured"}"""
        }
        if (request.method != "HEAD") response.setBody(reply)
        return response.setResponseCode(code)
    }

    private fun discover(): EndpointRouter {
        val router = EndpointRouter(wifiNetwork = { wifi })
        EndpointRouter.instance = router
        router.refresh(origin, token)
        return router
    }

    @Test fun defaultsAndPerRequestOverridesReuseOneConnection() {
        val client = SyncHttpClient.client
        assertEquals(10_000, client.connectTimeoutMillis)
        assertEquals(20_000, client.writeTimeoutMillis)
        assertEquals(30_000, client.readTimeoutMillis)
        assertEquals(60_000, client.callTimeoutMillis)
        assertTrue(client.retryOnConnectionFailure)
        assertFalse(client.followRedirects)
        assertTrue(Protocol.HTTP_2 in client.protocols)
        assertSame(originalClient.connectionPool, client.connectionPool)
        assertEquals(200, HttpJson.get("$origin/api/one", token).first)
        SyncHttpClient.newCall("GET", "$origin/api/two", readTimeoutMs = 5_000).execute().use { it.body!!.bytes() }
        assertEquals(200, HttpJson.request("PATCH", "$origin/api/sources/id", JSONObject().put("n", 1), token).first)
        assertEquals(3, requests.size)
        assertEquals(listOf(0, 1, 2), requests.map { it.sequence })
        assertEquals("PATCH", requests.last().method)
        assertEquals("Bearer $token", requests.last().auth)
        assertEquals(IngressV2Protocol.VERSION, requests.last().ingress)
        assertEquals(1, JSONObject(String(requests.last().body)).getInt("n"))
    }

    @Test fun concurrentHttp2RequestsMultiplexOverTheSameTlsConnection() {
        val connections = CopyOnWriteArrayList<okhttp3.Connection>()
        val slowStarted = CountDownLatch(1)
        SyncHttpClient.client = GeneratedCentralTls.trustingLoopback(SyncHttpClient.client).newBuilder()
            .addNetworkInterceptor { chain ->
                connections += checkNotNull(chain.connection())
                chain.proceed(chain.request())
            }.build()
        MockWebServer().use { tls ->
            tls.useHttps(GeneratedCentralTls.serverTls, false)
            tls.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.path == "/api/first") {
                        slowStarted.countDown()
                        unblock.await(6, TimeUnit.SECONDS)
                    }
                    return MockResponse().setBody("{}")
                }
            }
            tls.start(InetAddress.getByName("127.0.0.1"), 0)
            fun fetch(key: String) = executor.submit<Protocol> {
                SyncHttpClient.newCall("GET", "https://127.0.0.1:${tls.port}/api/$key").execute().use {
                    assertEquals("{}", it.body!!.string())
                    it.protocol
                }
            }
            val first = fetch("first")
            try {
                assertTrue(slowStarted.await(4, TimeUnit.SECONDS))
                assertEquals(Protocol.HTTP_2, fetch("second").get(3, TimeUnit.SECONDS))
                assertFalse("the first stream is still open", first.isDone)
                assertEquals(2, connections.size)
                assertSame(connections[0], connections[1])
            } finally { unblock.countDown() }
            assertEquals(Protocol.HTTP_2, first.get(3, TimeUnit.SECONDS))
        }
    }

    @Test fun blobHelpersPreserveBytesHeadersAndResponseBounds() {
        val auth = mapOf("Authorization" to "Bearer $token")
        val content = ByteArray(130_001) { it.toByte() }
        val path = "$origin/api/sync/blobs/generated"
        val head = SyncHttpClient.head(path, auth)
        assertEquals(200, head.first)
        assertEquals("generated-revision", head.second.entries.single { it.key.equals("ETag", true) }.value)
        val put = SyncHttpClient.putBytes(path, content, "application/octet-stream", auth)
        assertEquals(200, put.first)
        assertEquals("configured", JSONObject(String(put.second!!)).getString("route"))
        assertEquals(listOf("HEAD", "PUT"), requests.map { it.method })
        assertEquals("application/octet-stream", requests.last().contentType)
        assertArrayEquals(content, requests.last().body)
        assertThrows(IllegalArgumentException::class.java) {
            SyncHttpClient.putBytes("$origin/api/large", content, "application/octet-stream", auth, 8192)
        }
        assertThrows(IllegalArgumentException::class.java) {
            HttpJson.request("GET", "$origin/api/large", null, maxResponseBytes = 8192)
        }
        assertEquals(200, HttpJson.get("$origin/api/recovered").first)
    }

    @Test fun rejectsRedirectsAndOnlyInvalidatesNodeCredentialsForAuthenticationFailures() {
        assertEquals(302, HttpJson.get("$origin/api/redirect", token).first)
        assertEquals(1, requests.size)
        for (status in listOf(500, 502, 408, 401, 403)) {
            assertEquals(status, HttpJson.get("$origin/api/failure/$status", token).first)
        }
        HttpJson.get("$origin/api/scope", token)
        HttpJson.get("$origin/api/failure/401")
        assertEquals(listOf("$origin/api/failure/401 $token", "$origin/api/failure/403 $token"), rejected)
    }

    @Test fun cancellationSeparatesSendingFromCentralAndUntracksClosedBodies() {
        val sent = SyncHttpClient.newCall("GET", "$origin/api/finished", collectorSending = true)
        sent.execute().use { it.body!!.bytes() }
        val send = SyncHttpClient.newCall("GET", "$origin/api/slow", collectorSending = true)
        val read = SyncHttpClient.newCall("GET", "$origin/api/slow")
        val notice = SyncHttpClient.newCall("GET", "$origin/api/assistant-notifications?scope=all")
        val jobs = listOf(send, read, notice).map { call -> executor.submit<Boolean> {
            try { call.execute().use { it.body!!.bytes() }; false } catch (_: IOException) { true }
        } }
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while (requests.size < 4 && System.nanoTime() < until) Thread.sleep(5)
        assertEquals(4, requests.size)
        SyncHttpClient.cancelNotificationReads()
        assertTrue(jobs[2].get(1, TimeUnit.SECONDS))
        assertTrue(notice.isCanceled())
        assertFalse(send.isCanceled())
        assertFalse(read.isCanceled())
        HttpJson.cancelSending()
        assertTrue(jobs[0].get(1, TimeUnit.SECONDS))
        assertTrue(send.isCanceled())
        assertFalse(read.isCanceled())
        assertFalse(sent.isCanceled())
        HttpJson.cancelActive()
        assertTrue(jobs[1].get(1, TimeUnit.SECONDS))
        assertTrue(read.isCanceled())
    }

    @Test fun discoveryIsAuthenticatedProbesAreAnonymousAndWifiExitUsesOriginalOrigin() {
        val router = discover()
        assertEquals("fixture-1", router.serverVersion)
        val path = "/api/captures?cursor=a%2Fb"
        assertEquals("lan", HttpJson.get(origin + path, token).second!!.getString("route"))
        assertEquals(listOf("/api/sync/endpoints", "/api/health", path), requests.map { it.path })
        assertEquals(listOf("Bearer $token", null, "Bearer $token"), requests.map { it.auth })
        assertEquals(listOf(origin, lan, lan), requests.map { "http://${it.host}" })
        router.refresh(origin, token, force = true)
        assertEquals(origin, "http://${requests.last().host}")
        val prepared = SyncHttpClient.newCall("GET", origin + path)
        wifi = null
        prepared.execute().use { assertEquals("configured", JSONObject(it.body!!.string()).getString("route")) }
        assertEquals(origin, "http://${requests.last().host}")
    }

    @Test fun healthRequiresExactly200AndBooleanTrue() {
        for ((status, body) in listOf(503 to """{"ok":true}""", 201 to """{"ok":true}""",
            200 to """{"ok":"true"}""", 200 to """{"ok":false}""", 200 to "not JSON")) {
            healthStatus = status
            healthBody = body
            assertFalse(EndpointRouter.probeHealth(lan))
        }
        assertEquals(1200L, TimeUnit.NANOSECONDS.toMillis(SyncHttpClient.probeCall("$lan/api/health").timeout().timeoutNanos()))
    }

    @Test fun sameCallFallsBackOnServerErrorCredentialRejectionAndIoFailureWithNoDuplicateInvalidation() {
        for (failure in listOf(502, 401, 403, 408, 302, -1, -2)) {
            discover()
            lanStatus = failure
            val before = requests.size
            val url = "$origin/api/captures"
            val result = HttpJson.post(url, JSONObject().put("id", "generated"), token)
            assertEquals("failure=$failure", 200, result.first)
            assertEquals("configured", result.second!!.getString("route"))
            assertTrue(rejected.isEmpty())
            val attempts = requests.drop(before).filter { it.path == "/api/captures" }
            assertEquals(lan, "http://${attempts.first().host}")
            assertEquals(origin, "http://${attempts.last().host}")
            assertArrayEquals(attempts.first().body, attempts.last().body)
            assertTrue(attempts.all { it.auth == "Bearer $token" && it.ingress == "2" })
            val count = requests.size
            HttpJson.get(url, token)
            assertEquals(count + 1, requests.size)
            assertEquals(origin, "http://${requests.last().host}")
        }
    }

    @Test fun leavingWifiInterruptsAnInflightLanReadAndPreservesTheLogicalCall() {
        val router = discover()
        val result = executor.submit<String> { HttpJson.get("$origin/api/inflight", token).second!!.getString("route") }
        try {
            assertTrue(lanStarted.await(3, TimeUnit.SECONDS))
            wifi = null
            router.onNetworkChanged()
            assertEquals("configured", result.get(2, TimeUnit.SECONDS))
            assertEquals(listOf(lan, origin), requests.filter { it.path == "/api/inflight" }.map { "http://${it.host}" })
        } finally { unblock.countDown() }
    }

    @Test fun lanReadTimeoutFallsBackBeforeDeliveringBytesAndCoolsTheRoute() {
        val router = discover()
        val url = "$origin/api/delayed"
        SyncHttpClient.newCall("GET", url, readTimeoutMs = 250, maxResponseBytes = 1024).execute().use {
            assertEquals("configured", JSONObject(it.body!!.string()).getString("route"))
        }
        assertEquals(listOf(lan, origin), requests.filter { it.path == "/api/delayed" }.map { "http://${it.host}" })
        assertEquals(url, router.resolve(url))
    }

    @Test fun pairingAndInteractiveActionsStayOnConfiguredOrigin() {
        discover()
        for (path in listOf("/api/connections/redeem", "/api/login/exchange", "/api/actions")) {
            assertEquals(200, HttpJson.post(origin + path, JSONObject()).first)
        }
        assertEquals(200, HttpJson.request("PUT", "$origin/api/configuration", JSONObject(), token).first)
        assertTrue(requests.all { "http://${it.host}" == origin })
    }
}
