package dev.mote.collector.plugins

import org.junit.Assert.assertFalse
import org.junit.Test
import java.io.File

class ManifestCleanlinessTest {
    private fun manifestFile(): File = listOf(
        File("src/main/AndroidManifest.xml"),
        File("app/src/main/AndroidManifest.xml"),
        File(System.getProperty("user.dir"), "src/main/AndroidManifest.xml"),
        File(System.getProperty("user.dir"), "app/src/main/AndroidManifest.xml"),
    ).firstOrNull(File::isFile) ?: error("AndroidManifest.xml not found")

    @Test
    fun `AndroidManifest contains zero retired mote plugin owner tags`() {
        val text = manifestFile().readText()
        assertFalse("AndroidManifest.xml must not contain mote.plugin.owner tags", text.contains("mote.plugin.owner"))
    }
}
