// 输出某个账号的登录状态与额度：usage.js <claude|cursor|codex> <账号ID>。
import { claudeIdentity, claudeUsage, codexIdentity, codexUsage, cursorIdentity, cursorUsage, prepareEnv, type Agent } from "./common";
import { prepareCursorEnv, resolveCursorLaunch } from "./cursorCli";

async function cursorAccount(env: NodeJS.ProcessEnv, account: string) {
  const launch = resolveCursorLaunch(env, undefined, "cursor");
  env.CAGE_CURSOR_BIN = launch.binary;
  prepareCursorEnv(env, account, "cursor");
  const cursor = await cursorIdentity(env);
  if (cursor) return { identity: cursor, windows: await cursorUsage(env) };
  return { identity: null, windows: [] };
}

async function main(): Promise<void> {
  const [agent, account] = process.argv.slice(2) as [Agent, string];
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
        out.windows = await (agent === "claude" ? claudeUsage(env) : codexUsage(env));
      }
    }
  } catch (err) {
    // 错误原样返回给宿主展示。
    out.error = (err as Error).message.slice(0, 300);
  }
  console.log(JSON.stringify(out));
}

void main();
