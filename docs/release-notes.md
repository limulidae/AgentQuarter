<!-- Release notes template: edit the "What's new" section per
release; keep the download/upgrade instructions plain. The release
workflow uses this file as the GitHub Release body. -->

## Download (no coding needed)

Pick the file for your computer, unzip it, and double-click:

- **Windows:** `AgentQuarter-0.4.1-win-x64.zip` → double-click `Agent Quarter.exe`
- **Mac (Apple Silicon M1/M2/M3/M4):** `AgentQuarter-0.4.1-darwin-arm64.zip` → double-click `Agent Quarter.app`
- **Mac (Intel):** `AgentQuarter-0.4.1-darwin-x64.zip` → double-click `Agent Quarter.app`
- **Linux:** `AgentQuarter-0.4.1-linux-x64.tar.gz` → double-click `Agent Quarter`

Debian/Ubuntu (amd64) users can install with apt instead —
our own signed repository, upgrades via `apt upgrade`:

```bash
curl -fsSL https://limulidae.github.io/agent-quarter/agent-quarter-archive-keyring.gpg | sudo tee /usr/share/keyrings/agent-quarter-archive-keyring.gpg >/dev/null
echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/agent-quarter-archive-keyring.gpg] https://limulidae.github.io/agent-quarter/apt stable main' | sudo tee /etc/apt/sources.list.d/agent-quarter.list
sudo apt update && sudo apt install agent-quarter
```

Windows PowerShell users can skip the zip:
`irm https://limulidae.github.io/agent-quarter/install.ps1 | iex`

Nothing to install first — no Node, no npm, no terminal. Your
browser opens with your office, already signed in. First-time setup
happens on that computer (name your company, connect the AI
subscriptions you already pay for); after that, phones and other
devices can sign in by pairing.

First-open warnings (honest version): these builds are not yet
signed with paid Microsoft/Apple certificates, so Windows
SmartScreen may say "Windows protected your PC" (**More info → Run
anyway**) and macOS may refuse the first open: on macOS 15 and
newer open **System Settings → Privacy & Security**, scroll down
and click **Open Anyway**, then confirm (right-click → Open no
longer works there); on older macOS, right-click the app →
**Open** → **Open**. That is expected for unsigned open-source
builds. Each package is smoke-tested in CI on its OS; physical
Windows/Mac machines are not yet part of the test loop.

## Upgrading

Your company and settings do **not** live in the app folder — they
live in your user data folder (Windows `%APPDATA%\AgentQuarter`,
Mac `~/Library/Application Support/AgentQuarter`, Linux
`~/.local/share/agent-quarter`). To upgrade: download the new
version, replace the old app folder, double-click. Your company,
people, routines, connected services, and keys carry over
automatically. If a data format ever changes, Agent Quarter updates
it step by step on first launch, saves a backup of the old format
first (in the `backups` folder inside your data folder), and shows
a plain notice that everything carried over. Opening newer data
with an older app is refused with an explanation instead of
mangling it.

**Coming from 0.1.0?** That version kept everything inside its own
folder (`data/` + `config.local.json`), so do **not** delete that
folder before the first start of the new version. Keep the old
folder next to the new download and start the new one once — the
old company beside it is found and copied over, original
untouched, and the start window says so. Several old folders
beside it are named instead of guessed; copy the one you want
(its `data` contents + `config.local.json`) into the user data
folder yourself. Delete the old folder only once the office
opens with your company.

## What's new in 0.4.1

- **Much smaller downloads, apt fixed.** 0.4.0's packages
  accidentally bundled a ~310 MB copy of the Claude Code binary
  (the office uses the `claude` you already installed) and other
  parts it never runs. 0.4.1 drops them: downloads are roughly
  70-100 MB instead of 280-440 MB, and the Debian/Ubuntu apt
  repository serves this version. Everything below from 0.4.0
  still applies.

## What's new in 0.4.0

- **Subscriptions now run through Paseo.** Agent Quarter bundles
  Paseo 0.22.4 (Apache-2.0 — thank you to its authors) and runs its
  daemon on this computer only: isolated home, loopback only,
  generated password, remote relay off by default. Your sign-ins
  never leave this computer. The devices drawer shows the
  executor's status and version, with a restart button.
- **Every subscription employee keeps a continuing session**, and
  drafts run on a fresh single-use agent under each program's
  read-only/plan restrictions. Honest limit: that restriction is
  best-effort — it depends on each program honoring its own
  read-only mode, so drafts are labeled as such in the app. A
  program with no read-only mode has drafts blocked unless you
  explicitly accept the risk in local config.
- **Remote use is Paseo relay pairing**, off by default and only
  switchable from this computer, with a plain warning first: a
  paired device gets full control of this computer's AI, and
  switching relay off revokes pairing at once.
- **Upgrading from 0.3.x migrates automatically** (backup first).
  Employees that used a remote-host brain fall back to the demo
  brain with an audit note — remote-host brains and the old
  background daemon are removed. Services, keys, and setup carry
  over. Downgrading means restoring the pre-upgrade backup.
