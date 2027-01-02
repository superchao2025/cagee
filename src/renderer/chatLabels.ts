// 工具上报的可选项是英文的，这里给出中文名称和说明；认不出的保持原样。
export interface OptionLabel {
  label: string;
  hint: string;
}

interface Described {
  id: string;
  name: string;
  category?: string;
}

const MODEL: OptionLabel = { label: "模型", hint: "回复这条对话用的模型" };
const MODE: OptionLabel = { label: "权限模式", hint: "改文件、执行命令前是否需要你确认" };
const EFFORT: OptionLabel = { label: "推理强度", hint: "越高想得越久，用量也越多" };
const SPEED: OptionLabel = { label: "快速模式", hint: "回复更快，用量更高；仅部分模型支持" };

const BY_ID: Record<string, OptionLabel> = {
  ultracode: { label: "动态工作流", hint: "每个任务都走动态工作流，耗时和用量更高" },
  agent: { label: "角色", hint: "主对话使用的自定义 agent" },
  effort: EFFORT,
  reasoning: EFFORT,
  reasoning_effort: EFFORT,
  thinking: { label: "思考", hint: "回复前是否先思考" },
  context: { label: "上下文长度", hint: "模型一次能看到的内容，越大用量越高" },
  fast: SPEED,
};

const BY_CATEGORY: Record<string, OptionLabel> = {
  model: MODEL,
  mode: MODE,
  permission_mode: MODE,
  thought_level: EFFORT,
  speed: SPEED,
  collaboration_mode: { label: "协作模式", hint: "直接动手，还是先给出计划" },
};

const VALUES: Record<string, string> = {
  default: "默认",
  on: "开",
  off: "关",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  "extra high": "超高",
  "very high": "超高",
  max: "最高",
  maximum: "最高",
  ultra: "极限",
  persistent: "持续",
  none: "无",
  agent: "直接执行",
  ask: "只问不改",
  standard: "标准",
  fast: "快速",
  ultrafast: "极速",
  manual: "每次询问",
  "accept edits": "自动接受修改",
  plan: "只做计划",
  auto: "自动判断",
  "bypass permissions": "全部放行",
  "read-only": "只读",
  "workspace access": "工作区内放行",
  "auto review": "自动审查",
  "full access": "完全访问",
};

export const modeLabel = MODE;

export const optionLabel = (option: Described): OptionLabel =>
  BY_ID[option.id] ?? BY_CATEGORY[option.category ?? ""] ?? { label: option.name, hint: option.name };

const normalize = (text: string): string => text.trim().toLowerCase().replace(/[\s_-]+/g, " ");

// 各工具对“默认”的叫法不同：Default、Default (recommended)、Cursor 的 Auto 等。
const DEFAULT_NAME = /^(?:(?:model |system )?default(?: (?:model|effort))?|recommended|auto|automatic)(?: ?[(（].*[)）])?$/;
const DEFAULT_VALUE = /^(?:default|recommended|auto)(?:\[.*\])?$/i;
const DEFAULT_SUFFIX = /\s*[(（](?:default|recommended)[)）]$/i;

/** 模型和推理强度的默认项统一叫“默认”；其余模型名称不翻译。 */
export function choiceName(raw: string, category?: string, value = ""): string {
  // Cursor 的名称里有时夹着零宽字符。
  const name = raw.replace(/[\u200b-\u200d\ufeff]/g, "");
  // 快速模式只有开关两档时统一叫开、关。
  if (category === "speed" && (value === "true" || value === "false")) return value === "true" ? "开" : "关";
  const key = normalize(name);
  if (category === "model" || category === "thought_level") {
    if (DEFAULT_NAME.test(key) || DEFAULT_VALUE.test(value)) return "默认";
    if (DEFAULT_SUFFIX.test(name)) return `${choiceName(name.replace(DEFAULT_SUFFIX, ""), category, value)}（默认）`;
    if (category === "model") return name;
    return VALUES[key] ?? VALUES[normalize(value)] ?? name;
  }
  return VALUES[name.toLowerCase()] ?? name;
}

/** 有的工具不标 category，按 id 认出推理强度。 */
export const choiceCategory = (option: Described): string | undefined => {
  const label = optionLabel(option);
  return label === EFFORT ? "thought_level" : label === SPEED ? "speed" : option.category;
};
