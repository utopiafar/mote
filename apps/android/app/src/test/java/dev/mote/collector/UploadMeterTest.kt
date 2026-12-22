package dev.mote.collector
import org.junit.Assert.*
import org.junit.Test
class UploadMeterTest {
    @Test fun includesTransportBytesAndFallsToZeroWhenIdle() {
        // Start beyond any real transport samples from earlier JVM tests.
        val start = System.nanoTime() / 1_000_000 + 2_000
        UploadMeter.rate(start)
        UploadMeter.add(2048, start + 1)
        UploadMeter.add(1024, start + 1000)
        assertEquals(1536.0, UploadMeter.rate(start + 1001), 0.0)
        assertEquals(512.0, UploadMeter.rate(start + 2001), 0.0)
        assertEquals(0.0, UploadMeter.rate(start + 3001), 0.0)
    }
}
