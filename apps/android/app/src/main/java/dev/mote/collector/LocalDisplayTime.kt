package dev.mote.collector

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** Display only. Keep the original value for log copying, exports and protocol cursors. */
internal fun localDisplayTime(value: Instant): String =
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM).withLocale(MoteI18n.locale())
        .withZone(ZoneId.systemDefault()).format(value)

internal fun localDisplayTime(value: String): String =
    runCatching { localDisplayTime(Instant.parse(value)) }.getOrDefault(value)
