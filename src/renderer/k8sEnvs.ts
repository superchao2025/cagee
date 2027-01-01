// 设置页：维护可以部署到的 k8s 配置。同一环境类型可以有多套，靠名称区分。
import type { Status } from "../core/daemon";
import { K8S_STAGES, k8sStageOf, listedK8sEnvs, type K8sEnv } from "../core/quickActions";
import { askConfirm, dialog, dropdown, h, heading, iconButton, toast } from "./dom";
import { act, editConfig } from "./store";

function envForm(env?: K8sEnv): void {
  const input = (value: string, placeholder: string) => h("input", { value, placeholder });
  const name = input(env?.name ?? "", "如 测试-华东");
  const stage = dropdown(env ? k8sStageOf(env) : "测试", K8S_STAGES.map((item) => [item, item]));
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
      name: name.value.trim(),
      stage: stage.value,
      kubeconfig: kubeconfig.value.trim(),
      context: context.value.trim(),
      namespace: namespace.value.trim(),
      profile: profile.value.trim(),
      projectProfiles: env?.projectProfiles ?? {},
    };
    try {
      await editConfig((config) => ({
        k8sEnvs: env ? config.k8sEnvs.map((item) => (item.id === env.id ? next : item)) : [...config.k8sEnvs, next],
      }));
    } catch (err) {
      toast((err as Error).message);
      return;
    }
    close();
    await act(() => undefined);
  };

  const close = dialog(
    env ? "修改环境" : "添加环境",
    h(
      "div",
      { class: "env-form" },
      field("名称", name),
      field("环境", stage),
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
  name.focus();
}

async function removeEnv(env: K8sEnv): Promise<void> {
  if (!(await askConfirm("删除环境", [`删除环境“${env.name}”？kubeconfig 文件本身不会删除。`], "删除"))) return;
  await act(() => editConfig((config) => ({ k8sEnvs: config.k8sEnvs.filter((item) => item.id !== env.id) })));
}

export function k8sEnvCard(status: Status): HTMLElement {
  const envs = listedK8sEnvs(status.config.k8sEnvs);
  return h(
    "div",
    { class: "settings-form quick-section" },
    heading(
      "部署环境（k8s）",
      "“启动与部署 → 部署到服务端”对话框里可选的环境。每套配置有自己的名称，并选择测试、预发、生产或线上；同一类型可以添加多套。还要填写 kubeconfig 文件路径、context 和 namespace（可留空）、应用 profile。kubectl 在 Mac 上执行，kubeconfig 只记路径，内容不进虚拟机。应用 profile 是项目的运行配置（如 Spring 的 prod）；项目有多套 profile 时，部署前可以改选，按项目记住。",
    ),
    ...envs.map((env) =>
      h(
        "div",
        { class: "workspace" },
        h(
          "span",
          { title: env.kubeconfig },
          h("strong", { textContent: env.name }),
          h("span", { class: "muted", textContent: ` ${[k8sStageOf(env), env.profile, env.namespace, env.kubeconfig].filter(Boolean).join(" · ")}` }),
        ),
        h(
          "span",
          { class: "env-actions" },
          h("button", { type: "button", textContent: "修改", onclick: () => envForm(env) }),
          iconButton("trash", "删除环境", () => void removeEnv(env)),
        ),
      ),
    ),
    h("div", { class: "toolbar-row" }, h("button", { type: "button", textContent: "添加环境", onclick: () => envForm() })),
  );
}
