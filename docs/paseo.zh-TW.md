# Paseo 執行器：你的訂閱怎麼跑

[← 回 README](../README.zh-TW.md) · [English](paseo.md)

從 0.4.0 起，Agent Quarter 透過
[Paseo](https://github.com/getpaseo/paseo)
執行你已登入的 AI 訂閱（Claude Code、Grok Build、Antigravity、
Gemini CLI、Codex、GitHub Copilot、OpenCode、Muse Code）——它是
Agent Quarter 內建、幫你管理的背景程式。你不需要另外安裝或設定
Paseo，你的登入也永遠不會離開這台電腦。Demo 和 API key 的大腦仍
在主程式執行。

## 分工

|        | 主程式（辦公室）                                                                                                             | 內建 Paseo daemon（執行器）                                                 |
| ------ | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 負責   | UI/server、組織圖、任務、批准、主動巡邏、AI 建築師、通知，以及所有政策（輪數上限、任務分級、驗證規則、審查者指派、預算上限） | 執行訂閱程式、每位員工的 agent session、取消、timeout，以及下述草稿工具限制 |
| 何時跑 | 你打開辦公室時                                                                                                               | 在背景跑，由主程式啟動與監督；關掉瀏覽器分頁不會停下正在跑的工作            |
| 監聽   | 只綁 `127.0.0.1`                                                                                                             | `127.0.0.1` 的空閒 port，密碼自動產生、以 `0600` 存在資料目錄               |

daemon 的 home 隔離在 `<dataDir>/paseo`，不會碰你自己跑的
Paseo。如果你有自己跑一份（預設 port 6767），Agent Quarter 會在
裝置抽屜裡偵測並告知——然後繼續用自己那份，版本和紀錄永遠不混。
內建版本是固定的（0.4.0 內建 0.22.4），裝置抽屜裡看得到，旁邊
有「重新啟動執行器」按鈕。執行器停了或啟動失敗，AI 工作會等、
並且明說；絕不假裝成功。

## Session

每位員工每個槽位保持一個延續的 Paseo agent——一般與機密是分開
的 agent，機密 agent 在背景跑、從清單隱藏。草稿階段與建築師規劃
刻意用全新的單次 agent（帶草稿限制、用完刪除），所以草稿在你批准
前，絕不可能透過員工的正常 session 行動。詳見
[cli-sessions.md](cli-sessions.md)。

機密工作是從辦公室畫面隱藏，不是被刪除：紀錄存在這台電腦的
Paseo home 裡，能打開那個資料夾的人就能讀。

## 草稿限制是盡力而為

對外動作仍然先產草稿，你批准確切草稿後才會送出。草稿在各程式
自己的唯讀/plan 限制下執行，由執行器挑選：

- **Claude Code**：plan mode、停用寫入/bash/網路工具、讀取工具
  禁讀憑證檔案，加上「未列出工具一律拒絕」的 tool policy。
- **Codex**：唯讀 sandbox、關閉批准、停用網路搜尋。
- **OpenCode**：plan mode，編輯/bash/網路權限拒絕。
- **Antigravity、Grok Build、Gemini CLI、Copilot、Muse Code**：
  該程式的 plan/strict mode（執行時向 provider 查證），加上未列出
  工具一律拒絕。沒有這種模式時，草稿會被**擋下**——除非你在
  `config.local.json` 的 `acknowledgeDraftRisk` 明確列出該
  adapter，接受風險。
- **Demo / API key 大腦**本身沒有工具。

這是盡力而為，不是沙箱：執行靠 provider 自己的模式加上 Paseo 的
tool policy，而 tool policy 只決定 provider 送到 daemon 的權限
請求。不遵守自己 plan mode 的程式，草稿階段仍可能行動。所以批准
畫面會誠實標示限制，你也應該讀完每份草稿再批准。草稿的權限請求
永遠不會被自動批准；草稿要求行動會被停下。

執行階段的工作（你派的、或已批准的草稿）無人值守執行：執行器優先
用 provider 的免詢問模式，沒有的話就批准該次執行的權限請求，因為
Agent Quarter 裡面沒有人能回答它們。

## 遠端使用：Paseo relay 配對

預設不對外連線。在「連接手機 → AI 執行器」可以開啟 **Paseo
relay**，配對手機或另一台電腦的 Paseo app，從任何地方使用這台
電腦已登入的 AI。

開啟前先讀：**配對的裝置透過 Paseo 取得這台電腦 AI 的完整控制
權**——可以啟動 agent、讀它們的紀錄（包括機密的）、使用你的
訂閱。只配對你自己的裝置，把配對連結當鑰匙，在同一個抽屜關閉
relay 就能立即撤銷遠端配對。Relay 開關與配對代碼限主鑰匙：
需要在這台電腦操作，不能用已配對的手機。開/關 relay 會寫入
audit log；配對連結本身永遠不記錄。

Relay 取代了舊的遠端主機大腦：另一台電腦的訂閱不再以員工身分
出現在這個辦公室。要用第二台電腦的 AI，請在那台電腦跑 Agent
Quarter（它自己的辦公室），或用 Paseo app 配對那台電腦的 Paseo。

## 從 0.3.x 升級

升級自動完成，遷移前會先備份：

- 公司資料、員工、任務、服務、API key 與設定都保留。
- 遠端主機大腦被移除。原本指向它的員工會退回 demo 大腦並留下
  audit 註記——絕不默默換成另一個真的大腦——請在組織設定給他們
  真的大腦。
- 舊 CLI session id 無法被新執行器接續，session 紀錄會清除；
  員工下一個任務會開始全新的 Paseo agent。
- `config.local.json` 裡舊的 daemon 註冊與草稿指令模板會被移除；
  `acknowledgeDraftRisk` 與 `draftReadOnlyTools` 保留。

**降版**：0.3.x 會拒絕較新格式寫的資料，所以要回去是還原升級前
的備份（遷移時自動建立），不是用舊版打開遷移後的資料。升級之後
做的工作不會在那份備份裡。

## 已知限制

- Claude Code 不能以 root/sudo 執行（它自己的限制，Paseo
  provider 一律會觸發）。請以一般使用者身分跑 Agent Quarter；
  沒這樣做的話，錯誤會明說。
- 草稿限制是盡力而為（見上），不是沙箱。
- 機密紀錄存在 Paseo home（見上）。
- 一份訂閱服務它在這台電腦上的主人；Agent Quarter 永不擷取
  token、冒充官方 client、或合併帳號。

## 感謝與授權

Agent Quarter 採 AGPL-3.0-only 授權（見 [LICENSE](../LICENSE)），
Paseo 維持它自己的授權。Agent Quarter 內建
Paseo（`@getpaseo/cli`、`@getpaseo/client` 及其 `@getpaseo/*`
相依套件，固定 0.22.4），由 Mohamed Boudra 與貢獻者創作，採
Apache License 2.0。下載套件附 Paseo 的授權文字
`PASEO-LICENSE.txt`，並在 `THIRD-PARTY-NOTICES.txt` 附歸屬
說明。感謝 Paseo 專案讓這件事成為可能。
