package dev.mote.collector

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.work.*
import com.android.apksig.ApkVerifier
import org.json.JSONArray
import java.io.*
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Public GitHub metadata/binaries only. No central credentials are read or sent. */
class UpdateNetwork(private val stopped: () -> Boolean = { false }, private val open: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection }) {
    @Volatile private var connection: HttpURLConnection? = null
    fun cancel() { connection?.disconnect() }
    fun bytes(url: String, max: Int): ByteArray = response(url).let { r ->
        try { if (r.contentLengthLong > max) throw UpdateFailure("response_size"); r.inputStream.use { input ->
            val out = ByteArrayOutputStream(); val buffer = ByteArray(8192)
            while (true) { checkStopped(); val count = input.read(buffer); if (count < 0) break; if (out.size() + count > max) throw UpdateFailure("response_size"); out.write(buffer, 0, count) }; out.toByteArray()
        } } finally { r.disconnect(); connection = null }
    }
    fun check(config: UpdateConfig): AppRelease {
        config.validate()
        selectedVersion = null; selectedTag = null
        val own = mutableListOf<AppRelease>()
        // /latest is global across all applications. Scan at most 1,000 releases without following remote links.
        for (page in 1..10) {
            val endpoint = "https://api.github.com/repos/${config.repository}/releases?per_page=100&page=$page"
            val json = AppReleaseVerifier.utf8(bytes(endpoint, 2_000_000))
            val releases = try { StrictJson.validate(json); JSONArray(json).also { check(it.length() <= 100) } }
                catch (_: Exception) { throw UpdateFailure("response") }
            for (index in 0 until releases.length()) {
                val r = releases.optJSONObject(index) ?: continue
                AppReleaseVerifier.parseGitHubRelease(r, config)?.let { own.add(it) }
            }
            if (releases.length() < 100) break
        }
        val selected = own.maxWithOrNull { a, b -> AppReleaseVerifier.compareReleases(a, b) } ?: throw UpdateFailure("not_found")
        selectedTag = selected.tag; selectedVersion = selected.version
        return selected
    }
    var selectedVersion: String? = null; private set
    var selectedTag: String? = null; private set
    fun download(asset: AppReleaseAsset, part: File, progress: (Long) -> Unit) {
        if (part.length() > asset.size) part.delete()
        var offset = part.length()
        if (offset < asset.size) {
            val r = response(asset.url, offset)
            try {
                if (r.responseCode == 206) UpdateArtifactValidation.validateRange(r.getHeaderField("Content-Range"), offset, asset.size) else offset = 0
                if (r.contentLengthLong >= 0 && r.contentLengthLong != asset.size - offset) throw UpdateFailure("asset_size")
                if (part.parentFile!!.usableSpace < asset.size - offset + 32L * 1024 * 1024) throw UpdateFailure("storage")
                FileOutputStream(part, offset > 0).use { out -> r.inputStream.use { input ->
                    var total = offset; var last = 0L; val buffer = ByteArray(128 * 1024)
                    while (true) { checkStopped(); val count = input.read(buffer); if (count < 0) break; total += count; if (total > asset.size) throw UpdateFailure("asset_size"); out.write(buffer, 0, count)
                        val now = System.nanoTime(); if (now - last > 250_000_000) { progress(total); last = now }
                    }; out.fd.sync()
                } }
            } finally { r.disconnect(); connection = null }
        }
        checkStopped()
        if (part.length() != asset.size) throw IOException("Incomplete update")
        if (asset.sha256.isNotEmpty() && UpdateArtifactValidation.sha256(part) != asset.sha256) { part.delete(); throw UpdateFailure("checksum") }
    }
    private fun checkStopped() { if (stopped()) throw InterruptedIOException("Update cancelled") }
    private fun response(source: String, offset: Long = 0): HttpURLConnection {
        var url = URL(source)
        repeat(6) {
            checkStopped(); validateUrl(url)
            val r = open(url); connection = r
            r.connectTimeout = 15000; r.readTimeout = 20000; r.instanceFollowRedirects = false
            r.setRequestProperty("User-Agent", "Mote-Update/1"); r.setRequestProperty("Accept-Encoding", "identity")
            if (url.host == "api.github.com") r.setRequestProperty("Accept", "application/vnd.github+json")
            if (offset > 0) r.setRequestProperty("Range", "bytes=$offset-")
            val code = try { r.responseCode } catch (e: Exception) { r.disconnect(); throw e }
            if (code in setOf(301, 302, 303, 307, 308)) { val location = r.getHeaderField("Location"); r.disconnect(); url = URL(url, location ?: throw UpdateFailure("redirect")) }
            else if (code == 200 || code == 206) return r
            else { val failure = failureCode(code, r.getHeaderField("X-RateLimit-Remaining"), r.getHeaderField("Retry-After")); r.disconnect(); throw UpdateFailure(failure) }
        }
        throw UpdateFailure("redirect")
    }
    companion object {
        internal fun failureCode(status: Int, remaining: String?, retryAfter: String?): String = when {
            status == 404 -> "not_found"
            status == 429 || status == 403 && (remaining == "0" || retryAfter != null) -> "rate_limit"
            status == 401 || status == 403 -> "access_denied"
            else -> "network"
        }
        fun validateUrl(url: URL) { if (url.protocol != "https" || url.port != -1 || url.userInfo != null || url.ref != null || url.host !in setOf("github.com", "api.github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com")) throw UpdateFailure("host") }
    }
}

data class VerifiedApk(val packageName: String, val versionCode: Long, val versionName: String, val certificates: Set<String>)

object AndroidUpdateVerifier {
    fun installed(context: Context) = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
    fun certificates(context: Context): Set<String> = installed(context).signingInfo?.apkContentsSigners?.map { digest(it.toByteArray()) }?.toSet() ?: emptySet()
    fun verify(context: Context, file: File, asset: AppReleaseAsset, installedVersion: Long = installed(context).longVersionCode): VerifiedApk {
        if (asset.packageName != context.packageName) throw UpdateFailure("package")
        if (asset.versionCode > 0L && asset.versionCode <= installedVersion) throw UpdateFailure("not_newer")
        val installedCertificates = certificates(context)
        if (installedCertificates.isEmpty()) throw UpdateFailure("certificate")
        if (asset.certificateSha256.isNotEmpty() && installedCertificates != setOf(asset.certificateSha256)) throw UpdateFailure("certificate")
        if (file.length() != asset.size) throw UpdateFailure("checksum")
        if (asset.sha256.isNotEmpty() && UpdateArtifactValidation.sha256(file) != asset.sha256) throw UpdateFailure("checksum")
        val result = try { ApkVerifier.Builder(file).setMinCheckedPlatformVersion(Build.VERSION.SDK_INT).setMaxCheckedPlatformVersion(Build.VERSION.SDK_INT).build().verify() } catch (_: Exception) { throw UpdateFailure("apk_signature") }
        val apkCertificates = result.signerCertificates.map { digest(it.encoded) }.toSet()
        val expectedCertificates = if (asset.certificateSha256.isNotEmpty()) setOf(asset.certificateSha256) else installedCertificates
        if (!result.isVerified || apkCertificates.isEmpty() || apkCertificates != expectedCertificates) throw UpdateFailure("apk_signature")
        val archive = context.packageManager.getPackageArchiveInfo(file.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES) ?: throw UpdateFailure("package")
        if (archive.packageName != context.packageName) throw UpdateFailure("package")
        if (archive.longVersionCode <= installedVersion) throw UpdateFailure("not_newer")
        if (asset.versionCode > 0L && archive.longVersionCode != asset.versionCode) throw UpdateFailure("package")
        if (asset.versionName.isNotEmpty() && archive.versionName != asset.versionName) throw UpdateFailure("package")
        if ((archive.applicationInfo?.minSdkVersion ?: Int.MAX_VALUE) > Build.VERSION.SDK_INT) throw UpdateFailure("package")
        return VerifiedApk(archive.packageName, archive.longVersionCode, archive.versionName.orEmpty(), apkCertificates)
    }
    private fun digest(value: ByteArray) = MessageDigest.getInstance("SHA-256").digest(value).joinToString("") { "%02x".format(it.toInt() and 255) }
}

class AppUpdateStore(val context: Context) {
    val directory = File(context.noBackupFilesDir, "app-updates").apply { mkdirs() }
    val prefs = context.getSharedPreferences("app_updates", Context.MODE_PRIVATE)
    fun installedVersionCode(): Long = runCatching { AndroidUpdateVerifier.installed(context).longVersionCode }.getOrDefault(BuildConfig.VERSION_CODE.toLong())
    fun installedVersionName(): String = runCatching { AndroidUpdateVerifier.installed(context).versionName }.getOrNull()?.takeIf { it.isNotBlank() } ?: BuildConfig.VERSION_NAME
    fun config(profile: RuntimeProfile = RuntimeProfile.current, versionName: String = installedVersionName()) = UpdateConfig(
        repository = prefs.getString("repository", "utopiafar/mote")!!,
        channel = UpdateConfig.normalizeChannel(prefs.getString("channel", null), profile, versionName),
        wifiOnly = prefs.getBoolean("wifiOnly", true),
    )
    fun save(config: UpdateConfig, profile: RuntimeProfile = RuntimeProfile.current) {
        val normalized = config.copy(channel = UpdateConfig.normalizeChannel(config.channel, profile, installedVersionName()))
        normalized.validate()
        val previous = this.config(profile)
        val changedSource = previous.repository != normalized.repository || previous.channel != normalized.channel
        prefs.edit().putString("repository", normalized.repository).putString("channel", normalized.channel).putBoolean("wifiOnly", normalized.wifiOnly).apply {
            if (changedSource) remove("availableVersion").remove("availableCode").putLong("size", 0L).putLong("bytes", 0L)
        }.commit()
        if (changedSource) {
            File(directory, "candidate.json").delete()
            File(directory, "manifest.json").delete()
        }
    }
    fun candidate(profile: RuntimeProfile = RuntimeProfile.current): Pair<AppRelease, AppReleaseAsset>? {
        val file = File(directory, "candidate.json"); if (!file.exists()) return null
        val release = AppReleaseVerifier.parseStoredCandidate(file.readBytes(), config(profile))
        return release.asset(context.packageName)?.let { release to it }
    }
    fun hasNewerCandidate(): Boolean {
        val availableCode = prefs.getLong("availableCode", 0L)
        if (availableCode > 0L) return availableCode > installedVersionCode()
        val availableVersion = prefs.getString("availableVersion", "")!!
        if (availableVersion.isEmpty() || !AppReleaseVerifier.validVersion(availableVersion)) return false
        val currentName = installedVersionName()
        return !AppReleaseVerifier.validVersion(currentName) || AppReleaseVerifier.compareVersions(availableVersion, currentName) > 0
    }
    fun deleteDownloadedPackages() {
        // Invalidate queued work before waiting for the active writer; never race installation.
        if (prefs.getBoolean("installRequestActive", false)) throw UpdateFailure("install_pending")
        AppUpdateWork.cancel(context)
        locked { AppUpdateInstaller.withoutActiveInstall(context) {
            val files = directory.listFiles() ?: throw UpdateFailure("storage")
            for (file in files.filter { it.name.matches(Regex("[a-f0-9]{64}\\.(apk|part)")) }) {
                if (!file.delete() && file.exists()) throw UpdateFailure("storage")
            }
            state(if (hasNewerCandidate()) "available" else "idle", bytes = 0)
        } }
    }
    internal fun cleanupInstalledPackages() {
        runCatching {
            directory.listFiles()?.filter { it.name.matches(Regex("[a-f0-9]{64}\\.(apk|part)")) }?.forEach { it.delete() }
            File(directory, "candidate.json").delete()
            File(directory, "manifest.json").delete()
            prefs.edit().putLong("bytes", 0L).commit()
        }
    }
    fun apk(asset: AppReleaseAsset) = File(directory, "${asset.fileKey}.apk")
    fun part(asset: AppReleaseAsset) = File(directory, "${asset.fileKey}.part")
    fun active(id: String) = prefs.getString("operation", "") == id
    fun beginOperation(id: String, action: String) = synchronized(stateLock) { check(prefs.edit().putString("operation", id).putString("action", action).commit()) }
    fun cancelOperation() = synchronized(stateLock) { check(prefs.edit().putString("operation", UUID.randomUUID().toString()).commit()); state("cancelled") }
    fun state(code: String, operation: String? = null, bytes: Long? = null, expectedState: String? = null) = synchronized(stateLock) {
        if (operation != null && !active(operation)) return@synchronized
        if (expectedState != null && prefs.getString("state", "idle") != expectedState) return@synchronized
        prefs.edit().putString("state", code).putLong("changedAt", System.currentTimeMillis()).apply { if (bytes != null) putLong("bytes", bytes) }.commit()
        Unit
    }
    fun publish(release: AppRelease, asset: AppReleaseAsset, operation: String) {
        if (!active(operation)) throw InterruptedIOException()
        val raw = release.toJson().toString().toByteArray(Charsets.UTF_8)
        val temporary = File(directory, "candidate.tmp"); FileOutputStream(temporary).use { it.write(raw); it.fd.sync() }
        if (!temporary.renameTo(File(directory, "candidate.json"))) throw UpdateFailure("storage")
        File(directory, "manifest.json").delete()
        val key = asset.fileKey
        directory.listFiles()?.filter { it.name.matches(Regex("[a-f0-9]{64}\\.(apk|part)")) && !it.name.startsWith(key) }?.forEach { it.delete() }
        val existingBytes = when {
            apk(asset).exists() -> apk(asset).length()
            part(asset).exists() -> part(asset).length()
            else -> 0L
        }
        prefs.edit().putString("availableVersion", release.version).putLong("availableCode", asset.versionCode).putLong("size", asset.size).putLong("bytes", existingBytes).commit()
    }
    fun recordVerifiedVersionCode(versionCode: Long) = synchronized(stateLock) {
        prefs.edit().putLong("availableCode", versionCode).commit()
    }
    fun <T> locked(action: () -> T): T = synchronized(lock) { RandomAccessFile(File(directory, "writer.lock"), "rw").use { it.channel.use { channel -> channel.lock().use { action() } } } }
    companion object { private val lock = Any(); private val stateLock = Any() }
}

class AppUpdateWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    private val store = AppUpdateStore(context)
    private val operation = inputData.getString("operation") ?: ""
    private val network = UpdateNetwork(stopped = { isStopped || !store.active(operation) })
    override fun onStopped() { network.cancel(); super.onStopped() }
    override fun doWork(): Result = try {
        store.locked {
            if (!store.active(operation) || isStopped) return@locked Result.success()
            val action = inputData.getString("action") ?: "check"
            if (action == "check" || action == "update") {
                store.state("checking", operation)
                val config = store.config()
                val release = network.check(config)
                val asset = release.asset(applicationContext.packageName) ?: throw UpdateFailure("asset_missing")
                store.publish(release, asset, operation)
                val installed = AndroidUpdateVerifier.installed(applicationContext)
                val installedName = installed.versionName.orEmpty()
                val installedCode = installed.longVersionCode
                if (!AppReleaseVerifier.isNewer(release, asset, installedName, installedCode)) {
                    store.state("current", operation)
                } else if (asset.certificateSha256.isNotEmpty() && AndroidUpdateVerifier.certificates(applicationContext) != setOf(asset.certificateSha256)) {
                    store.state("certificate", operation)
                } else {
                    val apk = store.apk(asset)
                    var ready = false
                    if (apk.exists()) {
                        try {
                            val verified = AndroidUpdateVerifier.verify(applicationContext, apk, asset, installedCode)
                            store.recordVerifiedVersionCode(verified.versionCode)
                            store.state("ready", operation, asset.size)
                            ready = true
                        } catch (error: UpdateFailure) {
                            if (error.code != "checksum") throw error
                            apk.delete()
                        }
                    }
                    if (!ready) {
                        val metered = applicationContext.getSystemService(android.net.ConnectivityManager::class.java).isActiveNetworkMetered
                        if (action == "update" && (!config.wifiOnly || !metered)) {
                            downloadAndVerify(asset, installedCode)
                        } else {
                            store.state("available", operation)
                        }
                    }
                }
            } else {
                val (release, asset) = store.candidate() ?: throw UpdateFailure("asset_missing")
                val installed = AndroidUpdateVerifier.installed(applicationContext)
                val installedName = installed.versionName.orEmpty()
                val installedCode = installed.longVersionCode
                if (!AppReleaseVerifier.isNewer(release, asset, installedName, installedCode)) throw UpdateFailure("not_newer")
                if (asset.certificateSha256.isNotEmpty() && AndroidUpdateVerifier.certificates(applicationContext) != setOf(asset.certificateSha256)) throw UpdateFailure("certificate")
                if (store.config().wifiOnly && applicationContext.getSystemService(android.net.ConnectivityManager::class.java).isActiveNetworkMetered) {
                    store.state("waiting_wifi", operation)
                    return@locked Result.retry()
                }
                downloadAndVerify(asset, installedCode)
            }
            SupportEvents.record(applicationContext, EventStage.UPDATE, EventCode.OK); Result.success()
        }
    } catch (_: InterruptedIOException) { store.state(if (isStopped) "waiting_network" else "network", operation); if (isStopped) Result.failure() else Result.retry() }
    catch (e: UpdateFailure) { store.state(e.code, operation); SupportEvents.record(applicationContext, EventStage.UPDATE, EventCode.RESPONSE); if (e.code in setOf("network", "rate_limit")) Result.retry() else Result.failure() }
    catch (_: IOException) { store.state("network", operation); SupportEvents.record(applicationContext, EventStage.UPDATE, EventCode.NETWORK); Result.retry() }
    catch (_: Exception) { store.state("failed", operation); SupportEvents.record(applicationContext, EventStage.UPDATE, EventCode.OTHER); Result.failure() }

    private fun downloadAndVerify(asset: AppReleaseAsset, installedCode: Long) {
        val apk = store.apk(asset)
        if (!apk.exists()) {
            val part = store.part(asset)
            store.state("downloading", operation, part.length())
            network.download(asset, part) { store.state("downloading", operation, it) }
            if (!store.active(operation) || isStopped) throw InterruptedIOException()
            store.state("verifying", operation)
            val verified = AndroidUpdateVerifier.verify(applicationContext, part, asset, installedCode)
            if (!part.renameTo(apk)) throw UpdateFailure("storage")
            store.recordVerifiedVersionCode(verified.versionCode)
        } else {
            val verified = try { AndroidUpdateVerifier.verify(applicationContext, apk, asset, installedCode) }
                catch (error: UpdateFailure) { if (error.code in setOf("checksum", "apk_signature")) apk.delete(); throw error }
            store.recordVerifiedVersionCode(verified.versionCode)
        }
        store.state("ready", operation, asset.size)
    }
}

object AppUpdateWork {
    const val NAME = "mote-app-update"
    fun enqueue(context: Context, action: String): String {
        require(action in setOf("update", "check", "download")); val store = AppUpdateStore(context); val id = UUID.randomUUID().toString()
        if (store.prefs.getBoolean("installRequestActive", false)) throw UpdateFailure("install_pending")
        if (action == "download") {
            val (release, asset) = store.candidate() ?: throw UpdateFailure("asset_missing")
            val installed = AndroidUpdateVerifier.installed(context)
            if (!AppReleaseVerifier.isNewer(release, asset, installed.versionName.orEmpty(), installed.longVersionCode)) throw UpdateFailure("not_newer")
        }
        store.beginOperation(id, action)
        val network = context.getSystemService(android.net.ConnectivityManager::class.java)
        store.state(if (network.activeNetwork == null) "waiting_network" else if (action == "download" && store.config().wifiOnly && network.isActiveNetworkMetered) "waiting_wifi" else "queued", id)
        val request = OneTimeWorkRequestBuilder<AppUpdateWorker>().setInputData(workDataOf("action" to action, "operation" to id))
            .setConstraints(Constraints.Builder().setRequiredNetworkType(if (action == "download" && store.config().wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        try {
            store.prefs.edit().putString("workId", request.id.toString()).commit()
            WorkManager.getInstance(context).enqueueUniqueWork(NAME, ExistingWorkPolicy.REPLACE, request).result.get(10, TimeUnit.SECONDS)
        } catch (_: Exception) { store.state("scheduler", id); throw UpdateFailure("scheduler") }
        return id
    }
    fun reconcile(context: Context) {
        val store = AppUpdateStore(context)
        val id = store.prefs.getString("workId", null) ?: return
        val operation = store.prefs.getString("operation", "")!!
        val state = store.prefs.getString("state", "idle")!!
        if (state !in UpdatePresentation.transferStates) return
        val work = WorkManager.getInstance(context).getWorkInfoById(UUID.fromString(id)).get(10, TimeUnit.SECONDS)
        if (store.prefs.getString("workId", null) != id) return
        if (work == null || work.state.isFinished) store.state("scheduler", operation, expectedState = state)
    }
    fun cancel(context: Context) { val store = AppUpdateStore(context); store.cancelOperation(); WorkManager.getInstance(context).cancelUniqueWork(NAME) }
}
