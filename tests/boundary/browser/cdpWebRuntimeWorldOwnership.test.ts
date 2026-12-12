import { describe, expect, it, onTestFinished } from "vitest";
import { CdpWebRuntimeProvider } from "../../../src/browser/execution/CdpWebRuntimeProvider.js";
import { observeWebExecutionInputSchema } from "../../../src/domain/webExecution.js";
import { inspectWebEventListenersInputSchema } from "../../../src/domain/webEventListeners.js";
import { startRuntimeBrowser } from "../../fixtures/webRuntime.js";

const unknownWorld = { frameId: "runtime-main" };
const defaultWorld = { ...unknownWorld, isDefault: true, type: "default" };
const isolatedWorld = { ...unknownWorld, isDefault: false, type: "isolated" };

describe("runtime execution world ownership", () => {
  it.each([
    { name: "isolated context", context: isolatedWorld, script: isolatedWorld },
    {
      name: "isolated script metadata",
      context: undefined,
      script: isolatedWorld,
    },
    { name: "unknown world", context: unknownWorld, script: unknownWorld },
    {
      name: "contradictory worlds",
      context: isolatedWorld,
      script: defaultWorld,
    },
    {
      name: "isolated script with default context",
      context: defaultWorld,
      script: isolatedWorld,
    },
    {
      name: "worker context",
      context: { ...unknownWorld, type: "worker" },
      script: unknownWorld,
    },
  ])(
    "does not attribute $name to website execution or listeners",
    async ({ context, script }) => {
      const browser = await startRuntimeBrowser({
        commandEvents: (command, origin) => {
          if (command.method === "Runtime.enable")
            return context === undefined
              ? []
              : [
                  {
                    sessionId: "session-1",
                    method: "Runtime.executionContextCreated",
                    params: {
                      context: {
                        id: 1,
                        origin,
                        name: "reported-world",
                        auxData: context,
                      },
                    },
                  },
                ];
          if (command.method === "Debugger.enable")
            return ["script-a", "script-b"].map((scriptId) => ({
              sessionId: "session-1",
              method: "Debugger.scriptParsed",
              params: {
                scriptId,
                url: `${origin}/same.js`,
                executionContextId: 1,
                executionContextAuxData: script,
                startLine: 0,
                startColumn: 0,
                endLine: 1,
                endColumn: 0,
              },
            }));
          return undefined;
        },
      });
      onTestFinished(() => browser.close());
      const provider = new CdpWebRuntimeProvider();
      const scope = {
        cdp_endpoint: browser.endpoint,
        target_id: "allowed-page",
      };
      const execution = await provider.observeExecution(
        observeWebExecutionInputSchema.parse({ ...scope, observation_ms: 5 }),
      );
      if (!execution.ok) throw execution.error;
      expect(execution.value.coverage.scripts).toEqual([]);
      expect(execution.value.coverage.excluded_scripts).toBe(3);
      expect(execution.value.script_inventory.main_document_scripts).toBe(0);
      const listeners = await provider.inspectEventListeners(
        inspectWebEventListenersInputSchema.parse({
          ...scope,
          selector: "#selected",
        }),
      );
      if (!listeners.ok) throw listeners.error;
      expect(listeners.value.listeners[0]?.location.source_association).toBe(
        "unknown",
      );
      expect(listeners.value.sources[0]).toMatchObject({
        source: { state: "excluded" },
      });
      expect(
        listeners.value.sources[0]?.reported_script_context_aux_data,
      ).toEqual(script);
      expect(listeners.value.sources[0]?.reported_execution_context).toEqual(
        context === undefined
          ? null
          : {
              id: 1,
              origin: new URL(browser.endpoint).origin,
              name: "reported-world",
              auxData: context,
            },
      );
      expect(
        browser.commands.filter(
          ({ method }) => method === "Debugger.getScriptSource",
        ),
      ).toEqual([]);
    },
  );
});

const extensionOrigin = `chrome-extension://${"a".repeat(32)}`;

/** One context, two scripts; the context metadata decides which world they run in. */
const startWorldBrowser = (
  contextOrigin: string | ((pageOrigin: string) => string),
  auxData: Readonly<Record<string, unknown>>,
) =>
  startRuntimeBrowser({
    commandEvents: (command, origin) => {
      if (command.method === "Runtime.enable")
        return [
          {
            sessionId: "session-1",
            method: "Runtime.executionContextCreated",
            params: {
              context: {
                id: 1,
                origin:
                  typeof contextOrigin === "string"
                    ? contextOrigin
                    : contextOrigin(origin),
                name: "Example Extension",
                auxData,
              },
            },
          },
        ];
      if (command.method === "Debugger.enable")
        return ["script-a", "script-b"].map((scriptId) => ({
          sessionId: "session-1",
          method: "Debugger.scriptParsed",
          params: {
            scriptId,
            url: `${extensionOrigin}/content.js`,
            executionContextId: 1,
            executionContextAuxData: auxData,
            startLine: 0,
            startColumn: 0,
            endLine: 1,
            endColumn: 0,
          },
        }));
      return undefined;
    },
  });

describe("extension content-script worlds", () => {
  it("attributes main-frame extension worlds only when the caller opts in", async () => {
    const browser = await startWorldBrowser(extensionOrigin, isolatedWorld);
    onTestFinished(() => browser.close());
    const provider = new CdpWebRuntimeProvider();
    const scope = { cdp_endpoint: browser.endpoint, target_id: "allowed-page" };

    const excluded = await provider.observeExecution(
      observeWebExecutionInputSchema.parse({ ...scope, observation_ms: 5 }),
    );
    if (!excluded.ok) throw excluded.error;
    expect(excluded.value.coverage.scripts).toEqual([]);
    expect(excluded.value.script_inventory.extension_content_scripts).toBe(0);

    const included = await provider.observeExecution(
      observeWebExecutionInputSchema.parse({
        ...scope,
        observation_ms: 5,
        include_extension_worlds: true,
      }),
    );
    if (!included.ok) throw included.error;
    expect(
      included.value.coverage.scripts.map(({ script_id, world }) => ({
        script_id,
        world,
      })),
    ).toEqual([
      { script_id: "script-a", world: "extension_content_script" },
      { script_id: "script-b", world: "extension_content_script" },
    ]);
    expect(included.value.coverage.excluded_scripts).toBe(1);
    expect(included.value.script_inventory).toMatchObject({
      main_document_scripts: 0,
      extension_content_scripts: 2,
    });
    expect(
      included.value.sources.find(({ script_id }) => script_id === "script-a"),
    ).toMatchObject({
      world: "extension_content_script",
      frame_id: "runtime-main",
      reported_execution_context: { origin: extensionOrigin },
      source: { state: "captured" },
    });

    const listeners = await provider.inspectEventListeners(
      inspectWebEventListenersInputSchema.parse({
        ...scope,
        selector: "#selected",
        include_extension_worlds: true,
      }),
    );
    if (!listeners.ok) throw listeners.error;
    expect(listeners.value.listeners[0]?.location.source_association).toBe(
      "script_id",
    );
    expect(listeners.value.sources[0]?.world).toBe("extension_content_script");
  });

  it.each([
    {
      name: "a page-origin isolated world (DevTools or automation)",
      origin: (pageOrigin: string) => pageOrigin,
      auxData: isolatedWorld,
    },
    {
      name: "an extension world in another frame",
      origin: extensionOrigin,
      auxData: { ...isolatedWorld, frameId: "child-frame" },
    },
    {
      name: "an extension origin without isolated-world metadata",
      origin: extensionOrigin,
      auxData: unknownWorld,
    },
    {
      name: "a malformed extension origin",
      origin: "chrome-extension://not-an-id",
      auxData: isolatedWorld,
    },
  ])("still excludes $name with the opt-in", async ({ origin, auxData }) => {
    const browser = await startWorldBrowser(origin, auxData);
    onTestFinished(() => browser.close());
    const execution = await new CdpWebRuntimeProvider().observeExecution(
      observeWebExecutionInputSchema.parse({
        cdp_endpoint: browser.endpoint,
        target_id: "allowed-page",
        observation_ms: 5,
        include_extension_worlds: true,
      }),
    );
    if (!execution.ok) throw execution.error;
    expect(execution.value.coverage.scripts).toEqual([]);
    expect(execution.value.script_inventory.extension_content_scripts).toBe(0);
    expect(
      browser.commands.filter(
        ({ method }) => method === "Debugger.getScriptSource",
      ),
    ).toEqual([]);
  });
});
