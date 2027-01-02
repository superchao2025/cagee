// 各工具以 ACP（stdio 上的 JSON-RPC）方式启动的命令。对话页由宿主当 ACP 客户端。
import path from "node:path";
import { LIB, NODE, type Agent } from "./common";
import { whichCommand, type CursorDialect } from "./cursorCli";

/** Claude、Codex 适配器的安装目录，由 setup-software.sh 的 acp 组件按锁定版本安装。 */
export const ACP_DIR = `${LIB}/acp`;

const ADAPTERS = {
  claude: "@agentclientprotocol/claude-agent-acp",
  codex: "@agentclientprotocol/codex-acp",
} as const;

export interface AcpLaunch {
  command: string[];
  /** 只在适配器进程里追加的环境变量。 */
  env: Record<string, string>;
}

/** Cursor 和 Grok 原生支持 ACP；Claude 和 Codex 经适配器调用虚拟机里已安装的 CLI。 */
export function acpCommand(
  agent: Agent,
  dialect: CursorDialect,
  env: NodeJS.ProcessEnv,
  resolve: (name: string) => string = (name) => whichCommand(name, env),
): AcpLaunch {
  if (agent === "cursor") {
    return dialect === "grok"
      ? { command: [resolve("grok"), "agent", "stdio"], env: {} }
      // ACP 没有询问是否信任目录的界面，未信任的项目会拒绝建会话。--trust 是全局参数，放在 acp 前面；
      // 它只信任当前目录，命令和改动仍要用户确认。
      : { command: [resolve("agent"), "--trust", "acp"], env: {} };
  }
  const entry = path.join(ACP_DIR, "node_modules", ADAPTERS[agent], "dist", "index.js");
  return {
    command: [NODE, entry],
    env: agent === "claude" ? { CLAUDE_CODE_EXECUTABLE: resolve("claude") } : { CODEX_PATH: resolve("codex") },
  };
}
