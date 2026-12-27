# 架構與開發

[← 回 README](../README.zh-TW.md) · [English](architecture.md)

## 給工程師

Agent Quarter 把一群 AI agent 組成一間公司：漂亮的 3D 辦公室（多樓層、部門隔間、員工狀態）、完整組織圖（老闆 → 幕僚長 → 部門主管 → 員工），每個員工可以接不同 model——商用 CLI（Claude Code、Grok Build（原 Cursor）、Antigravity、Gemini CLI、Muse Code、Codex、GitHub Copilot）、OpenCode，或公司內部的 OpenAI 相容 endpoint。員工會主動巡邏（收信、GitHub issues、bug system、code review、新聞），對外動作（寄信、留言、合併、列印）先進批准佇列。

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

## 主程式與 quarterd：分工

Agent Quarter 是兩個程式，一起打包、同一個版本：

|                            | 主程式（辦公室）                                                                                                             | quarterd（背景程式）                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 負責                       | UI/server、組織圖、任務、批准、主動巡邏、AI 建築師、通知，以及所有政策（輪數上限、任務分級、驗證規則、審查者指派、預算上限） | 執行、session 綁定、continuation 機制、host 預算計數、部署把關：誰能用這台電腦的 AI、訂閱 CLI 呼叫、CLI 探測、隧道連線 |
| 何時跑                     | 你打開辦公室時                                                                                                               | 在背景跑，由主程式監督；關掉瀏覽器分頁也不會停                                                                         |
| 會自己 spawn 訂閱 CLI 嗎？ | **不會**——透過本機 IPC 請 quarterd 執行                                                                                      | 會，帶 draft 限制、timeout、清除秘密的環境                                                                             |

Mock/demo 和 API key 的腦留在主程式（不需要 host 登入）。其他所有執行——本機專用模式的本機任務、建築師規劃、版本/帳號探測、已註冊遠端 server 派來的工作——都走 quarterd 同一條執行路徑。連接畫面會顯示 quarterd 的白話狀態，也可以啟動/停止它；它停了，這台電腦的 AI 工作就會等，並且明說。

辦公室也可以**當**遠端 server：在連接畫面產生配對碼，貼到另一台電腦，那台電腦的 quarterd 就會透過加密隧道連進來（需要你自己的 https 網域/TLS 擋在辦公室前面——Agent Quarter 不會幫你架雲端）。它的腦會出現在這裡變成 remote-host 腦；線上/離線誠實顯示，撤銷會立刻斷隧道、配對失效。見 [docs/cloud-quarterd.md](./cloud-quarterd.md)。

## 架構

```
shared/types.ts     前後端共用型別
server/
  index.ts          Fastify API（只綁 127.0.0.1）+ 靜態前端
  dispatch.ts       派工、批准、fallback、狀態更新
  routing.ts        model 路由與政策（允許清單/機密/部門限制）
  adapters.ts       腦的派工：mock/API 在主程式、CLI 經 quarterd IPC、遠端經隧道
  quarterdManager.ts 監督 quarterd、本機 IPC client（主程式側）
  remoteHosts.ts    本辦公室當遠端 server：配對、隧道驗證、host 的腦
  scheduler.ts      cron routines
  store.ts          JSON 檔案儲存（data/state.json）
  seed.ts           種子公司（3 層樓、9 部門、20 員工）
  config.ts         本機設定與工作目錄允許清單
  security.ts       API 與 WebSocket 的 Origin/Host 檢查
  setup.ts          首次設定精靈：key 儲存、連線測試、起步模板
src/
  App.tsx           辦公室/組織圖/任務/巡邏/批准/Model/組織設定
  Office3D.tsx      Three.js 3D 辦公室（樓層切換、部門 pod、員工狀態）
quarterd/           背景程式：CLI runner、draft 政策、本機 IPC、隧道 client
tests/              單元 + 端到端測試（含 quarterd 背景程式與遠端 host）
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
- CLI adapter 是「一次派工、等結果」，不是常駐 session；員工狀態是 idle/working/waiting/error，沒有逐字串流畫面。
- 沒有登入系統，靠 localhost 綁定、Origin/Host 檢查與可選 token；不要把 port 暴露到區網或公開網路。支援版本與私下回報漏洞的方式見 [SECURITY.md](../SECURITY.md)。
- 每層 3D 最多畫 8 個部門 pod，更多部門在下方卡片與組織圖看。
- Routines 是定時巡邏，不是 webhook 即時觸發。

## Roadmap

- SQLite 儲存、CLI 串流輸出
- 員工常駐 session 與跨部門交接（任務自動轉派）
- 預算/額度追蹤、部門政策編輯 UI（runtime 允許清單）
- 桌面 App 打包（免裝 Node）
- 託管雲端辦公室（目前由你提供 server/網域/TLS，辦公室當你自己 host 的遠端 server，見 [docs/cloud-quarterd.md](./cloud-quarterd.md)）；公開服務用的 mTLS 強化
