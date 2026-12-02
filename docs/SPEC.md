# Video Screensaver Studio: Specification v1

## 1. Goals

| # | Requirement |
|---|---|
| G1 | Create a Windows screensaver from: one image, many images (slideshow), one video, many videos, or a mixed playlist |
| G2 | Online version on WEB_DOMAIN. All processing client side. No media leaves the user's browser |
| G3 | Downloadable portable EXE with the same UI, plus local code signing |
| G4 | Output A: standalone .scr (single file, double click / right click Install) |
| G4 | Output B: Intune package (.intunewin) ready to upload as a Win32 app, plus the install/uninstall commands, detection rule and policy settings to use |
| G5 | Source on GitHub under GITHUB_OWNER/REPO_NAME, CI builds everything, tagged releases publish EXE + stub, Pages hosts the web app |
| G6 | Endpoints need nothing installed. Works on Windows 10 22H2 and Windows 11, x64 (arm64 as stretch goal) |

Non goals for v1: macOS/Linux screensavers, cloud storage of user projects, user accounts.

## 2. Architecture decision (why a prebuilt stub)

A browser cannot compile code, so the screensaver must be a prebuilt player ("stub") that reads its
content from data attached to it or placed next to it. This is the same model IrfanView uses.

```
           +-------------------- Browser / Desktop UI (same TS code) -------------------+
media ---> | playlist editor + preview -> config.json + media files                    |
           |   Output A: stub.scr + [stored zip payload] + trailer  -> MyScreensaver.scr |
           |   Output B: folder{stub.scr, content\config.json, content\media\*,        |
           |             Install.ps1, Uninstall.ps1} -> zip -> AES -> .intunewin         |
           +-----------------------------------------------------------------------------+
```

Key consequences (state these in the UI help):
* Output A appends data after the PE image. A signed stub's Authenticode signature does NOT cover data
  appended after signing, so Output A from the online version is unsigned. The desktop version can sign
  the final assembled file (signing after appending covers the overlay, because the overlay is part of
  the hashed image).
* Output B never modifies the stub. The stub shipped in the package is the one signed in CI, so the
  signature stays valid and Defender sees one constant, signed binary across every package. This is the
  recommended mode for fleets.

## 3. Player stub (/player)

### 3.1 Tech
* C++20, Win32, CMake, MSVC, static CRT (/MT). Output: `VideoSaverStub.scr` (x64). Target size < 1 MB.
* Video: Media Foundation `IMFMediaEngine` rendering into a D3D11 texture, presented through a DXGI
  flip model swap chain per window. Hardware decoding where available.
* Images: WIC decode -> Direct2D bitmap on the same D3D11 device (D2D device context on the swap chain
  back buffer). Supported: JPG, PNG, BMP, GIF (first frame), TIFF. WebP/HEIC only if the codec exists;
  the UI warns and offers browser side conversion to JPG/PNG.
* Composition: each frame draw current item and, during transitions, the previous item with opacity.
* If `IMFMediaEngine` path is blocked, fallback is acceptable: MF Source Reader decode to D3D11 texture.
  Document any fallback in docs/DECISIONS.md.

### 3.2 Command line (standard screensaver contract)
| Arg | Behavior |
|---|---|
| `/s` or none | Run full screen |
| `/p <hwnd>` | Render a live preview as a child of the given window (the small monitor in Screen Saver Settings). Exit when parent closes |
| `/c` or `/c:<hwnd>` | Show an About dialog: name, version, content source in use, log path |
Arguments are case insensitive, accept `-` or `/`, and `/p:123` or `/p 123` forms.

### 3.3 Monitors
* `replicate` (default): one window per monitor, each showing the full playlist in sync.
* `span`: one window covering the virtual desktop bounding box.
* `primaryOnly`: content on primary, other monitors black.
* Windows placed with `SetWindowPos` using `EnumDisplayMonitors` rects. Process is Per Monitor V2 DPI
  aware via manifest so all coordinates are physical pixels. Test 100%/125%/150% and mixed DPI.
* Sync in replicate mode: a single playlist clock drives all windows. Video: one decoder per window is
  acceptable in v1 if drift stays < 1 frame per minute; otherwise one decoder with the texture shared
  across swap chains (preferred).

### 3.4 Exit
Exit on: any key, any mouse button, mouse movement beyond `exit.mouseMoveThresholdPx` measured with
`GetCursorPos` on a timer (works on all monitors), after `exit.graceMs`. Also exit on
`WM_ACTIVATEAPP false` only when not in preview mode. Never exit from synthetic jitter during startup.

### 3.5 Content sources (search order, first hit wins)
1. Sidecar folder: `<scr folder>\<scr basename>.content\config.json`
2. Machine content: `%ProgramData%\<vendor>\Screensaver\<name>\config.json` where vendor/name come
   from a small resource string table compiled into the stub (`Contoso` / `Default`), overridable by
   sidecar `stub.json` next to the .scr
3. Embedded payload (overlay, see 3.6)
If none is found show a black screen with a small centered message "No content" and log why.

### 3.6 Embedded payload format (Output A)
```
[ PE image of stub ][ payload: ZIP, STORE method only ][ trailer 32 bytes ]
trailer = magic "VSSPAYLD" (8 bytes ASCII)
        + version uint32 LE (=1)
        + reserved uint32 (=0)
        + payloadOffset uint64 LE (absolute file offset of ZIP start)
        + payloadLength uint64 LE
```
* Stub reads its own path via `GetModuleFileNameW`, reads last 32 bytes, validates magic and bounds.
* ZIP contains `config.json` and `media/...`. Store method so entries can be read by offset without
  inflating. Extract to cache `%LOCALAPPDATA%\VideoScreensaver\cache\<sha256 of trailer+central dir>\`
  only on first run or when missing/size mismatch. Write to temp name then rename (atomic). Delete
  other cache folders older than 30 days.
* If a code signature exists on the final file the WIN_CERTIFICATE table sits after the overlay.
  Therefore the trailer search must handle: trailer at EOF (unsigned) OR trailer immediately before the
  certificate table (signed after assembly). Read `IMAGE_DIRECTORY_ENTRY_SECURITY` to find it.

### 3.7 config.json (schema v1, shared by all components)
```json
{
  "schema": 1,
  "name": "Default",
  "vendor": "Contoso",
  "version": "1.0.0",
  "monitors": "replicate",
  "shuffle": false,
  "background": "#000000",
  "transition": { "type": "fade", "durationMs": 800 },
  "audio": { "enabled": false, "volume": 0.5, "primaryOnly": true },
  "exit": { "mouseMoveThresholdPx": 10, "graceMs": 750 },
  "defaults": { "imageDurationSec": 8, "fit": "cover" },
  "items": [
    { "type": "image", "file": "media/001.jpg", "durationSec": 8, "fit": "cover",
      "zoom": 1.0, "offsetX": 0.0, "offsetY": 0.0, "kenBurns": false },
    { "type": "video", "file": "media/intro.mp4", "fit": "cover",
      "zoom": 1.0, "offsetX": 0.0, "offsetY": 0.0, "repeat": 1, "muted": true }
  ]
}
```
* fit: `cover` (fill, crop), `contain` (letterbox), `stretch`.
* zoom >= 1.0 scales around center. offsetX/offsetY are fractions of the output width/height, applied
  after zoom (same math as the preview, see 5.3). This fixes off-center source content.
* Single video playlist loops seamlessly (seek to 0 on end without a black frame: preroll or keep last
  frame until first frame of next loop is ready).
* JSON Schema file lives at `web/src/core/config.schema.json`; the stub validates required fields and
  logs + skips invalid items rather than failing.

### 3.8 Logging and robustness
* Log to `%LOCALAPPDATA%\VideoScreensaver\player.log`, rotate at 1 MB, include stub version, content
  source, monitor layout with DPI, decoder errors (HRESULT + text).
* Missing media file: skip item. Codec missing: skip item, log the subtype GUID.
* No admin rights required. No network access. No registry writes.
* Version resource: CompanyName, ProductName "Video Screensaver", FileVersion from git tag.

## 4. Web app (/web)

### 4.1 Tech
Vite, React, TypeScript strict. Libraries allowed: fflate (zip, streaming), @noble/hashes (streaming
SHA-256 and HMAC), a drag and drop list lib (dnd-kit). No backend. Built as static files.
Bundle the stub binary as a static asset at `/stub/VideoSaverStub.scr` plus `/stub/stub.json`
(version, sha256, signed: true/false) produced by CI.

### 4.2 UI
1. Media: drag and drop or browse, multiple files, reorder by drag, per item thumbnail, type, size,
   resolution, duration. Remove, duplicate.
2. Per item settings: duration (images), fit, zoom, offset X/Y sliders (0.5% steps, arrow keys),
   Ken Burns toggle, repeat count (videos), mute.
3. Global settings: monitor mode, shuffle, transition, background color, audio, exit sensitivity.
4. Preview: canvas at selected screen shape (presets 16:9, 16:10, 21:9, 32:9, 4:3, custom WxH), center
   guides, safe area overlay, play whole playlist, scrub, single item. Preview math must equal stub math.
5. Output tab:
   * Standalone .scr: file name. Button "Download .scr".
   * Intune package: Vendor, Name, Version, Install scope options (see 6), screensaver timeout,
     password on resume, enforce via policy (yes/no). Buttons "Download .intunewin" and
     "Download package folder (.zip)" for people who prefer IntuneWinAppUtil.
   * After generating, show copyable: install command, uninstall command, detection rule, return codes,
     and the policy settings block (6.3). Also a "Save project" (.vssproj = zip of config + media) and
     "Open project".
6. Checks before output: total size, unsupported formats, very high bitrate (warn > 40 Mbps for 1080p),
   HEVC/AV1 detection from MP4 `stsd` box (warn: may need codec on endpoints), images larger than 8K
   (offer downscale). Offer in-browser conversion of images to JPG via canvas. Video transcoding is
   out of scope for v1; show the ffmpeg command for H.264 normalization instead.

### 4.3 Large files
* Never hold the full output twice in memory. Use streaming: read File/Blob slices, stream zip
  (fflate), stream encryption (4.5), write with File System Access API `showSaveFilePicker` when
  available (Chromium), otherwise build a Blob. Target: 2 GB total media in Chromium.
* Do the heavy work in a Web Worker. Show progress and allow cancel.

### 4.4 Output A writer
`core/payload.ts`: fetch stub bytes, then stream: stub, ZIP (store), trailer per 3.6.
Verify after write by re-reading the trailer (unit test with a fake stub).

### 4.5 Output B writer: .intunewin
Format (community documented, reverse engineered; verify against open source implementations such as
SvRooij.ContentPrep (C#) and maxihafer/content-prep, and by round trip tests):
```
outer.intunewin (ZIP)
  IntuneWinPackage/Contents/IntunePackage.intunewin   (encrypted inner zip)
  IntuneWinPackage/Metadata/Detection.xml
```
Inner: ZIP of the package source folder (deflate). Encryption:
* Random 32 byte EncryptionKey, 32 byte MacKey, 16 byte IV.
* AES-256-CBC, PKCS7, over the inner zip.
* Encrypted file layout: `[HMAC 32 bytes][IV 16 bytes][ciphertext]`. HMAC-SHA256 with MacKey computed
  over IV + ciphertext, then written at offset 0.
* Detection.xml `ApplicationInfo` with: Name, UnencryptedContentSize (inner zip size), FileName
  (`IntunePackage.intunewin`), SetupFile (`Install.ps1`), EncryptionInfo { EncryptionKey, MacKey,
  InitializationVector, Mac, ProfileIdentifier `ProfileVersion1`, FileDigest (base64 SHA-256 of the
  unencrypted inner zip), FileDigestAlgorithm `SHA256` }, ToolVersion matching current
  IntuneWinAppUtil. Compare element order and namespaces with a real IntuneWinAppUtil output.
* Streaming AES-CBC with WebCrypto: encrypt 16 byte aligned chunks; WebCrypto appends a padding block
  to every call, so drop the last 16 bytes of each non final chunk output and use the last real
  ciphertext block as the next IV. Only the final call keeps PKCS7 padding. Unit test against a one
  shot encryption of the same data.
* HMAC and SHA-256 streamed with @noble/hashes.

### 4.6 Generated scripts (templates in core/scripts)
Install.ps1 (runs as SYSTEM):
* Relaunch itself in 64 bit PowerShell if `[Environment]::Is64BitProcess` is false (IME may start a
  32 bit host; this avoids WOW6432Node and System32 redirection).
* Copy `VideoSaverStub.scr` to `%ProgramData%\<Vendor>\Screensaver\<Name>\<Name>.scr` and
  `content\*` to `%ProgramData%\<Vendor>\Screensaver\<Name>\` (config.json + media) so search order
  rule 2 finds it. Grant Users read.
* Write `HKLM\SOFTWARE\<Vendor>\VideoScreensaver\<Name>` values: Version, Path.
* Optional (UI option, default off): set for existing user profiles and Default user hive
  (SCRNSAVE.EXE, ScreenSaveActive, ScreenSaveTimeOut, ScreenSaverIsSecure) for tenants not using policy.
* Log to `%ProgramData%\Microsoft\IntuneManagementExtension\Logs\VideoScreensaver-<Name>.log`.
* Exit codes: 0 success, 1603 failure.
Uninstall.ps1: remove the folder and registry key; if it set user values, revert them.
Detection rule (show in UI): Registry `HKLM\SOFTWARE\<Vendor>\VideoScreensaver\<Name>` value
`Version` String equals `<version>` (64 bit). Alternative: file exists check on the .scr.
Install command: `%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Install.ps1`
(also works from a 64 bit host because Install.ps1 self-relaunches; document both).

### 4.7 Policy guidance shown in the UI (Intune Settings Catalog, user scope)
Administrative Templates > Control Panel > Personalization:
* Enable screen saver: Enabled
* Force specific screen saver: `C:\ProgramData\<Vendor>\Screensaver\<Name>\<Name>.scr`
* Screen saver timeout: seconds from UI
* Password protect the screen saver: from UI
Note: assign the app to devices and the policy to users (or devices with user scope settings),
and note that the policy path must exist before the policy applies (assign the app as a dependency
or use a required install).

## 5. Desktop app (/desktop)
* Tauri v2, loads the built /web. Same features plus:
  * Native save dialog and direct file streaming (no browser limits).
  * Code signing of Output A and of the generated .scr inside Output B (only if the user chooses a
    different stub than the CI signed one): list CurrentUser\My and LocalMachine\My certs with Code
    Signing EKU and private key; sign with PowerShell `Set-AuthenticodeSignature` SHA256 + RFC3161
    timestamp, or signtool if present. Show the result status.
  * "Test" (run .scr /s) and "Set as my screensaver" (`rundll32 desk.cpl,InstallScreenSaver <path>`).
* Ship both: portable single EXE and NSIS installer. WebView2 install mode: downloadBootstrapper.

### 5.3 Shared preview math (must be identical in TS and C++)
For output size W x H and item natural size w x h:
1. fit -> base rect (cover: scale = max(W/w, H/h); contain: min; stretch: independent scales), centered.
2. scale base rect around output center by zoom.
3. translate by (offsetX * W, offsetY * H).
Add a golden test: a JSON list of cases with expected rects, executed by both the TS unit tests and a
C++ test executable.

## 6. Repository and CI (/.github/workflows)
* `ci.yml` on push/PR:
  * windows-latest: build player, run C++ tests (preview math, payload reader, trailer with and
    without certificate table), build web, run Node tests, run cross tests:
    - Generate Output A with the TS writer, run stub in a headless self test mode
      (`/selftest <out.json>`: loads content, validates, writes summary, exits) and compare.
    - Generate .intunewin with the TS writer, decrypt with an independent PowerShell decoder in
      /tests (AES + HMAC verify + digest verify), compare extracted files byte for byte.
* `pages.yml` on push to main: build web with the CI stub copied into `web/public/stub`, deploy to
  GitHub Pages, include `CNAME` = WEB_DOMAIN.
* `release.yml` on tag `v*`: build and (if secrets exist) sign the stub; build web; build Tauri
  (tauri-apps/tauri-action) and sign; create GitHub Release with: portable EXE, setup EXE,
  `VideoSaverStub.scr`, `SHA256SUMS.txt`, web zip.
* Signing steps run only when secrets exist (Azure Trusted Signing or PFX). Never print secrets.
* Dependabot for npm, cargo, github-actions.

## 7. Docs
* README.md: what it does, screenshots, online link, download link, privacy statement (client side
  only), quick start, Intune guide link, known limitations.
* docs/INTUNE-GUIDE.md: Win32 app creation fields filled with generated values, policy steps,
  troubleshooting (IME logs, player.log, common codec issues).
* docs/MANUAL-TESTS.md: what CI cannot verify (real Intune upload and install, multi monitor at mixed
  DPI, Defender/SmartScreen behavior, Windows 10 22H2 VM).
* docs/DECISIONS.md: short ADR style notes for each non obvious choice.

## 8. Acceptance criteria
1. One image, 20 images, one 1080p H.264 video, and a mixed playlist each produce a working .scr.
2. Replicate mode shows one full copy per monitor at 100/125/150% and mixed DPI; no spanning.
3. Offsets set in the preview match the stub output within 1 px at 1920x1080 (golden test).
4. Generated .intunewin uploads to Intune, installs as SYSTEM, detection passes, uninstall cleans up.
   (Manual test, documented.)
5. The independent decoder test passes in CI for the .intunewin writer.
6. Online version works fully offline after load (no network calls besides loading the site).
7. Stub < 1 MB, starts to first frame < 1.5 s on a mid range laptop with 1080p content.
8. GitHub Release contains all assets, Pages site live on WEB_DOMAIN with HTTPS.
