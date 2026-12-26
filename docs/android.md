# Android client

Android uses native Kotlin (`minSdk 29`, `targetSdk 36`) for local capture, privacy, persistence and transport. Central is independent. Notes, selected files and permitted capture work without a node; connecting later does not change original identities or redirect an existing queue.

## Build and installation

Use JDK 17+, Android SDK 36 and the included Gradle wrapper. Put the SDK path in ignored `apps/android/local.properties`. The current APK needs no Qwen/llama.cpp, NDK, CMake or model-source preparation.

```sh
apps/android/gradlew -p apps/android :app:assembleDebug
adb -s <dedicated-device-serial> install -r apps/android/app/build/outputs/apk/debug/app-debug.apk
```

`debug` is the automation package `dev.mote.collector.test`; `development` is Mote Dev (`dev.mote.collector.dev`); `release` is `dev.mote.collector`. Build Dev with `:app:assembleDevelopment`. UIDs, identities, settings, drafts, permissions and WorkManager state are separate. Dev credentials use private files; Prod uses Keystore. Do not clear or uninstall a daily app to switch environments.

Dev initially targets `http://127.0.0.1:47842` after explicit configuration. A dedicated emulator can use `adb -s <serial> reverse tcp:47842 tcp:47842`. Phone localhost is the phone. Production requires HTTPS for the configured Central URL. See [connections](connections.md).

On Wi-Fi, Android asks the configured Central for private IPv4 endpoints. An owner-authorized response can enable a direct HTTP route after an anonymous health check. The check confirms reachability only. Use this with trusted Wi-Fi because local HTTP carries bearer credentials and content in cleartext. Leaving Wi-Fi or losing the local route returns sync to the configured address. A failed address waits 60 seconds before another probe. Pairing and login stay on the configured address.

## Capture and system entries

Choose app duration, screenshots and structured content independently, including any combination or none. Default app capture records duration only. Accessibility field rules do not enlarge app authorization. Structured content needs Accessibility; MediaProjection supports screenshots and duration. Starting/resuming returns to scope preview and needs a fresh projection grant where applicable. Permission alone does not start capture.

App rules, masks and optional OCR privacy rules run before persistence. Content OCR is a separate opt-in, default off. Without selected screenshots, temporary OCR pixels are released without persistence/upload. Central screenshot OCR is a separate product. Missing field extraction does not silently turn screenshots on.

Screen pause is independent of notification/device events, folders and sending. The notification and Quick Settings tile can pause screen capture; starting returns to the app preview. Note/photo/audio shortcuts and the quick-record widget open the shared editor without discarding drafts or navigation; saving is explicit. Configuration screens retain `FLAG_SECURE`.

Notification and device-event sources need their corresponding access. Provenance is retained rather than treating a notification as an owner action. Only independent duration records accumulate measured intervals: first samples/app switches contribute zero; continuing intervals stay bounded. Screenshots, fields and OCR do not add duration again.

## Browse and synchronize

Native content uses paged projections and lazy images rather than decoding the entire queue. Local and Central records retain actual state; connection/device/record identity avoids duplicate navigation rows. Central requests use the unified owner session; a device filter is a view, not an account boundary.

The local original reader and local meeting list offer an explicit, confirmed **Clear local copy** action for exactly acknowledged originals. Time, source, original Central, receipt and release status remain in the existing record. Pending, quarantined, incomplete-proof and stage-held inputs stay local. Notes still held by a prepared draft, attachment journal or quote presentation are also preserved. Shared capture images remain until their final reference is released; selected SAF source files are never removed. An incomplete release is retryable and never becomes another upload.

Cleared capture details read the pinned original through the current Library scope and original Central session. Offline, signed-out, changed-origin and deleted/version-changed originals retain their lightweight metadata and an unreadable status. Connection generations fence A→B→A and late bodies. A cleared meeting's **Save original from Central** action uses the native document picker, checks the original source/external ID/revision/hash/size, verifies streamed audio in a temporary app-private file, then opens the selected destination. Queue ZIPs preserve lightweight release state, and an older full backup cannot revive a cleared record with the same ID. Meeting audio and source files remain outside the queue ZIP contract.

Common audio reading, playback and text correction are native. A Central recording's detail opens the same recording in Web speaker audition/naming, original comparison or raw transcription. Processing settings open the corresponding audio, OCR or local-image preparation panel at `system/models`; opening preparation also works with an archive-only or remote processing plan and does not change that plan, model authorization or plugin enablement.

These entries use the selected Central and its current owner session to request a short-lived, single-use login ticket. Only that ticket appears in the fragment; the native bearer stays out of the URL. Without an owner session, Web keeps the public destination through its existing login. A ticket request's 401 still invalidates the native session and clears private state; the current public destination remains available on the native login screen or resumes after login. Explicit logout, node/object changes and expired or late results cannot launch the old destination. A collector credential grants no owner access. Web opens a recording tool only after reading that exact file and confirming it is a recording.

Dedicated automatic photo-library collection is planned for later; manual photo/file intake does not establish that capability. Existing source files and photos remain outside Central archive deletion.

Files and folders use the Storage Access Framework with stable versions, one-time/continuous scope, resume checkpoints and matched receipts. New sources default to original archiving; existing explicit snapshot/reference choices and per-file limits stay intact. A new single-file limit of 0 MiB adds no size rule. The app keeps indexes, actual archive identity and pending spools; only an exact whole-file ACK permits releasing that spool. Provider originals are never removed. Lost permission or provider failure does not prove deletion. Binary archives use fixed 4 MiB parts and bounded receipt pages with exact safe-integer sizes. Manual imports retain the archived file receipt and original when preview rejects a processing budget. Progress separates stability waiting, queueing, saving/uploading, retry and actionable conflict. See [files](files.md).

Screenshots, saved records and completed meeting recordings remain local after upload confirmation. ACKs mark the exact version as uploaded without automatically resending it, deleting its original or starting a retention deadline. There is no aggregate byte/count storage quota or uploaded-retention setting. Request, codec, scan and receipt-page resource budgets still apply; actual write failures preserve earlier records and unconfirmed inputs. The local ZIP backup includes capture records, their upload state and associated images. Source files, record attachments and meeting WAV files need separate backup.

Source edits persistently quarantine pending versions outside the current URI, extension, exclusion or privacy representation. Unknown legacy admission facts are held too. Pending input that remains allowed under unchanged privacy can resume; widening later never revives quarantined versions. A fresh authorized scan creates a new admission/revision and preserves the held bytes. Each request and local ACK/spool release checks its connection generation and source lease, so returning A→B→A cannot revive a stale callback. Pending, in-flight and quarantined meeting audio participates in connection pinning. Explicit local cleanup and permission-checked Central readback follow the **Clear local copy** flow above.

The default network policy sends text on any connected network and holds media, attachments and files for unmetered Wi-Fi. The other options send everything on unmetered Wi-Fi or everything on any connected network. Manual sending respects the same restrictions. Upgrading preserves the previous Wi-Fi preference.

Assistant notification checks run on foreground entry and on successful heartbeats while visible, at most once per minute. They use no upload slots. Android expires the displayed notification at the end of its delivery window.

The four sending modes share [collection policy](collection-and-sync.md). WorkManager applies network, battery and charging constraints. Doze/OEM restrictions may delay execution, and force-stop cannot promise background continuation. Retry preserves UUIDs, bytes and timestamps; HTTP success without a matching ACK is not completion.

Current local format 4 stores raw record/image/file bytes. Credentials, sensitive recovery and private command state have separate protection. Old/incomplete formats are rejected without automatic conversion or deletion. Retired preference quotas do not grant collection permissions; portable settings no longer export or accept those fields. Clearing storage destroys local records and requires an explicit owner operation. See [architecture gaps](architecture.md#product-direction-and-implementation-gaps) for remaining product work.

## Updates

Android checks GitHub Releases directly in-app (`App updates`), downloads matching APKs with resumable transfer and SHA-256 checks, verifies the APK signature, certificate continuity, package name, version, and `minSdkVersion` via `apksig` and `PackageManager`, and launches Android's system `PackageInstaller` confirmation dialog:

- **Dev (`dev.mote.collector.dev`)**: fixed to the `dev` channel, tracking non-draft `android-dev-<run>-<shortSha>` prereleases with `mote-android-dev-arm64-<version>-build.<run>.apk` ordered by monotonic CI build `run` (`versionCode = 1000000000 + run`).
- **Prod Stable (`dev.mote.collector`, `stable`)**: tracks non-draft, non-prerelease `android-v<X.Y.Z>` releases with `mote-android-arm64-<X.Y.Z>.apk` ordered by semantic version.
- **Prod Preview / Beta (`dev.mote.collector`, `preview`)**: tracks non-draft `android-v<X.Y.Z-beta.N>` prereleases and newer `android-v<X.Y.Z>` stable releases with `mote-android-arm64-<version>.apk` ordered by semantic version.

Manual installation from [Android Dev releases](https://github.com/utopiafar/mote/releases?q=android-dev-+prerelease%3Atrue+draft%3Afalse&expanded=true) or `android-v*` releases remains available as a fallback.

An update preserves package/signing identity and increases `versionCode`. Release/Dev builds need the private keystore path/password and key alias/password. A new certificate cannot replace an existing install without data loss; do not propose automatic uninstall/reset. System confirmation and OEM policies apply; replacing the process may require a fresh projection grant.

For a validation-only signed build, `Release Android` accepts `profile=dev`, `publish=false`, retaining verification/artifacts without public distribution. See [releasing](releasing.md).

## Verification

Focused JVM and Central/Kotlin commands are in [Android AGENTS](../apps/android/AGENTS.md); the [advanced Web contract](testing-runbook.md#android-advanced-web-contract) follows real tickets through Kotlin into Web panels, and dedicated hidden emulators are in the [runbook](testing-runbook.md#android-emulator). These generated fixtures cannot establish external browser launch, physical audio playback, OS permissions, OEM scheduling, battery behavior or physical capture. Heavy journeys and live models need their own explicit request under [testing](testing.md).
