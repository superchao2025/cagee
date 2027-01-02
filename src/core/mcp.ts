// 统一管理的 MCP 服务：存储、校验、脱敏和下发给虚拟机的内容。
// 单独存一份文档，不放进 Config，免得密钥随 /status 或 cagemate status --json 带出去。
// 公网远程服务由宿主代理，虚拟机只拿到本机地址和本地密钥。
import { randomBytes } from "node:crypto";
import net from "node:net";
import type { McpPayload, McpTarget, McpTransport } from "../guest/mcp";
import { readDocument, transaction, writeDocument } from "./db";
import { isPublicIPv4, isPublicName } from "./gateway/policy";
import { MCP_VSOCK_PORT } from "./vm/vfkit";

export type { McpPayload, McpTarget, McpTransport } from "../guest/mcp";

export type McpAuth = "none" | "bearer" | "apikey" | "basic" | "oauth";
export type McpState = "enabled" | "disabled" | "pending";
export type McpSource = "user" | "agent";

export const mcpTransports: readonly McpTransport[] = ["stdio", "http", "sse"];
export const mcpAuths: readonly McpAuth[] = ["none", "bearer", "apikey", "basic", "oauth"];
export const mcpTargets: readonly McpTarget[] = ["claude", "codex", "grok"];

/** 以前单独的 cursor 现在就是 grok。 */
const normalizeTarget = (target: unknown): unknown => (target === "cursor" ? "grok" : target);

/** 用户或 agent 能填写的部分。 */
export interface McpInput {
  name: string;
  transport: McpTransport;
  url: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  auth: McpAuth;
  /** Bearer 令牌或 API Key。 */
  token: string;
  /** API Key 使用的请求头名称。 */
  header: string;
  username: string;
  password: string;
  targets: McpTarget[];
}

export interface McpServer extends McpInput {
  state: McpState;
  source: McpSource;
  /** agent 安装时所在的项目目录。 */
  project: string;
  /** agent 请求删除，等用户确认。 */
  removeRequested: boolean;
}

/** 给界面看的内容：密钥只说有没有填。 */
export interface McpView extends Omit<McpServer, "env" | "token" | "password"> {
  env: { name: string; set: boolean }[];
  hasToken: boolean;
  hasPassword: boolean;
  /** 经宿主代理连接。 */
  proxied: boolean;
  /** OAuth 服务是否已经登录。 */
  authorized: boolean;
}

export const MCP_DOCUMENT = "mcp";
const MCP_PROXY_DOCUMENT = "mcp-proxy";
export const MAX_PENDING = 20;

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
// Claude Code 保留给内置服务的名字。
const RESERVED = ["workspace", "claude-in-chrome", "computer-use"];
const CONTROL = /[\u0000-\u001f\u007f]/;

export function loadMcp(file?: string): McpServer[] {
  const servers = readDocument<{ servers?: McpServer[] }>(MCP_DOCUMENT, {}, file).servers ?? [];
  return servers.map((server) =>
    server.targets?.includes("cursor") ? { ...server, targets: [...new Set(server.targets.map(normalizeTarget))] as McpTarget[] } : server,
  );
}

/** 读-改-写放在一个事务里；change 返回原数组表示没有改动。 */
export function updateMcp(change: (servers: McpServer[]) => McpServer[], file?: string): boolean {
  return transaction(() => {
    const current = loadMcp(file);
    const next = change(current);
    if (next === current) return false;
    writeDocument(MCP_DOCUMENT, { servers: next }, file);
    return true;
  }, file);
}

const text = (value: unknown, label: string, max: number): string => {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${label}格式不对`);
  if (CONTROL.test(value)) throw new Error(`${label}不能包含换行等控制字符`);
  if (value.length > max) throw new Error(`${label}太长`);
  return value;
};

const choice = <T extends string>(value: unknown, list: readonly T[], label: string): T => {
  if (!list.includes(value as T)) throw new Error(`${label}只能是 ${list.join("、")}`);
  return value as T;
};

/** 把接口或命令行传来的内容整理成固定结构。 */
export function readMcpInput(raw: Record<string, unknown>): McpInput {
  const args = raw.args ?? [];
  if (!Array.isArray(args) || args.length > 50) throw new Error("命令参数最多 50 个");
  const env = raw.env ?? {};
  if (typeof env !== "object" || Array.isArray(env) || Object.keys(env as object).length > 50) throw new Error("环境变量最多 50 个");
  const targets = raw.targets ?? mcpTargets;
  if (!Array.isArray(targets)) throw new Error("适用工具格式不对");
  return {
    name: text(raw.name, "名称", 40).trim(),
    transport: choice(raw.transport, mcpTransports, "传输方式"),
    url: text(raw.url, "地址", 2000).trim(),
    command: text(raw.command, "命令", 500).trim(),
    args: args.map((item) => text(item, "命令参数", 2000)),
    env: Object.fromEntries(
      Object.entries(env as Record<string, unknown>).map(([key, value]) => {
        if (!ENV_NAME.test(key)) throw new Error(`环境变量名无效：${key.slice(0, 40)}`);
        return [key, text(value, `环境变量 ${key} `, 8000)];
      }),
    ),
    auth: choice(raw.auth ?? "none", mcpAuths, "认证方式"),
    token: text(raw.token, "密钥", 8000).trim(),
    header: text(raw.header, "请求头名称", 64).trim(),
    username: text(raw.username, "用户名", 200),
    password: text(raw.password, "密码", 1000),
    targets: [...new Set(targets.map((item) => choice(normalizeTarget(item), mcpTargets, "适用工具")))],
  };
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "[::1]" || (net.isIPv4(host) && host.startsWith("127."));
}

export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** 公网远程服务经宿主代理；本地命令和虚拟机内的服务仍由工具直接连。 */
export function isProxied(server: McpInput): boolean {
  if (server.transport === "stdio") return false;
  try {
    return !isLoopbackHost(new URL(server.url).hostname);
  } catch {
    return false;
  }
}

/** 虚拟机访问代理用的密钥，挡住虚拟机浏览器里的网页。首次使用时生成。 */
export function mcpProxyKey(): string {
  const saved = () => readDocument<{ key?: string }>(MCP_PROXY_DOCUMENT, {}).key;
  return (
    saved() ??
    transaction(() => {
      const existing = saved();
      if (existing) return existing;
      const key = randomBytes(32).toString("base64url");
      writeDocument(MCP_PROXY_DOCUMENT, { key });
      return key;
    })
  );
}

/** 回环地址指虚拟机里自己起的服务；其他内网地址会被检查网关拦下，直接拒绝。 */
function checkUrl(url: string, auth: McpAuth): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("地址无效，需要完整的 http(s) 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("地址只支持 http 和 https");
  if (parsed.username || parsed.password) throw new Error("账号密码请填在认证方式里，不要写进地址");
  const host = parsed.hostname;
  if (isLoopbackHost(host)) {
    if (auth === "oauth") throw new Error("OAuth 登录只支持公网远程服务");
    return;
  }
  if (net.isIPv4(host) ? !isPublicIPv4(host) : !isPublicName(host)) {
    throw new Error("检查网关不放行内网地址，只能用公网地址或虚拟机内的 127.0.0.1");
  }
  if (auth !== "none" && parsed.protocol !== "https:") throw new Error("带认证信息的公网地址必须使用 https");
}

/** 结构校验；密钥可以留空，启用时再要求补齐。 */
export function validateMcp(server: McpInput): void {
  if (!NAME.test(server.name)) throw new Error("名称需以字母开头，只能用字母、数字、- 和 _，最多 40 个字符");
  if (RESERVED.includes(server.name.toLowerCase())) throw new Error(`${server.name} 是工具保留的名称，请换一个`);
  if (!server.targets.length) throw new Error("至少选择一个适用工具");
  if (server.transport === "stdio") {
    if (!server.command) throw new Error("请填写启动命令");
    if (server.auth !== "none") throw new Error("本地命令的密钥请用环境变量传递");
    return;
  }
  checkUrl(server.url, server.auth);
  if (server.auth === "apikey" && !HEADER_NAME.test(server.header)) throw new Error("请填写有效的请求头名称，例如 X-API-Key");
}

/** 启用前还缺什么。 */
export function missingSecrets(server: McpInput): string[] {
  const missing: string[] = [];
  if (server.transport === "stdio") {
    for (const [key, value] of Object.entries(server.env)) if (!value) missing.push(`环境变量 ${key}`);
    return missing;
  }
  if (server.auth === "bearer" && !server.token) missing.push("Bearer 令牌");
  if (server.auth === "apikey" && !server.token) missing.push("API Key");
  if (server.auth === "basic") {
    if (!server.username) missing.push("用户名");
    if (!server.password) missing.push("密码");
  }
  return missing;
}

function requireSecrets(server: McpInput): void {
  const missing = missingSecrets(server);
  if (missing.length) throw new Error(`启用前请先填写：${missing.join("、")}`);
}

/** 去掉当前传输方式和认证方式用不上的字段。 */
function trimFields(input: McpInput): McpInput {
  const remote = input.transport !== "stdio";
  const auth = remote ? input.auth : "none";
  return {
    ...input,
    url: remote ? input.url : "",
    command: remote ? "" : input.command,
    args: remote ? [] : input.args,
    env: remote ? {} : input.env,
    auth: input.auth,
    token: auth === "bearer" || auth === "apikey" ? input.token : "",
    header: auth === "apikey" ? input.header : "",
    username: auth === "basic" ? input.username : "",
    password: auth === "basic" ? input.password : "",
  };
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function findMcp(servers: readonly McpServer[], name: string): McpServer {
  const found = servers.find((server) => server.name === name);
  if (!found) throw new Error(`没有名为 ${name} 的 MCP 服务`);
  return found;
}

/**
 * 页面里新增或修改。修改时留空的密钥表示不变。
 * 新增直接启用；修改保留原状态，待启用的仍需单独确认。
 */
export function saveServer(servers: McpServer[], input: McpInput, original = ""): McpServer[] {
  const old = original ? findMcp(servers, original) : undefined;
  if (servers.some((server) => server !== old && sameName(server.name, input.name))) throw new Error(`已经有名为 ${input.name} 的服务`);
  // 换了认证方式或站点就不沿用旧密钥，免得发到别的地方。
  const keep = old && old.auth === input.auth && originOf(old.url) === originOf(input.url);
  const merged = trimFields({
    ...input,
    token: input.token || (keep ? old.token : ""),
    password: input.password || (keep ? old.password : ""),
    env: Object.fromEntries(Object.entries(input.env).map(([key, value]) => [key, value || old?.env[key] || ""])),
  });
  validateMcp(merged);
  const server: McpServer = {
    ...merged,
    state: old?.state ?? "enabled",
    source: old?.source ?? "user",
    project: old?.project ?? "",
    removeRequested: old?.removeRequested ?? false,
  };
  if (server.state === "enabled") requireSecrets(server);
  return old ? servers.map((item) => (item === old ? server : item)) : [...servers, server];
}

export function setServerEnabled(servers: McpServer[], name: string, enabled: boolean): McpServer[] {
  const old = findMcp(servers, name);
  if (enabled) {
    validateMcp(old);
    requireSecrets(old);
  }
  return servers.map((item) => (item === old ? { ...old, state: enabled ? "enabled" : "disabled" } : item));
}

export function removeServer(servers: McpServer[], name: string): McpServer[] {
  const old = findMcp(servers, name);
  return servers.filter((item) => item !== old);
}

export function dismissRemove(servers: McpServer[], name: string): McpServer[] {
  const old = findMcp(servers, name);
  return servers.map((item) => (item === old ? { ...old, removeRequested: false } : item));
}

export function maskMcp(server: McpServer, authorized = false): McpView {
  const { env, token, password, ...rest } = server;
  return {
    ...rest,
    env: Object.entries(env).map(([name, value]) => ({ name, set: !!value })),
    hasToken: !!token,
    hasPassword: !!password,
    proxied: isProxied(server),
    authorized,
  };
}

/** 静态密钥对应的请求头；OAuth 的令牌由代理另外加。 */
export function headersOf(server: McpServer): Record<string, string> {
  if (server.auth === "bearer") return { Authorization: `Bearer ${server.token}` };
  if (server.auth === "apikey") return { [server.header]: server.token };
  if (server.auth === "basic") {
    return { Authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`, "utf8").toString("base64")}` };
  }
  return {};
}

export interface McpTool {
  name: string;
  description: string;
}

/** 把一条服务整理成下发格式，查看工具列表时也用它。代理的服务不带上游密钥。 */
export function mcpEntryOf(server: McpServer, proxyKey: string): McpPayload["servers"][number] {
  const proxied = isProxied(server);
  return {
    name: server.name,
    transport: server.transport,
    url: proxied ? `http://127.0.0.1:${MCP_VSOCK_PORT}/mcp/${server.name}` : server.url,
    command: server.command,
    args: server.args,
    env: server.env,
    headers: proxied ? { Authorization: `Bearer ${proxyKey}` } : headersOf(server),
    targets: server.targets,
  };
}

/** 只下发已启用的服务。 */
export function mcpPayload(servers: readonly McpServer[], proxyKey: string): McpPayload {
  return {
    servers: servers
      .filter((server) => server.state === "enabled")
      .map((server) => mcpEntryOf(server, proxyKey)),
  };
}

export const MCP_USAGE = `用法：
  cagemate-mcp list
  cagemate-mcp add <名称> --url <地址> [--transport http|sse] [--auth none|bearer|apikey|basic|oauth]
               [--token <值>] [--header <请求头名称>] [--username <名>] [--password <值>] [--target claude,codex,grok]
  cagemate-mcp add <名称> [--env KEY=值]... [--target ...] -- <命令> [参数...]
  cagemate-mcp update <名称> [--url <地址>] [--transport http|sse|stdio] [--auth ...] [--token <值>] [--header <名>]
               [--username <名>] [--password <值>] [--target ...] [--env KEY=值]... [-- <命令> [参数...]]
  cagemate-mcp remove <名称>
添加的服务处于“待启用”状态，需要用户在 Cagemate 设置的“MCP 服务”页启用；密钥可以留空，让用户在页面里填。
OAuth 服务由用户在同一页点“登录”，不要在工具里自行授权。
修改和删除立即生效。修改时未写出的字段和留空的密钥保持原值；地址换到别的站点时，原密钥清除，服务回到“待启用”。`;

const stateText: Record<McpState, string> = { enabled: "已启用", disabled: "已停用", pending: "待启用" };

/** list 的输出：不带请求头、环境变量值、命令参数和地址里的查询串。 */
function describe(server: McpServer): string {
  let target = server.command;
  if (server.transport !== "stdio") {
    try {
      const url = new URL(server.url);
      target = `${url.origin}${url.pathname}`;
    } catch {
      target = "";
    }
  }
  return `${server.name}\t${stateText[server.state]}\t${server.transport}\t${target}\t${server.targets.join(",")}`;
}

interface CliParts {
  name: string;
  values: Record<string, string>;
  env: Record<string, string>;
  tail: string[];
  hasTail: boolean;
}

function parseCli(args: string[]): CliParts {
  const split = args.indexOf("--");
  const head = split < 0 ? args : args.slice(0, split);
  const tail = split < 0 ? [] : args.slice(split + 1);
  const [name = "", ...rest] = head;
  if (!name || name.startsWith("-")) throw new Error(MCP_USAGE);
  const values: Record<string, string> = {};
  const env: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const match = /^--(url|transport|auth|token|header|username|password|target|env)(?:=(.*))?$/s.exec(rest[i]!);
    if (!match) throw new Error(`不认识的参数。\n${MCP_USAGE}`);
    const [, key, inline] = match;
    const value = inline ?? rest[++i];
    if (value === undefined) throw new Error(`--${key} 缺少取值`);
    if (key === "env") {
      const at = value.indexOf("=");
      env[at < 0 ? value : value.slice(0, at)] = at < 0 ? "" : value.slice(at + 1);
    } else values[key!] = value;
  }
  return { name, values, env, tail, hasTail: split >= 0 };
}

function authOf(values: Record<string, string>, fallback: McpAuth): { auth: McpAuth; token: string; header: string } {
  let { header = "", token = "", auth = "" } = values;
  const colon = header.indexOf(":");
  if (colon >= 0) {
    token ||= header.slice(colon + 1).trim();
    header = header.slice(0, colon).trim();
  }
  if (!auth) auth = header ? "apikey" : token ? "bearer" : values.username ? "basic" : fallback;
  return { auth: choice(auth, mcpAuths, "认证方式"), token, header };
}

function parseAdd(args: string[]): McpInput {
  const { name, values, env, tail } = parseCli(args);
  if (!!values.url === tail.length > 0) throw new Error("远程服务用 --url，本地命令写在 -- 后面，二者只能选一个");
  const { auth, token, header } = authOf(values, "none");
  return readMcpInput({
    name,
    transport: values.transport ?? (tail.length ? "stdio" : "http"),
    url: values.url,
    command: tail[0],
    args: tail.slice(1),
    env,
    auth,
    token,
    header,
    username: values.username,
    password: values.password,
    targets: values.target ? values.target.split(",").map((item) => item.trim()) : undefined,
  });
}

function parseUpdate(old: McpServer, args: string[]): McpInput {
  const { name, values, env, tail, hasTail } = parseCli(args);
  if (name !== old.name) throw new Error(`没有名为 ${name} 的 MCP 服务`);
  if (values.url && hasTail) throw new Error("远程服务用 --url，本地命令写在 -- 后面，二者只能选一个");
  if (hasTail && !tail.length) throw new Error("请在 -- 后面写上启动命令");
  if (!values.url && !hasTail && !Object.keys(values).length && !Object.keys(env).length) {
    throw new Error("请指定要修改的内容");
  }
  const transport = values.transport ?? (hasTail ? "stdio" : values.url ? (old.transport === "stdio" ? "http" : old.transport) : old.transport);
  const inferred = authOf(values, old.auth);
  const auth = values.auth ? inferred.auth : values.header ? "apikey" : old.auth;
  return readMcpInput({
    name: old.name,
    transport,
    url: values.url ?? old.url,
    command: hasTail ? tail[0] : old.command,
    args: hasTail ? tail.slice(1) : old.args,
    env: Object.keys(env).length ? { ...old.env, ...env } : old.env,
    auth,
    token: values.token !== undefined || values.header?.includes(":") ? inferred.token : "",
    header: values.header !== undefined ? inferred.header : old.header,
    username: values.username ?? old.username,
    password: values.password !== undefined ? values.password : "",
    targets: values.target ? values.target.split(",").map((item) => item.trim()) : old.targets,
  });
}

export interface AgentResult {
  servers: McpServer[];
  output: string;
  /** 写进日志的内容，只有子命令和服务名。 */
  log: string;
}

/**
 * agent 在虚拟机里执行的 cagemate-mcp。可以新增待启用条目、修改已有服务并直接删除，
 * 不能自行启用，也不能读到密钥。
 */
export function agentCommand(servers: McpServer[], args: string[], project: string): AgentResult {
  const [command = "", ...rest] = args;
  if (command === "list") {
    const lines = servers.map(describe);
    return { servers, output: lines.length ? lines.join("\n") : "还没有 MCP 服务", log: "list" };
  }
  if (command === "add") {
    const input = trimFields(parseAdd(rest));
    validateMcp(input);
    if (servers.some((server) => sameName(server.name, input.name))) {
      throw new Error(`已经有名为 ${input.name} 的服务，请用 cagemate-mcp update 修改`);
    }
    if (servers.filter((server) => server.state === "pending").length >= MAX_PENDING) {
      throw new Error(`待启用的服务已达 ${MAX_PENDING} 个，请用户先处理`);
    }
    const server: McpServer = { ...input, state: "pending", source: "agent", project, removeRequested: false };
    const missing = missingSecrets(server);
    const login = server.auth === "oauth" ? "；启用后请用户在同一页点“登录”" : "";
    const hint = missing.length ? `；还需填写：${missing.join("、")}` : login;
    return {
      servers: [...servers, server],
      output: `已记录 ${server.name}，当前为待启用。请用户在 Cagemate 设置的“MCP 服务”页启用${hint}。启用后新开的会话即可使用。`,
      log: `add ${server.name}`,
    };
  }
  if (command === "update") {
    const name = rest[0] ?? "";
    const old = findMcp(servers, name);
    const draft = parseUpdate(old, rest);
    // 带认证的服务换了站点，要用户重新确认，免得密钥或登录被引到别处。
    const moved = old.auth !== "none" && originOf(draft.url) !== originOf(old.url);
    const base = moved ? servers.map((item) => (item === old ? { ...old, state: "pending" as const } : item)) : servers;
    const next = saveServer(base, draft, old.name);
    const server = findMcp(next, old.name);
    const missing = missingSecrets(server);
    const hint = missing.length ? `；还需填写：${missing.join("、")}` : "";
    const effect = server.state === "enabled" ? "新开或重新接入的会话即可使用。" : `当前为${stateText[server.state]}${hint}。`;
    const cleared = moved ? "地址换了站点，原来的密钥和登录已清除，需要用户重新确认。" : "";
    return {
      servers: next,
      output: `已更新 ${server.name}。${cleared}${effect}`,
      log: `update ${server.name}`,
    };
  }
  if (command === "remove" && rest.length === 1) {
    const old = findMcp(servers, rest[0]!);
    return {
      servers: removeServer(servers, old.name),
      output: `已删除 ${old.name}。新开或重新接入的会话不再使用它。`,
      log: `remove ${old.name}`,
    };
  }
  throw new Error(MCP_USAGE);
}

/** 设置页用 Agent 方式添加时，用户粘贴的说明上限。 */
export const MCP_INSTALL_MAX = 8000;
export const MCP_INSTALL_TITLE = "添加 MCP 服务";

/** 说明会进命令行参数：去掉回车，不能带其他控制字符。 */
export function mcpInstallError(text: string): string {
  const value = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!value) return "请填写安装说明";
  if (value.length > MCP_INSTALL_MAX) return `说明最多 ${MCP_INSTALL_MAX} 个字符`;
  return /[\u0000-\u0008\u000b-\u001f\u007f]/.test(value) ? "说明不能包含控制字符" : "";
}

/** 发给内置 Agent 的安装指令。用户原文放在最后，按说明用 cagemate-mcp 添加。 */
export function mcpInstallPrompt(text: string): string {
  const value = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  return [
    "用户要添加 MCP 服务。请只根据下面的说明安装，不要做其他事情。",
    "",
    "规则：",
    "- 必须用 cagemate-mcp add 安装，不要改各工具自己的配置文件。",
    "- 可以先执行 cagemate-mcp list 查看已有服务。",
    "- 远程服务：cagemate-mcp add <名称> --url <地址> [--transport http|sse] [--auth none|bearer|apikey|basic|oauth]",
    "- 本地命令：cagemate-mcp add <名称> [--env 变量名]... -- <命令> [参数...]",
    "- 说明里写了密钥可以填进命令；没写就留空，让用户稍后在页面里填。",
    "- 添加后处于“待启用”，请告诉用户到 Cagemate 设置的“MCP 服务”页启用。",
    "- 说明不清楚或无法安装时，说明原因，不要猜测危险命令。",
    "",
    "用户提供的说明：",
    "---",
    value,
    "---",
  ].join("\n");
}
