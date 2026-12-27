# 使用 Agent Quarter

[← 回 README](../README.zh-TW.md) · [English](guide.md)

## 組織設定：幾層樓、幾個部門、誰在哪個部門

全部在 Web UI 的「**組織設定**」分頁，不用改 JSON：

- **樓層**：由部門的「樓層」欄位決定。把部門設到一個新的樓層數字（例如 4），就等於開了新樓層；3D 辦公室的樓層切換器會自動出現 4F。把部門搬樓層，部門裡的員工一起搬。
- **部門**：新增／編輯／刪除部門，設定名稱、樓層、說明，以及「機密部門（只准內部 model）」。刪除部門會連同裡面的員工一起刪，刪之前會跳確認並列出所有人；有員工任務執行中時會擋下。
- **員工**：新增／編輯／刪除員工，設定姓名、職稱、部門、**主管（匯報線）**、預設 model、允許使用的 model、備援 model、工作目錄。刪除主管時，下屬自動改向其主管匯報。
- 組織圖、3D 辦公室、部門卡片即時反映所有變更，設定存在本機 `data/state.json`（已 gitignore）。完成任務超過最新 500 筆會封存到同資料夾的 `data/task-archive.jsonl`——不會刪除任何東西，任務搜尋仍找得到——巡邏跑再久辦公室也不會變慢。
- **匯入／匯出**：組織設定分頁可以匯出 JSON（部門／員工／model 目錄／routines，不含 endpoint 與金鑰）備份或搬到另一台電腦，再匯入還原。匯入時本機已設定的 endpoint 會保留。員工不在匯入內容中的巡邏會被略過並在結果中列名（刪除員工／部門時會停用其巡邏，所以自己的匯出檔一定能再匯入）；舊匯出檔裡的 `setup-model` 大腦會改派到已連線的服務大腦（或預設／示範大腦），同樣會在結果中說明。會讓進行中任務（排隊/執行/待批准）失去員工或部門的匯入會被拒絕；刪除有執行中任務的員工或部門也會被擋。

## Model 與 Adapter

Adapter 是轉接頭：**一種 runtime 一個 adapter**，不是一個 model 一個。員工綁的是 model 目錄裡的一筆設定（adapter + model 名稱），可以隨時換：

| Adapter             | 怎麼跑                                  | 備註                                                                                      |
| ------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `mock`              | 內建假回報                              | 開箱即用，驗證流程                                                                        |
| `claude-code`       | `claude -p {prompt} --model {model}`    | 需安裝並登入 Claude Code                                                                  |
| `antigravity`       | `agy -p {prompt} --model {model}`       | 指令可在本機設定改                                                                        |
| `gemini`            | `gemini -p {prompt} --model {model}`    | 需安裝並登入 Gemini CLI                                                                   |
| `opencode`          | `opencode run {prompt} --model {model}` | 接公司內部 model 的主要路徑                                                               |
| `muse-code`         | `muse exec {prompt} --model {model}`    | Meta Muse Code 訂閱；執行時關閉 Contributor mode（內容不拿去訓練）                        |
| `codex`             | `codex exec {prompt} --model {model}`   | ChatGPT 訂閱（Codex）；workspace-write 沙盒，草稿用 read-only 沙盒                        |
| `copilot`           | `copilot -p {prompt} --model {model}`   | GitHub Copilot 訂閱；model 名稱手動填（沒有可自動讀的清單）                               |
| `grok`              | `grok -p {prompt} --model {model}`      | Grok Build（原 Cursor）訂閱（X Subscription）；舊 `agent` / `cursor-agent` 指令也偵測得到 |
| `openai-compatible` | `POST {endpoint}/chat/completions`      | endpoint 與金鑰只存本機                                                                   |

**Model 路由**（server 端強制）：派工可指定 model，不指定用員工預設；主力失敗自動切備援清單。員工的允許清單、部門的 runtime 限制、機密任務只准內部 model，都在 server 端檢查，違規的指定會直接報錯，不會偷偷換掉。

**不假完成**：Mock 永遠不是隱含備援。真 model 失敗且無真備援成功時，任務以 `failed` 結束並顯示真錯誤。Mock 只在你明確設定（預設/指定/備援清單）時才跑，產出永遠標示 Mock，包含接在真失敗之後的警告。

**CLI 執行**：adapter 經 `cross-spawn` 啟動，Windows 上 npm 安裝的 CLI（如 `gemini.cmd`）可正常叫起。Stdin 關閉（互動式 CLI 快速失敗不卡住），每個 adapter 有可設定 `timeoutMs`（預設 5 分鐘），逾時殺整個 process tree。Server 啟動時，前次程序遺留的執行中任務標記 `interrupted`，不會永遠卡住。

**本機設定**：複製 `config.example.json` 為 `config.local.json`（已 gitignore）改 CLI 指令、工作目錄允許清單（`workspaces`，員工工作目錄必須在清單內）。設定精靈的 API key 只存在這個檔案的 `setup` 區段（永不 commit）；其他金鑰放環境變數，model 目錄只記環境變數名稱。`.env.example` 有範例。**不要把金鑰、公司 endpoint commit 進 repo。**

**CLI 登入變數（`passEnv`）**：AI 程式不會繼承看起來像金鑰的環境變數（避免被 prompt injection 的員工用 `env` 撈金鑰）。如果某個 CLI 是靠環境變數登入——例如 Claude Code 用 `ANTHROPIC_API_KEY`、`gh` 用 `GH_TOKEN`——在 `config.local.json` 該 adapter 底下列出變數**名稱**：`"adapters": { "claude-code": { "passEnv": ["ANTHROPIC_API_KEY"] } }`。只有被點名的變數會從 server 的環境複製過去，而且只給那一個 adapter 的程式；金鑰本身永遠不寫進設定檔。`AQ_*` 名稱一律拒絕（核准 token 絕不能落到 agent 手上），code loader 變數（`NODE_OPTIONS`、`LD_*`、`DYLD_*`）也一樣。`adapters.<kind>.env` 仍可直接設定值。草稿範本會繼承該 adapter 的 `passEnv`，除非自己另外列。

本機存取 token（永遠啟用）：API 需要 token，避免這台電腦上的其他程式——包括被 prompt injection 的 agent 員工——讀待核准草稿或冒用你的名義核准 outward 工作。你平常不會看到它：沒設定 `AQ_TOKEN`（shell 或 start 檔案旁的 `.env`）時，會自動產生一組存進 `data/.session-token`，start 檔案會帶著它開瀏覽器登入一次，之後 session cookie 讓書籤照常能開。腳本可用 `Authorization: Bearer <token>`。未登入打開頁面時，會請你用啟動檔重開或貼上 token。在 shell 設定 `AQ_NO_TOKEN=1`（`.env` 不行）可為受信任的本機腳本關閉它，但要接受自我核准的風險。誠實限制：以你的 OS 使用者身分跑的 agent 讀得到 token 檔——這是縱深防禦，不是沙箱；不信任的工作請放在有沙箱的 CLI/工作區。幫員工填的指定 model 名稱屬於該員工大腦的服務：換大腦會清空它；沒有 model 清單的服務（Claude Code、Gemini CLI）可以直接手打名稱。

**跨站保護**：所有 `/api/*` 路由（含 WebSocket 升級）都檢查 `Host` 與 `Origin`。Host 必須是 `localhost`／`127.0.0.1`／`[::1]`；瀏覽器送來的 `Origin` 必須是 server port 上的本機來源（Vite dev 的 5173 僅在 `AQ_DEV=1` 時允許）。就算沒設 token，惡意網頁也無法透過你的瀏覽器讀任務或替你批准。額外 host／origin 可在 `config.local.json` 的 `allowedHosts`／`allowedOrigins` 放行。

**內部 model 必須先設定**：種子的內部 model 條目未設定（model 名稱空白），透過它們派工會被明確擋下——空名稱會落到 CLI 自己的預設，可能是外部 model。先在 Model 分頁填確切的內部 model 名稱（OpenAI 相容還要 endpoint）。API 也拒絕把內部 model 名稱清回空白。

**「我自己的 AI 服務」／OpenCode 預設不是內部 AI**：網址或 OpenCode 設定可能指向外部供應商，所以機密工作只有在你勾選**「這跑在我自己的機器上，機密工作可以用它」**並填確切 model 名稱後才會用它們。OpenCode 沒填 model 名稱時，一般任務還是能用。

## 主動巡邏與批准

- **Routines**：排程自動派工（收信摘要、GitHub issues、code review、新聞巡邏已內建，預設停用）。「主動巡邏」分頁用看得懂的時間（「平日 9:00」）和視覺選擇器（頻率、時間、星期），原始 cron 只放在進階。時間以**伺服器時區**為準（頁面上會標示；「下次執行」由伺服器計算），因為巡邏就是在那個時間跑。永遠不會跑的排程（反向範圍、2 月 30 日）存檔時就會被拒絕；星期欄位 7 代表星期日。用開關啟用，或在卡片上立刻跑。員工實際能做什麼，取決於他的 runtime 工具（例如 Claude Code 的 MCP 連接器）。
- **批准佇列（兩階段）**：對外動作（寄信、留言、合併、列印）先跑**草稿階段**，員工寫出確切草稿；佇列完整顯示草稿，你批准後才跑**執行階段**，拒絕則結束任務。絕不盲批。每階段都寫 audit log。
- **草稿階段工具限制**（由 runtime 強制，不只靠提示詞）：mock 與 OpenAI 相容呼叫本身沒有工具。Claude Code 草稿唯讀執行：`--tools Read,Grep,Glob,Bash`、`--allowedTools` 只放唯讀工具與唯讀 `gh` 指令（`gh pr view/diff/list/checks`、`gh issue view/list`），讓 code review 草稿看得到 PR，另加 `--disallowedTools Edit Write NotebookEdit WebFetch WebSearch`、`--strict-mcp-config`、`--setting-sources ''`（不載入 user/project/local settings，allow 規則、hooks、plugins 無法放寬草稿）與 `--permission-mode dontAsk`（allowlist 以外一律拒絕；plan mode 對 Bash 不是唯讀，Claude Code 的 classifier 可能放行指令）——allowlist 可用本機設定 `draftReadOnlyTools` 覆寫。副作用：Claude 草稿不再自動載入 `CLAUDE.md`，只存在 Claude `settings.json` 的 API key 草稿也看不到（請改放 `adapters.claude-code.env`；一般的 `claude` 登入仍會讀）。舊 Cursor 指令草稿用 `--mode ask --sandbox enabled`；合併後的 Grok Build 服務在唯讀姿態驗證前，草稿預設擋下。Antigravity、Gemini 與 OpenCode 無法保證工具限制（Antigravity 的 allow 規則在每個模式都優先，plan 也不例外，且沒有已驗證可忽略使用者 settings 的方式；Gemini plan mode 是 preview；OpenCode 權限優先序與 MCP 覆蓋未文件化保證），所以它們的草稿階段**預設擋下**——在 `config.local.json` 設定唯讀的 `draftAdapters.<kind>` 指令，或明確把該 kind 列入 `acknowledgeDraftRisk` 接受風險。幫只有這類 runtime 的員工建立對外任務時會立刻警告，設定精靈也在 Antigravity、Gemini CLI 與 OpenCode 旁註明對外任務需這些額外設定（Claude Code 可直接用）。草稿預設在員工工作目錄跑（有 allowlist 檢查），唯讀工具才有 repo context；設 `draftUseEmployeeWorkspace: false` 可改到 `data/draft-workspaces/` 隔離目錄。
- **執行階段必須證明**：exit code 0 不是對外動作已發生的證據。執行提示詞要求最後一行 `AQ_RESULT: {"performed": true, "evidence": "<連結/id>"}`；沒有 `performed: true`，任務以 `needs_verification` 結束（永遠不標 `done`，也不自動換備援 model 重試，避免動作做兩次）。這是 agent 自報，不是獨立證明——請檢查 evidence，再到批准分頁選「已經發生了 — 標記完成」、「不做了 — 直接關閉」，或（只有確定沒發生時）「重新批准」同一份保留的草稿。示範模式的假草稿永遠不會被照樣執行：接上真的 AI 後批准它，會先寫一份真草稿讓你批准。執行階段中伺服器重啟也會以 `needs_verification` 結束（先確認）；已批准但還在排隊的任務則回到等待批准，因為什麼都還沒開始。如果根本沒有 runtime 能執行（純聊天 API 或示範模式），什麼都不會被嘗試：無工具的候選會被跳過、改用 CLI 備援；否則任務會回到等待批准並產生新的批准，讓你修好設定後重新批准。要讓員工真的能執行，在本機設定放行特定工具，例如 Claude Code：`"args": ["-p", "{prompt}", "--model", "{model}", "--allowedTools", "Bash(gh pr comment *)"]`。
- **每日預算上限**：每位員工、每個部門都能設每日任務上限（組織設定 → 編輯員工／部門；0 = 不限；AI 建築師也能設）。計數是**估計派發次數**，不是 token 計費——服務商不回報每個任務的 token 成本——每個任務、每次交接、對外草稿／執行、每次備援嘗試各算一個，本地午夜重置。用量顯示在員工／部門卡片上，80% 提醒；到上限後新派發（包含巡邏，會跳過並在卡片上寫明原因；批准執行階段則維持待批准）會停下，直到調高上限、允許一次超限，或等明天。管控在主程式、派工給任何 runtime（本機 CLI/API 或經 quarterd／遠端執行的大腦）之前執行，遠端執行同樣計數與受限。上限會跟著匯出／匯入走，今日用量不會。
- **延續 CLI 對話**：一位員工對應一個和他 AI 程式的延續對話，前提是該程式確實支援接續（Claude Code，已用它的 `--help` 查證；Antigravity／Gemini／OpenCode、Demo／API key 與遠端主機大腦則誠實地一件工作一個對話，員工卡片上會標明）。機密工作有自己獨立的對話，交接用接手員工自己的對話，換大腦、換部門或換工作資料夾都會重新開始。卡片顯示進行中／還沒有／不支援，並提供「重置對話」（限主鑰匙）；對話 id 永遠不離開這台電腦。詳見 [docs/cli-sessions.md](./cli-sessions.md)。
- **同一員工一次一件**：派給同一員工的任務（手動、routine、批准執行階段）以 FIFO 排隊，狀態顯示 `queued`，不會同時共用一個資料夾跑兩件。不同員工仍平行。
- **即時更新**：狀態變化經 WebSocket（`/api/ws`，遵守 `AQ_TOKEN`）推送；斷線自動重連，僅在斷線時以 15 秒輪詢備援。更新不會重置 3D 視角或洗掉表單草稿。

## 「完成」只是宣稱，不是證明

派工時選等級——**一般**（預設）、**重要**或**關鍵**。重要和關鍵
工作不能只聽員工說做完了：結果必須附**證據**段落（實際查過的
連結、檔案或指令），還要一位**審查員工**核准才算完成。沒證據就
退回作者並寫明原因；審查退回也一樣，帶著具體理由。每一級的規則
（證據、審查者：自動／主管／指定員工、輪數上限）都在組織設定，
派工時快照到任務上，也可以整體關閉回到舊行為。把大腦標記為
**較弱的大腦**後，它回報完成永遠不能單獨採信，不論哪一級。驗證
的每一輪都計入每日預算和輪數上限，取消也照常有效。詳見
[docs/verification.md](./verification.md)。

## 員工互相 pass 工作

工作不用停在一個人手上。交辦任務時打開**更多選項 → 做完再 pass
給**，選好順序——Cody 修 login bug、Rhea review、Chad 寫 release
note。每位同事在上一位做完後接手，prompt 裡帶著之前的完整對話
（你的交辦、交接筆記、結果摘要），每一跳都是用他自己的大腦真的跑
一次；對外動作的那一跳照樣先寫草稿等你核准，pass 永遠不會繞過
核准關卡。員工自己也能 pass：prompt 會告訴他們可以在結尾用
`AQ_HANDOFF:` 指定同事和要對方檢查什麼，辦公室驗證後才派工。你也
可以在任務詳情裡手動 **Pass 給同事**並留話，AI 建築師也能排流程
（「Cody 修好後給 Rhea review」）。完整對話紀錄——誰 pass 給誰、
什麼時候、留了什麼話——在任務詳情、員工卡片和任務歷史匯出裡都看
得到。鏈會明講停下、不會無限迴圈：最多經過 8 位員工、不准乒乓
來回、機密工作只能 pass 給能用內部模型跑的同事（不行會用白話
拒絕）、取消任何一步就停掉整條鏈。

## 走進你的辦公室

在辦公室分頁點 **走進辦公室**，你就站在樓層裡，用眼睛的高度看：
**WASD / 方向鍵**走動、**拖曳**看四周、**Shift** 加快、**Esc**
離開；手機用搖桿走、拖曳看。在裡面也能用 1F/2F/3F 切換樓層。
每張桌子的螢幕都是活的——沒事時是待機桌面，工作中顯示目前任務、
階段（寫草稿 / 執行中 / 排隊中）和用的大腦，草稿等你核准時變成
琥珀色**等老闆核准**。機密工作螢幕只顯示「機密工作中」，不顯示
標題、更不顯示指令內容。走到員工旁邊按 **E**（或點他），看他的
狀態、任務、大腦、開始時間、最新草稿/結果和例行工作。螢幕顯示
的是真實任務/階段/大腦；CLI 輸出沒有逐字串流，所以它不是即時
終端機。

## 用聊天管公司（AI 建築師）

點 **用 AI 改公司**（或按 Cmd/Ctrl+J），直接講你想改什麼：

- 「建一個新聞部：主管用 Claude、兩個記者用 Grok Build，平日早上 9 點巡邏新聞」
- 「辦公室改成霓虹夜城，屋頂招牌換我的名字」
- 「改成星球的樣子」/「變成城堡」/「我要海盜船辦公室」
- 「把 Kevin 移到工程部，大腦換成 Grok Build」
- 「現在工程部有誰？」

AI 會先提案，在聊天裡顯示預覽差異——新部門、新增員工、主管關係、大腦/model、
巡邏、辦公室設計，甚至派任務/取消任務。你核准之前什麼都不會改；可以取消勾選
個別變更、繼續聊天叫它修計畫，也可以復原上次套用的計畫。每次套用前都會先備份。
AI 永遠不能連接服務、碰 API key、把任何東西標成 internal/機密信任、或核准對外
草稿——那些都還是手動，而且所有手動編輯頁面都照常保留，AI 改不好的就用手改。
示範模式不能做真的計畫，先接上真的 AI 服務。規劃只花一次你選的大腦呼叫，
而且用跟對外草稿一樣的工具限制，所以建築師只能提案。

## 設計你的辦公室

在辦公室分頁按 **🎨 設計我的辦公室** 開啟佈景工作室：六種預設
（暖木小屋、極簡白、霓虹夜城、櫻花季、海洋藍、工業風）加自訂控制
——建築框色、地板材質/顏色、玻璃色調、部門配色、家具風格、植物
多寡、時間氛圍（白天/黃昏/夜晚）、屋頂招牌文字/顏色、地面與樹木
顏色——全部即時 3D 預覽。主題存在本機、包含在設定匯出/匯入裡、
可複製成 JSON 分享；不含任何秘密，無效主題會被拒絕。

建築本身是參數化**積木**，由你（或 AI 建築師）自己組，不是固定
preset 清單：站在什麼上面（花園底座、星球表面、漂浮島、船身、
太空站平台）、屋頂（棚架、玻璃穹頂、城堡雉堞、大尖塔、船帆、
天線與碟盤、開放）、角塔（0–4 座，高度可調）、星環（傾斜/大小/
顏色）、屋頂小尖塔、柱子材質與外殼顏色。所以「改成星球」是星球
表面＋傾斜星環＋玻璃穹頂＋夜晚；城堡是雉堞＋四座石塔；海盜船是
船身＋船帆。樓層、座位、名牌永遠不動，每種造型都照常能用。組好
喜歡的存進**我儲存的設計**（AI 建築師也能存它自己的作品），儲存的
設計會跟著設定匯出/匯入走。積木之外的形狀——真的動物、會動的
機器——做不出來，建築師會老實說，不假裝。

組織圖是聚焦檢視（老闆或你點的人，往下兩層，麵包屑＋上一層），
公司再大也看得清；任務分頁是狀態看板，審核是分組佇列，模型目錄
是 AI 服務 → 進階裡的可搜尋卡片格。

> 服務 logo 僅用於識別相容服務，不暗示背書。所有商標與 logo 屬各公司所有。
