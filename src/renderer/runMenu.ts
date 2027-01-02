// 项目行上的“启动与部署”菜单：启动服务；项目里有移动端或桌面应用时部署到设备，有服务端应用时部署到服务端。应用和目标在对话框里选。
import type { DeployApp } from "../core/projectKind";
import { ACTION_TITLE } from "../core/quickActions";
import { chooseDevices, chooseEnv } from "./deployDialog";
import { menu, toast } from "./dom";
import { runAction } from "./store";

export async function openRunMenu(anchor: HTMLElement, project: string): Promise<void> {
  // 读取项目期间侧栏可能重绘，先记下按钮位置。
  const rect = anchor.getBoundingClientRect();
  const at = { x: rect.left, y: rect.bottom + 4 };
  let apps: DeployApp[];
  try {
    apps = await window.cagemate.deployApps(project);
  } catch (err) {
    toast((err as Error).message);
    return;
  }

  const deviceApps = apps.filter((app) => app.android || app.ios || app.mac);
  const serverApps = apps.filter((app) => app.server);

  menu(
    anchor,
    [
      { label: ACTION_TITLE.start, action: () => void runAction("start", project) },
      ...(deviceApps.length ? [{ label: "部署到设备…", action: () => void runAction("deploy-mac", project, () => chooseDevices(project, deviceApps)) }] : []),
      ...(serverApps.length
        ? [{ label: `${ACTION_TITLE["deploy-env"]}…`, action: () => void runAction("deploy-env", project, () => chooseEnv(project, serverApps)) }]
        : []),
    ],
    false,
    false,
    at,
  );
}
