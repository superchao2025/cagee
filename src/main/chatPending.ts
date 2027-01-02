// 没做完的对话：排队的消息和正在进行的那一轮。写在磁盘上，应用重启后接着处理。
import fs from "node:fs";
import path from "node:path";
import type { ChatFile } from "../core/chats";
import type { Agent } from "../core/gateway/policy";
import type { SessionCli } from "../core/sessions";
import type { ChatPicks } from "./chatOptions";
import type { ChatSend } from "./chats";

/** 正在进行的一轮；正常结束时删掉，留下来的就是被中断的。 */
export interface PendingTurn {
  agent: Agent;
  cli?: SessionCli;
  cwd: string;
  /** 用户发起的那一轮在历史里的位置和时间。 */
  seq: number;
  at: number;
  /** 最近一次尝试的位置；自动续接过时在 seq 之后。 */
  last: number;
  /** 原来的消息已经交给工具。 */
  sent: boolean;
  /** 连续自动续接却没有进展的次数。 */
  attempts: number;
  /** 这一轮在执行计划。 */
  execute?: { seq: number; at: number };
  /** 正停下来等用户确认计划或回答问题。 */
  asking?: boolean;
  /** 工具启动前选好、还没套用的配置。 */
  picks?: ChatPicks;
  resume?: string;
  /** 这一轮是内置任务，发出前要套用的模型。 */
  taskModel?: string;
}

export interface PendingQueue {
  /** files 是附件的实际路径，重启后要重新登记。 */
  items: { id: string; message: ChatSend; files?: ChatFile[] }[];
  paused: boolean;
  error?: string;
}

export interface PendingChat {
  turn?: PendingTurn;
  queue?: PendingQueue;
}

const NAME = /^[\w-]+$/;

/** 每段对话一个文件，带图片的队列不会跟着别的对话反复重写。没有目录时只放在内存里。 */
export class ChatPending {
  private loaded: Map<string, PendingChat> | undefined;
  private frozen = false;

  constructor(private dir?: string) {}

  /** 用到时才读，旧数据目录的迁移在这之前完成。 */
  private get data(): Map<string, PendingChat> {
    if (this.loaded) return this.loaded;
    this.loaded = new Map();
    if (!this.dir) return this.loaded;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return this.loaded;
    }
    for (const name of names) {
      const chainId = name.endsWith(".json") ? name.slice(0, -5) : "";
      if (!NAME.test(chainId)) continue;
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")) as PendingChat;
        const turn = saved?.turn && Number.isInteger(saved.turn.seq) && typeof saved.turn.agent === "string" ? saved.turn : undefined;
        const items = Array.isArray(saved?.queue?.items) ? saved.queue.items.filter((item) => item?.id && item.message?.agent) : [];
        const queue = items.length ? { ...saved.queue!, items } : undefined;
        if (turn || queue) this.loaded.set(chainId, { turn, queue });
      } catch {
        // 坏掉的记录跳过。
      }
    }
    return this.loaded;
  }

  get enabled(): boolean {
    return !!this.dir;
  }

  all(): [string, PendingChat][] {
    return [...this.data];
  }

  get(chainId: string): PendingChat | undefined {
    return this.data.get(chainId);
  }

  set(chainId: string, patch: PendingChat): void {
    if (!this.dir || this.frozen || !NAME.test(chainId)) return;
    const before = this.data.get(chainId);
    const next = { ...before, ...patch };
    if (!before && !next.turn && !next.queue) return;
    const file = path.join(this.dir, `${chainId}.json`);
    try {
      if (!next.turn && !next.queue) {
        this.data.delete(chainId);
        fs.rmSync(file, { force: true });
        return;
      }
      this.data.set(chainId, next);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // 写不进磁盘时这次运行照常进行。
    }
  }

  /** 退出应用时定格，随后关掉进程的动作不能把记录清掉。 */
  freeze(): void {
    this.frozen = true;
  }
}
