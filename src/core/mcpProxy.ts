// 远程 MCP 服务的本机代理。虚拟机经 vsock 连进来，密钥和令牌在这里加上，出站走检查网关。
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import tls from "node:tls";
import type { Dialer } from "./gateway/upstream";
import { headersOf, isProxied, type McpServer } from "./mcp";
import type { McpOauth } from "./mcpOauth";

export interface McpProxyHost {
  servers(): McpServer[];
  /** 虚拟机访问代理用的本地密钥。 */
  key(): string;
  /** 出站请求用的拨号器。 */
  dialer: Dialer;
  oauth: Pick<McpOauth, "accessToken" | "refresh">;
  /** 网络未放行时给出原因，否则为空串。 */
  unavailable(): string;
  log(message: string): void;
}

const ROUTE = /^\/mcp\/([A-Za-z][A-Za-z0-9_-]{0,39})(\/message)?$/;
const MAX_BODY = 16 * 1024 * 1024;
const RESPONSE_HEADERS = ["content-type", "content-length", "cache-control", "retry-after", "allow"];

const forwardable = (name: string) => name === "content-type" || name === "accept" || name === "last-event-id" || name.startsWith("mcp-");

function sameSecret(given: string, expected: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function reply(response: http.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

/** 不用 401，免得工具自己发起 OAuth。HTTP 传输的调用回成 JSON-RPC 错误，agent 能看到原因。 */
function fail(request: http.IncomingMessage, response: http.ServerResponse, server: McpServer, body: Buffer, message: string): void {
  const text = `Cagemate：${message}`;
  if (request.method === "POST" && server.transport === "http") {
    let call: { id?: unknown; method?: unknown } | undefined;
    try {
      call = JSON.parse(body.toString("utf8")) as { id?: unknown; method?: unknown };
    } catch {
      call = undefined;
    }
    if (typeof call?.method === "string" && (typeof call.id === "number" || typeof call.id === "string")) {
      reply(response, 200, { jsonrpc: "2.0", id: call.id, error: { code: -32001, message: text } });
      return;
    }
  }
  reply(response, 502, { error: text });
}

async function readBody(request: http.IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** 旧版 SSE 传输的消息地址改成走代理；指向别的站点的地址丢掉。 */
export function rewriteEvent(block: string, name: string, serviceUrl: string): string | undefined {
  const lines = block.split(/\r?\n/);
  if (lines.find((line) => line.startsWith("event:"))?.slice(6).trim() !== "endpoint") return block;
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("");
  let target: URL;
  try {
    target = new URL(data, serviceUrl);
  } catch {
    return undefined;
  }
  if (target.origin !== new URL(serviceUrl).origin) return undefined;
  return `event: endpoint\ndata: /mcp/${name}/message?to=${encodeURIComponent(target.pathname + target.search)}`;
}

function endpointRewriter(server: McpServer): Transform {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      buffer += decoder.write(chunk);
      let end: RegExpExecArray | null;
      while ((end = /\r?\n\r?\n/.exec(buffer))) {
        const block = rewriteEvent(buffer.slice(0, end.index), server.name, server.url);
        buffer = buffer.slice(end.index + end[0].length);
        if (block !== undefined) this.push(block + end[0]);
      }
      done(buffer.length > MAX_BODY ? new Error("事件过大") : null);
    },
  });
}

async function send(
  dialer: Dialer,
  target: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer,
  signal: AbortSignal,
): Promise<http.IncomingMessage> {
  const secure = target.protocol === "https:";
  const host = target.hostname;
  const raw = await dialer({ host, port: Number(target.port || (secure ? 443 : 80)) }, signal);
  const socket = secure ? tls.connect({ socket: raw, host, ...(net.isIP(host) ? {} : { servername: host }) }) : raw;
  const destroy = () => {
    socket.destroy();
    raw.destroy();
  };
  socket.on("error", destroy);
  if (signal.aborted) {
    destroy();
    throw new Error("已取消");
  }
  signal.addEventListener("abort", destroy, { once: true });
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        createConnection: () => socket,
        method,
        path: `${target.pathname}${target.search}`,
        headers: {
          ...headers,
          host: target.host,
          "user-agent": "cagemate/0.1",
          "accept-encoding": "identity",
          connection: "close",
          ...(method === "POST" || body.length ? { "content-length": String(body.length) } : {}),
        },
      },
      resolve,
    );
    request.on("error", reject);
    request.end(body);
  });
}

function relay(upstream: http.IncomingMessage, response: http.ServerResponse, server: McpServer, method: string): void {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (RESPONSE_HEADERS.includes(name) || name.startsWith("mcp-")) headers[name] = value;
  }
  const stream = String(upstream.headers["content-type"] ?? "").startsWith("text/event-stream");
  const rewrite = stream && server.transport === "sse" && method === "GET";
  if (rewrite) delete headers["content-length"];
  response.writeHead(upstream.statusCode ?? 502, headers);
  if (stream) response.flushHeaders();
  upstream.on("error", () => response.destroy());
  upstream.on("aborted", () => response.destroy());
  if (!rewrite) {
    upstream.pipe(response);
    return;
  }
  const rewriter = endpointRewriter(server);
  rewriter.on("error", () => response.destroy());
  upstream.pipe(rewriter).pipe(response);
}

async function handle(request: http.IncomingMessage, response: http.ServerResponse, host: McpProxyHost): Promise<void> {
  // 网页请求都带 Origin，工具里的 MCP 客户端不带。
  if (request.headers.origin !== undefined) return reply(response, 403, { error: "不接受网页请求" });
  if (!sameSecret(request.headers.authorization ?? "", `Bearer ${host.key()}`)) return reply(response, 403, { error: "本地密钥无效" });

  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const route = ROUTE.exec(url.pathname);
  const server = route && host.servers().find((item) => item.name === route[1] && item.state === "enabled" && isProxied(item));
  if (!server) return reply(response, 404, { error: "没有这个 MCP 服务" });

  const method = request.method ?? "GET";
  let target = new URL(server.url);
  if (route[2]) {
    if (server.transport !== "sse" || method !== "POST") return reply(response, 404, { error: "没有这个地址" });
    const to = url.searchParams.get("to");
    const next = to ? new URL(to, server.url) : undefined;
    if (!next || next.origin !== target.origin) return reply(response, 403, { error: "消息地址不属于这个服务" });
    target = next;
  } else if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    return reply(response, 405, { error: "不支持的请求方法" });
  }

  const body = await readBody(request);
  if (!body) return reply(response, 413, { error: "请求过大" });
  const abort = new AbortController();
  response.once("close", () => abort.abort());

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (forwardable(name) && typeof value === "string") headers[name] = value;
  }
  const needsLogin = `MCP 服务 ${server.name} 还没有登录，请用户在 Cagemate 设置的“MCP 服务”页点“登录”`;

  try {
    let token = "";
    if (server.auth === "oauth") {
      token = await host.oauth.accessToken(server);
      if (!token) return fail(request, response, server, body, needsLogin);
      headers.authorization = `Bearer ${token}`;
    } else Object.assign(headers, headersOf(server));

    let upstream = await send(host.dialer, target, method, headers, body, abort.signal);
    if (upstream.statusCode === 401 && server.auth === "oauth") {
      upstream.resume();
      token = await host.oauth.refresh(server, token);
      if (!token) return fail(request, response, server, body, needsLogin);
      headers.authorization = `Bearer ${token}`;
      upstream = await send(host.dialer, target, method, headers, body, abort.signal);
    }
    const status = upstream.statusCode ?? 502;
    if (status === 401 || (status >= 300 && status < 400)) {
      upstream.resume();
      const reason =
        status !== 401 ? "服务返回重定向，Cagemate 不跟随" : server.auth === "oauth" ? needsLogin : "服务拒绝认证，请检查 Cagemate 里保存的密钥";
      return fail(request, response, server, body, reason);
    }
    relay(upstream, response, server, method);
  } catch (err) {
    if (abort.signal.aborted) return;
    const reason = host.unavailable() || (err as Error).message;
    host.log(`MCP ${server.name} 请求失败：${reason}`);
    if (response.headersSent) response.destroy();
    else fail(request, response, server, body, reason);
  }
}

/** 在 unix socket 上监听；vfkit 把虚拟机的 vsock 连接转发到这里。 */
export function listenMcpProxy(socketPath: string, host: McpProxyHost): Promise<http.Server> {
  fs.rmSync(socketPath, { force: true });
  const server = http.createServer((request, response) => {
    void handle(request, response, host).catch((err: Error) => {
      host.log(`MCP 代理出错：${err.message}`);
      response.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600);
      resolve(server);
    });
  });
}
