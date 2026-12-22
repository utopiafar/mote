package dev.mote.collector

/**
 * Render signatures for the tab destinations. A block rebuilds its views only when the content
 * it displays actually changed; the signature inputs are the same strings and ids the rows show.
 */
internal object TabLocalSignature {
    /** (id, name, rendered status text) per continuously-synced source, in display order. */
    fun sources(rows: List<Triple<String, String, String>>): String =
        rows.joinToString("") { (id, name, status) -> fields(id, name, status) }

    /** Length-prefixed fields cannot collide no matter what the values contain. */
    private fun fields(vararg values: String): String = values.joinToString("") { "${it.length}:$it" }
}
