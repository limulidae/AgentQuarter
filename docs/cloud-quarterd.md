# Main program, quarterd, and remote hosts

Status: **both sides shipped and tested end-to-end locally.** An office
can act as the remote server (issue pairing codes, accept quarterd
tunnels, dispatch to host brains, revoke), and a host's quarterd can
register to it. There is no hosted Agent Quarter cloud: going beyond
your own computers needs **your** server/domain with TLS in front of
the office (see "Deployment"). Nothing here pretends a cloud is online.

## Division of labour: main vs quarterd

Agent Quarter is two programs, packaged together at the same version:

|                           | Main program (the office)                                                                                                                                                      | quarterd (background daemon)                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owns                      | UI/server, org chart, tasks, approvals, routines, AI architect, notifications, and all policy (max rounds, task tiering, verification rules, reviewer assignment, budget caps) | Execution, session binding, continuation mechanics, budget counting on the host, deployment gatekeeping                                                                                                         |
| Specifically              | Who works on what, boss approval of outward drafts, whether a completion claim is trusted, scheduling, state                                                                   | Who may use this computer's AI (deployment-mode gate), subscription CLI invocation, draft-phase restrictions, AQ_STATUS parsing/round counting/cancel, CLI probes (version/account/models), the outbound tunnel |
| Runs                      | When the office is open                                                                                                                                                        | In the background, supervised by main; survives closing the browser tab                                                                                                                                         |
| Spawns subscription CLIs? | **Never**                                                                                                                                                                      | Yes — bounded timeout, kill path, secret-stripped environment                                                                                                                                                   |

Mock/demo and API-key brains stay in main: they need no host sign-in.
Every other execution goes through quarterd's one path, in every mode:

- a local task in local-only mode: main → local IPC → quarterd → CLI;
- an architect planning call and a service probe: same IPC;
- a task from a registered remote server: tunnel → quarterd → CLI.

Main never executes a subscription CLI bypassing quarterd policy, and
quarterd never decides org/approval questions. That includes
**verification**: task tiers, evidence rules, and reviewer
assignment are main-program org settings — a completion claim from
any brain (weak models included) does not finalize important or
critical work until main's evidence check and reviewer employee
approve it. quarterd only executes the author/reviewer runs main
queues. See [verification.md](verification.md). The Connect screen
shows quarterd's plain status (running/stopped, version, tasks
running) and can start/stop it. If quarterd is stopped, AI work on
that computer waits and the task says so — nothing runs behind the
boss's back, and nothing is faked.

### Local IPC protocol (main ↔ quarterd)

Newline-delimited JSON over a TCP socket on `127.0.0.1`, ephemeral
port. quarterd writes a discovery file (`data/quarterd.json`, 0600)
with the port and a per-start token; main presents the token in
`hello` before anything else is accepted, and both sides check the
protocol version and app version (packaged together, same version —
a mismatch is refused plainly, never dispatched to). Messages:
`configure` (brain registry from office config), `task`/`result`,
`probe`/`probe-result`, `status`, `register`/`local-only`,
`cancel-all`, `shutdown`, plus `audit` and `heartbeat` from quarterd.
A browser cannot open a raw TCP socket; other local users cannot read
the 0600 token file. A same-user program could — the same trust
boundary as the office session-token file (defense in depth, not a
sandbox). Main supervises the daemon it spawned (auto-restart with
backoff, parent-death watchdog) or attaches to one the owner started
standalone; either way there is one quarterd per data directory.

## Deployment modes: who may use this computer's AI

quarterd is the policy gatekeeper for the host's AI agents. Exactly
two modes:

| Mode                     | Who may use this computer's AI                   | Outbound connection                    |
| ------------------------ | ------------------------------------------------ | -------------------------------------- |
| **Local-only** (default) | Only the office on this same computer            | None — quarterd dials nothing          |
| **Remote server**        | The one named remote server the owner registered | quarterd dials out to that server only |

- **Local-only is the default.** A fresh install never connects out,
  and no remote server can register itself or dispatch work. The
  owner must explicitly switch mode. Local-only still runs quarterd
  in the background for the local office — it just dials nothing.
- **Remote means the owner registered this host** to one named server
  by pasting the pairing code that server issued (server address +
  token inside the code — the owner never edits config or types an
  address). Only that authenticated server may dispatch, and only to
  brains allowlisted on this host.
- **Disconnect is instant revoke.** Switching back to local-only in
  the office ("Who can use this computer's AI?") kills the tunnel,
  erases the stored token, and quarterd refuses every further remote
  task — no cooperation from the server needed.
- **The gate is in quarterd itself**, not just the UI: a remote task
  arriving while local-only (or after disconnect) is refused by
  quarterd even if some other program crafted it. Mode changes and
  remote dispatches are written to the audit log (never the prompt).

## The idea in plain words

Your AI subscriptions (Claude Code, Grok Build (formerly Cursor), Antigravity…) are signed
in on your own computer, and that login cannot move to a cloud
server. So the remote office borrows them the cloudflared way:

```
┌─────────────────────────────┐         ┌──────────────────────────────┐
│ Your computer (host)        │  dials  │ Remote office (server)       │
│  quarterd ──────────────────┼── OUT ─►│  org chart, tasks, approvals │
│  Claude Code / Grok Build / …   │◄─ tasks │  dispatches work down tunnel │
│  (signed in, stays here)    │ results►│                              │
└─────────────────────────────┘         └──────────────────────────────┘
```

- quarterd **dials out**; no inbound port opens on the host, no port
  forwarding, works behind NAT/home routers.
- The remote office sends a task down the tunnel; quarterd runs it
  with the locally signed-in CLI and returns the result.
- **Subscription logins never leave the host.** Only the prompt and
  the result cross the tunnel.
- Same repository, same release train: quarterd ships with the office
  package, the protocol is versioned (`QUARTERD_PROTOCOL_VERSION`).

## The remote-server side (an office acting as the server)

In the office's Connect screen, **"Use another computer's AI here"**:

1. The boss (master key only — a paired phone cannot) names the
   computer and generates a pairing code. The code carries this
   office's name, the `wss://` tunnel address derived from the saved
   office web address, and a fresh long-lived per-host token. The
   token is stored only as a SHA-256 hash (`data/remote-hosts.json`,
   0600, outside company backups); the code is shown once.
2. On the host, the owner pastes the code under "Who can use this
   computer's AI?" and quarterd dials in to `/quarterd`.
3. The host's brains appear in the catalog as **remote-host brains**
   (`Claude Code · Home desktop (remote)`; the host's demo brain
   stays labeled mock/pretend). Employees are assigned them like any
   brain; dispatch routes through the tunnel and the result returns
   as the task result.
4. The hosts list shows each computer **online / offline / waiting**
   from tunnel heartbeats — offline is shown honestly, and dispatch
   to an offline host fails plainly right away (never silently
   queued, never faked; the employee's fallback brains still apply).
5. **Revoke** drops the tunnel, invalidates the token, removes the
   brains, and employees who pointed at them fall back to the demo
   brain with an audit note. A revoked/wrong token reconnecting is
   rejected and quarterd stops retrying.

Without a saved office web address, a generated code points at
`ws://127.0.0.1:<port>/quarterd` and is labeled as working only on
this same computer (local testing). An `http://` LAN address is
refused for pairing: remote tunnels must be encrypted (`wss://`), so
the token and task text never travel in plain text.

## Protocol v1 (`quarterd/protocol.ts`)

One WebSocket, JSON messages:

| Direction     | Message     | Meaning                                                                                          |
| ------------- | ----------- | ------------------------------------------------------------------------------------------------ |
| host → remote | `hello`     | protocol version, host id, pairing token, brain allowlist, version, capabilities, outward policy |
| host → remote | `heartbeat` | liveness + how many tasks are running                                                            |
| remote → host | `task`      | task id, brain id, prompt, optional model, phase (draft/execute), outward flag + approval id     |
| host → remote | `result`    | ok/output/error for that task id                                                                 |

The server verifies the hello token (hashed, timing-safe) and
protocol version before dispatching anything, and closes the socket
on a bad token (4401), wrong version (4402), or revoke (4403).
Heartbeats stop → the host is marked offline and its pending tasks
fail honestly. Use `wss://` beyond localhost; quarterd refuses plain
`ws://` to non-local addresses.

Draft-phase work is only sent to hosts advertising the `phase`
capability; there, quarterd runs it with the host's restricted draft
template or refuses — a draft never runs unrestricted on the host.

## Security model

- **Token auth now, mTLS documented next.** Each host gets a pairing
  token issued by the office; quarterd presents it in `hello`.
  Tokens are per-host, stored hashed server-side, and revocable.
  Mutual TLS (host client certificate) is the planned hardening for
  a public cloud offering; the protocol leaves room for it without a
  version break.
- **Brain allowlist is host-side.** quarterd only runs brains the
  host owner registered locally (joined CLI services + the labeled
  demo). A remote request for any other brain is refused.
- **Outward actions can never self-approve.** A task flagged
  `outward` is refused unless the host policy explicitly allows
  outward work _and_ the task carries the boss-side approval
  reference recorded when the boss approved the exact draft. The
  default host policy refuses outward work through the tunnel
  entirely, and the server says so before dispatching. A compromised
  remote server cannot send as the boss through quarterd.
- **Confidential work stays internal.** Remote-host brains are never
  marked internal, so confidential tasks/departments refuse them in
  routing — the prompt would leave the office for another computer
  and an external subscription.
- **Host offline is shown honestly.** Heartbeats stop → offline,
  brains unavailable, dispatch fails plainly or falls back to the
  employee's other brains (API-key brains run in main and need no
  host). It never pretends the subscriptions are reachable.
- **Personal use only.** quarterd lends _your_ subscriptions to
  _your_ office. Lending subscription quota to other people breaks
  the providers' terms; a multi-user cloud means each user runs
  their own quarterd, or uses API keys.

## Deployment: you provide the server, domain, and TLS

There is no Agent Quarter cloud to sign up for. To use a host from
another network, **you** provide:

1. A server (or your own computer) running the office, reachable at
   a domain you control, e.g. `https://office.example.com`.
2. TLS in front of it (your reverse proxy / tunnel / VPN terminates
   `https://` and forwards to the office's `127.0.0.1:4600`,
   WebSocket upgrade included — the tunnel path is `/quarterd`).
3. That address saved in the office under **Connect phone → My
   office web address**, so pairing codes derive
   `wss://office.example.com/quarterd` and the Host/Origin guard
   admits exactly that host.

Then generate a pairing code in the office and paste it on the host.
Until you set that up, the supported way to reach your office from a
phone remains your own domain/tunnel/VPN plus **Connect phone**
pairing, and remote-host pairing codes are same-computer only.

## Running quarterd by hand

Most owners never do: the office starts and supervises quarterd, and
the Connect screen shows its status and start/stop. Standalone, the
same daemon:

```sh
# Local-only (default): background daemon for this computer's office,
# dials nothing out
npm run quarterd

# Register to the remote server that issued this pairing code
AQ_QUARTERD_PAIRING=<pairing code> npm run quarterd

# Explicit form of the same registration
AQ_QUARTERD_URL=wss://office.example.com/quarterd \
AQ_QUARTERD_TOKEN=<redacted>
npm run quarterd
```

Optional `AQ_QUARTERD_CONFIG` points at a JSON file registering extra
CLI brains (never commit it — it names your local programs):

```json
{ "brains": { "my-cli": { "command": "my-cli", "args": ["{prompt}"], "cwd": "/path/to/work" } } }
```

Without joined services or a config file only the clearly-labeled
demo brain is offered remotely, which spends no quota. CLI brains
reuse quarterd's runner: bounded timeout, kill path, secret-stripped
environment, draft restrictions.

## What remains

1. A hosted offering would need a real server/domain operation,
   account system, and mTLS — deliberately not faked here.
2. Per-host task audit view in the office UI (audit entries exist;
   no dedicated page yet).
3. Physical Windows/Mac verification of the packaged daemon spawn
   (CI smoke-tests the bundle; same caveat as the office itself).

---

## 中文摘要

分工：**主程式是辦公室**（UI/server、組織圖、任務、批准、主動巡邏、
AI 建築師、通知、預算，以及所有政策：輪數上限、任務分級、驗證規則、
審查者指派）；**quarterd 是背景程式**，負責這台電腦上的
AI 執行——誰能用這台電腦的 AI（部署模式把關）、訂閱 CLI 呼叫、
draft 限制、continuation 機制（標記解析、輪數計數、取消）、host
預算計數、CLI 探測、隧道連線。重要／關鍵工作的「完成」宣稱不算數，
要經主程式的證據檢查和審查員工核准才完成（見 verification.md）。主程式永遠不自己 spawn 訂閱 CLI：
本機任務、建築師規劃、版本/帳號探測都經本機 IPC 請 quarterd 執行，
本機專用模式和遠端模式走同一條執行路徑；mock/demo 和 API key 的腦
留在主程式。quarterd 由主程式監督、在背景跑，關掉瀏覽器分頁也不停；
連接畫面顯示它的白話狀態、可以啟動/停止，它停了 AI 工作就等並且明說。
兩個程式一起打包、同一個版本，版本不符拒絕派工。

雲端版的作法：訂閱登入綁在你自己的電腦，搬不上雲端，所以在 host
電腦跑 quarterd，像 cloudflared 一樣主動往外連到遠端辦公室（不用開
port、不用 port forwarding）。遠端派工下來，quarterd 用本機已登入的
Claude Code / Grok Build 等 CLI 執行，結果傳回去；登入資訊永遠不離開
你的電腦。

遠端 server 那一側也完成了：辦公室的連接畫面「在這裡用另一台電腦的
AI」可以產生配對碼（主鑰匙限定、只顯示一次、token 只存 hash），
貼到另一台電腦後它的 quarterd 連進來，腦出現在目錄裡變成
remote-host 腦，員工可以被指派、派工經隧道往返。主機線上/離線/
等待依心跳誠實顯示；離線派工直接明說失敗，不假裝、不偷偷排隊；
撤銷立刻斷隧道、token 失效、腦移除。錯誤 token 和版本不符會被
拒絕斷線。

部署要你自己提供 server/網域/TLS：辦公室前面要有你的 https 網址
（反向代理/tunnel/VPN，含 WebSocket），存進「我的辦公室網址」後
配對碼才會產生 `wss://你的網域/quarterd`。沒有網址時配對碼只能用在
同一台電腦（本機測試，會明說）；http 區網網址會被拒絕，因為隧道
必須加密。**沒有 Agent Quarter 託管雲端**，不會假裝有。

安全規則：配對 token 認證（mTLS 是下一步）；只能跑 host 本機登記過
的腦；對外動作預設拒絕，需要老闆核准紀錄加 host 政策允許，遠端不能
自己核准自己；機密工作不走 remote-host 腦；個人使用定位不變——借
自己的訂閱給自己的辦公室可以，借給別人違反訂閱條款，多人雲端是
每人自己的 quarterd 或 API key。
