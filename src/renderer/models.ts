// 从对应 CLI 读取当前账号可用的模型，供设置页下拉选择。
import type { Agent } from "../core/gateway/agents";
import { toast } from "./dom";
import { changed } from "./store";

export interface ModelOption {
  id: string;
  name: string;
}

interface ModelState {
  models: ModelOption[];
  error: string;
  loading: boolean;
  loadedAt: number;
}

const RELOAD_MS = 60_000;
const states = new Map<Agent, ModelState>();

const stateOf = (agent: Agent): ModelState => {
  const current = states.get(agent);
  if (current) return current;
  const created = { models: [], error: "", loading: false, loadedAt: 0 };
  states.set(agent, created);
  return created;
};

export const modelsOf = (agent: Agent): ModelOption[] => stateOf(agent).models;
export const modelsError = (agent: Agent): string => stateOf(agent).error;
export const modelsLoading = (agent: Agent): boolean => stateOf(agent).loading;
export const modelsStamp = (agent: Agent): string => {
  const state = stateOf(agent);
  return `${agent}:${state.loading}:${state.loadedAt}:${state.error}:${state.models.map((item) => item.id).join(",")}`;
};

/** 读取某个工具的模型列表；轮询重绘时自动限频。 */
export function loadModels(agent: Agent, force = false): void {
  const state = stateOf(agent);
  if (state.loading || (!force && Date.now() - state.loadedAt < RELOAD_MS)) return;
  state.loading = true;
  void window.cage
    .api<{ models: ModelOption[] }>("POST", "/models", { agent })
    .then((value) => {
      state.models = value.models ?? [];
      state.error = "";
    })
    .catch((err: Error) => {
      state.error = err.message;
      if (force) toast(err.message);
    })
    .finally(() => {
      state.loading = false;
      state.loadedAt = Date.now();
      changed();
    });
}

/** 下拉选项：工具默认模型、CLI 返回的列表，以及当前已保存但不在列表里的模型。 */
export function modelChoices(agent: Agent, current: string): [string, string][] {
  const options: [string, string][] = [["", "工具默认模型"]];
  const seen = new Set<string>([""]);
  for (const item of modelsOf(agent)) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    options.push([item.id, item.name === item.id ? item.id : `${item.name}（${item.id}）`]);
  }
  if (current && !seen.has(current)) options.push([current, current]);
  return options;
}
