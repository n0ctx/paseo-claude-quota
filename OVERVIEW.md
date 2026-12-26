Claude Quota shows your Claude and ChatGPT limits in Paseo's sidebar: how much of each limit is used, when it resets, and when the numbers were collected. It reads Claude Code, Codex, and Pi with a ChatGPT login.

## How it works

These tools already receive your quota during a normal session. The plugin picks it up in three ways:

- **Claude Code** prints it. The plugin starts each Claude session in Paseo behind a small local relay that passes the output through unchanged.
- **Codex** writes it to its session files. The plugin reads those, so sessions outside Paseo count too.
- **Pi** gets it with OpenAI's replies. The plugin loads a small extension in Pi sessions in Paseo that notes the numbers.

It never reads your login tokens, never sends requests to Anthropic or OpenAI, and never starts a session to get a reading. The trade-off is freshness: numbers update only when one of these tools gets a reply, so they can be out of date while you are idle or using your subscription elsewhere.

## Setup

Reopen running Claude and Pi sessions. Only sessions opened after the install are collected. Codex needs nothing.

Requires Paseo 0.22.4 or later on a macOS or Linux host, and at least one of the three tools signed in to a Claude or ChatGPT account. On Windows, Claude and Pi sessions start normally but are not read, and Codex has not been tested.

When a limit is used up, the sidebar shows the time left until it resets instead of the percentage.

## With Paseo's built-in Claude usage

Both can be on, and each has its own card in Paseo's Usage view. The built-in one is live, because it reads your Claude login and queries Anthropic whenever Usage is on. Claude Quota shows the last collected reading.

To use only Claude Quota, turn off **Paseo's built-in Claude usage** in the plugin's settings. The switch adds or removes `--setting-sources` in the host's Claude command, which makes the built-in source skip your login. Sessions that were already open keep the old setting until you reopen them. If you also signed in to a Claude subscription inside Pi with `/login`, the built-in source can still use that login. Pi with an API key is not affected.

## Several hosts

Install the same version of the plugin on each host. When hosts use the same account, the sidebar shows the newest reading of each limit from all the hosts your app is connected to. The comparison happens in the app, and hosts send each other nothing. A host with no Claude login shows the accounts of your other hosts.

## Settings

- Choose which of the installed tools to read.
- Show the shortest and longest limit in the sidebar, or only one.
- Show percentages as used or left.
- Choose when a reading counts as old and is dimmed.
- Hide the account email.
- Delete saved readings.

If Usage is on in Paseo, the plugin also adds a Claude Quota and a ChatGPT Quota card there, in English.

## Data

The plugin reads these files on the host where the tools run:

- Claude Code's `.claude.json`, for the account ID, organization and email, so one account's numbers do not appear under another.
- The `env` section of Claude Code's user and project settings, to skip sessions that use an API key or another provider. The plugin checks the same settings in the session's environment variables. Keys and tokens there are only checked for being set. They are never used, saved or sent.
- Paseo's `config.json`, for the Usage switch and the Claude providers' commands and environment, to tell whether the built-in Claude source is on, and for a `CODEX_HOME` set there.
- Codex's session files from the last seven days. They also hold your conversations. The plugin keeps only the plan name, percentages, reset times, and a hash that tells accounts apart, in memory, and saves none of it.

For Claude it saves the email, plan name, percentages and reset times on that host, in a file only your user can read. For Pi it saves the same without an email. Your connected Paseo apps receive them from the host. Nothing is sent anywhere else. While Usage is on, anyone with read access to the host sees the email on the Claude Quota card, unless you turn off **Show account email**.

Readings unused for 30 days are deleted when the plugin starts. Uninstalling the plugin leaves its saved readings and the change to the Claude command in place, so delete the readings and set the built-in usage switch the way you want it first. The README explains how to undo the command change.

Not included: extra usage balance, API key and cloud provider sessions, other subscriptions in Pi, and Claude or Pi running in a terminal.
