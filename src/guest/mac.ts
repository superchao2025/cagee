// 编译、打包、安装命令的虚拟机端：把命令交给本机执行，回放输出、转发输入和信号。
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const SOCKET = "/run/cage/build.sock";
const GUEST_JAVA = "/usr/bin/java";
const USAGE = `用法：mac <命令> [参数...]
在 Mac 上执行编译、打包、安装命令，工作目录必须在已添加的项目内。例如：
  mac ./gradlew assembleDebug
  mac npm run build
adb、xcodebuild、xcrun、flutter、pod、gradle、mvn 等命令以及 ./gradlew、./mvnw 可以直接执行，会自动转到 Mac。
查看和申请本机编译环境：
  mac env list
  mac env need <名称> [版本] [用途]
`;

export interface MacCall {
  tool: string;
  args: string[];
}

/** 识别 gradlew / mvnw 最终启动的 java 命令，还原成在本机执行的脚本；其他 java 命令返回 undefined。 */
export function wrapperCall(args: readonly string[], exists: (file: string) => boolean = fs.existsSync): MacCall | undefined {
  const jar = args.find((arg) => arg.endsWith("/gradle/wrapper/gradle-wrapper.jar"));
  const gradle = args.findIndex((arg, index) => arg === "org.gradle.wrapper.GradleWrapperMain" || (arg === jar && args[index - 1] === "-jar"));
  if (jar && gradle >= 0) {
    return { tool: path.join(path.resolve(path.dirname(jar), "..", ".."), "gradlew"), args: args.slice(gradle + 1) };
  }
  const maven = args.findIndex((arg) => arg === "org.codehaus.plexus.classworlds.launcher.Launcher" || arg === "org.apache.maven.wrapper.MavenWrapperMain");
  if (maven < 0) return undefined;
  const flag = "-Dmaven.multiModuleProjectDirectory=";
  const root = args.slice(0, maven).find((arg) => arg.startsWith(flag))?.slice(flag.length);
  const script = root ? path.join(root, "mvnw") : "";
  return { tool: script && exists(script) ? script : "mvn", args: args.slice(maven + 1) };
}

function localJava(args: string[]): void {
  if (!fs.existsSync(GUEST_JAVA)) {
    process.stderr.write("[Cagemate] 虚拟机里没有 Java。编译请直接用 ./gradlew、./mvnw 或 gradle、mvn，会在 Mac 上执行；其他 Java 程序用 mac java …\n");
    process.exitCode = 127;
    return;
  }
  const child = spawn(GUEST_JAVA, args, { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  child.once("error", (err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(127);
  });
  child.once("close", (code) => process.exit(code ?? 1));
}

function runOnMac(call: MacCall): void {
  const socket = net.connect(SOCKET);
  let buffer = "";
  let interrupts = 0;
  const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
  const fail = (message: string) => {
    const channel = call.tool === "mcp" ? "MCP 管理" : call.tool === "config" ? "配置管理" : "本机构建";
    process.stderr.write(`[Cagemate] ${channel}通道：${message}\n`);
    process.exit(1);
  };

  send({ tool: call.tool, args: call.args, cwd: process.cwd() });

  process.stdin.on("data", (chunk: Buffer) => {
    if (send({ in: chunk.toString("base64") })) return;
    process.stdin.pause();
    socket.once("drain", () => process.stdin.resume());
  });
  process.stdin.once("end", () => send({ eof: true }));
  process.stdin.once("error", () => send({ eof: true }));

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      // 第二次 Ctrl+C 不再等本机收尾；断开连接后本机会终止命令。
      if (signal === "SIGINT" && ++interrupts > 1) process.exit(130);
      send({ signal });
    });
  }

  // 输出接到 head 之类提前退出的命令时，和普通命令一样直接结束。
  process.stdout.on("error", () => process.exit(141));

  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line) continue;
      const frame = JSON.parse(line) as { out?: string; err?: string; exit?: number };
      if (frame.out) process.stdout.write(Buffer.from(frame.out, "base64"));
      if (frame.err) process.stderr.write(Buffer.from(frame.err, "base64"));
      if (frame.exit !== undefined) process.exit(frame.exit);
    }
  });
  socket.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPERM" || err.code === "EACCES") fail("被当前工具的沙箱拦截，请批准在沙箱外执行这条命令");
    else if (err.code === "ENOENT" || err.code === "ECONNREFUSED") fail("尚未就绪，请重启一次虚拟机");
    else fail(err.message);
  });
  socket.on("close", () => fail("连接中断，命令已在本机终止"));
}

function main(name: string, args: string[]): void {
  if (name === "mac") {
    const [tool, ...rest] = args;
    if (!tool || tool === "-h" || tool === "--help") {
      process.stdout.write(USAGE);
      process.exitCode = tool ? 0 : 2;
      return;
    }
    // 环境 agent 再申请环境会排在自己后面，永远等不到。
    if (tool === "env" && rest[0] === "need" && process.env.CAGEMATE_ENV_AGENT) {
      process.stderr.write("[Cagemate] 环境配置员不能执行 mac env need，请用 mac env probe 和 mac env install\n");
      process.exitCode = 1;
      return;
    }
    return runOnMac({ tool, args: rest });
  }
  if (name === "java") {
    const call = wrapperCall(args);
    return call ? runOnMac(call) : localJava(args);
  }
  // cagemate-mcp、cagemate-config 借同一条通道交给宿主，只记录配置，不在本机执行命令。
  const tools: Record<string, string> = { "cagemate-mcp": "mcp", "cagemate-config": "config" };
  runOnMac({ tool: tools[name] ?? name, args });
}

if (require.main === module) main(process.argv[2] ?? "mac", process.argv.slice(3));
