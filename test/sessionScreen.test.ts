import { describe, expect, it } from "vitest";
import { SessionScreen } from "../src/main/sessionScreen";
import { cleanTitle, screenBusy, sessionWorking, storableTitle, titleBusy } from "../src/main/sessionTitle";

/** 依次写入终端数据，返回此刻是否判为执行中。 */
function session(agent: string) {
  const screen = new SessionScreen(100, 30);
  return async (data: string): Promise<boolean> => {
    await new Promise<void>((resolve) => screen.write(data, resolve));
    return sessionWorking(agent, screen.title, screen.lines());
  };
}

const title = (text: string) => `\x1b]0;${text}\x07`;
const at = (row: number, text: string) => `\x1b[${row};1H\x1b[2K${text}`;

describe("会话是否正在执行", () => {
  it("从标题判断，摘要里提到状态词不算", () => {
    expect(titleBusy("◐ Cage 迁移")).toBe(true);
    expect(titleBusy("⠹ Cursor Agent")).toBe(true);
    expect(titleBusy("⏳ Working… · demo")).toBe(true);
    expect(titleBusy("Thinking | pos")).toBe(true);
    expect(titleBusy("Claude Code Handoff - ⏳ Working ...")).toBe(true);
    expect(titleBusy("Claude Code Handoff - ✅ Ready")).toBe(false);
    expect(titleBusy("✳ Cursor 会话交接记录")).toBe(false);
    expect(titleBusy("✳ 排查正在执行状态")).toBe(false);
    expect(titleBusy("Reviewing pull request")).toBeUndefined();
    expect(titleBusy("pos")).toBeUndefined();
    expect(cleanTitle("◑ Cage 迁移")).toBe("Cage 迁移");
  });

  it("只保存去掉状态和目录名后的会话名称", () => {
    expect(storableTitle("✳ 修复状态")).toBe("修复状态");
    expect(storableTitle("Claude Code Handoff - ✅ Ready")).toBe("Claude Code Handoff");
    expect(storableTitle("Claude Code Handoff - ⏳ Working ...")).toBe("Claude Code Handoff");
    expect(storableTitle("提交和推送 | pos", "/Users/superchao/Downloads/pos")).toBe("提交和推送");
    expect(storableTitle("pos", "/Users/superchao/Downloads/pos")).toBe("");
    expect(storableTitle("Cursor Agent")).toBe("");
    expect(storableTitle("Claude Code")).toBe("");
    expect(storableTitle("Mac Code Deployment")).toBe("Mac Code Deployment");
  });

  it("Codex 回合结束后标题只剩项目名，局部重绘也能判为空闲", async () => {
    const write = session("codex");
    expect(await write(title("⠋ pos") + at(1, "› 提交代码") + at(3, "• Working (1m 5s • esc to interrupt)") + at(5, "› Ask Codex to do anything"))).toBe(true);
    // 只改写状态行，输入框没有重画。
    expect(await write(title("pos") + at(3, "• 提交和推送已暂停。"))).toBe(false);
  });

  it("Claude Code 按标题，Cursor 和 Grok 按状态行", async () => {
    const claude = session("claude");
    expect(await claude(title("⠂ 修复状态") + at(3, "✻ Thinking… (esc to interrupt)"))).toBe(true);
    expect(await claude(title("✳ 修复状态") + at(3, "界面上的提示是 esc to interrupt"))).toBe(false);

    const cursor = session("cursor");
    expect(await cursor(at(4, "→ Add a follow-up                    ctrl+c to stop"))).toBe(true);
    expect(await cursor(at(4, "→ Add a follow-up"))).toBe(false);

    const grok = session("cursor");
    expect(await grok(at(8, "⠙ Running tests 12s [stop]"))).toBe(true);
    expect(await grok(at(8, ""))).toBe(false);
  });

  it("只看屏幕底部，后台任务只对 Cursor 有效", () => {
    expect(screenBusy(["esc to interrupt", ...Array<string>(12).fill("正文")])).toBe(false);
    const background = ["Running 1 agent…", "Running in background", "→ Add a follow-up"];
    expect(screenBusy(background, true)).toBe(true);
    expect(screenBusy(background)).toBe(false);
    expect(screenBusy(["Running 1 agent…", "1 agent completed"], true)).toBe(false);
  });
});
