// 测试用的假 ACP agent：按提示词内容模拟回复、权限请求和长时间运行。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

let capabilities;
const config = { model: "a", effort: "low" };
// 仿 Cursor：声明了 parameterizedModelPicker 才把参数单独给出。
const params = { a: [["effort", ["low", "high"]]], b: [["reasoning", ["medium", "max"]]] };
const paramOptions = (model, values = {}) =>
  params[model].map(([id, list]) => ({ id, name: id, category: "thought_level", type: "select", currentValue: values[id] ?? list[0], options: list.map((value) => ({ value, name: value })) }));
const cursorOptions = () =>
  capabilities?._meta?.parameterizedModelPicker
    ? [{ id: "model", name: "Model", category: "model", type: "select", currentValue: config.model, options: ["a", "b"].map((value) => ({ value, name: value })) }, ...paramOptions(config.model, config)]
    : [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "a[effort=low]", options: [{ value: "a[effort=low]", name: "a" }] }];
const configOptions = () =>
  process.argv.includes("--params") ? cursorOptions() : process.argv.includes("--config")
    ? [
        { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: config.effort, options: (config.model === "b" ? ["low", "high"] : ["low"]).map((value) => ({ value, name: value })) },
        { id: "model", name: "Model", category: "model", type: "select", currentValue: config.model, options: ["a", "b"].map((value) => ({ value, name: value })) },
      ]
    : undefined;
let waiting;
let sessionMeta;
let permission = "";
const permissionOf = (yolo, auto) => (yolo ? "all" : auto ? "auto" : "ask");
let endWorkflow;

/** 后台工作流：回合先结束，下一条消息时才收尾。 */
async function workflow(sessionId, client, early) {
  const send = (update) => client.notify(methods.client.session.update, { sessionId, update: { toolCallId: "wf", ...update } });
  const meta = (extra = {}) => ({ claudeCode: { toolName: "Workflow", ...extra } });
  const task = (subtype, fields) =>
    sessionMeta?.claudeCode?.emitRawSDKMessages?.some((filter) => filter.subtype === subtype) &&
    client.notify("_claude/sdkMessage", { sessionId, message: { type: "system", subtype, task_id: "w1", tool_use_id: "wf", ...fields } });
  const script = "export const meta = { name: 'demo', description: '演示', phases: [{ title: '一' }] }";
  await send({ sessionUpdate: "tool_call", title: "Workflow", kind: "other", status: "pending", rawInput: { script }, _meta: meta() });
  await client.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: { toolCallId: "wf", title: "Workflow", _meta: meta() },
    options: [{ optionId: "yes", name: "允许", kind: "allow_once" }],
  });
  await task("task_started", { task_type: "local_workflow", workflow_name: "demo", description: "演示" });
  await send({ sessionUpdate: "tool_call_update", _meta: meta({ toolResponse: { status: "async_launched", taskId: "w1", runId: "wf_1" } }) });
  await send({ sessionUpdate: "tool_call_update", status: "completed", rawOutput: "Workflow launched in background. Task ID: w1", _meta: meta() });
  await task("task_progress", { description: "一: a", usage: { total_tokens: 10, tool_uses: 1, duration_ms: 100 }, workflow_progress: [{ type: "workflow_agent", index: 1, label: "a", phaseIndex: 1, state: "progress" }] });
  if (early) await task("task_progress", { workflow_progress: [{ type: "workflow_agent", index: 2, agentId: "g2", label: "b", phaseIndex: 1, state: "done", resultPreview: "{\"sum…" }] });
  endWorkflow = () => task("task_notification", { status: "completed", summary: "done", workflow_progress: [{ type: "workflow_agent", index: 1, label: "a", phaseIndex: 1, state: "done" }] });
}
const chunk = (sessionId, client, text) =>
  client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });

/** 各家上报子代理的方式：发起调用、子步骤、结束。 */
async function subagent(kind, sessionId, client) {
  const child = `child-${kind}`;
  const send = (update, id = sessionId) => client.notify(methods.client.session.update, { sessionId: id, update });
  const call = (toolCallId, title, extra = {}) => ({ sessionUpdate: "tool_call", toolCallId, title, kind: "other", status: "in_progress", ...extra });
  const done = (toolCallId) => ({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  const step = call("step", "读 auth.ts", { kind: "read", status: "completed" });
  if (kind === "claude") {
    const parent = { claudeCode: { parentToolUseId: "launch" } };
    await send(call("launch", "排查登录", { kind: "think", rawInput: { description: "排查登录", prompt: "查一下" }, _meta: { claudeCode: { toolName: "Agent" } } }));
    await send({ ...step, _meta: parent });
    await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "子代理的结论" }, _meta: parent });
    await send(done("launch"));
  } else if (kind === "codex") {
    await send({ sessionUpdate: "subagent_update", sessionId: child, title: "排查登录", state: { state: "running" } });
    await send(step, child);
    await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "子代理的结论" } }, child);
    await client.request(methods.client.session.requestPermission, {
      sessionId: child,
      toolCall: { toolCallId: "ask", title: "删除文件", kind: "delete", status: "pending" },
      options: [{ optionId: "yes", name: "允许", kind: "allow_once" }],
    });
    await send({ sessionUpdate: "subagent_update", sessionId: child, state: { state: "idle", stopReason: "end_turn" } });
  } else if (kind === "cursor") {
    await send(call("launch", "Task: 排查登录", { rawInput: { _toolName: "task", description: "排查登录", prompt: "查一下" } }));
    await send({ sessionUpdate: "subagent_spawned", subagentSessionId: child, name: "explore", task: "查一下", _meta: { cursor: { toolCallId: "launch" } } });
    await send(step, child);
    await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "子代理的结论" } }, child);
    await send({ sessionUpdate: "subagent_state_update", subagentSessionId: child, state: "completed" });
    await client.request("cursor/task", { toolCallId: "launch" });
    await send(done("launch"));
  } else {
    const notify = (update) => client.notify("_x.ai/session_notification", { sessionId, update });
    await send(call("spawn", "spawn_subagent", { status: "completed", _meta: { "x.ai/tool": { name: "spawn_subagent" } } }));
    await notify({ sessionUpdate: "subagent_spawned", subagent_id: "a", child_session_id: child, subagent_type: "explore", description: "排查登录" });
    await send(step, child);
    await notify({ sessionUpdate: "subagent_finished", child_session_id: child, status: "completed", output: "子代理的结论" });
    await send(call("bg", "npm run dev", { kind: "execute", status: "completed" }));
    await notify({ sessionUpdate: "task_backgrounded", tool_call_id: "bg" });
  }
  await chunk(sessionId, client, "好了");
}

/** --history=文件：像真的工具那样保存会话，重放时给出可回退的位置。 */
const store = process.argv.find((arg) => arg.startsWith("--history="))?.slice("--history=".length);
const sessions = () => (existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {});
const keep = (id, turns) => writeFileSync(store, JSON.stringify({ ...sessions(), [id]: turns }));
const remember = (id, prompt) => store && keep(id, [...(sessions()[id] ?? []), prompt.filter((block) => block.type === "text").map((block) => block.text)]);
const newId = () => (store ? `native-${Object.keys(sessions()).length + 1}` : `native-${process.pid}`);
const grok = process.argv.includes("--grok");

async function replay(sessionId, client) {
  const send = (update) => client.notify(methods.client.session.update, { sessionId, update });
  for (const [index, blocks] of (sessions()[sessionId] ?? []).entries()) {
    const id = `${sessionId}-${index}`;
    if (grok) await send({ sessionUpdate: "user_message_chunk", content: { type: "text", text: blocks.join(" ") }, _meta: { messageId: id, promptIndex: index } });
    else {
      for (const text of blocks) await send({ sessionUpdate: "user_message_chunk", messageId: id, content: { type: "text", text } });
      if (index) {
        await send({ sessionUpdate: "cursor_update", cursorId: `before:${index}`, capabilities: { fork: {} }, anchor: { type: "user_message", messageId: id, position: "before" } });
      }
    }
    await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "重放" } });
  }
}
const any = (params) => params;
// --grok-info：像 Grok 那样不推送用量，只在查询时给出；压缩后到下一次回复前仍报旧数。
const grokInfo = process.argv.includes("--grok-info");
let grokUsed = 0;

async function grokTurn(text, sessionId, client) {
  const notify = (update, id = sessionId) => client.notify("_x.ai/session_notification", { sessionId: id, update });
  await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "" }] } });
  if (text === "/compact") {
    await notify({ sessionUpdate: "auto_compact_started", tokens_used: grokUsed, no_estimate: true });
    await notify({ sessionUpdate: "auto_compact_completed", tokens_before: grokUsed, tokens_after: grokUsed });
  } else {
    grokUsed = text.includes("接着") ? 30 : 60;
    await notify({ sessionUpdate: "response_completed", usage: { input_tokens: 0 } });
    if (text.includes("等待一下")) await new Promise((resolve) => (waiting = resolve));
    if (!text.includes("接着")) grokUsed = 80;
    await chunk(sessionId, client, "好");
  }
  await notify({ sessionUpdate: "turn_completed" });
  return { stopReason: "end_turn" };
}

const server = agent({ name: "fake" });
if (grokInfo) server.onRequest("_x.ai/session/info", any, ({ params }) => ({ result: { sessionId: params.sessionId, context: { used: grokUsed, total: config.model === "b" ? 200 : 100 } } }));
server
  .onRequest("session/fork", any, ({ params }) => {
    if (process.argv.includes("--no-fork")) throw new Error("fork refused");
    const id = newId();
    keep(id, sessions()[params.sessionId].slice(0, Number(params.cursorId.split(":")[1])));
    return { sessionId: id, configOptions: configOptions() };
  })
  .onRequest(methods.agent.session.close, () => ({}))
  .onNotification("_x.ai/yolo_mode_changed", any, ({ params }) => {
    permission = permissionOf(params.yolo_mode, params.auto_mode);
  })
  .onRequest("cursor/list_available_models", any, () => ({ models: ["a", "b"].map((value) => ({ value, name: value, configOptions: paramOptions(value) })) }))
  .onRequest("_x.ai/rewind/points", any, ({ params }) => ({
    rewind_points: (sessions()[params.sessionId] ?? []).map((blocks, index) => ({ prompt_index: index, prompt_preview: blocks.join(" ").split("\n")[0], messageId: `${params.sessionId}-${index}` })),
  }))
  .onRequest("_x.ai/rewind/execute", any, ({ params }) => {
    if (params.mode !== "conversation_only" || !params.force) return { success: false, error: "bad request" };
    keep(params.sessionId, sessions()[params.sessionId].slice(0, params.targetPromptIndex));
    return { success: true, error: null };
  })
  .onRequest(methods.agent.initialize, ({ params }) => {
    capabilities = params.clientCapabilities;
    const image = !process.argv.includes("--no-image");
    return { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image }, ...(store ? { sessionCapabilities: { close: {}, ...(grok ? {} : { fork: {} }) } } : {}) }, authMethods: [] };
  })
  .onRequest(methods.agent.session.new, ({ params }) => ((sessionMeta = params._meta), (permission = permissionOf(params._meta?.yoloMode, params._meta?.autoMode)), {
    sessionId: store ? ((id) => (keep(id, []), id))(newId()) : newId(),
    modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan" }] },
    configOptions: configOptions(),
  }))
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    if (process.argv.includes("--params") && !cursorOptions().some((item) => item.id === params.configId)) throw new Error("unknown");
    config[params.configId] = params.value;
    return { configOptions: configOptions() };
  })
  .onRequest(methods.agent.session.setMode, () => {
    if (process.argv.includes("--no-mode")) throw new Error("nope");
    return {};
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    if (params.sessionId === "missing") throw new Error("not found");
    grokUsed = 80;
    permission = permissionOf(params._meta?.yoloMode, params._meta?.autoMode);
    if (store) await replay(params.sessionId, client);
    else await chunk(params.sessionId, client, "重放的旧内容");
    if (configOptions()) return { configOptions: configOptions() };
    if (process.argv.includes("--compress")) {
      setTimeout(() => client.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compress", description: "" }] } }), 100);
    }
    return {};
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const text = params.prompt.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");
    const send = (update) => client.notify(methods.client.session.update, { sessionId, update });
    remember(sessionId, params.prompt);
    if (grokInfo) return grokTurn(text, sessionId, client);
    if (text.includes("上一轮任务因为应用退出被中断了")) {
      await chunk(sessionId, client, "继续做完");
      return { stopReason: "end_turn" };
    }
    if (text === "/compact" || text === "/compress") {
      await send({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Compact conversation", kind: "think", status: "in_progress" });
      if (process.argv.includes("--compact-fails")) {
        await send({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", content: [{ type: "content", content: { type: "text", text: "Compaction failed: 太短" } }] });
      } else {
        await send({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
        await send({ sessionUpdate: "usage_update", used: 20, size: 100 });
      }
    } else if (text.includes("放行档位")) {
      await send({ sessionUpdate: "config_option_update", configOptions: configOptions() ?? [] });
      await chunk(sessionId, client, permission);
    } else if (text.includes("配置")) {
      await chunk(sessionId, client, process.argv.includes("--params") ? cursorOptions().map((item) => item.currentValue).join("/") : `${config.model}/${config.effort}`);
    } else if (text.includes("占用")) {
      await send({ sessionUpdate: "usage_update", used: 80, size: 100 });
      await chunk(sessionId, client, "好");
    } else if (text.includes("能力")) await chunk(sessionId, client, JSON.stringify(capabilities));
    else if (text.includes("跑工作流")) await workflow(sessionId, client, text.includes("先完成一个"));
    else if (text.includes("收尾")) await endWorkflow();
    else if (text.includes("子代理 ")) await subagent(text.split("子代理 ")[1].split("\n")[0], sessionId, client);
    else if (text.includes("改文件")) {
      const dir = text.split("改文件 ")[1];
      writeFileSync(`${dir}/gen.txt`, "x");
      const tool = (update) => client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "tool_call", status: "completed", ...update } });
      const diff = { type: "diff", path: `${dir}/a.txt`, oldText: "1\n2\n", newText: "1\n3\n4\n" };
      await tool({ toolCallId: "e1", title: "编辑 a.txt", kind: "edit", content: [diff] });
      await tool({ toolCallId: "x1", title: "运行脚本", kind: "execute" });
    } else if (text.includes("权限")) {
      const toolCall = { toolCallId: "t1", title: "删除文件", kind: "delete", status: "pending", rawInput: { command: "rm a" } };
      await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } });
      const { outcome } = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall,
        options: [
          { optionId: "yes", name: "允许", kind: "allow_once" },
          { optionId: "no", name: "拒绝", kind: "reject_once" },
        ],
      });
      await chunk(sessionId, client, `结果：${outcome.outcome === "selected" ? outcome.optionId : outcome.outcome}`);
    } else if (text.includes("等待一下")) {
      await chunk(sessionId, client, "开始等待");
      await new Promise((resolve) => (waiting = resolve));
      return { stopReason: "cancelled" };
    } else if (text.includes("额度")) {
      throw new Error("usage limit reached");
    } else if (text.includes("崩溃")) {
      process.stderr.write("fake agent crashed\n");
      process.exit(3);
    } else await chunk(sessionId, client, `收到：${text}`);
    return { stopReason: "end_turn" };
  })
  .onNotification(methods.agent.session.cancel, () => waiting?.())
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
