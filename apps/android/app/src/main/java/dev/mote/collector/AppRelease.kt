package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

class UpdateFailure(val code: String) : Exception(code)

data class UpdateConfig(val repository: String = "utopiafar/mote", val channel: String = "stable", val wifiOnly: Boolean = true) {
    fun validate() {
        if (!repository.matches(REPO_PATTERN) || channel !in VALID_CHANNELS) throw UpdateFailure("configuration")
    }
    companion object {
        val VALID_CHANNELS = setOf("stable", "preview", "dev")
        private val REPO_PATTERN = Regex("[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}")
        fun defaultChannel(profile: RuntimeProfile = RuntimeProfile.current, versionName: String = BuildConfig.VERSION_NAME): String = when (profile) {
            RuntimeProfile.DEV -> "dev"
            RuntimeProfile.PROD -> if (versionName.contains('-')) "preview" else "stable"
            RuntimeProfile.TEST -> "stable"
        }
        fun normalizeChannel(saved: String?, profile: RuntimeProfile = RuntimeProfile.current, versionName: String = BuildConfig.VERSION_NAME): String = when (profile) {
            RuntimeProfile.DEV -> "dev"
            else -> if (saved in setOf("stable", "preview")) saved!! else defaultChannel(profile, versionName)
        }
    }
}

data class AppReleaseAsset(
    val name: String,
    val url: String,
    val size: Long,
    val sha256: String,
    val packageName: String,
    val versionCode: Long,
    val certificateSha256: String = "",
    val versionName: String = "",
) {
    val fileKey: String
        get() = if (sha256.length == 64) sha256 else UpdateArtifactValidation.sha256Text("$packageName/$name/$size/$url")
}

data class AppRelease(
    val version: String,
    val channel: String,
    val repository: String,
    val tag: String,
    val notesUrl: String,
    val assets: List<AppReleaseAsset>,
) {
    fun asset(packageName: String) = assets.singleOrNull { it.packageName == packageName }
    fun toJson(): JSONObject = JSONObject()
        .put("schemaVersion", 2)
        .put("version", version)
        .put("channel", channel)
        .put("repository", repository)
        .put("tag", tag)
        .put("notesUrl", notesUrl)
        .put("assets", JSONArray().apply {
            for (asset in assets) put(JSONObject()
                .put("name", asset.name)
                .put("url", asset.url)
                .put("size", asset.size)
                .put("sha256", asset.sha256)
                .put("packageName", asset.packageName)
                .put("versionCode", asset.versionCode)
                .put("certificateSha256", asset.certificateSha256)
                .put("versionName", asset.versionName))
        })
}

/** Validates GitHub release metadata and local candidate records before any download or install. */
object AppReleaseVerifier {
    const val MAX_CANDIDATE = 262144
    const val DEV_VERSION_CODE_BASE = 1_000_000_000L
    const val MAX_DEV_RUN = 1_100_000_000L
    const val DEV_PACKAGE_NAME = "dev.mote.collector.dev"
    const val PROD_PACKAGE_NAME = "dev.mote.collector"
    private val sha = Regex("[a-f0-9]{64}")
    private val digestPattern = Regex("^sha256:([A-Fa-f0-9]{64})$")
    private val assetNamePattern = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,159}")
    private val packagePattern = Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")
    private val devTagPattern = Regex("^android-dev-([1-9]\\d*)-([a-f0-9]{12})$")
    private val devAssetPattern = Regex("^mote-android-dev-arm64-(.+)-build\\.([1-9]\\d*)\\.apk$")
    private val versionPattern = Regex("(0|[1-9]\\d{0,7})\\.(0|[1-9]\\d{0,7})\\.(0|[1-9]\\d{0,7})(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?")

    fun validVersion(value: String): Boolean {
        if (value.length > 80 || !versionPattern.matches(value)) return false
        return value.substringAfter('-', "").split('.').all { !it.all(Char::isDigit) || it.length <= 1 || !it.startsWith('0') }
    }

    fun compareVersions(a: String, b: String): Int {
        if (!validVersion(a) || !validVersion(b)) throw UpdateFailure("manifest")
        val ac = a.substringBefore('-').split('.').map(String::toInt); val bc = b.substringBefore('-').split('.').map(String::toInt)
        for (i in 0..2) if (ac[i] != bc[i]) return ac[i].compareTo(bc[i])
        if (!a.contains('-') || !b.contains('-')) return if (a.contains('-') == b.contains('-')) 0 else if (a.contains('-')) -1 else 1
        val ap = a.substringAfter('-').split('.'); val bp = b.substringAfter('-').split('.')
        for (i in 0 until maxOf(ap.size, bp.size)) {
            if (i >= ap.size || i >= bp.size) return ap.size.compareTo(bp.size)
            if (ap[i] == bp[i]) continue
            val an = ap[i].all(Char::isDigit); val bn = bp[i].all(Char::isDigit)
            return if (an && bn) BigInteger(ap[i]).compareTo(BigInteger(bp[i])) else if (an != bn) { if (an) -1 else 1 } else ap[i].compareTo(bp[i])
        }
        return 0
    }

    fun compareReleases(a: AppRelease, b: AppRelease): Int {
        if (a.channel == "dev" && b.channel == "dev") {
            val aCode = a.assets.singleOrNull()?.versionCode ?: 0L
            val bCode = b.assets.singleOrNull()?.versionCode ?: 0L
            return aCode.compareTo(bCode)
        }
        return compareVersions(a.version, b.version)
    }

    fun isNewer(release: AppRelease, asset: AppReleaseAsset, installedVersionName: String, installedVersionCode: Long): Boolean {
        if (asset.versionCode > 0L) return asset.versionCode > installedVersionCode
        if (!validVersion(release.version)) return false
        return if (validVersion(installedVersionName)) compareVersions(release.version, installedVersionName) > 0 else true
    }

    fun utf8(bytes: ByteArray): String = Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()

    internal fun parseDigestSha256(raw: Any?): String? {
        if (raw == null || raw === JSONObject.NULL) return ""
        val text = raw as? String ?: return null
        if (text.isEmpty()) return ""
        val match = digestPattern.matchEntire(text) ?: return null
        return match.groupValues[1].lowercase()
    }

    fun parseGitHubRelease(releaseJson: JSONObject, config: UpdateConfig): AppRelease? {
        config.validate()
        if (releaseJson.opt("draft") != false) return null
        val prerelease = releaseJson.opt("prerelease") as? Boolean ?: return null
        val tag = releaseJson.optString("tag_name")
        val assetsArray = releaseJson.optJSONArray("assets") ?: return null
        val notesUrl = "https://github.com/${config.repository}/releases/tag/$tag"
        return when (config.channel) {
            "dev" -> {
                if (!prerelease) return null
                val tagMatch = devTagPattern.matchEntire(tag) ?: return null
                val run = tagMatch.groupValues[1].toLongOrNull()?.takeIf { it in 1L..MAX_DEV_RUN } ?: return null
                val versionCode = DEV_VERSION_CODE_BASE + run
                val matches = mutableListOf<AppReleaseAsset>()
                for (i in 0 until assetsArray.length()) {
                    val item = assetsArray.optJSONObject(i) ?: continue
                    val name = item.optString("name")
                    val assetMatch = devAssetPattern.matchEntire(name) ?: continue
                    val baseVersion = assetMatch.groupValues[1]
                    val assetRun = assetMatch.groupValues[2].toLongOrNull()
                    if (assetRun != run || !validVersion(baseVersion)) continue
                    val parsed = parseGitHubAsset(
                        item = item,
                        repository = config.repository,
                        tag = tag,
                        packageName = DEV_PACKAGE_NAME,
                        versionCode = versionCode,
                        versionName = "$baseVersion-dev.$run",
                    ) ?: continue
                    matches.add(parsed)
                }
                val asset = matches.singleOrNull() ?: return null
                AppRelease(asset.versionName, "dev", config.repository, tag, notesUrl, listOf(asset))
            }
            "stable", "preview" -> {
                if (!tag.startsWith("android-v")) return null
                val version = tag.drop(9)
                if (!validVersion(version)) return null
                if (config.channel == "stable" && (prerelease || version.contains('-'))) return null
                if (config.channel == "preview" && prerelease != version.contains('-')) return null
                val expectedName = "mote-android-arm64-$version.apk"
                val matches = mutableListOf<AppReleaseAsset>()
                for (i in 0 until assetsArray.length()) {
                    val item = assetsArray.optJSONObject(i) ?: continue
                    if (item.optString("name") != expectedName) continue
                    val parsed = parseGitHubAsset(
                        item = item,
                        repository = config.repository,
                        tag = tag,
                        packageName = PROD_PACKAGE_NAME,
                        versionCode = 0L,
                        versionName = version,
                    ) ?: continue
                    matches.add(parsed)
                }
                val asset = matches.singleOrNull() ?: return null
                AppRelease(version, config.channel, config.repository, tag, notesUrl, listOf(asset))
            }
            else -> null
        }
    }

    private fun parseGitHubAsset(
        item: JSONObject,
        repository: String,
        tag: String,
        packageName: String,
        versionCode: Long,
        versionName: String,
    ): AppReleaseAsset? {
        val state = item.optString("state", "uploaded")
        if (state.isNotEmpty() && state != "uploaded") return null
        val name = item.optString("name")
        if (!assetNamePattern.matches(name)) return null
        val url = item.optString("browser_download_url")
        if (url != "https://github.com/$repository/releases/download/$tag/$name") return null
        val size = try { integer(item, "size", 1, 2_000_000_000) } catch (_: Exception) { return null }
        val sha256 = parseDigestSha256(item.opt("digest")) ?: return null
        return AppReleaseAsset(name, url, size, sha256, packageName, versionCode, "", versionName)
    }

    fun parseStoredCandidate(raw: ByteArray, expected: UpdateConfig): AppRelease {
        expected.validate()
        try {
            check(raw.size <= MAX_CANDIDATE)
            val text = utf8(raw); StrictJson.validate(text)
            val json = JSONObject(text)
            exactKeys(json, setOf("schemaVersion", "version", "channel", "repository", "tag", "notesUrl", "assets"))
            check(integer(json, "schemaVersion", 2, 2) == 2L)
            val version = json.getString("version"); val tag = json.getString("tag"); val channel = json.getString("channel")
            check(json.getString("repository") == expected.repository && channel == expected.channel)
            check(validVersion(version))
            when (channel) {
                "dev" -> check(devTagPattern.matches(tag))
                "stable" -> check(tag == "android-v$version" && !version.contains('-'))
                "preview" -> check(tag == "android-v$version")
                else -> throw UpdateFailure("manifest")
            }
            val notes = "https://github.com/${expected.repository}/releases/tag/$tag"
            check(json.getString("notesUrl") == notes)
            val array = json.getJSONArray("assets"); check(array.length() in 1..4)
            val names = mutableSetOf<String>(); val assets = mutableListOf<AppReleaseAsset>()
            for (i in 0 until array.length()) {
                val a = array.getJSONObject(i)
                exactKeys(a, setOf("name", "url", "size", "sha256", "packageName", "versionCode", "certificateSha256", "versionName"))
                val name = a.getString("name"); val url = a.getString("url"); val size = integer(a, "size", 1, 2_000_000_000)
                val sha256 = a.optString("sha256", "")
                val packageName = a.getString("packageName")
                val versionCode = integer(a, "versionCode", 0, 2_100_000_000)
                val certificate = a.optString("certificateSha256", "")
                val versionName = a.optString("versionName", "")
                check(assetNamePattern.matches(name) && names.add(name))
                check(url == "https://github.com/${expected.repository}/releases/download/$tag/$name")
                check(sha256.isEmpty() || sha.matches(sha256))
                check(certificate.isEmpty() || sha.matches(certificate))
                check(packagePattern.matches(packageName) && packageName.length <= 200)
                check(versionName.isEmpty() || validVersion(versionName))
                assets.add(AppReleaseAsset(name, url, size, sha256, packageName, versionCode, certificate, versionName))
            }
            return AppRelease(version, channel, expected.repository, tag, notes, assets)
        } catch (e: UpdateFailure) { throw e } catch (_: Exception) { throw UpdateFailure("manifest") }
    }

    private fun integer(json: JSONObject, field: String, min: Long, max: Long): Long {
        val number = json.get(field) as? Number ?: throw UpdateFailure("manifest")
        val value = number.toLong(); check(number.toDouble().isFinite() && number.toDouble() == value.toDouble() && value in min..max); return value
    }

    private fun exactKeys(json: JSONObject, allowed: Set<String>) { check(json.keys().asSequence().all { it in allowed }) }
}
