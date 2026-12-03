# DECISIONS

## D1 Hosting on the main site (2026-12-02)
The online version is served from https://www.abdallaelmorsi.net/tools/video-screensaver/ instead
of GitHub Pages. CI produces the static bundle as an artifact, the site operator pulls it. Reason:
the owner wants the tool on the main site, and the web server must not accept pushes from outside.

## D2 Signing via SignPath Foundation (2026-12-02)
Free OSS code signing, publicly trusted, signing happens in CI from this public repo. Until
approval, artifacts are unsigned and only distributed through GitHub Releases.

## D3 Output A as signed stub + sidecar folder (2026-12-02)
Appending a payload after the PE image either invalidates an existing Authenticode signature or
requires signing on the user's machine. The default standalone output is therefore a ZIP holding
the untouched (CI signed) stub as <Name>.scr and a <Name>.content folder next to it, which the
player finds through search order rule 1 (SPEC 3.5). The appended payload format is still
implemented and offered as an advanced single-file option, labelled unsigned.

## D4 .intunewin layout (2026-12-02)
Checked against SvRooij.ContentPrep (Encryptor.cs, Packager.cs, ApplicationInfo.cs) and
maxihafer/content-prep (packager, application_info.go):
- Encrypted file: [HMAC-SHA256 32][IV 16][AES-256-CBC PKCS7 ciphertext]; HMAC key = MacKey, HMAC
  input = IV + ciphertext (ContentPrep seeks to offset 32 and hashes to EOF). Mac = that HMAC.
- FileDigest = SHA-256 of the unencrypted inner zip, UnencryptedContentSize = its length.
- Outer zip: IntuneWinPackage/Contents/IntunePackage.intunewin and IntuneWinPackage/Metadata/Detection.xml.
- Detection.xml element order: Name, UnencryptedContentSize, FileName, SetupFile, EncryptionInfo
  (EncryptionKey, MacKey, InitializationVector, Mac, ProfileIdentifier, FileDigest, FileDigestAlgorithm).
  The two references differ on root namespaces: ContentPrep clears them, content-prep writes
  xmlns:xsd/xmlns:xsi like XmlSerializer does. We write them (XmlSerializer default). ToolVersion 1.8.6.0.
- Difference from SPEC: none in the crypto layout.
- Streaming: the HMAC is needed at offset 0 but only known at the end, and the output is forward
  only (Blob or File System Access stream). We build the inner zip twice from the same inputs and
  mtime; pass 2 re-hashes and aborts if the bytes differ. Cost: 2x CPU, no extra memory.
- Verified 2026-12-02: tests/Decode-IntuneWin.ps1 on Windows Server 2025 (Windows PowerShell 5.1,
  .NET Framework crypto) decrypted a TS generated package: HMAC OK, digest OK, size OK, 6 of 6
  files byte identical.
- Compared 2026-12-02 with Microsoft IntuneWinAppUtil.exe 6.2509.50.0 (Authenticode valid, Microsoft
  Corporation) on the same source folder: same outer entries and order, same sizes (inner 80104,
  encrypted 80160, Detection.xml 845), same Detection.xml elements, order and xmlns:xsd/xsi. Microsoft's
  package decodes with tests/Decode-IntuneWin.ps1 (HMAC OK, digest OK, 6 files).
  Differences: ToolVersion (now 1.8.7.0, changed to match) and outer zip local headers: Microsoft writes
  version 10, flags 0x0 with sizes and CRC in the local header; we stream with data descriptors
  (version 20, flags 0x8). .NET ZipArchive reads both. Open issue #1: write sizes and CRC in the local
  headers (sizes are known after pass 1; CRC via crc32_combine of the MAC and the IV+ciphertext CRC) so
  readers that only parse local headers, possibly the Intune portal upload, see the same layout.

## D5 Single-file .scr is the default download (2026-12-03)
The owner tested the ZIP output and expected one .scr with everything inside. Until the stub is
signed through SignPath there is no signature to protect, so the web UI now offers the embedded
single-file .scr (SPEC 3.6) as the main button. The ZIP sidecar stays as "Folder version". Once a
signed stub ships, revisit: the single file then carries a broken signature unless re-signed.
Downloaded files always carry Mark of the Web; the UI explains SmartScreen "Run anyway" and Unblock.

## D6 Player rendering details (2026-12-03)
- D2D bitmaps drawn on a D2D device context per flip-model swap chain; one D3D11 device shared.
  Hardware device first, WARP fallback (VMs and RDP sessions without a GPU).
- One IMFMediaEngine (frame server mode) feeds a single BGRA texture that every window draws,
  so replicate mode is in sync by construction.
- Windows Server has no Media Foundation by default: install the Server-Media-Foundation
  feature there, otherwise videos are skipped and logged. Windows 10/11 have it.
- The .scr shell verb is `"%1" /S` and drops extra arguments, so /selftest must be started with
  CreateProcess (not ShellExecute). /S never overrides an explicit /p, /c or /selftest.

## D7 Intune package = install.cmd + single .scr, no PowerShell (2026-12-03, owner)
The owner's existing Intune app uses `%windir%\sysnative\cmd.exe /c install.cmd` (copy the .scr to
System32), uninstall `... /c del %SystemRoot%\System32\<name>.scr` and a "file exists" detection.
PowerShell scripts can be blocked by a machine execution policy set through GPO (MachinePolicy
scope wins over -ExecutionPolicy Bypass), so the package now follows the CMD method. The packaged
.scr is the self-contained single file, so no content folder, stub.json or ProgramData copy is
needed. Versioning: detection is file existence, so each version gets a new name (ScreenSaver-v2)
and supersedes the previous app. Verified on Windows Server 2025 from a 32-bit cmd via sysnative.

## D8 Publish-<Name>.ps1 instead of manual app creation (2026-12-03, owner chose option 1)
The tool generates a PowerShell script the admin runs once on their own workstation. It uses only
Microsoft.Graph.Authentication (Connect-MgGraph, delegated DeviceManagementApps.ReadWrite.All), then
beta Graph: create win32LobApp with all fields, contentVersions, files, Azure block upload (6 MiB,
SAS renewal after 7 min), commit with the Detection.xml encryption info, committedContentVersion,
optional supersedence (replace) and Required assignment. No app registration and no secrets.
-ValidateOnly reads and checks the package without signing in. -UseDeviceCode signs in without a
local browser (Server Core, remote sessions); -AccessToken takes a Graph token for unattended
automation; a first-run clean Windows PowerShell 5.1 is bootstrapped (NuGet provider) non
interactively.
Verified 2026-12-03 against the live lab tenant (1x Intune Plan 1 Device): the full REST sequence
(win32LobApp create, contentVersions, files, azureStorageUri, 6 MiB block upload + blocklist,
commit -> commitFileSuccess, committedContentVersion PATCH) is accepted; the app reaches
publishingState=published. The script itself runs on PowerShell 7 (reads the package, signs in with
a device code). On Windows PowerShell 5.1 Connect-MgGraph (Microsoft.Graph.Authentication 2.42.0)
throws an EventSource "writing to a listener" error, a known 5.1-only SDK bug; use PowerShell 7
(the generated script notes this). -ValidateOnly verified on both.

## D9 Signed player keeps its signature in the single-file .scr (2026-12-03)
Problem: an unsigned, never-seen .scr is quarantined by reputation engines (owner hit McAfee
`ti!<hash>` on a second PC). Code signing (SignPath Foundation) fixes the publisher side, but
appending the payload after a signed PE breaks the signature.
First attempt, rejected: payload as padding after the PKCS#7 inside WIN_CERTIFICATE (the old
Omaha tagging method). CI showed Windows build 26100 (Win 11 24H2 / Server 2025) reports
"malformed, see MS13-098" by default, with no EnableCertPaddingCheck value set.
Method: the certificate table is rebuilt with one extra X.509 v3 certificate appended to
SignedData.certificates (what Google's certificate_tag does now). It carries a private extension,
OID 2.25.16846558868267681965815987686476346049, whose OCTET STRING is [32-byte trailer][STORE zip].
The certificates SET is outside the signed attributes and certificates outside the signer chain are
not validated, so the Authenticode digest and signature are unchanged. DER is exact with minimal
lengths and nothing after it: the 8-byte alignment is zero bytes at the end of the carrier value,
so WIN_CERTIFICATE.dwLength = security directory Size = 8 + DER length. Those two fields and the PE
checksum are updated (none are in the digest). The player finds the trailer in the
first 256 KiB of the table (the trailer's offset must point right after itself).
Second finding (CI bisection, tests/sig-variants.mts): Windows 26100 also reports "malformed,
MS13-098" when the carrier holds readable ZIP structures (local headers and central directory with
names). Zeros, random bytes, a bare "PK\x03\x04", "MZ" and DER-like bytes of any size up to 1 MB
pass. So the signed layout uses trailer version 2: the zip bytes are XORed with the position mask
(i*167+0x5A) & 0xFF (i = offset within the zip). FileReader in the player undoes it for every read
in the payload range. This hides the structure from that check; it is not encryption. Unsigned
stubs keep version 1 (plain zip after the stub).
Third finding (CI, random carrier values): Windows caps the certificate table at 64 MiB. 63 MiB
Valid, 65 MiB "malformed", 127 MiB and above HashMismatch. The writer keeps a signed layout only up
to a 63 MiB table (about 62 MB of media, SIGNED_MEDIA_LIMIT). Above that it removes the
certificate table and writes the plain version 1 layout, so the file is cleanly unsigned rather
than carrying a broken signature, and the app warns before export.
Verified: vitest on a structurally valid PKCS#7 (digest-covered bytes identical, exact DER),
osslsigncode 2.8 verify ok with identical digest, OpenSSL lists the carrier as a valid v3
certificate, player_tests read the payload. CI signs the stub with a throwaway certificate trusted
on the runner and requires Get-AuthenticodeSignature = Valid for a small and a 300 MB sample, and a
passing /selftest on the signed sample.
