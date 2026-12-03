# Screensaver Maker (Video Screensaver Studio)

Build Windows screensavers (.scr) from photos and videos, and package them for Microsoft Intune.
All processing happens on your machine: the online version runs entirely in the browser and
uploads nothing.

- Online version: https://www.abdallaelmorsi.net/tools/video-screensaver/
- Downloads: [GitHub Releases](https://github.com/aelmorsi/video-screensaver-studio/releases)
- Specification: [docs/SPEC.md](docs/SPEC.md), design decisions: [docs/DECISIONS.md](docs/DECISIONS.md)

## What it produces
- `<Name>.scr`: one self-contained file. The native player (`/player`, C++ with D3D11 and Media
  Foundation) with your media and settings embedded. Right click > Install, or copy to System32.
- `<Name>.intunewin`: Win32 app package with `install.cmd` (copies the .scr to System32).
  Uninstall and detection values are shown in the app.
- `Publish-<Name>.ps1`: creates the Win32 app in Intune through Microsoft Graph and uploads the
  package, so nothing has to be typed into the Intune wizard.

## Code signing
See [docs/CODE_SIGNING_POLICY.md](docs/CODE_SIGNING_POLICY.md). Free code signing provided by
SignPath.io, certificate by SignPath Foundation (pending approval).

## Privacy
No accounts, no telemetry, no analytics, no external CDNs. Media never leaves your device.

## License
MIT
