import { describe, expect, it } from "vitest";
import { ACP_DIR, acpCommand } from "../src/guest/acp";
import { NODE } from "../src/guest/common";

const env = { HOME: "/home/cage" };
const resolve = (name: string) => `/home/cage/.local/bin/${name}`;

describe("acpCommand", () => {
  it("Grok 直接用自带的 ACP 模式，并预先信任项目目录", () => {
    expect(acpCommand("cursor", env, resolve)).toEqual({ command: ["/home/cage/.local/bin/grok", "--trust", "agent", "stdio"], env: {} });
  });

  it("Claude 和 Codex 经适配器调用已安装的 CLI", () => {
    const claude = acpCommand("claude", env, resolve);
    expect(claude.command).toEqual([NODE, `${ACP_DIR}/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`]);
    expect(claude.env).toEqual({ CLAUDE_CODE_EXECUTABLE: "/home/cage/.local/bin/claude" });
    const codex = acpCommand("codex", env, resolve);
    expect(codex.command).toEqual([NODE, `${ACP_DIR}/node_modules/@agentclientprotocol/codex-acp/dist/index.js`]);
    expect(codex.env).toEqual({ CODEX_PATH: "/home/cage/.local/bin/codex" });
  });
});
