# Video Screensaver Studio

Builds Windows screensavers (.scr) from images, image sets and videos, and packages them for
Microsoft Intune (.intunewin). Ships as:
1. Online version (static web app, all processing in the browser, nothing uploaded)
2. Desktop version (portable EXE, same UI, adds local code signing)
3. Native screensaver player stub (C++), the only code that runs on endpoints

Full requirements: docs/SPEC.md. Read it before any work. Phased plan: PROMPTS.md.

## Project variables
- GITHUB_OWNER: aelmorsi
- REPO_NAME: video-screensaver-studio
- REPO_VISIBILITY: public
- WEB_URL: https://www.abdallaelmorsi.net/tools/video-screensaver/ (owner decision 2026-12-02: hosted on the main site, not GitHub Pages)
- VENDOR (default in UI): Contoso
- LICENSE: MIT

## Owner decisions (2026-12-02), these override docs/SPEC.md where they differ
- Online version is served from the main site under /tools/video-screensaver/. CI builds the web
  bundle as an artifact; deployment to the site is a pull by the operator, nothing pushes into the
  web server. No GitHub Pages, no CNAME.
- Code signing: SignPath Foundation (free OSS signing) through CI once the project is approved.
  Until then builds are unsigned and executables are distributed only via GitHub Releases, never
  from the blog domain.
- Output A keeps the stub signature intact: the "standalone" download is a ZIP with the untouched
  stub renamed to <Name>.scr plus a sidecar <Name>.content folder (search order rule 1). The
  appended-payload format (SPEC 3.6) stays supported in the player and as an advanced option, and is
  labelled as breaking the signature.

## Working rules
- The owner is a senior Microsoft infrastructure engineer. Skip basics, give root cause reasoning.
- Never claim something works without running it. Run builds and tests after each change.
  If something cannot be verified in this environment (for example an Intune upload), say so
  explicitly and add it to docs/MANUAL-TESTS.md.
- Do not build on unconfirmed assumptions. If a format detail (intunewin, Authenticode, MF behavior)
  is uncertain, verify against source code or a round trip test before relying on it.
- When blocked, list every workaround (even imperfect) before proposing to drop a feature.
- Prefer built in Windows APIs and small dependencies. No telemetry, no analytics, no external CDNs.
- Commit after each completed phase with a clear message. Push only when a phase builds and tests pass.
- Keep secrets out of the repo. Signing material only through GitHub secrets or the local cert store.
- Documentation style: concise, technical, no marketing tone.

## Layout
```
/player        C++ native screensaver stub (CMake, MSVC)
/web           Vite + React + TypeScript app (online version, also the desktop UI)
/web/src/core  Pure TS libraries: config schema, payload writer, intunewin writer, script templates
/desktop       Tauri v2 shell around /web (Rust), adds native save, signing
/tests         Cross implementation tests (PowerShell + Node)
/docs          SPEC.md, MANUAL-TESTS.md, INTUNE-GUIDE.md
/.github       Workflows: ci.yml, pages.yml, release.yml
```

## Commands (keep this section updated as the project evolves)
- Player: `cmake -S player -B build/player -A x64 && cmake --build build/player --config Release`
- Web dev: `cd web && npm ci && npm run dev`
- Web tests: `cd web && npm test` (type check: `npx tsc -p tsconfig.app.json --noEmit` and `-p tsconfig.test.json`)
- Cross test samples: `cd web && npx tsx ../tests/make-sample.mts [stub.scr|-] [--small]` -> tests/out/
- Decode on Windows: `tests\Decode-IntuneWin.ps1 -Path tests\out\sample.intunewin -OutDir tests\out\dec`
- Desktop: `cd desktop && npm run tauri build`
