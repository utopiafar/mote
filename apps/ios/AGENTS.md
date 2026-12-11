# iOS

Experimental SwiftUI client (Swift 6, iOS 18+); outside the first-release support matrix. Central, macOS and Android are formally supported.

- Core tests (repo root): `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test --package-path apps/ios/MoteKit --filter MoteKitTests`.
- UI test commands and `apps/ios/scripts/test.sh` are in the [iOS guide](../../docs/ios.md).
- Full Xcode, XcodeGen and a matching simulator are needed for UI work; `project.yml` owns the generated, untracked Xcode project.
- Use generated fixtures and isolated profiles. Simulator results do not establish physical-device, permission, extension or distribution behavior.
