/**
 * Shared-screen fan-out in front of ttyd for Windows TERMINAL sessions
 * (BOFF-33902).
 *
 * The only ttyd build that works on Windows (1.7.3; 1.7.4 to 1.7.7 crash on the
 * first connect) drops or crashes when a second client connects while the first
 * receives output, so it runs with `-m 1`. On its own that refused every second
 * viewer: a second browser tab got an empty terminal that took no input.
 *
 * This server listens on the port the agent dials for the session and holds the
 * single connection to ttyd for every viewer, the way tmux shares one session
 * between its clients on Linux and macOS:
 *
 * - Every viewer sees the same screen. A viewer that joins later first gets the
 *   window title and preferences ttyd sent, then the most recent output (up to
 *   `replayBytes`), so it does not start from an empty terminal.
 * - Input and resizes of every viewer reach the one shell. Read-only viewers
 *   are filtered by the agent before their frames get here.
 * - The first viewer's handshake starts the shell. A later viewer's handshake is
 *   turned into a resize, so the shell takes the size of the newest window.
 * - Flow control (pause and resume) is per viewer in ttyd; one slow tab must not
 *   stop the shell for everyone, so those frames are not forwarded.
 * - When the last viewer leaves, the connection to ttyd (and with it the shell)
 *   ends after `idleCloseMs`, as plain ttyd ends the shell when its tab closes.
 *   A reload within that time keeps the shell.
 * - Plain HTTP (ttyd's page and its assets, which the agent proxies for the
 *   terminal iframe) is passed through to ttyd unchanged.
 *
 * Protocol (ttyd 1.7): client frames start with '0' input, '1' resize,
 * '2' pause, '3' resume or '{' (the JSON handshake); server frames start with
 * '0' output, '1' window title or '2' preferences.
 *
 * Kept free of the plugin SDK so it can be tested with a stand-in ttyd.
 */
import type { Server, ServerWebSocket } from "bun";

export interface TtydFanoutLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

export interface TtydFanoutOptions {
  /** Address and port the agent dials for the session. */
  host: string;
  port: number;
  /** Where ttyd itself listens. */
  upstreamHost: string;
  upstreamPort: number;
  /** ttyd's WebSocket path and sub-protocol. */
  wsPath: string;
  subprotocol: string;
  /** Output kept for viewers that join later. Default 256 KiB. */
  replayBytes?: number;
  /** How long the shell outlives its last viewer. Default 10 s. */
  idleCloseMs?: number;
  /** Most viewers at once. Default 16. */
  maxViewers?: number;
  log?: TtydFanoutLogger;
}

export interface TtydFanout {
  readonly port: number;
  /** Viewers connected now. */
  viewerCount(): number;
  /** True while the shared connection to ttyd is open. */
  upstreamOpen(): boolean;
  /** Closes every viewer and the connection to ttyd, and stops listening. */
  stop(): void;
}

export const DEFAULT_REPLAY_BYTES = 256 * 1024;
export const DEFAULT_IDLE_CLOSE_MS = 10_000;
export const DEFAULT_MAX_VIEWERS = 16;

const CLIENT_INPUT = 0x30; // '0'
const CLIENT_RESIZE = 0x31; // '1'
const CLIENT_PAUSE = 0x32; // '2'
const CLIENT_RESUME = 0x33; // '3'
const CLIENT_HANDSHAKE = 0x7b; // '{'
const SERVER_OUTPUT = 0x30; // '0'
const SERVER_TITLE = 0x31; // '1'
const SERVER_PREFERENCES = 0x32; // '2'

/** Close reasons a viewer may see; the app shows them as the terminal's state. */
export const FANOUT_CLOSE = {
  tooManyViewers:
    "Too many viewers on this terminal; close another tab and try again",
  terminalEnded: "The terminal ended",
  terminalUnavailable:
    "The terminal is not running on the agent; restart the session",
  stopped: "The terminal was stopped",
} as const;

type Frame = Uint8Array;
/**
 * `overflow` marks a viewer that arrived over the cap: it is accepted only to
 * read why it cannot join (BOFF-37078) and is never counted or joined.
 */
type ViewerData = { id: number; overflow: boolean };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * An output frame that prints `reason` as its own line in the viewer's
 * terminal. ttyd's page shows only "Connection Closed" on a close and never
 * the close reason, so the reason is written into the terminal first
 * (BOFF-37078).
 */
export function noticeFrame(reason: string): Frame {
  return encoder.encode(`0\r\n\x1b[1;33m${reason}\x1b[0m\r\n`);
}

function toFrame(data: string | ArrayBuffer | ArrayBufferView): Frame {
  if (typeof data === "string") return encoder.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * The resize frame for a viewer's handshake (`{"columns":..,"rows":..}`), or
 * null when the handshake carries no usable size.
 */
export function handshakeToResize(frame: Frame): Frame | null {
  try {
    const parsed: unknown = JSON.parse(decoder.decode(frame));
    if (parsed === null || typeof parsed !== "object") return null;
    const { columns, rows } = parsed as { columns?: unknown; rows?: unknown };
    if (
      typeof columns !== "number" ||
      typeof rows !== "number" ||
      !Number.isInteger(columns) ||
      !Number.isInteger(rows) ||
      columns <= 0 ||
      rows <= 0
    )
      return null;
    return encoder.encode(`1${JSON.stringify({ columns, rows })}`);
  } catch {
    return null;
  }
}

/** Keeps the newest output frames up to a byte budget (whole frames only). */
export class ReplayBuffer {
  private frames: Frame[] = [];
  private bytes = 0;

  constructor(private readonly limit: number) {}

  push(frame: Frame): void {
    if (this.limit <= 0) return;
    const copy = frame.slice();
    this.frames.push(copy);
    this.bytes += copy.byteLength;
    while (this.bytes > this.limit && this.frames.length > 1) {
      const dropped = this.frames.shift();
      if (dropped) this.bytes -= dropped.byteLength;
    }
    // A single frame larger than the budget keeps only its newest bytes,
    // still as an output frame.
    if (this.bytes > this.limit && this.frames.length === 1) {
      const only = this.frames[0];
      if (only) {
        const tail = new Uint8Array(this.limit);
        tail[0] = SERVER_OUTPUT;
        tail.set(only.subarray(only.byteLength - (this.limit - 1)), 1);
        this.frames[0] = tail;
        this.bytes = tail.byteLength;
      }
    }
  }

  snapshot(): Frame[] {
    return [...this.frames];
  }

  size(): number {
    return this.bytes;
  }

  clear(): void {
    this.frames = [];
    this.bytes = 0;
  }
}

export function startTtydFanout(options: TtydFanoutOptions): TtydFanout {
  const replayLimit = options.replayBytes ?? DEFAULT_REPLAY_BYTES;
  const idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
  const maxViewers = options.maxViewers ?? DEFAULT_MAX_VIEWERS;
  const log = options.log;
  const upstreamUrl = `ws://${options.upstreamHost}:${options.upstreamPort}${options.wsPath}`;
  const upstreamHttp = `http://${options.upstreamHost}:${options.upstreamPort}`;

  const viewers = new Set<ServerWebSocket<ViewerData>>();
  const replay = new ReplayBuffer(replayLimit);
  const meta = new Map<number, Frame>();
  let upstream: WebSocket | null = null;
  let upstreamReady = false;
  let handshakeSent = false;
  let pending: Frame[] = [];
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextViewerId = 1;
  let stopped = false;

  const cancelIdle = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resetUpstreamState = (): void => {
    upstream = null;
    upstreamReady = false;
    handshakeSent = false;
    pending = [];
    replay.clear();
    meta.clear();
  };

  const closeViewers = (code: number, reason: string): void => {
    const notice = noticeFrame(reason);
    for (const viewer of [...viewers]) {
      try {
        viewer.send(notice);
        viewer.close(code, reason);
      } catch {
        /* already closed */
      }
    }
    viewers.clear();
  };

  const sendUpstream = (frame: Frame): void => {
    if (upstream && upstreamReady) upstream.send(frame);
    else pending.push(frame);
  };

  const openUpstream = (): void => {
    const ws = new WebSocket(upstreamUrl, [options.subprotocol]);
    ws.binaryType = "arraybuffer";
    upstream = ws;
    ws.addEventListener("open", () => {
      if (upstream !== ws) return;
      upstreamReady = true;
      for (const frame of pending) ws.send(frame);
      pending = [];
    });
    ws.addEventListener("message", (event) => {
      if (upstream !== ws) return;
      const frame = toFrame(event.data as string | ArrayBuffer);
      const kind = frame[0];
      if (kind === SERVER_OUTPUT) replay.push(frame);
      else if (kind === SERVER_TITLE || kind === SERVER_PREFERENCES)
        meta.set(kind, frame.slice());
      for (const viewer of viewers) {
        try {
          viewer.send(frame);
        } catch {
          /* viewer gone; its close handler removes it */
        }
      }
    });
    ws.addEventListener("close", (event) => {
      if (upstream !== ws) return;
      const opened = upstreamReady;
      resetUpstreamState();
      cancelIdle();
      log?.info("ttyd connection closed", {
        code: event.code,
        viewers: viewers.size,
      });
      closeViewers(
        opened ? 1000 : 1011,
        opened ? FANOUT_CLOSE.terminalEnded : FANOUT_CLOSE.terminalUnavailable,
      );
    });
    ws.addEventListener("error", () => {
      if (upstream !== ws) return;
      log?.warn("ttyd connection error", {
        upstreamPort: options.upstreamPort,
      });
    });
  };

  const closeUpstream = (): void => {
    const ws = upstream;
    resetUpstreamState();
    if (ws) {
      try {
        ws.close(1000, "No viewers left");
      } catch {
        /* already closed */
      }
    }
  };

  const server: Server<ViewerData> = Bun.serve<ViewerData>({
    hostname: options.host,
    port: options.port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (
        url.pathname === options.wsPath &&
        req.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        const offered = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((p) => p.trim());
        if (!offered.includes(options.subprotocol))
          return new Response(
            `Expected the "${options.subprotocol}" WebSocket sub-protocol`,
            {
              status: 400,
            },
          );
        // A viewer over the cap is still accepted, only to read why it cannot
        // join: a refused upgrade (HTTP 503) shows nothing in ttyd's page and
        // makes it reconnect in a loop (BOFF-37078).
        const overflow = viewers.size >= maxViewers;
        const upgraded = srv.upgrade(req, {
          data: { id: nextViewerId++, overflow },
          headers: { "Sec-WebSocket-Protocol": options.subprotocol },
        });
        return upgraded
          ? undefined
          : new Response("WebSocket upgrade failed", { status: 400 });
      }
      // ttyd's page, assets and token: passed through unchanged.
      const headers = new Headers(req.headers);
      headers.delete("host");
      try {
        const body =
          req.method === "GET" || req.method === "HEAD"
            ? undefined
            : await req.arrayBuffer();
        return await fetch(`${upstreamHttp}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          body,
          redirect: "manual",
        });
      } catch {
        return new Response(FANOUT_CLOSE.terminalUnavailable, { status: 502 });
      }
    },
    websocket: {
      open(ws) {
        if (ws.data.overflow) {
          log?.info("Terminal viewer refused: too many viewers", {
            viewer: ws.data.id,
            viewers: viewers.size,
          });
          ws.send(noticeFrame(FANOUT_CLOSE.tooManyViewers));
          // 1000, not 1013: ttyd reconnects at once on any other code, which
          // would hit the cap again and again. On 1000 it offers "Press
          // Enter to Reconnect", which works once another tab is closed.
          ws.close(1000, FANOUT_CLOSE.tooManyViewers);
          return;
        }
        cancelIdle();
        viewers.add(ws);
        // A viewer that joins a running shell sees what the others see.
        for (const frame of meta.values()) ws.send(frame);
        for (const frame of replay.snapshot()) ws.send(frame);
        if (!upstream) openUpstream();
        log?.info("Terminal viewer joined", {
          viewer: ws.data.id,
          viewers: viewers.size,
        });
      },
      message(ws, message) {
        // A refused viewer never reaches the shell.
        if (ws.data.overflow) return;
        const frame = toFrame(message);
        const kind = frame[0];
        if (kind === CLIENT_HANDSHAKE) {
          if (!handshakeSent) {
            handshakeSent = true;
            sendUpstream(frame);
            return;
          }
          const resize = handshakeToResize(frame);
          if (resize) sendUpstream(resize);
          return;
        }
        if (kind === CLIENT_INPUT || kind === CLIENT_RESIZE) {
          // Nothing reaches the shell before the first handshake has started it.
          if (!handshakeSent) return;
          sendUpstream(frame);
          return;
        }
        if (kind === CLIENT_PAUSE || kind === CLIENT_RESUME) return;
        log?.warn("Dropped an unknown terminal frame", {
          viewer: ws.data.id,
          kind,
        });
      },
      close(ws) {
        if (ws.data.overflow) return;
        viewers.delete(ws);
        log?.info("Terminal viewer left", {
          viewer: ws.data.id,
          viewers: viewers.size,
        });
        if (viewers.size === 0 && upstream && !stopped) {
          cancelIdle();
          idleTimer = setTimeout(() => {
            idleTimer = null;
            if (viewers.size === 0) closeUpstream();
          }, idleCloseMs);
        }
      },
    },
  });

  return {
    port: server.port ?? options.port,
    viewerCount: () => viewers.size,
    upstreamOpen: () => upstreamReady,
    stop: () => {
      if (stopped) return;
      stopped = true;
      cancelIdle();
      closeViewers(1001, FANOUT_CLOSE.stopped);
      closeUpstream();
      server.stop(true);
    },
  };
}
