import { afterEach, describe, expect, it } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import {
  FANOUT_CLOSE,
  ReplayBuffer,
  handshakeToResize,
  noticeFrame,
  startTtydFanout,
  type TtydFanout,
} from "./ttyd-fanout";

/**
 * BOFF-33902: Windows TERMINAL sessions run ttyd 1.7.3 with `-m 1`. The fan-out
 * holds the one ttyd connection for every viewer, so a second tab sees the
 * first tab's output and can type. A stand-in ttyd records what reaches it.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const frame = (s: string) => enc.encode(s);
const text = (b: ArrayBuffer | Uint8Array | string) =>
  typeof b === "string"
    ? b
    : dec.decode(b instanceof ArrayBuffer ? new Uint8Array(b) : b);

interface FakeTtyd {
  server: Server<{ n: number }>;
  port: number;
  /** Frames ttyd received, per connection, as text. */
  received: string[][];
  connections: ServerWebSocket<{ n: number }>[];
  send(s: string): void;
  closeAll(code?: number): void;
}

function startFakeTtyd(): FakeTtyd {
  const received: string[][] = [];
  const connections: ServerWebSocket<{ n: number }>[] = [];
  let n = 0;
  const server = Bun.serve<{ n: number }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const ok = srv.upgrade(req, {
          data: { n: n++ },
          headers: { "Sec-WebSocket-Protocol": "tty" },
        });
        return ok ? undefined : new Response("no", { status: 400 });
      }
      if (url.pathname === "/token") return Response.json({ token: "" });
      return new Response(`ttyd page ${url.pathname}${url.search}`, {
        headers: { "content-type": "text/html" },
      });
    },
    websocket: {
      open(ws) {
        received[ws.data.n] = [];
        connections.push(ws);
        ws.send(frame("1title"));
        ws.send(frame('2{"fontSize":14}'));
      },
      message(ws, m) {
        received[ws.data.n]?.push(text(m as string | Uint8Array));
      },
      close(ws) {
        const i = connections.indexOf(ws);
        if (i >= 0) connections.splice(i, 1);
      },
    },
  });
  return {
    server,
    port: server.port ?? 0,
    received,
    connections,
    send: (s) => {
      for (const c of connections) c.send(frame(s));
    },
    closeAll: (code = 1000) => {
      for (const c of [...connections]) c.close(code, "bye");
    },
  };
}

interface Viewer {
  ws: WebSocket;
  frames: string[];
  closed: Promise<{ code: number; reason: string }>;
}

async function connectViewer(port: number, protocol = "tty"): Promise<Viewer> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [protocol]);
  ws.binaryType = "arraybuffer";
  const frames: string[] = [];
  ws.addEventListener("message", (e) =>
    frames.push(text(e.data as ArrayBuffer)),
  );
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (e) =>
      resolve({ code: e.code, reason: e.reason }),
    ),
  );
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () =>
      reject(new Error("viewer could not connect")),
    );
  });
  return { ws, frames, closed };
}

/** A fresh Sec-WebSocket-Key (16 random bytes, base64), as a browser sends. */
function randomWebSocketKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
    "base64",
  );
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

let ttyd: FakeTtyd | null = null;
let fanout: TtydFanout | null = null;

afterEach(() => {
  fanout?.stop();
  fanout = null;
  ttyd?.server.stop(true);
  ttyd = null;
});

function start(
  extra: Partial<Parameters<typeof startTtydFanout>[0]> = {},
): TtydFanout {
  ttyd = startFakeTtyd();
  fanout = startTtydFanout({
    host: "127.0.0.1",
    port: 0,
    upstreamHost: "127.0.0.1",
    upstreamPort: ttyd.port,
    wsPath: "/ws",
    subprotocol: "tty",
    idleCloseMs: 50,
    ...extra,
  });
  return fanout;
}

describe("startTtydFanout", () => {
  it("lets a second viewer see the first viewer's output and type into the same shell", async () => {
    const f = start();
    const a = await connectViewer(f.port);
    a.ws.send(frame('{"AuthToken":"","columns":120,"rows":30}'));
    await until(() => ttyd!.received[0]?.length === 1);
    a.ws.send(frame("0echo one\r"));
    ttyd!.send("0one\r\n");
    await until(() => a.frames.includes("0one\r\n"));

    const b = await connectViewer(f.port);
    // The late viewer starts with the title, preferences and earlier output.
    await until(() => b.frames.includes("0one\r\n"));
    expect(b.frames.slice(0, 3)).toEqual([
      "1title",
      '2{"fontSize":14}',
      "0one\r\n",
    ]);

    // Its handshake becomes a resize of the shared shell, not a second shell.
    b.ws.send(frame('{"AuthToken":"","columns":80,"rows":24}'));
    b.ws.send(frame("0echo two\r"));
    await until(() => ttyd!.received[0]?.length === 4);
    expect(ttyd!.received.length).toBe(1);
    expect(ttyd!.received[0]).toEqual([
      '{"AuthToken":"","columns":120,"rows":30}',
      "0echo one\r",
      '1{"columns":80,"rows":24}',
      "0echo two\r",
    ]);

    // New output reaches both.
    ttyd!.send("0two\r\n");
    await until(
      () => a.frames.includes("0two\r\n") && b.frames.includes("0two\r\n"),
    );
    expect(f.viewerCount()).toBe(2);
    expect(f.upstreamOpen()).toBe(true);
  });

  it("forwards resizes but not per-viewer flow control", async () => {
    const f = start();
    const a = await connectViewer(f.port);
    a.ws.send(frame('{"columns":100,"rows":40}'));
    a.ws.send(frame("2"));
    a.ws.send(frame("3"));
    a.ws.send(frame('1{"columns":90,"rows":20}'));
    a.ws.send(frame("xunknown"));
    await until(() => ttyd!.received[0]?.length === 2);
    await Bun.sleep(30);
    expect(ttyd!.received[0]).toEqual([
      '{"columns":100,"rows":40}',
      '1{"columns":90,"rows":20}',
    ]);
  });

  it("sends nothing to the shell before the first handshake", async () => {
    const f = start();
    const a = await connectViewer(f.port);
    a.ws.send(frame("0early"));
    a.ws.send(frame('{"columns":80,"rows":24}'));
    a.ws.send(frame("0late"));
    await until(() => ttyd!.received[0]?.length === 2);
    expect(ttyd!.received[0]).toEqual(['{"columns":80,"rows":24}', "0late"]);
  });

  it("keeps the shell through a reload and ends it after the last viewer left", async () => {
    const f = start({ idleCloseMs: 150 });
    const a = await connectViewer(f.port);
    a.ws.send(frame('{"columns":80,"rows":24}'));
    await until(() => f.upstreamOpen());
    a.ws.close();
    await a.closed;
    // A reload within the grace time finds the same shell.
    const b = await connectViewer(f.port);
    await Bun.sleep(200);
    expect(f.upstreamOpen()).toBe(true);
    expect(ttyd!.connections.length).toBe(1);
    b.ws.close();
    await b.closed;
    await until(
      () => !f.upstreamOpen() && ttyd!.connections.length === 0,
      2000,
    );
  });

  it("closes every viewer with a clear reason when the shell ends, and starts a new one on reconnect", async () => {
    const f = start();
    const a = await connectViewer(f.port);
    const b = await connectViewer(f.port);
    a.ws.send(frame('{"columns":80,"rows":24}'));
    await until(() => f.upstreamOpen());
    ttyd!.closeAll();
    const [ca, cb] = await Promise.all([a.closed, b.closed]);
    expect(ca).toEqual({ code: 1000, reason: FANOUT_CLOSE.terminalEnded });
    expect(cb.reason).toBe(FANOUT_CLOSE.terminalEnded);
    const ended = text(noticeFrame(FANOUT_CLOSE.terminalEnded));
    expect(a.frames.at(-1)).toBe(ended);
    expect(b.frames.at(-1)).toBe(ended);

    const c = await connectViewer(f.port);
    c.ws.send(frame('{"columns":80,"rows":24}'));
    await until(
      () => ttyd!.received.length === 2 && ttyd!.received[1]?.length === 1,
    );
    // No output of the ended shell is replayed into the new one.
    expect(c.frames.filter((x) => x.startsWith("0"))).toEqual([]);
  });

  it("tells the viewer what to do when ttyd is not running", async () => {
    const f = start();
    ttyd!.server.stop(true);
    const a = await connectViewer(f.port);
    const closed = await a.closed;
    expect(closed.code).toBe(1011);
    expect(closed.reason).toBe(FANOUT_CLOSE.terminalUnavailable);
    // ttyd's page never shows a close reason, so it is printed first.
    expect(a.frames).toContain(
      text(noticeFrame(FANOUT_CLOSE.terminalUnavailable)),
    );
    expect(f.viewerCount()).toBe(0);
  });

  it("tells a viewer over the cap why, in its terminal, and closes it normally", async () => {
    const f = start({ maxViewers: 1 });
    const a = await connectViewer(f.port);
    a.ws.send(frame('{"columns":80,"rows":24}'));
    await until(() => f.upstreamOpen());

    const over = await connectViewer(f.port);
    // 1000, so ttyd offers "Press Enter to Reconnect" instead of a loop.
    expect(await over.closed).toEqual({
      code: 1000,
      reason: FANOUT_CLOSE.tooManyViewers,
    });
    // The reason is printed in the terminal; no title, preferences or output
    // of the shared shell reach the refused viewer.
    expect(over.frames).toEqual([
      text(noticeFrame(FANOUT_CLOSE.tooManyViewers)),
    ]);
    expect(f.viewerCount()).toBe(1);
    expect(ttyd!.connections.length).toBe(1);

    // After a tab closes, the next try joins.
    a.ws.close();
    await a.closed;
    const next = await connectViewer(f.port);
    await until(() => next.frames.includes("1title"));
    expect(f.viewerCount()).toBe(1);
  });

  it("never lets a refused viewer reach the shell or end it", async () => {
    const f = start({ maxViewers: 1, idleCloseMs: 50 });
    const a = await connectViewer(f.port);
    a.ws.send(frame('{"columns":80,"rows":24}'));
    await until(() => ttyd!.received[0]?.length === 1);

    const ws = new WebSocket(`ws://127.0.0.1:${f.port}/ws`, ["tty"]);
    ws.binaryType = "arraybuffer";
    const closed = new Promise<void>((resolve) =>
      ws.addEventListener("close", () => resolve()),
    );
    ws.addEventListener("open", () => {
      ws.send(frame("0rm -rf typed-by-a-refused-viewer\r"));
    });
    await closed;
    await Bun.sleep(120);
    // Only the first viewer's handshake reached ttyd, and the shell is still
    // open for it although the refused viewer left.
    expect(ttyd!.received[0]).toEqual(['{"columns":80,"rows":24}']);
    expect(f.upstreamOpen()).toBe(true);
    expect(f.viewerCount()).toBe(1);
  });

  it("refuses a WebSocket without ttyd's sub-protocol", async () => {
    const f = start();
    const res = await fetch(`http://127.0.0.1:${f.port}/ws`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": randomWebSocketKey(),
        "sec-websocket-version": "13",
        "sec-websocket-protocol": "other",
      },
    });
    expect(res.status).toBe(400);
  });

  it("passes ttyd's page and token through", async () => {
    const f = start();
    const page = await fetch(`http://127.0.0.1:${f.port}/?arg=1`);
    expect(await page.text()).toBe("ttyd page /?arg=1");
    const token = await fetch(`http://127.0.0.1:${f.port}/token`);
    expect(await token.json()).toEqual({ token: "" });
    const post = await fetch(`http://127.0.0.1:${f.port}/x`, {
      method: "POST",
      body: "b",
    });
    expect(post.status).toBe(200);
  });

  it("answers 502 for a page when ttyd is gone", async () => {
    const f = start();
    ttyd!.server.stop(true);
    const page = await fetch(`http://127.0.0.1:${f.port}/`);
    expect(page.status).toBe(502);
    expect(await page.text()).toBe(FANOUT_CLOSE.terminalUnavailable);
  });

  it("stop closes viewers and ttyd's connection and frees the port", async () => {
    const f = start();
    const a = await connectViewer(f.port);
    a.ws.send(frame('{"columns":80,"rows":24}'));
    await until(() => f.upstreamOpen());
    const port = f.port;
    f.stop();
    f.stop();
    expect((await a.closed).reason).toBe(FANOUT_CLOSE.stopped);
    await until(() => ttyd!.connections.length === 0);
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  });
});

describe("handshakeToResize", () => {
  it("prints a notice as its own highlighted output line", () => {
    expect(text(noticeFrame("The terminal ended"))).toBe(
      "0\r\n\x1b[1;33mThe terminal ended\x1b[0m\r\n",
    );
  });

  it("turns a handshake into a resize frame", () => {
    expect(
      text(
        handshakeToResize(frame('{"AuthToken":"x","columns":80,"rows":24}'))!,
      ),
    ).toBe('1{"columns":80,"rows":24}');
  });

  it("ignores handshakes without a usable size", () => {
    expect(handshakeToResize(frame("{not json"))).toBeNull();
    expect(handshakeToResize(frame("null"))).toBeNull();
    expect(handshakeToResize(frame('{"columns":"80","rows":24}'))).toBeNull();
    expect(handshakeToResize(frame('{"columns":0,"rows":24}'))).toBeNull();
    expect(handshakeToResize(frame('{"columns":80.5,"rows":24}'))).toBeNull();
  });
});

describe("ReplayBuffer", () => {
  it("keeps the newest whole frames within the budget", () => {
    const r = new ReplayBuffer(10);
    r.push(frame("0aaaa"));
    r.push(frame("0bbbb"));
    r.push(frame("0cccc"));
    expect(r.snapshot().map(text)).toEqual(["0bbbb", "0cccc"]);
    expect(r.size()).toBe(10);
    r.clear();
    expect(r.snapshot()).toEqual([]);
  });

  it("cuts one oversized frame to its newest bytes, still as output", () => {
    const r = new ReplayBuffer(5);
    r.push(frame("0123456789"));
    expect(r.snapshot().map(text)).toEqual(["06789"]);
  });

  it("keeps nothing with a budget of 0", () => {
    const r = new ReplayBuffer(0);
    r.push(frame("0abc"));
    expect(r.snapshot()).toEqual([]);
  });

  it("stores a copy, so a reused buffer does not change the replay", () => {
    const r = new ReplayBuffer(100);
    const f = frame("0abc");
    r.push(f);
    f[1] = 0x7a;
    expect(text(r.snapshot()[0]!)).toBe("0abc");
  });
});
