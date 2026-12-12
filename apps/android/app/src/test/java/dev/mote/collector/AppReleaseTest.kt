package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files

class AppReleaseTest {
    private val sampleHash = "a".repeat(64)

    private fun githubRelease(
        tag: String,
        assetName: String,
        size: Long = 60_000_000L,
        digest: Any? = "sha256:$sampleHash",
        draft: Boolean = false,
        prerelease: Boolean = false,
        repository: String = "utopiafar/mote",
        state: String = "uploaded",
        downloadUrl: String = "https://github.com/$repository/releases/download/$tag/$assetName",
    ): JSONObject = JSONObject()
        .put("tag_name", tag)
        .put("draft", draft)
        .put("prerelease", prerelease)
        .put("assets", JSONArray().put(
            JSONObject()
                .put("name", assetName)
                .put("size", size)
                .put("state", state)
                .put("browser_download_url", downloadUrl)
                .apply { if (digest != null) put("digest", digest) }
        ))

    @Test fun devFeedSelectsHighestRunAndRejectsProdOrMismatchedDevAssets() {
        val page = JSONArray()
            .put(githubRelease("android-v0.0.99", "mote-android-arm64-0.0.99.apk", prerelease = false))
            .put(githubRelease("desktop-dev-99-abcdef012345", "mote-desktop-macos-dev-arm64-0.0.92.zip", prerelease = true))
            .put(githubRelease("android-dev-46-275c533fe529", "mote-android-dev-arm64-0.0.92-build.46.apk", prerelease = true))
            .put(githubRelease("android-dev-48-bc2219de4d4b", "mote-android-dev-arm64-0.0.92-build.48.apk", size = 62_573_141L, prerelease = true))
            .put(githubRelease("android-dev-49-aaaaaaaaaaaa", "mote-android-dev-arm64-0.0.92-build.49.apk", draft = true, prerelease = true))
            .put(githubRelease("android-dev-50-bbbbbbbbbbbb", "mote-android-dev-arm64-0.0.92-build.50.apk", prerelease = false))
            .put(githubRelease("android-dev-51-cccccccccccc", "mote-android-dev-arm64-0.0.92-build.50.apk", prerelease = true))
            .put(githubRelease("android-dev-52-dddddddddddd", "mote-android-arm64-0.0.92.apk", prerelease = true))
        val requested = mutableListOf<String>()
        val network = UpdateNetwork(open = { url -> requested.add(url.toString()); Fake(url, page.toString().toByteArray(), 200) })
        val release = network.check(UpdateConfig(channel = "dev"))
        assertEquals("android-dev-48-bc2219de4d4b", release.tag)
        assertEquals("0.0.92-dev.48", release.version)
        assertEquals("dev", release.channel)
        assertEquals("android-dev-48-bc2219de4d4b", network.selectedTag)
        assertEquals("0.0.92-dev.48", network.selectedVersion)
        val asset = release.asset(AppReleaseVerifier.DEV_PACKAGE_NAME)!!
        assertNull(release.asset(AppReleaseVerifier.PROD_PACKAGE_NAME))
        assertEquals("mote-android-dev-arm64-0.0.92-build.48.apk", asset.name)
        assertEquals(1_000_000_048L, asset.versionCode)
        assertEquals("0.0.92-dev.48", asset.versionName)
        assertEquals(62_573_141L, asset.size)
        assertEquals(sampleHash, asset.sha256)
        assertEquals(listOf("https://api.github.com/repos/utopiafar/mote/releases?per_page=100&page=1"), requested)
    }

    @Test fun devFeedOrdersByMonotonicRunEvenAcrossBaseVersions() {
        val page = JSONArray()
            .put(githubRelease("android-dev-48-bc2219de4d4b", "mote-android-dev-arm64-0.1.0-build.48.apk", prerelease = true))
            .put(githubRelease("android-dev-49-0f26fc1ef2f3", "mote-android-dev-arm64-0.0.92-build.49.apk", prerelease = true))
        val network = UpdateNetwork(open = { url -> Fake(url, page.toString().toByteArray(), 200) })
        val release = network.check(UpdateConfig(channel = "dev"))
        assertEquals("android-dev-49-0f26fc1ef2f3", release.tag)
        assertEquals(1_000_000_049L, release.asset(AppReleaseVerifier.DEV_PACKAGE_NAME)!!.versionCode)
    }

    @Test fun paginatedStableFeedSelectsOnlyProdAndroidReleasesAndSkipsLegacyOrDev() {
        val first = JSONArray()
        repeat(100) { first.put(githubRelease("desktop-v9.0.$it", "mote-desktop-macos-arm64-9.0.$it.zip")) }
        val second = JSONArray()
            .put(githubRelease("central-v8.0.0", "mote-server-8.0.0.tar.gz"))
            .put(githubRelease("v99.0.0", "mote-android-arm64-99.0.0.apk"))
            .put(githubRelease("android-dev-99-abcdef012345", "mote-android-dev-arm64-0.9.0-build.99.apk", prerelease = true))
            .put(githubRelease("android-v0.0.89", "mote-android-dev-arm64-0.0.89.apk", prerelease = true))
            .put(githubRelease("android-v0.5.0", "mote-android-arm64-0.5.0.apk"))
            .put(githubRelease("android-v0.6.0", "mote-android-arm64-0.6.0.apk"))
            .put(githubRelease("android-v9.0.0", "mote-android-arm64-9.0.0.apk", draft = true))
            .put(githubRelease("android-v1.0.0-beta.1", "mote-android-arm64-1.0.0-beta.1.apk", prerelease = true))
        val requested = mutableListOf<String>()
        val network = UpdateNetwork(open = { url ->
            requested.add(url.toString())
            val body = if (url.query.endsWith("page=1")) first else second
            Fake(url, body.toString().toByteArray(), 200)
        })
        val release = network.check(UpdateConfig(channel = "stable"))
        assertEquals("0.6.0", release.version)
        assertEquals("android-v0.6.0", release.tag)
        assertEquals("mote-android-arm64-0.6.0.apk", release.asset(AppReleaseVerifier.PROD_PACKAGE_NAME)!!.name)
        assertNull(release.asset(AppReleaseVerifier.DEV_PACKAGE_NAME))
        assertEquals(2, requested.size)
        assertFalse(requested.any { it.endsWith("/latest") || it.endsWith("mote-release.json") })
    }

    @Test fun previewFeedSelectsHighestSemverAcrossBetaAndStableProdReleases() {
        val page = JSONArray()
            .put(githubRelease("android-dev-99-abcdef012345", "mote-android-dev-arm64-9.0.0-build.99.apk", prerelease = true))
            .put(githubRelease("android-v0.0.89", "mote-android-dev-arm64-0.0.89.apk", prerelease = true))
            .put(githubRelease("android-v0.6.0-beta.2", "mote-android-arm64-0.6.0-beta.2.apk", prerelease = true))
            .put(githubRelease("android-v0.6.0-beta.10", "mote-android-arm64-0.6.0-beta.10.apk", prerelease = true))
            .put(githubRelease("desktop-v9.0.0-beta.1", "mote-desktop-macos-arm64-9.0.0-beta.1.zip", prerelease = true))
            .put(githubRelease("android-v0.5.0", "mote-android-arm64-0.5.0.apk", prerelease = false))
            .put(githubRelease("android-v0.7.0-beta.1", "mote-android-arm64-0.7.0-beta.1.apk", draft = true, prerelease = true))
        val network = UpdateNetwork(open = { url -> Fake(url, page.toString().toByteArray(), 200) })
        val beta = network.check(UpdateConfig(channel = "preview"))
        assertEquals("0.6.0-beta.10", beta.version)
        assertEquals("android-v0.6.0-beta.10", beta.tag)

        // When 0.6.0 stable ships after 0.6.0-beta.10, preview graduates cleanly to 0.6.0.
        page.put(githubRelease("android-v0.6.0", "mote-android-arm64-0.6.0.apk", prerelease = false))
        val graduated = UpdateNetwork(open = { url -> Fake(url, page.toString().toByteArray(), 200) }).check(UpdateConfig(channel = "preview"))
        assertEquals("0.6.0", graduated.version)
        assertEquals("android-v0.6.0", graduated.tag)
    }

    @Test fun feedsRejectRetiredUnifiedTagsUntrustedDownloadUrlsAndRespectPageLimit() {
        val badUrl = githubRelease("android-v0.6.0", "mote-android-arm64-0.6.0.apk", downloadUrl = "https://example.com/mote-android-arm64-0.6.0.apk")
        val badDigest = githubRelease("android-v0.6.0", "mote-android-arm64-0.6.0.apk", digest = "md5:1234")
        val legacy = JSONArray()
            .put(githubRelease("desktop-v9.0.0", "mote-desktop-macos-arm64-9.0.0.zip"))
            .put(githubRelease("v0.5.0", "mote-android-arm64-0.5.0.apk"))
            .put(badUrl)
            .put(badDigest)
        val network = UpdateNetwork(open = { url -> Fake(url, legacy.toString().toByteArray(), 200) })
        assertEquals("not_found", assertThrows(UpdateFailure::class.java) { network.check(UpdateConfig()) }.code)

        val full = JSONArray(); repeat(100) { full.put(githubRelease("central-v8.0.$it", "mote-server-8.0.$it.tar.gz")) }
        var pages = 0
        val bounded = UpdateNetwork(open = { url -> pages++; Fake(url, full.toString().toByteArray(), 200) })
        assertEquals("not_found", assertThrows(UpdateFailure::class.java) { bounded.check(UpdateConfig()) }.code)
        assertEquals(10, pages)
    }

    @Test fun storedCandidateRoundTripsAndRejectsChannelOrRepositoryMismatch() {
        val devJson = githubRelease("android-dev-48-bc2219de4d4b", "mote-android-dev-arm64-0.0.92-build.48.apk", prerelease = true)
        val devConfig = UpdateConfig(channel = "dev")
        val release = AppReleaseVerifier.parseGitHubRelease(devJson, devConfig)!!
        val bytes = release.toJson().toString().toByteArray(Charsets.UTF_8)
        assertEquals(release, AppReleaseVerifier.parseStoredCandidate(bytes, devConfig))
        assertThrows(UpdateFailure::class.java) { AppReleaseVerifier.parseStoredCandidate(bytes, UpdateConfig(channel = "stable")) }
        assertThrows(UpdateFailure::class.java) { AppReleaseVerifier.parseStoredCandidate(bytes, UpdateConfig(repository = "other/mote", channel = "dev")) }
        assertThrows(UpdateFailure::class.java) { AppReleaseVerifier.parseStoredCandidate(ByteArray(AppReleaseVerifier.MAX_CANDIDATE + 1), devConfig) }

        val tamperedUrl = release.toJson().apply {
            getJSONArray("assets").getJSONObject(0).put("url", "https://example.com/evil.apk")
        }.toString().toByteArray(Charsets.UTF_8)
        assertThrows(UpdateFailure::class.java) { AppReleaseVerifier.parseStoredCandidate(tamperedUrl, devConfig) }
    }

    @Test fun profileChannelDefaultsAndVersionComparisonsAreConsistent() {
        assertEquals("dev", UpdateConfig.defaultChannel(RuntimeProfile.DEV, "0.0.92-dev.48"))
        assertEquals("dev", UpdateConfig.normalizeChannel("stable", RuntimeProfile.DEV, "0.0.92-dev.48"))
        assertEquals("dev", UpdateConfig.normalizeChannel("preview", RuntimeProfile.DEV, "0.0.92-dev.48"))
        assertEquals("stable", UpdateConfig.defaultChannel(RuntimeProfile.PROD, "0.0.92"))
        assertEquals("preview", UpdateConfig.defaultChannel(RuntimeProfile.PROD, "0.1.0-beta.1"))
        assertEquals("preview", UpdateConfig.normalizeChannel("preview", RuntimeProfile.PROD, "0.0.92"))
        assertEquals("stable", UpdateConfig.normalizeChannel("dev", RuntimeProfile.PROD, "0.0.92"))
        assertEquals("preview", UpdateConfig.normalizeChannel("dev", RuntimeProfile.PROD, "0.1.0-beta.1"))

        val dev48 = AppReleaseVerifier.parseGitHubRelease(
            githubRelease("android-dev-48-bc2219de4d4b", "mote-android-dev-arm64-0.0.92-build.48.apk", prerelease = true),
            UpdateConfig(channel = "dev"),
        )!!
        val devAsset = dev48.asset(AppReleaseVerifier.DEV_PACKAGE_NAME)!!
        assertTrue(AppReleaseVerifier.isNewer(dev48, devAsset, "0.0.92-dev.47", 1_000_000_047L))
        assertTrue(AppReleaseVerifier.isNewer(dev48, devAsset, "0.0.92-dev", 103L))
        assertFalse(AppReleaseVerifier.isNewer(dev48, devAsset, "0.0.92-dev.48", 1_000_000_048L))
        assertFalse(AppReleaseVerifier.isNewer(dev48, devAsset, "0.0.92-dev.49", 1_000_000_049L))

        val prod93 = AppReleaseVerifier.parseGitHubRelease(
            githubRelease("android-v0.0.93", "mote-android-arm64-0.0.93.apk"),
            UpdateConfig(channel = "stable"),
        )!!
        val prodAsset = prod93.asset(AppReleaseVerifier.PROD_PACKAGE_NAME)!!
        assertTrue(AppReleaseVerifier.isNewer(prod93, prodAsset, "0.0.92", 103L))
        assertFalse(AppReleaseVerifier.isNewer(prod93, prodAsset, "0.0.93", 104L))
        assertFalse(AppReleaseVerifier.isNewer(prod93, prodAsset, "0.0.94", 105L))
    }

    @Test fun semverPrereleaseOrderingAndStrictRepository() {
        assertTrue(AppReleaseVerifier.compareVersions("0.5.0", "0.5.0-rc.10") > 0)
        assertTrue(AppReleaseVerifier.compareVersions("0.5.0-rc.10", "0.5.0-rc.2") > 0)
        assertTrue(AppReleaseVerifier.compareVersions("0.5.0-alpha-beta.2", "0.5.0-alpha-beta.1") > 0)
        assertFalse(AppReleaseVerifier.validVersion("0.5.0-01")); assertFalse(AppReleaseVerifier.validVersion("01.5.0"))
        assertThrows(UpdateFailure::class.java) { UpdateConfig("owner/repo/../../other").validate() }
        assertThrows(UpdateFailure::class.java) { UpdateConfig(channel = "nightly").validate() }
        UpdateConfig(channel = "dev").validate()
    }

    @Test fun truncatedDownloadResumesExactlyAndRejectsChecksumOrUnsafeRedirect() {
        val directory = Files.createTempDirectory("update-fixture").toFile(); val part = java.io.File(directory, "fixture.part")
        val body = "合成应用下载字节，不是APK".repeat(100).toByteArray(); val hash = SourceRules.hash(String(body))
        val asset = AppReleaseAsset("mote.apk", "https://github.com/utopiafar/mote/releases/download/android-v0.5.0/mote.apk", body.size.toLong(), hash, "dev.mote.collector", 6, "b".repeat(64), "0.5.0")
        val first = body.copyOfRange(0, 50)
        try {
            assertThrows(IOException::class.java) { UpdateNetwork(open = { Fake(it, first, 200, mapOf("Content-Length" to body.size.toString())) }).download(asset, part) {} }
            assertEquals(50L, part.length())
            var resumed: Fake? = null
            UpdateNetwork(open = { Fake(it, body.copyOfRange(50, body.size), 206, mapOf("Content-Range" to "bytes 50-${body.size - 1}/${body.size}", "Content-Length" to (body.size - 50).toString())).also { value -> resumed = value } }).download(asset, part) {}
            assertEquals("bytes=50-", resumed!!.getRequestProperty("Range")); assertArrayEquals(body, part.readBytes())
            part.delete()
            assertThrows(UpdateFailure::class.java) { UpdateNetwork(open = { Fake(it, body, 200) }).download(asset.copy(sha256 = "0".repeat(64)), part) {} }; assertFalse(part.exists())
            assertThrows(UpdateFailure::class.java) { UpdateNetwork(open = { Fake(it, byteArrayOf(), 302, mapOf("Location" to "https://example.com/private")) }).bytes(asset.url, 100) }
            for (url in listOf("http://github.com/path", "https://github.com:8443/path", "https://secret@github.com/path", "https://api.github.com.evil.test/path")) assertThrows(UpdateFailure::class.java) { UpdateNetwork.validateUrl(URL(url)) }
        } finally { directory.deleteRecursively() }
    }

    @Test fun deeplyNestedUnsignedReleaseMetadataIsRejectedCleanly() {
        val nested = "[".repeat(64) + "0" + "]".repeat(64)
        val metadata = """[{"draft":false,"prerelease":false,"tag_name":"android-v0.5.0","untrusted":$nested}]""".toByteArray()
        val requested = mutableListOf<String>()
        val network = UpdateNetwork(open = { url -> requested.add(url.toString()); Fake(url, metadata, 200) })
        assertEquals("response", assertThrows(UpdateFailure::class.java) { network.check(UpdateConfig()) }.code)
        assertEquals(listOf("https://api.github.com/repos/utopiafar/mote/releases?per_page=100&page=1"), requested)
    }

    @Test fun oversizedNestingInStoredCandidateIsRejectedAsAnOrdinaryUpdateFailure() {
        val nested = "[".repeat(20000) + "0" + "]".repeat(20000)
        val raw = """{"schemaVersion":$nested}""".toByteArray()
        assertEquals("manifest", assertThrows(UpdateFailure::class.java) { AppReleaseVerifier.parseStoredCandidate(raw, UpdateConfig()) }.code)
    }

    private class Fake(url: URL, val bytes: ByteArray, val status: Int, val headers: Map<String, String> = emptyMap()) : HttpURLConnection(url) {
        override fun connect() = Unit; override fun disconnect() = Unit; override fun usingProxy() = false
        override fun getResponseCode() = status
        override fun getInputStream() = ByteArrayInputStream(bytes)
        override fun getHeaderField(name: String) = headers[name]
        override fun getContentLengthLong() = headers["Content-Length"]?.toLong() ?: -1
    }
}
