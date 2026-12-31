// 把旧版本的 JSON 数据一次性导入数据库，导入后原文件改名备份。
// 调用方要先确认没有守护进程在运行，否则旧版本可能还在写这些文件。
import fs from "node:fs";
import { AccountStore, type Account } from "./accounts";
import { CONFIG_DOCUMENT, INTENT_DOCUMENT } from "./config";
import { documentRevision, transaction, writeDocument } from "./db";
import type { Agent } from "./gateway/policy";
import { approve } from "./hostBridge/iosApproved";
import { paths, readJson } from "./paths";
import { SessionStore, type StoredSession } from "./sessions";
import { saveRegistry, type Registry } from "./toolchain/registry";

const MARKER = "legacyImport";

/** 账号、会话和配置不能丢：读不出来就整体放弃，原文件保持不动。 */
function required<T>(file: string): T | undefined {
  try {
    return readJson<T | undefined>(file, undefined);
  } catch (err) {
    throw new Error(`旧数据文件损坏，尚未导入：${file}（${(err as Error).message}）。修复或移走该文件后再启动`);
  }
}

/** 能重新生成的内容，损坏时跳过。 */
function optional<T>(file: string): T | undefined {
  try {
    return readJson<T | undefined>(file, undefined);
  } catch {
    return undefined;
  }
}

export function importLegacy(): void {
  if (documentRevision(MARKER)) return;
  const files = [paths.config, paths.accounts, paths.sessions, paths.intent, paths.toolchains, paths.iosApproved];
  const imported = transaction(() => {
    // 等写锁期间另一个进程可能已经导入过。
    if (documentRevision(MARKER)) return false;

    const config = required<unknown>(paths.config);
    if (config !== undefined) writeDocument(CONFIG_DOCUMENT, config);

    const accounts = required<{ accounts?: Account[]; current?: Partial<Record<Agent, string>> }>(paths.accounts);
    if (accounts) new AccountStore().restore(accounts.accounts ?? [], accounts.current ?? {});

    const sessions = required<StoredSession[]>(paths.sessions);
    if (sessions) new SessionStore().restore(sessions);

    const intent = optional<unknown>(paths.intent);
    if (intent !== undefined) writeDocument(INTENT_DOCUMENT, intent);

    const registry = optional<Registry>(paths.toolchains);
    if (registry) saveRegistry(registry);

    const approved = optional<unknown>(paths.iosApproved);
    if (Array.isArray(approved)) approve(approved.filter((item): item is string => typeof item === "string"));

    writeDocument(MARKER, { at: Date.now() });
    return true;
  });
  if (!imported) return;
  for (const file of files) {
    try {
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.bak`);
    } catch {
      // 改名失败不影响使用：导入标记已经写下，不会重复导入。
    }
  }
}
