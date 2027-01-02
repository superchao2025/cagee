// 测试用的假 ACP agent：按提示词内容模拟回复、权限请求和长时间运行。
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

let capabilities;
let waiting;
const chunk = (sessionId, client, text) =>
  client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });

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
    return {};
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const text = params.prompt.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n");
    if (text.includes("能力")) await chunk(sessionId, client, JSON.stringify(capabilities));
    else if (text.includes("权限")) {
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
