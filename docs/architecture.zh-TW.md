# 架構與開發

[← 回 README](../README.zh-TW.md) · [English](architecture.md)

## 給工程師

Agent Quarter 把一群 AI agent 組成一間公司：漂亮的 3D 辦公室（多樓層、部門隔間、員工狀態）、完整組織圖（老闆 → 幕僚長 → 部門主管 → 員工），每個員工可以接不同 model——商用 CLI（Claude Code、Codex、GitHub Copilot、Grok Build（原 Cursor））、OpenCode，或公司內部的 OpenAI 相容 endpoint。員工會主動巡邏（收信、GitHub issues、bug system、code review、新聞），對外動作（寄信、留言、合併、列印）先進批准佇列。

設計前提：**在本機跑，不需要 Docker / VM**，只要 Node ≥ 20 和你想用的 agent CLI。Server 只綁 `127.0.0.1`。

### 快速開始（終端機）

```bash
npm install
npm run build
npm start
# 打開 http://127.0.0.1:4600
```

`start.bat`／`start.command`／`start.sh` 做的就是這件事（檢查 Node ≥ 20、
相依套件自上次安裝後有變更就重新安裝、原始碼自上次建置後有變更就重新建置），
並在 server 回應後自動打開瀏覽器。設定 `AQ_NO_OPEN=1` 可跳過打開瀏覽器
（以及失敗時的按 Enter 暫停）——CI 就是這樣在 Windows 上 smoke test
`start.bat`、在 macOS 上 smoke test `start.command`。

開發模式（前端熱更新，API 與 WebSocket 代理到 4600；`npm run dev` 會用 cross-env 設定 `AQ_DEV=1`，讓 Origin 檢查放行 Vite 來源——正式 `npm start` 不會）：

```bash
npm run dev        # 終端機 1：後端
npm run dev:web    # 終端機 2：前端 http://127.0.0.1:5173
```

第一次啟動會用種子資料建立公司：3 層樓、9 個部門、20 位員工。UI 預設英文，右上角可切繁體中文（本機保存）。種子公司預設英文；第一次啟動前設 `AQ_LOCALE=zh-TW` 可用繁中種子，舊資料不受 locale 影響。部分種子員工用 Mock adapter，不用金鑰就能派工看流程；把員工 model 換成真 runtime 就開始真派工。

### 首次設定 API

設定精靈由本機 API 支撐（與所有 `/api/*` 路由相同的 Origin/Host 檢查與存取 token）：

| Endpoint                         | 功能                                                                                                                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/setup/status`          | `{ configured, demo, hasRealService, provider?, model?, keyMasked?, companyName? }`——key 永遠只顯示最後 4 碼                                                                                                                                                             |
| `POST /api/setup/save`           | 儲存 provider（`openai`／`anthropic`／`gemini`／`openrouter`／`custom`／`cli`／`demo`）、key、base URL 與 model。key 只寫入 `config.local.json`（支援時 mode `0600`），永不進 `data/state.json` 或匯出檔。建立/更新 `setup-model` 目錄條目，並把 mock 預設員工移到它上面 |
| `POST /api/setup/test`           | 微型 chat completion 探測（可用未儲存的 key）；回 `{ ok }` 或白話錯誤訊息                                                                                                                                                                                                |
| `POST /api/setup/apply-template` | 用起步模板（`solo`／`small-business`／`newsroom`／`software`／`blank`）取代組織並設定公司名；model 目錄保留，進行中任務會擋下取代                                                                                                                                        |
| `DELETE /api/setup/key`          | 移除已存的 key；設定回到未設定，setup-model 員工回到 mock                                                                                                                                                                                                                |

Anthropic 與 Gemini 走它們的 OpenAI 相容 endpoint
（`https://api.anthropic.com/v1`、`https://generativelanguage.googleapis.com/v1beta/openai`）；
OpenAI 用 `https://api.openai.com/v1`，OpenRouter 用 `https://openrouter.ai/api/v1`。
任何一家都可以用自訂 base URL 覆寫（例如公司內部 endpoint）。

## 誰來執行 AI

辦公室自己從不為任務啟動訂閱的程式。它對已登入的 AI 的所有要求，都走
同一個模組 `server/ai`，交給 [AnyOwl](anyowl.zh-TW.md)：使用者自己的
程式，安裝後允許一次。AI 能做什麼，由使用者在 AnyOwl 的頁面決定。
辦公室用 `127.0.0.1` 連它，先證明是使用者的 AnyOwl，再用一個 token。

AnyOwl 能為辦公室執行哪些 AI，寫在一張清單裡：`shared/anyowl.ts` 的
`ANYOWL_AI`。認得但不在清單裡的 AI 會被明確拒絕，屬於它的東西全都
留著。加上那一行，它就回來了。

所有政策都留在辦公室：批准、輪數上限、任務分級、驗證規則、審查者和
預算上限。Demo 和 API key 的大腦留在主程式，因為不需要登入。

人在外面時，用的是辦公室本身（配對手機，或你自己的通道）。AnyOwl 永遠
不會對外開放。

## 後端、協議、辦公室

同一個 repo 裡的三個部分：

- **後端**（`server/`）管公司。它自己的頁面是管理頁（`src/`，在
  `/manage`），用的是內部的 `/api`。
- **辦公室協議**（`protocol/`）是公開的，有版本。約定寫在
  [`protocol/SPEC.md`](../protocol/SPEC.md)；後端在 `/office/v1` 提供，
  文字在 `/office/v1/spec`。
- **3D 辦公室**（`office/`，在 `/`）是它的其中一個客戶端，沒有別的管道
  拿資料。

撐住這個結構的規則，每條都有測試：

- `office/`、`ui/`、`protocol/` 不引用任何後端程式
  （`tests/office-boundary.test.ts`，加上一條 lint 規則）。
- 別人做的辦公室不受信任。它有自己的鑰匙（`server/office/keys.ts`；只存
  雜湊值，在 `data/office-keys.json`），而且只認鑰匙：別的位址來的頁面，
  cookie 不算。畫面資料一個欄位一個欄位組出來
  （`server/office/snapshot.ts`），狀態裡新增的欄位不會自己流出去。
- 拿鑰匙的辦公室派的工作，只要 AI 有工具就先寫草稿（`server/dispatch.ts`
  的 `mayActOutward`）。協議裡沒有「核准」這個請求。
- 規格和型別寫的一樣（`tests/office-spec.test.ts`）。

第 1 版只增加。會弄壞辦公室的改動，就變成並存的第 2 版。

## 架構

```
shared/types.ts     前後端共用型別
server/
  index.ts          Fastify API（只綁 127.0.0.1）+ 靜態前端
  dispatch.ts       派工、批准、fallback、狀態更新
  routing.ts        model 路由與政策（允許清單/機密/部門限制）
  adapters.ts       提示詞與腦的派工：mock/API 在這裡、已登入的 AI 經 ai/
  ai/index.ts       唯一知道誰在執行已登入 AI 的地方
  ai/anyowl.ts      AnyOwl：連線、提問、停止、對話
  oldExecutor.ts    結束 0.4 版可能留在背景的程式
  workFolders.ts    把員工的資料夾搬出資料目錄
  scheduler.ts      cron routines
  store.ts          JSON 檔案儲存（data/state.json）
  seed.ts           種子公司（3 層樓、9 部門、20 員工）
  config.ts         本機設定與工作目錄允許清單
  security.ts       API 與 WebSocket 的 Origin/Host 檢查
  setup.ts          首次設定精靈：key 儲存、連線測試、起步模板
  office/           辦公室協議：連線、鑰匙、辦公室看得到什麼
protocol/
  SPEC.md           約定本身。光看它就能做出辦公室
  v1.ts, client.ts  同樣內容的型別，加上一個小客戶端
  look.ts           顏色和建築
office/             3D 辦公室（/）：OfficeApp.tsx、Office3D.tsx、走動、佈景工作室
src/                管理頁（/manage）：員工、任務、巡邏、批准、AI、組織
ui/                 兩個頁面共用：文字、圖示、樣式、上方列、鈴鐺
examples/           可以拿來改的辦公室
tests/              單元 + 端到端測試（anyowl-real.mjs 用真的 AnyOwl 和 AI 程式）
```

前端經 WebSocket 接收即時狀態，僅斷線時 15 秒輪詢。

## 測試

```bash
npm test           # 單元測試
npm run typecheck
npm run build
```

## MVP 限制（誠實版）

- 儲存是 JSON 檔案，單機單人夠用；多人同時編輯、大量歷史任務需要換 SQLite（`store.ts` 介面已隔離，roadmap 用 `node:sqlite`，不加原生依賴）。
- 訂閱大腦每位員工有一個延續的對話，但辦公室沒有逐字串流畫面；員工狀態是 idle/working/waiting/error。
- 沒有登入系統，靠 localhost 綁定、Origin/Host 檢查與可選 token；不要把 port 暴露到區網或公開網路。支援版本與私下回報漏洞的方式見 [SECURITY.md](../SECURITY.md)。
- 每層 3D 最多畫 8 個部門 pod，更多部門在下方卡片與組織圖看。
- Routines 是定時巡邏，不是 webhook 即時觸發。

## Roadmap

- SQLite 儲存、CLI 串流輸出
- 員工常駐 session 與跨部門交接（任務自動轉派）
- 預算/額度追蹤、部門政策編輯 UI（runtime 允許清單）
- 桌面 App 打包（免裝 Node）
- 託管雲端辦公室（目前辦公室是自架）；公開服務用的 mTLS 強化
