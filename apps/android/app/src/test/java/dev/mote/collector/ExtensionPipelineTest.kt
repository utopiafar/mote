package dev.mote.collector

import android.content.Context
import android.os.CancellationSignal
import java.util.UUID
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ExtensionPipelineTest {
    private fun source(retention: String = "snapshot") = LocalSource(name = "Generated source", kind = "local-files", uri = "content://fixture/root", retention = retention)
    private fun item(text: String = "generated") = JSONObject().put("externalId", "fixture:1").put("title", "Generated").put("text", text).put("kind", "file").put("layer", "snapshot")
    @Test fun `source registry rejects duplicate adapters and host privacy gate rejects content in references`() {
        val fake = object : SourceAdapter {
            override val kind = "plugin.synthetic"
            override val version = 1
            override val queueKind = SourceQueueKind.INDEXED
            override fun validateConfiguration(source: LocalSource) {}
            override fun available(context: Context, source: LocalSource) = true
            override fun lastScan(context: Context, source: LocalSource) = ""
            override fun scan(context: Context, source: LocalSource, cancellation: CancellationSignal) = SourceEmission.Indexed(SourceScan(listOf(item()), true, "2026-09-24T00:00:00Z"))
        }
        val registry = SourceAdapterRegistry().register(fake)
        assertSame(fake, registry.forKind("plugin.synthetic"))
        assertThrows(IllegalArgumentException::class.java) { registry.register(fake) }
        SourceAdapters.default.register(fake)
        source().copy(kind = "plugin.synthetic").validate()
        assertThrows(IllegalArgumentException::class.java) { SourcePrivacyGate.validate(source("reference"), item()) }
        SourcePrivacyGate.validate(source(), item())
    }
}
