// 记住各工具上报的模型和配置，工具没启动时也能显示和选择。
import fs from "node:fs";
import path from "node:path";

export interface ChatChoice {
  value: string;
  name: string;
  description?: string;
}

/** agent 自己上报的可选项（模型、模式、推理强度等），界面照着画。 */
export interface ChatOption {
  id: string;
  name: string;
  category?: string;
  value: string;
  boolean?: boolean;
  choices: ChatChoice[];
}

export interface ChatSetup {
  modes?: { current: string; available: ChatChoice[] };
  options: ChatOption[];
}

/** 选项 ID 到取值；MODE 表示旧式的 modes。 */
export type ChatPicks = Record<string, string>;
export const MODE = "__mode";

const CHAT_LIMIT = 300;

interface Stored {
  tools: Record<string, ChatSetup & { at: number }>;
  chats: Record<string, ChatSetup>;
}

const own = (picks: ChatPicks, id: string): string | undefined => (Object.hasOwn(picks, id) ? picks[id] : undefined);

export const hasSetup = (setup: ChatSetup | undefined): setup is ChatSetup => !!setup && (setup.options.length > 0 || !!setup.modes);

export function picksOf(setup: ChatSetup): ChatPicks {
  return Object.fromEntries([...(setup.modes ? [[MODE, setup.modes.current]] : []), ...setup.options.map((item) => [item.id, item.value])]);
}

export function allows(setup: ChatSetup, id: string, value: string): boolean {
  const choices = id === MODE ? setup.modes?.available : setup.options.find((item) => item.id === id)?.choices;
  return !!choices?.some((item) => item.value === value);
}

/** 把选好的值盖到配置上，已经不存在的值忽略。 */
export function withPicks(setup: ChatSetup, picks: ChatPicks): ChatSetup {
  const value = (id: string, fallback: string) => {
    const picked = own(picks, id);
    return picked !== undefined && allows(setup, id, picked) ? picked : fallback;
  };
  return {
    ...(setup.modes ? { modes: { ...setup.modes, current: value(MODE, setup.modes.current) } } : {}),
    options: setup.options.map((item) => ({ ...item, value: value(item.id, item.value) })),
  };
}

/** 其他选项可能随模型变化，模型排在最前。 */
export function ordered(setup: ChatSetup, picks: ChatPicks): [string, string][] {
  const rank = (id: string) => (setup.options.find((item) => item.id === id)?.category === "model" ? 0 : 1);
  return Object.entries(picks).sort(([a], [b]) => rank(a) - rank(b));
}

export const isMode = (setup: ChatSetup, id: string): boolean => id === MODE || setup.options.find((item) => item.id === id)?.category === "mode";

export class ChatOptions {
  private loaded: Stored | undefined;

  constructor(private file?: string) {}

  /** 用到时才读，旧数据目录的迁移在这之前完成。 */
  private get data(): Stored {
    if (this.loaded) return this.loaded;
    this.loaded = { tools: {}, chats: {} };
    if (!this.file) return this.loaded;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Stored>;
      this.loaded = { tools: saved.tools ?? {}, chats: saved.chats ?? {} };
    } catch {
      // 没有或读不出来就重新获取。
    }
    return this.loaded;
  }

  tool(kind: string): (ChatSetup & { at: number }) | undefined {
    return this.data.tools[kind];
  }

  chat(chainId: string, kind: string): ChatSetup | undefined {
    return chainId ? this.data.chats[`${chainId}|${kind}`] : undefined;
  }

  /** 工具没启动时显示的配置：这段对话上次用的，或者工具的默认值。 */
  view(chainId: string, kind: string): ChatSetup | undefined {
    const found = this.chat(chainId, kind) ?? this.tool(kind);
    return found && withPicks(found, {});
  }

  saveTool(kind: string, setup: ChatSetup): void {
    this.data.tools[kind] = { ...withPicks(setup, {}), at: Date.now() };
    this.write();
  }

  saveChat(chainId: string, kind: string, setup: ChatSetup): void {
    if (!hasSetup(setup)) return;
    const key = `${chainId}|${kind}`;
    const next = withPicks(setup, {});
    if (JSON.stringify(this.data.chats[key]) === JSON.stringify(next)) return;
    delete this.data.chats[key];
    this.data.chats[key] = next;
    const keys = Object.keys(this.data.chats);
    for (const old of keys.slice(0, Math.max(0, keys.length - CHAT_LIMIT))) delete this.data.chats[old];
    this.write();
  }

  private write(): void {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch {
      // 只是缓存，写不进去不影响对话。
    }
  }
}
