import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Homebrew install (2026-12-27): this repo is its own tap, the
// cask points at the published Mac release zips, and the release
// workflow bumps version+sha256 on every tag. These pin the
// wiring: real hashes, honest unsigned caveats, no silent
// quarantine stripping, and CI that really brew-installs it.

const root = process.cwd();
const read = (f: string) => readFileSync(join(root, f), 'utf8');

test('cask is arch-conditional with real hashes and honest caveats', () => {
  const cask = read('Casks/agent-quarter.rb');
  assert.match(cask, /cask "agent-quarter" do/);
  assert.match(cask, /arch arm: "arm64", intel: "x64"/);
  assert.match(cask, /sha256 arm:\s+"[0-9a-f]{64}"/);
  assert.match(cask, /intel:\s+"[0-9a-f]{64}"/);
  assert.match(cask, /releases\/download\/v#\{version\}\/AgentQuarter-#\{version\}-darwin-#\{arch\}\.zip/);
  assert.match(cask, /strategy :github_latest/);
  assert.match(cask, /app "Agent Quarter\/Agent Quarter\.app"/);
  assert.match(cask, /zap trash:/);
  assert.match(cask, /Library\/Application Support\/AgentQuarter/);
  // Unsigned honesty: caveats explain Gatekeeper, and nothing in
  // the cask strips quarantine behind the user's back.
  assert.match(cask, /not signed with a paid Apple certificate/);
  assert.match(cask, /Open Anyway/);
  assert.ok(
    !/xattr|quarantine.*delete|postflight/.test(
      cask.replace(/does not\s*\n?\s*remove the quarantine flag/, ''),
    ),
  );
  // Cask version tracks the latest published release. Between a
  // version bump and its tag, package.json is one step ahead —
  // the release workflow bumps the cask once the assets exist —
  // so the cask may lag the package, never lead it.
  const pkg = JSON.parse(read('package.json')) as { version: string };
  const caskVersion = /version "(\d+\.\d+\.\d+)"/.exec(cask)?.[1];
  assert.ok(caskVersion, 'cask has a version');
  const parts = (v: string) => v.split('.').map(Number);
  const [a, b] = [parts(caskVersion), parts(pkg.version)];
  const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  assert.ok(cmp <= 0, `cask ${caskVersion} must not lead package ${pkg.version}`);
});

test('update-cask bumps version and both hashes, refuses garbage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-cask-'));
  cpSync(join(root, 'Casks'), join(dir, 'Casks'), { recursive: true });
  cpSync(join(root, 'scripts'), join(dir, 'scripts'), { recursive: true });
  const arm = 'a'.repeat(64);
  const intel = 'b'.repeat(64);
  execFileSync('node', ['scripts/update-cask.mjs', '9.9.9', arm, intel], { cwd: dir });
  const cask = readFileSync(join(dir, 'Casks/agent-quarter.rb'), 'utf8');
  assert.match(cask, /version "9\.9\.9"/);
  assert.match(cask, new RegExp(`sha256 arm:\\s+"${arm}"`));
  assert.match(cask, new RegExp(`intel:\\s+"${intel}"`));
  assert.throws(() =>
    execFileSync('node', ['scripts/update-cask.mjs', '9.9.9', 'nope', intel], {
      cwd: dir,
      stdio: 'pipe',
    }),
  );
});

test('release workflow bumps the cask; homebrew workflow really installs it', () => {
  const release = read('.github/workflows/release.yml');
  assert.match(release, /update-cask\.mjs/);
  assert.match(release, /darwin-arm64\.zip\.sha256/);
  assert.match(release, /darwin-x64\.zip\.sha256/);
  assert.match(release, /gh workflow run homebrew\.yml/);
  const brew = read('.github/workflows/homebrew.yml');
  assert.match(brew, /runs-on: macos-15/);
  assert.match(brew, /brew audit --cask --online/);
  assert.match(brew, /brew install --cask/);
  assert.match(brew, /AQ_SMOKE=1/);
  assert.match(brew, /brew uninstall --cask agent-quarter/);
});
