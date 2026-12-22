package dev.mote.collector

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import java.net.URI
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Only the active Wi-Fi network can use a route. No address or bearer survives process restart here. */
class EndpointRouter(
    private val wifiNetwork: () -> Long?,
    private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
    private val probe: (String) -> Boolean = ::probeHealth,
    private val discover: (String, String) -> Endpoints? = ::discoverEndpoints,
) {
    data class Endpoints(val serverVersion: String, val lanUrls: List<String>)
    internal data class LanRoute(val url: String, val network: Long)

    private data class Routes(
        val origin: String, val network: Long, val endpoints: Endpoints, val refreshedAt: Long,
        var active: String? = null, var activeUntil: Long = 0,
        val cooldown: MutableMap<String, Long> = mutableMapOf(),
    )
    @Volatile private var routes: Routes? = null
    val serverVersion: String? get() = routes?.endpoints?.serverVersion

    /** Discovery runs off the request path, always against the configured server. */
    fun refresh(configuredBaseUrl: String, token: String, force: Boolean = false) {
        val network = wifiNetwork() ?: return
        val origin = configuredBaseUrl.toHttpUrl().toString().trimEnd('/')
        val previous = routes?.takeIf { it.origin == origin && it.network == network }
        if (!force && previous != null && clock() - previous.refreshedAt < REFRESH_MIN_MS) return
        if (previous == null) routes = null
        val result = discover(origin, token) ?: return
        learn(origin, network, result)
    }

    internal fun currentWifi(): Long? = wifiNetwork()

    /** A batch can supply discovery data, but only for the Wi-Fi that issued the request. */
    internal fun learn(configuredBaseUrl: String, network: Long?, result: Endpoints) {
        if (network == null) return
        val origin = configuredBaseUrl.toHttpUrl().toString().trimEnd('/')
        val urls = result.lanUrls.filter(::isRfc1918LanUrl).map { it.trimEnd('/') }.distinct().take(MAX_CANDIDATES)
        synchronized(this) {
            if (wifiNetwork() != network) return
            val previous = routes?.takeIf { it.origin == origin && it.network == network }
            val updated = Routes(origin, network, result.copy(lanUrls = urls), clock())
            if (previous != null) {
                updated.cooldown.putAll(previous.cooldown.filter { it.key in urls && it.value > clock() })
                if (previous.active in urls && result.serverVersion == previous.endpoints.serverVersion) {
                    updated.active = previous.active
                    updated.activeUntil = previous.activeUntil
                }
            }
            routes = updated
        }
    }

    fun resolve(url: String): String = lanRoute(url)?.url ?: url

    internal fun isCurrent(route: LanRoute) = routes?.network == route.network && wifiNetwork() == route.network

    internal fun onNetworkChanged() {
        routes = null
        SyncHttpClient.closeLanConnections()
    }

    /** Coalesce probes for concurrent sync lanes. A network change invalidates a winner even mid-probe. */
    @Synchronized internal fun lanRoute(url: String): LanRoute? {
        val current = routes ?: return null
        if (wifiNetwork() != current.network) { routes = null; return null }
        if (url != current.origin && !url.startsWith(current.origin + "/")) return null
        val now = clock()
        var winner = current.active?.takeIf { now < current.activeUntil }
        if (winner == null) {
            val candidates = current.endpoints.lanUrls.filter { now >= (current.cooldown[it] ?: 0L) }
            if (candidates.isEmpty()) return null
            winner = probeCandidates(candidates, current.cooldown) ?: return null
            if (routes !== current || wifiNetwork() != current.network) return null
            current.active = winner
            current.activeUntil = clock() + ACTIVE_TTL_MS
        }
        return LanRoute(winner + url.removePrefix(current.origin), current.network)
    }

    @Synchronized fun reportLanFailure(lanUrl: String) {
        val current = routes ?: return
        val active = current.active ?: return
        if (lanUrl != active && !lanUrl.startsWith("$active/")) return
        current.active = null
        current.cooldown[active] = clock() + COOLDOWN_MS
    }

    private fun probeCandidates(candidates: List<String>, cooldown: MutableMap<String, Long>): String? {
        val results = ExecutorCompletionService<Pair<String, Boolean>>(probes)
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(PROBE_MS.toLong())
        val futures = candidates.map { url ->
            results.submit { url to runCatching { probe(url) }.getOrDefault(false) }
        }
        try {
            repeat(candidates.size) {
                val completed = results.poll(deadline - System.nanoTime(), TimeUnit.NANOSECONDS)
                if (completed == null) {
                    candidates.forEach { cooldown[it] = clock() + COOLDOWN_MS }
                    return null
                }
                val (url, ok) = completed.get()
                if (ok) return url
                cooldown[url] = clock() + COOLDOWN_MS
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } finally {
            futures.forEach { it.cancel(true) }
        }
        return null
    }

    companion object {
        internal const val ACTIVE_TTL_MS = 5 * 60_000L
        internal const val COOLDOWN_MS = 60_000L
        internal const val REFRESH_MIN_MS = 10 * 60_000L
        internal const val PROBE_MS = 1_200
        private const val MAX_CANDIDATES = 16
        private val probes = Executors.newFixedThreadPool(MAX_CANDIDATES)
        private val refreshExecutor = Executors.newSingleThreadExecutor()
        @Volatile internal var instance: EndpointRouter? = null

        fun refreshAsync(context: Context) {
            val app = context.applicationContext
            val router = instance ?: return
            refreshExecutor.execute {
                runCatching {
                    val config = Settings(app).read()
                    if (config.hasSyncConnection() && !config.syncPaused) {
                        config.validateConnection()
                        router.refresh(config.server, config.connectionToken())
                    }
                }
            }
        }

        fun observeNetwork(context: Context) {
            val app = context.applicationContext
            val manager = app.getSystemService(ConnectivityManager::class.java) ?: return
            instance = EndpointRouter(wifiNetwork = {
                manager.activeNetwork?.takeIf {
                    manager.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
                }?.networkHandle
            })
            manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                private var wifi: Network? = null
                override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                    val next = network.takeIf { capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) }
                    if (next == wifi) return
                    wifi = next
                    instance?.onNetworkChanged()
                    if (next != null) refreshAsync(app)
                }
                override fun onLost(network: Network) {
                    if (wifi == network) { wifi = null; instance?.onNetworkChanged() }
                }
            })
        }

        internal fun probeHealth(url: String): Boolean = runCatching {
            SyncHttpClient.probeCall("$url/api/health").execute().use { response ->
                response.code == 200 && response.body?.let {
                    val bytes = SyncHttpClient.readAllBounded(it.byteStream(), 64 * 1024)
                    JSONObject(String(bytes, Charsets.UTF_8)).opt("ok") == true
                } == true
            }
        }.getOrDefault(false)

        internal fun discoverEndpoints(configuredBaseUrl: String, token: String): Endpoints? {
            val (status, body) = HttpJson.get("$configuredBaseUrl/api/sync/endpoints", token)
            if (status != 200 || body == null) return null
            val version = (body.opt("serverVersion") as? String)?.takeIf { it.isNotBlank() } ?: return null
            val urls = body.optJSONArray("lanUrls") ?: return null
            return Endpoints(version, (0 until urls.length()).mapNotNull { urls.opt(it) as? String })
        }

        fun isRfc1918LanUrl(url: String): Boolean = runCatching {
            val uri = URI(url)
            uri.scheme.equals("http", true) && uri.rawUserInfo == null && uri.rawQuery == null &&
                uri.rawFragment == null && (uri.rawPath.isNullOrEmpty() || uri.rawPath == "/") &&
                uri.port in 1..65535 && privateIpv4(uri.host ?: return false)
        }.getOrDefault(false)

        internal fun privateIpv4(host: String): Boolean {
            val parts = host.split('.')
            if (parts.size != 4) return false
            val ip = parts.map {
                val n = it.toIntOrNull() ?: return false
                if (n !in 0..255 || n.toString() != it) return false
                n
            }
            return ip[0] == 10 || ip[0] == 172 && ip[1] in 16..31 || ip[0] == 192 && ip[1] == 168
        }
    }
}
