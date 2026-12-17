package dev.mote.collector

import org.json.JSONObject

/** Local drafts own metadata; a Central reader consumes only the returned, unified item annotations. */
internal object NativeRecordDescription {
    fun read(record:JSONObject,remote:Boolean):List<String> {
        if(!remote)return record.optJSONObject("metadata")?.opt("ownerDescription")?.let{it as? String}?.takeIf{it.isNotBlank()}?.let(::listOf)?:emptyList()
        val context=record.optJSONObject("attributionContext")?:return emptyList()
        val annotations=context.optJSONArray("itemAnnotations")?:return emptyList()
        return (0 until annotations.length()).mapNotNull{index->annotations.optJSONObject(index)?.let{row->
            val id=row.opt("targetId") as? String?:return@let null
            val revision=(row.opt("revision") as? Number)?.toInt()?.takeIf{it>=1}?:return@let null
            val fingerprint=(row.opt("fingerprint") as? String)?.takeIf{it.matches(Regex("[a-f0-9]{64}"))}?:return@let null
            val text=(row.opt("note") as? String)?.takeIf{it.isNotBlank()&&it.length<=12000}?:return@let null
            Triple(id,revision,fingerprint) to text
        }}.groupBy{it.first}.values.mapNotNull{rows->rows.map{it.second}.distinct().singleOrNull()}
    }
}
