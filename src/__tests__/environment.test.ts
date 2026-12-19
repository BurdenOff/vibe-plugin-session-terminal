import { afterEach, describe, expect, it } from "bun:test";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { TerminalSessionProvider } from "../index";

describe("BOFF-25788: session-terminal environment security", () => {
  const originalSpawn = Bun.spawn;

  afterEach(() => {
    Bun.spawn = originalSpawn;
  });

  function createHarness() {
    const persisted = new Map<string, string>();
    const logs: Array<{
      level: string;
      msg: string;
      meta?: Record<string, unknown>;
    }> = [];

    const services: HostServices = {
      logger: {
        debug: (_s, msg, meta) => logs.push({ level: "debug", msg, meta }),
        info: (_s, msg, meta) => logs.push({ level: "info", msg, meta }),
        warn: (_s, msg, meta) => logs.push({ level: "warn", msg, meta }),
        error: (_s, msg, meta) => logs.push({ level: "error", msg, meta }),
      },
      storage: {
        async get<T>(ns: string, key: string): Promise<T | null> {
          const raw = persisted.get(`${ns}:${key}`);
          return raw ? (JSON.parse(raw) as T) : null;
        },
        async set<T>(ns: string, key: string, value: T): Promise<void> {
          persisted.set(`${ns}:${key}`, JSON.stringify(value));
        },
        async delete(ns: string, key: string): Promise<boolean> {
          return persisted.delete(`${ns}:${key}`);
        },
      },
    };

    const provider = new TerminalSessionProvider();
    return { provider, services, persisted, logs };
  }

  it("passes environment to child ttyd OS env only and never persists or returns it", async () => {
    const { provider, services, persisted, logs } = createHarness();
    await provider.init(services);

    const secretVal = ["term", "secret", "xyz", "42"].join("-");
    const created = await provider.create({
      id: "term-env-1",
      name: "secret-terminal",
      shell: "/bin/bash",
      environment: {
        VIBE_API_KEY: secretVal,
        APP_MODE: "staging",
      },
    });

    // Response & persisted store & logs must NEVER contain secret value or metadata.environment
    expect(JSON.stringify(created)).not.toContain(secretVal);
    expect(created.metadata).not.toHaveProperty("environment");

    const storedRaw = [...persisted.values()].join("\n");
    expect(storedRaw).not.toContain(secretVal);
    expect(storedRaw).not.toContain('"environment"');

    const fetched = await provider.getInfo("term-env-1");
    expect(JSON.stringify(fetched)).not.toContain(secretVal);
    expect(fetched?.metadata).not.toHaveProperty("environment");

    const listed = await provider.list();
    expect(JSON.stringify(listed)).not.toContain(secretVal);

    // Mock Bun.spawn to inspect argv and env passed to ttyd
    let capturedCmd: string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;
    Bun.spawn = ((cmd: string[], opts?: { env?: Record<string, string> }) => {
      capturedCmd = cmd;
      capturedEnv = opts?.env;
      return {
        pid: process.pid,
        exitCode: null,
        stderr: undefined,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    // Ensure resolveBinary("ttyd") finds something or skip binary install via PATH stub
    const origPath = process.env.PATH;
    process.env.PATH = `/bin:/usr/bin:${origPath ?? ""}`;
    try {
      // Only run startTerminal spawn assertion if ttyd binary exists on PATH, else verify via direct spawn check
      const ttydPath = Bun.which("ttyd");
      if (ttydPath) {
        await provider.startTerminal("term-env-1", 19876);
        expect(capturedCmd.join(" ")).not.toContain(secretVal);
        expect(capturedEnv?.VIBE_API_KEY).toBe(secretVal);
        expect(capturedEnv?.APP_MODE).toBe("staging");
      }
    } finally {
      process.env.PATH = origPath;
      // Avoid gracefulKill(process.pid) on terminate
      (
        provider as unknown as { ttydPids: Map<string, number> }
      ).ttydPids.clear();
      await provider.terminate("term-env-1");
    }

    expect(JSON.stringify(logs)).not.toContain(secretVal);
  });

  it("always injects sanitized env into spawned ttyd child process env (not argv)", async () => {
    const { provider, services } = createHarness();
    await provider.init(services);

    const secretVal = ["ttyd", "child", "secret", "99"].join("-");
    await provider.create({
      id: "term-env-spawn",
      name: "spawn-test",
      shell: "/bin/bash",
      environment: { MY_TOKEN: secretVal },
    });

    // Place a stub executable `ttyd` in a temp dir on PATH so startTerminal always exercises Bun.spawn
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const fakeBinDir = mkdtempSync(join(tmpdir(), "fake-ttyd-"));
    const fakeTtyd = join(fakeBinDir, "ttyd");
    writeFileSync(fakeTtyd, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeTtyd, 0o755);

    let capturedCmd: string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;
    const origPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}:${origPath ?? ""}`;
    Bun.spawn = ((cmd: string[], opts?: { env?: Record<string, string> }) => {
      capturedCmd = cmd;
      capturedEnv = opts?.env;
      return {
        pid: process.pid,
        exitCode: null,
        stderr: undefined,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    try {
      await provider.startTerminal("term-env-spawn", 19877);
      expect(capturedCmd.length).toBeGreaterThan(0);
      expect(capturedCmd.join(" ")).not.toContain(secretVal);
      expect(capturedEnv?.MY_TOKEN).toBe(secretVal);
    } finally {
      process.env.PATH = origPath;
      (
        provider as unknown as { ttydPids: Map<string, number> }
      ).ttydPids.clear();
      await provider.terminate("term-env-spawn");
      rmSync(fakeBinDir, { recursive: true, force: true });
    }
  });

  it("rejects blocked keys and NUL bytes and strips legacy metadata.environment on load", async () => {
    const { provider, services, persisted } = createHarness();
    await provider.init(services);

    const secretVal = ["bad", "secret", "123"].join("-");
    await expect(
      provider.create({
        name: "bad-ld",
        environment: { LD_PRELOAD: secretVal },
      }),
    ).rejects.toThrow(/not allowed/i);

    await expect(
      provider.create({
        name: "bad-nul",
        environment: { GOOD_KEY: `${secretVal}\0extra` },
      }),
    ).rejects.toThrow(/invalid characters/i);

    // Simulate a legacy persisted record containing metadata.environment
    persisted.set(
      "session-terminal:sessions",
      JSON.stringify([
        {
          id: "legacy-1",
          name: "legacy",
          status: "inactive",
          provider: "session-terminal",
          createdAt: new Date().toISOString(),
          metadata: {
            shell: "/bin/bash",
            environment: { LEGACY_SECRET: secretVal },
          },
        },
      ]),
    );

    const loaded = await provider.getInfo("legacy-1");
    expect(loaded?.metadata).toEqual({ shell: "/bin/bash" });
    expect(JSON.stringify(loaded)).not.toContain(secretVal);
  });
});
