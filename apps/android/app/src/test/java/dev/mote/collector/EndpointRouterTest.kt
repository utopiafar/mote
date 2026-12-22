package dev.mote.collector

import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.net.UnknownHostException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class EndpointRouterTest {
    private val origin = "https://central.example"
    private val first = "http://192.168.1.8:47842"
    private val second = "http://10.0.0.9:9999"
    private var now = 0L
    @Volatile private var wifi: Long? = 1L
    private val probeCount = AtomicInteger()
    private var discoveries = 0
    private var urls = listOf(first)
    private var version = "1.0.0"

    private fun router(health: (String) -> Boolean = { true }) = EndpointRouter(
        wifiNetwork = { wifi }, clock = { now },
        probe = { probeCount.incrementAndGet(); health(it) },
        discover = { _, _ -> discoveries++; EndpointRouter.Endpoints(version, urls) },
    ).also { it.refresh("$origin/", "generated") }

    @Test fun cellularSkipsDiscoveryAndEveryProbe() {
        wifi = null
        val router = router()
        assertEquals("$origin/api/captures", router.resolve("$origin/api/captures"))
        assertEquals(0, discoveries)
        assertEquals(0, probeCount.get())
    }

    @Test fun cachedWinnerIsBoundToOneNetworkAndClearedWhenWifiChanges() {
        val router = router()
        assertEquals("$first/a", router.resolve("$origin/a"))
        assertEquals("$first/b", router.resolve("$origin/b"))
        assertEquals(1, probeCount.get())
        wifi = null
        assertEquals("$origin/x", router.resolve("$origin/x"))
        wifi = 2
        assertEquals("$origin/x", router.resolve("$origin/x"))
        router.refresh(origin, "generated")
        assertEquals("$first/x", router.resolve("$origin/x"))
        assertEquals(2, probeCount.get())
        wifi = 3
        assertEquals("$origin/x", router.resolve("$origin/x"))
    }

    @Test fun leavingWifiDuringProbeDiscardsTheWinner() {
        val router = router { wifi = null; true }
        assertEquals("$origin/a", router.resolve("$origin/a"))
        assertEquals(1, probeCount.get())
    }

    @Test fun parallelProbePicksFirstHealthyCandidateAndCoalescesConcurrentRequests() {
        urls = listOf(first, second)
        val slowStarted = CountDownLatch(1)
        val release = CountDownLatch(1)
        val router = router {
            if (it == first) { slowStarted.countDown(); release.await(3, TimeUnit.SECONDS) }
            else slowStarted.await(1, TimeUnit.SECONDS)
        }
        val callers = Executors.newFixedThreadPool(4)
        try {
            val answers = (1..4).map { callers.submit<String> { router.resolve("$origin/api/captures") } }
            for (answer in answers) assertEquals("$second/api/captures", answer.get(2, TimeUnit.SECONDS))
            assertEquals(2, probeCount.get())
        } finally { release.countDown(); callers.shutdownNow() }
    }

    @Test fun expiredActiveUrlReprobesAndMovesOn() {
        val router = router()
        assertEquals(first, router.resolve(origin))
        now += EndpointRouter.ACTIVE_TTL_MS
        assertEquals(first, router.resolve(origin))
        assertEquals(2, probeCount.get())
    }

    @Test fun deadOrThrowingCandidatesCoolDownForOneMinuteAndRefreshCannotResetTheTimer() {
        urls = listOf(first, second)
        val router = router { if (it == second) throw IOException("fixture") else now >= 60_000 }
        assertEquals(origin, router.resolve(origin))
        assertEquals(2, probeCount.get())
        now = 59_999
        router.refresh(origin, "generated", force = true)
        assertEquals(origin, router.resolve(origin))
        assertEquals(2, probeCount.get())
        now++
        assertEquals(first, router.resolve(origin))
    }

    @Test fun hangingProbesShareOne1200msDeadlineAndCoolDown() {
        assertEquals(1200, EndpointRouter.PROBE_MS)
        urls = listOf(first, second)
        val router = router { Thread.sleep(5_000); true }
        val started = System.nanoTime()
        assertEquals(origin, router.resolve(origin))
        assertEquals(origin, router.resolve(origin))
        val elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
        assertTrue("elapsed=$elapsed", elapsed in 1000..2400)
        assertEquals(2, probeCount.get())
    }

    @Test fun activeLanFailureFallsBackImmediatelyAndIgnoresUnrelatedOrigins() {
        val router = router()
        assertEquals("$first/api/a", router.resolve("$origin/api/a"))
        router.reportLanFailure("$second/api/b")
        assertEquals(first, router.resolve(origin))
        router.reportLanFailure("$first/api/captures")
        now = 59_999
        assertEquals(origin, router.resolve(origin))
        assertEquals(1, probeCount.get())
        now++
        assertEquals(first, router.resolve(origin))
        assertEquals(2, probeCount.get())
    }

    @Test fun cooldownIsPerCandidate() {
        val router = router()
        assertEquals(first, router.resolve(origin))
        router.reportLanFailure(first)
        urls = listOf(first, second)
        router.refresh(origin, "generated", force = true)
        assertEquals(second, router.resolve(origin))
    }

    @Test fun refreshIsRateLimitedPerTargetAndCapturesVersion() {
        val router = router()
        assertEquals("1.0.0", router.serverVersion)
        router.refresh(origin, "generated")
        assertEquals(1, discoveries)
        version = "2.0.0"
        router.refresh(origin, "generated", force = true)
        assertEquals("2.0.0", router.serverVersion)
        assertEquals(2, discoveries)
        now += EndpointRouter.REFRESH_MIN_MS
        router.refresh(origin, "generated")
        assertEquals(3, discoveries)
        router.refresh("https://other.example", "generated")
        assertEquals(4, discoveries)
        assertEquals(origin, router.resolve(origin))
    }

    @Test fun onlyStrictPrivateHttpOriginsReachTheProberOrLocalDns() {
        val allowed = listOf("http://10.0.0.9:47842", "http://172.16.0.1:80", "http://172.31.255.254:1",
            "http://192.168.0.1:65535", "HTTP://192.168.1.8:47842")
        val denied = listOf(
            "https://192.168.1.8:47842", "http://8.8.8.8:47842", "http://172.32.0.1:80", "http://172.15.0.1:80",
            "http://11.0.0.9:47842", "http://192.168.1.8", "http://192.168.1.8:0", "http://192.168.1.8:65536",
            "http://user@192.168.1.8:47842", "$first?x=1", "$first#f", "$first/path", "$first/%2F",
            "http://10.1.2.256:80", "http://010.1.2.3:80", "http://localhost:47842", "not a url", "")
        for (url in allowed) assertTrue(url, EndpointRouter.isRfc1918LanUrl(url))
        for (url in denied) assertFalse(url, EndpointRouter.isRfc1918LanUrl(url))
        urls = denied + first + first
        val router = router()
        assertEquals(first, router.resolve(origin))
        assertEquals(1, probeCount.get())
        assertEquals("192.168.1.8", LanDns.lookup("192.168.1.8.mote-lan.invalid").single().hostAddress)
        for (host in listOf("8.8.8.8", "127.0.0.1", "evil.example", "10.1.1.257")) {
            assertThrows(UnknownHostException::class.java) { LanDns.lookup("$host.mote-lan.invalid") }
        }
    }

    @Test fun configuredOriginUsesTheSameCanonicalHostAndPortAsOkHttp() {
        val router = EndpointRouter({ wifi }, probe = { true }, discover = { url, _ ->
            assertEquals(origin, url)
            EndpointRouter.Endpoints(version, urls)
        })
        router.refresh("https://CENTRAL.example:443/", "generated")
        assertEquals("$first/api/captures", router.resolve("$origin/api/captures"))
    }

    @Test fun pathsAndQueriesSurviveRewritingAndOtherOriginsAreUntouched() {
        val router = router()
        for (path in listOf("", "/", "/a/b?q=1", "/api/a%20b?next=%2F%2Fexample.org")) {
            assertEquals(first + path, router.resolve(origin + path))
        }
        for (url in listOf("https://other.example/x", "$origin.evil.org/api/status", "$origin:444/x", "$origin@other.example/path")) {
            assertEquals(url, router.resolve(url))
        }
    }
}
