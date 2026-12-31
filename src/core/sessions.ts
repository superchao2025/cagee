// 会话记录：只记元数据，对话内容留在虚拟机内。进行中的会话会在重启后恢复；只有删除才进入历史。
import type { Agent } from "./gateway/policy";
import { paths, readJson, writeJson } from "./paths";

export type SessionCli = "cursor" | "grok";

export function isSessionCli(value: string): value is SessionCli {
  return value === "cursor" || value === "grok";
}

export interface SessionRecord {
  id: string;
  agent: Agent;
  /** Cursor 会话实际启动的 CLI；缺省为 Cursor CLI。 */
  cli?: SessionCli;
  cwd: string;
  title: string;
  /** 用户改过名称后不再被 CLI 标题覆盖。 */
  titleLocked?: boolean;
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
  /** 进行中。缺省视为进行中；只有用户删除后才为 false，进入历史。 */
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

type StoredSession = Omit<SessionRecord, "open"> & { open?: boolean };

function normalize(record: StoredSession): SessionRecord {
  return { ...record, open: record.open !== false };
}

export class SessionStore {
  private records: SessionRecord[];

  constructor(private file = paths.sessions) {
    const loaded = readJson<StoredSession[]>(file, []);
    this.records = loaded.map(normalize);
    if (loaded.some((item) => item.open === undefined)) this.save();
  }

  private save(): void {
    this.records.sort((a, b) => b.updatedAt - a.updatedAt);
    this.records.length = Math.min(this.records.length, LIMIT);
    writeJson(this.file, this.records);
  }

  list(): SessionRecord[] {
    return this.records;
  }

  get(id: string): SessionRecord | undefined {
    return this.records.find((item) => item.id === id);
  }

  findNative(agent: Agent, nativeId: string): SessionRecord | undefined {
    return this.records.find((item) => item.agent === agent && (item.nativeId === nativeId || item.id === nativeId));
  }

  add(record: Omit<SessionRecord, "createdAt" | "updatedAt" | "open">, now = Date.now()): void {
    this.records = this.records.filter((item) => item.id !== record.id);
    this.records.push({ ...record, open: true, createdAt: now, updatedAt: now });
    this.save();
  }

  /** 用户删除进行中的会话：记录保留，进入历史。 */
  close(id: string, now = Date.now()): void {
    this.update(id, { open: false }, now);
  }

  update(id: string, patch: Partial<Omit<SessionRecord, "createdAt">>, now = Date.now()): void {
    const record = this.get(id);
    if (!record) return;
    Object.assign(record, patch, { updatedAt: now });
    if ("limitWait" in patch && patch.limitWait === undefined) delete record.limitWait;
    if ("stopped" in patch && patch.stopped !== true) delete record.stopped;
    this.save();
  }

  /** 同一接力链上指定工具、同一项目的会话；多个时取最近更新的。 */
  chainPeer(chainId: string, agent: Agent, cwd: string, except: string): SessionRecord | undefined {
    return this.records
      .filter((item) => (item.chainId || item.id) === chainId && item.agent === agent && item.cwd === cwd && item.id !== except)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }

  /** 两个不同工具的会话互为接力对象；各自原来的关联解除。 */
  link(a: string, b: string): void {
    const first = this.get(a);
    const second = this.get(b);
    if (!first || !second) return;
    for (const item of this.records) {
      if (item.peerId === a || item.peerId === b) delete item.peerId;
    }
    first.peerId = b;
    second.peerId = a;
    this.save();
  }

  /** CLI 实际使用的会话 ID 与分配的不一致时改名。 */
  rename(from: string, to: string): void {
    const record = this.get(from);
    if (!record || from === to) return;
    if (this.get(to)) this.records = this.records.filter((item) => item.id !== from);
    else record.id = to;
    for (const item of this.records) {
      if (item.peerId === from) item.peerId = to;
      if (item.handoffFromId === from) item.handoffFromId = to;
      if (item.chainId === from) item.chainId = to;
    }
    this.save();
  }

  remove(id: string): void {
    this.records = this.records.filter((item) => item.id !== id);
    for (const item of this.records) {
      if (item.peerId === id) delete item.peerId;
      if (item.handoffFromId === id) delete item.handoffFromId;
    }
    this.save();
  }
}
