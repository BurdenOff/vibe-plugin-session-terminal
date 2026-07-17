import { describe, expect, it } from "bun:test";
import { ttydClientOptionArgs } from "./ttyd-options";

/**
 * Guards the terminal-smoothness parity between the direct session-terminal
 * provider and the tmux provider. A direct shell has no tmux scrollback, so
 * xterm's own `scrollback` option is the only scrollback the user gets — a
 * regression here silently makes browser terminals unscrollable past one
 * screen. The selection flags give iTerm2-style copy ergonomics.
 */
describe("ttydClientOptionArgs", () => {
  const args = ttydClientOptionArgs();

  it("emits well-formed repeated `-t key=value` pairs", () => {
    expect(args.length % 2).toBe(0);
    for (let i = 0; i < args.length; i += 2) {
      expect(args[i]).toBe("-t");
      expect(args[i + 1]).toMatch(/^[a-zA-Z]+=.+/);
    }
  });

  it("configures a generous scrollback buffer", () => {
    const scrollback = args
      .filter((_, i) => i % 2 === 1)
      .find((v) => v.startsWith("scrollback="));
    expect(scrollback).toBeDefined();
    expect(Number(scrollback!.split("=")[1])).toBeGreaterThanOrEqual(10000);
  });

  it("keeps iTerm2-style selection ergonomics in parity with the tmux provider", () => {
    const values = args.filter((_, i) => i % 2 === 1);
    expect(values).toContain("macOptionClickForcesSelection=true");
    expect(values).toContain("rightClickSelectsWord=true");
  });

  it("sets a readable font size and dark theme", () => {
    const values = args.filter((_, i) => i % 2 === 1);
    expect(values).toContain("fontSize=14");
    expect(values.some((v) => v.startsWith("theme="))).toBe(true);
  });
});
