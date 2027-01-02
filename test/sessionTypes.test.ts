import { beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DOCUMENT, defaultConfig, loadConfig, saveConfig, validateConfig, type SessionTypes } from "../src/core/config";
import { writeDocument } from "../src/core/db";
import { ensureDirs } from "../src/core/paths";
import { sendsOnEnter, type SendKey } from "../src/core/sendKey";
import { tempDir } from "./helpers";

beforeEach(() => {
  process.env.CAGEMATE_HOME = tempDir();
  ensureDirs();
});

describe("新建会话类型", () => {
  it("旧配置默认两种都提供，选择后保存下来", () => {
    const { sessionTypes: _, ...legacy } = defaultConfig();
    writeDocument(CONFIG_DOCUMENT, legacy);
    expect(loadConfig().sessionTypes).toBe("both");
    saveConfig({ ...loadConfig(), sessionTypes: "chat" });
    expect(loadConfig().sessionTypes).toBe("chat");
  });

  it("丢弃已移除的共享根目录", () => {
    writeDocument(CONFIG_DOCUMENT, { ...defaultConfig(), shareRoots: ["/tmp/old"] });
    expect(loadConfig()).not.toHaveProperty("shareRoots");
  });

  it("拒绝未知的类型", () => {
    expect(() => validateConfig({ ...defaultConfig(), sessionTypes: "x" as SessionTypes })).toThrow(/会话类型/);
  });
});

describe("发送快捷键", () => {
  const keys = { ctrlKey: false, shiftKey: false, metaKey: false, altKey: false };

  it("默认 Enter 发送，可以改成功能键发送", () => {
    expect(loadConfig().sendKey).toBe("enter");
    saveConfig({ ...loadConfig(), sendKey: "modifier" });
    expect(loadConfig().sendKey).toBe("modifier");
    expect(() => validateConfig({ ...defaultConfig(), sendKey: "x" as SendKey })).toThrow(/发送键/);
  });

  it("按所选方式判断是否发送", () => {
    expect(sendsOnEnter("enter", keys)).toBe(true);
    expect(sendsOnEnter("enter", { ...keys, shiftKey: true })).toBe(false);
    expect(sendsOnEnter("modifier", keys)).toBe(false);
    for (const key of ["ctrlKey", "shiftKey", "metaKey"]) expect(sendsOnEnter("modifier", { ...keys, [key]: true })).toBe(true);
  });
});
