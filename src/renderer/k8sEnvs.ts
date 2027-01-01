// 设置页：维护生产、预发、线上三套 k8s 部署环境。
import type { Status } from "../core/daemon";
import { isK8sEnvName, K8S_ENV_NAMES, listedK8sEnvs, type K8sEnv } from "../core/quickActions";
import { askConfirm, dialog, h, heading, iconButton, toast } from "./dom";
import { act, editConfig } from "./store";

function envForm(name: string, env?: K8sEnv): void {
  const input = (value: string, placeholder: string) => h("input", { value, placeholder });
  const kubeconfig = input(env?.kubeconfig ?? "", "kubeconfig 文件的完整路径");
  const context = input(env?.context ?? "", "留空用文件的当前 context");
  const namespace = input(env?.namespace ?? "", "留空按项目的部署清单");
  const profile = input(env?.profile ?? "", "如 prod");
  const pick = h("button", {
    type: "button",
    textContent: "选择文件",
    onclick: () =>
      void window.cage.pickKubeconfig().then((file) => {
        if (file) kubeconfig.value = file;
      }),
  });
  const field = (label: string, ...nodes: HTMLElement[]) =>
    h("label", { class: "field" }, h("span", { class: "field-label", textContent: label }), h("span", {}, ...nodes));

  const save = async () => {
    const next: K8sEnv = {
      id: env?.id ?? crypto.randomUUID(),
      name,
      kubeconfig: kubeconfig.value.trim(),
      context: context.value.trim(),
      namespace: namespace.value.trim(),
      profile: profile.value.trim(),
      projectProfiles: env?.projectProfiles ?? {},
    };
    try {
      await editConfig((config) => ({
        k8sEnvs: config.k8sEnvs.some((item) => item.id === next.id || item.name === name)
          ? config.k8sEnvs.map((item) => (item.id === next.id || item.name === name ? next : item))
          : [...config.k8sEnvs, next],
      }));
    } catch (err) {
      toast((err as Error).message);
      return;
    }
    close();
    await act(() => undefined);
  };

  const close = dialog(
    env ? `修改${name}` : `配置${name}`,
    h(
      "div",
      { class: "env-form" },
      field("名称", h("span", { textContent: name })),
      field("kubeconfig", kubeconfig, pick),
      field("context", context),
      field("namespace", namespace),
      field("应用 profile", profile),
    ),
    [
      h("button", { type: "button", textContent: "取消", onclick: () => close() }),
      h("button", { type: "button", class: "primary", textContent: "保存", onclick: () => void save() }),
    ],
  );
  kubeconfig.focus();
}

async function clearEnv(env: K8sEnv): Promise<void> {
  const title = isK8sEnvName(env.name) ? "清除环境" : "删除环境";
  const action = isK8sEnvName(env.name) ? "清除" : "删除";
  if (!(await askConfirm(title, [`${action}环境“${env.name}”的配置？kubeconfig 文件本身不会删除。`], action))) return;
  await act(() => editConfig((config) => ({ k8sEnvs: config.k8sEnvs.filter((item) => item.id !== env.id) })));
}

function envRow(name: string, env?: K8sEnv): HTMLElement {
  const detail = env ? [env.profile, env.namespace, env.kubeconfig].filter(Boolean).join(" · ") : "未配置";
  return h(
    "div",
    { class: "workspace" },
    h(
      "span",
      { title: env?.kubeconfig ?? "" },
      h("strong", { textContent: name }),
      h("span", { class: "muted", textContent: ` ${detail}` }),
    ),
    h(
      "span",
      { class: "env-actions" },
      h("button", { type: "button", textContent: env ? "修改" : "配置", onclick: () => envForm(name, env) }),
      env && iconButton("trash", isK8sEnvName(name) ? "清除环境" : "删除环境", () => void clearEnv(env)),
    ),
  );
}

export function k8sEnvCard(status: Status): HTMLElement {
  const envs = status.config.k8sEnvs;
  const extras = listedK8sEnvs(envs).filter((item) => !isK8sEnvName(item.name));
  return h(
    "div",
    { class: "settings-form quick-section" },
    heading(
      "部署环境（k8s）",
      "“启动与部署 → 部署到服务端”可选生产、预发、线上。每套环境分别填写 kubeconfig 文件路径、context、namespace 和应用 profile。kubectl 在 Mac 上执行，kubeconfig 只记路径，内容不进虚拟机。应用 profile 是项目的运行配置（如 Spring 的 prod）；项目有多套 profile 时，部署前可以改选，按项目记住。",
    ),
    ...K8S_ENV_NAMES.map((name) => envRow(name, envs.find((item) => item.name === name))),
    ...extras.map((env) => envRow(env.name, env)),
  );
}
