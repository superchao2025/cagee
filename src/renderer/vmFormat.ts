// 虚拟机页用到的格式化和搜索匹配，不依赖 DOM。

export function bytes(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.round(value)} B`;
}

export function pct(used: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (used / total) * 100));
}

export function tone(value: number): string {
  if (value >= 95) return "danger";
  if (value >= 80) return "warn";
  return "";
}

export function uptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes) return `${minutes} 分钟`;
  return `${total} 秒`;
}

export function duration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分钟`;
  if (total < 86400) return `${Math.floor(total / 3600)} 小时`;
  return `${Math.floor(total / 86400)} 天`;
}

const STATES: Record<string, string> = {
  R: "运行中",
  S: "休眠",
  D: "等待 IO",
  Z: "僵尸",
  T: "已停止",
  t: "调试暂停",
  I: "空闲",
  X: "已退出",
};

export function procState(code: string): string {
  if (!code) return "—";
  const name = STATES[code];
  return name ? `${name}（${code}）` : code;
}

/** 空格分开的多个关键词需要同时命中。 */
export const searchTerms = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

export const matchTerms = (haystack: string, terms: string[]): boolean => {
  if (!terms.length) return true;
  const hay = haystack.toLowerCase();
  return terms.every((term) => hay.includes(term));
};

/** 把文本切成命中和未命中的片段，供高亮使用。 */
export function highlightParts(text: string, terms: string[]): { text: string; hit: boolean }[] {
  const lower = text.toLowerCase();
  if (!terms.length || lower.length !== text.length) return [{ text, hit: false }];
  const marked = new Array<boolean>(text.length).fill(false);
  for (const term of terms) {
    for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) marked.fill(true, at, at + term.length);
  }
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = parts[parts.length - 1];
    if (last && last.hit === marked[i]) last.text += text[i];
    else parts.push({ text: text[i]!, hit: marked[i]! });
  }
  return parts;
}

/** 进程名后面附带的命令参数，用来区分同名的 sh、node 等进程。 */
export function commandHint(name: string, command: string): string {
  const text = command.trim();
  if (!text || text === name || text === `[${name}]`) return "";
  const [first = "", ...rest] = text.split(/\s+/);
  const base = first.replace(/:$/, "").split("/").pop() ?? first;
  if (base === name || base.startsWith(name)) return rest.join(" ");
  // 进程名最长 15 个字符，被截断时从被截的那个词开始显示。
  if (text.startsWith(name)) return text.slice(text[name.length] === " " ? name.length : name.lastIndexOf(" ") + 1).trim();
  return text;
}

/** 没有关联会话的监督进程（图文对话、登录）也能从命令行认出工具。 */
export function runnerTool(command: string): string {
  if (!/(?:^|\/)run\.js(?:\s|$)/.test(command)) return "";
  if (/(?:^|\s)--cli(?:\s+|=)grok(?:\s|$)/.test(command)) return "grok";
  return /(?:^|\s)--agent(?:\s+|=)(claude|cursor|codex)(?:\s|$)/.exec(command)?.[1] ?? "";
}

export function runnerPurpose(command: string): string {
  if (/(?:^|\s)--acp(?:\s|$)/.test(command)) return "图文对话";
  if (/(?:^|\s)--login(?:\s|$)/.test(command)) return "账号登录";
  return "";
}

/** 曲线上的点：固定窗口、靠右对齐，采样不足时不把几条数据拉满整张图。 */
export function chartPoints(values: number[], slots: number, peak: number, width: number, height: number): [number, number][] {
  const span = Math.max(slots, values.length, 2) - 1;
  const offset = span - (values.length - 1);
  return values.map((value, index) => [
    ((offset + index) / span) * width,
    height - 1 - (Math.min(peak, Math.max(0, value)) / (peak || 1)) * (height - 3),
  ]);
}

/** 指针横坐标（0–1）对应的采样下标；落在空白处返回 -1。 */
export function chartIndex(ratio: number, count: number, slots: number): number {
  if (count < 2) return -1;
  const span = Math.max(slots, count, 2) - 1;
  const index = Math.round(ratio * span) - (span - (count - 1));
  if (index < 0) return -1;
  return Math.min(count - 1, index);
}
