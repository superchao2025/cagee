import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectApps, type DeployApp } from "../src/core/projectKind";
import { tempDir } from "./helpers";

function project(files: Record<string, string>): string {
  const root = tempDir("kind-");
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

const LAUNCHER = '<manifest><application><category android:name="android.intent.category.LAUNCHER"/></application></manifest>';
const XCODE_IOS = 'productType = "com.apple.product-type.application"; SDKROOT = iphoneos;';
const flags = (app: DeployApp) => [app.dir, ...(["android", "ios", "mac", "server"] as const).filter((flag) => app[flag])].join(" ");

describe("可部署应用识别", () => {
  it("子目录里的应用各算一个，profile 归自己的应用", () => {
    const apps = detectApps(
      project({
        "app/pubspec.yaml": "dependencies:\n  flutter:\n    sdk: flutter\n",
        "app/lib/main.dart": "",
        "app/android/app/src/main/AndroidManifest.xml": LAUNCHER,
        "app/ios/Runner.xcodeproj/project.pbxproj": XCODE_IOS,
        "service/pom.xml": "<artifactId>spring-boot-starter-web</artifactId>",
        "service/src/main/resources/application.yml": "",
        "service/src/main/resources/application-prod.yml": "",
        "service/src/main/resources/application-dev.properties": "",
        "service/Dockerfile": "",
        "web/package.json": '{"dependencies":{"express":"5"}}',
        "web/.env.staging": "",
        "web/.env.local": "",
        "web/node_modules/x/Dockerfile": "",
      }),
    );
    expect(apps.map(flags)).toEqual(["app android ios mac", "service server", "web server"]);
    expect(apps.map((app) => app.profiles)).toEqual([[], ["dev", "prod"], ["staging"]]);
  });

  it("聚合模块和依赖库不算应用，部署目录归上一层", () => {
    const apps = detectApps(
      project({
        "pom.xml": "<modules><module>order</module></modules><artifactId>spring-boot-maven-plugin</artifactId>",
        "order/pom.xml": "<artifactId>spring-boot-maven-plugin</artifactId>",
        "common/pom.xml": "<artifactId>spring-boot-starter</artifactId>",
        "deploy/charts/order/Chart.yaml": "",
        "jobs/k8s/kustomization.yaml": "",
      }),
    );
    // 根目录的 deploy 有服务端代码在下层，不单独算应用；jobs 只有部署清单，算一个。
    expect(apps.map(flags)).toEqual(["jobs server", "order server"]);
  });

  it("单个移动工程归到项目根目录，安卓库和前端页面不算应用", () => {
    const gradle = detectApps(
      project({
        "settings.gradle": "",
        "app/build.gradle": "plugins { id 'com.android.application' }",
        "app/src/main/AndroidManifest.xml": LAUNCHER,
        "lib/build.gradle": "plugins { id 'com.android.library' }",
        "lib/src/main/AndroidManifest.xml": "<manifest/>",
      }),
    );
    expect(gradle.map(flags)).toEqual([" android"]);
    expect(detectApps(project({ "package.json": '{"dependencies":{"react":"19"}}' }))).toEqual([]);
  });

  it("Electron 只能部署到主机", () => {
    expect(detectApps(project({ "package.json": '{"devDependencies":{"electron":"1"}}' })).map(flags)).toEqual([" mac"]);
  });

  it("跨平台框架的工程 Mac、Android、iOS 都能选，原生目录归到它", () => {
    for (const name of ["@tauri-apps/cli", "expo"]) {
      expect(detectApps(project({ "package.json": `{"devDependencies":{"${name}":"1"}}` })).map(flags)).toEqual([" android ios mac"]);
    }
    const apps = detectApps(
      project({
        "package.json": '{"workspaces":["apps/*"],"devDependencies":{"react-native":"1"}}',
        "apps/mobile/package.json": '{"dependencies":{"react-native":"1"}}',
        "apps/mobile/android/app/src/main/AndroidManifest.xml": LAUNCHER,
        "packages/ui/pubspec.yaml": "sdk: flutter",
      }),
    );
    expect(apps.map(flags)).toEqual(["apps/mobile android ios mac"]);
  });
});
