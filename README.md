# Quota

![The Claude and ChatGPT rows in Paseo's sidebar, with Claude's limits open beside them](assets/en/1-sidebar.png)

A [Paseo](https://paseo.sh) plugin that shows your Claude and ChatGPT quota, collected from your normal sessions. It never reads your login tokens, calls Anthropic or OpenAI, or starts a session to get a reading. The interface comes in English and Simplified Chinese, except the cards in Paseo's Usage view, which are in English.

- **Sidebar:** a row for each subscription, with its shortest and longest limit. Once a limit is used up, its percentage becomes the time left until it resets. Select the row for all limits, reset times and the age of the reading. It works even when Usage is turned off in Paseo.
- **Usage:** a Claude Quota and a ChatGPT Quota card in Paseo's own Usage view, when Usage is turned on.
- **Settings:** see which tools are installed and choose which ones to read. You can also choose which limits the sidebar shows, whether percentages mean used or left, when a reading counts as old, and whether to show the account email.

## What it reads

| Tool | Subscription | Which sessions | Where the numbers come from |
| --- | --- | --- | --- |
| Claude Code | Claude | Opened in Paseo after the install | Claude Code's own output |
| Codex | ChatGPT | All on this host, also outside Paseo | The session files Codex keeps |
| Pi | ChatGPT | Opened in Paseo after the install | The replies Pi gets from OpenAI |

The limits shown are the ones the service reports. A plan with only a weekly limit shows only that one.

## Why

Paseo's built-in Claude usage source reads Claude Code's OAuth token and uses it to query Anthropic's usage API. Anthropic's [Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance) say third-party developers may not collect, store, or intermediate Claude.ai credentials, so I would rather not have another tool use mine.

Claude Code already reports quota in its own output whenever it changes. Codex writes it to its session files, and OpenAI sends it to Pi with each reply. This plugin just picks that up. It never touches a token and sends no extra requests.

The trade-off is freshness. Numbers update when one of these tools gets a reply, so they can be out of date while you are idle or using your subscription elsewhere.

## Data it reads and saves

The plugin reads these files on the host where the tools run:

- Claude Code's `.claude.json`, for the account ID, organization and email, so one account's numbers do not appear under another.
- The `env` section of Claude Code's user and project settings, to skip sessions that use an API key or another provider. The plugin checks the same settings in the session's environment variables. Keys and tokens there are only checked for being set. They are never used, saved or sent.
- Paseo's `config.json`, for the Usage switch and the Claude providers' commands and environment, to tell whether the built-in Claude source is on. It is also read for a `CODEX_HOME` set there.
- Codex's session files from the last seven days, in `~/.codex/sessions` or `CODEX_HOME`. They also hold your conversations. The plugin keeps only the plan name, percentages, reset times, and a hash of the account and user IDs that tells accounts apart. It saves none of it: the numbers stay in memory.

In Pi sessions, the plugin loads a small extension that looks only for quota numbers and usage-limit errors in OpenAI's replies.

For Claude it saves the email, plan name, percentages and reset times on that host, in a file only your user can read. For Pi it saves the same without an email, because Pi does not say which account it used. Your connected Paseo apps receive them from the host. Nothing is sent anywhere else. While Usage is on, anyone with read access to the host sees the email on the Claude Quota card, unless you turn off **Show account email**.

## Install

Requires macOS or Linux and Paseo 0.22.4 or later.

1. **Install the plugin** with `paseo plugin add git:n0ctx/paseo-claude-quota`. The app asks once per device whether to allow it.
2. **Reopen running Claude and Pi sessions.** Only sessions opened after the install are collected. Codex needs nothing.

## With Paseo's built-in Claude usage

Both can be on. With Usage on, Paseo then shows two cards: its own **Claude**, which is live because it reads your login and queries Anthropic, and **Claude Quota**, which shows the last collected reading. Claude Quota never uses the built-in numbers.

To use only the passive one, open Settings → Plugins → Quota and turn off **Paseo's built-in Claude usage**. You can turn it back on there. Claude sessions that were already open keep the old setting until you reopen them. Paseo has no switch of its own for this, but its source skips the local login when the Claude command contains `--setting-sources`. The switch adds or removes that flag in `agents.providers.claude.command` in Paseo's config. Paseo already passes the same flag and value to Claude, so Claude loads the same settings either way.

The switch covers the Claude provider and any provider that extends it with its own command. Two cases need another fix: while the Claude provider is disabled, only turning off Usage stops the built-in source, and if you signed in to a Claude subscription inside Pi with `/login`, Paseo reads that login from Pi's own `auth.json`. Pi with an API key is not affected.

## What to expect

- The Claude row says there is no data until Claude's first reply in a new or reopened session, unless another connected host already has a reading. The ChatGPT row appears with its first reading.
- Readings over an hour old are dimmed. You can change the time in settings. After a window resets, it shows "—" until the next reply, because another device may already have used the new window. A limit that your plan no longer has disappears after its reset time. A ChatGPT limit on a single model can stay as "—" for a week.
- If a service resets a limit ahead of time, the new numbers arrive with the next reply, and the details say when it was reset. None of these tools gets a notice about it, so the plugin works it out from the new reset time.
- Pi and Codex on the same ChatGPT account show as one, once both have reported the same plan and reset time. Until then, the Pi reading is listed separately as "account unknown".
- After you switch Claude accounts, sessions that were already open stop contributing until you reopen them. This keeps one account's numbers from appearing under another.
- With several Paseo hosts, install the same version of the plugin on each one. The sidebar compares all of them and shows the newest reading of each limit, for hosts that use the same account. The comparison happens in the app: hosts send each other nothing. A host that goes offline usually still counts with its last reading until you restart the app. On a host with no Claude login, the sidebar shows the accounts of your other hosts, without the email if you turned it off on any connected host that has the account. The card in Paseo's Usage view still shows each host's own reading.
- If you resume a Codex conversation after signing in to another ChatGPT account, its numbers are usually listed separately as "account unknown". They join the right account once that account starts a new conversation. Codex's files do not name the account that resumed one, so the plugin compares reset times. It cannot see the switch if the new account's current period began after the old account's last number, or less than 30 minutes before it. The numbers then count for the old account until the new one starts a conversation. If you use several accounts and OpenAI resets a limit ahead of time, the new numbers are also "account unknown" until you start a conversation.
- In Paseo's Usage card, "Updated" is when the file was read. "Last collected" is the age that matters.
- Not included: extra-usage balance, Claude and Pi in a terminal, custom providers, other subscriptions in Pi, and Claude or Pi on Windows. Codex on Windows has not been tested.

## After updating Paseo or Claude Code

1. If you turned the built-in source off, run `paseo usage ls` with Usage on. An entry with source `claude` means it is active again.
2. After one Claude reply, check that "Collected" in the sidebar row is recent.

## Turn it off

- **Disable:** `paseo plugin disable claude-quota`. New sessions start without the relay and the Pi extension.
- **Uninstall:** `paseo plugin remove claude-quota`, then delete `~/.paseo/plugin-data/claude-quota` once no Claude or Pi session is running. To remove only the saved numbers, use **Delete** in the plugin's settings first.
- **Before uninstalling,** turn **Paseo's built-in Claude usage** back on if you want it. After uninstalling, remove `--setting-sources=user,project,local` from `agents.providers.claude.command` in `~/.paseo/config.json` instead.

## Develop

Requires Node.js 22.18 or later. If the plugin is already installed, remove it first: `paseo plugin remove claude-quota` keeps the saved readings.

```sh
npm install
npm run typecheck
npm test
paseo plugin add "$PWD"
```

After a change, run `paseo plugin reload claude-quota`.

After editing `server/relay.mjs` or `server/pi-extension.mjs`, run `npm run build:collectors`. Paseo evaluates plugin code from memory, so both are embedded as text and written to the plugin's data directory at run time.

The listing images are rendered from [`artwork/art.html`](artwork/art.html), using captures of the plugin with sample data. [`artwork/render.js`](artwork/render.js) says how.

## License

[MIT](LICENSE). The Claude and ChatGPT icon files come from [Paseo](https://github.com/getpaseo/paseo) ([Apache-2.0](shared/ICONS-LICENSE.txt)), and the font in `artwork/` has its own [license](artwork/fonts/OFL.txt). Claude is a trademark of Anthropic, and ChatGPT and Codex are trademarks of OpenAI. This plugin is not affiliated with either.
