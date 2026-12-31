// 列出某个账号可用的模型：models.js <claude|cursor|codex> <账号ID>。
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { prepareEnv, type Agent } from "./common";
import { prepareCursorEnv, resolveCursorLaunch } from "./cursorCli";

const execFileAsync = promisify(execFile);
const LIST_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 8 * 1024 * 1024;

export interface ModelOption {
  id: string;
  name: string;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;

const option = (id: string, name: string): ModelOption | undefined => {
  const value = id.trim();
  if (!MODEL_ID.test(value) || value === "default") return undefined;
  return { id: value, name: (name || value).trim() || value };
};

/** Cursor / Grok：`id - 显示名`，可带 (default) / (current)。 */
export function parseCursorModels(text: string): ModelOption[] {
  const models: ModelOption[] = [];
  const seen = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\u200b/g, "").trim();
    const match = /^(\S+)\s+-\s+(.+)$/.exec(line);
    if (!match) continue;
    const item = option(match[1]!, match[2]!.replace(/\s+\((?:default|current)\)\s*$/i, ""));
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    models.push(item);
  }
  return models;
}

/** Claude stream-json initialize 返回的 models[]。 */
export function parseClaudeModels(payload: unknown): ModelOption[] {
  const models = (payload as { models?: { value?: string; displayName?: string }[] } | null)?.models;
  if (!Array.isArray(models)) return [];
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const item of models) {
    const next = option(String(item?.value ?? ""), String(item?.displayName ?? ""));
    if (!next || seen.has(next.id)) continue;
    seen.add(next.id);
    out.push(next);
  }
  return out;
}

/** Codex `debug models`：只列出 visibility 为 list 的项。 */
export function parseCodexModels(payload: unknown): ModelOption[] {
  const models = (payload as { models?: { slug?: string; display_name?: string; visibility?: string }[] } | null)?.models;
  if (!Array.isArray(models)) return [];
  const listed = models.filter((item) => item?.visibility === "list");
  const source = listed.length ? listed : models.filter((item) => item?.visibility !== "hide");
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    const next = option(String(item?.slug ?? ""), String(item?.display_name ?? ""));
    if (!next || seen.has(next.id)) continue;
    seen.add(next.id);
    out.push(next);
  }
  return out;
}

async function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync(file, args, { env, timeout: LIST_TIMEOUT_MS, maxBuffer: MAX_BUFFER });
    return stdout ?? "";
  } catch (err) {
    const failed = err as { stderr?: string; message?: string };
    throw new Error((failed.stderr || failed.message || "列出模型失败").trim().slice(0, 300));
  }
}

function listClaude(env: NodeJS.ProcessEnv): Promise<ModelOption[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "claude",
      ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error, models?: ModelOption[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!child.killed) child.kill("SIGTERM");
      if (error) reject(error);
      else resolve(models ?? []);
    };
    const timer = setTimeout(() => finish(new Error("列出 Claude 模型超时")), LIST_TIMEOUT_MS);
    const take = () => {
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line) as { type?: string; response?: { response?: unknown; models?: unknown } };
          if (message.type !== "control_response") continue;
          const models = parseClaudeModels(message.response?.response ?? message.response);
          if (models.length) finish(undefined, models);
          else finish(new Error("Claude CLI 没有返回可用模型"));
          return;
        } catch {
          // 半行 JSON，等后续输出。
        }
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      take();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    child.once("error", (err) => finish(err));
    child.once("close", (code) => {
      take();
      if (!settled) finish(new Error((stderr || `Claude CLI 退出码 ${code ?? 1}`).trim().slice(0, 300)));
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "initialize" } })}\n`);
    child.stdin.end();
  });
}

async function listCursor(env: NodeJS.ProcessEnv, account: string): Promise<ModelOption[]> {
  const launch = resolveCursorLaunch(env, undefined, "cursor");
  env.CAGE_CURSOR_BIN = launch.binary;
  prepareCursorEnv(env, account, "cursor");
  const models = parseCursorModels(await run(launch.binary, ["models"], env));
  if (!models.length) throw new Error("Cursor CLI 没有返回可用模型");
  return models;
}

async function listCodex(env: NodeJS.ProcessEnv): Promise<ModelOption[]> {
  const text = await run("codex", ["debug", "models"], env);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("Codex CLI 返回的模型列表无法解析");
  }
  const models = parseCodexModels(payload);
  if (!models.length) throw new Error("Codex CLI 没有返回可用模型");
  return models;
}

export async function listModels(agent: Agent, account: string): Promise<ModelOption[]> {
  const env = prepareEnv(agent, account);
  if (agent === "claude") {
    const models = await listClaude(env);
    if (!models.length) throw new Error("Claude CLI 没有返回可用模型");
    return models;
  }
  if (agent === "cursor") return listCursor(env, account);
  return listCodex(env);
}

async function main(): Promise<void> {
  const [agent, account] = process.argv.slice(2) as [Agent, string];
  const out: { models: ModelOption[]; error?: string } = { models: [] };
  try {
    if (agent !== "claude" && agent !== "cursor" && agent !== "codex") throw new Error("工具类型无效");
    if (!account) throw new Error("缺少账号");
    out.models = await listModels(agent, account);
  } catch (err) {
    out.error = (err as Error).message.slice(0, 300);
  }
  console.log(JSON.stringify(out));
}

if (require.main === module) void main();
