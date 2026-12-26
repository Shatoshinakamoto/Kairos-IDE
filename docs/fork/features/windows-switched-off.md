# What is switched off on Windows (KWB-18)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Overview

Kairos was written for the Mac. Some of its parts do not work on Windows yet, and a few would be unsafe there. Instead of letting them fail in odd ways, this fork switches them off on Windows and says so. On macOS and Linux nothing in this table is off.

There is **one list**: the file `packages/domain/src/platform-features.ts`. It has a row for each part, with one sentence that says what is off and why. The background services, the window, the phone page, the command line and the texts for agents all read this list.

| Part | Row in the list | What you notice on Windows |
|---|---|---|
| Vault | `vault` | No Vault tab. Every `kairos vault` command is refused. Its key would be a plain file next to the locked data |
| LaTeX documents as PDF | `latex` | A `.tex` file opens as text, with the reason above it. Nothing on Windows limits what the LaTeX program can do |
| OpenRouter (Ori) agents | `openrouter` | Not offered for new agents, schedules, sign-in or permissions. An agent of this kind that came with copied data is not started or continued |
| Scheduled shell commands | `schedule_commands` | `kairos schedule add --command` is refused. The window never offered them. Schedule an agent instead |
| Email with a password | `email_password` | No field for a login name. Kairos has no safe place for the password. A mail server without a sign-in works |
| iMessage | `imessage` | No column and no field in the notification settings |
| Keep the computer awake | `keep_awake` | The switch belongs to phone access and is gone with it. The power settings of Windows decide |
| Closing agents before a restart | `restart_hold` | Windows ends running agents at once when it restarts, shuts down or signs you out. The settings say so |
| Prototype canvas | `canvas` | No Prototype mode and no mockups. The preview would stay blank |
| Running HTML pages | `html_preview` | An HTML file still has its Preview, but without scripts. The page does not run, and the Design view is missing |
| Orchestrator chat | `orchestrator_chat` | No Orchestrator chat, no "Watch agents" and no task chat in the side panel. The App assistant works. The Orchestrator runs without asking for permission, so it stays off until it can run only a fixed list of commands (KWB-28) |
| Phone access through Tailscale | `remote_access` | Settings show the reason instead of the switch. No gateway starts |
| Sync between computers | `sync` | The page "Devices" shows the reason. No other computer is searched for |
| Cluster nodes and screen sharing | `nodes` | New agents have no choice of computer. The `kairos node` commands are refused |
| Liquid Glass window | `liquid_glass` | The style is not offered |
| Finished worktrees in the Trash | `worktree_trash` | See the next section |

The toggle "Orchestrator" in the New Task window is something else. It gives an agent the task of leading other agents, and it works on Windows.

The choice "Shell" for a new agent works too. On Windows it starts Windows PowerShell, because there is no zsh. You cannot choose another shell in the window yet (KWB-21).

### Finished worktrees

A worktree is the folder in which an agent works. When a task is finished, Kairos cleans up its worktrees. On a Mac the folder goes to the Trash. On Windows it is **deleted at once** and does not go to the Recycle Bin. Changes that were not committed are saved inside Git first, but **files that Git ignores, such as `.env`, are lost**.

So on Windows Kairos does not clean up by itself. Finished worktrees stay on the disk until you remove them. You can switch the automatic clean-up on in Settings, General, Finished worktrees. The setting is called `cleanup.automatic`.

When you reopen a task, Kairos brings back only worktrees that the automatic clean-up removed. What you removed yourself with `kairos cleanup` stays gone. Work that was not merged is still in Git, on its branch or under `refs/kairos/archive/`.

### Agents after a restart, on every system

In the original, agents that were running when the computer or the services stopped continue by themselves after the next start. In this fork they **wait for you**, on Windows, macOS and Linux. Each one shows Resume. The reason: an agent works with all your rights and uses up your plan, so continuing should be your choice.

You can switch the old behaviour on in Settings, General, "Resume agents after a restart" (`sessions.resume_after_restart`). If you had already set this yourself, your value is kept.

With the switch off, agents that were stopped for a restart that you then cancelled also wait for you. Three things do not depend on the switch, because you ordered them yourself: Resume, schedules, and the end of a pause for a set time (`kairos session pause-all --hold-minutes 30`).

A paused agent stays in sight until you press Play or archive it. Ten minutes after an agent ended in another way, also by a restart, the window folds it away, as in the original. To find it, open its task and choose, for example, "Show 2 archived". Play is there.

## How it works

```mermaid
flowchart TD
  T[platform-features.ts<br>one list, one sentence per row]
  T --> G[kairosd: check in front of every request]
  T --> S[kairosd: check where something starts<br>without a request]
  T --> N[kairos node: check before ssh starts]
  T --> W[Window and phone page:<br>hide it or show the sentence]
  T --> A[Texts for agents and the App assistant:<br>leave it out]
  G --> R[E_REFUSED with the sentence]
```

**Which system counts.** It is the system on which the services run, not the one that shows the page. `kairosd` asks its own system. The window and the phone page ask `kairosd`, which names its system when they connect (`host_os`). So a phone that looks at a Mac still shows everything.

**The check in front of every request** is `services/kairosd/src/platform-gate.ts`. It is put in place last, after all functions of `kairosd` are registered, and stands in front of them. Some features own a whole group of requests, for example everything that starts with `vault.`. For others the content decides, for example a new agent with the provider `openrouter`, or a settings change that would switch iMessage on. Switching something **off**, or clearing a stored value, is always allowed.

A refusal is a normal answer of the protocol. It is not worth trying again, so `retryable` is false:

```json
{
  "code": "E_REFUSED",
  "message": "The Vault is switched off on Windows, because its key would be a plain file next to the locked data.",
  "retryable": false,
  "details": { "reason": "switched_off", "feature": "vault", "platform": "windows" }
}
```

**What starts without a request** checks the list itself: a schedule whose time has come, a retry or a resumed agent (`launch/pipeline.ts`), a turn of the Orchestrator (`qchat/service.ts`), phone access, sync and links to cluster nodes at the start of the services (`daemon.ts`), and the clean-up of worktrees (`cleanup/runtime.ts`).

**`kairos node`** starts `ssh` in the command line program itself, without asking `kairosd`. The check for it is in `packages/remote/src/nodes/ssh.ts`, before any program starts and before any folder is made.

**The window** asks the list while it draws. It does not send requests for features that are off. If an old layout or a shortcut asks for one, the window shows the sentence, or opens Review instead of Prototype.

**Agents and the App assistant** get instructions about Kairos when they start. On Windows these leave out the Vault and scheduled commands. The rule never to ask you for a secret in the chat stays in. The App assistant also gets the whole list, so it can tell you the reason.

## How it is secure

| Threat | Control | Reference |
|---|---|---|
| A feature is only hidden, and an agent or script reaches it through the command line or the services | The services refuse. The window is only a second layer | CWE-602, NIST CM-7 |
| Data copied from a Mac switches something on by itself: a stored link, phone access, sync, a schedule or an old Orchestrator chat | Each of these checks the list where it starts, whatever the database or the settings file says | CWE-1188, NIST CM-7 |
| Vault data is kept next to its own key | The whole Vault is refused before anything is read or written | CWE-312, NIST SC-28 |
| A LaTeX file from a foreign project runs programs or fills the disk | It is not compiled | CWE-693, NIST SC-39 |
| The Orchestrator acts without asking, with all your rights | A turn is refused where it starts, and "Watch agents" cannot be switched on | CWE-250, NIST AC-6 |
| Agents go on working, and use up your plan, after a restart that nobody watched | Off until you switch it on, on every system | NIST CM-7 |
| Files disappear without a question | Automatic clean-up is off on Windows. If the settings file cannot be read, nothing is cleaned up automatically on any system | CWE-636, NIST SI-17 |
| `kairos node` or the choice "Shell" starts a foreign program. Their fixed addresses, `/usr/bin/ssh` and `/bin/zsh`, would mean folders on the drive that other accounts may be able to create | `kairos node` is refused before a program is started. "Shell" starts PowerShell from your own search path | CWE-426 |
| A clean-up deletes the folder in which a terminal still works | The paths are compared the way Windows does it, with both kinds of slashes and without regard to capital letters. Such a worktree is refused | CWE-41 |
| A script in an HTML file reaches the app or the network | The preview is a locked frame: no scripts, no forms, no loading from the network, no access to the app | CWE-79, CWE-1021 |
| A strange name of a system or feature confuses the check | Names are compared with fixed values. Fields that every object has, such as `__proto__`, are never a row | CWE-20, NIST SI-10 |
| A refusal writes a secret to the log | The log line `feature.refused` holds the type of the request and the name of the feature, never the content | CWE-532, NIST AU-3 |

An unknown system, for example FreeBSD, has nothing switched off, as in the original.

This is no protection against a person or program that runs under your own account and changes the program's files. It makes sure that nobody uses these parts by accident or through a side door.

## How to use it

**See what is off.** Open the place where the feature would be, or ask the App assistant. From a terminal, any refused command prints the sentence:

```
kairos vault list
```

**Find refusals in the log.** Look for `feature.refused` in `logs\kairosd.log` in the data folder.

**Remove a finished worktree by hand.** `kairos cleanup preview --task <key>` shows what would go, and `kairos cleanup execute --task <key>` removes it. Save files such as `.env` first.

**Switch the two settings from a terminal:**

| Setting | Default on Windows | Default on macOS and Linux |
|---|---|---|
| `cleanup.automatic` | `false` | `true` |
| `sessions.resume_after_restart` | `false` | `false` (the original has `true`) |

```
kairos settings set sessions.resume_after_restart true
kairos settings set cleanup.automatic true
```

**Bring a feature back in the code**, after it really works on Windows:

1. Remove its row from `platform-features.ts` and its name from the type above it.
2. The compiler then names every place that used it. Remove the check there too.
3. Change the tests, this page and the line in the list of changes.

**Switch another feature off:** add a row with one plain sentence. Then add the refusal, in `platform-gate.ts` for requests and at the place of the start for everything else. Hide it in the window last.

Tests, after `pnpm run build`:

```
node --test packages/domain/test/platform-features.test.mjs packages/domain/test/vault-instructions.test.mjs packages/remote/test/nodes-ssh.test.mjs
node --test services/kairosd/test/platform-gate.test.mjs services/kairosd/test/platform-gate-daemon.test.mjs services/kairosd/test/platform-settings.test.mjs
node --test services/kairosd/test/restart-engine.test.mjs services/kairosd/test/cleanup.test.mjs
node --test apps/desktop/test/platform-off.test.mjs apps/desktop/test/launch-options.test.mjs apps/cli/test/platform-off.test.mjs
```

They run on every system, because the name of the system is given to the code under test. One of them starts a whole `kairosd` that believes it runs on Windows.

## Dependencies

No new ones.

## Limits

- There is no switch to turn a feature on in spite of the list. That is intended.
- The tests ran on Linux with a pretended Windows and with the Windows version of Node in Wine. The window itself was not yet looked at on a Windows PC. Tests of parts that are off stay red on Windows, and [test runs](../test-runs.md) names them.
- The contract files for agents in your projects contain a section "Kairos CLI". A contract that you signed on a Mac, or a section that you edited yourself, can still mention the Vault. The command is refused then.
- `kairos --help` still lists the commands of features that are off. Below the list it says which ones are off and why.
- An agent can make a worktree with Git by itself, without telling Kairos. On Windows neither `kairos cleanup` nor the automatic clean-up removes such a folder (KWB-26). Remove it with `git worktree remove`.
- `cleanup.automatic` also works on macOS and Linux, but the window shows the switch only on Windows. On Linux finished worktrees were already deleted directly in the original, and that stays so.
- Stored data of a feature that is off is not deleted. An old Vault file, a stored email login or an old Orchestrator chat stays where it is.
- Closing a task on Windows no longer removes its worktrees. They need space until you remove them.

## Troubleshooting

| What you see | What it means and what to do |
|---|---|
| `E_REFUSED` with a sentence from the table above | The feature is off on the computer where the services run. The sentence says why and, where there is one, names another way |
| A page hides a feature although you sit at a Mac or a Linux computer | It is connected to services on a Windows PC. Only that system counts |
| An agent says that the Vault is switched off and asks you to set a variable | That is right. Set the variable for your account in Windows, or use the project's own way to load it. Do not paste the secret into the chat |
| Agents stand still after a restart, or are no longer in Supervise | They wait for Resume. See "Agents after a restart" |
| The disk fills up with finished worktrees | Remove them with `kairos cleanup execute`, or switch the automatic clean-up on |
| A schedule failed with the sentence about OpenRouter or cluster nodes | It was made on another system. Make a new one with another provider, without `--node` |
