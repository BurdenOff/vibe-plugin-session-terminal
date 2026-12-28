/**
 * @vibecontrols/vibe-plugin-session-terminal
 *
 * Direct-ttyd session provider — a *plain* terminal with NO multiplexer
 * (no tmux / wezterm / zellij) and NO persisted session. `startTerminal`
 * spawns `ttyd` wrapping the login shell directly, so:
 *   - text selection is native xterm selection (drag-to-select / copy works
 *     like iTerm2 — there is no tmux mouse mode to intercept the drag), and
 *   - the session is ephemeral: there is no daemon to reattach to, so closing
 *     ttyd ends the shell. This is the "just open a terminal" mode.
 *
 * Selected by the backend when a session's `terminalProvider` resolves to
 * `session-terminal` (the workspace svc maps `SessionType.TERMINAL` to it).
 */
import { existsSync, readFileSync } from "node:fs";
import { Elysia } from "elysia";
import type {
  HostServices,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import { createLifecycleHooks } from "@vibecontrols/plugin-sdk/lifecycle";
import { TypedStore } from "@vibecontrols/plugin-sdk/storage";
import {
  findAvailablePort,
  gracefulKill,
  isProcessAlive,
  sleep,
} from "@vibecontrols/plugin-sdk/subprocess";
import { BoundLogger } from "@vibecontrols/plugin-sdk/log";
import { TelemetryEmitter } from "@vibecontrols/plugin-sdk/telemetry";
import { ProviderRegistry } from "@vibecontrols/plugin-sdk/providers";
import {
  TTYD_DOWNLOADS,
  TTYD_WINDOWS_CACHE_NAME,
  TTYD_WINDOWS_VERSION,
  ttydClientOptionArgs,
  ttydManualInstall,
  ttydServerOptionArgs,
  usesViewerFanout,
} from "./ttyd-options";
import { startTtydFanout, type TtydFanout } from "./ttyd-fanout";
import {
  sanitizeSessionEnvironment,
  stripEnvironmentFromSession,
} from "./env-security";
import {
  cachedBinaryPath,
  installBinary,
  resolveBinary,
} from "@vibecontrols/plugin-sdk/install";

// ---------------------------------------------------------------------------
// Plugin-local types (session domain — structurally compatible with the
// session-manager SessionProvider contract; each provider keeps its own copy)
// ---------------------------------------------------------------------------

type SessionStatus = "active" | "inactive" | "terminated" | "error";

interface SessionConfig {
  id?: string;
  name: string;
  command?: string;
  workingDirectory?: string;
  environment?: Record<string, string>;
  shell?: string;
  size?: { cols: number; rows: number };
  projectId?: string;
  /** Ignored by this provider — there is no provider-native session to attach to. */
  externalName?: string;
}

interface TerminalInfo {
  url: string;
  port: number;
  pid: number;
  host?: string;
  wsPath?: string;
  subprotocols?: string[];
}

interface SessionInfo {
  id: string;
  name: string;
  status: SessionStatus;
  provider: string;
  command?: string;
  workingDirectory?: string;
  pid?: number;
  projectId?: string;
  createdAt: string;
  updatedAt?: string;
  terminal?: TerminalInfo;
  metadata?: Record<string, unknown>;
}

interface HealthCheckResult {
  ok: boolean;
  sessions: number;
  terminals: number;
  message?: string;
}

interface SystemSessionInfo {
  id: string;
  name: string;
  windows: number;
  attached: boolean;
  createdAt?: string;
}

interface SystemTerminalInfo {
  pid: number;
  port: number;
  sessionId?: string;
}

interface SessionProviderCapabilities {
  provider: string;
  features: {
    mouse: boolean;
    resize: boolean;
    capture: boolean;
    webTerminal: boolean;
    splitPanes: boolean;
    tabs: boolean;
    scrollback: boolean;
    clipboard: boolean;
    search: boolean;
  };
  platform: string[];
}

interface SessionProvider {
  readonly name: string;
  create(config: SessionConfig): Promise<SessionInfo>;
  terminate(sessionId: string): Promise<void>;
  getInfo(sessionId: string): Promise<SessionInfo | null>;
  list(): Promise<SessionInfo[]>;
  sendCommand(sessionId: string, command: string): Promise<void>;
  sendKeys(sessionId: string, keys: string): Promise<void>;
  sendInterrupt(sessionId: string): Promise<void>;
  captureOutput(sessionId: string): Promise<string>;
  rename(sessionId: string, newName: string): Promise<void>;
  toggleMouse(sessionId: string): Promise<boolean>;
  getTerminationStatus(
    sessionId: string,
  ): Promise<{ terminated: boolean; exists: boolean }>;
  getTerminalInfo(sessionId: string): Promise<TerminalInfo | null>;
  startTerminal(sessionId: string, port?: number): Promise<TerminalInfo>;
  stopTerminal(sessionId: string): Promise<void>;
  listSystemSessions(): Promise<SystemSessionInfo[]>;
  listSystemTerminals(): Promise<SystemTerminalInfo[]>;
  bulkKillSystemSessions(
    sessionIds: string[],
  ): Promise<{ killed: number; failed: number }>;
  bulkKillSystemTerminals(
    pids: number[],
  ): Promise<{ killed: number; failed: number }>;
  healthCheck(): Promise<HealthCheckResult>;
  getSessionsByProject(projectId: string): Promise<SessionInfo[]>;
  cleanup(): Promise<{ cleaned: number }>;

  // Core agent interface aliases (routes use these names)
  get(sessionId: string): Promise<SessionInfo | null>;
  kill(sessionId: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  capture(
    sessionId: string,
    options?: { lines?: number; pane?: string },
  ): Promise<string>;
  resize(sessionId: string, cols: number, rows: number): Promise<void>;
  listSystem(): Promise<SystemSessionInfo[]>;
  killSystem(sessionId: string): Promise<void>;
  killSystemTerminal(pid: number): Promise<void>;

  getCapabilities?(): SessionProviderCapabilities;
}

/** Persisted terminal handle keyed by session id. */
interface PersistedTerminal {
  pid: number;
  /** The port the agent dials (the viewer fan-out's on Windows). */
  port: number;
  /** Windows: the port ttyd itself listens on behind the fan-out (BOFF-33902). */
  upstreamPort?: number;
}

// ---------------------------------------------------------------------------
// ttyd binary resolution (mirrors the tmux/wezterm providers)
// ---------------------------------------------------------------------------

/**
 * Resolve the platform-appropriate ttyd binary without downloading. On Windows,
 * only the pinned 1.7.3 cache entry is accepted so a crashing 1.7.4-1.7.7
 * build on PATH or in the shared `ttyd` cache is never picked up (BOFF-33902).
 */
function findTtydBinary(): string | null {
  if (process.platform === "win32") {
    const pinned = cachedBinaryPath(TTYD_WINDOWS_CACHE_NAME, "ttyd");
    return existsSync(pinned) ? pinned : null;
  }
  return resolveBinary("ttyd");
}

/**
 * Resolve, or auto-install, the ttyd binary. Resolving up front makes a
 * missing binary an actionable error instead of an opaque ENOENT raised only
 * after the session was created on the agent.
 */
async function ensureTtydBinary(log?: BoundLogger): Promise<string> {
  const existing = findTtydBinary();
  if (existing) return existing;

  log?.info("ttyd not found — attempting auto-install");
  try {
    const isWin = process.platform === "win32";
    const installed = await installBinary({
      name: isWin ? TTYD_WINDOWS_CACHE_NAME : "ttyd",
      binaryName: "ttyd",
      downloads: TTYD_DOWNLOADS,
      versionMatcher: isWin
        ? `ttyd version ${TTYD_WINDOWS_VERSION.replace(/\./g, "\\.")}\\b`
        : "ttyd version",
      log: {
        info: (msg) => log?.info(msg),
        warn: (msg) => log?.warn(msg),
        error: (msg) => log?.error(msg),
      },
    });
    log?.info("ttyd auto-installed", { path: installed });
    return installed;
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `ttyd is not available and auto-install failed. ${ttydManualInstall()}. Cause: ${cause}`,
      { cause: err },
    );
  }
}

const TTYD_HOST = "127.0.0.1";
const TTYD_WS_PATH = "/ws";
const TTYD_SUBPROTOCOLS: readonly string[] = ["tty"];

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLUGIN_NAME = "session-terminal";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();
const PROVIDER_NAME = "session-terminal";
const STORAGE_NAMESPACE = "session-terminal";
const STORAGE_KEY_SESSIONS = "sessions";
const STORAGE_KEY_TERMINALS = "terminals";
const TTYD_BASE_PORT = 7881;
const TTYD_PORT_RANGE = 200;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function nowISO(): string {
  return new Date().toISOString();
}

/** Resolve the login shell to spawn for a session. */
function resolveShell(configured?: string): string {
  if (configured && configured.trim()) return configured.trim();
  if (process.platform === "win32")
    return process.env.COMSPEC || "powershell.exe";
  return process.env.SHELL || "/bin/bash";
}

/**
 * Build the command ttyd wraps. With no command we spawn an interactive login
 * shell. With a command we run it and then drop into an interactive shell so
 * the terminal stays usable after the command finishes (matching how the other
 * providers behave). Windows just runs the shell.
 */
function buildShellInvocation(shell: string, command?: string): string[] {
  if (!command || !command.trim()) {
    return process.platform === "win32" ? [shell] : [shell, "-l"];
  }
  if (process.platform === "win32")
    return [shell, "-NoExit", "-Command", command];
  return [shell, "-lc", `${command}; exec ${shell} -l`];
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class TerminalSessionProvider implements SessionProvider {
  readonly name = PROVIDER_NAME;

  private log: BoundLogger = new BoundLogger(undefined, PLUGIN_NAME);
  private sessionsStore: TypedStore<SessionInfo[]> | null = null;
  private terminalsStore: TypedStore<Record<string, PersistedTerminal>> | null =
    null;

  /** In-memory ttyd PIDs keyed by session id. */
  private ttydPids: Map<string, number> = new Map();
  /** In-memory ttyd ports keyed by session id. */
  private ttydPorts: Map<string, number> = new Map();
  /**
   * Windows only (BOFF-33902): the port ttyd listens on behind the viewer
   * fan-out, and the fan-out itself, keyed by session id. `ttydPorts` then
   * holds the fan-out's port, which is what the agent dials.
   */
  private upstreamPorts: Map<string, number> = new Map();
  private fanouts: Map<string, TtydFanout> = new Map();
  /**
   * In-memory-only sanitized environment per session.
   * Never persisted to disk, logged, or returned in session metadata/responses.
   */
  private sessionEnvs: Map<string, Record<string, string>> = new Map();

  // -- lifecycle ----------------------------------------------------------

  async init(services: HostServices): Promise<void> {
    this.log = new BoundLogger(services.logger, PLUGIN_NAME);

    if (services.storage) {
      this.sessionsStore = new TypedStore<SessionInfo[]>(
        services.storage,
        STORAGE_NAMESPACE,
        STORAGE_KEY_SESSIONS,
        services.logger,
        PLUGIN_NAME,
      );
      this.terminalsStore = new TypedStore<Record<string, PersistedTerminal>>(
        services.storage,
        STORAGE_NAMESPACE,
        STORAGE_KEY_TERMINALS,
        services.logger,
        PLUGIN_NAME,
      );
    }

    this.log.info("TerminalSessionProvider initialising", {
      provider: this.name,
    });

    try {
      const path = findTtydBinary();
      if (path) this.log.info("ttyd detected", { path });
      else
        this.log.warn("ttyd not found — will auto-install on first terminal");
    } catch {
      /* non-fatal */
    }

    await this.reconcile();
    this.log.info("TerminalSessionProvider ready");
  }

  async shutdown(context?: { reason: "reload" | "shutdown" }): Promise<void> {
    if (context?.reason === "reload") {
      this.log.info("Hot-reload: preserving ttyd processes");
      await this.persistTerminals();
      // The fan-outs live in this module instance; the reloaded one starts
      // them again from the persisted ports (reconcile).
      for (const fanout of this.fanouts.values()) fanout.stop();
      this.fanouts.clear();
      this.upstreamPorts.clear();
      this.ttydPids.clear();
      this.ttydPorts.clear();
      this.sessionEnvs.clear();
      return;
    }
    this.log.info("TerminalSessionProvider shutting down — stopping terminals");
    const stops: Promise<void>[] = [];
    for (const [sessionId] of this.ttydPids)
      stops.push(this.stopTerminal(sessionId));
    await Promise.allSettled(stops);
    this.sessionEnvs.clear();
    try {
      await this.terminalsStore?.delete();
    } catch {
      /* ignore */
    }
    this.log.info("TerminalSessionProvider shutdown complete");
  }

  async nuke(): Promise<{ terminalsReaped: number }> {
    this.log.info("TerminalSessionProvider nuke — reaping spawned terminals");
    const tracked = [...this.ttydPids.keys()];
    let terminalsReaped = 0;
    await Promise.allSettled(
      tracked.map(async (sessionId) => {
        const pid = this.ttydPids.get(sessionId);
        await this.stopTerminal(sessionId);
        if (pid !== undefined) terminalsReaped++;
      }),
    );
    try {
      await this.sessionsStore?.delete();
      await this.terminalsStore?.delete();
    } catch {
      /* ignore */
    }
    this.sessionEnvs.clear();
    return { terminalsReaped };
  }

  // -- storage helpers ----------------------------------------------------

  private async loadSessions(): Promise<SessionInfo[]> {
    if (!this.sessionsStore) return [];
    const sessions = (await this.sessionsStore.get()) ?? [];
    return sessions.map((s) => stripEnvironmentFromSession(s));
  }

  private async saveSessions(sessions: SessionInfo[]): Promise<void> {
    await this.sessionsStore?.set(
      sessions.map((s) => stripEnvironmentFromSession(s)),
    );
  }

  private async saveSession(session: SessionInfo): Promise<void> {
    const safeSession = stripEnvironmentFromSession(session);
    const sessions = await this.loadSessions();
    const idx = sessions.findIndex((s) => s.id === safeSession.id);
    if (idx >= 0) sessions[idx] = safeSession;
    else sessions.push(safeSession);
    await this.saveSessions(sessions);
  }

  private async persistTerminals(): Promise<void> {
    if (!this.terminalsStore) return;
    const record: Record<string, PersistedTerminal> = {};
    for (const [sessionId, pid] of this.ttydPids) {
      const port = this.ttydPorts.get(sessionId);
      const upstreamPort = this.upstreamPorts.get(sessionId);
      if (port !== undefined)
        record[sessionId] =
          upstreamPort === undefined
            ? { pid, port }
            : { pid, port, upstreamPort };
    }
    await this.terminalsStore.set(record);
  }

  /** Drop persisted terminal handles whose ttyd process is no longer alive. */
  private async reconcile(): Promise<void> {
    const persisted = (await this.terminalsStore?.get()) ?? {};
    for (const [sessionId, t] of Object.entries(persisted)) {
      if (!t || typeof t.pid !== "number" || !isProcessAlive(t.pid)) continue;
      if (typeof t.upstreamPort === "number") {
        // A Windows terminal from before a reload: open its viewer fan-out
        // again on the port the agent knows.
        try {
          this.fanouts.set(
            sessionId,
            this.openFanout(sessionId, t.port, t.upstreamPort),
          );
          this.upstreamPorts.set(sessionId, t.upstreamPort);
        } catch (err) {
          this.log.warn(
            "Could not reopen the terminal for viewers; stopping it",
            {
              sessionId,
              port: t.port,
              error: err instanceof Error ? err.message : String(err),
            },
          );
          await gracefulKill(t.pid);
          continue;
        }
      }
      this.ttydPids.set(sessionId, t.pid);
      this.ttydPorts.set(sessionId, t.port);
    }
    await this.persistTerminals();
  }

  /** Forget a terminal's process and ports, and close its viewer fan-out. */
  private dropTerminal(sessionId: string): void {
    this.fanouts.get(sessionId)?.stop();
    this.fanouts.delete(sessionId);
    this.upstreamPorts.delete(sessionId);
    this.ttydPids.delete(sessionId);
    this.ttydPorts.delete(sessionId);
  }

  /** The shared-screen fan-out in front of a Windows ttyd (BOFF-33902). */
  private openFanout(
    sessionId: string,
    port: number,
    upstreamPort: number,
  ): TtydFanout {
    return startTtydFanout({
      host: TTYD_HOST,
      port,
      upstreamHost: TTYD_HOST,
      upstreamPort,
      wsPath: TTYD_WS_PATH,
      subprotocol: TTYD_SUBPROTOCOLS[0] ?? "tty",
      log: {
        info: (message, data) =>
          this.log.debug(message, { sessionId, ...data }),
        warn: (message, data) => this.log.warn(message, { sessionId, ...data }),
      },
    });
  }

  private async requireSession(sessionId: string): Promise<SessionInfo> {
    const session = await this.getInfo(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return session;
  }

  private getRunningTerminalInfo(sessionId: string): TerminalInfo | null {
    const pid = this.ttydPids.get(sessionId);
    const port = this.ttydPorts.get(sessionId);
    if (pid === undefined || port === undefined) return null;
    if (!isProcessAlive(pid)) {
      this.dropTerminal(sessionId);
      return null;
    }
    return {
      url: `http://localhost:${port}`,
      port,
      pid,
      host: TTYD_HOST,
      wsPath: TTYD_WS_PATH,
      subprotocols: [...TTYD_SUBPROTOCOLS],
    };
  }

  // -- SessionProvider: lifecycle ----------------------------------------

  async create(config: SessionConfig): Promise<SessionInfo> {
    const sanitizedEnv = sanitizeSessionEnvironment(config.environment);
    const id = config.id?.trim() || generateId();
    const existing = await this.getInfo(id);
    if (existing) {
      if (sanitizedEnv) {
        this.sessionEnvs.set(id, sanitizedEnv);
      }
      this.log.debug("create: session already exists, returning", { id });
      return stripEnvironmentFromSession(existing);
    }
    const session: SessionInfo = {
      id,
      name: config.name,
      status: "inactive",
      provider: this.name,
      command: config.command,
      workingDirectory: config.workingDirectory,
      projectId: config.projectId,
      createdAt: nowISO(),
      metadata: {
        shell: resolveShell(config.shell),
      },
    };
    if (sanitizedEnv) {
      this.sessionEnvs.set(id, sanitizedEnv);
    }
    await this.saveSession(session);
    this.log.info("Terminal session created", { id, name: session.name });
    return session;
  }

  async terminate(sessionId: string): Promise<void> {
    this.sessionEnvs.delete(sessionId);
    await this.stopTerminal(sessionId);
    const sessions = await this.loadSessions();
    await this.saveSessions(sessions.filter((s) => s.id !== sessionId));
    this.log.info("Terminal session terminated", { sessionId });
  }

  async getInfo(sessionId: string): Promise<SessionInfo | null> {
    const sessions = await this.loadSessions();
    return sessions.find((s) => s.id === sessionId) ?? null;
  }

  async list(): Promise<SessionInfo[]> {
    return this.loadSessions();
  }

  async getSessionsByProject(projectId: string): Promise<SessionInfo[]> {
    return (await this.loadSessions()).filter((s) => s.projectId === projectId);
  }

  // -- SessionProvider: terminal (ttyd) ----------------------------------

  async startTerminal(sessionId: string, port?: number): Promise<TerminalInfo> {
    const session = await this.requireSession(sessionId);

    const existing = this.getRunningTerminalInfo(sessionId);
    if (existing) {
      this.log.debug("Terminal already running", { sessionId, ...existing });
      return existing;
    }

    const inUsePorts = [
      ...this.ttydPorts.values(),
      ...this.upstreamPorts.values(),
    ];
    const scanStart = inUsePorts.length
      ? Math.max(TTYD_BASE_PORT, Math.max(...inUsePorts) + 1)
      : TTYD_BASE_PORT;
    const assignedPort =
      port ?? (await findAvailablePort(scanStart, TTYD_PORT_RANGE));
    // Windows: ttyd listens on a port of its own and the viewer fan-out takes
    // the port the agent dials, so every viewer shares the one shell.
    const fanoutNeeded = usesViewerFanout();
    const ttydPort = fanoutNeeded
      ? await findAvailablePort(assignedPort + 1, TTYD_PORT_RANGE)
      : assignedPort;

    const shell = resolveShell(
      (session.metadata?.shell as string | undefined) ?? undefined,
    );
    const invocation = buildShellInvocation(shell, session.command);

    const ttydEnv: Record<string, string | undefined> = { ...process.env };
    ttydEnv.VIBECONTROLS_PROVIDER = "terminal";
    // Strip any inherited multiplexer markers so the plain shell doesn't think
    // it is running inside tmux/wezterm/zellij/screen.
    for (const v of [
      "TMUX",
      "TMUX_PANE",
      "WEZTERM_PANE",
      "WEZTERM_UNIX_SOCKET",
      "STY",
      "WINDOW",
      "ZELLIJ",
      "ZELLIJ_SESSION_NAME",
      "ZELLIJ_PANE_ID",
    ]) {
      if (v in ttydEnv) delete ttydEnv[v];
    }
    const sessionEnv = this.sessionEnvs.get(sessionId);
    if (sessionEnv) {
      for (const [k, val] of Object.entries(sessionEnv)) ttydEnv[k] = val;
    }

    const ttydCmd = await ensureTtydBinary(this.log);

    this.log.info("Starting ttyd terminal (direct shell)", {
      sessionId,
      port: assignedPort,
      shell,
    });

    const child = Bun.spawn(
      [
        ttydCmd,
        "-i",
        TTYD_HOST,
        ...ttydServerOptionArgs(),
        ...ttydClientOptionArgs(),
        "--writable",
        "--port",
        String(ttydPort),
        ...invocation,
      ],
      {
        stdout: "ignore",
        stderr: "pipe",
        stdin: "ignore",
        env: ttydEnv as Record<string, string>,
        cwd: session.workingDirectory || undefined,
      },
    );

    if (!child.pid) throw new Error("Failed to start ttyd — no PID returned");

    let ttydStderr = "";
    const stderrStream = child.stderr as ReadableStream<Uint8Array> | undefined;
    if (stderrStream && typeof stderrStream.getReader === "function") {
      void (async () => {
        try {
          const reader = stderrStream.getReader();
          const dec = new TextDecoder();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (ttydStderr.length < 4096)
              ttydStderr += dec.decode(value, { stream: true });
          }
        } catch {
          /* stream closed */
        }
      })();
    }

    await sleep(500);
    if (child.exitCode !== null || !isProcessAlive(child.pid)) {
      const detail = ttydStderr.trim().slice(0, 300) || "no stderr captured";
      this.log.error("ttyd exited immediately after launch", {
        sessionId,
        port: assignedPort,
        exitCode: child.exitCode,
        stderr: detail,
      });
      throw new Error(
        `ttyd exited immediately (code ${child.exitCode ?? "unknown"}) on port ${assignedPort} running "${shell}": ${detail}`,
      );
    }

    if (fanoutNeeded) {
      try {
        this.fanouts.set(
          sessionId,
          this.openFanout(sessionId, assignedPort, ttydPort),
        );
      } catch (err) {
        await gracefulKill(child.pid);
        const cause = err instanceof Error ? err.message : String(err);
        this.log.error("Could not open the terminal for viewers", {
          sessionId,
          port: assignedPort,
          error: cause,
        });
        throw new Error(
          `Could not open the terminal on port ${assignedPort} (${cause}). Start the session again; if this repeats, another program holds the port: restart the agent.`,
          { cause: err },
        );
      }
      this.upstreamPorts.set(sessionId, ttydPort);
    }
    this.ttydPids.set(sessionId, child.pid);
    this.ttydPorts.set(sessionId, assignedPort);
    await this.persistTerminals();

    const terminalInfo: TerminalInfo = {
      url: `http://localhost:${assignedPort}`,
      port: assignedPort,
      pid: child.pid,
      host: TTYD_HOST,
      wsPath: TTYD_WS_PATH,
      subprotocols: [...TTYD_SUBPROTOCOLS],
    };

    session.terminal = terminalInfo;
    session.status = "active";
    session.pid = child.pid;
    session.updatedAt = nowISO();
    await this.saveSession(session);

    this.log.info("ttyd terminal started", {
      sessionId,
      port: assignedPort,
      pid: child.pid,
    });
    return terminalInfo;
  }

  async stopTerminal(sessionId: string): Promise<void> {
    const pid = this.ttydPids.get(sessionId);
    if (pid === undefined) {
      this.log.debug("No ttyd process for session", { sessionId });
      return;
    }
    this.log.info("Stopping ttyd terminal", { sessionId, pid });
    this.fanouts.get(sessionId)?.stop();
    await gracefulKill(pid);
    this.dropTerminal(sessionId);
    await this.persistTerminals();

    const session = await this.getInfo(sessionId);
    if (session) {
      session.terminal = undefined;
      session.status = "inactive";
      session.pid = undefined;
      session.updatedAt = nowISO();
      await this.saveSession(session);
    }
    this.log.info("ttyd terminal stopped", { sessionId });
  }

  async getTerminalInfo(sessionId: string): Promise<TerminalInfo | null> {
    return this.getRunningTerminalInfo(sessionId);
  }

  async getTerminationStatus(
    sessionId: string,
  ): Promise<{ terminated: boolean; exists: boolean }> {
    const session = await this.getInfo(sessionId);
    if (!session) return { terminated: true, exists: false };
    const running = this.getRunningTerminalInfo(sessionId) !== null;
    return { terminated: !running, exists: true };
  }

  // -- SessionProvider: control ops (not applicable without a multiplexer) -

  async rename(sessionId: string, newName: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    session.name = newName;
    session.updatedAt = nowISO();
    await this.saveSession(session);
  }

  // ttyd/xterm negotiates resize over the websocket directly; there is no
  // server-side PTY size to set for a direct terminal.
  async resize(
    _sessionId: string,
    _cols: number,
    _rows: number,
  ): Promise<void> {
    /* no-op: handled client-side by xterm over the ttyd websocket */
  }

  // No multiplexer → no mouse mode to toggle. Native browser selection is
  // always available; report mouse capture as off.
  async toggleMouse(_sessionId: string): Promise<boolean> {
    return false;
  }

  // A direct terminal has no out-of-band channel to inject keystrokes or scrape
  // scrollback (that is a multiplexer feature). These are intentionally
  // unsupported rather than silently no-op so agent-driven callers get a clear
  // signal to use a tmux/wezterm/zellij session instead.
  async sendCommand(_sessionId: string, _command: string): Promise<void> {
    throw new Error(
      "sendCommand is not supported by the direct-terminal provider (no multiplexer). Use a tmux/wezterm/zellij session for programmatic input.",
    );
  }

  async sendKeys(_sessionId: string, _keys: string): Promise<void> {
    throw new Error(
      "sendKeys is not supported by the direct-terminal provider (no multiplexer).",
    );
  }

  async sendInterrupt(_sessionId: string): Promise<void> {
    throw new Error(
      "sendInterrupt is not supported by the direct-terminal provider (no multiplexer).",
    );
  }

  async captureOutput(_sessionId: string): Promise<string> {
    return "";
  }

  // -- SessionProvider: system ops ---------------------------------------

  async listSystemSessions(): Promise<SystemSessionInfo[]> {
    // No daemon sessions exist for a direct terminal.
    return [];
  }

  async listSystemTerminals(): Promise<SystemTerminalInfo[]> {
    const out: SystemTerminalInfo[] = [];
    for (const [sessionId, pid] of this.ttydPids) {
      const port = this.ttydPorts.get(sessionId);
      if (port !== undefined && isProcessAlive(pid))
        out.push({ pid, port, sessionId });
    }
    return out;
  }

  async bulkKillSystemSessions(
    sessionIds: string[],
  ): Promise<{ killed: number; failed: number }> {
    let killed = 0;
    let failed = 0;
    for (const id of sessionIds) {
      try {
        await this.terminate(id);
        killed++;
      } catch {
        failed++;
      }
    }
    return { killed, failed };
  }

  async bulkKillSystemTerminals(
    pids: number[],
  ): Promise<{ killed: number; failed: number }> {
    let killed = 0;
    let failed = 0;
    for (const pid of pids) {
      try {
        await gracefulKill(pid);
        killed++;
      } catch {
        failed++;
      }
    }
    return { killed, failed };
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const sessions = (await this.loadSessions()).length;
    let ok = true;
    let message: string | undefined;
    try {
      if (!findTtydBinary()) {
        ok = false;
        message =
          process.platform === "win32"
            ? `ttyd ${TTYD_WINDOWS_VERSION} not installed (will auto-install on first terminal)`
            : "ttyd not installed (will auto-install on first terminal)";
      }
    } catch {
      /* ignore */
    }
    return { ok, sessions, terminals: this.ttydPids.size, message };
  }

  async cleanup(): Promise<{ cleaned: number }> {
    let cleaned = 0;
    for (const [sessionId, pid] of [...this.ttydPids]) {
      if (!isProcessAlive(pid)) {
        this.dropTerminal(sessionId);
        const session = await this.getInfo(sessionId);
        if (session) {
          session.terminal = undefined;
          session.status = "inactive";
          session.pid = undefined;
          await this.saveSession(session);
        }
        cleaned++;
      }
    }
    if (cleaned) await this.persistTerminals();
    return { cleaned };
  }

  // -- aliases used by the agent routes ----------------------------------

  async get(sessionId: string): Promise<SessionInfo | null> {
    return this.getInfo(sessionId);
  }

  async kill(sessionId: string): Promise<void> {
    return this.terminate(sessionId);
  }

  async interrupt(sessionId: string): Promise<void> {
    return this.sendInterrupt(sessionId);
  }

  async capture(
    sessionId: string,
    _options?: { lines?: number; pane?: string },
  ): Promise<string> {
    return this.captureOutput(sessionId);
  }

  async listSystem(): Promise<SystemSessionInfo[]> {
    return this.listSystemSessions();
  }

  async killSystem(sessionId: string): Promise<void> {
    return this.terminate(sessionId);
  }

  async killSystemTerminal(pid: number): Promise<void> {
    await gracefulKill(pid);
    for (const [sessionId, p] of [...this.ttydPids]) {
      if (p === pid) this.dropTerminal(sessionId);
    }
    await this.persistTerminals();
  }

  getCapabilities(): SessionProviderCapabilities {
    return {
      provider: "terminal",
      features: {
        mouse: false,
        resize: true,
        capture: false,
        webTerminal: true,
        splitPanes: false,
        tabs: false,
        scrollback: true,
        clipboard: true,
        search: false,
      },
      platform: ["linux", "darwin", "win32"],
    };
  }
}

// ---------------------------------------------------------------------------
// Prereqs routes (ttyd only)
// ---------------------------------------------------------------------------

function createPrereqsRoutes() {
  return new Elysia().get("/prereqs", () => ({
    plugin: PLUGIN_NAME,
    prerequisites: [
      {
        name: "ttyd",
        kind: "binary",
        present: (() => {
          try {
            return !!findTtydBinary();
          } catch {
            return false;
          }
        })(),
        autoInstall: true,
        manual: ttydManualInstall(),
      },
    ],
  }));
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

const provider = new TerminalSessionProvider();

/**
 * Plugin Contract v2 factory. The agent looks for a named `createPlugin`
 * export (or `default.createPlugin`); a bare default-exported function is not
 * recognised, which is why 2026.1220.1 failed to load with "does not export a
 * valid createPlugin(ctx) factory" (BOFF-33914).
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: `${PLUGIN_NAME}.ready`,
    onInit: async (services: HostServices) => {
      new ProviderRegistry(services).registerProvider(
        "session",
        PROVIDER_NAME,
        provider,
      );
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, services).emit(
        "session.provider.ready",
        { provider: "terminal" },
      );
      await provider.init(services);
    },
    onShutdown: async () => {
      await provider.shutdown({ reason: "shutdown" });
    },
    onNuke: async (_hostServices: HostServices, ctx) => {
      if (ctx.dryRun) {
        return { reaped: ["ttyd terminal servers + session-terminal storage"] };
      }
      const { terminalsReaped } = await provider.nuke();
      return {
        reaped: [
          `${terminalsReaped} ttyd terminal server${terminalsReaped === 1 ? "" : "s"} + session-terminal storage`,
        ],
      };
    },
  });

  return {
    capabilities: {
      storage: "rw",
      subprocess: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "Direct ttyd session provider — a plain shell over ttyd with no multiplexer and no persisted session",
    tags: ["backend", "provider"],
    apiPrefix: "/api/session-terminal",
    prerequisites: [
      {
        name: "ttyd",
        kind: "binary",
        requiresSudo: false,
      },
    ],
    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
    onNuke: lifecycle.onNuke,
  };
};

export default createPlugin;

export type {
  SessionProvider,
  SessionProviderCapabilities,
  SessionConfig,
  SessionInfo,
  SessionStatus,
  TerminalInfo,
  HealthCheckResult,
  SystemSessionInfo,
  SystemTerminalInfo,
};
