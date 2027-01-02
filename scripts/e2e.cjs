// 端到端验收（真实虚拟机，需已安装 base 与 claude）：node scripts/e2e.cjs
// 会临时添加共享目录和两个测试账号、切换上游配置，并用模拟程序顶替虚拟机内的 claude，结束后全部还原。
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { request } = require("../dist/core/api");
const { probeableHostAddresses } = require("../dist/core/gateway/hostnet");
const { sshExec } = require("../dist/core/vm/ssh");

const cli = path.join(__dirname, "..", "bin", "cagemate.js");
const results = [];
const restore = {
  claude: "",
  accounts: [],
  currentClaude: "",
  workspace: "",
  upstream: null,
};
let restoring = Promise.resolve();
const restoreClaude = async () => {
  const real =
    restore.claude && !/fake-claude/.test(restore.claude)
      ? restore.claude
      : (await sshExec("ls -1 /home/cage/.local/share/claude/versions 2>/dev/null | sort | tail -n 1")).trim();
  if (!real) return;
  const target = real.startsWith("/") ? real : `/home/cage/.local/share/claude/versions/${real}`;
  await sshExec(`ln -sfn '${target.replace(/'/g, `'\\''`)}' ~/.local/bin/claude; rm -f ~/fake-claude ~/fake-claude.json`);
};
const cleanup = () => {
  restoring = restoring.then(async () => {
    await restoreClaude().catch(() => undefined);
    for (const id of restore.accounts.splice(0)) {
      await sshExec(`rm -rf ~/.cage/accounts/claude/${id}`).catch(() => undefined);
      await request("POST", "/accounts/remove", { id }).catch(() => undefined);
    }
    if (restore.currentClaude) await request("POST", "/accounts/use", { id: restore.currentClaude }).catch(() => undefined);
    if (restore.workspace) {
      const sessions = ((await request("GET", "/status").catch(() => ({ sessions: [] }))).sessions ?? []).filter(
        (item) => item.cwd === restore.workspace,
      );
      for (const item of sessions) {
        await request("POST", "/sessions/close", { id: item.id }).catch(() => undefined);
        await request("POST", "/sessions/purge", { ids: [item.id] }).catch(() => undefined);
      }
      await cage(["workspace", "remove", restore.workspace]).catch(() => undefined);
      fs.rmSync(restore.workspace, { recursive: true, force: true });
      restore.workspace = "";
    }
    if (restore.upstream) {
      await request("PUT", "/config", { upstream: restore.upstream }).catch(() => undefined);
      restore.upstream = null;
    }
  });
  return restoring;
};
const onStop = () => {
  void cleanup().finally(() => process.exit(1));
};
process.on("SIGINT", onStop);
process.on("SIGTERM", onStop);
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
};
const cage = (args, options = {}) =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, [cli, ...args], { timeout: 300_000, ...options }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
    child.stdin.end();
  });
/** 返回虚拟机内 curl 的结果：HTTP 状态码，连不上时为 000。 */
const curl = async (url) =>
  (await sshExec(`curl -s -m 12 -o /dev/null -w '%{http_code}' ${url} || true`, { timeoutMs: 30_000 })).trim();

const FAKE_CLAUDE = `#!/usr/local/lib/cage/node
const fs = require("fs"), path = require("path"), cp = require("child_process");
const args = process.argv.slice(2);
const dir = process.env.CLAUDE_CONFIG_DIR;
const account = path.basename(path.dirname(dir));
const file = "/home/cage/fake-claude.json";
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { used: {}, resumed: [] };
const save = () => fs.writeFileSync(file, JSON.stringify(state));
if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, email: account + "@example.com" }));
} else if (args.includes("--input-format")) {
  const used = state.used[account] ?? 10;
  console.log(JSON.stringify({ type: "control_response", response: { request_id: "quota", subtype: "success",
    response: { rate_limits: { five_hour: { utilization: used, resets_at: new Date(Date.now() + 3600000).toISOString() } } } } }));
} else if (args.includes("--resume")) {
  state.resumed.push({ account, session: args[args.indexOf("--resume") + 1], prompt: args.at(-1) });
  save();
  console.log("FAKE resumed");
} else {
  const session = args[args.indexOf("--session-id") + 1];
  state.used[account] = 100;
  state.first = { account, session };
  save();
  const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json")));
  for (const group of settings.hooks.StopFailure)
    for (const hook of group.hooks)
      cp.execSync(hook.command, { input: JSON.stringify({ session_id: session, hook_event_name: "StopFailure", error: "rate_limit" }) });
  console.log("FAKE limit reached");
  setInterval(() => {}, 1000);
}
`;

async function boundaries() {
  check("放行后可访问 api.anthropic.com", (await curl("https://api.anthropic.com/")) !== "000");
  const lan = probeableHostAddresses()[0];
  if (lan) check("访问不到宿主局域网地址", (await curl(`http://${lan}/`)) === "000", lan);
  check("直连公网 DNS 被拒", (await curl("--connect-to ::1.1.1.1:53 http://example.com/")) === "000");
}

async function cutoff() {
  const started = Date.now();
  const download = sshExec(
    "curl -s --limit-rate 30k -o /dev/null https://deb.debian.org/debian/ls-lR.gz; echo $?",
    { timeoutMs: 90_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  const before = (await request("GET", "/status")).gate.connections;
  await request("POST", "/pause");
  const code = (await download).trim();
  check("暂停立即切断进行中的下载", before > 0 && code !== "0" && Date.now() - started < 30_000, `curl 退出码 ${code}`);
  check("暂停后不能出网", (await curl("https://api.anthropic.com/")) === "000");
  const session = await cage(["claude", "--version"], { cwd: workspace });
  check("网关未放行时拒绝启动会话", session.code !== 0 && /网络未放行/.test(session.stderr));
  const resumed = await request("POST", "/up");
  check("恢复后重新检查通过", resumed.phase === "ready", resumed.message);
}

const hostGet = (port) =>
  new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/", timeout: 4000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.on("timeout", () => {
      req.destroy();
      resolve(0);
    });
  });

async function waitMapped(guestPort, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const item = ((await request("GET", "/status")).ports ?? []).find((entry) => entry.guest === guestPort);
    if (item) return item;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return undefined;
}

async function portForward() {
  const guestPort = 18080;
  const first = guestPort + 10_000;
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(first, "127.0.0.1", resolve);
  });
  try {
    await sshExec(
      `python3 -m http.server ${guestPort} --bind 127.0.0.1 >/tmp/cage-http.log 2>&1 & echo $! > /tmp/cage-http.pid`,
    );
    const mapped = await waitMapped(guestPort);
    check("虚拟机服务映射到偏移后的本机端口", mapped?.state === "mapped" && mapped.host === first + 10_000, JSON.stringify(mapped));
    check("本机可经映射端口访问虚拟机服务", mapped?.host ? (await hostGet(mapped.host)) === 200 : false, String(mapped?.host ?? ""));
  } finally {
    blocker.close();
    await sshExec("if [ -f /tmp/cage-http.pid ]; then kill $(cat /tmp/cage-http.pid) 2>/dev/null || true; rm -f /tmp/cage-http.pid /tmp/cage-http.log; fi").catch(
      () => undefined,
    );
  }
}

async function proxyMode(original) {
  const seen = new Set();
  const sockets = new Set();
  const proxy = http.createServer();
  proxy.on("connect", (req, client) => {
    seen.add(req.url.split(":")[0]);
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(client).add(upstream);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    await request("PUT", "/config", { upstream: { mode: "proxy", url: `http://127.0.0.1:${proxy.address().port}` } });
    let status = await request("POST", "/check");
    check("本机代理模式检查通过", status.phase === "ready", status.message);
    await curl("https://api.anthropic.com/");
    check("虚拟机流量经过本机代理", seen.has("api.anthropic.com"), `${seen.size} 个域名`);
    proxy.close();
    sockets.forEach((socket) => socket.destroy());
    status = await request("POST", "/check");
    check("代理不可用时保持关闭，不回退直连", status.phase === "blocked" && status.gate.mode === "closed");
  } finally {
    proxy.close();
    await request("PUT", "/config", { upstream: original });
    await request("POST", "/check");
  }
}

async function switching() {
  const real = (await sshExec("readlink -f /home/cage/.local/bin/claude")).trim();
  restore.claude = /fake-claude/.test(real)
    ? `/home/cage/.local/share/claude/versions/${(await sshExec("ls -1 /home/cage/.local/share/claude/versions | sort | tail -n 1")).trim()}`
    : real;
  restore.currentClaude = (await request("GET", "/status")).accounts.find((item) => item.agent === "claude" && item.current)?.id ?? "";
  try {
    await sshExec("rm -f ~/fake-claude.json ~/fake-claude && cat > ~/fake-claude && chmod +x ~/fake-claude && ln -sfn ~/fake-claude ~/.local/bin/claude", {
      input: FAKE_CLAUDE,
    });
    for (const name of ["e2e-A", "e2e-B"]) {
      const account = await request("POST", "/accounts", { agent: "claude", name });
      restore.accounts.push(account.id);
      await request("POST", "/accounts/usage", { id: account.id });
    }
    await request("POST", "/accounts/use", { id: restore.accounts[0] });
    const run = await cage(["claude", "--model", "opus", "原始任务"], { cwd: workspace });
    const state = JSON.parse(await sshExec("cat ~/fake-claude.json"));
    const resumed = state.resumed[0];
    check("限流后自动切换账号并正常结束", run.code === 0 && /FAKE resumed/.test(run.stdout), run.stderr.trim().replace(/\n/g, " | "));
    check(
      "新账号续接同一会话，且不重放原提示词",
      resumed?.account === restore.accounts[1] && resumed?.session === state.first.session && resumed?.prompt !== "原始任务",
    );
    const after = (await request("GET", "/status")).accounts.find((item) => item.id === restore.accounts[0]);
    check("用尽的账号进入冷却", !!after?.cooling);
  } finally {
    await restoreClaude();
    for (const id of restore.accounts.splice(0)) {
      await sshExec(`rm -rf ~/.cage/accounts/claude/${id}`);
      await request("POST", "/accounts/remove", { id });
    }
    if (restore.currentClaude) await request("POST", "/accounts/use", { id: restore.currentClaude });
  }
  check("还原后 claude 仍可运行", /Claude Code/.test(await sshExec("~/.local/bin/claude --version")));
}

let workspace;

async function main() {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cage-e2e-")));
  restore.workspace = workspace;
  const added = await cage(["workspace", "add", workspace]);
  if (added.code) throw new Error(added.stderr);
  const up = await cage(["up"]);
  check("cagemate up 通过全部关键检查", up.code === 0, up.code ? up.stdout : "");
  const original = (await request("GET", "/status")).config;
  restore.upstream = original.upstream;
  try {
    if (up.code === 0) {
      await boundaries();
      await portForward();
      await switching();
      await cutoff();
      await proxyMode(original.upstream);
    }
  } finally {
    await cleanup();
  }
  console.log(`\n${results.filter(Boolean).length}/${results.length} 通过`);
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
