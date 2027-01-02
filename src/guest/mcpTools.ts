// 在虚拟机里连上一个 MCP 服务，列出它的工具。密钥经标准输入传入，不写进命令行。不得引用 src/core。
import { spawn, type ChildProcess } from "node:child_process";
import type { McpEntry } from "./mcp";

export interface McpToolInfo {
  name: string;
  description: string;
}

interface Rpc {
  id?: number;
  result?: unknown;
  error?: { message?: string };
}

const PROTOCOL = "2025-03-26";
const TOOL_LIMIT = 500;

export function parseSseMessages(text: string): unknown[] {
  const messages: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // 不是 JSON 的事件丢掉。
    }
  }
  return messages;
}

export function toolsOf(result: unknown): { tools: McpToolInfo[]; nextCursor: string } {
  const data = result && typeof result === "object" ? (result as { tools?: unknown; nextCursor?: unknown }) : {};
  const tools = Array.isArray(data.tools) ? data.tools : [];
  return {
    tools: tools.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const tool = item as { name?: unknown; description?: unknown };
      if (typeof tool.name !== "string" || !tool.name.trim()) return [];
      return [{ name: tool.name.trim(), description: typeof tool.description === "string" ? tool.description.trim() : "" }];
    }),
    nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : "",
  };
}

function rpcError(message: Rpc): Error {
  return new Error(message.error?.message?.trim() || "MCP 调用失败");
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) throw new Error(`服务返回 ${response.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("服务返回的内容无法解析");
  }
}

async function readRpc(response: Response, id: number): Promise<Rpc> {
  if (!response.ok) throw new Error(`服务返回 ${response.status}`);
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream")) {
    const message = (await readJson(response)) as Rpc;
    if (message.error) throw rpcError(message);
    return message;
  }
  if (!response.body) throw new Error("服务没有返回结果");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      const found = parseSseMessages(buffer).find((item) => (item as Rpc).id === id) as Rpc | undefined;
      if (found) {
        if (found.error) throw rpcError(found);
        return found;
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new Error("服务没有返回结果");
}

class HttpClient {
  private nextId = 1;
  private session = "";
  private version = PROTOCOL;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
  ) {}

  private head(): Record<string, string> {
    return {
      ...this.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": this.version,
      ...(this.session ? { "mcp-session-id": this.session } : {}),
    };
  }

  async call(method: string, params: unknown = {}): Promise<unknown> {
    const id = this.nextId++;
    const response = await fetch(this.url, {
      method: "POST",
      headers: this.head(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session) this.session = session;
    const message = await readRpc(response, id);
    return message.result;
  }

  async notify(method: string): Promise<void> {
    await fetch(this.url, {
      method: "POST",
      headers: this.head(),
      body: JSON.stringify({ jsonrpc: "2.0", method }),
    }).catch(() => undefined);
  }

  async start(): Promise<void> {
    const result = (await this.call("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "Cagemate", version: "0.1.0" },
    })) as { protocolVersion?: string };
    if (result?.protocolVersion) this.version = result.protocolVersion;
    await this.notify("notifications/initialized");
  }
}

class SseClient {
  private nextId = 1;
  private endpoint = "";
  private readonly pending = new Map<number, { resolve: (value: Rpc) => void; reject: (err: Error) => void }>();
  private readonly abort = new AbortController();

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
  ) {}

  private async listen(ready: () => void): Promise<void> {
    const response = await fetch(this.url, {
      headers: { ...this.headers, accept: "text/event-stream" },
      signal: this.abort.signal,
    });
    if (!response.ok || !response.body) throw new Error(`服务返回 ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const block of parts) {
        const event = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim() ?? "message";
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (event === "endpoint" && data) {
          this.endpoint = new URL(data, this.url).href;
          ready();
          continue;
        }
        if (!data) continue;
        try {
          const message = JSON.parse(data) as Rpc;
          if (typeof message.id === "number") this.pending.get(message.id)?.resolve(message);
        } catch {
          // 忽略无法解析的事件。
        }
      }
      if (done) break;
    }
    if (!this.endpoint) throw new Error("SSE 服务没有给出消息地址");
    this.fail(new Error("SSE 连接已断开"));
  }

  private fail(err: Error): void {
    for (const item of this.pending.values()) item.reject(err);
    this.pending.clear();
  }

  private async post(body: unknown): Promise<void> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok && response.status !== 202) throw new Error(`服务返回 ${response.status}`);
  }

  async call(method: string, params: unknown = {}): Promise<unknown> {
    const id = this.nextId++;
    const wait = new Promise<Rpc>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    await this.post({ jsonrpc: "2.0", id, method, params });
    const message = await wait;
    this.pending.delete(id);
    if (message.error) throw rpcError(message);
    return message.result;
  }

  async start(): Promise<void> {
    let ready!: () => void;
    let failOpen!: (err: Error) => void;
    const opened = new Promise<void>((resolve, reject) => {
      ready = resolve;
      failOpen = reject;
    });
    void this.listen(ready).catch((err: Error) => {
      this.fail(err);
      failOpen(err);
    });
    const ok = await Promise.race([
      opened.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15_000)),
    ]);
    if (!ok || !this.endpoint) throw new Error("连接 SSE 服务超时");
    await this.call("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "Cagemate", version: "0.1.0" },
    });
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  close(): void {
    this.abort.abort();
  }
}

class StdioClient {
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, { resolve: (value: Rpc) => void; reject: (err: Error) => void }>();
  private readonly child: ChildProcess;

  constructor(entry: McpEntry) {
    this.child = spawn(entry.command, entry.args, {
      env: { ...process.env, ...entry.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    this.child.on("error", (err) => this.fail(err));
    this.child.on("exit", () => this.fail(new Error("MCP 进程已退出")));
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const at = this.buffer.indexOf("\n");
      if (at < 0) return;
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line) as Rpc;
        if (typeof message.id === "number") this.pending.get(message.id)?.resolve(message);
      } catch {
        // 服务自己打到标准输出的日志丢掉。
      }
    }
  }

  private fail(err: Error): void {
    for (const item of this.pending.values()) item.reject(err);
    this.pending.clear();
  }

  private send(body: unknown): void {
    this.child.stdin?.write(`${JSON.stringify(body)}\n`);
  }

  async call(method: string, params: unknown = {}): Promise<unknown> {
    const id = this.nextId++;
    const wait = new Promise<Rpc>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ jsonrpc: "2.0", id, method, params });
    const message = await wait;
    this.pending.delete(id);
    if (message.error) throw rpcError(message);
    return message.result;
  }

  async start(): Promise<void> {
    await this.call("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "Cagemate", version: "0.1.0" },
    });
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  close(): void {
    this.child.kill();
  }
}

async function collect(call: (method: string, params?: unknown) => Promise<unknown>): Promise<McpToolInfo[]> {
  const tools: McpToolInfo[] = [];
  let cursor = "";
  do {
    const page = toolsOf(await call("tools/list", cursor ? { cursor } : {}));
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor && tools.length < TOOL_LIMIT);
  return tools.slice(0, TOOL_LIMIT);
}

export async function listMcpTools(entry: McpEntry): Promise<McpToolInfo[]> {
  if (entry.transport === "stdio") {
    const client = new StdioClient(entry);
    try {
      await client.start();
      return await collect((method, params) => client.call(method, params));
    } finally {
      client.close();
    }
  }
  if (entry.transport === "sse") {
    const client = new SseClient(entry.url, entry.headers);
    try {
      await client.start();
      return await collect((method, params) => client.call(method, params));
    } finally {
      client.close();
    }
  }
  const client = new HttpClient(entry.url, entry.headers);
  await client.start();
  return collect((method, params) => client.call(method, params));
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const entry = JSON.parse(Buffer.concat(chunks).toString("utf8")) as McpEntry;
  const tools = await listMcpTools(entry);
  process.stdout.write(JSON.stringify(tools));
}

if (require.main === module) {
  main().catch((err: Error) => {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  });
}
