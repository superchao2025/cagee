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
        "app/android/app/build.gradle": "",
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
    expect(apps.map(flags)).toEqual(["app android ios", "service server", "web server"]);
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

  it("脚本编译、没有 Xcode 工程的 macOS 应用按 Info.plist 认，iOS 的和打好的包不算", () => {
    const plist = (extra: string) => `<dict><key>CFBundlePackageType</key><string>APPL</string>${extra}</dict>`;
    const mac = plist("<key>LSMinimumSystemVersion</key><string>13.0</string>");
    const apps = detectApps(
      project({
        "android/settings.gradle": "",
        "android/app/build.gradle": "plugins { id 'com.android.application' }",
        "ios/App.xcodeproj/project.pbxproj": XCODE_IOS,
        "ios/App/Info.plist": plist("<key>UILaunchScreen</key><dict/>"),
        "macos/Info.plist": mac,
        "macos/build.sh": "",
        "macos/Old.app/Contents/Info.plist": mac,
      }),
    );
    expect(apps.map(flags)).toEqual([" android ios mac"]);
    expect(detectApps(project({ "ios/Info.plist": plist("") }))).toEqual([]);
    const xcode = project({ "Tool.xcodeproj/project.pbxproj": 'productType = "com.apple.product-type.application"; SDKROOT = macosx;', "Tool/Info.plist": mac });
    expect(detectApps(xcode).map(flags)).toEqual([" mac"]);
  });

  it("Electron 只能部署到主机", () => {
    expect(detectApps(project({ "package.json": '{"devDependencies":{"electron":"1"}}' })).map(flags)).toEqual([" mac"]);
  });

  it("跨平台工程只列实际有的平台，还没有原生工程时按框架支持的来", () => {
    const only = (files: Record<string, string>) => detectApps(project(files)).map(flags);
    expect(only({ "package.json": '{"dependencies":{"expo":"1"}}' })).toEqual([" android ios"]);
    expect(only({ "package.json": '{"devDependencies":{"@tauri-apps/cli":"1"}}' })).toEqual([" mac"]);
    const flutter = { "pubspec.yaml": "sdk: flutter", "lib/main.dart": "" };
    expect(only({ ...flutter, "macos/Runner.xcodeproj/project.pbxproj": 'productType = "com.apple.product-type.application"; SDKROOT = macosx;' })).toEqual([" mac"]);
    expect(
      only({
        "package.json": '{"workspaces":["apps/*"],"devDependencies":{"react-native":"1"}}',
        "apps/mobile/package.json": '{"dependencies":{"react-native":"1"}}',
        "apps/mobile/android/app/build.gradle": "",
        "apps/mobile/android/app/src/main/AndroidManifest.xml": LAUNCHER,
        "packages/ui/pubspec.yaml": "sdk: flutter",
      }),
    ).toEqual(["apps/mobile android"]);
  });

  it("同一个工程的两端合成一项，纯移动端不能部署到主机", () => {
    const apps = detectApps(
      project({
        "next/settings.gradle.kts": "",
        "next/androidApp/build.gradle.kts": "alias(libs.plugins.androidApplication)",
        "next/shared/build.gradle.kts": "implementation(libs.ktor.server.cio)",
        "next/iosApp/iosApp.xcodeproj/project.pbxproj": `${XCODE_IOS} MACOSX_DEPLOYMENT_TARGET = 14.0;`,
        "desk/settings.gradle.kts": "",
        "desk/composeApp/build.gradle.kts": "alias(libs.plugins.androidApplication)\ncompose.desktop {",
        "desk/server/build.gradle.kts": "plugins {\n    application\n}\nimplementation(libs.ktor.server.netty)",
        "native/android/build.gradle": "plugins { id 'com.android.application' }",
        "native/ios/App.xcodeproj/project.pbxproj": XCODE_IOS,
        "next/spike/demo/build.gradle": "plugins { id 'com.android.application' }",
        "decompiled/resources/AndroidManifest.xml": LAUNCHER,
        "sdk/Example/App.xcodeproj/project.pbxproj": XCODE_IOS,
      }),
    );
    expect(apps.map(flags)).toEqual(["desk android mac", "desk/server server", "native android ios", "next android ios"]);
  });
});
