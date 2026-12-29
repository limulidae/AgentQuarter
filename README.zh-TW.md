# Agent Quarter

[English](README.md) | **繁體中文**

[![CI](https://github.com/limulidae/AgentQuarter/actions/workflows/ci.yml/badge.svg)](https://github.com/limulidae/AgentQuarter/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)

**你的 AI 公司，跑在你自己的電腦上。**

把你已經付費的 AI 訂閱聘成員工——部門、樓層、真正的組織圖、
主動巡邏、對外動作先經你核准。每個員工可以用不同的大腦。

![Agent Quarter 3D 辦公室](docs/screenshot.png)

[專案首頁](https://limulidae.github.io/AgentQuarter/) · [English](README.md) · [更新紀錄](CHANGELOG.md)

## 一行安裝

**Windows**（PowerShell）：

```powershell
irm https://limulidae.github.io/AgentQuarter/install.ps1 | iex
```

**Mac**（Homebrew）：

```bash
brew tap limulidae/agent-quarter https://github.com/limulidae/AgentQuarter
brew trust limulidae/agent-quarter
brew install --cask agent-quarter
```

**Debian / Ubuntu**（我們自己的簽章 apt repo）：

```bash
curl -fsSL https://limulidae.github.io/AgentQuarter/agent-quarter-archive-keyring.gpg | sudo tee /usr/share/keyrings/agent-quarter-archive-keyring.gpg >/dev/null
echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/agent-quarter-archive-keyring.gpg] https://limulidae.github.io/AgentQuarter/apt stable main' | sudo tee /etc/apt/sources.list.d/agent-quarter.list
sudo apt update && sudo apt install agent-quarter
```

不想用終端機？到[最新 release](https://github.com/limulidae/AgentQuarter/releases/latest)
下載 Windows、Mac（Apple Silicon / Intel）或 Linux 的點兩下安裝包
——不用 Node、不用 npm、不用 Docker。第一次設定約一分鐘，在你
自己的電腦上完成；訂閱與金鑰永遠不離開這台電腦。
完整安裝、升級、手機配對：[docs/install.zh-TW.md](docs/install.zh-TW.md)

> Windows / Mac 第一次開啟跳警告？安裝包還沒買簽名憑證——
> Windows：**其他資訊 → 仍要執行**；Mac：**系統設定 → 隱私權與
> 安全性 → 仍要打開**（macOS 15+），舊版右鍵 → **打開**。只要一次。

## 你已經付費的 AI，全部接上來

同時連接全部——不同員工，不同大腦：

- **訂閱制：** Claude Code · Grok Build（原 Cursor）· Antigravity ·
  Gemini CLI · Muse Code · Codex · GitHub Copilot · OpenCode
- **API 金鑰：** OpenAI · Anthropic · Gemini · Meta Model API ·
  Llama API · OpenRouter
- **你自己的 server：** 任何 OpenAI 相容端點，包括公司內部 model
  ——可標記為機密工作專用

狀態誠實：沒有真的測試成功，就不自稱「已連接」；model 清單即時
從你的帳號探測。細節：[docs/guide.zh-TW.md](docs/guide.zh-TW.md)

## 好玩，而且可以信任

- **活生生的 3D 辦公室**——多樓層、多部門、每張桌子即時狀態、
  走進去用眼睛的高度巡樓；跟 AI 建築師講話就能改大樓
  （星球、城堡、海盜船…）。
- **員工互相 pass 工作**——修好 → review → 寫說明，完整對話都有紀錄。
- **主動巡邏**——信箱、GitHub issue、bug 系統、code review、新聞，
  照你排的排程跑。
- **沒有你的核准，什麼都不出去**——寄信、留言、merge 都先給你看草稿。
- **「完成」要有證據**——沒做完自動續做，重要工作由更強的 model
  review，弱 model 不能自己給自己打分數。
- **手機就是老闆遙控器**——掃 QR 配對，在手機連得到辦公室的地方核准。
- **隱私優先**——單人、本機優先、只綁 `127.0.0.1`；沒有帳號、
  沒有雲端同步。見 [SECURITY.md](SECURITY.md)。

## 深入了解

- [安裝與升級](docs/install.zh-TW.md)——安裝包、資料位置、手機配對
- [使用你的辦公室](docs/guide.zh-TW.md)——組織圖、model、巡邏、核准、交接、AI 建築師
- [架構與開發](docs/architecture.zh-TW.md)——怎麼做的、測試、誠實的限制
- [AnyOwl](docs/anyowl.zh-TW.md)——你的 Claude 和 Codex 怎麼在這裡工作、你允許什麼
- [Paseo](docs/paseo.zh-TW.md)——其他訂閱怎麼跑
- [驗證](docs/verification.md) · [續做迴圈](docs/continuation.md)
- [貢獻指南](CONTRIBUTING.md) · [安全性](SECURITY.md)

## License

Copyright (C) 2026 Santino Wang。Agent Quarter 採 GNU Affero
通用公共授權條款第 3 版（AGPL-3.0-only），見 [LICENSE](LICENSE)。
改過之後透過網路給別人使用，就必須向使用者提供改過的原始碼。
0.4.1 以前（含 0.4.1）的版本以 MIT 授權發布，維持 MIT。

Agent Quarter 內建
[Paseo](docs/paseo.zh-TW.md)（Apache-2.0，Mohamed Boudra 與貢獻者）；
感謝 Paseo 專案。
