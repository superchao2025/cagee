// 服务商赠送的额度重置次数。只读查询，不替用户使用。
import path from "node:path";
import { capture, readJson, writeJson } from "./common";

/** 同一类、同时到期的几次重置。 */
export interface ResetCredit {
  /** full 全部、session 5 小时、weekly 每周、fable Fable、other 其他。 */
  kind: string;
  count: number;
  /** 到期时间（毫秒），null 表示不过期。 */
  expiresAt: number | null;
  /** 服务商给的名称和说明。 */
  title?: string;
  description?: string;
  /** 额度用完后才能使用。 */
  requiresLimit?: boolean;
}

export interface ResetCredits {
  available: number;
  /** 明细可能少于 available：服务商有时只给总数或截断列表。 */
  items: ResetCredit[];
}

const CLAUDE_RESETS_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const FALLBACK_CLAUDE_VERSION = "2.1.355";
// 这个接口限流很严，被限流后连 CLI 自己查额度也会受影响，所以结果要缓存。
const CLAUDE_INTERVAL_MS = 60 * 60_000;
const CLAUDE_MANUAL_INTERVAL_MS = 10 * 60_000;
const CLAUDE_RETRY_MS = 15 * 60_000;
const CLAUDE_BACKOFF_MS = 60 * 60_000;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, 300) : undefined;

/** 秒级、毫秒级时间戳或 ISO 字符串，统一成毫秒。 */
function stamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** 合并同类且同时到期的，先到期的排前面。 */
function group(items: ResetCredit[]): ResetCredit[] {
  const merged = new Map<string, ResetCredit>();
  for (const item of items) {
    const key = JSON.stringify([item.kind, item.expiresAt, !!item.requiresLimit, item.kind === "other" ? item.title : ""]);
    const found = merged.get(key);
    if (found) found.count += item.count;
    else merged.set(key, { ...item });
  }
  return [...merged.values()].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
}

function codexKind(credit: Record<string, any>): string {
  if (credit.resetType !== "codexRateLimits") return "other";
  const title = (text(credit.title) ?? "").toLowerCase();
  if (!title || title.includes("full")) return "full";
  const weekly = title.includes("week");
  const session = /5\s*-?\s*h|session/.test(title);
  if (weekly && session) return "full";
  if (weekly) return "weekly";
  if (session) return "session";
  return "other";
}

/** 取自 account/rateLimits/read。没给这项时返回 undefined，表示这次没查到。 */
export function parseCodexResets(data: Record<string, any>, now = Date.now()): ResetCredits | undefined {
  const summary = data.rateLimitResetCredits;
  const available = count(summary?.availableCount);
  if (available === undefined) return undefined;
  const items: ResetCredit[] = [];
  for (const credit of Array.isArray(summary.credits) ? summary.credits : []) {
    if (credit?.status !== "available") continue;
    const expiresAt = stamp(credit.expiresAt);
    if (expiresAt !== null && expiresAt <= now) continue;
    items.push({ kind: codexKind(credit), count: 1, expiresAt, title: text(credit.title), description: text(credit.description) });
  }
  return { available, items: available ? group(items) : [] };
}

/** 与 Claude Code 的分类一致：先看是否只退还 Fable 用量，再看类型，最后看清除哪些周期。 */
function claudeKind(grant: Record<string, any>): string {
  if (grant.gives_back_weekly === true) return "fable";
  if (["session", "weekly", "full"].includes(grant.type)) return grant.type;
  const clears: unknown[] = Array.isArray(grant.clears) ? grant.clears : [];
  if (!clears.length) return "other";
  const session = clears.includes("five_hour");
  const other = clears.some((limit) => limit !== "five_hour");
  return session && other ? "full" : session ? "session" : "weekly";
}

/** cedar_ember 是 Claude Code /limit-reset 使用的内部字段名。 */
export function parseClaudeResets(data: Record<string, any>, now = Date.now()): ResetCredits | undefined {
  const block = data?.cedar_ember;
  if (!block || typeof block.eligible !== "boolean") return undefined;
  if (!block.eligible) {
    // 这几种原因说明请求没被接受，不代表账号没有重置次数。
    if (["unavailable", "surface", "cli_version"].includes(block.ineligible_reason)) return undefined;
    return { available: 0, items: [] };
  }
  const items: ResetCredit[] = [];
  for (const grant of Array.isArray(block.grants) ? block.grants : []) {
    const left = count(grant?.resets_left);
    if (!left || grant.paused === true) continue;
    const startsAt = stamp(grant.starts_at);
    const expiresAt = stamp(grant.ends_at);
    if ((startsAt !== null && startsAt > now) || (expiresAt !== null && expiresAt <= now)) continue;
    const item: ResetCredit = { kind: claudeKind(grant), count: left, expiresAt, description: text(grant.label) };
    if (grant.unavailable_reason === "needs_limit" || (grant.use_requires_limit === true && grant.usable_now !== true)) {
      item.requiresLimit = true;
    }
    items.push(item);
  }
  return { available: items.reduce((sum, item) => sum + item.count, 0), items: group(items) };
}

interface ClaudeResetCache {
  identity?: string;
  /** 上次查询成功的时间。 */
  checkedAt?: number;
  /** 查询失败后，这个时间之前不再请求。 */
  retryAt?: number;
  resets?: ResetCredits;
}

async function claudeVersion(env: NodeJS.ProcessEnv): Promise<string> {
  const out = await capture("claude", ["--version"], env, { timeoutMs: 5_000 }).catch(() => "");
  return /\d+\.\d+\.\d+/.exec(out)?.[0] ?? FALLBACK_CLAUDE_VERSION;
}

/**
 * Claude Code 的 get_usage 不带重置次数，只能在虚拟机内用登录凭据直接查询。
 * 凭据只发给 Anthropic，也不在这里续期，免得和 CLI 抢着轮换。
 * 在 CLI 查完额度之后调用，此时过期的凭据已由 CLI 续期。
 */
export async function claudeResets(
  env: NodeJS.ProcessEnv,
  identity: string,
  options: { manual?: boolean; now?: number; request?: typeof fetch; version?: string } = {},
): Promise<ResetCredits | undefined> {
  const { manual = false, now = Date.now(), request = fetch } = options;
  const config = env.CLAUDE_CONFIG_DIR!;
  const file = path.join(path.dirname(config), "resets.json");
  const stored = readJson<ClaudeResetCache>(file, {});
  const cache: ClaudeResetCache = stored.identity === identity ? stored : { identity };
  if ((cache.retryAt ?? 0) > now) return cache.resets;
  const interval = manual ? CLAUDE_MANUAL_INTERVAL_MS : CLAUDE_INTERVAL_MS;
  if (cache.checkedAt !== undefined && now - cache.checkedAt < interval) return cache.resets;

  const oauth = readJson<{ claudeAiOauth?: { accessToken?: string; expiresAt?: number } }>(path.join(config, ".credentials.json"), {})
    .claudeAiOauth;
  if (!oauth?.accessToken || (oauth.expiresAt && oauth.expiresAt <= now)) return cache.resets;

  let retryAt = now + CLAUDE_RETRY_MS;
  try {
    const version = options.version ?? (await claudeVersion(env));
    const response = await request(CLAUDE_RESETS_URL, {
      headers: {
        Authorization: `Bearer ${oauth.accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
        // 接口只向 Claude Code 返回重置次数。
        "User-Agent": `claude-cli/${version} (external, cli)`,
        "x-app": "cli",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after")) * 1000;
      retryAt = now + Math.max(CLAUDE_BACKOFF_MS, Number.isFinite(wait) ? Math.min(wait, 24 * 60 * 60_000) : 0);
    }
    if (response.ok) {
      const resets = parseClaudeResets((await response.json()) as Record<string, any>, now);
      if (resets) {
        writeJson(file, { identity, checkedAt: now, resets } satisfies ClaudeResetCache);
        return resets;
      }
      // 接口正常应答却没给这项，马上重试也多半一样。
      retryAt = now + CLAUDE_INTERVAL_MS;
    }
  } catch {
    // 查不到不影响额度本身，沿用上次的结果。
  }
  writeJson(file, { ...cache, retryAt } satisfies ClaudeResetCache);
  return cache.resets;
}
