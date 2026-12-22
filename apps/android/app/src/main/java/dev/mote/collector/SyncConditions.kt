package dev.mote.collector

/** Transport restrictions apply equally to scheduled, manual and recovery uploads. */
data class SyncConditions(val chargingOnly: Boolean, val batteryNotLow: Boolean, val policy: SyncNetworkPolicy) {
    fun waitingReason(charging: Boolean, batteryLow: Boolean?, network: SyncNetwork, media: Boolean = false): String? = when {
        chargingOnly && !charging -> MoteI18n.text("等待充电")
        batteryNotLow && batteryLow != false -> MoteI18n.text("等待电量恢复")
        network == SyncNetwork.NONE -> MoteI18n.text("等待网络或服务恢复")
        !policy.allows(network, media) && media && policy == SyncNetworkPolicy.TEXT_ANY_MEDIA_WIFI -> MoteI18n.text("媒体和文件等待 Wi-Fi")
        !policy.allows(network, media) -> MoteI18n.text("等待非计费 Wi-Fi")
        else -> null
    }
}

internal class SyncConditionsUnavailable(val waitingReason: String) : IllegalStateException(waitingReason)
