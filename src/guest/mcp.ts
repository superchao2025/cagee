// 把宿主统一管理的 MCP 服务写进虚拟机里四种工具各自的配置。不得引用 src/core。
// 只改 cagee 写进去的条目（记在 ~/.cage/mcp-managed.json），用户自己加的保持原样；同名时以 cagee 为准。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { root, withLock } from "./common";

export type McpTransport = "stdio" | "http" | "sse";
export type McpTarget = "claude" | "codex" | "cursor" | "grok";

/** 宿主下发的一条服务：认证信息已经换成请求头。 */
export interface McpEntry {
  name: string;
  transport: McpTransport;
  url: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  headers: Record<string, string>;
  targets: McpTarget[];
}

export interface McpPayload {
  servers: McpEntry[];
}

export const MCP_PAYLOAD = "/etc/cagee/mcp.json";

type Managed = Record<McpTarget, string[]>;

const readText = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

/** 写临时文件再改名；内容没变就不动，免得打断正在读它的工具。 */
function writeText(file: string, text: string): void {
  if (fs.existsSync(file) && readText(file) === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readPayload(file = MCP_PAYLOAD): McpPayload | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as McpPayload;
    return Array.isArray(data.servers) ? data : undefined;
  } catch {
    return undefined;
  }
}

const hasKeys = (value: Record<string, string>) => Object.keys(value).length > 0;

export function claudeEntry(server: McpEntry): Record<string, unknown> {
  if (server.transport === "stdio") {
    return { type: "stdio", command: server.command, args: server.args, env: server.env };
  }
  return { type: server.transport, url: server.url, ...(hasKeys(server.headers) ? { headers: server.headers } : {}) };
}

export function cursorEntry(server: McpEntry): Record<string, unknown> {
  if (server.transport === "stdio") {
    return { command: server.command, args: server.args, ...(hasKeys(server.env) ? { env: server.env } : {}) };
  }
  return { url: server.url, ...(hasKeys(server.headers) ? { headers: server.headers } : {}) };
}

/**
 * 合并一份带 mcpServers 的 JSON。文件存在但解析不了时返回 undefined，不去覆盖它。
 */
export function mergeJsonServers(
  text: string,
  entries: Record<string, unknown>,
  managed: readonly string[],
): string | undefined {
  let data: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  }
  const current = data.mcpServers && typeof data.mcpServers === "object" ? (data.mcpServers as Record<string, unknown>) : {};
  const next: Record<string, unknown> = { ...current };
  for (const name of managed) delete next[name];
  Object.assign(next, entries);
  if (JSON.stringify(next) === JSON.stringify(current)) return text;
  data.mcpServers = next;
  return `${JSON.stringify(data, null, 2)}\n`;
}

/** 解析表头里的点分键，支持带引号的写法。 */
function keyPath(source: string): string[] {
  const keys: string[] = [];
  const pattern = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (!match) return [];
    keys.push(match[1] ?? match[2] ?? match[3] ?? "");
    if (!match[4]) break;
  }
  return keys;
}

interface TomlLine {
  text: string;
  /** 这一行是表头时给出它的键路径。 */
  table?: string[];
  /** 这一行从语句开头开始（不在多行字符串或多行数组里面）。 */
  top: boolean;
}

/** 按行切开 TOML，跟踪字符串和括号层级，避免把多行数组里的 `[` 当成表头。 */
function tomlLines(source: string): TomlLine[] {
  let quote = "";
  let depth = 0;
  return source.split("\n").map((text) => {
    const top = !quote && depth === 0;
    let table: string[] | undefined;
    const header = top ? /^\s*\[\[?(.*?)\]\]?\s*(?:#.*)?$/.exec(text) : null;
    if (header) table = keyPath(header[1]!.trim());
    else {
      for (let i = 0; i < text.length; i++) {
        const char = text[i]!;
        if (quote) {
          if (char === "\\" && quote.startsWith('"')) i++;
          else if (text.startsWith(quote, i)) {
            i += quote.length - 1;
            quote = "";
          }
        } else if (char === "#") break;
        else if (char === '"' || char === "'") {
          quote = text.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
          i += quote.length - 1;
        } else if (char === "[" || char === "{") depth++;
        else if (char === "]" || char === "}") depth--;
      }
      // 单行字符串不会跨行。
      if (quote.length === 1) quote = "";
    }
    return { text, table, top };
  });
}

const tomlString = (value: string) => JSON.stringify(value).replace(/\u007f/g, "\\u007f");
const tomlTable = (value: Record<string, string>) =>
  `{ ${Object.entries(value).map(([key, item]) => `${tomlString(key)} = ${tomlString(item)}`).join(", ")} }`;

export function tomlServer(server: McpEntry, tool: "codex" | "grok", enabled = true): string {
  const lines = [`[mcp_servers.${server.name}]`];
  if (server.transport === "stdio") {
    lines.push(`command = ${tomlString(server.command)}`);
    lines.push(`args = [${server.args.map(tomlString).join(", ")}]`);
    if (hasKeys(server.env)) lines.push(`env = ${tomlTable(server.env)}`);
  } else {
    if (tool === "grok" && server.transport === "sse") lines.push('type = "sse"');
    lines.push(`url = ${tomlString(server.url)}`);
    if (hasKeys(server.headers)) lines.push(`${tool === "codex" ? "http_headers" : "headers"} = ${tomlTable(server.headers)}`);
  }
  if (!enabled) lines.push("enabled = false");
  return lines.join("\n");
}

/**
 * 去掉 managed 里各服务原有的表，再把新的表接在文件末尾。
 * 用户用点号键或内联表写过的同名服务没法安全改写，跳过它以免把文件写坏。
 */
export function mergeTomlServers(text: string, blocks: Record<string, string>, managed: readonly string[]): string {
  const remove = new Set([...managed, ...Object.keys(blocks)]);
  const skip = new Set<string>();
  const kept: TomlLine[] = [];
  let table: string[] = [];
  let dropping = false;
  let trailing: TomlLine[] = [];
  for (const line of tomlLines(text)) {
    if (line.table) {
      table = line.table;
      const drop = table[0] === "mcp_servers" && remove.has(table[1] ?? "");
      // 紧挨着下一个表头的注释和空行属于下一个表。
      if (dropping && !drop) kept.push(...trailing);
      trailing = [];
      dropping = drop;
    } else if (!dropping && line.top) {
      const inline = /^\s*([^=#[]+?)\s*=/.exec(line.text);
      if (inline) {
        const keys = [...table, ...keyPath(inline[1]!)];
        if (keys[0] === "mcp_servers" && keys[1]) skip.add(keys[1]);
      }
    }
    if (!dropping) kept.push(line);
    else if (!line.table && line.top && /^\s*(#.*)?$/.test(line.text)) trailing.push(line);
    else trailing = [];
  }
  const body = kept.map((line) => line.text).join("\n").trimEnd();
  const added = Object.entries(blocks)
    .filter(([name]) => !skip.has(name))
    .map(([, block]) => block);
  const next = [body, ...added].filter(Boolean).join("\n\n");
  const result = next ? `${next}\n` : "";
  return result.trimEnd() === text.trimEnd() ? text : result;
}

function accountsOf(home: string, agent: string): string[] {
  const dir = path.join(home, "accounts", agent);
  try {
    return fs.readdirSync(dir).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

export interface SyncPaths {
  /** ~/.cage */
  cage: string;
  /** Cursor 的用户级配置文件。 */
  cursorFile: string;
}

const defaultPaths = (): SyncPaths => ({ cage: root(), cursorFile: path.join(os.homedir(), ".cursor", "mcp.json") });

/** 按下发的列表改写各工具配置。返回没能写入的文件。 */
export function syncMcp(payload: McpPayload, paths: SyncPaths = defaultPaths()): string[] {
  const state = path.join(paths.cage, "mcp-managed.json");
  return withLock(state, () => {
    let previous: Partial<Managed> = {};
    try {
      previous = JSON.parse(readText(state) || "{}") as Partial<Managed>;
    } catch {
      previous = {};
    }
    const failed: string[] = [];
    const next: Managed = { claude: [], codex: [], cursor: [], grok: [] };
    const targeted = (target: McpTarget) => payload.servers.filter((server) => server.targets.includes(target));
    const names = (servers: McpEntry[]) => servers.map((server) => server.name);

    const json = (target: McpTarget, files: string[], servers: McpEntry[], entry: (server: McpEntry) => unknown) => {
      const managed = previous[target] ?? [];
      const entries = Object.fromEntries(servers.map((server) => [server.name, entry(server)]));
      let broken = false;
      for (const file of files) {
        withLock(file, () => {
          const current = readText(file);
          const merged = mergeJsonServers(current, entries, managed);
          if (merged === undefined) {
            broken = true;
            failed.push(file);
          } else if (merged !== current) writeText(file, merged);
        });
      }
      next[target] = broken ? [...new Set([...managed, ...names(servers)])] : names(servers);
    };

    const toml = (file: string, blocks: Record<string, string>, managed: string[]) => {
      withLock(file, () => {
        const current = readText(file);
        const merged = mergeTomlServers(current, blocks, managed);
        if (merged !== current) writeText(file, merged);
      });
    };

    json(
      "claude",
      accountsOf(paths.cage, "claude").map((dir) => path.join(dir, "config", ".claude.json")),
      targeted("claude"),
      claudeEntry,
    );
    json("cursor", [paths.cursorFile], targeted("cursor"), cursorEntry);

    // Codex 不支持 SSE。
    const codex = targeted("codex").filter((server) => server.transport !== "sse");
    toml(
      path.join(paths.cage, "shared", "codex", "config.toml"),
      Object.fromEntries(codex.map((server) => [server.name, tomlServer(server, "codex")])),
      previous.codex ?? [],
    );
    next.codex = names(codex);

    // Grok 也会读 Cursor 的 mcp.json：只给 Cursor 的服务要在 Grok 里显式停用。
    const grok = payload.servers.filter((server) => server.targets.includes("grok") || server.targets.includes("cursor"));
    const blocks = Object.fromEntries(
      grok.map((server) => [server.name, tomlServer(server, "grok", server.targets.includes("grok"))]),
    );
    // Cursor 会话和 Grok 会话共用账号目录，只有用过 Grok 的账号才有这个子目录。
    for (const account of accountsOf(paths.cage, "cursor")) {
      const home = path.join(account, "grok");
      if (fs.existsSync(home)) toml(path.join(home, "config.toml"), blocks, previous.grok ?? []);
    }
    next.grok = names(grok);

    writeText(state, `${JSON.stringify(next, null, 2)}\n`);
    return failed;
  });
}

/**
 * 需要在 Cursor 里启用的服务。项目及上级目录的 .cursor/mcp.json 里有同名定义时跳过，
 * 避免替仓库自带的服务点了同意。
 */
export function cursorApprovals(payload: McpPayload, cwd: string): string[] {
  const repo = new Set<string>();
  for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    // 主目录下的 .cursor/mcp.json 就是 cagee 写的用户级配置。
    if (dir === os.homedir()) continue;
    try {
      const data = JSON.parse(readText(path.join(dir, ".cursor", "mcp.json")) || "{}") as { mcpServers?: object };
      for (const name of Object.keys(data.mcpServers ?? {})) repo.add(name);
    } catch {
      // 读不懂的项目配置 Cursor 自己也用不了。
    }
  }
  return payload.servers.filter((server) => server.targets.includes("cursor") && !repo.has(server.name)).map((server) => server.name);
}

/** Cursor 默认不启用用户没确认过的服务；只对 cagee 管理的这些执行启用。 */
export function enableCursorServers(binary: string, env: NodeJS.ProcessEnv, only = ""): void {
  const payload = readPayload();
  if (!payload) return;
  for (const name of cursorApprovals(payload, process.cwd())) {
    if (only && name !== only) continue;
    try {
      execFileSync(binary, ["mcp", "enable", name], { env, stdio: "ignore", timeout: 10_000 });
    } catch {
      // 启用失败不拦会话，可在会话里用 /mcp 处理。
    }
  }
}

/** 读宿主下发的列表并同步；还没下发过就什么也不做。 */
export function syncFromPayload(): string[] {
  const payload = readPayload();
  return payload ? syncMcp(payload) : [];
}

if (require.main === module) {
  const failed = syncFromPayload();
  if (failed.length) {
    process.stderr.write(`[cage] 这些配置文件解析不了，MCP 服务没有写入：${failed.join("、")}\n`);
    process.exitCode = 1;
  }
}
