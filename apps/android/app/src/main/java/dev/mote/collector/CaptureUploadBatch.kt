package dev.mote.collector

/** Materialize only the records this transport will send in the current turn. */
internal fun DurableQueue.peekUploadBatch(
    remaining: Int,
    packedUpload: Boolean,
    metadataWindowMinutes: Int,
    preferSince: Long?,
    // A non-null set requests text only. Filter the index before opening blobs,
    // applying count/byte limits or choosing a metadata time window.
    deferredAttachments: Set<String>? = null,
) = peekBatch(
    maxCount = if (packedUpload) remaining.coerceIn(1, 50) else 1,
    maxBytes = CaptureBundle.MAX_BYTES,
    metadataWindowMinutes = metadataWindowMinutes,
    preferSince = preferSince,
    include = { row -> deferredAttachments == null || !row.optBoolean("hasImage") && row.getString("id") !in deferredAttachments },
)
