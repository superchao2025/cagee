// 账号清单与切换策略。凭据只存在虚拟机内的账号目录里，这里只记元数据。
// 每次都从数据库读取：拿到的是快照，跨 await 后要重新读。
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { database, transaction } from "./db";
import type { ResetCredits } from "../guest/resets";
import { isAgent, type Agent } from "./gateway/policy";
import { paths } from "./paths";

export interface UsageWindow {
  name: string;
  used: number;
  resetsAt?: string | number | null;
}

export type { ResetCredit, ResetCredits } from "../guest/resets";

export interface Account {
  id: string;
  agent: Agent;
  name: string;
  createdAt: number;
  loggedIn: boolean;
  identity?: string;
  email?: string | null;
  /** 额度耗尽后的冷却截止时间（毫秒）。 */
  cooldownUntil?: number;
  windows?: UsageWindow[];
  /** 服务商赠送的额度重置次数；没有这项表示还没查到。 */
  resets?: ResetCredits;
  usageAt?: number;
  usageError?: string;
}

export const DEFAULT_COOLDOWN_MS = 60 * 60_000;

function insert(db: DatabaseSync, account: Account): void {
  db.prepare("INSERT INTO accounts (id, agent, name, data) VALUES (?, ?, ?, ?)").run(account.id, account.agent, account.name, JSON.stringify(account));
}

function setCurrent(db: DatabaseSync, agent: Agent, id: string): void {
  db.prepare("INSERT INTO current_accounts (agent, account_id) VALUES (?, ?) ON CONFLICT (agent) DO UPDATE SET account_id = excluded.account_id").run(
    agent,
    id,
  );
}

export class AccountStore {
  constructor(
    private file = paths.database,
    private now: () => number = Date.now,
  ) {}

  private change<T>(task: (db: DatabaseSync) => T): T {
    return transaction(task, this.file);
  }

  list(agent?: Agent): Account[] {
    const db = database(this.file);
    const rows = (
      agent
        ? db.prepare("SELECT data FROM accounts WHERE agent = ? ORDER BY rowid").all(agent)
        : db.prepare("SELECT data FROM accounts ORDER BY rowid").all()
    ) as { data: string }[];
    return rows.map((row) => JSON.parse(row.data) as Account);
  }

  private currentId(agent: Agent): string | undefined {
    const row = database(this.file).prepare("SELECT account_id FROM current_accounts WHERE agent = ?").get(agent) as
      | { account_id: string }
      | undefined;
    return row?.account_id;
  }

  current(agent: Agent): Account | undefined {
    const id = this.currentId(agent);
    return this.list(agent).find((account) => account.id === id);
  }

  get(id: string): Account {
    const row = database(this.file).prepare("SELECT data FROM accounts WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new Error("账号不存在");
    return JSON.parse(row.data) as Account;
  }

  find(agent: Agent, nameOrId: string): Account | undefined {
    return this.list(agent).find((account) => account.id === nameOrId || account.name === nameOrId);
  }

  add(agent: Agent, name: string): Account {
    if (!isAgent(agent)) throw new Error("账号类型必须是 claude、cursor 或 codex");
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 40) throw new Error("账号名称应为 1-40 个字符");
    return this.change((db) => {
      if (this.find(agent, trimmed)) throw new Error(`账号 ${trimmed} 已存在`);
      const account: Account = { id: `a${randomBytes(6).toString("hex")}`, agent, name: trimmed, createdAt: this.now(), loggedIn: false };
      insert(db, account);
      if (!this.currentId(agent)) setCurrent(db, agent, account.id);
      return account;
    });
  }

  /** 导入旧数据。 */
  restore(accounts: Account[], current: Partial<Record<Agent, string>>): void {
    this.change((db) => {
      for (const account of accounts) insert(db, account);
      for (const [agent, id] of Object.entries(current)) if (id) setCurrent(db, agent as Agent, id);
    });
  }

  remove(id: string): void {
    this.change((db) => {
      const account = this.get(id);
      db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
      if (this.currentId(account.agent) !== id) return;
      const next = this.list(account.agent)[0]?.id;
      if (next) setCurrent(db, account.agent, next);
      else db.prepare("DELETE FROM current_accounts WHERE agent = ?").run(account.agent);
    });
  }

  use(id: string): void {
    this.change((db) => setCurrent(db, this.get(id).agent, id));
  }

  update(id: string, patch: Partial<Omit<Account, "id" | "agent">>): Account {
    return this.change((db) => {
      const account: Account = { ...this.get(id), ...patch };
      db.prepare("UPDATE accounts SET name = ?, data = ? WHERE id = ?").run(account.name, JSON.stringify(account), id);
      return account;
    });
  }

  markLimited(id: string, resetAt: number | null): void {
    const now = this.now();
    this.update(id, { cooldownUntil: resetAt && resetAt > now ? resetAt : now + DEFAULT_COOLDOWN_MS });
  }

  cooling(account: Account): boolean {
    return (account.cooldownUntil ?? 0) > this.now();
  }

  /** 与本账号是同一个登录身份的其他账号：额度是共享的。 */
  twins(account: Account): Account[] {
    if (!account.identity) return [];
    return this.list(account.agent).filter((item) => item.id !== account.id && item.identity === account.identity);
  }

  /** 可尝试的账号：当前账号优先，其余按添加顺序；跳过未登录、冷却中和同身份的账号。 */
  candidates(agent: Agent, exclude: string[] = []): Account[] {
    const all = this.list();
    const excluded = exclude.map((id) => all.find((item) => item.id === id)).filter((item) => !!item);
    const identities = new Set(excluded.map((item) => item.identity).filter(Boolean));
    const usable = all.filter(
      (item) =>
        item.agent === agent && item.loggedIn && !this.cooling(item) && !exclude.includes(item.id) && !(item.identity && identities.has(item.identity)),
    );
    const current = this.currentId(agent);
    return usable.sort((a, b) => Number(b.id === current) - Number(a.id === current));
  }

  earliestReset(agent: Agent): number | null {
    const stamps = this.list(agent)
      .filter((item) => item.loggedIn && this.cooling(item))
      .map((item) => item.cooldownUntil!);
    return stamps.length ? Math.min(...stamps) : null;
  }
}
