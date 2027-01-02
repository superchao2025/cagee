import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/core/config";
import { detectBuilds, sessionContext } from "../src/core/sessionContext";
import { applyContext } from "../src/guest/common";
import { tempDir } from "./helpers";

const root = tempDir("sc-");
// 不读本机真实的 ~/.cagemate。
process.env.CAGEMATE_HOME = path.join(root, "Cagemate");
const project = path.join(root, "app");
for (const file of [
  "server/pom.xml",
  "server/api/pom.xml",
  "web/package.json",
  "web/pnpm-lock.yaml",
  "android/gradlew",
  "ios/App.xcodeproj/project.xcworkspace/x",
  "node_modules/dep/package.json",
]) {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), "");
}

describe("会话通用说明", () => {
  it("按构建文件识别编译方式，忽略依赖目录和同类型子模块", () => {
    expect(detectBuilds(project).map((item) => `${item.dir} ${item.command}`)).toEqual([
      "android ./gradlew",
      "ios xcodebuild",
      "server mvn",
      "web mac pnpm",
    ]);
  });

  it("按开关生成内容并附上用户补充", () => {
    const base = { ...defaultConfig(), workspaces: [project], sessionContext: "用中文回复" };
    const off = sessionContext(base);
    expect(off).toContain(project);
    expect(off).toContain("给当前会话起一个简短的中文名称");
    expect(off).toContain("无法编译");
    expect(off).not.toContain("mac pnpm");
    const on = sessionContext({ ...base, hostBridge: { ...base.hostBridge, hostBuild: true } });
    expect(on).toContain("android：Gradle（./gradlew）");
    expect(on).toContain("用户的补充说明\n\n用中文回复");
  });

  it("要求优先展示虚拟机内的端口", () => {
    const base = defaultConfig();
    const on = sessionContext({ ...base, forwardPorts: true });
    expect(on).toContain("优先使用虚拟机内的原始端口（如 http://127.0.0.1:3000/）");
    expect(on).toContain("只有用户明确要在 Mac 上直接输入的地址时");
    expect(on).toContain("adb reverse tcp:<设备端口> tcp:<虚拟机端口>");
    expect(sessionContext({ ...base, forwardPorts: false })).not.toContain("优先使用虚拟机内的原始端口");
  });

  it("写入提示词文件时保留用户内容，可重复执行", () => {
    const file = path.join(root, "home", "AGENTS.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "我的规则\n");
    applyContext(file, "v1");
    applyContext(file, "v2");
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("我的规则");
    expect(text).toContain("v2");
    expect(text).not.toContain("v1");
    applyContext(file, "");
    expect(fs.readFileSync(file, "utf8")).toBe("我的规则\n");
  });
});
