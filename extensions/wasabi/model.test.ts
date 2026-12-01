import { jest } from "@jest/globals";
import { MODEL_CALL_ENTRY_TYPE, MODEL_ENTRY_TYPE, WasabiModel } from "./model.ts";
import wasabi from "./index.ts";

function harness() {
  const dedicated = { provider: "provider", id: "user-chosen-model" };
  const main = { provider: "provider", id: "main-model" };
  const entries: any[] = [];
  const invoke = jest.fn<any>(async () => ({ content: [] }));
  const appendEntry = jest.fn<any>((customType: string, data: any) => {
    entries.push({ type: "custom", customType, data });
  });
  const select = jest.fn<any>(async () => "provider/user-chosen-model");
  const ctx: any = {
    hasUI: true,
    cwd: process.cwd(),
    model: main,
    sessionManager: { getSessionId: () => "test-session", getBranch: () => entries },
    modelRegistry: {
      getAvailable: jest.fn<any>(() => [dedicated, main]),
      getApiKeyAndHeaders: jest.fn<any>(async () => ({
        ok: true, apiKey: "dedicated-key", headers: { "x-auth": "existing" }, env: {},
      })),
    },
    ui: { select, setStatus: jest.fn(), notify: jest.fn() },
  };
  const pi = { appendEntry };
  const client = new WasabiModel(pi as any, invoke);
  return { client, ctx, pi, entries, invoke, select, dedicated, main };
}

const callLogs = (h: ReturnType<typeof harness>) => h.entries
  .filter(entry => entry.customType === MODEL_CALL_ENTRY_TYPE).map(entry => entry.data);

test("records actual calls and complete outputs without request credentials", async () => {
  const h = harness();
  const response = { content: [{ type: "text", text: "raw output" }], stopReason: "stop",
    usage: { input: 10, output: 5 } };
  h.invoke.mockResolvedValue(response);
  await h.client.complete(h.ctx, { messages: [] });
  const [start, end] = callLogs(h);
  expect(start).toMatchObject({ sessionId: "test-session", version: 1, phase: "start", provider: "provider", model: "user-chosen-model" });
  expect(end).toMatchObject({ callId: start.callId, phase: "end", status: "success", response });
  expect(end.durationMs).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(callLogs(h))).not.toContain("dedicated-key");
  expect(JSON.stringify(callLogs(h))).not.toContain("x-auth");
});

test("sends the current Pi session ID with every dedicated-model request", async () => {
  const h = harness();
  await h.client.complete(h.ctx, { messages: [] });
  // A resumed session has a different ID, so each call reads it again.
  h.ctx.sessionManager.getSessionId = () => "resumed-session";
  await h.client.complete(h.ctx, { messages: [] });
  expect(h.invoke.mock.calls.map(call => (call[2] as any).sessionId))
    .toEqual(["test-session", "resumed-session"]);
});

test.each(["error", "aborted"])("records returned %s responses without discarding output", async stopReason => {
  const h = harness();
  h.invoke.mockResolvedValue({ stopReason, content: [], errorMessage: "provider failure" });
  await h.client.complete(h.ctx, { messages: [] });
  expect(callLogs(h)[1]).toMatchObject({ status: stopReason,
    response: { stopReason, errorMessage: "provider failure" } });
});

test("records thrown failures and counts retries separately", async () => {
  const h = harness();
  const failure = new Error("provider failed");
  h.invoke.mockRejectedValueOnce(failure);
  await expect(h.client.complete(h.ctx, { messages: [] })).rejects.toBe(failure);
  await h.client.complete(h.ctx, { messages: [] });
  const logs = callLogs(h);
  expect(logs).toHaveLength(4);
  expect(logs[1]).toMatchObject({ status: "error", error: "provider failed", callId: logs[0].callId });
  expect(logs[2].callId).not.toBe(logs[0].callId);
});

test("preflight failures are not counted as model calls", async () => {
  const h = harness();
  h.ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValue({ ok: false });
  await expect(h.client.complete(h.ctx, { messages: [] })).rejects.toThrow("Authentication");
  expect(callLogs(h)).toEqual([]);
});

test("late responses do not write into a replaced session", async () => {
  const h = harness();
  let finish!: (value: any) => void;
  h.invoke.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await h.client.select(h.ctx, "provider/user-chosen-model");
  const pending = h.client.complete(h.ctx, { messages: [] });
  await Promise.resolve();
  expect(callLogs(h)).toHaveLength(1);
  h.client.restore(h.ctx);
  finish({ content: [], stopReason: "stop" });
  await pending;
  expect(callLogs(h)).toHaveLength(1);
});

test("logging failure does not retry or discard a successful response", async () => {
  const h = harness();
  await h.client.select(h.ctx, "provider/user-chosen-model");
  h.pi.appendEntry.mockImplementation(() => { throw new Error("disk full"); });
  await expect(h.client.complete(h.ctx, { messages: [] })).resolves.toEqual({ content: [] });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("log could not"), "warning");
});

const checking = { systemPrompt: "Check request", messages: [] };
const clarification = { systemPrompt: "Clarify request", messages: [] };

function extensionHarness() {
  const h = harness();
  const events: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const response = { stopReason: "stop", content: [{ type: "text", text:
    JSON.stringify({ missing_options: [], recommended_combination: [] }) }] };
  h.invoke.mockResolvedValue(response);
  wasabi({ ...h.pi,
    registerCommand: (name: string, command: any) => { commands[name] = command; },
    on: (name: string, callback: any) => { events[name] = callback; },
  } as any, h.invoke);
  return { ...h, events, commands, response };
}

test.each(["interactive", "rpc"])("%s input waits for on-command model selection before checking", async source => {
  const h = extensionHarness();
  let choose!: (choice: string) => void;
  h.select.mockImplementation(() => new Promise(resolve => { choose = resolve; }));
  const enabling = h.commands.wasabi.handler("on", h.ctx);
  let returned = false;
  const input = h.events.input({ source, text: "Research the alternatives" }, h.ctx)
    .then((result: any) => { returned = true; return result; });
  await Promise.resolve();
  expect(returned).toBe(false);
  expect(h.select).toHaveBeenCalledTimes(1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  expect(h.pi.appendEntry).not.toHaveBeenCalled();
  h.ctx.model = { provider: "other", id: "changed-before-first-selection" };
  choose("provider/user-chosen-model");
  await enabling;
  expect(await input).toEqual({ action: "continue" });
  await h.events.input({ source, text: "Implement the result" }, h.ctx);
  expect(h.invoke.mock.calls.map(call => call[0])).toEqual([h.dedicated, h.dedicated]);
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders.mock.calls.map((call: any[]) => call[0]))
    .toEqual([h.dedicated, h.dedicated]);
  expect(h.select).toHaveBeenCalledTimes(1);
});

test.each(["interactive", "rpc"])("dismissed first %s chooser makes no checker call and leaves selection for later input", async source => {
  const h = extensionHarness();
  h.select.mockResolvedValueOnce(undefined);
  expect(await h.events.input({ source, text: "Research the alternatives" }, h.ctx))
    .toEqual({ action: "continue" });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  expect(h.pi.appendEntry).not.toHaveBeenCalled();
  h.ctx.model = { provider: "other", id: "changed-after-dismissal" };
  expect(await h.events.input({ source, text: "Try another request" }, h.ctx))
    .toEqual({ action: "continue" });
  expect(h.select).toHaveBeenCalledTimes(2);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.invoke.mock.calls[0][0]).toBe(h.dedicated);
});

test.each(["unavailable", "authentication"])("%s dedicated model enters manual recovery without main-model fallback", async failure => {
  const h = extensionHarness();
  await h.commands["wasabi-model"].handler("provider/user-chosen-model", h.ctx);
  if (failure === "unavailable") h.ctx.modelRegistry.getAvailable.mockReturnValue([h.main]);
  else h.ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValue({ ok: false });
  h.ctx.model = h.main;
  h.ctx.ui.editor = jest.fn<any>(async (title: string, prefill: string) => {
    expect(title).toContain("Review response and edit prompt");
    expect(prefill).toBe("Research the alternatives");
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.entries.filter(entry => entry.customType === MODEL_ENTRY_TYPE)).toHaveLength(1);
    h.ctx.model = { provider: "other", id: "changed-during-recovery" };
    h.ctx.modelRegistry.getAvailable.mockReturnValue([h.main, h.dedicated]);
    h.ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValue({ ok: true, apiKey: "recovered-key" });
    return undefined;
  });
  expect(await h.events.input({ source: "interactive", text: "Research the alternatives" }, h.ctx))
    .toEqual({ action: "handled" });
  expect(h.ctx.ui.editor).toHaveBeenCalledTimes(1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders.mock.calls.map((call: any[]) => call[0]))
    .toEqual(failure === "authentication" ? [h.dedicated] : []);
});

test.each(["interactive", "rpc"])("%s input shares a pending model command without using the main model", async source => {
  const h = extensionHarness();
  let choose!: (choice: string) => void;
  h.select.mockImplementation(() => new Promise(resolve => { choose = resolve; }));
  const selecting = h.commands["wasabi-model"].handler("", h.ctx);
  let returned = false;
  const input = h.events.input({ source, text: "Research the alternatives" }, h.ctx)
    .then((result: any) => { returned = true; return result; });
  // Let promise continuations run: the input must remain held by the chooser.
  await Promise.resolve();
  expect(returned).toBe(false);
  expect(h.select).toHaveBeenCalledTimes(1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  h.ctx.model = { provider: "other", id: "new-main" };
  choose("provider/user-chosen-model");
  await selecting;
  expect(await input).toEqual({ action: "continue" });
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders).toHaveBeenCalledWith(h.dedicated);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.invoke.mock.calls[0][0]).toBe(h.dedicated);
});

test("private clarification and resumed input retain selection across main-model changes", async () => {
  const h = extensionHarness();
  await h.commands["wasabi-model"].handler("provider/user-chosen-model", h.ctx);
  let finishCheck!: (response: any) => void;
  let started!: () => void;
  const checkingStarted = new Promise<void>(resolve => { started = resolve; });
  h.invoke.mockImplementationOnce(() => {
    started();
    return new Promise(resolve => { finishCheck = resolve; });
  });
  const first = h.events.input({ source: "interactive", text: "Compare speed or cost" }, h.ctx);
  await checkingStarted;
  h.ctx.model = { provider: "other", id: "changed-during-checking" };
  h.select.mockImplementation(async (title: string) => {
    // Neither the private question UI nor review may replace the selected model.
    h.ctx.model = { provider: "other", id: "changed-during-private-ui" };
    return title.includes("Review final prompt") ? "Approve and send" : "Confirm recommended combination";
  });
  finishCheck({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({
    missing_options: [{ id: "focus", question: "Which focus?",
      evidence: { message_index: -1, quote: "speed or cost" }, available_choices: [
        { id: "speed", label: "Speed", evidence: { message_index: -1, quote: "speed" } },
        { id: "cost", label: "Cost", evidence: { message_index: -1, quote: "cost" } },
      ] }], recommended_combination: [{ option_id: "focus", choice_id: "speed" }],
  }) }] });
  expect(await first).toEqual({ action: "transform", text: expect.stringContaining("Speed"), images: undefined });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.select.mock.calls.map(call => call[0])).toEqual([
    expect.stringContaining("Clarification"), expect.stringContaining("Review final prompt"),
  ]);
  await h.events.session_start({ reason: "resume" }, h.ctx);
  expect(await h.events.input({ source: "rpc", text: "Implement the result" }, h.ctx))
    .toEqual({ action: "continue" });
  expect(h.invoke.mock.calls.map(call => call[0])).toEqual([h.dedicated, h.dedicated]);
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders.mock.calls.map((call: any[]) => call[0]))
    .toEqual([h.dedicated, h.dedicated]);
  expect(h.entries.filter(entry => entry.customType === MODEL_ENTRY_TYPE))
    .toEqual([{ type: "custom", customType: MODEL_ENTRY_TYPE, data: { key: "provider/user-chosen-model" } }]);
});

test("a user can choose any authenticated provider and model without lightweight-name heuristics", async () => {
  const h = harness();
  const selected = { provider: "custom-provider", id: "arbitrary-user-choice" };
  h.ctx.modelRegistry.getAvailable.mockReturnValue([h.main, selected]);
  h.select.mockResolvedValue("custom-provider/arbitrary-user-choice");
  await h.client.complete(h.ctx, checking);
  h.ctx.model = { provider: "another-provider", id: "another-main" };
  await h.client.complete(h.ctx, clarification);
  expect(h.select.mock.calls[0][1]).toEqual(["provider/main-model", "custom-provider/arbitrary-user-choice"]);
  expect(h.invoke.mock.calls.map(call => call[0])).toEqual([selected, selected]);
});

test("first use waits for explicit selection before authentication or invocation", async () => {
  const h = harness();
  let choose!: (choice: string) => void;
  h.select.mockImplementation(() => new Promise(resolve => { choose = resolve; }));
  const pending = h.client.complete(h.ctx, checking);
  expect(h.client.selectedKey).toBeUndefined();
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  choose("provider/user-chosen-model");
  await pending;
  expect(h.invoke).toHaveBeenCalledWith(h.dedicated, checking, expect.objectContaining({
    apiKey: "dedicated-key", headers: { "x-auth": "existing" },
  }));
});

test("dismissed first selection never invokes the main model", async () => {
  const h = harness();
  h.select.mockResolvedValue(undefined);
  await expect(h.client.complete(h.ctx, checking)).rejects.toThrow("Select a dedicated Wasabi model");
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.pi.appendEntry).not.toHaveBeenCalled();
});

test("concurrent first calls share selection and never authenticate while it is pending", async () => {
  const h = harness();
  let choose!: (choice: string) => void;
  h.select.mockImplementation(() => new Promise(resolve => { choose = resolve; }));
  const first = h.client.complete(h.ctx, checking);
  const second = h.client.complete(h.ctx, clarification);
  h.ctx.model = { provider: "other", id: "changed-while-selecting" };
  expect(h.select).toHaveBeenCalledTimes(1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.ctx.modelRegistry.getApiKeyAndHeaders).not.toHaveBeenCalled();
  choose("provider/user-chosen-model");
  await Promise.all([first, second]);
  expect(h.invoke.mock.calls.map(call => call[0])).toEqual([h.dedicated, h.dedicated]);
});

test("a selection from a previous session cannot configure or call the new session", async () => {
  const h = harness();
  let choose!: (choice: string) => void;
  h.select.mockImplementation(() => new Promise(resolve => { choose = resolve; }));
  const pending = h.client.complete(h.ctx, checking);
  h.client.restore(h.ctx);
  choose("provider/user-chosen-model");
  await expect(pending).rejects.toThrow("Select a dedicated Wasabi model");
  expect(h.client.selectedKey).toBeUndefined();
  expect(h.pi.appendEntry).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

test("ordinary input is held before selection and uses the dedicated model after main model changes", async () => {
  const h = harness();
  const events: Record<string, any> = {};
  const commands: Record<string, any> = {};
  h.invoke.mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text:
    JSON.stringify({ missing_options: [], recommended_combination: [] }) }] });
  wasabi({ ...h.pi,
    registerCommand: (name: string, command: any) => { commands[name] = command; },
    on: (name: string, callback: any) => { events[name] = callback; },
  } as any, h.invoke);
  let choose!: (choice: string) => void;
  h.select.mockImplementation(() => new Promise(resolve => { choose = resolve; }));
  let returned = false;
  const pending = events.input({ source: "interactive", text: "Implement it" }, h.ctx)
    .then((result: any) => { returned = true; return result; });
  expect(returned).toBe(false);
  expect(h.invoke).not.toHaveBeenCalled();
  h.ctx.model = { provider: "other", id: "new-main" };
  choose("provider/user-chosen-model");
  expect(await pending).toEqual({ action: "continue" });
  await events.input({ source: "rpc", text: "Research it" }, h.ctx);
  expect(h.invoke.mock.calls.map(call => call[0])).toEqual([h.dedicated, h.dedicated]);
  expect(h.select).toHaveBeenCalledTimes(1);
  await commands.wasabi.handler("off", h.ctx);
  await commands["wasabi-model"].handler("provider/main-model", h.ctx);
  await events.input({ source: "interactive", text: "Keep checking off" }, h.ctx);
  expect(h.invoke).toHaveBeenCalledTimes(2);
});

test("checking and clarification keep the dedicated model after the main model changes", async () => {
  const h = harness();
  await h.client.complete(h.ctx, checking);
  h.ctx.model = { provider: "other", id: "new-main" };
  await h.client.complete(h.ctx, clarification);
  expect(h.select).toHaveBeenCalledTimes(1);
  expect(h.select.mock.calls[0][1]).toEqual(["provider/user-chosen-model", "provider/main-model"]);
  expect(h.invoke.mock.calls.map(call => call[0])).toEqual([h.dedicated, h.dedicated]);
});

test("restores explicit selection from session configuration without consulting the main model", async () => {
  const h = harness();
  await h.client.select(h.ctx, "provider/user-chosen-model");
  const restored = new WasabiModel(h.pi as any, h.invoke);
  h.entries.push({ type: "custom", customType: "other-model", data: { key: "provider/main-model" } });
  restored.restore(h.ctx);
  await restored.complete(h.ctx, clarification);
  expect(restored.selectedKey).toBe("provider/user-chosen-model");
  expect(h.select).not.toHaveBeenCalled();
  expect(h.pi.appendEntry).toHaveBeenCalledWith(MODEL_ENTRY_TYPE, { key: "provider/user-chosen-model" });
  h.entries.length = 0;
  restored.restore(h.ctx);
  expect(restored.selectedKey).toBeUndefined();
});

test("unavailable selection and authentication failure do not fall back", async () => {
  const h = harness();
  await h.client.select(h.ctx, "provider/user-chosen-model");
  h.ctx.modelRegistry.getAvailable.mockReturnValue([h.main]);
  await expect(h.client.complete(h.ctx, checking)).rejects.toThrow("unavailable");
  expect(h.client.selectedKey).toBe("provider/user-chosen-model");
  h.ctx.modelRegistry.getAvailable.mockReturnValue([h.dedicated, h.main]);
  h.ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValue({ ok: false });
  await expect(h.client.complete(h.ctx, clarification)).rejects.toThrow("Authentication unavailable");
  expect(h.invoke).not.toHaveBeenCalled();
});

test("headless first use and invalid explicit selections cannot trigger calls", async () => {
  const h = harness();
  h.ctx.hasUI = false;
  await expect(h.client.complete(h.ctx, checking)).rejects.toThrow("Select a dedicated Wasabi model");
  expect(await h.client.select(h.ctx, "current")).toBe(false);
  expect(h.client.selectedKey).toBeUndefined();
  expect(h.select).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
  expect(await h.client.select(h.ctx, "provider/user-chosen-model")).toBe(true);
  await h.client.complete(h.ctx, checking);
  expect(h.invoke.mock.calls[0][0]).toBe(h.dedicated);
});

test("extension exposes dedicated selection and restores it on session lifecycle events", async () => {
  const h = harness();
  const commands: Record<string, any> = {};
  const events: Record<string, any> = {};
  wasabi({ ...h.pi,
    registerCommand: (name: string, command: any) => { commands[name] = command; },
    on: (name: string, callback: any) => { events[name] = callback; },
  } as any);
  await commands["wasabi-model"].handler("provider/user-chosen-model", h.ctx);
  expect(h.pi.appendEntry).toHaveBeenCalledWith(MODEL_ENTRY_TYPE, { key: "provider/user-chosen-model" });
  await events.session_start({ reason: "startup" }, h.ctx);
  await events.session_start({ reason: "resume" }, h.ctx);
  expect(h.invoke).not.toHaveBeenCalled();
});
