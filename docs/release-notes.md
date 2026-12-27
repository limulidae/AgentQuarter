<!-- Release notes template: edit the "What's new" section per
release; keep the download/upgrade instructions plain. The release
workflow uses this file as the GitHub Release body. -->

## Download (no coding needed)

Pick the file for your computer, unzip it, and double-click:

- **Windows:** `AgentQuarter-0.3.3-win-x64.zip` → double-click `Agent Quarter.exe`
- **Mac (Apple Silicon M1/M2/M3/M4):** `AgentQuarter-0.3.3-darwin-arm64.zip` → double-click `Agent Quarter.app`
- **Mac (Intel):** `AgentQuarter-0.3.3-darwin-x64.zip` → double-click `Agent Quarter.app`
- **Linux:** `AgentQuarter-0.3.3-linux-x64.tar.gz` → double-click `Agent Quarter`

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

## What's new in 0.3.3

- **More AI services in the catalog**: Muse Code and the Meta
  Model API, Codex (ChatGPT subscription), GitHub Copilot,
  Grok Build (xAI), and the Llama API. Muse Code runs with
  Contributor mode off, so your content is not used to train
  Meta models. New services show as unverified until a real
  task proves them on your computer.
