import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { defaultHostBridge } from "../src/core/config";
import { adbCommand, completeBuildEnv, parseBuildRequest, parseShellEnv, planBuild } from "../src/core/hostBridge/build";
import { bridgeScript } from "../src/core/vm/bridgeGuest";
import { openRoute, wrapperCall } from "../src/guest/mac";
import { tempDir } from "./helpers";

const root = fs.realpathSync(tempDir("hb-"));
const project = path.join(root, "app");
const outside = path.join(root, "secret");
const bin = path.join(root, "bin");
const env = { PATH: bin };

beforeAll(() => {
  for (const dir of [project, outside, bin]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ["adb", "xcodebuild", "open", "pgrep", "ps", "pkill", "kill", "killall", "rm"]) fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
  fs.writeFileSync(path.join(project, "gradlew"), "", { mode: 0o644 });
  fs.writeFileSync(path.join(project, "build.sh"), "", { mode: 0o755 });
  fs.writeFileSync(path.join(outside, "x.sh"), "", { mode: 0o755 });
  fs.symlinkSync(outside, path.join(project, "escape"));
});

describe("本机构建的命令解析", () => {
  it("项目脚本与清单内工具可以执行", () => {
    expect(planBuild({ tool: "./build.sh", args: ["a"], cwd: project }, [project], env)).toMatchObject({ file: path.join(project, "build.sh"), args: ["a"], cwd: project });
    expect(planBuild({ tool: "./gradlew", args: ["assembleDebug"], cwd: project }, [project], env)).toMatchObject({
      file: "/bin/sh",
      args: [path.join(project, "gradlew"), "assembleDebug"],
    });
    expect(planBuild({ tool: "xcodebuild", args: ["-list"], cwd: project }, [project], env).file).toBe(path.join(bin, "xcodebuild"));
  });

  it("拒绝项目外的目录与脚本、清单外命令和虚拟机路径", () => {
    const plan = (tool: string, args: string[] = [], cwd = project) => () => planBuild({ tool, args, cwd }, [project], env);
    expect(plan("xcodebuild", [], outside)).toThrow("已共享");
    expect(plan("./escape/x.sh")).toThrow("已共享");
    expect(plan("../secret/x.sh")).toThrow("已共享");
    expect(plan("rm", ["-rf", "x"])).toThrow("不支持");
    expect(plan("flutter")).toThrow("没有找到");
    expect(plan("adb", ["install", "/home/cage/a.apk"])).toThrow("虚拟机内的路径");
  });

  it("open 转到本机，~/ 下的项目路径换成本机家目录", () => {
    const plan = (args: string[]) => planBuild({ tool: "open", args, cwd: project }, [project], { ...env, HOME: root });
    expect(plan(["-n", "dist/App.app", "--args", "x"])).toMatchObject({ file: path.join(bin, "open"), args: ["-n", "dist/App.app", "--args", "x"] });
    expect(plan(["/home/cage/app/App.app"]).args).toEqual([path.join(project, "App.app")]);
    expect(() => plan(["/home/cage/secret/x.sh"])).toThrow("虚拟机内的路径");
  });

  it("查看和结束进程的命令可以转到本机", () => {
    for (const tool of ["pgrep", "ps", "pkill", "kill", "killall"]) {
      expect(planBuild({ tool, args: ["x"], cwd: project }, [project], env)).toMatchObject({ file: path.join(bin, tool), args: ["x"] });
    }
    expect(planBuild({ tool: "pgrep", args: ["-f", "/home/cage/app/A.app"], cwd: project }, [project], { ...env, HOME: root }).args).toEqual(["-f", path.join(project, "A.app")]);
  });

  it("直接执行 open 时网址和虚拟机内的文件留在虚拟机", () => {
    const files: Record<string, string> = { "/tmp/a.txt": "/tmp/a.txt", "/home/cage/.m2/a": "/Users/me/.m2/a" };
    const route = (args: string[], cwd = "/Users/me/p") => openRoute(args, cwd, (file) => files[file]);
    const mac = (args: string[]) => ({ tool: "open", args });
    expect(route(["dist/App.app", "--args", "https://x.test"])).toEqual(mac(["dist/App.app", "--args", "https://x.test"]));
    expect(route(["-a", "Simulator"])).toEqual(mac(["-a", "Simulator"]));
    expect(route(["/home/cage/p/App.app"])).toEqual(mac(["/home/cage/p/App.app"]));
    expect(route(["/home/cage/.m2/a"])).toEqual(mac(["/Users/me/.m2/a"]));
    expect(route(["-g", "https://x.test"])).toEqual({ file: "/usr/local/bin/cage-open", args: ["https://x.test"] });
    expect(route(["a.txt"], "/tmp")).toEqual({ file: "/usr/bin/xdg-open", args: ["a.txt"] });
  });

  it("adb 默认经过滤代理，管理服务的子命令除外", () => {
    const socket = (args: string[]) => planBuild({ tool: "adb", args, cwd: project }, [project], env).env.ADB_SERVER_SOCKET;
    expect(adbCommand(["-s", "connect", "install", "a.apk"])).toBe("install");
    expect(socket(["-s", "X", "reverse", "tcp:8081", "tcp:8081"])).toMatch(/^localfilesystem:.*adb\.sock$/);
    expect(socket(["connect", "10.0.0.2:5555"])).toBeUndefined();
  });

  it("校验请求格式", () => {
    expect(() => parseBuildRequest('{"tool":"adb","args":[1],"cwd":"/x"}')).toThrow("参数");
    expect(() => parseBuildRequest('{"tool":"adb","args":[],"cwd":"x"}')).toThrow("工作目录");
  });
});

describe("本机构建的环境变量", () => {
  it("忽略 rc 文件自己的输出", () => {
    expect(parseShellEnv("hi\n__CAGEMATE_ENV__PATH=/a\0X=1=2\0__CAGEMATE_ENV__bye")).toEqual({ PATH: "/a", X: "1=2" });
    expect(parseShellEnv("broken")).toBeUndefined();
  });

  it("补上 SDK 和最新 build-tools，用户设置优先", () => {
    const sdk = path.join(root, "Library", "Android", "sdk");
    for (const version of ["9.0.0", "36.1.0", "36.0.0"]) fs.mkdirSync(path.join(sdk, "build-tools", version), { recursive: true });
    const result = completeBuildEnv({ PATH: "/mine", JAVA_HOME: "/jdk", DEVELOPER_DIR: "/xcode" }, root);
    expect(result.PATH!.startsWith("/mine:")).toBe(true);
    expect(result.PATH).toContain(path.join(sdk, "build-tools", "36.1.0"));
    expect(result).toMatchObject({ ANDROID_HOME: sdk, JAVA_HOME: "/jdk", DEVELOPER_DIR: "/xcode" });
  });
});

describe("包装脚本识别", () => {
  it("还原 gradlew 的两种启动方式", () => {
    const jar = "/p/android/gradle/wrapper/gradle-wrapper.jar";
    const expected = { tool: "/p/android/gradlew", args: ["installDebug", "-Pa=b"] };
    expect(wrapperCall(["-Xmx64m", "-Dorg.gradle.appname=gradlew", "-classpath", jar, "org.gradle.wrapper.GradleWrapperMain", "installDebug", "-Pa=b"])).toEqual(expected);
    expect(wrapperCall(["-Xmx64m", "-classpath", '""', "-jar", jar, "installDebug", "-Pa=b"])).toEqual(expected);
  });

  it("还原 Maven，其他 java 命令不转发", () => {
    const args = ["-classpath", "x.jar", "-Dmaven.multiModuleProjectDirectory=/p", "org.codehaus.plexus.classworlds.launcher.Launcher", "package"];
    expect(wrapperCall(args, () => true)).toEqual({ tool: "/p/mvnw", args: ["package"] });
    expect(wrapperCall(args, () => false)).toEqual({ tool: "mvn", args: ["package"] });
    expect(wrapperCall(["-jar", "server.jar"])).toBeUndefined();
  });
});

describe("虚拟机内设置脚本", () => {
  it("开关两种状态都是合法的 shell", () => {
    for (const hostBuild of [true, false]) {
      const context = "说明 'a' \"b\" $(id) `id`\n第二行";
      const script = bridgeScript({ bridge: { ...defaultHostBridge(), docker: true, hostBuild }, hostHome: "/Users/me", context });
      expect(() => execFileSync("/bin/bash", ["-n"], { input: script })).not.toThrow();
    }
  });
});
