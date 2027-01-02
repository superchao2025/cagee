// 工作流的全文：进度事件里只有 400 字的预览，全文从虚拟机的 journal 里读，另存起来，条目里只留摘要和引用。
import { createHash } from "node:crypto";
import { excerpt } from "./chatGroups";
import type { JournalQuery } from "./chatTaskEvents";
import { defined, fieldsOf, fillTexts, numberOf, resultText, textOf, type AgentTexts, type ChatWorkflow, type Fields, type StoredText } from "./chatTasks";

/** 这么短的直接留在条目里。 */
const INLINE_LIMIT = 600;
const HEAD_LIMIT = 400;
/** 总结果留一段在条目里，换工具交接时用。 */
const TOTAL_INLINE = 4_000;

function fullText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? textOf(value) : JSON.stringify(value);
}

/** 攒一批要另存的全文。 */
export class TextStash {
  readonly texts: Record<string, string> = {};

  constructor(readonly enabled = true) {}

  put(value: unknown, total = false): StoredText | undefined {
    const text = fullText(value);
    if (text === undefined) return undefined;
    if (text.length <= INLINE_LIMIT) return { text };
    if (!this.enabled) return { text: resultText(value, total ? 50_000 : 4_000)! };
    const ref = createHash("sha256").update(text).digest("hex").slice(0, 32);
    this.texts[ref] = text;
    return { text: total ? resultText(value, TOTAL_INLINE)! : `${text.slice(0, HEAD_LIMIT)}…`, ref, ...defined({ brief: excerpt(text) || undefined }) };
  }
}

export type SaveTexts = (texts: Record<string, string>) => Promise<unknown>;

/** 先把全文存好再交出引用；存不了就退回截短的内联内容。 */
export async function stash<T>(build: (stash: TextStash) => T, save: SaveTexts, log: (err: unknown) => void): Promise<{ value: T; stored: boolean }> {
  const batch = new TextStash();
  const value = build(batch);
  if (!Object.keys(batch.texts).length) return { value, stored: true };
  try {
    await save(batch.texts);
    return { value, stored: true };
  } catch (err) {
    log(err);
    return { value: build(new TextStash(false)), stored: false };
  }
}

/** 把运行记录里的全文换成引用。 */
export function stashRun(raw: unknown, batch: TextStash): Fields {
  const run = fieldsOf(raw);
  if (!Object.keys(run).length) return run;
  const rows = Array.isArray(run.workflowProgress)
    ? run.workflowProgress.map((item) => {
        const { result, prompt, ...row } = fieldsOf(item);
        if (row.type !== "workflow_agent") return item;
        const done = batch.put(result);
        const asked = batch.put(prompt);
        return {
          ...row,
          ...defined({ result: done?.text, resultRef: done?.ref, resultBrief: done?.brief, prompt: asked?.text, promptRef: asked?.ref }),
        };
      })
    : run.workflowProgress;
  const total = batch.put(run.result, true);
  return { ...run, workflowProgress: rows, result: total?.text, ...defined({ resultRef: total?.ref, resultBrief: total?.brief }), full: batch.enabled && run.full === true };
}

export interface JournalTexts {
  offset?: number;
  agents: Map<string, AgentTexts>;
  total?: StoredText;
}

export function stashJournal(raw: unknown, batch: TextStash): JournalTexts {
  const data = fieldsOf(raw);
  const agents = new Map<string, AgentTexts>();
  const add = (id: string, part: AgentTexts) => agents.set(id, { ...agents.get(id), ...part });
  for (const [id, value] of Object.entries(fieldsOf(data.results))) {
    const result = batch.put(value);
    if (result) add(id, { result });
  }
  for (const [id, value] of Object.entries(fieldsOf(data.prompts))) {
    const prompt = batch.put(value);
    if (prompt) add(id, { prompt });
  }
  return { agents, ...defined({ offset: numberOf(data.offset), total: batch.put(data.total, true) }) };
}

export interface FollowerDeps {
  read: (query: JournalQuery) => Promise<unknown>;
  save: SaveTexts;
  /** 这个工作流现在的样子；已经结束或对话关了时返回 undefined。 */
  current: () => ChatWorkflow | undefined;
  update: (workflow: ChatWorkflow) => void;
  log: (err: unknown) => void;
  waitMs?: number;
  retryMs?: number;
}

const TRIES = 3;

/** 跟着一个运行中的工作流，代理开始或完成时去补全文。挨得近的合成一次读。 */
export class JournalFollower {
  private offset = 0;
  /** 读到了、进度里可能还没报完成的结果。 */
  private known = new Map<string, AgentTexts>();
  private tries = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private busy = false;
  private again = false;

  constructor(private readonly deps: FollowerDeps) {}

  private missing(workflow: ChatWorkflow): { results: string[]; prompts: string[] } {
    const open = (key: string) => (this.tries.get(key) ?? 0) < TRIES;
    const results: string[] = [];
    const prompts: string[] = [];
    for (const agent of workflow.agents) {
      if (!agent.id || agent.state === "queued") continue;
      const known = this.known.get(agent.id);
      if (agent.state === "done" && !agent.resultRef && !known?.result && open(`r:${agent.id}`)) results.push(agent.id);
      if (!agent.promptRef && !known?.prompt && open(`p:${agent.id}`)) prompts.push(agent.id);
    }
    return { results, prompts };
  }

  /** 进度变了。 */
  poke(): void {
    const workflow = this.deps.current();
    if (!workflow?.runId) return;
    this.fill(workflow);
    if (this.busy) {
      this.again = true;
      return;
    }
    const { results, prompts } = this.missing(workflow);
    if (results.length || prompts.length) this.later(this.deps.waitMs ?? 800);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private fill(workflow: ChatWorkflow): void {
    if (!this.known.size) return;
    const next = fillTexts(workflow, this.known);
    if (next !== workflow) this.deps.update(next);
  }

  private later(ms: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.load();
    }, ms);
    this.timer.unref?.();
  }

  private async load(): Promise<void> {
    const workflow = this.deps.current();
    if (!workflow?.runId) return;
    const { results, prompts } = this.missing(workflow);
    if (!results.length && !prompts.length) return;
    const keys = [...results.map((id) => `r:${id}`), ...prompts.map((id) => `p:${id}`)];
    for (const key of keys) this.tries.set(key, (this.tries.get(key) ?? 0) + 1);
    this.busy = true;
    this.again = false;
    try {
      const raw = await this.deps.read({ runId: workflow.runId, ...defined({ dir: workflow.transcriptDir }), offset: this.offset, prompts });
      const { value } = await stash((batch) => stashJournal(raw, batch), this.deps.save, this.deps.log);
      this.offset = value.offset ?? this.offset;
      for (const [id, texts] of value.agents) this.known.set(id, { ...this.known.get(id), ...texts });
    } catch (err) {
      this.deps.log(err);
    } finally {
      this.busy = false;
    }
    const now = this.deps.current();
    if (!now) return;
    this.fill(now);
    const left = this.missing(now);
    if (!left.results.length && !left.prompts.length) return;
    // 记录可能比进度事件晚一点落盘。
    this.later(this.again ? (this.deps.waitMs ?? 800) : (this.deps.retryMs ?? 3_000));
  }
}
