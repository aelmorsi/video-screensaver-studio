# Prompts for the Claude Code session

Paste one phase at a time. Review the summary at the end of each phase before continuing.
Each phase ends with a commit. Push starts in Phase 1 (repo creation).

---

## Phase 0: Plan (no code)

```
Read CLAUDE.md and docs/SPEC.md fully. Then:
1. List any ambiguity, contradiction or risk you see in the spec, with your proposed resolution.
2. Confirm the toolchain on this PC: git, gh (auth status and scopes), node, npm, rustc/cargo,
   cmake, MSVC (vswhere). Report versions and anything missing with the exact install command.
3. Produce a phased implementation plan matching PROMPTS.md phases, with the tests you will write
   in each phase.
Do not write code yet.
```

## Phase 1: Repository skeleton + GitHub

```
Create the repository skeleton per CLAUDE.md layout: README stub, LICENSE (MIT, owner name from
git config), .gitignore (node, rust, cmake, VS), .editorconfig, docs/ files with headings, empty
workflows. Initialize git, first commit.
Create the GitHub repo with gh using the project variables in CLAUDE.md
(gh repo create GITHUB_OWNER/REPO_NAME --<visibility> --source . --push).
Enable GitHub Pages with source = GitHub Actions (gh api). Add Dependabot config.
Report the repo URL.
```

## Phase 2: Shared core (TypeScript) + tests

```
Implement web/src/core per SPEC sections 3.6, 3.7, 4.4, 4.5, 4.6, 5.3:
- config.schema.json + TypeScript types + validator
- preview math (fit/zoom/offset) + golden cases file tests/golden/preview-math.json
- payload writer (Output A) with trailer, streaming
- intunewin writer with streaming AES-CBC chaining, HMAC, SHA-256, Detection.xml
- Install.ps1 / Uninstall.ps1 templates and the detection/command text generators
Before writing the intunewin code, fetch and read the source of SvRooij.ContentPrep and
maxihafer/content-prep from GitHub and list the exact byte layout and XML they produce. Note any
difference from the SPEC and resolve it in docs/DECISIONS.md.
Write tests: chunked AES equals one shot AES, HMAC/digest correctness, payload round trip,
golden math. Add tests/Decode-IntuneWin.ps1 (independent decoder) and a Node script that creates a
sample .intunewin for it. Run everything and show results.
```

## Phase 3: Native player stub

```
Implement /player per SPEC section 3 (C++20, CMake, MSVC, /MT, PMv2 manifest, version resource).
Order: argument parsing + windows per monitor + exit logic -> content source search + payload
reader (unsigned and signed layouts) + cache -> D3D11/D2D renderer with images and fade ->
IMFMediaEngine video -> preview mode /p -> About dialog /c -> /selftest mode -> logging.
Add a C++ test executable for preview math (reads the same golden JSON) and payload reader.
Build Release x64, report the binary size, run the tests. Then build a sample .scr with the TS
payload writer from Phase 2 using 3 images + 1 video in tests/fixtures (generate fixtures
programmatically, do not commit large files), run it with /selftest and show the output.
Tell me exactly what I should test manually on screen (multi monitor, DPI) and add it to
docs/MANUAL-TESTS.md.
```

## Phase 4: Web UI

```
Build the web app per SPEC section 4 (Vite + React + TS strict, Web Worker for packaging,
File System Access API with Blob fallback, progress and cancel). Preview must use the shared
preview math. Copy the Release stub from Phase 3 into web/public/stub with stub.json.
Make the UI clean and compact, light/dark aware. Add the pre-output checks (4.2 item 6), including
MP4 codec sniffing from the stsd box. Run unit tests, run the dev server and describe how to test.
Then generate both outputs from the UI path in an automated test (Playwright, Chromium) and verify:
the .scr trailer, and the .intunewin through tests/Decode-IntuneWin.ps1.
```

## Phase 5: CI/CD + Pages

```
Implement ci.yml, pages.yml, release.yml per SPEC section 6. Signing steps conditional on secrets.
pages.yml must build the stub first and copy it into web/public/stub, add CNAME = WEB_DOMAIN.
Push, watch the runs with gh run watch, fix failures until green. Report the Pages URL and tell me
the DNS record to add.
```

## Phase 6: Desktop app (Tauri)

```
Implement /desktop per SPEC section 5 using Tauri v2 around the built web app. Add native commands:
save stream to path, list code signing certificates, sign file (Set-AuthenticodeSignature with
timestamp, report status), test screensaver, set as my screensaver. Detect desktop vs browser in the
UI and enable the extra features only in desktop. Build the portable EXE and NSIS installer locally,
then wire tauri-action into release.yml. Run the app and list what I should click to verify.
```

## Phase 7: Docs + first release

```
Write README.md (with a screenshot captured from the running app), docs/INTUNE-GUIDE.md,
docs/MANUAL-TESTS.md final, docs/DECISIONS.md final. Bump version to 1.0.0, tag v1.0.0, push the
tag, watch release.yml, and report the release URL with the asset list and SHA256 sums.
List anything from SPEC section 8 that is not verified yet and why.
```

---

## Useful follow ups

* "Run the full acceptance checklist in SPEC section 8 and report pass / fail / not verifiable here."
* "Generate an .intunewin with IntuneWinAppUtil.exe from the same folder and diff Detection.xml
  structure against ours."
* "Add direct upload to Intune via Microsoft Graph (MSAL in browser, DeviceManagementApps.ReadWrite.All,
  win32LobApp + contentVersions + Azure Storage block upload + commit). Put it behind a feature flag
  and document the app registration steps." (phase 2 feature, optional)
