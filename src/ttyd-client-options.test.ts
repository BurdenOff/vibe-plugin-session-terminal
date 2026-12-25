import { describe, expect, it } from "bun:test";
import {
  TTYD_DOWNLOADS,
  TTYD_LINUX_VERSION,
  TTYD_WINDOWS_VERSION,
  ttydClientOptionArgs,
  ttydManualInstall,
  ttydServerOptionArgs,
} from "./ttyd-options";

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

describe("BOFF-33902: pinned ttyd downloads and Windows single-viewer guard", () => {
  it("never downloads from latest and checks sha256 on every platform", () => {
    const entries = Object.entries(TTYD_DOWNLOADS);
    expect(entries.length).toBeGreaterThanOrEqual(4);
    for (const [, dl] of entries) {
      expect(dl).toBeDefined();
      expect(dl!.url).not.toContain("/latest/");
      expect(dl!.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("pins Windows to 1.7.3 (1.7.4-1.7.7 crash on connect) and Linux to 1.7.7", () => {
    expect(TTYD_DOWNLOADS["win32-x64"]?.url).toContain(
      `/${TTYD_WINDOWS_VERSION}/ttyd.win32.exe`,
    );
    expect(TTYD_DOWNLOADS["win32-arm64"]?.url).toContain(
      `/${TTYD_WINDOWS_VERSION}/ttyd.win32.exe`,
    );
    expect(TTYD_DOWNLOADS["win32-x64"]?.sha256).toBe(
      TTYD_DOWNLOADS["win32-arm64"]?.sha256,
    );
    expect(TTYD_DOWNLOADS["linux-x64"]?.url).toContain(
      `/${TTYD_LINUX_VERSION}/ttyd.x86_64`,
    );
    expect(TTYD_DOWNLOADS["linux-arm64"]?.url).toContain(
      `/${TTYD_LINUX_VERSION}/ttyd.aarch64`,
    );
  });

  it("caps Windows sessions to one viewer (-m 1) and leaves Linux/macOS unchanged", () => {
    expect(ttydServerOptionArgs("win32")).toEqual(["-m", "1"]);
    expect(ttydServerOptionArgs("linux")).toEqual([]);
    expect(ttydServerOptionArgs("darwin")).toEqual([]);
  });

  it("gives actionable Windows manual-install guidance naming 1.7.3 and the one-viewer limit", () => {
    const msg = ttydManualInstall("win32");
    expect(msg).toContain(TTYD_WINDOWS_VERSION);
    expect(msg).toContain("one viewer");
    expect(msg).toContain("WezTerm");
    expect(ttydManualInstall("linux")).toContain(TTYD_LINUX_VERSION);
  });
});
