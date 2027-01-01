// 项目行上的“启动与部署”菜单：启动服务；有移动端时部署到移动端，有服务端时部署到服务端。部署目标在对话框里选。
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

  const mobile = kind.android || kind.ios;
  // 什么都没识别出来时保留部署到 Mac（命令行工具等）。
  const platforms = { mac: kind.mac || (!mobile && !kind.server), android: kind.android, ios: kind.ios };
  const devices = DEVICE_ACTIONS.filter((action) => platforms[platformOf(action)]);
  // Mac 和移动端目标在同一个对话框里选；只有 Mac 时按实际目标命名。
  const title = mobile ? "部署到移动端" : ACTION_TITLE["deploy-mac"];

  menu(
    anchor,
    [
      { label: ACTION_TITLE.start, action: () => void runAction("start", project) },
      ...(devices.length
        ? [{ label: `${title}…`, action: () => void runAction(devices[0]!, project, () => chooseDevices(project, title, devices)) }]
        : []),
      ...(kind.server
        ? [{ label: `${ACTION_TITLE["deploy-env"]}…`, action: () => void runAction("deploy-env", project, () => chooseEnv(project, kind.profiles)) }]
        : []),
    ],
    false,
    false,
    at,
  );
}
