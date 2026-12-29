import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Regression tests for issues #30 (start files tested on Windows/macOS),
// #31 (SECURITY.md), and #32 (v0.1.0 release). These pin the public
// promises — CI really runs the start files, the security policy says how
// to report privately, and the download step points at the release — so a
// future edit cannot silently drop them.

const root = process.cwd();
const read = (f: string) => readFileSync(join(root, f), 'utf8');

test('#30: CI runs start.bat on Windows and start.command on macOS with a health + second-run check', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /runs-on:\s*windows-latest/);
  // Pinned: macos-latest queues starved the job past its timeout
  // (2026-12-27); macos-15 runners actually pick it up.
  assert.match(ci, /runs-on:\s*macos-15/);
  assert.match(ci, /start\.bat/);
  assert.match(ci, /start\.command/);
  // Both jobs wait for the health endpoint and assert the second run is a
  // no-op install/build (the hash stamps working).
  assert.ok((ci.match(/\/api\/health/g) ?? []).length >= 2);
  assert.match(ci, /Second run installs and builds nothing/);
  assert.match(ci, /AQ_NO_OPEN/);
});

test('#30: start scripts honor AQ_NO_OPEN without changing double-click behavior', () => {
  for (const f of ['start.sh', 'start.command']) {
    const text = read(f);
    assert.match(text, /AQ_NO_OPEN/, `${f} must support AQ_NO_OPEN`);
    // The browser still opens by default (#64: OPEN_URL is URL plus
    // the ?token= from .env when one is set).
    assert.match(text, /open "\$\{OPEN_URL\}"/, `${f} must still open the browser by default`);
  }
  const bat = read('start.bat');
  assert.match(bat, /AQ_NO_OPEN/);
  assert.match(bat, /Start-Process/, 'start.bat must still open the browser by default');
  // Windows batch files need CRLF or cmd can fail to find goto labels.
  assert.ok(!/(?<!\r)\n/.test(bat), 'start.bat must keep CRLF line endings');
});

test('#31: SECURITY.md covers supported versions, private reporting, and the localhost warning', () => {
  assert.ok(existsSync(join(root, 'SECURITY.md')), 'SECURITY.md must exist');
  const security = read('SECURITY.md');
  assert.match(security, /0\.3\.x/);
  assert.match(security, /Report a vulnerability/);
  assert.match(security, /security\/advisories\/new/);
  assert.match(security, /do not open a public issue/i);
  assert.match(security, /Do not expose the port to your\s+LAN or the public internet/);
  assert.match(security, /config\.local\.json/);
  // Linked from both READMEs (EN + zh-TW parity).
  assert.match(read('README.md'), /\(SECURITY\.md\)/);
  assert.match(read('README.zh-TW.md'), /\(SECURITY\.md\)/);
});

test('changelog ships the package version dated, with Unreleased on top and no duplicate section', () => {
  const changelog = read('CHANGELOG.md');
  const headings = changelog.match(/^## \[.+\].*$/gm) ?? [];
  const pkg = JSON.parse(read('package.json')) as { version: string };
  assert.equal(headings[0], '## [Unreleased]');
  const esc = pkg.version.replace(/\./g, '\\.');
  assert.match(headings[1] ?? '', new RegExp(`^## \\[${esc}\\] - \\d{4}-\\d{2}-\\d{2}$`));
  assert.equal(
    headings.filter((h) => h.startsWith(`## [${pkg.version}]`)).length,
    1,
    `exactly one [${pkg.version}] section`,
  );
});

test('download step points at double-click packages, not source (EN + zh-TW)', () => {
  for (const f of ['README.md', 'README.zh-TW.md']) {
    const text = read(f) + read(f === 'README.md' ? 'docs/install.md' : 'docs/install.zh-TW.md');
    assert.match(
      text,
      /https:\/\/github\.com\/limulidae\/agent-quarter\/releases\/latest/,
      `${f} must link the latest release`,
    );
    // Per-OS packages with the runtime bundled: no Node/npm install
    // may be part of the non-technical path.
    assert.match(text, /AgentQuarter-.*-win-x64\.zip/, `${f} must name the Windows package`);
    assert.match(text, /AgentQuarter-.*-darwin-arm64\.zip/, `${f} must name the Mac package`);
    assert.match(text, /AgentQuarter-.*-linux-x64\.tar\.gz/, `${f} must name the Linux package`);
    assert.doesNotMatch(text, /Source code \(zip\)/, `${f} must not send users to source code`);
    assert.doesNotMatch(text, /Download ZIP/, `${f} must not send users to Code → Download ZIP`);
    // Upgrade story is part of the public promise.
    assert.match(text, /AgentQuarter/, `${f} must say where data lives`);
  }
});

test('release workflow packages every OS on tag and smoke-tests natively', () => {
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /tags: \['v\*'\]/);
  for (const target of ['win-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64']) {
    assert.match(wf, new RegExp(target), `release workflow must build ${target}`);
  }
  assert.match(wf, /scripts\/package\.mjs/);
  assert.match(wf, /AQ_SMOKE/);
  assert.match(wf, /gh release (create|upload)/);
  const notes = read('docs/release-notes.md');
  assert.match(notes, /SmartScreen/);
  assert.match(notes, /Upgrading/);
});

test('packages hold only what the office runs; .deb size is guarded', () => {
  // 0.4.0 shipped 280-440 MB packages, because a program that was
  // bundled then brought hundreds of others along. The .deb exceeded
  // GitHub's 100 MB file limit and apt publishing failed after the
  // release was already out. The person's AIs run in their own AnyOwl.
  const pack = read('scripts/package.mjs');
  assert.match(
    pack,
    /const wanted = \['fastify', '@fastify\/static', '@fastify\/websocket', 'cross-spawn'\];/,
  );
  assert.doesNotMatch(read('package-lock.json'), /@getpaseo\/|claude-agent-sdk/);
  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /Guard package sizes/);
  assert.match(wf, /100000000/);
  // Windows one-liner unpacks with the built-in tar when present;
  // Expand-Archive on thousands of small files took ~20 minutes.
  const ps1 = read('site/install.ps1');
  assert.match(ps1, /System32\\tar\.exe/);
  // Same for the download: curl.exe + silenced progress, or
  // Windows PowerShell 5.1 crawls (CI install job timed out).
  assert.match(ps1, /System32\\curl\.exe/);
  assert.match(ps1, /ProgressPreference = 'SilentlyContinue'/);
  // tar exits nonzero over one non-ASCII fixture filename; the
  // script must accept its result when the exe unpacked instead
  // of re-extracting everything with Expand-Archive (~9 minutes).
  assert.match(ps1, /if \(-not \(Test-Path \$exe\)\) \{\s+Expand-Archive/);
  assert.match(pack, /non-ASCII filename/);
  assert.match(ps1, /Expand-Archive/);
});
