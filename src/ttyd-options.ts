/**
 * xterm.js client options passed to ttyd as repeated `-t key=value` args.
 * Kept in parity with the tmux provider so a direct (non-multiplexer) session
 * feels identical: readable font + dark theme, iTerm2-style selection
 * ergonomics, and — critically — a generous local scrollback buffer (a direct
 * shell has no tmux history, so xterm's own scrollback is the ONLY scrollback).
 *
 * Kept in its own dependency-free module so the parity is unit-testable without
 * importing the plugin entrypoint (which pulls elysia + the plugin SDK).
 */
export function ttydClientOptionArgs(): string[] {
  return [
    "-t",
    "fontSize=14",
    "-t",
    `theme={"background":"#1e1e1e","foreground":"#cccccc"}`,
    "-t",
    "macOptionClickForcesSelection=true",
    "-t",
    "rightClickSelectsWord=true",
    "-t",
    "scrollback=10000",
  ];
}
