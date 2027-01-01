import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Windows install paths (2026-12-27): the package opens with a real
// "Agent Quarter.exe" (also the nested executable winget's portable
// zip points at), and PowerShell users get a one-line install from
// the homepage. These pin the wiring so a future edit cannot
// silently drop the exe, the checksum check, or the smoke tests.

const root = process.cwd();
const read = (f: string) => readFileSync(join(root, f), 'utf8');

test('windows package builds Agent Quarter.exe from the committed stub', () => {
  const stub = read('packaging/windows/launcher.cs');
  assert.match(stub, /runtime.*node\.exe/);
  assert.match(stub, /launcher\.mjs/);
  // Ctrl+C must stop the office, not orphan it: the stub swallows
  // the signal and waits for the Node launcher to finish.
  assert.match(stub, /CancelKeyPress/);
  assert.match(stub, /WaitForExit/);
  const pack = read('scripts/package.mjs');
  assert.match(pack, /buildWindowsExe/);
  assert.match(pack, /csc\.exe/);
  assert.match(pack, /Agent Quarter\.exe/);
  // The .bat stays as a fallback entry point.
  assert.match(pack, /Agent Quarter\.bat/);
});

test('release workflow smoke-tests the exe and install.ps1 on Windows', () => {
  const release = read('.github/workflows/release.yml');
  assert.match(release, /Agent Quarter\.exe/);
  assert.match(release, /install\.ps1/);
  assert.match(release, /-LocalZip/);
  assert.match(release, /-LocalChecksum/);
  // Smoke runs in Windows PowerShell 5.1 (shell: powershell), not
  // only pwsh 7: a real user hit API 403 + mojibake there.
  assert.match(release, /Smoke-test install\.ps1[\s\S]*?shell: powershell/);
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /install\.ps1 resolves under Windows PowerShell 5\.1/);
  assert.match(ci, /-ResolveOnly/);
});

test('install.ps1 verifies the checksum and never touches company data', () => {
  const script = read('site/install.ps1');
  assert.match(script, /Get-FileHash/);
  assert.match(script, /SHA256/);
  assert.match(script, /LOCALAPPDATA/);
  assert.match(script, /Agent Quarter\.exe/);
  assert.match(script, /CreateShortcut/);
  // Data folder is mentioned as preserved, never written to.
  assert.ok(!/Remove-Item[^\n]*APPDATA/.test(script));
  assert.ok(!/Move-Item[^\n]*APPDATA/.test(script));
  // ASCII-only, English-only output: PS 5.1 mangles UTF-8 without BOM.
  assert.ok(
    [...script].every((c) => c.charCodeAt(0) < 128),
    'install.ps1 must be ASCII-only',
  );
  // Release resolution must not depend on the GitHub API alone
  // (unauthenticated rate limit -> 403): redirect fallback + pinned
  // version construct asset URLs directly.
  assert.match(script, /releases\/latest/);
  assert.match(script, /AllowAutoRedirect = \$false/);
  assert.match(script, /releases\/download\/\$tag\/\$zipName/);
  assert.match(script, /Tls12/);
  assert.match(script, /User-Agent/);
});

test('homepage and READMEs show the PowerShell one-liner and the exe', () => {
  const oneLiner = 'irm https://limulidae.github.io/AgentQuarter/install.ps1 | iex';
  assert.ok(read('site/index.html').includes(oneLiner));
  assert.ok(read('README.md').includes(oneLiner));
  assert.ok(read('README.zh-TW.md').includes(oneLiner));
  assert.match(read('docs/install.md'), /Windows: `Agent Quarter\.exe`/);
  assert.match(read('docs/install.zh-TW.md'), /Windows：`Agent Quarter\.exe`/);
});

test('build.ps1 gets the newest code, builds it, and starts the office', () => {
  const script = read('build.ps1');
  // ASCII-only, English-only output: PS 5.1 mangles UTF-8 without BOM.
  assert.ok(
    [...script].every((c) => c.charCodeAt(0) < 128),
    'build.ps1 must be ASCII-only',
  );
  // Missing or old tools come from WinGet, by exact package id.
  assert.match(script, /Git\.Git/);
  assert.match(script, /OpenJS\.NodeJS\.LTS/);
  // Code folder and source can be pointed elsewhere (CI uses both).
  assert.match(script, /AQ_CODE/);
  assert.match(script, /AQ_REPO/);
  // Fast-forward only: the user's own changes are never overwritten.
  assert.match(script, /merge -q --ff-only/);
  // Same commit as last build: say so and build nothing.
  assert.match(script, /Already the newest code/);
  assert.match(script, /\.aq-code-build-stamp/);
  // Dependencies reinstall only when the lockfile changed.
  assert.match(script, /npm ci/);
  assert.match(script, /\.aq-code-deps-stamp/);
  // The office runs hidden in the background: no black console window
  // left on the desktop. Its log and the way to stop it are printed.
  assert.match(script, /-WindowStyle Hidden/);
  assert.ok(!script.includes('-WindowStyle Minimized'));
  assert.match(script, /aq-server\.log/);
  assert.match(script, /To stop it: Stop-Process -Id/);
  // Company data is never removed or moved by the build.
  assert.ok(!/Remove-Item[^\n]*data/.test(script));
  // The one-liner is in the install docs, both languages.
  const oneLiner = 'irm https://raw.githubusercontent.com/limulidae/AgentQuarter/main/build.ps1 | iex';
  assert.ok(read('docs/install.md').includes(oneLiner));
  assert.ok(read('docs/install.zh-TW.md').includes(oneLiner));
  // CI runs it for real in Windows PowerShell 5.1, twice.
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /build-windows:/);
  assert.match(ci, /Already the newest code/);
});
