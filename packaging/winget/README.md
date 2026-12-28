# Publishing Agent Quarter on winget

Once published, Windows users install with:

```powershell
winget install Limulidae.AgentQuarter
```

> **Status (2026-12-28):** the first submission,
> [microsoft/winget-pkgs#518610](https://github.com/microsoft/winget-pkgs/pull/518610),
> passed validation and is waiting for a moderator to merge it.
> Until it merges, `winget install Limulidae.AgentQuarter` does
> **not** work and must not be advertised in the README or on the
> homepage. The 0.4.1 manifests in this folder are prepared ahead
> of time; submit them only after #518610 merges (as an update PR,
> or with `wingetcreate update` as described below). Do not open a
> second "new package" PR while the first is pending.

## How a version gets submitted

1. Release the version as usual (tag `vX.Y.Z`; the release workflow
   builds and smoke-tests the four packages, including
   `Agent Quarter.exe` and `install.ps1` on a Windows runner).
2. Generate the manifests from the published Windows zip:

   ```bash
   node scripts/winget-manifests.mjs --version X.Y.Z --zip AgentQuarter-X.Y.Z-win-x64.zip
   ```

   This writes `packaging/winget/X.Y.Z/Limulidae.AgentQuarter*.yaml`
   with the release URL and the zip's SHA256 filled in.

3. Copy those three files into a fork of
   [microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs)
   at `manifests/l/Limulidae/AgentQuarter/X.Y.Z/` and open a pull
   request titled `New package: Limulidae.AgentQuarter version X.Y.Z`
   (later versions: `Update package: ...`). Microsoft's pipeline
   validates the schema, downloads the zip, scans it, and installs
   it unattended in a clean VM; a moderator then approves and it
   merges. Never re-upload or replace the release zip afterwards —
   the hash in the manifest must keep matching.
4. On a Windows machine, before submitting, ideally also run
   `winget validate --manifest <folder>` and
   `winget install --manifest <folder>` and launch the office from
   the installed entry. Only tick those boxes in the PR template if
   they were actually done.

Notes:

- The zip is a portable package: `InstallerType: zip` +
  `NestedInstallerType: portable`, pointing at
  `Agent Quarter\Agent Quarter.exe`, with
  `ArchiveBinariesDependOnPath: true` because the exe runs beside
  its `runtime/` and `app/` folders. No `PortableCommandAlias`:
  an alias that differs from the exe filename inside a subfolder
  hits a known winget client bug, so users launch "Agent Quarter"
  from the Start menu / Apps list.
- The exe is not code-signed yet. Portable zips do not require a
  signature, but SmartScreen/Defender heuristics can flag unsigned
  binaries; a blocking detection has to be cleared with Microsoft
  rather than waived by a moderator.
- The first submission needs a fork of winget-pkgs under the
  publisher account and may require signing Microsoft's CLA once.

## Why future bumps are not fully automatic

A workflow in this repository cannot open the winget-pkgs pull
request by itself: the built-in `GITHUB_TOKEN` is scoped to this
repository only, and the tools that submit cross-fork PRs
(wingetcreate, Komac, winget-releaser) need a classic personal
access token with `public_repo` stored as an Actions secret.
Until that secret exists, each release's manifests are generated
here (step 2) and submitted with one local command using normal
GitHub sign-in, e.g. after the first version is published:

```powershell
wingetcreate update Limulidae.AgentQuarter --version X.Y.Z --urls <windows-zip-url> --submit
```
