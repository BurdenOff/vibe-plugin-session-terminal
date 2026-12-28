# @vibecontrols/vibe-plugin-session-terminal

Direct **ttyd** session provider for the VibeControls Agent — a plain terminal
with **no multiplexer** (no tmux / wezterm / zellij) and **no persisted
session**.

`startTerminal` spawns `ttyd` wrapping the login shell directly, so:

- **Native selection / copy-paste** — there is no tmux mouse mode to intercept
  a drag, so click-drag selects text and copies exactly like a local terminal
  (iTerm2-style).
- **Ephemeral** — there is no daemon to reattach to; closing the terminal ends
  the shell. This is the "just open a terminal" mode.

### Several viewers

- **Linux and macOS**: each viewer that opens the terminal gets its own shell
  from ttyd, as before.
- **Windows**: the only ttyd build that works there (1.7.3, pinned and
  checksummed; 1.7.4 to 1.7.7 crash on the first connection) cannot serve two
  clients at once, so it runs with one client and a small built-in fan-out
  sits in front of it. Every viewer shares the one shell, like a tmux session:
  a viewer that joins later first sees the window title and the recent output
  (up to 256 KiB), typing from any writer reaches the same shell, and the
  newest window sets the size. Read-only viewers are filtered by the agent. The
  shell ends 10 seconds after the last viewer closes, so a page reload keeps
  it. If the terminal is not running, viewers are closed with a message that
  says to restart the session.

The provider registers itself as `session-terminal`. The workspace backend
maps `SessionType.TERMINAL` to this provider, so creating a session of type
**Terminal** in the web UI routes here. Agents that don't have this plugin
installed simply fall back to their default multiplexer.

## Capabilities

| feature                                              | supported                     |
| ---------------------------------------------------- | ----------------------------- |
| web terminal (ttyd)                                  | ✅                            |
| several viewers                                      | ✅ (shared screen on Windows) |
| native scrollback / clipboard                        | ✅                            |
| resize (xterm over ws)                               | ✅                            |
| programmatic input / capture (`sendKeys`, `capture`) | ❌ (use tmux/wezterm/zellij)  |
| split panes / tabs / mouse mode                      | ❌                            |

## Prerequisites

- `ttyd` (auto-installed from the official static releases on Linux/Windows;
  `brew install ttyd` on macOS).

## Development

```bash
bun install
bun run sanity   # format:check, lint, type:check, build
```

License: MIT
