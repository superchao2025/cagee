// 项目行上的“启动与部署”菜单：启动服务；有移动端时部署到设备，有服务端时部署到环境。
import type { ProjectKind } from "../core/projectKind";
import { ACTION_TITLE, DEVICE_ACTIONS, type DeviceAction } from "../core/quickActions";
import { menu, toast, type MenuItem } from "./dom";
import { runAction, show, state } from "./store";

const platformOf = (action: DeviceAction): "mac" | "android" | "ios" =>
  action === "deploy-mac" ? "mac" : action.startsWith("deploy-android") ? "android" : "ios";

export async function openRunMenu(anchor: HTMLElement, project: string): Promise<void> {
  // 读取项目期间侧栏可能重绘，先记下按钮位置。
  const rect = anchor.getBoundingClientRect();
  const at = { x: rect.left, y: rect.bottom + 4 };
  let kind: ProjectKind;
  try {
    kind = await window.cage.projectKind(project);
  } catch (err) {
    toast((err as Error).message);
    return;
  }
  const open = (items: MenuItem[]) => menu(anchor, items, false, false, at);

  const mobile = kind.android || kind.ios;
  // 什么都没识别出来时保留部署到 Mac（命令行工具等）。
  const platforms = { mac: kind.mac || (!mobile && !kind.server), android: kind.android, ios: kind.ios };
  const devices = DEVICE_ACTIONS.filter((action) => platforms[platformOf(action)]);

  const envItems = (): MenuItem[] => {
    const envs = state.status?.config.k8sEnvs ?? [];
    return [
      ...envs.map((env) => ({
        label: env.name,
        title: env.kubeconfig,
        action: () => void runAction("deploy-env", project, { envId: env.id, profiles: kind.profiles }),
      })),
      { label: envs.length ? "管理环境…" : "添加 k8s 环境…", action: () => show("settings", { settingsTab: "quick" }) },
    ];
  };

  open([
    { label: ACTION_TITLE.start, action: () => void runAction("start", project) },
    ...(devices.length
      ? [{ label: "部署到设备 ›", action: () => open(devices.map((action) => ({ label: ACTION_TITLE[action], action: () => void runAction(action, project) }))) }]
      : []),
    ...(kind.server ? [{ label: `${ACTION_TITLE["deploy-env"]} ›`, action: () => open(envItems()) }] : []),
  ]);
}
