# Mote protocol v1

Current collectors send empty screenshot `ocrText` and `ocr.status=disabled`; local text review is not archived. Central OCR results are separate derived evidence. Retired client OCR backfill queues are not replayed. Batch/bundle capture transport is described in [upload protocol](android.md), and binary files use the separate [file-sync protocol](files.md#客户端同步).

All `/api/*` routes require authentication except public `/api/health`, the one-use invitation exchange `POST /api/connections/redeem`, and CORS OPTIONS requests. Bearer is the normal API credential; authorized file playback also supports a short-lived, file-scoped HttpOnly credential. `MOTE_TOKEN` remains the node owner credential. Clients pair using a QR/JSON invitation and receive a separate revocable owner credential. Native clients require that owner identity; the retired collector-to-owner alias is rejected. MCP credentials remain separate read or source-scoped write capabilities. See [connection protocol](connections.md) for the invitation, identity check, permission matrix and revocation behavior. Health contains no private data. Server default port is 47832, bound to 127.0.0.1. Remote clients require HTTPS; only loopback is allowed for HTTP invitations. `localhost` on a phone means the phone.

## Binary original receipts

File synchronization advertises `maxFileBytes = Number.MAX_SAFE_INTEGER` and `partBytes = 4194304`. The former is the exact JSON/JavaScript numeric boundary, not a storage quota. Sizes, part indices and byte offsets must be safe nonnegative integers; each part must have its exact declared length and checksum. Archive admission is separate from parser, model, in-memory read and portable JSON budgets. Original content and byte ranges use the streaming read routes.

Both file upload status (`GET /api/file-sync/v1/uploads/:id`) and owner import status (`GET /api/import-uploads/:id`) accept `?afterPart=<lastPart>`, defaulting to `-1`. A response contains at most 256 `parts: [{part,hash,bytes}]` and `nextPart`; `null` ends traversal, otherwise the last returned part is the exclusive cursor for the next request. File responses retain `uploadId`, import responses retain `id`, and both identify the fixed `partBytes`. Begin responses return that same first page. Clients check admission identity, ordered unique part numbers, hashes, exact lengths and cursor progress on each page, retaining one page at a time. Missing or invalid continuation is not a commit acknowledgement. Current source authority and the upload's durable scope pin are checked on every file page and commit.

The owner import commit returns an `ArchivedFile` receipt before preview processing. A later preview capacity error leaves the real original and its `fileId` available for download or retry; it cannot mark processing complete. Existing credentials, Ingress 2, immutable manifests, per-part ACKs and final receipt checks still apply.

## Assistant notification projection

The owner's `/api/configuration` transaction exposes a `notifications` domain. Its settings are `enabled` (default `true`), `timeZone` (IANA zone, defaulting to Central's local zone with `UTC` fallback), `quietHours` (`null` or `{start,end}` in 24-hour `HH:mm`) and `minIntervalMinutes` (1–10080, default 60). `PUT /api/configuration/notifications` with `{revision,value}` saves a partial update and checks the configuration revision. Equal endpoints and fixed UTC offsets are rejected. Disabling alerts leaves authorized Feed cards available.

Only the owner can schedule a reminder through `POST /api/assistant/routines?delivery=reminder`. Send a UUID `requestId`, `goal`, `scope`, IANA `timeZone` and `trigger`. Web repeats `delivery:"reminder"` in the body to prevent fallback to model preparation on an older server or if the query selector is lost. Omitting both selects preparation. Identical retries return the same rule. Reusing an ID for different input returns 409. Edits and pauses require `expectedRevision` and preserve delivery mode.

* For an event, send `trigger:{kind:"before-event",leadMinutes:15}` and `event:{sourceId,externalId}`. Web pins the selected revision at creation with the optional `expectedCaptureId`. A stale pin, unavailable or cancelled event, elapsed reminder time or duplicate enabled reminder for the same event and lead returns 409. Central rechecks the enabled source and current event in scope. Rule reads may include `eventTitle`. An enabled rule can have `nextDue:null`.
* Daily and weekly clocks use `scope:{kind:"all"}`, `localTime` in `HH:mm` and an ISO `weekday` for weekly rules. They read no archive material. Missed periods coalesce to the latest occurrence. Central commits each clock occurrence and briefing card together without a Task or model receipt. A delayed poll preserves the scheduled time.
* Editing or pausing a rule withdraws its prior occurrences. Pausing or archiving a linked matter or changing its scope hides the associated clock cards and alerts. Central withdraws the old alert if the source pauses or the event moves, is cancelled or disappears. Resuming a source or moving an event does not backfill missed reminders. A correction with the same start can refresh the card and evidence while preserving the occurrence ID, read state and feedback.

For [proactive alerts](assistant.md#proactive-follow-up), Central rechecks the current originals and supplies its own reason. On older Followup cards it discards the model's `reminderReason` text. Two owner notes can still qualify if one states a requirement and the other shows it remains unmet. Content edits preserve the time of the first qualifying version. If the scope hides required history or feedback, Central suppresses the alert.

The owner can request a future reminder on a visible open card via `POST /api/assistant-cards/:id/feedback?scope=<JSON>` with `{expectedRevision,action:"later",until,remind:true}`. Ordinary `later`, including from older clients, can defer a host reminder but cannot start one on a quiet card. An accepted `remind:true` request resets the card to unread. Auto-archive skips the unread card through the alert window while that request remains the latest feedback on the current version. Reading, correcting, ignoring or choosing `never_remind` withdraws the pending alert. On a clock card, `never_remind` also pauses the rule in the same transaction.

Quiet hours defer eligibility to the end of the window. Skipped local times use the first valid instant and repeated times use the first occurrence. Simultaneous candidates coalesce. All cards in scope share one interval, including repeat requests. Reading before eligibility reserves no interval. Once admitted, an occurrence retains its interval after a read, deferral or refusal while its dependencies remain valid.

Central evaluates `remind:true` at the proposed time adjusted for quiet hours, using current settings and candidates in scope. A conflict with eligibility, settings or expiry returns `409 Conflict` without changing feedback, revision, read state or the prior reminder. For example, an 08:45 admission with a 60-minute interval rules out an 08:54 repeat for a 09:00 event. A `200` records the request only.

`GET /api/assistant-notifications?scope=<JSON>` is owner-only and requires the same explicit query scope as the assistant-card API. Each `no-store` response carries at most one event across two mutually exclusive locations.

| Response | Meaning |
| --- | --- |
| `{"items":[]}` | No current alert. Clear any previous native notification. |
| `{items:[event]}` | The current event is available through the ordinary projection. |
| `{items:[],intervalItem:event}` | Only clients enforcing the explicit `minIntervalMinutes` can present it. Older clients see an empty list, clear any previous notification and skip this alert. |

An event has `id` (card ID), `revision`, `title`, `reason`, `eligibleAt` and `expiresAt`. Display only while `eligibleAt <= now < expiresAt`. The window lasts one interval, capped at 24 hours and, for before-event reminders, at event start. If either cap shortens the window, Central includes the full `minIntervalMinutes` and uses `intervalItem` while the previous admitted alert's expiry plus that interval is still in the future. Reject `intervalItem` alongside nonempty `items` or without a valid interval.

Native clients wait `minIntervalMinutes` after their last actual local display, using `expiresAt - eligibleAt` for six-field events. Skip the alert if the wait reaches expiry. For the same Central, never replay an equal or earlier `eligibleAt`. A revision alone retires the old notification without alerting again. Open the current card through `GET /api/assistant-cards/:id?scope=<JSON>`.

Central reconstructs eligibility from visible cards and feedback. Reconnection returns at most the newest timely alert. Resolved, stale, withdrawn, indefinitely deferred and browsing cards do not notify. Polling, display and expiry leave the card and its read state intact. There is no device delivery acknowledgement or cross-device exactly-once guarantee. Owner Questions and Actions retain their own events.

## Capture upload

`POST /api/captures` JSON (max 12 MiB). One event per sampled interval, including unchanged screens; server deduplicates image bytes separately, preserving observations. Retry with the SAME event id, timestamp, metadata, and image to guarantee idempotency. Delete local queued image only after 200/201 acknowledgement.

```json
{
  "id": "uuid",
  "deviceId": "stable-device-uuid",
  "deviceName": "My Mac",
  "platform": "macos",
  "capturedAt": "2026-09-13T02:00:00.000Z",
  "durationMs": 15000,
  "appId": "com.example.app",
  "appName": "Example",
  "windowTitle": "Optional, omit under strict privacy",
  "imageBase64": "base64 JPEG/PNG/WebP, no data URL prefix",
  "imageMime": "image/jpeg",
  "ocrText": "",
  "ocr": {"status": "disabled"},
  "source": "screen",
  "privacy": { "excluded": false, "redacted": true, "mode": "local", "reason": "configured masks applied" }
}
```

`platform`: `macos|windows|linux|android|import`. `source`: `screen|ui_page|activity|media|file|note|calendar|event|message|metric|memory`. `imageBase64` and `imageMime` optional together for text/file imports. `durationMs` integer 0..300000, measures observed sampling exposure, NOT guaranteed attention. Response: `{id, duplicate, blobHash, indexingStatus}`. Same id with different content returns 409. Excluded events must never be queued; server rejects `privacy.excluded=true`.

Android field pages use the existing capture/batch transport and `metadata.uiPage.version=3`.
Each immutable event contains one article/product object, exact source text and observation times;
it must not contain an image, raw UI nodes or coordinates. `capturedAt` and `metadata.observedAt`
equal `observations.lastAt`, duration is zero, and `ocrText` is the exact field-text projection.
Articles require title/body; products require title; author and actually observed URL/item ID are
optional. Central preserves originals and organizes these fields independently of lossy screenshot
segments. See [field rules and full shape](collection-and-sync.md#范围与暂停). Older page versions are rejected
instead of converted; rejected events remain queued with their original IDs for retry, rather than
being downgraded or acknowledged. Wire protocol v1, Ingress 2, ACK validation and storage epochs
are unchanged. A sample may emit multiple product events and a separate measured activity event.

Deleted event IDs have tombstones: later upload/import of that ID into the same vault returns 410 instead of resurrecting deleted private evidence. Restore a full backup into a fresh vault when intentional recovery is needed. Export limits account for repeated base64 image references, not only unique blob bytes.

`POST /api/devices/heartbeat`: `{deviceId,deviceName,platform,status,queueDepth,lastCaptureAt?,error?,metadata?}`; status `capturing|paused|permission_required|error|offline`. Response `{ok:true}`. This route records status only and never starts capture.

## Activity-only and metadata (0.7.0)

Every record with a nonempty `appId` must also include a nonblank `appName` (maximum 200 characters), including screen, activity, notification and media records. Media sessions carry the same pair. Names are the platform-reported application labels at collection time, independent of the optional device metadata switch. If the platform cannot provide a label, collectors use the explicit `未知应用` label and preserve the identifier; they never infer a name from content. The server rejects missing/blank names. Already archived evidence is not rewritten. Records without an application, such as device state observations, remain unattributed.

App collection rules resolve locally to `content`, `activity`, or `off` from the current complete user-configured rule set. `off` creates no event. `activity` never acquires pixels, a window title or body. Example:

```json
{
  "id": "9782b311-b209-4ffa-a8a4-b417a2d70cb4",
  "deviceId": "example-device", "deviceName": "My phone", "platform": "android",
  "capturedAt": "2026-09-13T02:00:15.000Z", "durationMs": 15000,
  "appId": "com.example.app", "appName": "Example", "source": "activity",
  "privacy": {"excluded": false, "redacted": false, "mode": "none", "collection": "activity"},
  "metadata": {
    "version": 1, "observedAt": "2026-09-13T02:00:15.020Z",
    "collector": {"version": "0.7.0", "method": "accessibility"},
    "device": {"osVersion": "15", "timeZone": "Asia/Shanghai"},
    "state": {"batteryPercent": 72, "charging": false, "networkType": "wifi"},
    "capture": {"intervalMs": 15000}
  }
}
```

Activity requires a nonblank app identity, `privacy.collection=activity`, no image fields, and empty/omitted `ocrText` and `windowTitle`; mood, provenance and redaction claims are rejected. Its `metadata.capture` permits only `intervalMs`. Media observations may also use activity collection, which forbids media titles, artists, albums, subtitles and content identifiers. Other records cannot claim the activity collection mode. For current content inputs, optional collection and metadata fields follow their declared schemas; missing measurements are not fabricated.

Optional capture/note metadata uses the bounded, strict `recordMetadataSchema` in `packages/shared/src/metadata.ts`; heartbeat metadata omits the owner-only `ownerDescription` field. Version and `observedAt` are required if metadata is present; all collector/device/state/capture fields are optional. Unknown keys, identifiers such as serial number/SSID/location, invalid numbers and timestamps longer than 64 characters are rejected. `false` and zero are preserved; missing fields mean unavailable. A metadata observation time is distinct from `capturedAt` and server `receivedAt`.

An owner's optional record description is `metadata.ownerDescription` (maximum 12,000 UTF-16 code units), separate from original text, mood, attachments and note provenance. Ingress removes it from canonical evidence and atomically binds its exact prose to a private immutable record declaration. An empty or absent field means no declaration. A repeated ID with changed, removed or newly added prose returns 409; use a new event identity after editing. Collector credentials cannot submit this owner field and must retain rejected local events. Owner note listings and capture details return the description in `attributionContext.recordContextStatements`, identified by `captureId` and `version`; raw stored metadata does not contain the prose. Authorized Agent context reads use `recordContextDeclarations` pins and the existing lossless context paging protocol.

`GET/PATCH /api/devices/:deviceId/capture-context/:channel` addresses the owner's registered device and `screen|structured|activity|notifications` channel. GET returns `SourceContextSnapshot`; an undeclared source has `{sourceId,version:0,description:""}`. PATCH accepts only `{expectedVersion,description}` and returns `{sourceId,version,description,fingerprint?,updatedAt?}`. Lost-response retries of the same value are idempotent; conflicting versions return 409 without discarding either draft. Unknown devices return 404 and non-owner credentials are denied. The host maps actual capture sources (`screen|ui_page|activity|notification`) to stable device/channel sources; descriptions cover existing and future originals without altering collection state or authorizing historical model work. Mixed-Material statements include exact `captureIds`. See [the description scope ADR](files.md).

Source items and capture `provenance` accept `metadata: {version:1,file?:{sizeBytes?,createdAt?,accessedAt?,metadataChangedAt?,deletionObservedAt?},provider?:{createdAt?,updatedAt?}}`. File attributes belong only to file sources. `deletionObservedAt` requires a deleted revision. Existing `modifiedAt` stays at the source-item/provenance level. These stable attributes participate in immutable revision hashes and archive checksum validation. Retries must retain the same metadata; recomputing it under the same revision/event ID yields 409.

Activity is stored without a fabricated text body or embedding task. `GET /api/captures`, model timeline/search/activity and MCP equivalents support exact `appId`, `source` and `collection`; keep filters fixed across pages. Activity totals return `captures` (all measured sample records), `contentCaptures`, `activityEvents`, plus the same counters per app/device. App groups include appId. Intervals are overlap-adjusted per device before applying app/collection filters, so filtered totals cannot reassign another application's duration.

All record metadata survives capture export/import and incremental changes. Heartbeats remain the latest device report rather than a durable historical log in portable capture exports; full database backup also retains the device table. New wire fields require a 0.7.0 central node before clients start uploading them. See [privacy and metadata](privacy-and-metadata.md) for UI settings, filesystem semantics and limitations.

## Media observations

`source: "media"` stores standalone media-session observations without screenshots or OCR. `metadata.media` also attaches to other samples and device reports, with an independent optional `observedAt` for cached snapshots. Media intervals end at `capturedAt`, are bounded to 60000 ms, and count only one matching playing session. `/api/media-activity` and the read-only Agent/MCP media tools measure playback independently from foreground activity; unavailable observations never imply zero listening. See [media protocol, modes and accounting](collection-and-sync.md#浏览媒体与时间) for fields, privacy rules, queries and limitations.

## User notes / 随手记

Notes are ordinary capture events with `source: "note"`. The author's original words are stored in `ocrText` without rewriting, trimming, summarization or inferred tags. An optional `mood` is a **user-supplied free-text label**, at most 80 characters and not blank. The program never infers mood from the text, application or keywords. A note must have nonblank text, `durationMs: 0`, and no image; notes do not count toward sampled screen time. Other sources cannot supply `mood`.

Native clients can use their existing durable capture queue and `POST /api/captures`:

```json
{
  "id": "6b0908c9-4558-4798-8e9c-3d8913d7443d",
  "deviceId": "stable-device-uuid",
  "deviceName": "My phone",
  "platform": "android",
  "capturedAt": "2026-09-13T02:00:00.000Z",
  "durationMs": 0,
  "source": "note",
  "appId": "dev.mote.notes",
  "appName": "随手记",
  "windowTitle": "",
  "ocrText": "今天想留给自己的原文。\n空格和换行原样保存。",
  "mood": "松了一口气",
  "privacy": { "excluded": false, "redacted": false, "mode": "none" }
}
```

Use the above app identity/default fields when interoperating with the convenience endpoint. In TypeScript, `noteSchema` validates a convenience request and `noteCapture()` from `@mote/shared` creates the exact canonical capture payload. Omitting `mood` leaves it absent; it does not select a default emotion. Text is limited to 100,000 characters.

`POST /api/notes` accepts `{id,deviceId,deviceName,platform,capturedAt,text,mood?,metadata?}` and maps it to that same capture, using `text` as `ocrText`. Its response is the same `{id,duplicate,blobHash,indexingStatus}` acknowledgement as `/api/captures`, with 201 on first insert and 200 for an identical retry. API list/detail responses remain `CaptureRecord` objects, including `ocrText`, optional `mood`, `source`, `receivedAt` and indexing status, rather than introducing a second stored note shape.

Before enqueueing, Web clients atomically persist the exact prepared event (including UUID and timestamp) with the draft. A crash between enqueueing and clearing the draft reuses this prepared event, even if the central acknowledgement already removed its queue entry. Editing the draft invalidates its prepared event; a later intentionally identical note still gets a new UUID. Completion clears only the matching prepared draft.

Clients create the event UUID and original timestamp when saving locally, retain the exact payload on retries and remove it from their outbox only after an HTTP 200/201 acknowledgement whose `id` matches. A lost response can therefore retry across either route without a second record. 409 means the same UUID already has different content; 410 means it was deleted and must not be automatically recreated under another UUID. Keep the local error visible rather than reporting success. This MVP does not edit saved events; create a new note and explicitly delete an old one when a correction is needed.

- `GET /api/notes?after=<ISO>&before=<ISO>&deviceId=<id>&limit=30&cursor=<opaque>` lists only notes, newest first, with `{items,nextCursor}`. Bounds are inclusive `after`, exclusive `before`; default limit 50, maximum 200. Pagination includes UUID as the tie-breaker for equal timestamps.
- `GET /api/notes/:id` returns one note; missing/deleted records and IDs of other source types return 404.
- `DELETE /api/notes/:id` returns `{deleted:1}` or `{deleted:0}` if already absent. It cannot delete a screen/file record through this route. `DELETE /api/captures/:id` remains compatible.
- Note deletion removes retrieval evidence, writes the common tombstone, and invalidates saved derived insights, exactly like capture deletion. Notes and user-supplied mood labels are preserved by archive export/import and incremental `/api/updates`.
- The central Agent reads note text and explicitly supplied mood as **untrusted personal evidence**, using the same search/timeline/evidence tools. A note cannot modify the system prompt or enable execution tools. Text and mood enter generic full-text/embedding retrieval; there is no mood or task keyword classifier.

The Web/embedded console includes a separate 随手记 page. Drafts and immutable pending notes are saved in local application/browser storage under the selected central-node address. Failed delivery preserves the original event and displays pending/error state; returning to this page or restoring connectivity retries. Up to 100 pending notes / approximately 2 MB are allowed. Storage failure is reported instead of claiming a durable save. These local copies are not additionally encrypted by the Web layer and are removed by clearing its application data; the central export does not include unsynchronized local notes. Native Android/macOS entry points use their own client queues. A note does not require screen capture permission or a running vision model.

## Read API

- `GET /api/health` => `{ok,version,protocol:{min,max}}`. Product versions are independent of wire compatibility. Native connection checks send `X-Mote-Protocol-Version: 1`; `/api/connections/self` always returns `node.protocol`, and missing metadata is rejected. Storage epoch 8 is independent of wire protocol 1 and Ingress 2. See the [wire contract and compatibility fixtures](../protocol/README.md).
- `GET /api/events` => authenticated foreground SSE (`text/event-stream`) pushing initial `ready` snapshot and debounced `revision` events for committed projection domains ([events-sse.ts](../apps/server/src/events-sse.ts)), retiring steady-state 30 s polling on Web and Android.
- `GET /api/status` => `{agent:{configured,provider,model},storage:{bytes,captures,blobs},...}`
- `GET /api/captures?limit=50&before=<ISO>&after=<ISO>&deviceId=<id>&source=<type>&appId=<exact-id>&collection=<content|activity>` => `{items,nextCursor}`. Items include `id,deviceId,deviceName,platform,capturedAt,durationMs,appId,appName,windowTitle,ocrText,source,mood?,privacy,blobHash,indexingStatus,summary?`.
- `GET /api/captures/:id/image` authenticated image bytes.
- `GET /api/captures/:id` one complete evidence record; 404 if deleted or missing.
- `GET /api/devices` => `{items}`
- `GET /api/updates?cursor=0&limit=100` => `{items:[{seq,id,operation,changed_at,record}],nextCursor}`; arrival-ordered upsert/delete changes. `record` may be null when evidence was subsequently deleted.
- `GET /api/activity?after=<ISO>&before=<ISO>` => `{apps:[{appName,durationMs,captures}],devices:[...],totalDurationMs,captures}`. Overlapping devices count separately; UI must label this as sampled device time.
- Start a standalone request with `POST /api/query-runs` and `{id,input:{question,after?,before?,deviceId?,timeZone?}}`. Keep the request UUID and poll `GET /api/query-runs/:id` for settlement. When the completed receipt has a conversation and turn ID, read the answer with `GET /api/conversations/:id?anchor=<turnId>`. For an interactive conversation, submit messages through `POST /api/conversations/messages` and poll the message with the original conversation and message IDs.
- `GET /api/query-runs/:id/stream` streams provisional text. Discard the preview on `reset`. For a [Chat calendar operation](assistant.md#calendar-and-notifications), read the settled turn's `result.currentAction` and fetch `GET /api/actions/:id`. Match the Action ID, kind and `ownerInstruction` conversation and message IDs. Neither `done` nor answer text proves execution.
- `POST /api/insights` `{after?,before?,deviceId?,timeZone?}` => same evidence-linked Agent query response for a retrospective.
- `POST /api/index/retry` `{}` retries failed/pending records.
- `GET /api/export` => complete portable JSON archive version 2, captures including base64 image, `receivedAt`, `blobHash` checksums. Secrets not included. Bounded by configured archive size; CLI backup is recommended for large vaults.
- `POST /api/import` archive JSON => `{imported,duplicates}` with all entries validated before ingestion. Version 1 and incomplete archives are rejected before mutation.
- `DELETE /api/captures/:id` deletes record and unreferenced image.

Data model is source-agnostic so NAS/files/hardware can implement the same ingestion protocol. No directory is watched without explicit configuration.

### Agent scope and source presentation

Query `after` is inclusive and `before` exclusive. An explicit `deviceId` cannot be broadened by a model tool call. `timeZone` accepts a valid IANA zone and defaults to UTC; the embedded UI supplies the browser zone. Original timestamps remain UTC in storage. Agent evidence includes an explicit display timestamp with offset, the optional measured `durationMs`, explicit `sampleInterval` start/end for positive-duration samples, and paged `textRange` metadata. Timeline returns an opaque continuation and scoped `totalCount`; the model must inspect subsequent pages for a complete review. Current device heartbeat is a client report, not proof of historical recording coverage.

Final answers must have a string body and declared retrieved citation IDs. Only successful tool responses authorize citations. Prose inline UUID citations must match the retrieved and declared IDs; code and authored Markdown links remain opaque. The UI presents verified inline sources as buttons opening the original record. Model-emitted literal JSON control characters are losslessly escaped; other malformed responses use the current bounded runtime repair path in the same read-only evidence session and active-work budget.

Model choice, reasoning and output limits come from the selected profile in the private YAML; see [model configuration](model-providers.md). Provider-supported reasoning values and native Codex budgets differ. Source evidence cannot change these settings. No internal reasoning transcript is exposed as the user answer. Higher effort can increase latency and usage.

## 版本化外部来源

客户端文件、日历和外部 Agent 使用来源接口，不覆盖不可变截图或笔记。

- `POST /api/sources`：注册 `{id,name,kind,deviceId,platform,retention,enabled}`。重复注册保持服务器已有的启停设置。
- `PATCH /api/sources/:id`：所有者编辑名称、保存策略或启停状态。
- `PUT /api/sources/:id/items`：提交 `externalId,revision,observedAt,title,text,kind,layer`，以及可选 `modifiedAt,uri,mimeType,calendar,deleted`。确认包含 `id,sourceId,externalId,revision,duplicate`，客户端必须逐一核对。
- `GET /api/source-items`：当前版本，支持 `sourceId,deviceId,kind,after,before,limit,cursor,includeDeleted`。日历按计划时间重叠匹配；其他记录按观察时间。
- `GET /api/sources/:id/history?externalId=...`：不可变版本历史。
- `GET /api/memories`：默认概要。`/:id` 展开模型陈述，`/:id/evidence` 读取原始证据。`POST /extract` 显式调用模型；`POST /:id/publish` 确认候选，`DELETE /:id` 删除记忆。

`calendar` 使用带时区的 `start/end`、`allDay`、`timeZone` 和 `status`。来源记录的 `durationMs` 固定为零，会议计划不能计入实际采样时长。正文可以为空；空文件不被改写成说明文本。`reference` 和删除版本只保存元数据，正文必须为空。

相同版本重复提交安全；相同版本但内容不同返回冲突。离线客户端需持久化版本与请求正文，严格确认后再移除。参考实现使用内容与前一版本的哈希链，支持“修改→删除→恢复相同内容”，而旧重试不会移动当前指针。

文件同步的`GET /api/file-sync/v1/head?sourceId=...&externalId=...`返回`{revision,forgotten}`。所有者`DELETE /api/files/:id`删除同一文件当时的中央历史和撤回在途版本，保留最后同步`revision`且不设置`forgotten`；旧版本再提交返回410，新版本沿前驱继续，采集端原件不被擦除。若没有可读旧文件，只有当前持久head确已删除且incoming revision未被撤回时才允许`previousRevision:null`；事务前复核该前驱，成功后保持原manifest，重复请求按原合同幂等。明确`forget`仍屏蔽未来版本；所有者`POST /api/files/:id/allow-again`仅解除该屏蔽，不抹除旧revision的防重放记录。

上传会话的来源范围代次由Central内部持久记录，不增加公开`FileRevision`字段。来源`syncScopeVersion`变化、停用或当前保存授权不允许时，续传/提交拒绝；代次变化返回409且不自动删除唯一待传输入。旧的无pin会话不会补成当前授权，也不会在同一`uploadId`上更新授权。新的合法接纳使用新会话身份。该检查不能识别尚未传达给Central的本机文件夹选择变化。

外部 Chatbot 接口另见 [MCP 与连接器](connectors.md)。内部查询 Agent 没有写入能力。

### Screenshot albums

`GET /api/capture-browser/sessions` accepts required ISO `after`/`before` (inclusive/exclusive, at most 32 days), optional `deviceId`, opaque `cursor`, and `limit` (1–60, default 20). It groups same-device, same-app consecutive screenshot samples; app switches, unknown identity or gaps greater than 300,000 ms split groups. Responses contain `items`, `totalCount`, `sessionCount`, `gapMs` and `nextCursor`. Session rows use the album row fields below, but `id` is the first capture ID and the range is the observed group range. Add `sessionId` to retrieve that group's exact image references with `totalCount` and `nextCursor`. Keep the original date/device scope unchanged when selecting a group or paging. The server groups before pagination and resolves membership by timestamp/ID order, including app switches at equal timestamps. Owner credentials authorize browsing; an optional device filter narrows the request.

`GET /api/capture-browser/albums` and `GET /api/capture-browser/album-images` require ISO `after` (inclusive), `before` (exclusive), and accept `deviceId`, `limit` (1–60, default 20), and an opaque `cursor`. Grid requests also require exact `appId`, including an empty string for system/unknown apps. Keep the range and device/app filters unchanged across pages. Owner requests may specify a device.

Albums group screenshots into fixed 15-minute UTC clock buckets per device and app. These are browsing buckets, not inferred activities, sessions or tasks. Album rows return `id`, `deviceId`, `appId`, `appName`, `firstAt`, `capturedAt`, bucket `after`/`before`, `count` and `imageCount`. The response includes `totalCount`, `albumCount`, and `nextCursor`. Albums use bucket/device/app keyset pagination; images use capture-time/ID keyset pagination, so new captures do not shift already-read pages.

Grid rows contain only `id`, `deviceId`, `source`, `capturedAt`, `appId`, `appName`, and `hasImage`, plus response `totalCount` and `nextCursor`. Neither endpoint returns OCR, raw metadata or image bytes. Central applies the current visibility policy to the gallery at read time. The existing detail/image routes remain available. Image authorization reads only ownership and blob reference, without loading full evidence JSON.
