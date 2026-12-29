# AnyOwl: how your Claude and Codex work here

[← Back to README](../README.md) · [繁體中文](anyowl.zh-TW.md)

Employees with Claude Code or Codex work through
[AnyOwl](https://github.com/limulidae/AnyOwl), a free program on
your computer that lets apps use the AI you already have. It is your
program, not a part of Agent Quarter. You decide there what the
office may do, and you can change that or stop it at any time.

Demo and API-key brains need no AnyOwl.

## Other subscriptions

Grok Build (formerly Cursor), Antigravity, Gemini CLI, GitHub
Copilot, Muse Code and OpenCode are not available for now, because
AnyOwl cannot run them yet. Version 0.4 ran them through a program
of its own that is no longer a part of Agent Quarter.

An employee who has one of them keeps every setting, all history and
all files. Their tasks stop and say why. No other AI takes over by
itself, also not one from the fallback list, and confidential work
goes nowhere else. To go on now, choose another AI for the employee.
When AnyOwl can run theirs, they go on where they are.

## Connect once

1. Install AnyOwl. [Its guide](https://github.com/limulidae/AnyOwl/blob/main/INSTALL.md)
   has one way for each system.
2. In Agent Quarter, open **AI service** and press **Connect to AnyOwl**.
3. The AnyOwl page opens. If it shows the same four characters as
   the office, press **Allow**.

The office starts AnyOwl by itself when it is installed but does not
run. If AnyOwl is missing, paused, not connected or signed out, the
AI service tab says which it is and what to press, and a task that
needs it fails with the same words. Nothing pretends to be done.

## What the office asks for

| Permission                         | Why                                                                         | If you allow less                                     |
| ---------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------- |
| The folders your employees work in | They read and write files there                                             | Tasks in a folder that is not allowed fail and say so |
| Commands, asked each time          | Tests, git, sending an approved mail with the tools you connected to Claude | Without commands, employees can only write files      |
| The web                            | Research                                                                    | Employees work without looking things up              |
| 1,000 questions a day              | A busy office asks often                                                    | Work stops at your limit until midnight               |

With "ask me each time", the bell rings when an employee waits for
you, and the task shows the command. An AI that cannot ask, like
Codex, works in its own sandbox instead: only in the folder, and
without a network.

If you add a folder for an employee later, press **Ask for these
folders** in the AI service tab.

## What stays the same, whatever you allow

- **A draft cannot act.** It may read the employee's folder and
  nothing more: no change, no command, no web. Where an AI cannot be
  held to that, it writes the draft without seeing any file.
- **Files that hold keys stay unread**, such as `.env` or `id_rsa`.
  A draft in a folder that holds the office's own settings sees no
  files at all.
- **An approved action runs once.** If the line breaks, the office
  looks the same question up again and never asks it twice. If it is
  certain that nothing ran, your approval is kept. If it is not
  certain, the task waits for you to check.
- **Confidential work goes only to the AI you marked for it**, or
  the task fails. Its text is left out of AnyOwl's history. The AI's
  own program keeps its record on this computer, as it always does.
- **Stopping a task stops the AI.** Closing the office stops its
  work in AnyOwl too, and work left over by a crash ends at the next
  start.

## Where things are

- The office's permission is one file, `anyowl-token` in the data
  folder, readable only by you. It is never in a backup or an export.
- Employees without a folder of their own work in
  `Agent Quarter Files` in your home folder. Up to 0.4.1 these
  folders were inside the data folder. The first start after the
  update moves them; a folder that cannot be moved stays where it is
  and goes on working there.
- Each employee's conversation is kept by AnyOwl for 60 days after
  its last use. After that, the employee starts a new one.
- If you come from version 0.4, a folder `paseo` in the data folder
  holds the conversations of that time. Nothing uses it any more; you
  may delete it.

To end it, press **Disconnect** in the AI service tab, or remove
Agent Quarter on the AnyOwl page.
