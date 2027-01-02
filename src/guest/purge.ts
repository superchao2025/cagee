// 彻底删除回收站会话在虚拟机里的对话文件。不得引用 src/core。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { root, type Agent } from "./common";
import { grokLegacyStore, grokStore, findGrokCliBinary, hasGrokSession } from "./cursorCli";

/** 会话 ID：字母数字开头，避免路径穿越。 */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;

export interface PurgeTarget {
  id: string;
  agent: Agent;
  cli?: "cursor" | "grok";
  nativeId?: string;
  chainId?: string;
  lastRunId?: string;
  accountId?: string;
}

export interface PurgeKeep {
  id: string;
  agent: Agent;
  nativeId?: string;
  chainId?: string;
}

export interface PurgeRequest {
  sessions: PurgeTarget[];
  keep: PurgeKeep[];
}

export interface PurgeItemResult {
  id: string;
  ok: boolean;
  warning?: string;
  error?: string;
}

export interface PurgeResult {
  results: PurgeItemResult[];
}

export interface PurgeOptions {
  home?: string;
  cageRoot?: string;
  runCli?: (file: string, args: string[], env: NodeJS.ProcessEnv) => void;
}

const RUN_ID = /^[0-9a-f-]{36}$/;

export function validSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function removePath(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

function removeExact(dir: string, name: string): void {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) return;
  removePath(path.join(dir, name));
}

/** 只删文件名与 ID 完全相同，或以 ID 加分隔符开头的项。 */
function removePrefixed(dir: string, id: string): void {
  for (const name of listDir(dir)) {
    if (name === id || name.startsWith(`${id}.`) || name.startsWith(`${id}-`)) removeExact(dir, name);
  }
}

function walkNamed(dir: string, id: string, depth: number): void {
  if (depth < 0) return;
  for (const name of listDir(dir)) {
    const full = path.join(dir, name);
    if (name === id || name === `${id}.jsonl` || name === `${id}.json` || name === `${id}.md`) {
      removePath(full);
      continue;
    }
    try {
      if (fs.statSync(full).isDirectory()) walkNamed(full, id, depth - 1);
    } catch {
      // 目录在遍历时被删掉。
    }
  }
}

function filterJsonl(file: string, drop: (row: Record<string, unknown>) => boolean): void {
  if (!fs.existsSync(file)) return;
  const kept: string[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      if (drop(JSON.parse(line) as Record<string, unknown>)) continue;
    } catch {
      // 无法解析的行保留。
    }
    kept.push(line);
  }
  fs.writeFileSync(file, kept.length ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
}

function defaultRunCli(file: string, args: string[], env: NodeJS.ProcessEnv): void {
  execFileSync(file, args, { env, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
}

function cliEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: `${path.join(home, ".local/bin")}:/usr/local/bin:/usr/bin:/bin`,
    ...extra,
  };
}

function keptIds(keep: PurgeKeep[]): Set<string> {
  const ids = new Set<string>();
  for (const item of keep) {
    ids.add(item.id);
    if (item.nativeId) ids.add(item.nativeId);
  }
  return ids;
}

function keptChains(keep: PurgeKeep[]): Set<string> {
  return new Set(keep.map((item) => item.chainId || item.id));
}

function purgeClaude(id: string, home: string, cage: string): void {
  const shared = path.join(cage, "shared", "claude");
  for (const project of listDir(path.join(shared, "projects"))) {
    const dir = path.join(shared, "projects", project);
    removeExact(dir, `${id}.jsonl`);
    removeExact(dir, id);
  }
  removeExact(path.join(shared, "file-history"), id);
  removePrefixed(path.join(shared, "todos"), id);
  removeExact(path.join(home, ".claude", "sessions"), id);
  for (const account of listDir(path.join(cage, "accounts", "claude"))) {
    filterJsonl(path.join(cage, "accounts", "claude", account, "config", "history.jsonl"), (row) => row.sessionId === id);
  }
}

function cursorSubagents(home: string, id: string): string[] {
  const ids = new Set<string>();
  const projects = path.join(home, ".cursor", "projects");
  for (const project of listDir(projects)) {
    const dir = path.join(projects, project, "agent-transcripts", id, "subagents");
    for (const name of listDir(dir)) {
      if (name.endsWith(".jsonl")) {
        const sub = name.slice(0, -".jsonl".length);
        if (validSessionId(sub)) ids.add(sub);
      }
    }
  }
  return [...ids];
}

function purgeCursorChat(id: string, home: string, cage: string): void {
  const chats = path.join(cage, "shared", "cursor", "chats");
  for (const bucket of listDir(chats)) removeExact(path.join(chats, bucket), id);
  const projects = path.join(home, ".cursor", "projects");
  for (const project of listDir(projects)) {
    removeExact(path.join(projects, project, "agent-transcripts"), id);
  }
  // 对话页经 ACP 建的会话另存一处。
  removeExact(path.join(home, ".cursor", "acp-sessions"), id);
  for (const account of listDir(path.join(cage, "accounts", "cursor"))) {
    removeExact(path.join(cage, "accounts", "cursor", account, "config", "acp-sessions"), id);
  }
}

function purgeCursor(id: string, home: string, cage: string, reserved: Set<string>): void {
  const extras = cursorSubagents(home, id).filter((sub) => !reserved.has(sub));
  purgeCursorChat(id, home, cage);
  for (const sub of extras) purgeCursorChat(sub, home, cage);
}

function purgeGrok(target: PurgeTarget, home: string, cage: string, runCli: PurgeOptions["runCli"]): string | undefined {
  const grokHome = target.accountId ? path.join(cage, "accounts", "cursor", target.accountId, "grok") : "";
  const binary = findGrokCliBinary(home, cliEnv(home));
  let warning: string | undefined;
  const shared = grokStore(cage);
  const saved = fs.existsSync(path.join(shared, "sessions", target.id)) || (!!grokHome && hasGrokSession({ GROK_HOME: grokHome }, target.id, ""));
  if (binary && grokHome && fs.existsSync(grokHome) && (target.cli === "grok" || saved)) {
    try {
      runCli!(binary, ["sessions", "delete", target.id], cliEnv(home, { GROK_HOME: grokHome }));
    } catch (err) {
      warning = `Grok 未能删除会话文件：${(err as Error).message.slice(0, 200)}`;
    }
  }
  walkNamed(grokLegacyStore(cage), target.id, 6);
  removeExact(path.join(shared, "sessions"), target.id);
  if (grokHome) {
    walkNamed(path.join(grokHome, "sessions"), target.id, 6);
    removeExact(path.join(grokHome, "agent-host", "sessions"), target.id);
  }
  return warning;
}

function purgeCodexFiles(nativeId: string, home: string, cage: string): void {
  const shared = path.join(cage, "shared", "codex");
  walkNamed(path.join(shared, "sessions"), nativeId, 8);
  walkNamed(path.join(shared, "archived_sessions"), nativeId, 4);
  for (const account of listDir(path.join(cage, "accounts", "codex"))) {
    filterJsonl(
      path.join(cage, "accounts", "codex", account, "config", "history.jsonl"),
      (row) => row.session_id === nativeId,
    );
  }
  void home;
}

function purgeCodex(target: PurgeTarget, home: string, cage: string, reserved: Set<string>, runCli: PurgeOptions["runCli"]): string | undefined {
  const nativeId = target.nativeId ?? "";
  if (!nativeId || !validSessionId(nativeId)) {
    return "缺少 Codex 对话 ID，只删除了记录，虚拟机里的对话可能还在";
  }
  if (reserved.has(nativeId)) return undefined;
  const config = target.accountId ? path.join(cage, "accounts", "codex", target.accountId, "config") : path.join(cage, "shared", "codex");
  const env = cliEnv(home, {
    CODEX_HOME: fs.existsSync(config) ? config : path.join(cage, "shared", "codex"),
    CODEX_SQLITE_HOME: path.join(cage, "shared", "codex", "sqlite"),
  });
  try {
    runCli!("codex", ["delete", "--force", nativeId], env);
  } catch {
    purgeCodexFiles(nativeId, home, cage);
    return "Codex 未能通过官方命令删除，已按对话文件清理";
  }
  for (const account of listDir(path.join(cage, "accounts", "codex"))) {
    filterJsonl(
      path.join(cage, "accounts", "codex", account, "config", "history.jsonl"),
      (row) => row.session_id === nativeId,
    );
  }
  return undefined;
}

function purgeRuns(target: PurgeTarget, cage: string): void {
  const runs = path.join(cage, "runs");
  if (target.lastRunId && RUN_ID.test(target.lastRunId)) {
    removeExact(runs, `${target.lastRunId}.json`);
    removeExact(runs, `${target.lastRunId}.result.json`);
  }
  for (const name of listDir(runs)) {
    if (!name.endsWith(".json") || name.endsWith(".result.json")) continue;
    try {
      const state = JSON.parse(fs.readFileSync(path.join(runs, name), "utf8")) as { sessionId?: string };
      if (state.sessionId === target.id || (target.nativeId && state.sessionId === target.nativeId)) {
        removeExact(runs, name);
        removeExact(runs, name.replace(/\.json$/, ".result.json"));
      }
    } catch {
      // 损坏的运行状态跳过。
    }
  }
}

function purgeHandoff(target: PurgeTarget, cage: string, chains: Set<string>): void {
  const chain = target.chainId || target.id;
  if (!validSessionId(chain) || !validSessionId(target.id)) return;
  const dir = path.join(cage, "shared", "handoff");
  removeExact(dir, `${chain}.${target.id}.md`);
  if (!chains.has(chain)) removeExact(dir, `${chain}.md`);
}

function referenced(target: PurgeTarget, reserved: Set<string>): boolean {
  if (reserved.has(target.id)) return true;
  return !!(target.nativeId && reserved.has(target.nativeId));
}

export function purgeSessions(request: PurgeRequest, options: PurgeOptions = {}): PurgeResult {
  const home = options.home ?? os.homedir();
  const cage = options.cageRoot ?? root();
  const runCli = options.runCli ?? defaultRunCli;
  const reserved = keptIds(request.keep ?? []);
  const chains = keptChains(request.keep ?? []);
  const results: PurgeItemResult[] = [];

  for (const target of request.sessions ?? []) {
    if (!target?.id || !validSessionId(target.id)) {
      results.push({ id: String(target?.id ?? ""), ok: false, error: "会话 ID 无效" });
      continue;
    }
    if (target.chainId && !validSessionId(target.chainId)) {
      results.push({ id: target.id, ok: false, error: "接力链 ID 无效" });
      continue;
    }
    try {
      let warning: string | undefined;
      if (!referenced(target, reserved)) {
        if (target.agent === "claude") purgeClaude(target.id, home, cage);
        else if (target.agent === "cursor") {
          // 旧版 Cursor CLI 的会话被 Grok 续接后两边都有记录。
          warning = purgeGrok(target, home, cage, runCli);
          purgeCursor(target.id, home, cage, reserved);
        }
        else if (target.agent === "codex") warning = purgeCodex(target, home, cage, reserved, runCli);
        else {
          results.push({ id: target.id, ok: false, error: "工具类型无效" });
          continue;
        }
      }
      purgeRuns(target, cage);
      purgeHandoff(target, cage, chains);
      results.push(warning ? { id: target.id, ok: true, warning } : { id: target.id, ok: true });
    } catch (err) {
      results.push({ id: target.id, ok: false, error: (err as Error).message.slice(0, 300) });
    }
  }
  return { results };
}

function readRequest(): PurgeRequest {
  const raw = process.argv[2] ?? "";
  const text = raw ? Buffer.from(raw, "base64").toString("utf8") : fs.readFileSync(0, "utf8");
  return JSON.parse(text) as PurgeRequest;
}

const invoked = /(?:^|\/)purge\.js$/.test(process.argv[1] ?? "");
if (invoked) {
  try {
    process.stdout.write(`${JSON.stringify(purgeSessions(readRequest()))}\n`);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
}
