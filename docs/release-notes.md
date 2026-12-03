Screensaver Maker builds a Windows screensaver (.scr) from your photos and videos, in the browser,
and packages it for Microsoft Intune.

Assets
- VideoSaverStub.scr: the native player (C++, D3D11 + Media Foundation). The web app embeds your
  media and settings into a copy of it. Not signed yet: code signing through SignPath Foundation
  is pending approval.
- ScreensaverMaker-web-*.zip: the static web app, the same build that runs at
  https://www.abdallaelmorsi.net/tools/video-screensaver/
- SHA256SUMS.txt

Built by GitHub Actions from the tagged commit. See docs/CODE_SIGNING_POLICY.md.
