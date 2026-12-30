# Quota

![The Claude and ChatGPT rows in Paseo's sidebar, with Claude's limits open beside them](assets/en/1-sidebar.png)

A [Paseo](https://paseo.sh) plugin that shows your Claude and ChatGPT quota, collected from your normal sessions. It never reads your login tokens, calls Anthropic or OpenAI, or starts a session to get a reading. The interface comes in English and Simplified Chinese, except the cards in Paseo's Usage view, which are in English.

- **Sidebar:** a row for each subscription, with its shortest and longest limit. The thin line on each bar marks an even pace: how much of the period has passed. It follows the clock until the reset, also when the number is old. It is only a guide for spreading your use, because the service does not give quota back bit by bit. Once a limit is used up, its percentage becomes the time left until it resets. A warning sign means that a limit on a single model is used up while the rest of the plan still works. Select the row for all limits, reset times, and the tool, host and age of each reading. It works even when Usage is turned off in Paseo.
- **Forecast:** the details say how much of a limit will be used by its reset, or when it runs out, if you go on as you have so far in that period. Like the line, it follows the clock and assumes no use since the reading, so look at "Collected … ago" when a number is old. Nothing is said during the first tenth of a period, because a few busy minutes would decide it.
- **Alerts:** three kinds of notifications, in the language of the app that was opened last. Each has a switch, and under it one for the 5-hour and one for the weekly limit. Without a 5-hour limit on your plan, only the weekly choices show. Selecting a notification opens the numbers.
  - **At a percentage:** once per period, at the share you set with the slider. On at first, at 80%.
  - **Ahead of an even pace:** when use passes the line on the bar, and again each time it falls back and passes it. It has to be 2 points ahead, because numbers come in whole percents and would keep stepping over the line. The first tenth of a period does not count. On at first for the weekly limit.
  - **When a limit resets:** worked out from the reset time, so it needs no new reading. A limit you have not used brings none. If the computer was asleep, it still comes up to an hour late for a 5-hour limit and up to 12 hours late for a weekly one. Off at first.

  The first two need a new reading, so use on another device or website brings none until a session here gets a reply. If the same account is collected on two hosts, each can alert.
- **Usage:** a Claude Quota and a ChatGPT Quota card in Paseo's own Usage view, when Usage is turned on.
- **Settings:** see which tools are installed, whether collecting works, and what to do if it does not. Choose which tools to read, and whether to read Claude Code and Pi outside Paseo too. You can also choose which limits the sidebar shows, whether percentages mean used or left, when a reading counts as old, and whether to show the account email.

## What it reads

| Tool | Subscription | Which sessions | Where the numbers come from |
| --- | --- | --- | --- |
| Claude Code | Claude | Opened in Paseo after the install. Others too, if you turn that on | Claude Code's own output |
| Codex | ChatGPT | All on this host, also outside Paseo | The session files Codex keeps |
| Pi | ChatGPT | Opened in Paseo after the install. Others too, if you turn that on | The replies Pi gets from OpenAI |

The limits shown are the ones the service reports. A plan with only a weekly limit shows only that one.

### Sessions outside Paseo

Codex sessions in a terminal always count, because Codex keeps its own session files. For Claude Code and Pi, turn on **Terminal sessions** in the plugin's settings. Each switch adds files to one folder, and turning it off removes them again. Sessions that were already open keep the old state until you reopen them. Your settings, status line and shell stay as they are.

- **Claude Code:** a small plugin in `~/.claude/skills/paseo-quota`. It needs Claude Code 2.1.287 or later and gets only the 5-hour and weekly limits. Limits on single models still come only from sessions in Paseo.
- **Pi:** one file, `~/.pi/agent/extensions/paseo-quota.js`.

If you set `CLAUDE_CONFIG_DIR` or `PI_CODING_AGENT_DIR` for Paseo, the files go there instead. The plugin never replaces or removes a file with the same name that it did not write.

### Windows

Claude sessions opened in Paseo are read through the same small plugin, without adding anything to your Claude folder. Pi is read once you turn on Pi under **Terminal sessions**. **None of this has been tested on a real Windows computer yet.**

## Why

Paseo's built-in Claude usage source reads Claude Code's OAuth token and uses it to query Anthropic's usage API. Anthropic's [Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance) say third-party developers may not collect, store, or intermediate Claude.ai credentials, so I would rather not have another tool use mine.

Claude Code already reports quota in its own output whenever it changes. Codex writes it to its session files, and OpenAI sends it to Pi with each reply. This plugin just picks that up. It never touches a token and sends no extra requests.

The trade-off is freshness. Numbers update when one of these tools gets a reply, so they can be out of date while you are idle or using your subscription elsewhere.

## Data it reads and saves

The plugin reads these files on the host where the tools run:

- Claude Code's `.claude.json`, for the account ID, organization and email, so one account's numbers do not appear under another.
- The `env` section of Claude Code's user and project settings, to skip sessions that use an API key or another provider. The plugin checks the same settings in the session's environment variables. Keys and tokens there are only checked for being set. They are never used, saved or sent.
- Paseo's `config.json`, for the Claude, Codex and Pi providers, including extra accounts you added: the folders they use, and whether they use an API key or another service. The plugin never changes this file.
- Paseo's `server-id`, so the app can name the host a reading came from.
- Codex's session files from the last seven days, in `sessions` and `archived_sessions` in `~/.codex` or `CODEX_HOME`. They also hold your conversations. The plugin keeps only the plan name, percentages, reset times, and a hash of the account and user IDs that tells accounts apart. It saves none of it: the numbers stay in memory.
- `config.toml` in the same folder, for the entries under `model_providers`. If you gave OpenAI another name there, for example to turn off websockets, its sessions count too. An entry with its own address, key or headers does not, because its numbers can be those of another account. The plugin keeps only the names of the entries and whether each one counts.

In Pi sessions, the plugin loads a small extension that looks only for quota numbers, usage-limit errors and the user ID in OpenAI's replies. It keeps a hash of the ID, never the ID itself.

For Claude it saves the email, plan name, percentages and reset times on that host, in a file only your user can read. On Windows, the protection is that of your user folder. For Pi it saves the hash of the user ID instead of an email. Your connected Paseo apps receive them from the host. Nothing is sent anywhere else. While Usage is on, anyone with read access to the host sees the email on the Claude Quota card, unless you turn off **Show account email**.

## Install

Requires Paseo 0.22.4 or later on macOS or Linux. Windows is supported but untested.

1. **Install the plugin** with `paseo plugin add git:n0ctx/paseo-claude-quota`. The app asks on each device whether to allow it, and can ask again after an update.
2. **Reopen running Claude and Pi sessions.** Only sessions opened after the install are collected. Codex needs nothing.

## Paseo's built-in Claude usage

Paseo has a Claude usage source of its own, which this plugin neither uses nor changes. With Usage on, it reads your Claude login, queries Anthropic, and shows its own **Claude** card next to **Claude Quota**. To turn it off by hand, add `--setting-sources=user,project,local` to `agents.providers.claude.command` in Paseo's `config.json`, for example `["claude", "--setting-sources=user,project,local"]`, then run `paseo daemon reload` and reopen your Claude sessions. Claude loads the same settings as before, because Paseo already passes this flag. A provider that extends Claude with a command of its own needs the flag there as well. If the Claude provider is disabled, or you signed in to Claude inside Pi with `/login`, only turning Usage off stops it. If an earlier version of this plugin added the flag for you, it stays until you remove it.

## What to expect

- The Claude row says there is no data until Claude's first reply in a new or reopened session, unless another connected host already has a reading. The ChatGPT row appears with its first reading.
- Readings over an hour old are dimmed. You can change the time in settings. After a window resets, it shows "—" until the next reply, because another device may already have used the new window. A limit that your plan no longer has disappears after its reset time. A ChatGPT limit on a single model can stay as "—" for a week.
- If a service resets a limit ahead of time, the new numbers arrive with the next reply, and the details say when it was reset. None of these tools gets a notice about it, so the plugin works it out from the new reset time.
- Pi and Codex on the same ChatGPT account show as one. OpenAI's replies name the user, and Codex's files name the user and the account, so the plugin can tell. If you have several accounts, such as a personal one and a workspace, Pi's reading joins the one with the same plan and reset time, and is marked "matched by reset time". If Codex has seen only one of them, Pi's reading of the other is listed separately once the reset times show that there are two. If OpenAI ended a period early, a reading from before joins the account that was in that period, and its old numbers no longer show. For that, Codex must have seen both periods, on the same host or, in the sidebar only, on another connected one. If no account fits, or more than one does, the reading is listed separately. Each reply is matched by itself, so a limit on one model can be listed separately too.
- With several accounts, the sidebar follows the one used last. To keep one there, select the pin next to it in the details. The choice is saved per host.
- When a used-up limit on a single model reaches its reset time, the plugin does not assume that it is available again. The warning sign turns gray until a new reading arrives, for one day at most.
- If replies stop bringing numbers, the details say why and what to do, such as reopening a session from before the install. Sessions with an API key bring no numbers, and that is normal.
- After you switch Claude accounts, sessions that were already open stop contributing until you reopen them. This keeps one account's numbers from appearing under another.
- With several Paseo hosts, install the same version of the plugin on each one. The sidebar compares all of them and shows the newest reading of each limit, for hosts that use the same account. The comparison happens in the app: hosts send each other nothing. A host that goes offline usually still counts with its last reading until you restart the app. On a host with no Claude login, the sidebar shows the accounts of your other hosts, without the email if you turned it off on any connected host that has the account. The card in Paseo's Usage view still shows each host's own reading.
- If you resume a Codex conversation after signing in to another ChatGPT account, its numbers are usually listed separately as "account unknown". They join the right account once that account starts a new conversation. Codex's files do not name the account that resumed one, so the plugin compares reset times. It cannot see the switch if the new account's current period began after the old account's last number, or less than 30 minutes before it. The numbers then count for the old account until the new one starts a conversation. If you use several accounts and OpenAI resets a limit ahead of time, the new numbers are also "account unknown" until you start a conversation.
- In Paseo's Usage card, "Updated" is when the file was read. "Last collected" is the age that matters.
- After you rename or remove an entry under `model_providers` in Codex's `config.toml` and restart Paseo, sessions that used the old name no longer count. The numbers come back with the next Codex reply.
- Extra Claude, Codex and Pi accounts added in Paseo are collected, unless they use an API key or another service. On versions of Paseo that cannot start such a Claude or Pi session with a collector, it opens as usual and is not collected.
- Not included: extra-usage balance, providers of other kinds, and other subscriptions in Pi.

## After updating Paseo or Claude Code

After one Claude reply, check that "Collected" in the details is recent.

## Turn it off

- **Disable:** `paseo plugin disable claude-quota`. New sessions in Paseo start without the relay and the Pi extension. Turn off **Terminal sessions** first, or sessions outside Paseo keep saving numbers.
- **Uninstall:** `paseo plugin remove claude-quota`, then delete `~/.paseo/plugin-data/claude-quota` once no Claude or Pi session is running. To remove only the saved numbers, use **Delete** in the plugin's settings first.
- **Before uninstalling,** turn off **Terminal sessions**. If you forgot, delete the files listed under [Sessions outside Paseo](#sessions-outside-paseo). They do nothing once the plugin's data is gone.

## Develop

Requires Node.js 22.18 or later. If the plugin is already installed, remove it first: `paseo plugin remove claude-quota` keeps the saved readings.

```sh
npm install
npm run typecheck
npm test
paseo plugin add "$PWD"
```

After a change, run `paseo plugin reload claude-quota`.

After editing `server/relay.mjs`, `server/pi-extension.mjs` or `server/claude-mod.mjs`, run `npm run build:collectors`. Paseo evaluates plugin code from memory, so all three are embedded as text and written to the plugin's data directory at run time.

The listing images are rendered from [`artwork/art.html`](artwork/art.html), using captures of the plugin with sample data. [`artwork/render.js`](artwork/render.js) says how.

## License

[MIT](LICENSE). The Claude and ChatGPT icon files come from [Paseo](https://github.com/getpaseo/paseo) ([Apache-2.0](shared/ICONS-LICENSE.txt)), and the font in `artwork/` has its own [license](artwork/fonts/OFL.txt). Claude is a trademark of Anthropic, and ChatGPT and Codex are trademarks of OpenAI. This plugin is not affiliated with either.
