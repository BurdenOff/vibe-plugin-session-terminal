import { describe, expect, it } from "bun:test";
import type { ProfileContext } from "@vibecontrols/plugin-sdk/contract";

import * as pluginModule from "../index";

/**
 * BOFF-33914: the agent only accepts a named `createPlugin` export (or
 * `default.createPlugin`). 2026.1220.1 exported the factory solely as the
 * default export and was refused with "does not export a valid
 * createPlugin(ctx) factory".
 */
describe("BOFF-33914: session-terminal plugin export", () => {
  it("exports a named createPlugin factory", () => {
    expect(typeof pluginModule.createPlugin).toBe("function");
  });

  it("keeps the default export pointing at the same factory", () => {
    expect(pluginModule.default).toBe(pluginModule.createPlugin);
  });

  it("returns a VibePlugin the agent accepts", () => {
    // The factory ignores its profile context, so an empty one is enough here.
    const plugin = pluginModule.createPlugin({} as ProfileContext);
    expect(plugin.name).toBe("session-terminal");
    expect(typeof plugin.version).toBe("string");
    expect(plugin.version.length).toBeGreaterThan(0);
    expect(plugin.apiPrefix).toBe("/api/session-terminal");
    expect(plugin.capabilities).toEqual({
      storage: "rw",
      subprocess: true,
      telemetry: true,
    });
    expect(typeof plugin.onServerStart).toBe("function");
    expect(typeof plugin.createRoutes).toBe("function");
  });
});
