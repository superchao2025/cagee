import { describe, expect, it } from "vitest";
import { ACP_DIR, acpCommand } from "../src/guest/acp";
import { NODE } from "../src/guest/common";

const env = { HOME: "/home/cage" };
const resolve = (name: string) => `/home/cage/.local/bin/${name}`;

describe("acpCommand", () => {
  it("Cursor 和 Grok 直接用自带的 ACP 模式，Cursor 预先信任项目目录", () => {
    expect(acpCommand("cursor", "cursor", env, resolve)).toEqual({ command: ["/home/cage/.local/bin/agent", "--trust", "acp"], env: {} });
    expect(acpCommand("cursor", "grok", env, resolve)).toEqual({ command: ["/home/cage/.local/bin/grok", "agent", "stdio"], env: {} });
  });

  it("Claude 和 Codex 经适配器调用已安装的 CLI", () => {
    const claude = acpCommand("claude", "cursor", env, resolve);
    expect(claude.command).toEqual([NODE, `${ACP_DIR}/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`]);
    expect(claude.env).toEqual({ CLAUDE_CODE_EXECUTABLE: "/home/cage/.local/bin/claude" });
    const codex = acpCommand("codex", "cursor", env, resolve);
    expect(codex.command).toEqual([NODE, `${ACP_DIR}/node_modules/@agentclientprotocol/codex-acp/dist/index.js`]);
    expect(codex.env).toEqual({ CODEX_PATH: "/home/cage/.local/bin/codex" });
  });
});
