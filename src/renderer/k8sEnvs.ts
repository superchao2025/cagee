// 设置页：维护可以部署到的 k8s 配置。同一环境类型可以有多套，靠名称区分。
import { Activity, FolderOpen, Pencil, Plus, Server } from "lucide";
import type { Status } from "../core/daemon";
import { K8S_STAGES, k8sStageOf, listedK8sEnvs, type K8sEnv, type K8sStage } from "../core/quickActions";
import { askConfirm, dialog, h, type MenuItem } from "./dom";
import { lucideButton } from "./lucideIcon";
import { apply, button, card, chip, danger, empty, errorText, formField, glyph, moreButton, row, section, segmented, shortPath, spinner, withContextMenu } from "./settingsUi";
import { editConfig, post, refresh } from "./store";

const stageTone: Record<K8sStage, string> = { 测试: "on", 预发: "warn", 生产: "bad" };

interface TestState {
  file: string;
  running: boolean;
  ok?: boolean;
  detail?: string;
}

/** 每个环境最近一次连通性测试。 */
const tests = new Map<string, TestState>();
let repaint: () => void = () => undefined;

const testOf = (env: K8sEnv): TestState | undefined => {
  const test = tests.get(env.id);
  return test?.file === env.kubeconfig ? test : undefined;
};

function envForm(env?: K8sEnv): void {
  const name = h("input", { value: env?.name ?? "", placeholder: "如 测试-华东", maxLength: 40 });
  const stage = segmented<K8sStage>(env ? k8sStageOf(env) : "测试", K8S_STAGES.map((value) => ({ value, label: value })));
  const kubeconfig = h("input", { value: env?.kubeconfig ?? "", placeholder: "kubeconfig 文件的完整路径", spellcheck: false });
  const pick = button(
    "选择文件",
    () =>
      void window.cagemate.pickKubeconfig().then((file) => {
        if (!file) return;
        kubeconfig.value = file;
        if (!name.value.trim()) name.value = (file.split("/").pop() ?? "").replace(/\.(ya?ml|conf|config)$/i, "").slice(0, 40);
      }),
    { icon: FolderOpen },
  );
  const error = h("div", { class: "error set-form-error" });
  const confirm = h("button", { type: "button", class: "primary", textContent: "保存", onclick: () => void save() });

  const save = async () => {
    if (confirm.disabled) return;
    const next: K8sEnv = {
      id: env?.id ?? crypto.randomUUID(),
      name: name.value.trim(),
      stage: stage.value,
      kubeconfig: kubeconfig.value.trim(),
      context: "",
      namespace: "",
      profile: "",
      projectProfiles: env?.projectProfiles ?? {},
    };
    error.textContent = !next.name ? "请填写名称" : !next.kubeconfig ? "请选择 kubeconfig 文件" : "";
    if (error.textContent) return;
    confirm.disabled = true;
    try {
      await editConfig((config) => ({
        k8sEnvs: env ? config.k8sEnvs.map((item) => (item.id === env.id ? next : item)) : [...config.k8sEnvs, next],
      }));
    } catch (err) {
      error.textContent = errorText(err);
      confirm.disabled = false;
      return;
    }
    close();
    await refresh();
  };

  const close = dialog(
    env ? "修改环境" : "添加环境",
    h(
      "div",
      {
        class: "set-form",
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === "Enter" && !event.isComposing && event.target instanceof HTMLInputElement) void save();
        },
      },
      formField("名称", name),
      formField("环境类型", stage.node),
      formField("kubeconfig", h("div", { class: "set-inline" }, kubeconfig, pick)),
      error,
    ),
    [h("button", { type: "button", textContent: "取消", onclick: () => close() }), confirm],
  );
  name.focus();
}

async function removeEnv(env: K8sEnv): Promise<void> {
  if (!(await askConfirm("删除环境", [`删除环境“${env.name}”？kubeconfig 文件本身不会删除。`], "删除"))) return;
  await apply(() => editConfig((config) => ({ k8sEnvs: config.k8sEnvs.filter((item) => item.id !== env.id) })));
}

async function testEnv(env: K8sEnv): Promise<void> {
  if (testOf(env)?.running) return;
  const test: TestState = { file: env.kubeconfig, running: true };
  tests.set(env.id, test);
  repaint();
  try {
    test.detail = await post<string>("/k8s/test", { id: env.id });
    test.ok = true;
  } catch (err) {
    test.detail = errorText(err);
    test.ok = false;
  }
  test.running = false;
  repaint();
}

function showResult(env: K8sEnv, detail: string): void {
  const close = dialog(`${env.name} 的测试结果`, h("pre", { class: "info-text set-pre", textContent: detail }), [
    h("button", { type: "button", class: "primary", textContent: "关闭", onclick: () => close() }),
  ]);
}

function envRow(env: K8sEnv): HTMLElement {
  const stage = k8sStageOf(env);
  const test = testOf(env);
  const items = (): MenuItem[] => [
    { label: "测试连通性", action: () => void testEnv(env), disabled: !!test?.running },
    { label: "修改", action: () => envForm(env) },
    ...(test?.detail ? [{ label: "查看测试结果", action: () => showResult(env, test.detail!) }] : []),
    danger("删除", () => void removeEnv(env)),
  ];
  const result = test?.running
    ? h("span", { class: "set-state" }, spinner(), "测试中")
    : test
      ? h("button", { type: "button", class: "set-state set-link", title: "查看详情", onclick: () => showResult(env, test.detail ?? "") }, h("span", { class: `dot ${test.ok ? "on" : "err"}` }), test.ok ? "已连通" : "连接失败")
      : button("测试", () => void testEnv(env), { small: true, icon: Activity, title: "测试连通性" });
  const node = row({
    icon: glyph(Server, stageTone[stage]),
    title: env.name,
    badges: [chip(stage, stageTone[stage])],
    desc: h(
      "div",
      {},
      h("div", { class: "set-desc clip", textContent: shortPath(env.kubeconfig), title: env.kubeconfig }),
      test && !test.running && !test.ok && h("div", { class: "set-desc clip error", textContent: test.detail ?? "", title: test.detail ?? "" }),
    ),
    controls: [result, h("span", { class: "set-hover" }, lucideButton(Pencil, "修改", () => envForm(env))), moreButton(items)],
  });
  return withContextMenu(node, items);
}

export function k8sEnvCard(status: Status): HTMLElement {
  const envs = listedK8sEnvs(status.config.k8sEnvs);
  const box = card();
  repaint = () =>
    box.replaceChildren(
      ...(envs.length
        ? envs.map(envRow)
        : [empty(Server, "还没有部署环境", "添加 k8s 环境后，可以把项目部署到服务端", button("添加环境", () => envForm(), { icon: Plus }))]),
    );
  repaint();
  return section(
    "部署环境",
    {
      note: envs.length ? `k8s · ${envs.length} 个` : "k8s",
      info: "“启动与部署 → 部署到服务端”对话框里可选的环境。每套配置有自己的名称，并选择测试、预发或生产；同一类型可以添加多套。k8s 客户端装在虚拟机里。配置完成后可测试连通性，测试时 kubeconfig 只临时进入虚拟机。项目有多套 profile 时，在部署对话框里选择，并按项目记住。",
      actions: [envs.length > 0 && button("添加环境", () => envForm(), { small: true, icon: Plus })],
    },
    box,
  );
}
