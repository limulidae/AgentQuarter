#!/bin/sh
# Regenerate and sign the Agent Quarter apt repository metadata.
#
#   packaging/debian/apt-repo.sh <repo-dir>
#
# <repo-dir> holds pool/main/a/agent-quarter/*.deb (the apt-repo
# branch checkout). This writes:
#   dists/stable/main/binary-amd64/Packages{,.gz}
#   dists/stable/Release, InRelease (clearsigned), Release.gpg
#
# Signing uses the dedicated archive key. In CI the private half
# arrives as the APT_GPG_PRIVATE_KEY Actions secret and is
# imported into a throwaway GNUPGHOME by the workflow; the public
# half is site/agent-quarter-archive-keyring.gpg. Never commit a
# private key — this script only ever reads it from gpg's keyring.
set -eu

repo="${1:?usage: apt-repo.sh <repo-dir>}"
cd "$repo"
pool="pool/main/a/agent-quarter"
mkdir -p "$pool" dists/stable/main/binary-amd64

# Keep the newest 5 versions in the pool so `apt install
# agent-quarter=<older>` keeps working for a while without the
# branch growing forever.
ls "$pool"/*.deb 2>/dev/null | sort -V | head -n -5 | while read -r old; do
  echo "Pruning old pool package: $old"
  rm -f "$old"
done

packages="dists/stable/main/binary-amd64/Packages"
: > "$packages"
for deb in "$pool"/*.deb; do
  [ -e "$deb" ] || continue
  dpkg-deb -f "$deb" >> "$packages"
  echo "Filename: $deb" >> "$packages"
  echo "Size: $(stat -c %s "$deb")" >> "$packages"
  echo "MD5sum: $(md5sum "$deb" | cut -d' ' -f1)" >> "$packages"
  echo "SHA1: $(sha1sum "$deb" | cut -d' ' -f1)" >> "$packages"
  echo "SHA256: $(sha256sum "$deb" | cut -d' ' -f1)" >> "$packages"
  echo "" >> "$packages"
done
gzip -9 -c "$packages" > "$packages.gz"

release="dists/stable/Release"
{
  echo "Origin: Agent Quarter"
  echo "Label: Agent Quarter"
  echo "Suite: stable"
  echo "Codename: stable"
  echo "Architectures: amd64"
  echo "Components: main"
  echo "Description: Agent Quarter — your AI company office, self-hosted"
  echo "Date: $(date -u '+%a, %d %b %Y %H:%M:%S UTC')"
  for algo in MD5Sum SHA1 SHA256; do
    echo "$algo:"
    case "$algo" in
      MD5Sum) cmd=md5sum ;;
      SHA1) cmd=sha1sum ;;
      SHA256) cmd=sha256sum ;;
    esac
    for f in main/binary-amd64/Packages main/binary-amd64/Packages.gz; do
      echo " $($cmd "dists/stable/$f" | cut -d' ' -f1) $(stat -c %s "dists/stable/$f") $f"
    done
  done
} > "$release"

# Sign. --batch --yes so CI never prompts; the key has no
# passphrase because it lives only in the Actions secret store.
gpg --batch --yes --pinentry-mode loopback \
  --clearsign -o dists/stable/InRelease "$release"
gpg --batch --yes --pinentry-mode loopback \
  --detach-sign --armor -o dists/stable/Release.gpg "$release"

echo "apt repo regenerated and signed in $repo"
grep -c '^Package:' "$packages" | xargs echo "Packages entries:"
