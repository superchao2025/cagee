// 部署对话框：在这里选部署目标，点“部署”即开始，不再另外二次确认。
import { ACTION_TITLE, type DeviceAction, type K8sEnv } from "../core/quickActions";
import { dialog, dropdown, h, toast } from "./dom";
import { act, editConfig, runnerText, show, state, type Confirmed } from "./store";

const button = (textContent: string, onclick: () => void, primary = false): HTMLButtonElement =>
  h("button", { type: "button", class: primary ? "primary" : "", textContent, onclick });

const paragraphs = (...lines: string[]): HTMLElement[] => lines.map((textContent) => h("p", { textContent }));

/** 移动端和 Mac 的部署目标，可多选；取消返回 undefined。 */
export function chooseDevices(cwd: string, title: string, devices: DeviceAction[]): Promise<Confirmed | undefined> {
  return new Promise((resolve) => {
    const boxes = devices.map((action) => ({ action, box: h("input", { type: "checkbox", checked: devices.length === 1 }) }));
    const picked = (): DeviceAction[] => boxes.filter((item) => item.box.checked).map((item) => item.action);
    const cancel = () => {
      close();
      resolve(undefined);
    };
    const submit = button(
      "部署",
      () => {
        const selected = picked();
        close();
        resolve({ action: selected[0]!, target: { devices: selected } });
      },
      true,
    );
    const sync = () => (submit.disabled = !picked().length);
    for (const { box } of boxes) box.onchange = sync;
    sync();
    const close = dialog(
      title,
      h(
        "div",
        { class: "info-text" },
        ...paragraphs(`项目：${cwd}`),
        h(
          "div",
          { class: "check-list" },
          ...boxes.map(({ action, box }) => h("label", {}, box, h("span", { textContent: ACTION_TITLE[action].replace("部署到 ", "") }))),
        ),
        ...paragraphs("用当前代码重新编译、安装；多个目标在同一个会话里依次部署。", runnerText(devices[0]!)),
      ),
      [button("取消", cancel), submit],
      () => resolve(undefined),
    );
  });
}

/** 这个项目在该环境下用哪套 profile。 */
const savedProfile = (env: K8sEnv, cwd: string): string => env.projectProfiles[cwd] ?? env.profile;

/** 服务端部署选一个 k8s 环境；项目有多套 profile 时一并选，按项目记住。取消返回 undefined。 */
export function chooseEnv(cwd: string, profiles: string[]): Promise<Confirmed | undefined> {
  const envs = state.status?.config.k8sEnvs ?? [];
  const manage = () => show("settings", { settingsTab: "quick" });
  return new Promise((resolve) => {
    const cancel = () => {
      close();
      resolve(undefined);
    };
    const goManage = () => {
      cancel();
      manage();
    };
    if (!envs.length) {
      const close: () => void = dialog(
        "部署到服务端",
        h("div", { class: "info-text" }, ...paragraphs("还没有可部署的 k8s 环境。")),
        [button("取消", () => cancel()), button("添加环境", () => goManage(), true)],
        () => resolve(undefined),
      );
      return;
    }

    let profile = "";
    const detail = h("p", { class: "muted" });
    const profileRow = h("div");
    const selected = () => envs.find((item) => item.id === picker.value);
    const sync = () => {
      const env = selected();
      const saved = env ? savedProfile(env, cwd) : "";
      profile = saved || (env && profiles.includes(env.name) ? env.name : "");
      const choosable = !!env && profiles.length > 1;
      if (choosable) {
        const known = [...new Set([...profiles, ...(saved ? [saved] : [])])];
        const select: HTMLButtonElement = dropdown(
          profile,
          [["", "请选择"], ...known.map((item): [string, string] => [item, item])],
          () => (profile = select.value),
        );
        profileRow.replaceChildren(h("div", { class: "field" }, h("span", { textContent: "应用 profile" }), select));
      } else profileRow.replaceChildren();
      detail.textContent = env
        ? [!choosable && profile && `profile ${profile}`, env.namespace, env.context, env.kubeconfig].filter(Boolean).join(" · ")
        : "";
    };
    const picker: HTMLButtonElement = dropdown(
      envs.length === 1 ? envs[0]!.id : "",
      [...(envs.length === 1 ? [] : [["", "请选择"] as [string, string]]), ...envs.map((env): [string, string] => [env.id, env.name])],
      () => sync(),
    );
    sync();

    const submit = async () => {
      const env = selected();
      if (!env) {
        toast("请选择 k8s 环境");
        return;
      }
      if (!profile && profiles.length > 1) {
        toast("这个项目有多套 profile，请选择一个");
        return;
      }
      close();
      const chosen = profile;
      if (chosen !== savedProfile(env, cwd)) {
        await act(() =>
          editConfig((config) => ({
            k8sEnvs: config.k8sEnvs.map((item) =>
              item.id === env.id ? { ...item, projectProfiles: { ...item.projectProfiles, [cwd]: chosen } } : item,
            ),
          })),
        );
      }
      resolve({ action: "deploy-env", target: { envId: env.id, profile: chosen } });
    };

    const close: () => void = dialog(
      "部署到服务端",
      h(
        "div",
        { class: "info-text" },
        ...paragraphs(`项目：${cwd}`),
        h("div", { class: "field" }, h("span", { textContent: "k8s 环境" }), picker),
        profileRow,
        detail,
        ...paragraphs(runnerText("deploy-env")),
      ),
      [button("管理环境", goManage), button("取消", cancel), button("部署", () => void submit(), true)],
      () => resolve(undefined),
    );
  });
}
