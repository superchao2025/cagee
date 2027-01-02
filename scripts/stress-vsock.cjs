// vsock 压测（真实虚拟机）：node scripts/stress-vsock.cjs [秒数，默认 120]
// 同时制造两类连接：本机反复经 ssh.sock 执行命令，虚拟机内反复连接网关端口。
// 结束后检查 ssh.sock 是否仍能接受新连接，并统计 vfkit.log 里新增的 bad file descriptor。
// 用来对照官方 vfkit 与修补版；官方版可能在压测中失去响应，届时需要重启虚拟机。
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { sshExec } = require("../dist/core/vm/ssh");

const home = process.env.CAGEMATE_HOME || path.join(os.homedir(), ".cagemate");
const seconds = Number(process.argv[2] || 120);
const logFile = path.join(home, "logs", "vfkit.log");
const socketPath = path.join(home, "run", "ssh.sock");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function banner(timeoutMs = 5_000) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    const timer = setTimeout(() => done("silent"), timeoutMs);
    const done = (result) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    socket.once("data", (chunk) => done(chunk.toString("latin1").startsWith("SSH-") ? "ok" : "silent"));
    socket.once("error", () => done("refused"));
  });
}

async function main() {
  const offset = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
  const end = Date.now() + seconds * 1000;
  let sshOk = 0;
  let sshFail = 0;
  let guest = "";

  // 虚拟机内：反复连接 127.0.0.1:1080，每次都新建一条到本机网关的 vsock 连接。
  const guestLoop = sshExec(
    `end=$((SECONDS+${seconds})); n=0; while [ $SECONDS -lt $end ]; do ` +
      `python3 -c 'import socket; s=socket.create_connection(("127.0.0.1",1080),2); s.close()' 2>/dev/null && n=$((n+1)); done; echo $n`,
    { timeoutMs: (seconds + 30) * 1000, fresh: true },
  ).then(
    (out) => (guest = out.trim()),
    (err) => (guest = `失败：${err.message}`),
  );

  // 本机：4 路并发，各自独立连接，模拟检查和轮询。
  const workers = Array.from({ length: 4 }, async () => {
    while (Date.now() < end) {
      try {
        await sshExec("true", { timeoutMs: 10_000, fresh: true });
        sshOk += 1;
      } catch {
        sshFail += 1;
      }
    }
  });
  await Promise.all([...workers, guestLoop]);
  await sleep(500);

  const added = fs.existsSync(logFile) ? fs.readFileSync(logFile).subarray(offset).toString("utf8") : "";
  const badFds = added.split("\n").filter((line) => line.includes("bad file descriptor")).length;
  const acceptErrors = added.split("\n").filter((line) => line.includes("failed, retrying")).length;
  const channel = await banner();
  console.log(`SSH 命令：成功 ${sshOk}，失败 ${sshFail}`);
  console.log(`虚拟机内经网关连接：${guest}`);
  console.log(`vfkit.log 新增 bad file descriptor：${badFds}，接收出错后重试：${acceptErrors}`);
  console.log(`压测后 ssh.sock 新连接：${channel}`);
  process.exit(channel === "ok" && sshFail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
