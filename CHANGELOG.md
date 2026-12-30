# Changelog

## 0.0.6

- The line for an even pace and the forecast follow the clock until the reset, however old the reading is. They used to stop once it was old, so a limit could look overspent when it was not.
- Codex sessions count when your Codex config gives OpenAI another name, for example to turn off websockets. Providers with their own address, key or headers still do not count.
- Archived Codex sessions count too. Numbers of a short session that was archived right away used to be missed.
- When OpenAI ends a period early, an older reading without an account no longer stays as an "Account unknown" card until its old reset time. It joins the account that was in that period. A reading that fits two accounts stays separate.
- After you switch ChatGPT accounts in Pi, a limit on one model or a refusal of the first account no longer shows on the card of the second. When a reply does not say whose it is, its limits only join an account that they fit. Others are listed as "Account unknown", or left out until the next reply. Two accounts of one person stay apart too, when their reset times prove that there are two. Reopen Pi sessions to get the new collector.
- When a limit has reset, an open Codex session that writes its old number again no longer hides the new number from Pi or another host, or brings the same notification twice.
- The settings say that Codex sessions outside Paseo are always read.
- The switch for Paseo's built-in Claude usage is gone. Whether Paseo queries Anthropic is a choice to make in Paseo. If you had turned it off, it stays off: the plugin leaves your Claude command as it is. The README says how to change it by hand.

## 0.0.5

- The details say where each limit is heading: how much will be used by the reset, or when it runs out. This replaces the line that compared you with an even pace.
- Notifications, each kind with its own switch and one for the 5-hour and the weekly limit:
  - At a percentage you set for each limit, from 1 to 99. On at first, at 80%.
  - Each time use gets ahead of an even pace. On at first for the weekly limit.
  - When a limit resets. Off at first.
- On a plan with only a weekly limit, the choices for the 5-hour limit are hidden.
- Works with Paseo 0.23. Sessions of an extra Claude, Codex or Pi account that you add in Paseo are collected too. Ones that use an API key or another service are not, because their replies bring no quota.
- The line for an even pace now moves with the time between readings. It stops once the reading is old.

## 0.0.4

- A thin line on each bar marks an even pace, and the details say how far you are ahead of it or behind.
- A warning sign in the sidebar shows that a limit on a single model is used up. The details name the model and its reset time, and say that the rest still works.
- The details show the tool, host and age of each reading, and whether that host is offline.
- Pi and Codex are matched by a hash of the user ID in OpenAI's replies, not only by plan and reset time.
- With several accounts, you can pin the one the sidebar shows.
- Settings and details say when a session needs reopening, when replies bring no numbers, and when collecting failed.
- Optional: collect from Claude Code and Pi outside Paseo. Off by default.
- Windows: Claude sessions in Paseo are read, and Pi once you turn it on under Terminal sessions. Not tested on a real Windows computer.
- A ChatGPT limit that your plan no longer has disappears after its reset time. It used to stay as "—" for a week.
- An old reading on one host no longer hides newer ChatGPT numbers from another.
- An older number that Codex writes again no longer replaces a newer one from another host.
- An old limit on a single model no longer makes the whole account look old. It shows its own time instead.
- A limit shows 100% only when it is used up.
- A tool you turned off always stays in the settings, so you can turn it on again.
- Claude sessions still start if Node.js or the plugin's files were removed while Paseo was running.
- When you sign in to another ChatGPT account and resume an old Codex conversation, its numbers are listed as "account unknown" instead of counting for the old account, if the reset times show the switch.
- The switch for Paseo's built-in Claude usage no longer overwrites a command you edited in Paseo's config but have not reloaded.
- Two Pi sessions that save at the same moment no longer lose a number.
- One damaged or unreadable Codex file or folder no longer stops the other numbers.

## 0.0.3

- The plugin is now called Quota. Its ID is still `claude-quota`, so an update keeps your settings and readings.
- Shows ChatGPT quota as well, read from Codex and from Pi with a ChatGPT login.
- Settings list the installed tools and let you choose which ones to read.
- Shows whatever limits the service reports, of any length. A Claude limit that your plan no longer has, such as the 5-hour one, disappears at its reset time instead of staying.
- Says when a service reset a limit ahead of time.
- With several hosts, update each one: hosts on 0.0.2 or earlier show only their own readings.
- Works side by side with Paseo's built-in Claude usage: each has its own card, and the warnings about the built-in one are gone.
- The built-in Claude usage can be turned on again in settings, not only off.
- The plugin's Claude card in Usage is now called Claude Quota, and there is a ChatGPT Quota card as well.

## 0.0.2

- With several hosts on the same Claude account, the sidebar and settings show the newest reading of each limit from all connected hosts.
- A host with no Claude login shows the readings of your other hosts instead of nothing.
- When a limit is used up, the sidebar shows the time left until it resets.

## 0.0.1

- Claude row in the sidebar with the 5-hour and weekly limits, and details on select.
- Claude card in Paseo's Usage view.
- Settings for the limits shown, used or left, the age that counts as old, and the account email.
- One-step switch to turn off Paseo's built-in Claude source.
- English and Simplified Chinese.
