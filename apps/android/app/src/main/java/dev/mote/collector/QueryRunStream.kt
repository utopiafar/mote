package dev.mote.collector

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader

internal sealed class QueryRunStreamEvent {
    data class Snapshot(val status: String, val text: String, val events: JSONArray) : QueryRunStreamEvent()
    data class Progress(val event: JSONObject) : QueryRunStreamEvent()
    data class Delta(val delta: String) : QueryRunStreamEvent()
    object Reset : QueryRunStreamEvent()
    data class Done(val run: JSONObject) : QueryRunStreamEvent()
}

/** Pure accumulator for one running query's live Markdown text stream. */
internal class QueryRunStreamAccumulator {
    private val buffer = StringBuilder()

    val text: String get() = buffer.toString()

    fun apply(event: QueryRunStreamEvent): Boolean = when (event) {
        is QueryRunStreamEvent.Snapshot -> {
            buffer.setLength(0)
            buffer.append(event.text)
            true
        }
        is QueryRunStreamEvent.Delta -> {
            if (event.delta.isEmpty()) false
            else {
                buffer.append(event.delta)
                true
            }
        }
        QueryRunStreamEvent.Reset -> {
            val changed = buffer.isNotEmpty()
            buffer.setLength(0)
            changed
        }
        is QueryRunStreamEvent.Progress, is QueryRunStreamEvent.Done -> false
    }
}

internal fun parseQueryRunStreamPayload(rawJson: String): QueryRunStreamEvent? {
    val payload = runCatching { JSONObject(rawJson) }.getOrNull() ?: return null
    return when (payload.optString("type")) {
        "snapshot" -> QueryRunStreamEvent.Snapshot(
            status = payload.optString("status"),
            text = payload.optString("text"),
            events = payload.optJSONArray("events") ?: JSONArray(),
        )
        "progress" -> payload.optJSONObject("event")?.let { QueryRunStreamEvent.Progress(it) }
        "delta" -> QueryRunStreamEvent.Delta(payload.optString("delta"))
        "reset" -> QueryRunStreamEvent.Reset
        "done" -> payload.optJSONObject("run")?.let { QueryRunStreamEvent.Done(it) }
        else -> null
    }
}

/** Incremental SSE frame reader for `/api/query-runs/:id/stream`. */
internal fun parseQueryRunSseStream(
    reader: BufferedReader,
    cancelled: () -> Boolean = { false },
    onEvent: (QueryRunStreamEvent) -> Unit,
) {
    val dataLines = mutableListOf<String>()
    fun flush(): Boolean {
        if (dataLines.isEmpty()) return false
        val raw = dataLines.joinToString("\n")
        dataLines.clear()
        val parsed = parseQueryRunStreamPayload(raw) ?: return false
        onEvent(parsed)
        return parsed is QueryRunStreamEvent.Done
    }

    while (!cancelled()) {
        val line = reader.readLine() ?: break
        if (line.isEmpty()) {
            if (flush()) return
            continue
        }
        if (line.startsWith(":")) continue
        if (line.startsWith("data:")) {
            val value = line.substring(5)
            dataLines.add(if (value.startsWith(" ")) value.substring(1) else value)
        }
    }
    if (!cancelled()) flush()
}
