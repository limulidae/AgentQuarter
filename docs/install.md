# Install Agent Quarter

[← Back to README](../README.md) · [繁體中文](install.zh-TW.md)

## Get started (no coding needed)

Nothing to install first — no Node, no npm, no terminal, no Docker.
The download bundles everything it needs.

1. **Download Agent Quarter for your computer** from the
   [latest release](https://github.com/limulidae/AgentQuarter/releases/latest)
   **Assets**, and unzip it somewhere you will find again (for
   example your Desktop):
   - Windows: `AgentQuarter-<version>-win-x64.zip`
   - Mac (Apple Silicon M1/M2/M3/M4): `AgentQuarter-<version>-darwin-arm64.zip`
   - Mac (Intel): `AgentQuarter-<version>-darwin-x64.zip`
   - Linux: `AgentQuarter-<version>-linux-x64.tar.gz`
2. **Double-click the one file inside:**
   - Windows: `Agent Quarter.exe`
   - Mac: `Agent Quarter.app`
   - Linux: `Agent Quarter`

   Your browser opens with your office, already signed in. A window
   stays open while Agent Quarter runs — that is normal; close it
   (or press Ctrl+C) to stop. First-time setup happens on this
   computer, because your AI subscriptions sign in here; after
   setup, phones and other devices can sign in by pairing.

   Windows PowerShell one-liner instead of the zip (installs to
   `%LOCALAPPDATA%\AgentQuarter`, adds a desktop shortcut, starts
   the office; re-run to upgrade, your company is untouched):

   ```powershell
   irm https://limulidae.github.io/AgentQuarter/install.ps1 | iex
   ```

   On Windows you can also run the newest code itself, built on
   your computer. The same line does it every time: it gets the
   newest code into the `AgentQuarter` folder of your own folder,
   installs Git or Node.js with WinGet when they are missing or too
   old, builds, and starts your office. When the code is already
   the newest, it says so and builds nothing. Your company and
   settings stay:

   ```powershell
   irm https://raw.githubusercontent.com/limulidae/AgentQuarter/main/build.ps1 | iex
   ```

   Mac can install with Homebrew from our own tap in this
   repository (Apple Silicon and Intel) — then open Agent Quarter
   from your Applications, and `brew upgrade` keeps you current.
   Your company in `~/Library/Application Support/AgentQuarter`
   is never touched. The app is unsigned, so the first open
   still needs the Gatekeeper step above:

   ```bash
   brew tap limulidae/agent-quarter https://github.com/limulidae/AgentQuarter
   brew trust limulidae/agent-quarter
   brew install --cask agent-quarter
   ```

   Debian/Ubuntu (amd64) can install from our own signed apt
   repository instead of the tar.gz — then `apt upgrade` keeps
   you current, and your company in
   `~/.local/share/agent-quarter` is never touched:

   ```bash
   curl -fsSL https://limulidae.github.io/AgentQuarter/agent-quarter-archive-keyring.gpg | sudo tee /usr/share/keyrings/agent-quarter-archive-keyring.gpg >/dev/null
   echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/agent-quarter-archive-keyring.gpg] https://limulidae.github.io/AgentQuarter/apt stable main' | sudo tee /etc/apt/sources.list.d/agent-quarter.list
   sudo apt update && sudo apt install agent-quarter
   ```

Then run `agent-quarter` (or launch Agent Quarter from your
apps). To start it at login instead:
`systemctl --user enable --now agent-quarter` (the unit ships
disabled; installing never auto-starts anything).

3. **Connect your AI subscriptions — as many as you have.** The wizard
   shows every service as a checklist: Claude Code, Codex, GitHub
   Copilot, Grok Build, OpenCode,
   API keys (OpenAI, Anthropic, Gemini,
   Meta Model API, Llama API, OpenRouter),
   your own company's AI server, or **demo mode** to look around first.
   Search or tick everything you already pay for; subscriptions connect with one
   press (no key to paste), API services ask for a pasted key. Then pick
   the **default brain** new employees start with. Later, the **AI
   service** tab shows only the services you joined — press
   **+ Add AI service** to search the full catalog by name or category
   (built to stay findable at 100+ connectors) — with honest status (verified
   working / added but not verified yet / test failed / installed but not
   added / program not found — nothing calls itself connected without
   proof), a Test button, and which employees use each service — add or
   remove any time,
   and give different employees different brains in Organization.
   Subscription model lineups change constantly, so model lists are
   probed live from your account (`GET /models` for API services), cached for five minutes, and can be
   refreshed any time with **Refresh models** on the service card or in
   the employee model picker; the picker also re-checks automatically
   when it opens on a stale list. If a model an employee uses disappears
   from the lineup, you get a warning with the closest alternatives —
   the setting is never swapped behind your back.
4. **Build your company.** Pick a starter team (solo, small business,
   newsroom, software team, or blank), name your company, and you land in
   your 3D office. Rename people, add departments and floors, and dispatch
   your first task.

**First setup is local; remote sign-in comes after.** Your office
lives on your own computer, not in the cloud, so the first setup
must happen there: your AI subscriptions sign in on that computer,
and your office key is created there automatically. The key exists
so only you can approve work your AI employees draft (sending email,
changing code) — not another program on the computer, and not a
stranger who finds the address. The start file signs you in with it
automatically; you normally never type it. If you open the office
address before setup, you will see a "First-time setup" page saying
exactly this, with the steps above.

**Use it from your phone.** After setup, open the office on your
computer and tap **Connect phone**. Scan the QR code with your phone
camera (or open the address on the phone and type the six digits).
The code works once and expires in five minutes; the phone then
stays signed in with its own session, which you can remove any time
in the same **Connect phone** panel. Your master key never leaves
the computer, and a paired phone is not the master: it can view the
office, dispatch and approve work, run routines, and edit the org,
but it cannot start pairing for another device, remove other
devices, open setup, export/import the company, or connect,
disconnect, or test AI services — those need the master key on the
computer.

Pairing alone does not put your office on the internet, and it does
not make the office reachable from anywhere. The phone must be able
to reach the office address — the same network, a VPN/Tailscale, or
your own reverse proxy/domain. If you already have such an address,
paste it once under **Connect phone → My office web address** and
tap **Save address**: the office then lets exactly that address in
(no config editing; subdomains and lookalikes stay refused), the QR
code uses it, and **Test my address** checks it answers. Removing
the address cuts that route off immediately, including live phone
connections. For access away from home, a VPN or Tailscale is the
safest route; if you expose the office through a public domain
instead, the key and pairing are what keep everyone else out —
never share them.

**Your key stays on your computer.** It is saved only in a local file
(`config.local.json`) that is never uploaded or shared, and it is only ever
sent to the AI provider you chose. You can remove it any time in setup;
disconnecting a service removes its key from that file, and any older
settings backup kept for a format update has its keys stripped out on
the next start, so a removed key does not linger in a copy.
Demo mode needs no key at all — every employee answers with clearly labeled fake replies and nothing is ever sent out, so you
can explore safely before spending anything. Demo is a separate on/off
switch: turning it on or off never touches your real services, keys, default
brain, or any employee's brain. Adding your first real AI service turns demo
off automatically; turning demo on deliberately afterwards survives editing a
service, and the banner then offers **Turn demo off** directly.

> **Windows / Mac warning on first launch?** These builds are not yet
> signed with paid Microsoft/Apple certificates, so Windows SmartScreen
> may say "Windows protected your PC" (click **More info → Run anyway**)
> macOS may refuse the first open: on macOS 15 and newer open
> **System Settings → Privacy & Security**, scroll down and click
> **Open Anyway**, then confirm (right-click → Open no longer works
> there); on older macOS, right-click `Agent Quarter.app` → **Open**
> → **Open**. That is expected for unsigned
> open-source builds, and only needed once.

### Where your company lives, and how upgrading works

Your company, settings, and keys are **not** in the app folder. They
live in your user data folder — Windows `%APPDATA%\AgentQuarter`,
Mac `~/Library/Application Support/AgentQuarter`, Linux
`~/.local/share/agent-quarter` — with logs in its `logs` folder and
backups in its `backups` folder. What your employees write is in
`Agent Quarter Files` in your home folder, unless you gave them a
folder of their own; from 0.4.1 or older, the first start moves it
there. **Upgrading is just replacing the
app folder** with the newer download and double-clicking again:
people, departments, routines, connected services, and keys carry
over automatically. If a data format ever changes, the first launch
updates it step by step, saves a backup of the old format first,
and shows a plain notice that everything carried over; if anything
goes wrong it stops with your original data untouched. Opening
newer data with an older app is refused with an explanation instead
of mangling it.

**Coming from 0.1.0?** That version kept the company in `data/` and
the settings in `config.local.json`, both _inside its own folder_ —
so do **not** delete that folder before the first start of the new
version. Keep the old folder next to the new download and start the
new one once: the old company beside it is found and copied into
the user data folder (the old folder is left untouched), and the
start window says so. If several old folders sit beside it, it
names them instead of guessing; then copy the one you want —
its `data` folder contents and `config.local.json` — into the user
data folder yourself. Only delete the old folder once the office
opens with your company in it.
