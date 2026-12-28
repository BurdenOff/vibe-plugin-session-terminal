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
import type {
  BinaryDownload,
  ToolPlatform,
} from "@vibecontrols/plugin-sdk/install";

export const TTYD_WINDOWS_VERSION = "1.7.3";
export const TTYD_LINUX_VERSION = "1.7.7";
/** Separate cache dir on Windows so a crashing newer ttyd is never reused. */
export const TTYD_WINDOWS_CACHE_NAME = `ttyd-${TTYD_WINDOWS_VERSION}`;

const TTYD_WINDOWS_DOWNLOAD: BinaryDownload = {
  url: `https://github.com/tsl0922/ttyd/releases/download/${TTYD_WINDOWS_VERSION}/ttyd.win32.exe`,
  sha256: "0d85063074de5f4d1a12431463391a61e356132b03471a93f466f34d248262fc",
  archive: "raw",
};

/**
 * Pinned, sha256-verified ttyd downloads (BOFF-33902).
 *
 * On Windows, ttyd 1.7.4 through 1.7.7 crash (access violation, exit 5) on the
 * first WebSocket connect before any shell starts. ttyd 1.7.3 works reliably
 * for a single viewer per session (paired with `-m 1` below so a second viewer
 * cannot trigger its multi-client crash). Windows on Arm runs the x64 build
 * under emulation.
 */
export const TTYD_DOWNLOADS: Partial<Record<ToolPlatform, BinaryDownload>> = {
  "linux-x64": {
    url: `https://github.com/tsl0922/ttyd/releases/download/${TTYD_LINUX_VERSION}/ttyd.x86_64`,
    sha256: "8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55",
    archive: "raw",
  },
  "linux-arm64": {
    url: `https://github.com/tsl0922/ttyd/releases/download/${TTYD_LINUX_VERSION}/ttyd.aarch64`,
    sha256: "b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165",
    archive: "raw",
  },
  "win32-x64": TTYD_WINDOWS_DOWNLOAD,
  "win32-arm64": TTYD_WINDOWS_DOWNLOAD,
};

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

/**
 * Extra ttyd server flags for the current platform. On Windows, ttyd 1.7.3
 * drops or crashes when a second client connects while the first receives
 * output, so it takes one client (`-m 1`): the viewer fan-out (ttyd-fanout.ts)
 * is that client and shares the shell with every viewer.
 */
export function ttydServerOptionArgs(
  platform: NodeJS.Platform = process.platform,
): string[] {
  return platform === "win32" ? ["-m", "1"] : [];
}

/**
 * True where viewers reach ttyd through the shared-screen fan-out instead of
 * directly (BOFF-33902): Windows only. Linux and macOS keep plain ttyd, where
 * each viewer gets its own shell as before.
 */
export function usesViewerFanout(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32";
}

/** Actionable manual-install guidance for the current platform. */
export function ttydManualInstall(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") return "Install ttyd with: brew install ttyd";
  if (platform === "win32")
    return `Download ttyd ${TTYD_WINDOWS_VERSION} (not 1.7.4-1.7.7, which crash on connect) from https://github.com/tsl0922/ttyd/releases/tag/${TTYD_WINDOWS_VERSION}.`;
  return `Install ttyd with your package manager (e.g. apt install ttyd) or from https://github.com/tsl0922/ttyd/releases/tag/${TTYD_LINUX_VERSION}`;
}
