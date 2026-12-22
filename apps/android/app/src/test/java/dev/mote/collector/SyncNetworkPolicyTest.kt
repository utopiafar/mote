package dev.mote.collector

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.NetworkType
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkCapabilities

@RunWith(RobolectricTestRunner::class)
@Config(application = android.app.Application::class, sdk = [35])
class SyncNetworkTransportTest {
    @Test fun onlyUnmeteredWifiAndEthernetUseTheMediaTier() {
        val context = RuntimeEnvironment.getApplication()
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val network = requireNotNull(manager.activeNetwork)
        assertEquals(SyncNetwork.NONE, SyncNetworkPolicy.classify(null))

        fun classify(transport: Int, unmetered: Boolean): SyncNetwork {
            val capabilities = ShadowNetworkCapabilities.newInstance()
            shadowOf(capabilities).addTransportType(transport)
            if (unmetered) shadowOf(capabilities).addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            shadowOf(manager).setNetworkCapabilities(network, capabilities)
            return SyncNetworkPolicy.currentNetwork(context)
        }
        for (transport in listOf(NetworkCapabilities.TRANSPORT_WIFI, NetworkCapabilities.TRANSPORT_ETHERNET)) {
            assertEquals(SyncNetwork.WIFI, classify(transport, unmetered = true))
            assertEquals(SyncNetwork.CELLULAR, classify(transport, unmetered = false))
        }
        assertEquals(SyncNetwork.CELLULAR, classify(NetworkCapabilities.TRANSPORT_CELLULAR, unmetered = true))
        assertEquals(SyncNetwork.CELLULAR, classify(NetworkCapabilities.TRANSPORT_CELLULAR, unmetered = false))
    }
}

class SyncNetworkPolicyTest {
    @Test fun textTierAllowsSmallRecordsOnAnyLiveNetworkExceptWifiOnly() {
        for (policy in SyncNetworkPolicy.entries) for (network in SyncNetwork.entries) {
            val expected = when (policy) {
                SyncNetworkPolicy.WIFI_ONLY -> network == SyncNetwork.WIFI
                else -> network != SyncNetwork.NONE
            }
            assertEquals("$policy $network", expected, policy.canUploadText(network))
        }
    }

    @Test fun mediaAndFileTierHoldsLargePayloadsOffCellularUnderTheDefault() {
        for (policy in SyncNetworkPolicy.entries) for (network in SyncNetwork.entries) {
            val expected = when (policy) {
                SyncNetworkPolicy.ANY_NETWORK -> network != SyncNetwork.NONE
                else -> network == SyncNetwork.WIFI
            }
            assertEquals("$policy $network", expected, policy.canUploadMediaOrFile(network))
        }
    }

    @Test fun allowsRoutesThroughTheMatchingTier() {
        val policy = SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI
        assertTrue(policy.allows(SyncNetwork.CELLULAR, media = false))
        assertFalse(policy.allows(SyncNetwork.CELLULAR, media = true))
        assertTrue(policy.allows(SyncNetwork.WIFI, media = true))
        assertFalse(policy.allows(SyncNetwork.NONE, media = false))
    }

    @Test fun wireRoundTripAndDefaultTier() {
        assertEquals(listOf("wifi_only", "text_any_media_wifi", "any_network"), SyncNetworkPolicy.entries.map { it.wire })
        for (policy in SyncNetworkPolicy.entries) assertEquals(policy, SyncNetworkPolicy.from(policy.wire))
        // The default tier is TEXT_ANY_MEDIA_WIFI for unknown and legacy values.
        assertEquals(SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI, SyncNetworkPolicy.from("legacy-wifi"))
        assertEquals(SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI, SyncNetworkPolicy.from(""))
    }

    @Test fun newProfilesAndArchivesUseTheExpectedNetworkPreferenceAndScheduleIdentity() {
        val fresh = CollectorConfig(deviceName = "Generated", server = "https://generated.invalid")
        assertEquals(SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI, fresh.networkPolicy)
        val stamps = SyncNetworkPolicy.entries.map { policy ->
            val config = fresh.copy(networkPolicy = policy)
            assertEquals(policy, ConfigurationArchive.decode(ConfigurationArchive.encode(config), fresh).networkPolicy)
            assertEquals(if (policy == SyncNetworkPolicy.ANY_NETWORK) NetworkType.CONNECTED else NetworkType.UNMETERED,
                SyncSchedule.constraints(config, media = true).requiredNetworkType)
            SyncSchedule.stamp(config)
        }
        assertEquals(3, stamps.distinct().size)
        for ((old, expected) in listOf(true to SyncNetworkPolicy.WIFI_ONLY, false to SyncNetworkPolicy.ANY_NETWORK)) {
            val root = org.json.JSONObject(ConfigurationArchive.encode(fresh))
            root.getJSONObject("settings").apply { remove("networkPolicy"); put("wifiOnly", old) }
            assertEquals(expected, ConfigurationArchive.decode(root.toString(), fresh).networkPolicy)
        }
    }

    @Test fun requiredNetworkTypeOnlyEverDemandsUnmeteredForWifiOnly() {
        for (policy in SyncNetworkPolicy.entries) {
            val remote = when (policy) {
                SyncNetworkPolicy.WIFI_ONLY -> NetworkType.UNMETERED
                else -> NetworkType.CONNECTED
            }
            assertEquals("$policy", remote, policy.requiredNetworkType("https://central.example"))
            assertEquals("$policy", NetworkType.NOT_REQUIRED, policy.requiredNetworkType("https://central.example", explicit = true))
        }
        for (server in listOf("http://127.0.0.1:58161", "https://127.0.0.1/", "http://localhost:47842", "http://[::1]:47842/")) {
            for (policy in SyncNetworkPolicy.entries) {
                assertEquals(server, NetworkType.NOT_REQUIRED, policy.requiredNetworkType(server))
            }
        }
    }
}
