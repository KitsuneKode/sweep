# AUR packaging

`sweep-cli-bin/` is the source of truth for the AUR package
[`sweep-cli-bin`](https://aur.archlinux.org/packages/sweep-cli-bin). It installs
the released Linux glibc standalone binaries (x86_64, aarch64) as `/usr/bin/sweep`,
checked against the release's SHA-256 sidecars. The names `sweep` and `sweep-bin`
were taken by other software, which is why the package conflicts with both.

Each AUR package is its own git repository on aur.archlinux.org, pushed over SSH
with a key registered on the maintainer's AUR account.

## Render for a release

```sh
bun run scripts/render-aur-winget-packaging.ts aur \
  --version 0.6.0 \
  --dist-dir dist-bin \
  --license-sha256-file dist-bin/LICENSE.sha256 \
  --pkgbuild-out packaging/aur/sweep-cli-bin/PKGBUILD \
  --srcinfo-out packaging/aur/sweep-cli-bin/.SRCINFO
```

`dist-bin/` must contain `sweep-linux-x64.sha256` and `sweep-linux-arm64.sha256`
from the GitHub release (plain executables, not the `.gz` archives).

## Verify download integrity and build provenance

After installing from the AUR, you can still verify the upstream GitHub asset
against release checksums and GitHub build provenance (substitute `vX.Y.Z`):

```sh
gh attestation verify sweep-linux-x64 -R KitsuneKode/sweep \
  --signer-workflow KitsuneKode/sweep/.github/workflows/cli-binaries.yml \
  --source-ref refs/tags/vX.Y.Z
```

## One-time owner setup

1. Create an account at <https://aur.archlinux.org/register>.
2. Generate an Ed25519 key used only for the AUR.
3. Register the public key under **My Account → SSH Public Key** on the AUR.
4. Add the private key as the repository environment secret `AUR_SSH_KEY` on the
   `release-downstream` environment (Settings → Environments → release-downstream).
5. First publish: clone `ssh://aur@aur.archlinux.org/sweep-cli-bin.git`, copy
   rendered `PKGBUILD` and `.SRCINFO`, commit, and push (creates the package).

Stable releases only: preview/rc tags do not update the AUR.
