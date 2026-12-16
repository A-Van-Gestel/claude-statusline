# Claude Code status line

Model, effort, context use and tokens, prompt-cache TTL and the 5h / 7d rate-limit windows —
each as a compact gauge with a reset countdown.

```
Opus 5.5 - medium │ ctx █████░░░░░  47% (472k / 1M) · cache  0h 43m │ 5h █░░░░░░░░░   6% ·  4h 45m │ 7d ███░░░░░░░  30% ·  2d 13h
```

Zero dependencies, no subprocesses, no network. One `node` process per render
(~40 ms, almost all of it interpreter startup) plus a few small file reads.

## Install

Drop `statusline.cjs` in your Claude Code config directory (`~/.claude` on
Linux/macOS, `%USERPROFILE%\.claude` on Windows) and add this to
`settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node -e \"require(require('os').homedir()+'/.claude/statusline.cjs')\"",
    "refreshInterval": 30
  }
}
```

Requires `node` on `PATH`. The command deliberately contains no `~` or `$HOME`:
Node resolves the home directory itself, so the same line works under bash, Git
Bash, WSL, `cmd` and PowerShell.

`refreshInterval` is what makes the countdowns tick while you are idle — the
status line is otherwise only redrawn on events, so without it a countdown
freezes at whatever it read when you last typed. It is read at startup, so
changing it needs a restart; the script itself is re-read every render.

**Optional QOL:** set `refreshInterval` to `10`. At 30 the seconds-only
countdowns (the last ten minutes of any timer) step in 30-second jumps while
idle; at 10 the final minute reads close to true. The cost is one ~40 ms `node`
run per tick in each open session; the state file is only rewritten on change.

**WSL and Windows on one account:** each has its own config directory, so each
keeps its own state file and an idle session on one side never sees the
other's readings. To share one, point the WSL side at the Windows file with
`STATUSLINE_STATE_FILE` (an absolute path; anything else is ignored) in the
WSL `settings.json`:

```json
{
  "env": { "STATUSLINE_STATE_FILE": "/mnt/c/Users/<you>/.claude/.statusline-state.json" }
}
```

Sessions on different accounts can share the file safely: each reads and
writes only its own account's slot. The account is read from `.claude.json`,
not from the running session, so after a `/login` to another account, the
sessions already open on that side count toward the new account until they
restart. Both sides must run the same script
version. Through `/mnt/c` a WSL render
takes ~20 ms longer, and mode `0600` is not enforced there — the Windows
profile's own permissions apply instead.

## Settings

Optional: `statusline-settings.json` next to the script's state file, in the
config directory. It is read on every render, so a change shows without a
restart. A missing or invalid file, or a value of the wrong type, means the
defaults.

```json
{
  "showContextTokens": true,
  "debugLog": false
}
```

| Key | Default | Effect |
|---|---|---|
| `showContextTokens` | `true` | the `(472k / 1M)` counts after the `ctx` percentage |
| `debugLog` | `false` | `true` logs payloads to `statusline-debug.jsonl` in the config directory, an absolute path logs there; see [Investigating](#investigating) |

## What each field means

| Field | Source | Notes |
|---|---|---|
| model + effort | `model.display_name`, `effort.level` | effort omitted on models without it |
| `ctx` | `context_window.used_percentage` | `--%` before the first turn |
| `(472k / 1M)` | `context_window.total_input_tokens`, auto-compact window | hidden when the terminal is too narrow |
| `cache` | `prompt_cache.expires_at` / `.ttl` / `.requests` | absent until a turn is cached; trailing `↻` while the server keeps it warm |
| `5h` / `7d` | `rate_limits.five_hour` / `.seven_day` | subscription windows |

Colours: green under 70%, yellow 70–89%, red 90%+. The cache countdown is grey
until the last quarter of its TTL, yellow there, red inside the last twelfth,
then red `COLD`.

Countdowns gain precision as they shrink — `2d 13h` → `4h 45m` → `9m 30s` —
so the final minutes of a 5-minute cache tier stay readable. Every form is
seven columns wide, and every percentage four, so nothing reflows as values
change. Status symbols such as `↻` trail the cache countdown and take space
only while they are on, so the line shifts once when one appears.

## Deliberate behaviours

**The maximum is the auto-compact window, not the model's full context.** That
is what `used_percentage` is measured against since 2.1.336, so the counts and
the percentage agree. The payload does not carry it, so the script takes
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then the project and user `settings.json`
(the model's `modelSettings` entry before `autoCompactWindow`), then the 400k
default of 1M models, capped at `context_window_size`. With auto-compaction off
it is the full context.

The result is checked against `total_input_tokens` / `used_percentage`. When
they disagree — `--autocompact`, managed settings, a resumed session running
at 1M — the full context or the nearest 100k step that does agree is shown. A
window that is none of these reads as the full context.

**Unknown is not zero.** A window never measured reads `--%`; one *past its
reset* reads `0%`, because a reset window genuinely starts empty. Same for
`ctx`: `--%` before the first turn, `0%` for a turn too small to register.

**Rate limits are shared across sessions.** They are account-wide, but each
session's payload repeats whatever its own process last heard from the API, so
an idle session's reading falls behind. The newest reading any session has seen
is kept in `~/.claude/.statusline-state.json` (mode `0600`), one slot per
logged-in account (`oauthAccount.accountUuid` in `.claude.json`, else
`default`): a later window wins, and within one window the higher usage, since
usage only rises until the reset. A slot whose windows have all reset is
dropped. An idle session therefore follows the active one within one
`refreshInterval`, and a new session inherits the reading instead of starting
blank. Placeholders are never persisted. When every session is idle, usage
from elsewhere (claude.ai, another machine) shows up only after the next
response.

**The cache countdown survives a resume.** The CLI's prompt-cache tracker lives
in memory, so a resumed session reports nothing until its first response even
though the cache is still warm. The last expiry is stored per session to bridge
that gap; a live reading always wins, and entries are dropped a day past expiry.

**The cache countdown follows the server keepalive.** On accounts where Claude
Code runs its cache keepalive, the main session uses the 5-minute tier and the
CLI renews it every ~30 s for as long as there was activity in the last hour
(`activityWindowMinutes`, read from the CLI's cached feature flags in
`~/.claude.json`, default 60). A renewal moves `expires_at` without a new
request, which is how the script spots one. While renewals arrive, the segment
counts down to when the cache will really go cold — last request + window +
TTL — followed by `↻` (`cache  1h 04m ↻`). Without renewals for 150 s the `↻`
drops and the plain expiry shows again, so failed or stopped touches still end
in `COLD`.

**Overages tell the truth.** Past 100% the gauge saturates but the number does
not, so `105%` reads as `105%`.

Writes go to a temp file opened `wx` and are renamed into place, and each write
merges other sessions' entries from a read taken at write time — several
sessions share this one file and all of them write to it on the same timer. A
file that exists but cannot be read, as during another process's rename, is
left alone for that frame rather than overwritten; a corrupt one is replaced.

## Optional integrations

The trailing `[CAVEMAN]` badge is for the
[caveman plugin](https://github.com/JuliusBrussee/caveman) and is **entirely
optional** — without the plugin its flag file does not exist and nothing
renders, so the script is safe to use as-is on instances that don't have it.
Delete `cavemanBadge` and its call in `render` if you would rather not carry
the code at all.

## Tests

```
node --test test/*.test.cjs
```

Each test renders the script in a child process against a throwaway config dir,
with `Date.now` pinned by `test/fake-clock.cjs`. No dependencies.

`test/stress.cjs` is a manual check for the shared state file, outside the
suite: start several at once against one file — from Windows and WSL when they
share it — and each prints its failures and render timings.

```
node test/stress.cjs /absolute/path/to/scratch-state.json a 60
```

Point it at a scratch file, never the live one: it writes made-up readings.

## Investigating

Set `debugLog` in `statusline-settings.json` and every render appends
`{ at, payload }` as one JSON line — the exact payload the CLI sent. Turn it off
when done, as the file grows by a line per render. `STATUSLINE_DEBUG_LOG` (an
absolute path, in `settings.json` → `env`) does the same and takes precedence,
but needs a session restart.

To trace a payload field back to the code that builds it, search the CLI binary
(`~/.local/share/claude/versions/<version>`) with
`python tools/find-in-binary.py <binary> <out dir> <anchor>...` — for example
`rate_limits:` — and read the windows it writes.

## A caveat worth knowing

The keepalive flag (`tengu_sequential_cloud`) is internal to Claude Code and may
change or disappear without notice; if it goes, the window falls back to 60
minutes.

The keepalive countdown is an estimate in two places: typing without sending
also extends the server's window but is invisible here (the segment then falls
back to the live expiry), and a resumed session's touches do not reach the
payload, so its bridged countdown can read `COLD` while the server still keeps
the cache warm.

Field names for everything else, `prompt_cache` included, come from the documented schema and are stable.

## Verified against

Claude Code 2.1.259, Node 24, Linux; the keepalive countdown against 2.1.299,
Node 26, Windows; rate-limit sharing against 2.1.299 on Windows and WSL. The
payload contract (`prompt_cache`, `rate_limits`, `context_window`, `effort`)
was checked against the CLI binary rather than assumed.
