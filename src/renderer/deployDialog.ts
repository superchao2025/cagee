// 部署对话框：在这里选部署目标，点“部署”即开始，不再另外二次确认。
import type { DeployApp } from "../core/projectKind";
import { DEVICE_ACTIONS, k8sStageOf, listedK8sEnvs, type DeviceAction, type DeviceSerials, type K8sEnv } from "../core/quickActions";
import type { DevicePlatform, RealDevice } from "../core/realDevices";
import { dialog, dropdown, h, icon, iconButton, toast, type IconName } from "./dom";
import { act, editConfig, runnerText, show, state, type Confirmed } from "./store";

const button = (textContent: string, onclick: () => void, primary = false): HTMLButtonElement =>
  h("button", { type: "button", class: primary ? "primary" : "", textContent, onclick });

/** 一行可选项；没有 input 或 input 被禁用时整行置灰。 */
function row(iconName: IconName, name: string, note: string, input?: HTMLInputElement): HTMLElement {
  return h(
    "label",
    { class: !input || input.disabled ? "deploy-row disabled" : "deploy-row", title: note },
    h("span", { class: "deploy-icon" }, icon(iconName)),
    h("span", { class: "deploy-text" }, h("strong", { textContent: name }), h("small", { textContent: note })),
    input,
  );
}

function group(label: string, rows: HTMLElement[], tool?: HTMLElement): HTMLElement {
  return h(
    "section",
    {},
    h("div", { class: "panel-label" }, h("span", { textContent: label }), tool),
    h("div", { class: "panel-rows" }, ...rows),
  );
}

/** 打开部署对话框：项目名在标题下，内容可滚动，执行者写在按钮上方。 */
function deployDialog(title: string, cwd: string, action: DeviceAction | "deploy-env", content: HTMLElement, actions: HTMLElement[], onDismiss: () => void): () => void {
  const name = cwd.split("/").filter(Boolean).pop() ?? cwd;
  const close = dialog(
    title,
    h(
      "div",
      { class: "panel-body" },
      h("div", { class: "panel-project", textContent: `${name} · ${cwd}`, title: cwd }),
      content,
      h("div", { class: "panel-note", textContent: runnerText(action) }),
    ),
    actions,
    onDismiss,
  );
  document.querySelector(".dialog")?.classList.add("panel-dialog");
  return close;
}

/** 应用的选择：只有一个时不用选，在子目录里时写明位置。 */
function appPicker(cwd: string, apps: DeployApp[], onchange: (app: DeployApp) => void): HTMLElement | false {
  const nameOf = (app: DeployApp) => app.dir || (cwd.split("/").filter(Boolean).pop() ?? cwd);
  if (apps.length === 1) return !!apps[0]!.dir && h("div", { class: "panel-label" }, h("span", { textContent: `应用：${apps[0]!.dir}` }));
  const select: HTMLButtonElement = dropdown(
    apps[0]!.dir,
    apps.map((app) => {
      const kinds = [app.android && "Android", app.ios && "iOS", app.mac && "macOS", app.server && "服务端"].filter(Boolean).join("、");
      return [app.dir, `${nameOf(app)} · ${kinds}`];
    }),
    () => onchange(apps.find((app) => app.dir === select.value)!),
    true,
  );
  return h("div", { class: "field" }, h("span", { textContent: "应用" }), select);
}

/** 只列应用有的平台：纯 Android / iOS 工程不能部署到主机。 */
const targetsOf = (app: DeployApp): DeviceAction[] =>
  DEVICE_ACTIONS.filter((action) => (action === "deploy-mac" ? app.mac : action.startsWith("deploy-android") ? app.android : app.ios));

interface Target {
  icon: IconName;
  name: string;
  note: string;
  /** 真机目标要先检测到设备才能选。 */
  real?: { platform: DevicePlatform; empty: string };
}

const TARGETS: Record<DeviceAction, Target> = {
  "deploy-mac": { icon: "laptop", name: "这台 Mac", note: "在本机构建、安装或运行" },
  "deploy-android": { icon: "phone", name: "Android 真机", note: "", real: { platform: "android", empty: "未检测到，请连接手机并开启 USB 调试" } },
  "deploy-ios": { icon: "phone", name: "iOS 真机", note: "", real: { platform: "ios", empty: "未检测到，请连接并解锁设备、开启开发者模式" } },
  "deploy-android-emulator": { icon: "simulator", name: "Android 模拟器", note: "用运行中的模拟器，没有就启动一个" },
  "deploy-ios-simulator": { icon: "simulator", name: "iOS 模拟器", note: "用启动中的模拟器，没有就启动一台 iPhone" },
};

const GROUPS: [string, DeviceAction[]][] = [
  ["主机", ["deploy-mac"]],
  ["真机", ["deploy-android", "deploy-ios"]],
  ["模拟器", ["deploy-android-emulator", "deploy-ios-simulator"]],
];

/** 先选应用，再选主机、真机和模拟器目标，可多选；真机逐台列出。取消返回 undefined。 */
export function chooseDevices(cwd: string, apps: DeployApp[]): Promise<Confirmed | undefined> {
  const real = [...new Set(apps.flatMap(targetsOf))].filter((action) => TARGETS[action].real);
  return new Promise((resolve) => {
    let app = apps[0]!;
    /** undefined 表示还在检测，字符串是检测失败的原因。 */
    const found: Partial<Record<DeviceAction, RealDevice[] | string>> = {};
    const checked = new Set<string>();
    let boxes: { action: DeviceAction; id?: string; box: HTMLInputElement }[] = [];
    const list = h("div", { class: "deploy-groups" });
    const cancel = () => {
      close();
      resolve(undefined);
    };
    const submit = button(
      "部署",
      () => {
        const picked = boxes.filter((item) => item.box.checked);
        const devices = [...new Set(picked.map((item) => item.action))];
        const serials: DeviceSerials = {};
        for (const { action, id } of picked) if (id) (serials[action] ??= []).push(id);
        close();
        resolve({ action: devices[0]!, target: { devices, serials, app: app.dir || undefined } });
      },
      true,
    );
    const sync = () => {
      const count = boxes.filter((item) => item.box.checked).length;
      submit.disabled = !count;
      submit.textContent = count > 1 ? `部署到 ${count} 个目标` : "部署";
    };

    const option = (action: DeviceAction, name: string, note: string, id?: string, problem?: string): HTMLElement => {
      const key = `${action} ${id ?? ""}`;
      const box = h("input", { type: "checkbox", checked: !problem && checked.has(key), disabled: !!problem });
      box.onchange = () => {
        if (box.checked) checked.add(key);
        else checked.delete(key);
        sync();
      };
      boxes.push({ action, id, box });
      return row(TARGETS[action].icon, name, problem ?? note, box);
    };

    const rowsOf = (action: DeviceAction): HTMLElement[] => {
      const target = TARGETS[action];
      if (!target.real) return [option(action, target.name, target.note)];
      const result = found[action];
      const note = result === undefined ? "正在检测…" : typeof result === "string" ? result : result.length ? "" : target.real.empty;
      if (note) return [row(target.icon, target.name, note)];
      return (result as RealDevice[]).map((item) => option(action, item.name, `${target.name} · ${item.id}`, item.id, item.problem));
    };

    const render = () => {
      const actions = targetsOf(app);
      boxes = [];
      list.replaceChildren(
        ...GROUPS.flatMap(([label, members]) => {
          const shown = members.filter((action) => actions.includes(action));
          if (!shown.length) return [];
          const refresh = shown.some((action) => TARGETS[action].real) ? iconButton("refresh", "刷新设备", () => detect()) : undefined;
          return [group(label, shown.flatMap(rowsOf), refresh)];
        }),
      );
      // 只有一个可选项时直接勾上。
      const usable = boxes.filter((item) => !item.box.disabled);
      if (usable.length === 1 && real.every((action) => !actions.includes(action) || found[action] !== undefined)) {
        usable[0]!.box.checked = true;
        checked.add(`${usable[0]!.action} ${usable[0]!.id ?? ""}`);
      }
      sync();
    };

    const detect = () => {
      for (const action of real) {
        delete found[action];
        void window.cage.realDevices(TARGETS[action].real!.platform).then(
          (devices) => {
            found[action] = devices;
            render();
          },
          (err: Error) => {
            found[action] = err.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
            render();
          },
        );
      }
      render();
    };

    const picker = appPicker(cwd, apps, (next) => {
      app = next;
      checked.clear();
      render();
    });
    const content = h("div", { class: "deploy-groups" }, picker, list);
    const close = deployDialog("部署到设备", cwd, "deploy-mac", content, [button("取消", cancel), submit], () => resolve(undefined));
    detect();
  });
}

/** 这个应用在该环境下用哪套 profile；按应用目录记住。 */
const savedProfile = (env: K8sEnv, appPath: string): string => env.projectProfiles[appPath] ?? env.profile;

/** 服务端部署先选应用再选 k8s 环境；应用有多套 profile 时一并选。取消返回 undefined。 */
export function chooseEnv(cwd: string, apps: DeployApp[]): Promise<Confirmed | undefined> {
  const envs = listedK8sEnvs(state.status?.config.k8sEnvs ?? []);
  return new Promise((resolve) => {
    let app = apps[0]!;
    let env: K8sEnv | undefined;
    let profile = "";
    const profileRow = h("div");
    const appPath = () => (app.dir ? `${cwd}/${app.dir}` : cwd);
    const cancel = () => {
      close();
      resolve(undefined);
    };
    const manage = () => {
      cancel();
      show("settings", { settingsTab: "quick" });
    };

    const submit = button("部署", () => void deploy(), true);
    submit.disabled = true;
    const deploy = async () => {
      if (!env) return;
      if (!profile && app.profiles.length > 1) {
        toast("这个应用有多套 profile，请选择一个");
        return;
      }
      const { id } = env;
      const chosen = profile;
      const key = appPath();
      const saved = savedProfile(env, key);
      const dir = app.dir || undefined;
      close();
      if (chosen !== saved) {
        await act(() =>
          editConfig((config) => ({
            k8sEnvs: config.k8sEnvs.map((item) => (item.id === id ? { ...item, projectProfiles: { ...item.projectProfiles, [key]: chosen } } : item)),
          })),
        );
      }
      resolve({ action: "deploy-env", target: { envId: id, profile: chosen, app: dir } });
    };

    /** 换应用或环境后重新定默认 profile。 */
    const syncProfile = () => {
      submit.disabled = !env;
      profileRow.replaceChildren();
      if (!env) return;
      const saved = savedProfile(env, appPath());
      profile = saved || (app.profiles.includes(env.name) ? env.name : "");
      if (app.profiles.length <= 1) return;
      const known = [...new Set([...app.profiles, ...(saved ? [saved] : [])])];
      const select: HTMLButtonElement = dropdown(
        profile,
        [["", "请选择"], ...known.map((item): [string, string] => [item, item])],
        () => (profile = select.value),
      );
      profileRow.replaceChildren(h("div", { class: "field" }, h("span", { textContent: "应用 profile" }), select));
    };

    const rows = envs.map((item) => {
      const radio = h("input", { type: "radio", name: "deploy-env" });
      radio.onchange = () => {
        env = item;
        syncProfile();
      };
      if (envs.length === 1) {
        radio.checked = true;
        env = item;
      }
      const note = [k8sStageOf(item), item.profile && `profile ${item.profile}`, item.namespace, item.context, item.kubeconfig].filter(Boolean).join(" · ");
      return row("server", item.name, note, radio);
    });
    syncProfile();

    const picker = appPicker(cwd, apps, (next) => {
      app = next;
      syncProfile();
    });
    const close: () => void = deployDialog(
      "部署到服务端",
      cwd,
      "deploy-env",
      h(
        "div",
        { class: "deploy-groups" },
        picker,
        group(
          "k8s 环境",
          rows.length ? rows : [row("server", "还没有可部署的环境", "在设置里添加 k8s 配置后再部署")],
          rows.length ? iconButton("gear", "管理环境", manage) : undefined,
        ),
        profileRow,
      ),
      [button("取消", cancel), rows.length ? submit : button("添加环境", manage, true)],
      () => resolve(undefined),
    );
  });
}
