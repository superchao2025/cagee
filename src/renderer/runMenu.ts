// 项目行上的“启动与部署”菜单：启动服务、部署到设备（主机和移动端），有服务端时部署到服务端。部署目标在对话框里选。
import type { ProjectKind } from "../core/projectKind";
import { ACTION_TITLE, DEVICE_ACTIONS, type DeviceAction } from "../core/quickActions";
import { chooseDevices, chooseEnv } from "./deployDialog";
import { menu, toast } from "./dom";
import { runAction } from "./store";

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

  // 主机总能选；移动端目标按项目里有的工程列出。
  const platforms = { mac: true, android: kind.android, ios: kind.ios };
  const devices = DEVICE_ACTIONS.filter((action) => platforms[platformOf(action)]);

  menu(
    anchor,
    [
      { label: ACTION_TITLE.start, action: () => void runAction("start", project) },
      { label: "部署到设备…", action: () => void runAction("deploy-mac", project, () => chooseDevices(project, devices)) },
      ...(kind.server
        ? [{ label: `${ACTION_TITLE["deploy-env"]}…`, action: () => void runAction("deploy-env", project, () => chooseEnv(project, kind.profiles)) }]
        : []),
    ],
    false,
    false,
    at,
  );
}
