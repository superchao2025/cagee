// 记住各工具上报的模型和配置，工具没启动时也能显示和选择。
import fs from "node:fs";
import path from "node:path";
import { isCollaboration, modeSwitch, resumeOf } from "../core/chatPlan";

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
  /** 进入 Plan 之前的权限模式，切回 Agent 时恢复。 */
  resume?: string;
}

/** 选权限模式时用这个 id：正在 Plan 时只改退出 Plan 后用哪一档。 */
export const RESUME = "__resume";

/** 选项 ID 到取值；MODE 表示旧式的 modes。 */
export type ChatPicks = Record<string, string>;
export const MODE = "__mode";

const CHAT_LIMIT = 300;

/** 每个模型各自的参数（推理强度、上下文长度等）和默认值。 */
export type ModelCatalog = Record<string, ChatOption[]>;

interface Stored {
  tools: Record<string, ChatSetup & { at: number }>;
  chats: Record<string, ChatSetup>;
  models?: Record<string, { at: number; catalog: ModelCatalog }>;
  /** 已经把旧对话里沿用默认值的权限模式换成全部放行。 */
  unrestricted?: boolean;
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
  const next: ChatSetup = {
    ...(setup.modes ? { modes: { ...setup.modes, current: value(MODE, setup.modes.current) } } : {}),
    options: setup.options.map((item) => ({ ...item, value: value(item.id, item.value) })),
  };
  const resume = resumeOf(next, setup);
  return resume ? { ...next, resume } : next;
}

/** 其他选项可能随模型变化，模型排在最前。 */
export function ordered(setup: ChatSetup, picks: ChatPicks): [string, string][] {
  const rank = (id: string) => (setup.options.find((item) => item.id === id)?.category === "model" ? 0 : 1);
  return Object.entries(picks).sort(([a], [b]) => rank(a) - rank(b));
}

/**
 * Grok 的 ACP 不上报权限模式，这一项由我们补上，通过 _meta 和扩展通知交给它。
 * 不用 mode 分类：Grok 的 Agent / Plan 在旧式的 modes 里，两者各管各的。
 */
export const GROK_KIND = "cursor:grok";
export const GROK_PERMISSION = "__permission";
export const GROK_PERMISSION_METHOD = "_x.ai/yolo_mode_changed";
const GROK_PERMISSIONS: ChatChoice[] = [
  { value: "default", name: "Manual", description: "改文件、执行命令前都要确认" },
  { value: "auto", name: "Auto", description: "常规操作直接执行，可能有风险时再确认" },
  { value: "bypassPermissions", name: "Bypass permissions", description: "所有操作直接执行" },
];
const GROK_DEFAULT = "bypassPermissions";

export function grokPermission(value?: string): ChatOption {
  const known = GROK_PERMISSIONS.some((item) => item.value === value);
  return { id: GROK_PERMISSION, name: "Permission mode", category: "permission_mode", value: known ? value! : GROK_DEFAULT, choices: GROK_PERMISSIONS };
}

export const grokPermissionOf = (setup: ChatSetup): string => grokPermission(setup.options.find((item) => item.id === GROK_PERMISSION)?.value).value;

/** 换掉 Grok 上报的配置时把权限模式补回去。 */
export const withGrokPermission = (options: ChatOption[], value?: string): ChatOption[] => [
  ...options.filter((item) => item.id !== GROK_PERMISSION),
  grokPermission(value),
];

const grokFlags = (value: string) => ({ yolo: value === "bypassPermissions", auto: value === "auto" });

/** session/new、session/load 的 _meta。 */
export function grokPermissionMeta(value: string): { yoloMode: boolean; autoMode: boolean } {
  const { yolo, auto } = grokFlags(value);
  return { yoloMode: yolo, autoMode: auto };
}

/** 运行中切换用的通知参数。 */
export function grokPermissionChange(sessionId: string, value: string): { sessionId: string; yolo_mode: boolean; auto_mode: boolean } {
  const { yolo, auto } = grokFlags(value);
  return { sessionId, yolo_mode: yolo, auto_mode: auto };
}

/** 各工具“全部放行”的那一档，以及以前工具自带的默认档。 */
const UNRESTRICTED: Record<string, { id?: string; value: string; former: string }> = {
  "claude:": { value: "bypassPermissions", former: "auto" },
  "codex:": { value: "agent-full-access", former: "agent" },
  [GROK_KIND]: { id: GROK_PERMISSION, value: GROK_DEFAULT, former: "auto" },
};

/** 新对话默认的权限模式；工具没提供这一档时为空。 */
export function defaultPermission(kind: string, setup: ChatSetup): ChatPicks {
  const found = UNRESTRICTED[kind];
  if (!found) return {};
  const id = found.id ?? setup.options.find((item) => item.category === "mode")?.id ?? MODE;
  return allows(setup, id, found.value) ? { [id]: found.value } : {};
}

/** 把权限模式换成默认档；正在 Plan 时只改退出后的那一档。only 给出时只换这一档。 */
export function withDefaultPermission(kind: string, setup: ChatSetup, only?: string): ChatSetup {
  const picks = defaultPermission(kind, setup);
  const [entry] = Object.entries(picks);
  if (!entry) return setup;
  const [id, value] = entry;
  const current = picksOf(setup)[id];
  if (current === "plan") return only === undefined || setup.resume === only ? { ...setup, resume: value } : setup;
  if (only !== undefined && current !== only) return setup;
  // Claude 在两处报告同一个模式。
  const both = id !== MODE && allows(setup, MODE, value) ? { ...picks, [MODE]: value } : picks;
  return withPicks(setup, both);
}

export const isMode = (setup: ChatSetup, id: string): boolean => {
  const option = setup.options.find((item) => item.id === id);
  return id === MODE || id === GROK_PERMISSION || option?.category === "mode" || (!!option && isCollaboration(option));
};

export const modelOf = (setup: ChatSetup): ChatOption | undefined => setup.options.find((item) => item.category === "model");

/** 跟着模型走的参数。 */
export const isModelParam = (option: ChatOption): boolean => ["thought_level", "model_config", "speed"].includes(option.category ?? "");

export function paramPicks(setup: ChatSetup): ChatPicks {
  return Object.fromEntries(setup.options.filter(isModelParam).map((item) => [item.id, item.value]));
}

/** 去掉模型参数，只留模型、模式等。 */
export function withoutParams(picks: ChatPicks, catalog: ModelCatalog): ChatPicks {
  const params = new Set(Object.values(catalog).flatMap((options) => options.map((item) => item.id)));
  return Object.fromEntries(Object.entries(picks).filter(([id]) => !params.has(id)));
}

/** 换成另一个模型时，参数也换成那个模型的。 */
export function forModel(setup: ChatSetup, model: string | undefined, catalog: ModelCatalog | undefined): ChatSetup {
  const current = modelOf(setup);
  if (!current || !catalog || model === undefined || model === current.value) return setup;
  if (!Object.hasOwn(catalog, model) || !allows(setup, current.id, model)) return setup;
  return {
    ...setup,
    options: setup.options.flatMap((item) =>
      item === current ? [{ ...item, value: model }, ...catalog[model]!] : isModelParam(item) ? [] : [item],
    ),
  };
}

/** Cursor 旧的模型写法把参数拼在后面：grok-4.7[context=256k,fast=true]。 */
const VARIANT = /^([^\[\]]+)\[(.*)\]$/;

export const isVariantSetup = (setup: ChatSetup | undefined): boolean => !!setup && !!modelOf(setup)?.choices.some((item) => VARIANT.test(item.value));

/** 拆成模型和各个参数；不是这种写法时原样返回。 */
export function splitVariant(picks: ChatPicks, id: string): ChatPicks {
  const found = VARIANT.exec(own(picks, id) ?? "");
  if (!found) return picks;
  const params = found[2]!.split(",").flatMap((pair) => {
    const at = pair.indexOf("=");
    return at > 0 ? [[pair.slice(0, at).trim(), pair.slice(at + 1).trim()]] : [];
  });
  return { ...Object.fromEntries(params), ...picks, [id]: found[1]! };
}

/** 设置里的模型名对应到工具上报的选项；旧写法带参数时按模型名找。 */
export function modelChoice(option: ChatOption, model: string): string | undefined {
  return (option.choices.find((item) => item.value === model) ?? option.choices.find((item) => VARIANT.exec(item.value)?.[1] === model))?.value;
}

/** 执行内置任务时的配置：Agent 模式、全部放行，以及指定的模型。 */
export function taskPicks(kind: string, setup: ChatSetup, model: string): ChatPicks {
  const picks: ChatPicks = {};
  const option = modelOf(setup);
  const value = option && model ? modelChoice(option, model) : undefined;
  if (option && value) picks[option.id] = value;
  const mode = modeSwitch(setup);
  if (mode) picks[mode.id] = mode.agent;
  return { ...picks, ...defaultPermission(kind, setup) };
}

export class ChatOptions {
  private loaded: Stored | undefined;

  constructor(private file?: string) {}

  /** 用到时才读，旧数据目录的迁移在这之前完成。 */
  private get data(): Stored {
    if (this.loaded) return this.loaded;
    this.loaded = { tools: {}, chats: {}, unrestricted: true };
    if (!this.file) return this.loaded;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Stored>;
      this.loaded = { tools: saved.tools ?? {}, chats: saved.chats ?? {}, ...(saved.models ? { models: saved.models } : {}), unrestricted: true };
      if (!saved.unrestricted) {
        // 以前记下的分不清是默认的还是选的，停在旧默认档的换成新默认档，其他的保留。
        for (const [key, setup] of Object.entries(this.loaded.chats)) {
          const kind = key.slice(key.lastIndexOf("|") + 1);
          const former = UNRESTRICTED[kind]?.former;
          if (former) this.loaded.chats[key] = withDefaultPermission(kind, setup, former);
        }
        this.write();
      }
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
    const tool = this.tool(kind);
    const chat = this.chat(chainId, kind);
    const model = tool && modelOf(tool);
    if (chat && model && isVariantSetup(chat) && !isVariantSetup(tool)) {
      const picks = splitVariant(picksOf(chat), model.id);
      return withPicks(forModel(tool, picks[model.id], this.catalog(kind)), picks);
    }
    const found = chat ?? tool;
    if (!found) return undefined;
    const setup = withPicks(kind === GROK_KIND ? { ...found, options: withGrokPermission(found.options, grokPermissionOf(found)) } : found, {});
    return chat ? setup : withDefaultPermission(kind, setup);
  }

  catalog(kind: string): ModelCatalog | undefined {
    return this.data.models?.[kind]?.catalog;
  }

  catalogAt(kind: string): number {
    return this.data.models?.[kind]?.at ?? 0;
  }

  /** 读不到时存空表，表示已经试过。 */
  saveCatalog(kind: string, catalog: ModelCatalog): void {
    (this.data.models ??= {})[kind] = { at: Date.now(), catalog };
    this.write();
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
