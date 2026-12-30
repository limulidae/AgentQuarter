# The office protocol, version 1

Agent Quarter runs an AI company on somebody's computer: departments,
employees, and the work they do. **An office is any program that shows
that company.** It can be a web page, a desktop or phone app, a game, a
terminal, or a lamp that turns green. This file is all you need to make
one. You need no code from Agent Quarter.

The division of labour:

- **The backend** (Agent Quarter, a service on the person's computer)
  owns the company. It runs the employees, keeps the rules, and has its
  own management page for adding people, changing roles, AI services,
  and approving work.
- **An office** shows who is there and who is busy. If it is allowed to,
  it also shows results and gives employees work. It never manages the
  company and never approves anything.

How your office looks is entirely up to you: a castle, a spaceship, a
list. Nothing here tells you how to draw.

## Contents

1. [Quick start](#1-quick-start)
2. [Address, key and access](#2-address-key-and-access)
3. [Connecting](#3-connecting)
4. [The picture of the company](#4-the-picture-of-the-company)
5. [Requests](#5-requests)
6. [Errors](#6-errors)
7. [Rules every office follows](#7-rules-every-office-follows)
8. [Limits](#8-limits)
9. [Notes for web pages and native apps](#9-notes-for-web-pages-and-native-apps)
10. [Versions](#10-versions)
11. [Checklist](#11-checklist)

## 1. Quick start

You need two things from the person. They get both on the management
page of Agent Quarter, under **Organization → Offices of your own**:

- the **address**, usually `http://127.0.0.1:4600`. Use its scheme, host
  and port, and forgive a missing `http://` or a slash at the end.
- a **key**, a text that starts with `aqo_`

Then:

1. Open a WebSocket to the address plus `/office/v1`
   (`ws://127.0.0.1:4600/office/v1`; `https` becomes `wss`).
2. Send `hello` with the key.
3. You receive `welcome`, then `office`: the whole company as one object.
4. Every time something changes you receive a whole new `office`. Draw it.

A complete office in 20 lines of JavaScript:

```js
const address = 'http://127.0.0.1:4600'; // ask the person
const key = 'aqo_...'; // ask the person

const socket = new WebSocket(address.replace(/^http/, 'ws') + '/office/v1');
socket.onopen = () => {
  socket.send(JSON.stringify({ type: 'hello', protocol: 1, key, client: { name: 'My office' } }));
};
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.type === 'office') {
    for (const person of message.office.employees) {
      console.log(person.name, person.status, person.work?.title ?? '');
    }
  }
  if (message.type === 'error') console.error(message.error.message);
};
```

## 2. Address, key and access

The person makes one key for each office and decides what it may do. The
key is shown once. The person can take it back at any time; the office is
then disconnected at once. What a key may do never changes: for more, the
person makes a new one.

What a connection may do is a list of **abilities**. You receive it as
`can` in `welcome`:

| Ability  | What it allows                                                          | Who can have it      |
| -------- | ----------------------------------------------------------------------- | -------------------- |
| `see`    | The picture of the company: people, status, titles of ordinary work     | Every office         |
| `read`   | Also the texts: what was asked, drafts, results, conversations, notices | If the person agrees |
| `assign` | Give employees work, and cancel work that this office gave              | If the person agrees |
| `direct` | Give work that starts without a draft, and choose the AI for it         | Built-in office only |
| `look`   | Change the shared colors and building                                   | Built-in office only |

Show only what `can` allows: hide the text box when `assign` is missing.

**Work from your office is a draft first.** When the employee's AI has
tools (it could send mail, change files, post something), the work that
your office gives is prepared as a draft. It then waits until the person
approves it on the management page. An office cannot approve and cannot
switch this off. An employee whose AI can only talk answers directly.

**Confidential work** stays hidden. You see that somebody is busy, with
`"confidential": true` and `"title": null`, and never the text, not even
of work that your own office gave.

Rules for the key:

- Ask the person for it. Never put a key in source code, in a web
  address, or in a repository.
- Send it only to the address the person gave, in `hello` or, for the
  [snapshot](#one-picture-over-http), in the `Authorization` header.
- In a web page, `localStorage` is a good place to keep it. In a native
  app, use the system's keychain if there is one.

## 3. Connecting

All messages are JSON objects, one per WebSocket text message, UTF-8.
Every message has a `type`.

### `hello`: your first message

Send it within 10 seconds after the socket opens.

```json
{
  "type": "hello",
  "protocol": 1,
  "key": "aqo_...",
  "client": { "name": "My castle", "version": "1.0" }
}
```

`protocol` must be the number `1`. `client` is optional and only for
people who look for a problem.

### `welcome`: you are in

```json
{
  "type": "welcome",
  "protocol": 1,
  "server": { "name": "Agent Quarter", "version": "0.4.1" },
  "can": ["see", "read", "assign"],
  "manage": "/manage"
}
```

`manage` is the path of the management page on the same address. Offer it
as a link (`address + manage`) that opens in a browser: people add
employees and approve work there.

`office`, described below, follows directly after `welcome`.

### If it does not work

You receive an `error` message, and then the socket closes:

```json
{ "type": "error", "error": { "code": "unauthorized", "message": "No valid key. ..." } }
```

| Close code | `error.code`            | What to do                                                                                               |
| ---------- | ----------------------- | -------------------------------------------------------------------------------------------------------- |
| 4401       | `unauthorized`          | Stop. Ask the person for a new key. This also comes later, when the key is taken back.                   |
| 4426       | `version_not_supported` | Stop. This Agent Quarter does not speak version 1.                                                       |
| 4400       | `bad_message`           | Stop. A bug in your office: not JSON, or more than 128 KB. `hello_first` closes with 4400 too.           |
| 4429       | `too_many`              | Too many connections. Wait a minute and try again.                                                       |
| any other  |                         | The backend stopped, or the network broke. Connect again after 1 second, then 2, 4, 8 and then every 15. |

Start again at 1 second once a `welcome` came. If no `welcome` comes
within 15 seconds, close the socket and treat it as "any other".

If the WebSocket does not open at all, the address is wrong, Agent
Quarter is not running, or it does not answer to that name (HTTP status
403, see [section 9](#9-notes-for-web-pages-and-native-apps)).

Keep showing the last picture while you are disconnected, and say that it
is not live. When the key was refused, remove the picture. After every
reconnect, send `hello` again. You receive the whole picture again, so
there is nothing to catch up on.

The backend sends WebSocket pings every 30 seconds. Browsers and
WebSocket libraries answer them by themselves. If you write the socket by
hand, answer every ping with a pong, or you are disconnected, and treat 75
seconds without any frame as a broken connection. The backend sends text
frames, not compressed. A picture of a very large company can be a few
hundred KB.

## 4. The picture of the company

`office` always carries the whole company. Replace what you had.

```json
{
  "type": "office",
  "office": {
    "revision": 42,
    "company": { "name": "Harbor Lights", "ready": true, "demo": false, "saving": true },
    "counts": { "employees": 2, "working": 1, "running": 1, "waitingForOwner": 0 },
    "departments": [
      {
        "id": "news",
        "name": "Newsroom",
        "description": "Finds and writes the stories",
        "floor": 1,
        "color": "#5b8dd9",
        "confidential": false,
        "today": { "given": 3, "limit": null }
      }
    ],
    "employees": [
      {
        "id": "emp-mia",
        "name": "Mia",
        "title": "Editor",
        "departmentId": "news",
        "managerId": null,
        "lead": true,
        "color": "#d98ca6",
        "status": "working",
        "brain": "Claude Code",
        "work": {
          "taskId": "task-9",
          "title": "Summarize the morning news",
          "confidential": false,
          "state": "working",
          "outward": false,
          "brain": "Claude Code",
          "round": 1,
          "maxRounds": 5,
          "asksPermission": false,
          "startedAt": "2027-01-04T08:00:00.000Z",
          "updatedAt": "2027-01-04T08:00:02.000Z"
        },
        "lastWork": null,
        "openTasks": 1,
        "waitingForOwner": 0,
        "today": { "given": 2, "limit": 10 }
      },
      {
        "id": "emp-leo",
        "name": "Leo",
        "title": "Reporter",
        "departmentId": "news",
        "managerId": "emp-mia",
        "lead": false,
        "color": "#48b8c9",
        "status": "idle",
        "brain": "Claude Code",
        "work": null,
        "lastWork": null,
        "openTasks": 0,
        "waitingForOwner": 0,
        "today": { "given": 1, "limit": null }
      }
    ],
    "look": { "presetId": "warm-wood", "lighting": "day", "frameColor": "#31572c" }
  }
}
```

(`look` is shortened here. The full list is in [Look](#look).)

### Company and counts

| Field                    | Type    | Meaning                                                                                               |
| ------------------------ | ------- | ----------------------------------------------------------------------------------------------------- |
| `revision`               | number  | Grows with every change. Starts again at 1 when the backend restarts, so do not refuse a smaller one. |
| `company.name`           | text    | Can be empty.                                                                                         |
| `company.ready`          | boolean | `false`: the person has not set the company up yet. Send them to the management page.                 |
| `company.demo`           | boolean | `true`: all answers are pretend. **You must show this.**                                              |
| `company.saving`         | boolean | `false`: the backend cannot save at the moment. Show a warning.                                       |
| `counts.employees`       | number  | How many people work here.                                                                            |
| `counts.working`         | number  | How many of them work right now.                                                                      |
| `counts.running`         | number  | How many tasks run right now.                                                                         |
| `counts.waitingForOwner` | number  | Drafts that wait for the person's approval. Worth showing, with a link to `manage`.                   |

### Departments

A department has `id`, `name`, `description` (can be empty), `floor` (a
whole number from 1 to 99), `color` (`#rrggbb`), `confidential`, and
`today`. Floors can have gaps. There can be no department at all.

`today` counts the tasks given since midnight: `given`, and `limit`, or
`null` for no limit.

### Employees

| Field             | Type         | Meaning                                                                     |
| ----------------- | ------------ | --------------------------------------------------------------------------- |
| `id`              | text         | Stays the same as long as the employee exists. Use it to follow a person.   |
| `name`, `title`   | text         | In any language and script, emoji included.                                 |
| `departmentId`    | text         | The `id` of a department.                                                   |
| `managerId`       | text or null | The `id` of another employee. `null` reports to the person who owns it all. |
| `lead`            | boolean      | Leads the department.                                                       |
| `color`           | text         | `#rrggbb`, for clothes, a card, anything.                                   |
| `status`          | text         | `idle`, `working`, `waiting` or `error`. See below.                         |
| `brain`           | text or null | The AI behind this employee, as people call it. `null`: not known.          |
| `work`            | Work or null | What this employee is on now.                                               |
| `lastWork`        | Work or null | The newest finished work.                                                   |
| `openTasks`       | number       | Unfinished tasks, the one in `work` included. More can wait behind it.      |
| `waitingForOwner` | number       | Drafts of this employee that wait for approval.                             |
| `today`           | object       | `given` and `limit`, as for departments.                                    |

`status` is the simplest thing to draw:

| `status`  | Meaning                                                                            |
| --------- | ---------------------------------------------------------------------------------- |
| `idle`    | Free, or about to start something `queued`.                                        |
| `working` | Busy right now. With `work.asksPermission` it waits for a yes in the middle of it. |
| `waiting` | Waits for the person: `waiting_approval` or `needs_you`.                           |
| `error`   | The last work went wrong: `needs_check` in `work`, or `failed` in `lastWork`.      |

`status` is about the person at the desk, `work.state` about one task. If
they ever seem to disagree, draw `status`.

### Work

| Field                    | Type         | Meaning                                                                               |
| ------------------------ | ------------ | ------------------------------------------------------------------------------------- |
| `taskId`                 | text         | The `id` of the task.                                                                 |
| `title`                  | text or null | One line. `null`: confidential. Show something like "Confidential work".              |
| `confidential`           | boolean      |                                                                                       |
| `state`                  | text         | See below.                                                                            |
| `outward`                | boolean      | `true`: it is drafted first and acts only after approval. After that it is `working`. |
| `brain`                  | text or null | The AI that does this work.                                                           |
| `round`, `maxRounds`     | number       | Long work goes on in rounds. Show it from round 2 on: "Round 2 of 5".                 |
| `asksPermission`         | boolean      | `true`: it works, but the AI waits until the person allows a step.                    |
| `startedAt`, `updatedAt` | text         | ISO 8601 in UTC. `startedAt` is when the task was given, waiting included.            |

| `state`            | Meaning                                               | Where      |
| ------------------ | ----------------------------------------------------- | ---------- |
| `queued`           | Accepted, starts when it is this one's turn           | `work`     |
| `drafting`         | Writes a draft. Nothing leaves the company            | `work`     |
| `working`          | Works                                                 | `work`     |
| `waiting_approval` | The draft waits for the person                        | `work`     |
| `needs_check`      | It may or may not have happened. The person must look | `work`     |
| `needs_you`        | Stopped unfinished. The person decides                | `work`     |
| `done`             | Finished                                              | `lastWork` |
| `failed`           | Did not work                                          | `lastWork` |
| `closed`           | Refused or cancelled                                  | `lastWork` |

The states `waiting_approval`, `needs_check` and `needs_you`, and
`asksPermission`, wait for the person. All of them are settled on the
management page.

There are no "started" or "finished" events. Compare the new picture with
the one before: when somebody's `lastWork.taskId` or `lastWork.updatedAt`
changes, something was just finished, and you can celebrate it. Do not do
this for the first picture after `welcome`.

### Your tasks

If your office has `assign`, the picture also has `yourTasks`: the work
that this key gave, newest first. All of it that is unfinished is there,
and the 10 newest that are finished. Each entry has everything that
[Work](#work) has, and `employeeId` and `ref` (see
[`task.assign`](#taskassign-needs-assign)). This is the place to follow
what you gave: it survives a reload and a reconnect.

### Look

`look` holds the colors and the building the person chose for the built-in
office. Follow it, take only the colors, or ignore it. All fields are
always there:

| Field                                                                                | Value                                                   |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `frameColor`, `floorColor`, `glassTint`, `groundColor`, `treeColor`, `roofSignColor` | `#rrggbb`                                               |
| `accentPalette`                                                                      | up to 12 colors for departments, in order; can be empty |
| `lighting`                                                                           | `day`, `sunset`, `night`                                |
| `floorMaterial`                                                                      | `wood`, `concrete`, `carpet`                            |
| `furniture`                                                                          | `modern`, `cozy`, `minimal`                             |
| `plantDensity`                                                                       | 0, 1, 2                                                 |
| `roofSignText`                                                                       | text, at most 40 characters                             |
| `floorOverrides`                                                                     | object: floor number to color                           |
| `presetId`, `schemaVersion`                                                          | for the built-in office                                 |
| `shape`                                                                              | object: the building, for the built-in office           |

### One picture over HTTP

A widget or a script that only wants to look now and then needs no socket:

```
GET {address}/office/v1/snapshot
Authorization: Bearer aqo_...
```

The answer is `{ "office": { ... }, "can": ["see"], "manage": "/manage" }`,
or status 401 with
`{ "error": { "code": "unauthorized", "message": "..." } }`. Ask at most
every few seconds; for anything live use the socket. A web page from any
place may ask too (the answers carry the CORS headers for it).

`GET {address}/office/v1` needs no key and says who is there, so you can
check an address before you ask for a key:

```json
{
  "name": "agent-quarter-office",
  "protocols": [1],
  "socket": "/office/v1",
  "snapshot": "/office/v1/snapshot",
  "spec": "/office/v1/spec",
  "manage": "/manage"
}
```

`GET {address}/office/v1/spec` is this file.

## 5. Requests

After `welcome` you can send requests. Choose the `id` yourself (text, at
most 100 characters, a new one each time). The reply carries the same
`id`. Replies and new pictures can arrive in any order. If no reply comes
within 30 seconds, stop waiting for it. A refused request never closes
the connection. If you send something that is not a request at all, you
receive an `error` message without an `id`, and the connection stays.

```json
{ "type": "request", "id": "7", "do": "task.assign", "with": { "employeeId": "emp-mia", "text": "..." } }
```

```json
{ "type": "reply", "id": "7", "ok": true, "result": {} }
```

```json
{ "type": "reply", "id": "7", "ok": false, "error": { "code": "not_allowed", "message": "..." } }
```

Fields that are not listed here are refused, so a typing error shows up
at once.

### `task.assign` (needs `assign`)

| Field          | Type    |          |                                                                                                           |
| -------------- | ------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `employeeId`   | text    | required |                                                                                                           |
| `text`         | text    | required | What to do, in the person's words. At most 20,000 characters.                                             |
| `title`        | text    | optional | One line, at most 500 characters. Without it, the first line of `text`.                                   |
| `confidential` | boolean | optional | `true`: only an AI that the person marked as internal may do it, and your office will not see the answer. |
| `ref`          | text    | optional | A name that you make up for this order, at most 100 characters. Recommended, see below.                   |

The result is a [task card](#the-task-card). The task starts by itself, or
waits as `queued` behind other work of this employee.

**Follow it** in [`yourTasks`](#your-tasks) by its `taskId`. When its state
becomes `done`, `failed` or `closed`, or one of the states that wait for
the person, ask for the texts with `task.get`. A task that waited for the
person can go on afterwards, so keep looking at it.

**If the connection breaks before the reply**, you do not know whether the
work was given. Send the same `task.assign` with the same `ref` again
after you are back: it is given once, and you receive the card of the
first one. Make a new `ref` (a random UUID, for example) for every order.
Without a `ref`, do not send it again by yourself.

The errors to expect here: `not_found` (the employee left), `limit_reached`
(the daily limit), `too_many` (your own limit), `invalid` (the message says
why, for example that this employee has no AI that may do it).

### `task.get` (needs `read`, or your office gave the task)

`with`: `{ "taskId": "task-9" }`. The result is a task card with the full text.

### `task.cancel` (needs `assign`; only tasks your office gave)

`with`: `{ "taskId": "task-9" }`. The result is a task card.

- `queued`, `waiting_approval` or `needs_you` becomes `closed` at once.
- `drafting` or `working` stops after its current round and is then
  `needs_you`. Cancel again to close it.
- An approved `outward` task that is already `working` cannot be
  cancelled, and neither can finished work: the error is `invalid`.

### `task.find` (needs `read`)

`with`: `{ "text": "news", "employeeId": "emp-mia", "offset": 0, "limit": 20 }`,
all optional. `limit` is 1 to 100, 30 without it. The result, newest first:
`{ "tasks": [task cards], "total": 57 }`. `text` is looked for in titles,
in what was asked, in drafts, results and problems, and in names; upper and lower case are the
same. Confidential work is not found. Long texts are cut to 1,500
characters here; `task.get` has all of it.

### `employee.get` (needs `read`)

`with`: `{ "employeeId": "emp-mia" }`. The result is what a card about this
person needs:

| Field           | Type           | Meaning                                                                                                   |
| --------------- | -------------- | --------------------------------------------------------------------------------------------------------- |
| `employeeId`    | text           |                                                                                                           |
| `latest`        | object or null | `taskId`, `title`, `text`: the newest draft or result, at most 1,200 characters                           |
| `latestHidden`  | boolean        | `true`: the newest work is confidential, and `latest` is null                                             |
| `nextStep`      | text or null   | What the employee wants to do next in long work                                                           |
| `conversations` | list           | Up to 3 lines: `from` and `to` (names), `text`, `at`. `from` is null for the person, `text` when hidden   |
| `routines`      | list           | `name`, `enabled`: work this employee does on a schedule                                                  |
| `otherBrains`   | list of text   | The AIs that step in when the usual one fails                                                             |
| `brainProblem`  | object or null | `kind` (`unavailable`, `model-missing`), `name`, `suggestions` (list of text)                             |
| `memory`        | object or null | Does it remember earlier work: `state` (`active`, `none`, `unsupported`), `runs` (number), `confidential` |

### `notices.list` (needs `read`)

`with`: `{}`. The result is the bell:
`{ "notifications": [...], "unread": 2 }`, newest first. Each notice has
`id`, `kind`, `taskId` (or null), `taskTitle` (empty when hidden),
`employeeName`, `detail`, `at` and `readAt` (or null). `kind` is `task_done`,
`task_approval`, `task_error`, `task_needs_verification`,
`task_needs_attention` or `task_waiting`. Pictures do not say that there is
a new notice: ask when the person opens the bell, and when a new picture
shows a changed `lastWork` or `counts.waitingForOwner`.

### The task card

Everything that [Work](#work) has, and:

| Field                        | Type         | Meaning                                      |
| ---------------------------- | ------------ | -------------------------------------------- |
| `employeeId`, `employeeName` | text         | Who does it. The name is empty if they left. |
| `text`                       | text or null | What was asked                               |
| `draft`                      | text or null | The draft                                    |
| `result`                     | text or null | The answer                                   |
| `problem`                    | text or null | Why it stopped or failed, or a warning       |
| `pretend`                    | boolean      | `true`: this answer is pretend. **Say so.**  |

`draft` is there from `waiting_approval` on, `result` from `done` on, and
`needs_you` can have a partial one. Any of them can be null in any state,
so show what is there. On confidential work all four texts are null.

### Only for the built-in office

The office that comes with Agent Quarter opens with the person's own
sign-in instead of a key. It has `direct` and `look`, and the picture it
gets also has `choices` (the AIs, importance levels and rounds its form
offers). With `direct`, `task.assign` also takes `outward`, `brainId`,
`thenEmployeeIds`, `importance`, `maxRounds` and `overLimitOnce`, and
`notices.read` marks notices as read. With `look` there are `look.set`,
`look.designs`, `look.saveDesign` and `look.deleteDesign`. **A key cannot
get any of this, so skip this section.** It is here so that nothing is
secret; people who change Agent Quarter itself find the shapes in
`protocol/v1.ts` in its source.

## 6. Errors

`message` is plain English, one or two sentences, and can be shown to the
person as it is. Decide by `code`, never by the message. The same codes
are used when the connection ends (then the socket closes, see
[section 3](#if-it-does-not-work)) and in a `reply` (then it stays).

| `code`                  | Meaning                                                             |
| ----------------------- | ------------------------------------------------------------------- |
| `bad_message`           | Not a message this version knows                                    |
| `hello_first`           | The first message must be `hello`, within 10 seconds                |
| `version_not_supported` | This backend does not speak that version                            |
| `unauthorized`          | No key, a wrong one, or one that was taken back                     |
| `unknown_request`       | This version has no such request                                    |
| `not_allowed`           | The ability is missing                                              |
| `not_found`             | It does not exist, or it is not for this office                     |
| `invalid`               | A field is missing, unknown or out of range. The message says which |
| `exists`                | Only for the built-in office: a design with that name exists        |
| `too_many`              | Too fast, or too much unfinished work. Wait                         |
| `limit_reached`         | The daily limit that the person set is reached                      |
| `stopping`              | Agent Quarter is shutting down                                      |

## 7. Rules every office follows

1. **Treat every text as text.** Names, titles and results come from
   people and from AIs that read the internet. In a web page, use
   `textContent`, never `innerHTML`. In a terminal, take out control
   characters. Do not run or open what you find in them.
2. **Be honest.** Show it when `company.demo` or `pretend` is true, and
   when you are not connected.
3. **Ignore what you do not know.** New fields, message types, states and
   kinds can appear in version 1 at any time. Draw an unknown `status` like
   `idle`, an unknown `state` in `work` like `working`, and one in
   `lastWork` like `done`.
4. **Expect any size.** No employees, one, or two hundred; one floor or
   twenty; long names; somebody whose department you cannot find.
5. **Say who has to act.** If something waits for the person, link to
   the management page. There is no way to approve from here.
6. **Do not give work by yourself.** Send `task.assign` only when the
   person asked for that work in your office.

## 8. Limits

- One message from you: at most 128 KB. Lengths in characters are counted
  the way JavaScript does (`"😀".length` is 2).
- 20 requests a second for each connection.
- 4 connections at a time for each key.
- 10 unfinished tasks at a time, and 30 new tasks an hour, for each key.
  Everything that waits for the person counts as unfinished.

## 9. Notes for web pages and native apps

**A web page** works from any place: from a file that was opened by
double-click, from `http://localhost:5500`, or from a website. The key
decides, not where the page comes from. Two things to know:

- The backend normally answers only to the names `127.0.0.1` and
  `localhost`. A page on another device needs the web address that the
  person set up under **Connect phone**.
- A page on a public `https` website that connects to `127.0.0.1` makes
  Chrome ask the person for permission first, and Safari refuses it.
  A page opened from the computer itself has no such problem.

**A native app** uses any WebSocket library. It sends no `Origin`, and
that is fine. An office that only shows, and has no WebSocket, can poll
the [snapshot](#one-picture-over-http).

**A page that Agent Quarter must not host.** Serve your office yourself,
or open it as a file. Agent Quarter's own address belongs to the
management page and the person's sign-in.

## 10. Versions

This is version 1. Within version 1, things are only added: new fields,
new requests, new abilities, new error codes. Nothing is renamed, removed
or given another meaning, so an office that you make today keeps working.
If that ever has to change, it becomes version 2 at `/office/v2`, and
version 1 stays beside it.

## 11. Checklist

Before you say that an office is finished, try these:

- [ ] It asks for the address and the key, remembers them (a program can
      take them as settings), and has a way to change them.
- [ ] Everybody from `employees` is there, and you can tell the four
      `status` values apart, not by color alone.
- [ ] Confidential work says so in words: no empty title, no `null`.
- [ ] A wrong key leads back to the question for the key, with the reason.
- [ ] Stop Agent Quarter and start it again: the office says that it is
      not live, then comes back by itself.
- [ ] It works with no employees and with fifty.
- [ ] If `can` has `assign`, you can give work and see its answer, or see
      it wait for approval with a link to the management page.
- [ ] Demo mode is shown.
- [ ] It fits a phone screen, if it is a web page.
