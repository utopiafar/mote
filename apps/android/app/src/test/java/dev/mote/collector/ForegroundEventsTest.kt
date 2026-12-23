package dev.mote.collector

import android.os.Looper
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.net.InetAddress
import java.time.Duration
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
@LooperMode(LooperMode.Mode.PAUSED)
class ForegroundEventsTest {
    private val ready = "event: ready\r\ndata: {\"revisions\":{\"nav\":1,\"plugin-builds\":3}}\r\n\r\n"
    private val change = "event: revision\ndata: {\"domains\":[\"nav\"],\"revisions\":{\"nav\":2}}\n\n"

    @Test fun readyAndHeartbeatDoNotInvalidatePluginPagesOrRepeatNotifications() {
        val frames = mutableListOf<Set<String>>()
        readProjectionStream(Buffer().writeUtf8(ready + ": ping\n\n" + change + change)) { frames.add(it) }
        assertEquals(listOf(emptySet(), setOf("nav")), frames)
        assertFalse(ProjectionUpdate(true, frames.last()).affects("plugin-builds"))
        assertTrue(ProjectionUpdate(true, reconnect = true).affects("plugin-builds"))
    }

    @Test fun sharedForegroundTransportReconcilesAfterEofAndStopsOnLastRelease() {
        val server = MockWebServer()
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        val origin = "http://127.0.0.1:${server.port}"
        val access = CentralAccess.Selection(origin, CentralClient(origin, "generated-foreground"), 42)
        val first = mutableListOf<ProjectionUpdate>()
        val second = mutableListOf<ProjectionUpdate>()
        val nav = ForegroundEvents { first.add(it) }
        val page = ForegroundEvents { second.add(it) }
        val main = shadowOf(Looper.getMainLooper())
        fun waitFor(condition: () -> Boolean) {
            val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
            while (!condition() && System.nanoTime() < until) { main.idle(); Thread.sleep(5) }
            assertTrue(condition())
        }
        try {
            repeat(2) { server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setChunkedBody(ready + change, 7)) }
            nav.observe(access)
            page.observe(access)
            waitFor { first.size >= 3 }
            assertEquals(listOf(ProjectionUpdate(true), ProjectionUpdate(true, setOf("nav")), ProjectionUpdate(false)), first)
            assertEquals(first, second)
            assertEquals(1, server.requestCount)
            val request = server.takeRequest()
            assertEquals("/api/events", request.path)
            assertEquals("Bearer generated-foreground", request.getHeader("Authorization"))
            nav.close()
            main.idleFor(Duration.ofSeconds(1))
            waitFor { second.size >= 6 }
            assertTrue(second[3].reconnect)
            assertEquals(3, first.size)
            page.close()
            main.idleFor(Duration.ofMinutes(5))
            assertEquals(2, server.requestCount)
        } finally {
            nav.close()
            page.close()
            server.shutdown()
        }
    }
}
