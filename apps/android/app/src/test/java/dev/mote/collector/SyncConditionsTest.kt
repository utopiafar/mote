package dev.mote.collector

import androidx.work.NetworkType
import org.junit.Assert.*
import org.junit.Test

class SyncConditionsTest {
    @Test fun unpluggingPausesAndReconnectingOnlyResumesWhenEveryConditionIsMet() {
        val conditions = SyncConditions(chargingOnly = true, batteryNotLow = true, policy = SyncNetworkPolicy.WIFI_ONLY)
        assertNull(conditions.waitingReason(charging = true, batteryLow = false, network = SyncNetwork.WIFI))
        assertEquals("等待充电", conditions.waitingReason(charging = false, batteryLow = false, network = SyncNetwork.WIFI))
        assertEquals("等待非计费 Wi-Fi", conditions.waitingReason(charging = true, batteryLow = false, network = SyncNetwork.CELLULAR))
        assertEquals("等待电量恢复", conditions.waitingReason(charging = true, batteryLow = true, network = SyncNetwork.WIFI))
        assertNull(conditions.waitingReason(charging = true, batteryLow = false, network = SyncNetwork.WIFI))
    }
    @Test fun unknownBatteryWaitsOnlyWhenRestrictedAndDisabledConditionsAllowBatteryAndMobileData() {
        assertEquals("等待电量恢复", SyncConditions(false, true, SyncNetworkPolicy.ANY_NETWORK).waitingReason(false, null, SyncNetwork.CELLULAR))
        assertNull(SyncConditions(false, false, SyncNetworkPolicy.ANY_NETWORK).waitingReason(false, null, SyncNetwork.CELLULAR))
    }
    @Test fun explicitDispatchSkipsTimeButStillWaitsForCharging() {
        for (mode in listOf("manual", "realtime", "interval", "batch")) {
            assertEquals(0L, SyncPolicy(mode).delayMillis(2000000, 1, 1999999, 1999999, explicit = true))
            assertEquals("等待充电", SyncConditions(true, false, SyncNetworkPolicy.ANY_NETWORK).waitingReason(false, false, SyncNetwork.CELLULAR))
        }
    }
    @Test fun loopbackTransportDoesNotRequireValidatedInternet() {
        for (server in listOf("http://127.0.0.1:58161", "https://127.0.0.1/", "http://localhost:47842", "https://LOCALHOST", "http://[::1]:47842/")) {
            for (policy in SyncNetworkPolicy.entries) {
                assertEquals(server, NetworkType.NOT_REQUIRED, policy.requiredNetworkType(server))
            }
        }
    }
    @Test fun automaticRemoteAndInvalidLocalUrlsRetainConnectedConstraint() {
        for (server in listOf("https://central.example", "http://10.0.2.2:47842", "http://127.0.0.2", "http://localhost.example", "http://127.0.0.1.example", "http://127.0.0.1@central.example", "http://central.example@127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1/path", "http://127.0.0.1?query", "http://127.0.0.1#fragment", "file://localhost", "not a URL")) {
            assertEquals(server, NetworkType.CONNECTED, SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI.requiredNetworkType(server))
            assertEquals(server, NetworkType.CONNECTED, SyncNetworkPolicy.ANY_NETWORK.requiredNetworkType(server))
        }
        assertEquals(NetworkType.UNMETERED, SyncNetworkPolicy.WIFI_ONLY.requiredNetworkType("https://central.example"))
    }
    @Test fun explicitRemoteHttpAttemptPreservesWifiChargingAndBatteryRestrictions() {
        for (policy in SyncNetworkPolicy.entries) {
            assertEquals(NetworkType.NOT_REQUIRED, policy.requiredNetworkType("https://central.example", explicit = true))
        }
        val conditions = SyncConditions(true, true, SyncNetworkPolicy.WIFI_ONLY)
        assertEquals("等待充电", conditions.waitingReason(false, false, SyncNetwork.WIFI))
        assertEquals("等待电量恢复", conditions.waitingReason(true, true, SyncNetwork.WIFI))
        assertEquals("等待非计费 Wi-Fi", conditions.waitingReason(true, false, SyncNetwork.CELLULAR))
        assertNull(conditions.waitingReason(true, false, SyncNetwork.WIFI))
    }
    @Test fun mediaTierKeepsTextFlowingOnCellularButHoldsLargePayloadsForWifi() {
        val textAny = SyncConditions(false, false, SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI)
        assertNull(textAny.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.CELLULAR, media = false))
        assertEquals("媒体和文件等待 Wi-Fi", textAny.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.CELLULAR, media = true))
        assertNull(textAny.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.WIFI, media = true))
        assertEquals("等待网络或服务恢复", textAny.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.NONE, media = false))
        val wifiOnly = SyncConditions(false, false, SyncNetworkPolicy.WIFI_ONLY)
        assertEquals("等待非计费 Wi-Fi", wifiOnly.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.CELLULAR, media = false))
        assertEquals("等待非计费 Wi-Fi", wifiOnly.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.CELLULAR, media = true))
        val any = SyncConditions(false, false, SyncNetworkPolicy.ANY_NETWORK)
        assertNull(any.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.CELLULAR, media = true))
        assertEquals("等待网络或服务恢复", any.waitingReason(charging = false, batteryLow = null, network = SyncNetwork.NONE, media = true))
    }
    @Test fun runnableLocalAndManualRequestsStillPauseWhenWifiDisappears() {
        val conditions = SyncConditions(false, false, SyncNetworkPolicy.WIFI_ONLY)
        for ((server, explicit) in listOf("http://127.0.0.1:58161" to false, "https://central.example" to true)) {
            assertEquals(NetworkType.NOT_REQUIRED, conditions.policy.requiredNetworkType(server, explicit))
            assertNull(conditions.waitingReason(false, null, SyncNetwork.WIFI))
            assertEquals("等待非计费 Wi-Fi", conditions.waitingReason(false, null, SyncNetwork.CELLULAR))
            assertNull(conditions.waitingReason(false, null, SyncNetwork.WIFI))
        }
    }
    @Test fun workRequestConstraintsPreservePowerFlagsForLocalAndManualSync() {
        for ((server, explicit) in listOf("http://127.0.0.1:58161" to false, "https://central.example" to true)) {
            for (chargingOnly in listOf(false, true)) for (batteryNotLow in listOf(false, true)) {
                val config = CollectorConfig(deviceName = "Generated fixture", server = server, networkPolicy = SyncNetworkPolicy.WIFI_ONLY,
                    syncChargingOnly = chargingOnly, syncBatteryNotLow = batteryNotLow)
                val constraints = SyncSchedule.constraints(config, explicit)
                assertEquals(NetworkType.NOT_REQUIRED, constraints.requiredNetworkType)
                assertEquals(chargingOnly, constraints.requiresCharging())
                assertEquals(batteryNotLow, constraints.requiresBatteryNotLow())
            }
        }
    }
}
