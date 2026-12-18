# winget packaging

Templates under this directory target the
[microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs) manifest schema
1.9.0 for package identifier **`KitsuneKode.sweep`**.

Windows standalone releases ship `sweep-win-x64.exe` as an unsigned portable
binary. Manifests use **portable** installers for x64. An optional arm64 block is
rendered when `sweep-win-arm64.exe.sha256` exists in `dist-bin/` (not shipped yet).

Portable zip layouts (`NestedInstallerType: portable` inside a `.zip`) are
supported by the renderer when `sweep-win-*-portable.zip.sha256` sidecars appear
on a future release; until then CI fills the portable `.exe` URLs above.

## Render for a release

```sh
bun run scripts/render-aur-winget-packaging.ts winget \
  --version 0.6.0 \
  --dist-dir dist-bin \
  --template-dir packaging/winget \
  --out-dir /tmp/winget-sweep/0.6.0
```

Validate locally (with [winget CLI](https://github.com/microsoft/winget-cli)):

```sh
winget validate --manifest /tmp/winget-sweep/0.6.0
```

## CI and moderation

`release-downstream.yml` renders manifests and opens a **draft** PR against
`microsoft/winget-pkgs` from an owner fork when `WINGET_GITHUB_TOKEN` is set.
Ingestion and `winget install KitsuneKode.sweep` availability depend on
Microsoft's moderation queue—not on merging sweep alone.

Verify the GitHub release binary and attestation:

```powershell
gh attestation verify sweep-win-x64.exe -R KitsuneKode/sweep `
  --signer-workflow KitsuneKode/sweep/.github/workflows/cli-binaries.yml `
  --source-ref refs/tags/vX.Y.Z
```

Stable releases only: preview/rc tags do not open winget manifest updates.
