package dev.mote.collector

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.NetworkType
import java.net.URI
import java.util.Locale

/** Coarse transport capacity for the three network tiers. */
enum class SyncNetwork { WIFI, CELLULAR, NONE }

/**
 * The owner's single sync-network preference. Text events are small JSON
 * records; images, attachments and file sources only leave on unmetered
 * transport under the default tier.
 */
enum class SyncNetworkPolicy(val wire: String) {
    WIFI_ONLY("wifi_only"),
    TEXT_ANY_MEDIA_WIFI("text_any_media_wifi"),
    ANY_NETWORK("any_network");

    fun canUploadText(network: SyncNetwork): Boolean = when (this) {
        WIFI_ONLY -> network == SyncNetwork.WIFI
        TEXT_ANY_MEDIA_WIFI, ANY_NETWORK -> network != SyncNetwork.NONE
    }

    fun canUploadMediaOrFile(network: SyncNetwork): Boolean = when (this) {
        WIFI_ONLY, TEXT_ANY_MEDIA_WIFI -> network == SyncNetwork.WIFI
        ANY_NETWORK -> network != SyncNetwork.NONE
    }

    fun allows(network: SyncNetwork, media: Boolean = false): Boolean =
        if (media) canUploadMediaOrFile(network) else canUploadText(network)

    /** Internet validation is not a prerequisite for local transport or an explicit HTTP attempt. */
    fun requiredNetworkType(server: String, explicit: Boolean = false, media: Boolean = false): NetworkType = when {
        explicit || isLiteralLoopback(server) -> NetworkType.NOT_REQUIRED
        this == WIFI_ONLY || media && this == TEXT_ANY_MEDIA_WIFI -> NetworkType.UNMETERED
        else -> NetworkType.CONNECTED
    }

    internal fun isLiteralLoopback(server: String): Boolean = runCatching {
        val uri = URI(server.trim())
        uri.scheme in setOf("http", "https") &&
            uri.host?.lowercase(Locale.ROOT) in setOf("localhost", "127.0.0.1", "::1", "[::1]") &&
            uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null &&
            (uri.path.isNullOrEmpty() || uri.path == "/") && (uri.port == -1 || uri.port in 1..65535)
    }.getOrDefault(false)

    companion object {
        fun from(wire: String): SyncNetworkPolicy = entries.firstOrNull { it.wire == wire } ?: TEXT_ANY_MEDIA_WIFI

        internal fun fromLegacy(wifiOnly: Boolean) = if (wifiOnly) WIFI_ONLY else ANY_NETWORK

        fun currentNetwork(context: Context): SyncNetwork {
            val manager = context.getSystemService(ConnectivityManager::class.java)
            return classify(manager.getNetworkCapabilities(manager.activeNetwork))
        }

        /** Unmetered Wi-Fi and Ethernet share the media tier. Other live transports use the mobile tier. */
        internal fun classify(capabilities: NetworkCapabilities?): SyncNetwork {
            if (capabilities == null) return SyncNetwork.NONE
            val wifiOrEthernet = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
            if (wifiOrEthernet && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) return SyncNetwork.WIFI
            return SyncNetwork.CELLULAR
        }
    }
}
