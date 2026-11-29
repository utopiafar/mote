package dev.mote.collector

import android.content.Context
import android.os.Build

/** UI fixtures that change app-wide data use the debug APK's own application sandbox. */
internal fun requireGeneratedUiFixture(context: Context) {
    require(context.packageName == "dev.mote.collector.test" && RuntimeProfile.current == RuntimeProfile.TEST) {
        "Install the debug test app (dev.mote.collector.test) on the fixture emulator."
    }
    require(Build.FINGERPRINT.contains("emu64a") || Build.MODEL.startsWith("sdk", ignoreCase = true)) {
        "Use a task-owned emulator for the generated Android UI fixture."
    }
}
