// `xcrun simctl` 的虚拟机端：把参数发给宿主代理，回放它的输出。
import fs from "node:fs";
import http from "node:http";

const SOCKET = "/run/cage/ios.sock";

type Frame = { out?: string; err?: string; file?: { path: string; data: string }; exit?: number };

function main(argv: string[]): void {
  if (argv[0] !== "simctl") {
    process.stderr.write("只开启了 iOS 模拟器通道，仅支持 xcrun simctl。编译或安装到真机，请在 设置 → 设备与 Docker 开启“在 Mac 上编译和安装”\n");
    process.exitCode = 1;
    return;
  }
  const body = Buffer.from(JSON.stringify({ args: argv.slice(1), cwd: process.cwd() }));
  let exit: number | undefined;
  const apply = (line: string) => {
    if (!line) return;
    const frame = JSON.parse(line) as Frame;
    if (frame.out) process.stdout.write(Buffer.from(frame.out, "base64"));
    if (frame.err) process.stderr.write(Buffer.from(frame.err, "base64"));
    if (frame.file) fs.writeFileSync(frame.file.path, Buffer.from(frame.file.data, "base64"));
    if (frame.exit !== undefined) exit = frame.exit;
  };
  const failed = (message: string) => {
    process.stderr.write(`Cagemate iOS 通道：${message}\n`);
    process.exitCode = 1;
  };
  const req = http.request(
    { socketPath: SOCKET, method: "POST", path: "/simctl", headers: { "content-type": "application/json", "content-length": body.length } },
    (res) => {
      let rest = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop()!;
        try {
          lines.forEach(apply);
        } catch (err) {
          failed((err as Error).message);
          res.destroy();
        }
      });
      res.on("close", () => {
        if (exit === undefined) failed("连接中断");
        else process.exitCode = exit;
      });
    },
  );
  req.on("error", (err) => failed(err.message));
  req.end(body);
}

main(process.argv.slice(2));
