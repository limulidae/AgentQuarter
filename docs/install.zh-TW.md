# 安裝 Agent Quarter

[← 回 README](../README.zh-TW.md) · [English](install.md)

## 開始使用（不用寫程式）

不用先裝任何東西——不用 Node、不用 npm、不用終端機、不用
Docker，下載的包裹裡什麼都有了。

1. **下載你電腦的版本**：到
   [最新 release](https://github.com/limulidae/AgentQuarter/releases/latest)
   的 **Assets** 選檔案，解壓縮到你找得到的地方（例如桌面）：
   - Windows：`AgentQuarter-<版本>-win-x64.zip`
   - Mac（Apple Silicon M1/M2/M3/M4）：`AgentQuarter-<版本>-darwin-arm64.zip`
   - Mac（Intel）：`AgentQuarter-<版本>-darwin-x64.zip`
   - Linux：`AgentQuarter-<版本>-linux-x64.tar.gz`
2. **點兩下裡面那一個檔案**：
   - Windows：`Agent Quarter.exe`
   - Mac：`Agent Quarter.app`
   - Linux：`Agent Quarter`

   瀏覽器會自動打開你的辦公室，而且已經登入。執行期間會留一個
   視窗開著，這是正常的；關掉它（或按 Ctrl+C）就停止。第一次
   設定要在這台電腦上做，因為你的 AI 訂閱是在這台登入的；設定
   好之後，手機或其他裝置可以用配對登入。

   Windows 也可以用 PowerShell 一行安裝（裝到
   `%LOCALAPPDATA%\AgentQuarter`、建桌面捷徑、直接啟動；
   再跑一次就是升級，公司資料不動）：

   ```powershell
   irm https://limulidae.github.io/AgentQuarter/install.ps1 | iex
   ```

   Windows 也可以直接跑最新 code、在你的電腦上 build。同一行
   指令每次都做同一件事：把最新 code 抓到你自己資料夾裡的
   `AgentQuarter`，Git 或 Node.js 缺了或太舊就用 WinGet 裝，
   build 好啟動辦公室。已經是最新 code 時它會明說、不重
   build。公司資料和設定都不動：

   ```powershell
   irm https://raw.githubusercontent.com/limulidae/AgentQuarter/main/build.ps1 | iex
   ```

   Mac 也可以用 Homebrew 從我們放在這個 repo 裡的 tap 安裝
   （Apple Silicon 與 Intel 都支援）——裝好後從「應用程式」
   打開 Agent Quarter，之後 `brew upgrade` 就會更新。公司資料
   在 `~/Library/Application Support/AgentQuarter`，永遠不動。
   App 尚未簽名，第一次開啟仍需要上面的 Gatekeeper 步驟：

   ```bash
   brew tap limulidae/agent-quarter https://github.com/limulidae/AgentQuarter
   brew trust limulidae/agent-quarter
   brew install --cask agent-quarter
   ```

   Debian/Ubuntu（amd64）也可以用我們自己的簽章 apt repo 安裝，
   不用 tar.gz——之後 `apt upgrade` 就會更新，公司資料在
   `~/.local/share/agent-quarter`，永遠不動：

   ```bash
   curl -fsSL https://limulidae.github.io/AgentQuarter/agent-quarter-archive-keyring.gpg | sudo tee /usr/share/keyrings/agent-quarter-archive-keyring.gpg >/dev/null
   echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/agent-quarter-archive-keyring.gpg] https://limulidae.github.io/AgentQuarter/apt stable main' | sudo tee /etc/apt/sources.list.d/agent-quarter.list
   sudo apt update && sudo apt install agent-quarter
   ```

裝好後執行 `agent-quarter`（或在應用程式裡開 Agent Quarter）。
想開機自動啟動：`systemctl --user enable --now agent-quarter`
（unit 預設停用，安裝不會自動啟動任何東西）。

3. **把你的 AI 訂閱全部接上來——有幾個接幾個。** 精靈把所有服務列成
   勾選清單：Claude Code、Codex、GitHub Copilot、Grok Build、OpenCode、
   API 金鑰（OpenAI、Anthropic、Gemini、Meta Model API、Llama API、OpenRouter）、公司自己的 AI
   server，或先選 **示範模式** 逛逛。把你已經付費的全部勾起來；訂閱制
   按一下就連接（不用貼金鑰），API 服務才需要貼金鑰。接著選新員工的
   **預設大腦**。之後「AI 服務」分頁有同一組卡片，誠實顯示狀態
   （已驗證可用／已加入但未驗證／測試失敗／已安裝尚未加入／找不到
   程式——沒有證明就不會寫已連接）、測試按鈕、哪些員工在用，隨時可
   加入或移除，也能在組織設定幫不同員工選不同的大腦。訂閱的 model
   名單隨時在變，所以清單是即時向你的帳號查的（API 服務用 `GET /models`），快取五分鐘，
   隨時可按服務卡片或員工 model 選擇器裡的「更新 model 清單」重新查；
   選擇器開啟時若清單過期也會自動重查。員工選的 model 若從名單消失，
   會跳警告並給最接近的替代選項——設定絕不會被偷偷換掉。
4. **建立你的公司。** 選一個起步團隊（個人、小公司、新聞部、軟體團隊
   或空白），取好公司名字，就進到你的 3D 辦公室了。改名字、加部門、
   開樓層，然後派第一件工作。

**第一次設定在本機，遠端登入在之後。** 你的辦公室住在自己的
電腦裡，不在雲端，所以第一次設定必須在那台電腦完成：AI 訂閱
在那台登入，辦公室的鑰匙也在那裡自動產生。鑰匙的作用是確保
只有你能核准 AI 員工的工作（寄信、改程式）——不是電腦上的
其他程式，也不是找到網址的陌生人。啟動檔會用它自動幫你登入，
平常你不用打它。如果你在設定完成前打開辦公室網址，會看到
「第一次設定」頁面，把上面這些步驟講清楚。

**用手機進辦公室。** 設定完成後，在電腦打開辦公室，點
**連接手機**，用手機相機掃 QR code（或在手機打開網址、輸入
六位數字）。代碼只能用一次、五分鐘失效；手機之後用自己的
session 保持登入，隨時可以在同一個**連接手機**面板移除。
你的主鑰匙永遠不離開電腦，而且已配對的手機不是主鑰匙：它
可以看辦公室、派任務、核准工作、跑主動巡邏、改組織圖，但
不能幫另一台裝置配對、移除其他裝置、打開設定、匯出／匯入
整間公司，或連接／斷開／測試 AI 服務——那些需要電腦上的
主鑰匙。

光配對不會把辦公室放到網路上，也不會讓辦公室變成隨時隨地
都連得到。手機必須連得到辦公室的網址——同一個網路、
VPN/Tailscale，或你自己的 reverse proxy／網域。如果你已經有
這種網址，在**連接手機 → 我的辦公室網址**貼一次、按
**儲存網址**就好：辦公室只放行那個確切網址（不用改 config；
子網域和仿冒網址照樣拒絕），QR code 也會用它，
**測試我的網址**可以確認它有回應。移除網址會立刻切斷那條
路，包含已連接手機的即時連線。在外面連回來最安全的方式是
VPN 或 Tailscale；如果你用公開網域掛出去，鑰匙和配對就是
擋住其他人的門鎖，千萬不要分享。

**你的 key 只留在你的電腦上。** 它只存在本機檔案（`config.local.json`），
不會上傳或分享，只會送到你選的那家 AI 服務商。隨時可以在設定裡移除；
中斷連接服務會把 key 從該檔案刪掉，格式更新留下的舊設定備份也會在
下次啟動時把 key 拿掉，移除的 key 不會留在複本裡。
示範模式完全不用 key——所有員工都只會給清楚標示的假回覆，也不會真的寄出任何東西，可以先安心探索再花錢。示範是獨立的開／關開關：開或關都不會動到你的真服務、金鑰、預設大腦或任何員工的大腦。加入第一個真的 AI 服務時，示範模式會自動關閉；之後刻意再打開示範模式，編輯服務也不會把它偷偷關掉，橫幅會直接提供「關掉示範模式」。

> **Windows / Mac 第一次跳警告？** 目前版本還沒有付費的
> Microsoft/Apple 簽章，所以 Windows SmartScreen 可能顯示
> 「Windows 已保護您的電腦」（按**其他資訊 → 仍要執行**），
> macOS 可能拒絕第一次開啟：macOS 15 以上到**系統設定 →
> 隱私權與安全性**往下捲，按**仍要打開**再確認（那裡按右鍵→
> 打開已經沒用了）；舊版 macOS 在 `Agent Quarter.app` 上按右鍵
> → **打開** → **打開**。這是未簽章開源軟體的正常一次性確認。

### 你的公司存在哪裡、升級怎麼運作

你的公司、設定和鑰匙**不在**程式資料夾裡，而在使用者資料
資料夾——Windows `%APPDATA%\AgentQuarter`、Mac
`~/Library/Application Support/AgentQuarter`、Linux
`~/.local/share/agent-quarter`——log 在裡面的 `logs`，備份在
`backups`。員工寫的檔案在你家目錄的 `Agent Quarter Files`（除非你
幫他們指定了資料夾）；從 0.4.1 或更早更新時，第一次啟動會搬過去。
**升級只要把程式資料夾換成新版下載、再點兩下**：
員工、部門、巡邏、已連接服務和鑰匙全部自動保留。資料格式若
有更動，第一次啟動會逐步自動更新、先備份舊格式，並顯示白話
提示；出任何問題都會停下來，你的原始資料原封不動。用舊版
程式開新版資料會被拒絕並說明原因，不會把資料弄壞。

**從 0.1.0 來的話**：那一版把公司放在 `data/`、設定放在
`config.local.json`，兩個都在*它自己的資料夾裡*——所以新版
第一次啟動前**不要**刪掉舊資料夾。把舊資料夾放在新下載旁邊，
啟動新版一次：旁邊的舊公司會被找到並複製到使用者資料資料夾
（舊資料夾原封不動），啟動視窗也會說明。如果旁邊有好幾個舊
資料夾，它會列出來而不是亂猜；那就自己把要的那個的 `data`
內容和 `config.local.json` 複製到使用者資料資料夾。等辦公室
打開、公司都在，再刪舊資料夾。
