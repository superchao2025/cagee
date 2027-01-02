// 测试用的假 ACP agent：按提示词内容模拟回复、权限请求和长时间运行。
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

let capabilities;
let waiting;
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

agent({ name: "fake" })
  .onRequest(methods.agent.initialize, ({ params }) => {
    capabilities = params.clientCapabilities;
    const image = !process.argv.includes("--no-image");
    return { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image } }, authMethods: [] };
  })
  .onRequest(methods.agent.session.new, () => ({
    sessionId: `native-${process.pid}`,
    modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan" }] },
  }))
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    if (params.sessionId === "missing") throw new Error("not found");
    await chunk(params.sessionId, client, "重放的旧内容");
    if (process.argv.includes("--compress")) {
      setTimeout(() => client.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compress", description: "" }] } }), 100);
    }
    return {};
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const text = params.prompt.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");
    const send = (update) => client.notify(methods.client.session.update, { sessionId, update });
    if (text === "/compact" || text === "/compress") {
      await send({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Compact conversation", kind: "think", status: "in_progress" });
      if (process.argv.includes("--compact-fails")) {
        await send({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", content: [{ type: "content", content: { type: "text", text: "Compaction failed: 太短" } }] });
      } else {
        await send({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
        await send({ sessionUpdate: "usage_update", used: 20, size: 100 });
      }
    } else if (text.includes("占用")) {
      await send({ sessionUpdate: "usage_update", used: 80, size: 100 });
      await chunk(sessionId, client, "好");
    } else if (text.includes("能力")) await chunk(sessionId, client, JSON.stringify(capabilities));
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
