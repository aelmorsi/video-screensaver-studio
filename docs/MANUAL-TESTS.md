# MANUAL TESTS

## Open
- Upload a generated .intunewin to Intune, install as SYSTEM, detection, uninstall (SPEC 8.4).

## Player (Phase 3)
- Right-click the .scr > Test: full screen on every monitor, first frame within 1.5 s.
- Move the mouse slightly in the first second: must not exit. Move it more than 10 px later: exits.
- Any key or mouse button exits. Alt+Tab away exits.
- Screen Saver Settings small preview shows the playlist and closes with the dialog.
- Right-click > Configure (or /c) shows the About box with the content source and log path.
- Mixed DPI (100 % + 150 %): each monitor shows a full copy, no stretching across the seam.
- Single video playlist loops without a black frame.
- Check %LOCALAPPDATA%\VideoScreensaver\player.log after each run.

## Publish script (needs a tenant with Intune)
- Run Publish-<Name>.ps1 next to the .intunewin: app appears in Intune > Apps > Windows with the
  install, uninstall, detection and return codes filled in, content committed.
- -AssignToGroup and -Supersede create the assignment and the supersedence relationship.
- Install on an enrolled device: file appears in %SystemRoot%\System32, detection passes.

## Signed single-file .scr (D9)
- With the SignPath-signed stub: download a .scr, Properties > Digital Signatures shows the
  signer and "This digital signature is OK"; the screensaver runs.
- Same file on a machine with McAfee / Defender: no quarantine (reputation builds over time).
- Optional: with EnableCertPaddingCheck=1 set, confirm the signature is reported invalid and the
  sidecar layout still works.
