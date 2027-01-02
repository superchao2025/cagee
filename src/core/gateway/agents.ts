// "cursor" 是沿用的内部名，实际运行的是 Grok CLI。
export type Agent = "claude" | "cursor" | "codex";

export const AGENTS: Agent[] = ["claude", "cursor", "codex"];

/** 各工具放行前要核对出口的目标域名。 */
export const agentCheckHosts: Record<Agent, readonly string[]> = {
  claude: ["claude.ai", "api.anthropic.com"],
  // 不查 cursor.com：它允许从任意出口访问，含中国大陆（按使用者要求放宽）。
  cursor: ["authenticator.cursor.sh", "api3.cursor.sh"],
  // 登录走 auth.openai.com，接口走 chatgpt.com。
  codex: ["chatgpt.com", "auth.openai.com"],
};

export function isAgent(value: string): value is Agent {
  return (AGENTS as string[]).includes(value);
}

/** 给用户看、让用户输入的工具名。 */
export const agentSlug = (agent: Agent): string => (agent === "cursor" ? "grok" : agent);

/** 把用户输入的工具名换成内部名；旧写法 cursor 仍然接受。 */
export function parseAgent(value: string): Agent | undefined {
  if (value === "grok") return "cursor";
  return isAgent(value) ? value : undefined;
}
