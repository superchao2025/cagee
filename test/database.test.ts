import fs from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountStore } from "../src/core/accounts";
import { CONFIG_DOCUMENT, defaultConfig, INTENT_DOCUMENT, loadConfig } from "../src/core/config";
import { documentRevision, readDocument, transaction, writeDocument } from "../src/core/db";
import { isApproved } from "../src/core/hostBridge/iosApproved";
import { KeyedLock } from "../src/core/keyedLock";
import { importLegacy } from "../src/core/legacyImport";
import { ensureDirs, paths } from "../src/core/paths";
import { SessionStore } from "../src/core/sessions";
import { loadRegistry } from "../src/core/toolchain/registry";
import { tempDir } from "./helpers";

beforeEach(() => {
  process.env.CAGEMATE_HOME = tempDir();
  ensureDirs();
});

describe("数据库文档", () => {
  it("每次写入版本号加一，事务失败时整体回滚", () => {
    expect(documentRevision("k")).toBe(0);
    writeDocument("k", { value: 1 });
    writeDocument("k", { value: 2 });
    expect(documentRevision("k")).toBe(2);
    expect(() =>
      transaction(() => {
        writeDocument("k", { value: 3 });
        throw new Error("中断");
      }),
    ).toThrow("中断");
    expect(readDocument("k", {})).toEqual({ value: 2 });
    expect(documentRevision("k")).toBe(2);
  });

  it("事务里不能等待异步操作", () => {
    expect(() => transaction(async () => undefined)).toThrow();
  });
});

describe("旧数据导入", () => {
  const account = { id: "a1", agent: "claude", name: "A", createdAt: 1, loggedIn: true };
  const record = { id: "s1", agent: "claude", cwd: "/w", title: "旧会话", accountId: "a1", createdAt: 1, updatedAt: 2 };

  const writeLegacy = () => {
    fs.writeFileSync(paths.config, JSON.stringify({ ...defaultConfig(), switchMode: "off" }));
    fs.writeFileSync(paths.accounts, JSON.stringify({ accounts: [account], current: { claude: "a1" } }));
    fs.writeFileSync(paths.sessions, JSON.stringify([record]));
    fs.writeFileSync(paths.intent, JSON.stringify({ enabled: true }));
    fs.writeFileSync(paths.toolchains, "{");
    fs.writeFileSync(paths.iosApproved, JSON.stringify(["digest"]));
  };

  it("导入一次并把原文件改名备份", () => {
    writeLegacy();
    importLegacy();
    expect(loadConfig().switchMode).toBe("off");
    expect(new AccountStore().current("claude")?.id).toBe("a1");
    expect(new SessionStore().get("s1")).toMatchObject({ title: "旧会话", open: true, updatedAt: 2 });
    expect(readDocument(INTENT_DOCUMENT, {})).toEqual({ enabled: true });
    // 损坏的登记表可以重新扫描，不阻止导入。
    expect(loadRegistry()).toEqual({ scannedAt: null, tools: [] });
    expect(isApproved("digest")).toBe(true);
    expect(fs.existsSync(paths.config)).toBe(false);
    expect(fs.existsSync(`${paths.config}.bak`)).toBe(true);

    fs.writeFileSync(paths.sessions, JSON.stringify([{ ...record, id: "s2" }]));
    importLegacy();
    expect(new SessionStore().get("s2")).toBeUndefined();
  });

  it("账号文件损坏时什么都不导入", () => {
    writeLegacy();
    fs.writeFileSync(paths.accounts, "{");
    expect(() => importLegacy()).toThrow(/旧数据文件损坏/);
    expect(documentRevision(CONFIG_DOCUMENT)).toBe(0);
    expect(new SessionStore().list()).toEqual([]);
    expect(fs.existsSync(paths.config)).toBe(true);
  });
});

describe("按键串行", () => {
  it("同一个键按调用顺序执行，前一个失败不影响后一个", async () => {
    const lock = new KeyedLock();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = lock.run(["a"], async () => {
      await gate;
      order.push("first");
      throw new Error("失败");
    });
    const second = lock.run(["a", "b"], async () => void order.push("second"));
    const other = lock.run(["c"], async () => void order.push("other"));
    await other;
    release();
    await expect(first).rejects.toThrow("失败");
    await second;
    expect(order).toEqual(["other", "first", "second"]);
  });
});
