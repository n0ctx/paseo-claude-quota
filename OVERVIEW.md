Claude Quota shows your Claude limits in Paseo's sidebar: how much of the 5-hour session and the weekly limit is used, when each resets, and when the numbers were collected.

## How it works

Claude Code prints its quota during a normal session when the numbers change. The plugin reads that output. To do so, it starts each Claude session in Paseo behind a small local relay that passes the output through unchanged.

It never reads your login token, never sends requests to Anthropic, and never starts Claude to get a reading. The trade-off is freshness: numbers update only when Claude replies in Paseo, so they can be out of date while you are idle or using Claude elsewhere.

## Setup

Reopen running Claude sessions. Only sessions opened after the install are collected.

Requires Paseo 0.22.4 or later and Claude Code signed in to a Claude account, on a macOS or Linux host. On Windows, sessions start normally but nothing is collected.

When a limit is used up, the sidebar shows the time left until it resets instead of the percentage.

## With Paseo's built-in Claude usage

Both can be on, and each has its own card in Paseo's Usage view. The built-in one is live, because it reads your Claude login and queries Anthropic whenever Usage is on. Claude Quota shows the last collected reading.

To use only Claude Quota, turn off **Paseo's built-in Claude usage** in the plugin's settings. The switch adds or removes `--setting-sources` in the host's Claude command, which makes the built-in source skip your login. Sessions that were already open keep the old setting until you reopen them. If you also signed in to a Claude subscription inside Pi with `/login`, the built-in source can still use that login. Pi with an API key is not affected.

## Several hosts

Install version 0.0.2 or later on each host. When hosts are signed in to the same Claude account, the sidebar shows the newest reading of each limit from all the hosts your app is connected to. The comparison happens in the app, and hosts send each other nothing. A host with no Claude login shows the accounts of your other hosts.

## Settings

- Show both limits in the sidebar, or only one.
- Show percentages as used or left.
- Choose when a reading counts as old and is dimmed.
- Hide the account email.
- Delete saved readings.

If Usage is on in Paseo, the plugin also adds a Claude Quota card there, in English.

## Data

The plugin reads these files on the host where Claude runs:

- Claude Code's `.claude.json`, for the account ID, organization and email, so one account's numbers do not appear under another.
- The `env` section of Claude Code's user and project settings, to skip sessions that use an API key or another provider. The plugin checks the same settings in the session's environment variables. Keys and tokens there are only checked for being set. They are never used, saved or sent.
- Paseo's `config.json`, for the Usage switch and the Claude providers' commands and environment, to tell whether the built-in Claude source is on.

It saves the email, plan name, percentages and reset times on that host, in a file only your user can read. Your connected Paseo apps receive them from the host. Nothing is sent anywhere else. While Usage is on, anyone with read access to the host sees the email on the Claude Quota card, unless you turn off **Show account email**.

Readings unused for 30 days are deleted when the plugin starts. Uninstalling the plugin leaves its saved readings and the change to the Claude command in place, so delete the readings and set the built-in usage switch the way you want it first. The README explains how to undo the command change.

Not included: per-model weekly limits, extra usage balance, API key and cloud provider sessions, and Claude running in a terminal.
