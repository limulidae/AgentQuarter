import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Debian/Ubuntu apt install (2026-12-27): our own signed apt
// repository on GitHub Pages, .deb built from the same payload
// as the Linux tar.gz. These pin the wiring so a future edit
// cannot silently drop the signature, the signed-by keyring,
// or the real-apt verification in CI.

const root = process.cwd();
const read = (f: string) => readFileSync(join(root, f), 'utf8');

test('deb package installs to /opt with command, desktop entry, opt-in unit', () => {
  const script = read('scripts/package-deb.mjs');
  assert.match(script, /opt.*agent-quarter/);
  assert.match(script, /usr.*bin.*agent-quarter/);
  assert.match(script, /agent-quarter\.desktop/);
  assert.match(script, /systemd.*user.*agent-quarter\.service/);
  assert.match(script, /Architecture: amd64/);
  assert.match(script, /dpkg-deb/);
  // No maintainer scripts: install must not auto-start anything
  // or touch company data in ~/.local/share/agent-quarter.
  assert.ok(!/postinst|preinst|postrm/.test(script));
  assert.match(script, /\.local\/share\/agent-quarter/);
});

test('apt repository metadata is generated and signed, never trusted=yes', () => {
  const script = read('packaging/debian/apt-repo.sh');
  assert.match(script, /pool\/main\/a\/agent-quarter/);
  assert.match(script, /binary-amd64\/Packages/);
  assert.match(script, /--clearsign.*InRelease/);
  assert.match(script, /--detach-sign.*Release\.gpg/);
  assert.ok(!/trusted=yes/.test(script));
  // Public key is served from the homepage; private key is not
  // in the repo at all.
  assert.ok(existsSync(join(root, 'site/agent-quarter-archive-keyring.gpg')));
  assert.ok(!/PRIVATE KEY/.test(script));
});

test('release workflow builds, apt-verifies, publishes and re-signs', () => {
  const release = read('.github/workflows/release.yml');
  assert.match(release, /package-deb\.mjs/);
  assert.match(release, /apt-get install -y agent-quarter/);
  assert.match(release, /signed-by=/);
  assert.match(release, /secrets\.APT_GPG_PRIVATE_KEY/);
  assert.match(release, /ref: apt-repo/);
  assert.match(release, /limulidae\.github\.io\/agent-quarter\/apt/);
  // Homepage deploys must keep /apt/ alive.
  const pages = read('.github/workflows/pages.yml');
  assert.match(pages, /ref: apt-repo/);
  assert.match(pages, /site\/apt/);
});

test('homepage and READMEs document the signed apt install', () => {
  for (const file of ['site/index.html', 'README.md', 'README.zh-TW.md']) {
    const text = read(file);
    assert.match(text, /agent-quarter-archive-keyring\.gpg/, file);
    assert.match(text, /signed-by=\/usr\/share\/keyrings\/agent-quarter-archive-keyring\.gpg/, file);
    assert.match(text, /apt install agent-quarter/, file);
    assert.ok(!/trusted=yes/.test(text), file);
  }
});
