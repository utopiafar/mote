package dev.mote.collector

import android.content.ComponentName
import android.content.Intent
import android.os.Build
import java.util.Locale

internal enum class OemFamily {
    XIAOMI,
    HUAWEI_HONOR,
    OPPO_ONEPLUS_REALME,
    VIVO_IQOO,
    SAMSUNG,
    GENERIC_ANDROID
}

/**
 * Deterministic OEM keep-alive and restricted-settings guidance for Android capture reliability.
 *
 * Covers Xiaomi/HyperOS, Huawei/Honor (EMUI/HarmonyOS/MagicOS), OPPO/OnePlus/Realme (ColorOS),
 * vivo/iQOO (OriginOS/FuntouchOS), Samsung (OneUI), and stock Android/Pixel.
 */
internal object OemKeepAliveGuide {
    data class AutostartTarget(val packageName: String, val className: String) {
        fun intent(): Intent = Intent().setComponent(ComponentName(packageName, className))
    }

    data class GuideContent(
        val family: OemFamily,
        val familyName: String,
        val title: String,
        val steps: List<String>,
        val autostartTargets: List<AutostartTarget>
    ) {
        fun bodyText(): String = steps.joinToString("\n")
    }

    fun detect(manufacturer: String? = Build.MANUFACTURER, brand: String? = Build.BRAND): OemFamily {
        val tokens = listOfNotNull(manufacturer, brand)
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter(String::isNotEmpty)
        fun hasAny(vararg names: String): Boolean = tokens.any { token ->
            names.any { name -> token == name || token.contains(name) }
        }
        return when {
            hasAny("xiaomi", "redmi", "poco", "blackshark") -> OemFamily.XIAOMI
            hasAny("huawei", "honor") -> OemFamily.HUAWEI_HONOR
            hasAny("oppo", "oneplus", "realme", "oplus") -> OemFamily.OPPO_ONEPLUS_REALME
            hasAny("vivo", "iqoo") -> OemFamily.VIVO_IQOO
            hasAny("samsung") -> OemFamily.SAMSUNG
            else -> OemFamily.GENERIC_ANDROID
        }
    }

    fun displayName(family: OemFamily): String = when (family) {
        OemFamily.XIAOMI -> MoteI18n.text("小米 / HyperOS")
        OemFamily.HUAWEI_HONOR -> MoteI18n.text("华为 / 荣耀")
        OemFamily.OPPO_ONEPLUS_REALME -> MoteI18n.text("OPPO / 一加 / 真我")
        OemFamily.VIVO_IQOO -> MoteI18n.text("vivo / iQOO")
        OemFamily.SAMSUNG -> MoteI18n.text("三星 / OneUI")
        OemFamily.GENERIC_ANDROID -> MoteI18n.text("原生 Android / Pixel")
    }

    fun autostartTargets(family: OemFamily): List<AutostartTarget> = when (family) {
        OemFamily.XIAOMI -> listOf(
            AutostartTarget("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            AutostartTarget("com.miui.securitycenter", "com.miui.permcenter.permissions.PermissionsEditorActivity")
        )
        OemFamily.HUAWEI_HONOR -> listOf(
            AutostartTarget("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            AutostartTarget("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            AutostartTarget("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity")
        )
        OemFamily.OPPO_ONEPLUS_REALME -> listOf(
            AutostartTarget("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
            AutostartTarget("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            AutostartTarget("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"),
            AutostartTarget("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity")
        )
        OemFamily.VIVO_IQOO -> listOf(
            AutostartTarget("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            AutostartTarget("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
            AutostartTarget("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager")
        )
        OemFamily.SAMSUNG -> listOf(
            AutostartTarget("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"),
            AutostartTarget("com.samsung.android.sm", "com.samsung.android.sm.ui.battery.BatteryActivity")
        )
        OemFamily.GENERIC_ANDROID -> emptyList()
    }

    /** Native-resource additions keep the existing shared translations and pure guide intact. */
    fun supplementaryStepResources(family: OemFamily, sdkInt: Int = Build.VERSION.SDK_INT): List<Int> = buildList {
        if (sdkInt >= 33) add(R.string.stage0_restricted_settings)
        if (family == OemFamily.XIAOMI) {
            add(R.string.stage0_hyperos4_autostart)
            add(R.string.stage0_hyperos4_battery)
            add(R.string.stage0_hyperos4_popup)
            add(R.string.stage0_hyperos4_recents)
        }
    }

    fun guide(family: OemFamily, sdkInt: Int = Build.VERSION.SDK_INT): GuideContent {
        val restrictedStep = MoteI18n.text("Android 13+ 侧载安装后若无障碍或通知使用权呈灰色，进入应用详情右上角菜单开启「允许受限制的设置」。")
        return when (family) {
            OemFamily.XIAOMI -> GuideContent(
                family = family,
                familyName = displayName(family),
                title = MoteI18n.text("HyperOS 帮助"),
                steps = listOf(
                    MoteI18n.text("小米 / HyperOS 系统应用设置：启用 Mote 自启动、通知，省电设为无限制。"),
                    MoteI18n.text("可在最近任务锁定应用。菜单随系统版本变化。"),
                    MoteI18n.text("侧载 APK 无障碍受限，应用详情菜单查看「允许受限制的设置」。"),
                    MoteI18n.text("系统仍可能终止采集。"),
                    "",
                    MoteI18n.text("HyperOS 通知使用权：按需开启实时、对话、通知和静音类别。"),
                    MoteI18n.text("旧版曾停用。更新后仍为灰色时，撤回并重授通知使用权。"),
                    MoteI18n.text("类别和应用开关会影响接收的事件。")
                ),
                autostartTargets = autostartTargets(family)
            )
            OemFamily.HUAWEI_HONOR -> GuideContent(
                family = family,
                familyName = displayName(family),
                title = MoteI18n.text("华为 / 荣耀后台保活指引"),
                steps = buildList {
                    add(MoteI18n.text("应用启动管理：将 Mote 改为「手动管理」，并同时开启允许自启动、允许关联启动与允许后台活动。"))
                    add(MoteI18n.text("电池优化：在系统电池优化列表中将 Mote 设为「不允许」优化，并在最近任务下拉卡片锁定。"))
                    if (sdkInt >= 33) add(restrictedStep)
                    add(MoteI18n.text("系统省电或升级后仍可能暂停后台服务，异常时回到此处核对权限状态。"))
                },
                autostartTargets = autostartTargets(family)
            )
            OemFamily.OPPO_ONEPLUS_REALME -> GuideContent(
                family = family,
                familyName = displayName(family),
                title = MoteI18n.text("ColorOS 后台保活指引"),
                steps = buildList {
                    add(MoteI18n.text("应用管理与电池：开启 Mote「允许自启动」与「允许完全后台行为」，关闭耗电异常优化与速冻。"))
                    add(MoteI18n.text("最近任务卡片点右上角菜单锁定 Mote，避免一键清理关闭采集服务。"))
                    if (sdkInt >= 33) add(restrictedStep)
                    add(MoteI18n.text("系统省电或升级后仍可能暂停后台服务，异常时回到此处核对权限状态。"))
                },
                autostartTargets = autostartTargets(family)
            )
            OemFamily.VIVO_IQOO -> GuideContent(
                family = family,
                familyName = displayName(family),
                title = MoteI18n.text("OriginOS / FuntouchOS 后台保活指引"),
                steps = buildList {
                    add(MoteI18n.text("权限管理：开启 Mote「自启动」与关联启动；在电池的后台耗电管理中选择「允许后台高耗电」。"))
                    add(MoteI18n.text("最近任务下滑锁定 Mote，并在超级省电外使用以维持无障碍与同步连接。"))
                    if (sdkInt >= 33) add(restrictedStep)
                    add(MoteI18n.text("系统省电或升级后仍可能暂停后台服务，异常时回到此处核对权限状态。"))
                },
                autostartTargets = autostartTargets(family)
            )
            OemFamily.SAMSUNG -> GuideContent(
                family = family,
                familyName = displayName(family),
                title = MoteI18n.text("三星 OneUI 后台保活指引"),
                steps = buildList {
                    add(MoteI18n.text("应用信息 → 电池：将 Mote 设为「不受限制」，避免后台采集被系统挂起。"))
                    add(MoteI18n.text("电池与设备维护 → 后台使用限制：将 Mote 加入「永不自动休眠的应用」。"))
                    if (sdkInt >= 33) add(restrictedStep)
                    add(MoteI18n.text("系统省电或升级后仍可能暂停后台服务，异常时回到此处核对权限状态。"))
                },
                autostartTargets = autostartTargets(family)
            )
            OemFamily.GENERIC_ANDROID -> GuideContent(
                family = family,
                familyName = displayName(family),
                title = MoteI18n.text("后台运行与受限制设置指引"),
                steps = buildList {
                    add(MoteI18n.text("应用信息 → 电池：将 Mote 设为「不受限制」，并关闭「暂停未使用的应用活动」。"))
                    if (sdkInt >= 33) add(restrictedStep)
                    add(MoteI18n.text("系统省电或升级后仍可能暂停后台服务，异常时回到此处核对权限状态。"))
                },
                autostartTargets = autostartTargets(family)
            )
        }
    }
}
