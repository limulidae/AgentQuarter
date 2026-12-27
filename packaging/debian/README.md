# Debian/Ubuntu apt repository

Agent Quarter ships its own signed apt repository (the Docker /
VS Code model), served from GitHub Pages:

- Repository: `https://limulidae.github.io/agent-quarter/apt`
  (`stable main`, amd64 only for now)
- Public key: `site/agent-quarter-archive-keyring.gpg`
  (fingerprint `F871 85CD FDAA 370D 8C8D 1A64 BF7B F426 5AAB 7F90`)
- Pool + metadata live on the `apt-repo` branch
  (`pool/main/a/agent-quarter/*.deb`, `dists/stable/...`), so
  binaries never bloat `main`. The homepage deploy and the
  release workflow both copy that branch into `site/apt/`.

## How a release publishes

Tagging `vX.Y.Z` runs `.github/workflows/release.yml`: the Linux
job builds the tar.gz and the `.deb` (`scripts/package-deb.mjs`,
same payload, `/opt/agent-quarter`), verifies the `.deb` through
a throwaway signed apt repository on the runner, and attaches
both to the GitHub Release. The `apt` job then adds the `.deb`
to the `apt-repo` branch, regenerates and signs the metadata
(`packaging/debian/apt-repo.sh`), deploys Pages, and verifies
the live repository by actually `apt install`-ing from it.

## Signing key

Dedicated ed25519 archive key, no passphrase. The private half
exists only as the `APT_GPG_PRIVATE_KEY` Actions secret; it is
never committed. To rotate: generate a new key, replace the
secret, replace `site/agent-quarter-archive-keyring.gpg`, and
re-run the release workflow (or `apt-repo.sh` on the branch) so
`InRelease` is re-signed; users re-download the keyring once.

## User install

```bash
curl -fsSL https://limulidae.github.io/agent-quarter/agent-quarter-archive-keyring.gpg | sudo tee /usr/share/keyrings/agent-quarter-archive-keyring.gpg >/dev/null
echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/agent-quarter-archive-keyring.gpg] https://limulidae.github.io/agent-quarter/apt stable main' | sudo tee /etc/apt/sources.list.d/agent-quarter.list
sudo apt update && sudo apt install agent-quarter
```
