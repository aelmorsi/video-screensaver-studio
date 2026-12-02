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
