#!/usr/bin/env node
/**
 * Build the Debian/Ubuntu .deb from the staged Linux package.
 *
 *   node scripts/package.mjs --target linux-x64   # stages payload
 *   node scripts/package-deb.mjs                  # wraps it as .deb
 *
 * The .deb carries the exact same payload as the Linux tar.gz
 * (bundled Node runtime + built app), installed to
 * /opt/agent-quarter with an `agent-quarter` command, a desktop
 * entry, and an opt-in systemd --user unit (shipped disabled;
 * nothing auto-starts). Company data stays in
 * ~/.local/share/agent-quarter, so `apt upgrade` and even
 * `apt remove` never touch it.
 *
 * This is our own apt repository package (like Docker/VS Code
 * ship), not a Debian-archive package: the bundled runtime is
 * the point, so users need no system Node.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const args = process.argv.slice(2);
const stage = args.includes('--stage')
  ? resolve(args[args.indexOf('--stage') + 1])
  : join(root, 'release', `AgentQuarter-${version}-linux-x64`, 'Agent Quarter');
const outDir = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : join(root, 'release'));

for (const required of ['runtime/node', 'launcher.mjs', 'app/package.json']) {
  if (!existsSync(join(stage, required))) {
    throw new Error(`${join(stage, required)} missing; run scripts/package.mjs --target linux-x64 first.`);
  }
}

const debRoot = join(outDir, `agent-quarter_${version}_amd64.root`);
rmSync(debRoot, { recursive: true, force: true });
const opt = join(debRoot, 'opt', 'agent-quarter');
mkdirSync(opt, { recursive: true });
cpSync(join(stage, 'runtime'), join(opt, 'runtime'), { recursive: true });
cpSync(join(stage, 'app'), join(opt, 'app'), { recursive: true });
cpSync(join(stage, 'launcher.mjs'), join(opt, 'launcher.mjs'));
chmodSync(join(opt, 'runtime', 'node'), 0o755);

// /usr/bin/agent-quarter — the command users and the desktop
// entry run. --version/--help are answered here; everything else
// (including --check) goes to the launcher unchanged.
mkdirSync(join(debRoot, 'usr', 'bin'), { recursive: true });
writeFileSync(
  join(debRoot, 'usr', 'bin', 'agent-quarter'),
  [
    '#!/bin/sh',
    '# Agent Quarter — your AI company office (self-hosted).',
    'case "${1:-}" in',
    `  --version|-V) echo "agent-quarter ${version}"; exit 0 ;;`,
    '  --help|-h)',
    '    echo "Usage: agent-quarter [--check]"',
    '    echo "Starts your office on this computer and opens it in your browser, already signed in."',
    '    echo "Company data: ~/.local/share/agent-quarter (apt upgrades never touch it)."',
    '    echo "Run it at login instead: systemctl --user enable --now agent-quarter"',
    '    exit 0 ;;',
    'esac',
    'exec /opt/agent-quarter/runtime/node /opt/agent-quarter/launcher.mjs "$@"',
    '',
  ].join('\n'),
);
chmodSync(join(debRoot, 'usr', 'bin', 'agent-quarter'), 0o755);

// Desktop entry + icon (same mark as the web favicon).
mkdirSync(join(debRoot, 'usr', 'share', 'applications'), { recursive: true });
writeFileSync(
  join(debRoot, 'usr', 'share', 'applications', 'agent-quarter.desktop'),
  [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Agent Quarter',
    'Comment=Your AI company office',
    'Exec=agent-quarter',
    'Icon=agent-quarter',
    'Terminal=true',
    'Categories=Office;Utility;',
    'Keywords=AI;agents;office;company;',
    '',
  ].join('\n'),
);
mkdirSync(join(debRoot, 'usr', 'share', 'icons', 'hicolor', 'scalable', 'apps'), { recursive: true });
writeFileSync(
  join(debRoot, 'usr', 'share', 'icons', 'hicolor', 'scalable', 'apps', 'agent-quarter.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#31572c"/><path d="M18 50V18a4 4 0 0 1 4-4h16a4 4 0 0 1 4 4v32M42 28h4a4 4 0 0 1 4 4v18M12 50h40" stroke="#eef3e6" stroke-width="4" fill="none" stroke-linecap="round"/></svg>\n',
);

// Opt-in login service. Shipped disabled on purpose: installing
// a package must not silently start a server. The user enables
// it with: systemctl --user enable --now agent-quarter
mkdirSync(join(debRoot, 'usr', 'lib', 'systemd', 'user'), { recursive: true });
writeFileSync(
  join(debRoot, 'usr', 'lib', 'systemd', 'user', 'agent-quarter.service'),
  [
    '[Unit]',
    'Description=Agent Quarter — your AI company office',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    'Environment=AQ_NO_OPEN=1',
    'ExecStart=/usr/bin/agent-quarter',
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n'),
);

// Docs: copyright (project LICENSE + bundled Node license note)
// and a minimal Debian changelog.
const docDir = join(debRoot, 'usr', 'share', 'doc', 'agent-quarter');
mkdirSync(docDir, { recursive: true });
writeFileSync(
  join(docDir, 'copyright'),
  [
    'Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/',
    'Upstream-Name: Agent Quarter',
    'Source: https://github.com/limulidae/AgentQuarter',
    '',
    'Files: *',
    'Copyright: Agent Quarter contributors',
    'License: AGPL-3.0-only',
    '',
    readFileSync(join(root, 'LICENSE'), 'utf8').trim(),
    '',
    'The bundled Node.js runtime in /opt/agent-quarter/runtime is',
    'distributed under its own license, shipped beside the binary',
    'as NODE-LICENSE.txt.',
    '',
  ].join('\n'),
);
const date = new Date().toUTCString().replace('GMT', '+0000');
writeFileSync(
  join(docDir, 'changelog.gz'),
  gzipSync(
    `agent-quarter (${version}) stable; urgency=medium\n\n  * Agent Quarter ${version}. See https://github.com/limulidae/AgentQuarter/releases\n\n -- Agent Quarter <limulidae@users.noreply.github.com>  ${date}\n`,
  ),
);

// Installed-Size in KiB, as dpkg expects.
function dirSizeKiB(dir) {
  let total = 0;
  for (const entry of execFileSync('find', [dir, '-type', 'f', '-printf', '%s\n'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)) {
    total += Number(entry);
  }
  return Math.ceil(total / 1024);
}

mkdirSync(join(debRoot, 'DEBIAN'), { recursive: true });
writeFileSync(
  join(debRoot, 'DEBIAN', 'control'),
  [
    'Package: agent-quarter',
    `Version: ${version}`,
    'Architecture: amd64',
    'Maintainer: Agent Quarter <limulidae@users.noreply.github.com>',
    `Installed-Size: ${dirSizeKiB(debRoot)}`,
    // The bundled official Node binary needs glibc >= 2.28
    // (Debian 10+/Ubuntu 18.10+); nothing else is required.
    'Depends: libc6 (>= 2.28), libstdc++6',
    'Section: utils',
    'Priority: optional',
    'Homepage: https://limulidae.github.io/AgentQuarter/',
    'Description: Your AI company office, self-hosted',
    ' A pretty virtual office for your AI company: departments, a',
    ' full org chart, and employees running on the AI subscriptions,',
    ' API keys, or internal models you already have. Everything runs',
    ' on your own computer; subscriptions and keys never leave it.',
    ' The Node.js runtime is bundled, so no system Node is needed.',
    ' Company data lives in ~/.local/share/agent-quarter and is',
    ' never touched by apt upgrades or removal.',
    '',
  ].join('\n'),
);
// No maintainer scripts on purpose: nothing to configure, no
// service auto-start, no data migration at package level (the
// launcher migrates company data itself, with backups).

// dpkg-deb refuses a DEBIAN dir outside 0755–0775; build umasks
// vary (CI vs local), so normalize directory modes explicitly.
execFileSync('find', [debRoot, '-type', 'd', '-exec', 'chmod', '755', '{}', '+']);
execFileSync('find', [debRoot, '-type', 'f', '-exec', 'chmod', '644', '{}', '+']);
chmodSync(join(opt, 'runtime', 'node'), 0o755);
chmodSync(join(debRoot, 'usr', 'bin', 'agent-quarter'), 0o755);
mkdirSync(outDir, { recursive: true });
const debName = `agent-quarter_${version}_amd64.deb`;
const debPath = join(outDir, debName);
rmSync(debPath, { force: true });
execFileSync('dpkg-deb', ['--root-owner-group', '--build', debRoot, debPath], { stdio: 'inherit' });
rmSync(debRoot, { recursive: true, force: true });
const sha = createHash('sha256').update(readFileSync(debPath)).digest('hex');
writeFileSync(`${debPath}.sha256`, `${sha}  ${debName}\n`);
console.log(`Packaged ${debName}: ${(statSync(debPath).size / 1024 / 1024).toFixed(1)} MB\nSHA256 ${sha}`);
