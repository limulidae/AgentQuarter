<!-- Release notes template: edit the "What's new" section per
release; keep the download/upgrade instructions plain. The release
workflow uses this file as the GitHub Release body. -->

## Download (no coding needed)

Pick the file for your computer, unzip it, and double-click:

- **Windows:** `AgentQuarter-0.3.1-win-x64.zip` → double-click `Agent Quarter.exe`
- **Mac (Apple Silicon M1/M2/M3/M4):** `AgentQuarter-0.3.1-darwin-arm64.zip` → double-click `Agent Quarter.app`
- **Mac (Intel):** `AgentQuarter-0.3.1-darwin-x64.zip` → double-click `Agent Quarter.app`
- **Linux:** `AgentQuarter-0.3.1-linux-x64.tar.gz` → double-click `Agent Quarter`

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

## What's new in 0.3.1

- **Windows opens with `Agent Quarter.exe`** — a real double-click
  executable instead of a batch file (the `.bat` is still in the
  folder as a fallback). Same office, same signed-in browser.
- **PowerShell one-line install (Windows)**:
  `irm https://limulidae.github.io/agent-quarter/install.ps1 | iex`
  — downloads, checksum-verifies, installs with a desktop
  shortcut, and starts. Re-running it upgrades; your company is
  never touched.
- **Safety fixes from the last review rounds**: a company folder
  beside the download is no longer adopted silently (and sign-in
  keys never travel with an adopted company), paired phones can no
  longer restructure the company, confidential task content stays
  out of history exports, AI-architect calls have an owner and a
  daily cap, draft-phase reads deny credential files by every
  name, revoking remote access stops in-flight remote runs, and
  remote tasks are concurrency-capped on the host.

## What's new in 0.3.0

- **Two programs, one office**: the main program runs your office
  (org chart, tasks, approvals, routines, AI architect, policy) and
  **quarterd**, a background daemon packaged at the same version,
  runs this computer's AI — subscription CLIs, sessions, probes, and
  the tunnel. The Connect screen shows quarterd's status and can
  start/stop it; if it is stopped, AI work waits and says so.
- **Use another computer's AI here**: generate a pairing code in
  Connect (master key only), paste it on your other computer, and
  its quarterd dials in over an encrypted tunnel — its brains appear
  here as remote-host brains with honest online/offline state, and
  revoking cuts it off instantly. Subscription logins never leave
  that computer. There is no hosted Agent Quarter cloud: beyond
  your own network you provide the server/domain/TLS in front of
  the office.
- **Employees remember**: Claude Code / Cursor employees keep one
  continuing CLI session across tasks (confidential work gets its
  own; reset any time, master-only). Other brains honestly run
  one-shot and say so on the card.
- **Work keeps going until done**: employees report complete or
  incomplete-with-next-step each round; incomplete work continues
  automatically up to a round cap you set, then parks in
  "needs attention" with the partial result — never fake done.
- **Important work gets checked**: mark a task Important or
  Critical and it cannot finish on the author's word alone — an
  Evidence section plus a reviewer employee's approval are required.
  Routine work stays ungated; weaker brains can be marked Limited.
- **Daily budget guardrails**: per-employee and per-department
  daily task caps (estimated dispatches, not token billing), 80%
  warnings, a hard stop at the cap, and a one-time boss override.
- **Notification bell**: finished work, drafts waiting for you,
  failures, and host/daemon events, with optional browser
  notifications. Applying AI-architect changes now needs the master
  key on the office computer — a paired phone can preview, not
  restructure.
- Plus: employees pass work to each other, walk inside the office
  with live desk monitors, standing instructions per employee, and
  one-click office web address for phone pairing.

## 0.3.0 的新東西

- **兩個程式，一間辦公室**：主程式管辦公室（組織圖、任務、
  核准、巡邏、AI 建築師、政策），**quarterd** 是同版本打包的
  背景 daemon，負責跑這台電腦的 AI——訂閱 CLI、session、探測
  和 tunnel。Connect 畫面看得到 quarterd 狀態、可以啟停；它
  停著的時候 AI 工作會等、而且會明說。
- **用另一台電腦的 AI**：在 Connect 產生配對碼（只有 master
  key 可以），貼到你的另一台電腦，它的 quarterd 就用加密
  tunnel 撥進來——它的大腦會以 remote-host brains 出現在這裡，
  線上/離線誠實顯示，撤銷立刻斷線。訂閱登入永遠不離開那台
  電腦。Agent Quarter 沒有託管雲端：超出自己的網路時，辦公室
  前面的 server/網域/TLS 由你自己提供。
- **員工有記憶**：Claude Code / Cursor 員工跨任務保持同一個
  CLI session（機密工作用獨立 session；隨時可重設，只有
  master 可以）。其他大腦誠實標示 one-shot。
- **工作做到完為止**：員工每輪回報完成、或未完成＋下一步；
  未完成自動續跑到你設的輪數上限，然後停在「需要你注意」，
  部分成果保留——絕不假裝完成。
- **重要工作有人查**：任務標 Important 或 Critical 就不能只靠
  作者一句完成——必須有 Evidence 段落＋一位 reviewer 員工
  核准。Routine 工作不設閘；較弱的大腦可以標 Limited。
- **每日預算護欄**：每位員工、每個部門的每日任務上限（估計
  派工次數，不是 token 計費），80% 警告、到上限硬停、老闆可
  一次性放行。
- **通知鈴鐺**：完成、等你核准的草稿、失敗、host/daemon
  事件，還可開啟瀏覽器通知。AI 建築師的變更現在要在辦公室
  電腦用 master key 才能套用——配對手機只能預覽，不能改組。
- 另外：員工互相 pass 工作、走進辦公室看即時桌面螢幕、每位
  員工的常設指令、手機配對的一鍵辦公室網址。

## 下載（不用寫程式）

選你電腦的檔案，解壓縮，點兩下就好：Windows 點
`Agent Quarter.bat`，Mac 點 `Agent Quarter.app`，Linux 點
`Agent Quarter`。不用先裝任何東西，瀏覽器會自動打開辦公室
而且已經登入。第一次設定在這台電腦上做（取公司名字、連接你
已經付費的 AI 訂閱）；設定好之後手機可以用配對登入。

第一次開啟的警告（老實說）：目前版本還沒有付費的
Microsoft/Apple 簽章，Windows SmartScreen 可能跳「Windows 已
保護您的電腦」（按「其他資訊」→「仍要執行」），Mac 可能拒絕
第一次開啟：macOS 15 以上到「系統設定 → 隱私權與安全性」
往下捲，按「仍要打開」再確認（那裡按右鍵→開啟已經沒用了）；
舊版 macOS 在 app 上按右鍵→「開啟」→再按「開啟」。這是
未簽章開源軟體的正常一次性確認。

## 升級

你的公司和設定**不在**程式資料夾裡，而在使用者資料資料夾
（Windows `%APPDATA%\AgentQuarter`、Mac
`~/Library/Application Support/AgentQuarter`、Linux
`~/.local/share/agent-quarter`）。升級 = 下載新版、換掉舊程式
資料夾、點兩下，公司、員工、巡邏、已連接服務和鑰匙全部自動
保留。格式若有更動，第一次啟動會逐步自動更新，先備份舊格式
（在資料資料夾的 `backups` 裡），並顯示白話提示。用舊版程式
開新版資料會被拒絕並說明，不會把資料弄壞。

**從 0.1.0 來的話**：那一版把所有東西放在自己的資料夾裡
（`data/` + `config.local.json`），新版第一次啟動前**不要**
刪掉舊資料夾。把舊資料夾放在新下載旁邊，啟動新版一次——
旁邊的舊公司會被找到並複製過來，舊資料夾原封不動，啟動
視窗也會說明。旁邊若有好幾個舊資料夾會列出來、不亂猜；
自己把要的那個的 `data` 內容和 `config.local.json` 複製到
使用者資料資料夾。等辦公室打開、公司都在，再刪舊資料夾。
