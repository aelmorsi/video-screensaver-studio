# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org). (Applies once the project is approved, until then
release binaries are unsigned.)

## What is signed
Only `VideoSaverStub.scr`, the native screensaver player built from `/player` in this repository.
The web app embeds a user's media into a copy of the signed player inside the Authenticode
certificate table, which keeps the signature valid (docs/DECISIONS.md D9). The signature therefore
vouches for the player code. It does not vouch for the photos or videos a user puts into their own
screensaver.

## How releases are built
- Every signed binary is built by GitHub Actions (`.github/workflows/release.yml`) from a tagged
  commit of this public repository. No binaries built on a personal machine are signed.
- The build uses MSVC with /guard:cf and a static runtime, and runs the unit tests and the player
  self test before packaging.
- Signing requests are approved manually by the maintainer for each release.

## Team and roles
- Committer, reviewer and approver: Abdalla Elmorsi ([@aelmorsi](https://github.com/aelmorsi)).
  Multi-factor authentication is enabled for GitHub and SignPath.

## Privacy
The player and the web app do not send any data anywhere: no telemetry, no analytics, no update
checks, no network calls. The web app processes media locally in the browser and uploads nothing.
The only network access is the optional Publish script, which talks to Microsoft Graph with the
administrator's own sign-in to create the app in their Intune tenant.

## Reporting
Report a suspected misuse of the signature or a security issue through a GitHub issue in this
repository.
