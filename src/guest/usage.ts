// 输出某个账号的登录状态、额度与赠送的重置次数：usage.js <claude|cursor|codex> <账号ID> [manual]。
import {
  claudeIdentity,
  claudeUsage,
  codexIdentity,
  codexRateLimits,
  cursorIdentity,
  cursorUsage,
  parseCodexUsage,
  prepareEnv,
  type Agent,
  type UsageWindow,
} from "./common";
import { prepareCursorEnv, resolveCursorLaunch } from "./cursorCli";
import { claudeResets, parseCodexResets } from "./resets";

async function cursorAccount(env: NodeJS.ProcessEnv, account: string) {
  const launch = resolveCursorLaunch(env, undefined, "cursor");
  env.CAGE_CURSOR_BIN = launch.binary;
  prepareCursorEnv(env, account, "cursor");
  const cursor = await cursorIdentity(env);
  if (cursor) return { identity: cursor, windows: await cursorUsage(env) };
  return { identity: null, windows: [] };
}

async function main(): Promise<void> {
  const [agent, account, mode] = process.argv.slice(2) as [Agent, string, string?];
  const env = prepareEnv(agent, account);
  const out: Record<string, unknown> = { loggedIn: false, windows: [] };
  try {
    if (agent === "cursor") {
      const result = await cursorAccount(env, account);
      if (result.identity) Object.assign(out, result.identity, { loggedIn: true, windows: result.windows });
    } else {
      const identity = await (agent === "claude" ? claudeIdentity(env) : codexIdentity(env));
      if (identity) {
        Object.assign(out, identity, { loggedIn: true });
        // 没查到重置次数时不输出 resets，宿主沿用上次的结果。
        if (agent === "claude") {
          const windows: UsageWindow[] = await claudeUsage(env);
          out.windows = windows;
          // 额度都没查到时多半是接口受限，不再追加请求。
          if (windows.length) out.resets = await claudeResets(env, identity.identity, { manual: mode === "manual" }).catch(() => undefined);
        } else {
          const data = await codexRateLimits(env);
          out.windows = parseCodexUsage(data);
          out.resets = parseCodexResets(data);
        }
      }
    }
  } catch (err) {
    // 错误原样返回给宿主展示。
    out.error = (err as Error).message.slice(0, 300);
  }
  console.log(JSON.stringify(out));
}

void main();
