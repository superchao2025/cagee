// 账号清单与切换策略。凭据只存在虚拟机内的账号目录里，这里只记元数据。
import { randomBytes } from "node:crypto";
import { isAgent, type Agent } from "./gateway/policy";
import { paths, readJson, writeJson } from "./paths";

export interface UsageWindow {
  name: string;
  used: number;
  resetsAt?: string | number | null;
}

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
  usageAt?: number;
  usageError?: string;
}

interface Data {
  accounts: Account[];
  current: Partial<Record<Agent, string>>;
}

export const DEFAULT_COOLDOWN_MS = 60 * 60_000;

export class AccountStore {
  private data: Data;

  constructor(
    private file = paths.accounts,
    private now: () => number = Date.now,
  ) {
    this.data = readJson<Data>(file, { accounts: [], current: {} });
  }

  private save(): void {
    writeJson(this.file, this.data);
  }

  list(agent?: Agent): Account[] {
    return this.data.accounts.filter((account) => !agent || account.agent === agent);
  }

  current(agent: Agent): Account | undefined {
    return this.list(agent).find((account) => account.id === this.data.current[agent]);
  }

  get(id: string): Account {
    const account = this.data.accounts.find((item) => item.id === id);
    if (!account) throw new Error("账号不存在");
    return account;
  }

  find(agent: Agent, nameOrId: string): Account | undefined {
    return this.list(agent).find((account) => account.id === nameOrId || account.name === nameOrId);
  }

  add(agent: Agent, name: string): Account {
    if (!isAgent(agent)) throw new Error("账号类型必须是 claude、cursor 或 codex");
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 40) throw new Error("账号名称应为 1-40 个字符");
    if (this.find(agent, trimmed)) throw new Error(`账号 ${trimmed} 已存在`);
    const account: Account = { id: `a${randomBytes(6).toString("hex")}`, agent, name: trimmed, createdAt: this.now(), loggedIn: false };
    this.data.accounts.push(account);
    this.data.current[agent] ??= account.id;
    this.save();
    return account;
  }

  remove(id: string): void {
    const account = this.get(id);
    this.data.accounts = this.data.accounts.filter((item) => item.id !== id);
    if (this.data.current[account.agent] === id) this.data.current[account.agent] = this.list(account.agent)[0]?.id;
    this.save();
  }

  use(id: string): void {
    const account = this.get(id);
    this.data.current[account.agent] = id;
    this.save();
  }

  update(id: string, patch: Partial<Omit<Account, "id" | "agent">>): Account {
    const account = Object.assign(this.get(id), patch);
    this.save();
    return account;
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
    const excluded = exclude.map((id) => this.data.accounts.find((item) => item.id === id)).filter((item) => !!item);
    const identities = new Set(excluded.map((item) => item.identity).filter(Boolean));
    const usable = this.list(agent).filter(
      (item) => item.loggedIn && !this.cooling(item) && !exclude.includes(item.id) && !(item.identity && identities.has(item.identity)),
    );
    const current = this.data.current[agent];
    return usable.sort((a, b) => Number(b.id === current) - Number(a.id === current));
  }

  earliestReset(agent: Agent): number | null {
    const stamps = this.list(agent)
      .filter((item) => item.loggedIn && this.cooling(item))
      .map((item) => item.cooldownUntil!);
    return stamps.length ? Math.min(...stamps) : null;
  }
}
