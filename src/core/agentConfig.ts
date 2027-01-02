// 虚拟机里的 cagemate-config：只开放白名单内的配置，修改前由桌面端确认。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config";
import { AGENTS, agentSlug, isAgent, parseAgent } from "./gateway/policy";
import {
  addProjectGroup,
  listProjectPaths,
  moveProjectToGroup,
  projectAliasOf,
  removeProjectGroup,
  renameProjectGroup,
  resolveProjectGroup,
  setProjectAlias,
  syncProjectTree,
  type ProjectTreeNode,
} from "./projectGroups";
import {
  ACTION_TITLE,
  defaultPrompt,
  isK8sStage,
  isQuickAction,
  k8sStageOf,
  listedK8sEnvs,
  LOW_MODEL,
  MODEL_NAME,
  promptError,
  type K8sEnv,
  type QuickAction,
} from "./quickActions";

/** 确认框要能完整显示改动内容。 */
export const CONFIRM_VALUE_MAX = 4000;

export const CONFIG_USAGE = `用法：
  cagemate-config show
  cagemate-config show prompt <操作>
  cagemate-config set quick <claude|codex|grok> [模型]
  cagemate-config set prompt <操作> <内容>
  cagemate-config reset prompt <操作>
  cagemate-config set context <内容>              会话通用说明，传 "" 清空
  cagemate-config set switch <ask|off>            额度用完时弹框确认或不切换
  cagemate-config set handoff <claude,codex,grok>
  cagemate-config k8s save <名称> [--stage 测试|预发|生产] [--kubeconfig <Mac 上的文件路径>]
  cagemate-config k8s remove <名称>
  cagemate-config group add <名称> [--in 分组]
  cagemate-config group rename <分组> <新名称>
  cagemate-config group remove <分组>
  cagemate-config group move <项目目录> [分组]
  cagemate-config alias <项目目录> [别名|--clear]
操作：${Object.keys(ACTION_TITLE).join("、")}`;

/** 写进通用 Agent 工作目录的说明。 */
export const GENERAL_AGENT_GUIDE = [
  "# 通用 Agent",
  "",
  "这里是 Cagemate 的通用 Agent，工作目录不属于任何项目，用来处理 Cagemate 自身的配置和杂项任务。不要把这个目录当作项目来分析。",
  "",
  "## 修改 Cagemate 配置",
  "",
  "用 cagemate-config 查看和修改配置，不要直接改虚拟机或各工具里的文件。",
  "",
  "```",
  CONFIG_USAGE,
  "```",
  "",
  "- 修改前先执行 cagemate-config show 查看当前值，只改用户要求的部分。",
  "- 每次修改都要用户在 Cagemate 弹框里点“允许”。命令会一直等到用户选择，执行时把超时设到 10 分钟；命令超时或中断后改动不会生效。",
  "- 一次只提交一个改动，等上一个命令返回后再执行下一个。",
  "- 用户拒绝后不要换个方式重试。",
  "- MCP 服务用 cagemate-mcp 管理。网络出口、共享目录、增删项目、设备与 Docker、虚拟机资源和账号不能在这里改，请用户到 Cagemate 界面操作。",
].join("\n");

export interface ConfigChange {
  title: string;
  /** 确认框里逐项列出的改动。 */
  lines: string[];
  /** 按给定的配置算出补丁；确认后用最新配置再算一次。 */
  patch(config: Config): Partial<Config>;
}

export type ConfigCommand = { output: string } | { change: ConfigChange };

const usage = (): Error => new Error(CONFIG_USAGE);

const change = (title: string, lines: string[], patch: ConfigChange["patch"]): ConfigCommand => ({ change: { title, lines, patch } });

const treeOf = (config: Config): ProjectTreeNode[] => syncProjectTree(config.projectTree, config.workspaces);

function actionOf(value: string | undefined): QuickAction {
  if (!isQuickAction(value)) throw new Error(`操作应为：${Object.keys(ACTION_TITLE).join("、")}`);
  return value;
}

function checkLength(text: string): string {
  if (text.length > CONFIRM_VALUE_MAX) throw new Error(`内容超过 ${CONFIRM_VALUE_MAX} 个字符，确认框显示不全，请让用户到 Cagemate 设置页修改`);
  return text;
}

const promptText = (config: Config, action: QuickAction): string =>
  config.quickPrompts[action] ?? defaultPrompt(action, config.hostBridge.hostBuild);

function projectLines(nodes: ProjectTreeNode[], indent = "  "): string[] {
  return nodes.flatMap((node) => {
    if (node.type === "project") return [`${indent}${node.alias ? `${node.alias}  ${node.path}` : node.path}`];
    return [`${indent}分组 ${node.name}`, ...projectLines(node.children, `${indent}  `)];
  });
}

function summary(config: Config): string {
  const envs = listedK8sEnvs(config.k8sEnvs).map((env) => `  ${env.name}（${k8sStageOf(env)}）${env.kubeconfig}`);
  const prompts = (Object.keys(ACTION_TITLE) as QuickAction[]).map(
    (action) => `  ${action} ${ACTION_TITLE[action]}：${config.quickPrompts[action] ? "已修改" : "默认"}`,
  );
  const projects = projectLines(treeOf(config));
  return [
    `快捷任务：${agentSlug(config.quickTasks.agent)} ${config.quickTasks.model}`.trimEnd(),
    `额度用完：${config.switchMode}`,
    `接力顺序：${config.handoffOrder.map(agentSlug).join(",")}`,
    "会话通用说明：",
    config.sessionContext.trim() || "  （空）",
    "k8s 环境：",
    ...(envs.length ? envs : ["  （无）"]),
    "项目与分组：",
    ...(projects.length ? projects : ["  （无）"]),
    "提示词（cagemate-config show prompt <操作> 查看全文）：",
    ...prompts,
  ].join("\n");
}

function setCommand(config: Config, [key, ...rest]: string[]): ConfigCommand {
  if (key === "quick") {
    const [kind = "", model] = rest;
    const agent = parseAgent(kind);
    if (!agent || rest.length > 2) throw usage();
    const next = model ?? LOW_MODEL[agent];
    if (!MODEL_NAME.test(next)) throw new Error("模型名无效");
    return change("修改快捷任务的工具和模型", [`当前：${agentSlug(config.quickTasks.agent)} ${config.quickTasks.model}`, `改为：${agentSlug(agent)} ${next}`], () => ({
      quickTasks: { agent, model: next },
    }));
  }
  if (key === "prompt") {
    const action = actionOf(rest[0]);
    const text = rest.slice(1).join(" ").trim();
    if (!text) throw new Error("请给出提示词内容；恢复默认用 cagemate-config reset prompt");
    const error = promptError(text);
    if (error) throw new Error(error);
    checkLength(text);
    return change(`修改提示词：${ACTION_TITLE[action]}`, [text], (latest) => ({
      // 和默认值一样就不存，以后跟着默认值更新。
      quickPrompts: { [action]: text === defaultPrompt(action, latest.hostBridge.hostBuild).trim() ? "" : text },
    }));
  }
  if (key === "context") {
    if (!rest.length) throw usage();
    const text = checkLength(rest.join(" ").trim());
    return change("修改会话通用说明", [text || "（清空）"], () => ({ sessionContext: text }));
  }
  if (key === "switch") {
    const [mode] = rest;
    if (rest.length !== 1 || (mode !== "ask" && mode !== "off")) throw usage();
    return change("修改额度用完时的处理", [`当前：${config.switchMode}`, `改为：${mode}`], () => ({ switchMode: mode }));
  }
  if (key === "handoff") {
    const order = rest.join(",").split(",").map((item) => item.trim()).filter(Boolean).map((item) => parseAgent(item) ?? item);
    if (order.length !== AGENTS.length || new Set(order).size !== AGENTS.length || !order.every(isAgent)) {
      throw new Error("接力顺序必须包含 claude、codex、grok 且不重复");
    }
    return change("修改接力顺序", [`当前：${config.handoffOrder.map(agentSlug).join(",")}`, `改为：${order.map(agentSlug).join(",")}`], () => ({ handoffOrder: order }));
  }
  throw usage();
}

/** `--名称 值` 形式的参数；其他写法报错。 */
function flags(args: string[], allowed: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]!.replace(/^--/, "");
    const value = args[i + 1];
    if (!args[i]!.startsWith("--") || !allowed.includes(name) || value === undefined) throw usage();
    result[name] = value;
  }
  return result;
}

function kubeconfigPath(value: string): string {
  const file = value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(file) || !fs.existsSync(file)) throw new Error(`Mac 上找不到 kubeconfig 文件：${value}`);
  return file;
}

function k8sCommand(config: Config, [action, name = "", ...rest]: string[]): ConfigCommand {
  if (!name.trim()) throw usage();
  const existing = config.k8sEnvs.find((env) => env.name === name);
  if (action === "remove" && !rest.length) {
    if (!existing) throw new Error(`没有名为 ${name} 的部署环境`);
    return change("删除部署环境", [`名称：${name}`, `kubeconfig：${existing.kubeconfig}`], (latest) => ({
      k8sEnvs: latest.k8sEnvs.filter((env) => env.name !== name),
    }));
  }
  if (action !== "save") throw usage();
  const { stage, kubeconfig } = flags(rest, ["stage", "kubeconfig"]);
  if (stage !== undefined && !isK8sStage(stage)) throw new Error("环境类型只能是测试、预发或生产");
  if (!existing && (!stage || !kubeconfig)) throw new Error("新增部署环境需要同时给出 --stage 和 --kubeconfig");
  if (existing && !stage && !kubeconfig) throw usage();
  const file = kubeconfig === undefined ? undefined : kubeconfigPath(kubeconfig);
  const id = randomUUID();
  return change(
    existing ? "修改部署环境" : "添加部署环境",
    [`名称：${name}`, `类型：${stage ?? k8sStageOf(existing!)}`, `kubeconfig：${file ?? existing!.kubeconfig}`],
    (latest) => {
      const old = latest.k8sEnvs.find((env) => env.name === name);
      const next: K8sEnv = {
        ...(old ?? { id, name, context: "", namespace: "", profile: "", projectProfiles: {}, kubeconfig: "", stage: "" }),
        ...(stage ? { stage } : {}),
        ...(file ? { kubeconfig: file } : {}),
      };
      return { k8sEnvs: old ? latest.k8sEnvs.map((env) => (env.id === old.id ? next : env)) : [...latest.k8sEnvs, next] };
    },
  );
}

/** 参数里的目录对应到已添加的项目。 */
function projectPath(config: Config, cwd: string, dir: string): string {
  const target = path.resolve(cwd, dir);
  const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
  const paths = listProjectPaths(treeOf(config));
  const found = [real, target].find((item) => paths.includes(item));
  if (!found) throw new Error(`${dir} 还不是项目目录`);
  return found;
}

/** 分组和别名只改项目树，项目列表原样带上。 */
const treePatch = (edit: (tree: ProjectTreeNode[]) => ProjectTreeNode[]) => (config: Config) => ({
  workspaces: config.workspaces,
  projectTree: edit(treeOf(config)),
});

function groupCommand(config: Config, cwd: string, [action, ...rest]: string[]): ConfigCommand {
  if (action === "add") {
    const at = rest.indexOf("--in");
    const parent = at >= 0 ? rest[at + 1] : undefined;
    const name = rest.filter((_, index) => at < 0 || (index !== at && index !== at + 1)).join(" ").trim();
    if (!name || (at >= 0 && !parent)) throw usage();
    return change(
      "新建项目分组",
      [`名称：${name}`, ...(parent ? [`上级分组：${parent}`] : [])],
      treePatch((tree) => addProjectGroup(tree, name, parent ? resolveProjectGroup(tree, parent).id : undefined)),
    );
  }
  if (action === "rename") {
    const [query = "", ...parts] = rest;
    const name = parts.join(" ").trim();
    if (!query || !name) throw usage();
    const { id, label } = resolveProjectGroup(treeOf(config), query);
    return change("重命名项目分组", [`分组：${label}`, `新名称：${name}`], treePatch((tree) => renameProjectGroup(tree, id, name)));
  }
  if (action === "remove") {
    const { id, label } = resolveProjectGroup(treeOf(config), rest.join(" "));
    return change("解散项目分组", [`分组：${label}`, "里面的项目和子分组回到上一层"], treePatch((tree) => removeProjectGroup(tree, id)));
  }
  if (action === "move") {
    const [dir, ...parts] = rest;
    if (!dir) throw usage();
    const project = projectPath(config, cwd, dir);
    const query = parts.join(" ").trim();
    const group = query ? resolveProjectGroup(treeOf(config), query) : undefined;
    return change(
      "移动项目",
      [`项目：${project}`, group ? `移到分组：${group.label}` : "移出分组"],
      treePatch((tree) => moveProjectToGroup(tree, project, group?.id)),
    );
  }
  throw usage();
}

function aliasCommand(config: Config, cwd: string, [dir, ...rest]: string[]): ConfigCommand {
  if (!dir) throw usage();
  const project = projectPath(config, cwd, dir);
  const current = projectAliasOf(treeOf(config), project);
  if (!rest.length) return { output: current || "（没有别名）" };
  const alias = rest.length === 1 && rest[0] === "--clear" ? "" : rest.join(" ").trim();
  return change(
    "修改项目别名",
    [`项目：${project}`, `当前：${current || "（无）"}`, `改为：${alias || "（无）"}`],
    treePatch((tree) => setProjectAlias(tree, project, alias)),
  );
}

export function configCommand(config: Config, args: string[], cwd: string): ConfigCommand {
  const [command, ...rest] = args;
  if (!command || command === "help" || command === "--help" || command === "-h") return { output: CONFIG_USAGE };
  if (command === "show") {
    if (!rest.length) return { output: summary(config) };
    if (rest.length === 2 && rest[0] === "prompt") return { output: promptText(config, actionOf(rest[1])) };
    throw usage();
  }
  if (command === "set") return setCommand(config, rest);
  if (command === "reset" && rest.length === 2 && rest[0] === "prompt") {
    const action = actionOf(rest[1]);
    return change(`恢复默认提示词：${ACTION_TITLE[action]}`, ["改过的提示词会被删除。"], () => ({ quickPrompts: { [action]: "" } }));
  }
  if (command === "k8s") return k8sCommand(config, rest);
  if (command === "group") return groupCommand(config, cwd, rest);
  if (command === "alias") return aliasCommand(config, cwd, rest);
  throw usage();
}
