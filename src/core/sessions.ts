// 会话记录：只记元数据，终端会话的对话内容留在虚拟机内，对话页的历史另存在 chat_items。
// 进行中的会话会在重启后恢复；只有删除才进入回收站。
// 每次都从数据库读取：拿到的是快照，跨 await 后要重新读。
import type { DatabaseSync } from "node:sqlite";
import type { ChatContext } from "./chatContext";
import { database, transaction } from "./db";
import type { Agent } from "./gateway/policy";
import { paths } from "./paths";
import type { QuickAction } from "./quickActions";

export type SessionCli = "cursor" | "grok";

export function isSessionCli(value: string): value is SessionCli {
  return value === "cursor" || value === "grok";
}

export interface SessionRecord {
  id: string;
  agent: Agent;
  /** 现在新建的一律是 grok；cursor 或缺省表示旧版 Cursor CLI 留下的记录。 */
  cli?: SessionCli;
  cwd: string;
  title: string;
  /** 用户改过名称后不再被 CLI 标题覆盖。 */
  titleLocked?: boolean;
  /** 由项目快捷按钮开的会话，续接时要带回同样的模型和权限参数。 */
  action?: QuickAction;
  /** 设置页用 Agent 方式添加 MCP 时开的会话，续接时同样带回模型和权限参数。 */
  mcpInstall?: boolean;
  accountId: string;
  /** 跨工具接力的另一方会话，切回时续接它。三个工具时改用 chainId。 */
  peerId?: string;
  /** 同一接力链上的会话共用这个 ID，对应一份追加写入的交接记录。 */
  chainId?: string;
  /** Codex 不能预先指定会话 ID，这里记下 CLI 真正使用的 ID。 */
  nativeId?: string;
  /** 最近一次运行编号，用来读取 hook 写下的状态。 */
  lastRunId?: string;
  /** 这个会话上次离开接力链时，交接文件已经写到的位置。 */
  handoffBytes?: number;
  /** 这个会话自己也是接过来的，下次导出只取上次交接之后的内容。 */
  receivedHandoff?: boolean;
  /** 把会话交给本会话的来源，用来回写来源离开时的交接位置。 */
  handoffFromId?: string;
  /** 额度用完后等待原账号恢复。 */
  limitWait?: LimitWait;
  /** 已停止但仍留在列表。重启不会自动拉起；用户续接或重新启动后清除。 */
  stopped?: boolean;
  /** 对话页的会话；缺省是终端会话。nativeId 记 ACP 返回的会话 ID。 */
  ui?: "chat";
  /** 对话页：本工具的原生会话已经包含到历史里的第几条（之前的不用再交接）。 */
  seenSeq?: number;
  /** 对话页：上一轮结束时的上下文占用和压缩命令。 */
  context?: ChatContext;
  /** 由终端会话转来的对话：原会话在虚拟机里的 ID，彻底删除时一并清理。 */
  terminalId?: string;
  /** 对话页：修改消息后换下来的原生会话，彻底删除时一并清理。 */
  replacedIds?: string[];
  /** 进行中。缺省视为进行中；只有用户删除后才为 false，进入回收站。 */
  open: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface LimitWait {
  accountId: string;
  resetAt: number | null;
  /** 桌面应用或命令行在等；命令行发起的等待桌面不接管。 */
  owner: "desktop" | "cli";
}

const LIMIT = 200;
const ORDER = "ORDER BY updated_at DESC, rowid ASC";

export type StoredSession = Omit<SessionRecord, "open"> & { open?: boolean };

function parse(data: string): SessionRecord {
  const record = JSON.parse(data) as StoredSession;
  return { ...record, open: record.open !== false };
}

function insert(db: DatabaseSync, record: SessionRecord): void {
  db.prepare("INSERT OR REPLACE INTO sessions (id, updated_at, data) VALUES (?, ?, ?)").run(record.id, record.updatedAt, JSON.stringify(record));
}

/** 原地改写，不改变同一时间戳记录之间的先后顺序。 */
function rewrite(db: DatabaseSync, id: string, record: SessionRecord): void {
  db.prepare("UPDATE sessions SET id = ?, updated_at = ?, data = ? WHERE id = ?").run(record.id, record.updatedAt, JSON.stringify(record), id);
}

/** 进行中的终端记录只留最近的一批；回收站和对话页的记录不裁剪，对话历史要一直能看。 */
function prune(db: DatabaseSync): void {
  db.prepare(
    `DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE json_extract(data, '$.open') IS NOT 0 AND json_extract(data, '$.ui') IS NOT 'chat' ${ORDER} LIMIT -1 OFFSET ?)`,
  ).run(LIMIT);
}

export class SessionStore {
  constructor(private file = paths.database) {}

  private change<T>(task: (db: DatabaseSync) => T): T {
    return transaction(task, this.file);
  }

  list(): SessionRecord[] {
    const rows = database(this.file).prepare(`SELECT data FROM sessions ${ORDER}`).all() as { data: string }[];
    return rows.map((row) => parse(row.data));
  }

  get(id: string): SessionRecord | undefined {
    const row = database(this.file).prepare("SELECT data FROM sessions WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? parse(row.data) : undefined;
  }

  findNative(agent: Agent, nativeId: string): SessionRecord | undefined {
    return this.list().find((item) => item.agent === agent && (item.nativeId === nativeId || item.id === nativeId));
  }

  add(record: Omit<SessionRecord, "createdAt" | "updatedAt" | "open">, now = Date.now()): void {
    this.change((db) => {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(record.id);
      insert(db, { ...record, open: true, createdAt: now, updatedAt: now });
      prune(db);
    });
  }

  /** 导入旧数据，保留原来的时间。 */
  restore(records: StoredSession[]): void {
    this.change((db) => {
      for (const record of records) {
        insert(db, { ...record, open: record.open !== false, updatedAt: record.updatedAt ?? record.createdAt ?? 0 });
      }
      prune(db);
    });
  }

  /** 用户删除进行中的会话：记录保留，进入回收站。 */
  close(id: string, now = Date.now()): void {
    this.update(id, { open: false }, now);
  }

  update(id: string, patch: Partial<Omit<SessionRecord, "createdAt">>, now = Date.now()): void {
    this.change((db) => {
      const current = this.get(id);
      if (!current) return;
      const record: SessionRecord = { ...current, ...patch, id, updatedAt: now };
      if ("limitWait" in patch && patch.limitWait === undefined) delete record.limitWait;
      if ("stopped" in patch && patch.stopped !== true) delete record.stopped;
      rewrite(db, id, record);
      prune(db);
    });
  }

  /** 同一接力链上指定工具、同一项目的会话；多个时取最近更新的。 */
  chainPeer(chainId: string, agent: Agent, cwd: string, except: string): SessionRecord | undefined {
    return this.list().find((item) => (item.chainId || item.id) === chainId && item.agent === agent && item.cwd === cwd && item.id !== except);
  }

  /** 两个不同工具的会话互为接力对象；各自原来的关联解除。 */
  link(a: string, b: string): void {
    this.change((db) => {
      if (!this.get(a) || !this.get(b)) return;
      for (const item of this.list()) {
        const peerId = item.id === a ? b : item.id === b ? a : item.peerId === a || item.peerId === b ? undefined : item.peerId;
        if (peerId !== item.peerId) rewrite(db, item.id, { ...item, peerId });
      }
    });
  }

  /** CLI 实际使用的会话 ID 与分配的不一致时改名。 */
  rename(from: string, to: string): void {
    this.change((db) => {
      const record = this.get(from);
      if (!record || from === to) return;
      if (this.get(to)) db.prepare("DELETE FROM sessions WHERE id = ?").run(from);
      else rewrite(db, from, { ...record, id: to });
      for (const item of this.list()) {
        if (item.peerId !== from && item.handoffFromId !== from && item.chainId !== from) continue;
        rewrite(db, item.id, {
          ...item,
          ...(item.peerId === from ? { peerId: to } : {}),
          ...(item.handoffFromId === from ? { handoffFromId: to } : {}),
          ...(item.chainId === from ? { chainId: to } : {}),
        });
      }
    });
  }

  remove(id: string): void {
    this.change((db) => {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      for (const item of this.list()) {
        if (item.peerId !== id && item.handoffFromId !== id) continue;
        rewrite(db, item.id, {
          ...item,
          peerId: item.peerId === id ? undefined : item.peerId,
          handoffFromId: item.handoffFromId === id ? undefined : item.handoffFromId,
        });
      }
    });
  }
}
