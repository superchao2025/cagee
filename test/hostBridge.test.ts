import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AdbForwards, encode, handleAdb, parseDevices, type AdbContext } from "../src/core/hostBridge/adb";
import { BuildOutput } from "../src/core/hostBridge/buildTrace";
import { Connections, listenUnix, resolveShared } from "../src/core/hostBridge/common";
import { createDockerProxy } from "../src/core/hostBridge/docker";
import { elevated } from "../src/core/hostBridge/dockerPolicy";
import { hashApp, parseSimctl } from "../src/core/hostBridge/ios";
import { NoopPortForwarder } from "../src/core/ports";
import { bridgeScript, missingExtras, requiredExtras } from "../src/core/vm/bridgeGuest";
import { defaultHostBridge } from "../src/core/config";
import { tempDir } from "./helpers";

const root = tempDir("cb-");
const shared = path.join(root, "work");
const outside = path.join(root, "secret");
const closers: (() => void)[] = [];

beforeAll(() => {
  fs.mkdirSync(path.join(shared, "data"), { recursive: true });
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(shared, "escape"));
});

afterAll(() => closers.forEach((close) => close()));

describe("共享目录边界", () => {
  it("接受目录内路径，拒绝软链逃逸与 ..", () => {
    expect(resolveShared(path.join(shared, "data"), [shared])).toBe(path.join(shared, "data"));
    expect(resolveShared(path.join(shared, "not-yet/created"), [shared])).toBe(path.join(shared, "not-yet/created"));
    expect(() => resolveShared(path.join(shared, "escape"), [shared])).toThrow("已共享");
    expect(() => resolveShared(path.join(shared, "escape/new"), [shared])).toThrow("已共享");
    expect(() => resolveShared(`${shared}/data/../../secret`, [shared])).toThrow("路径无效");
    expect(() => resolveShared("/var/run/docker.sock", [shared])).toThrow();
  });
});

// ---- adb ----

const DEVICES = [
  "emulator-5554 device product:sdk model:Pixel transport_id:1",
  "AUTH123 device usb:1-1 model:Phone transport_id:2",
  "SECRET999 device usb:1-2 model:Private transport_id:3",
];

/** 记录代理实际发给本机 adb 的请求。 */
const adbRequests: string[] = [];

function fakeAdbServer(): net.Server {
  return net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let selected = false;
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = parseInt(buffer.subarray(0, 4).toString(), 16);
        if (buffer.length < 4 + length) return;
        const request = buffer.subarray(4, 4 + length).toString();
        buffer = buffer.subarray(4 + length);
        adbRequests.push(request);
        const reply = (text: string) => socket.write(Buffer.concat([Buffer.from("OKAY"), encode(text)]));
        if (selected) {
          socket.write("OKAY");
          if (request.startsWith("shell:")) socket.end("ran\n");
        } else if (request.startsWith("host:transport:")) {
          selected = true;
          socket.write("OKAY");
        } else if (request === "host:version") reply("0029");
        else if (request === "host:devices-l") reply(DEVICES.map((line) => `${line}\n`).join(""));
        else if (request.includes(":forward:tcp:0;")) socket.write(Buffer.concat([Buffer.from("OKAYOKAY"), encode("40001")]));
        else socket.write("OKAY");
      }
    });
  });
}

function adbExchange(socketPath: string, requests: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let output = "";
    let sent = 1;
    socket.on("data", (chunk) => {
      output += chunk.toString();
      if (sent < requests.length && output.startsWith("OKAY")) socket.write(encode(requests[sent++]!));
    });
    socket.on("end", () => {
      socket.end();
      resolve(output);
    });
    socket.on("error", reject);
    socket.write(encode(requests[0]!));
  });
}

describe("adb 过滤代理", () => {
  const socketPath = path.join(root, "adb.sock");
  const ports = new NoopPortForwarder();
  let blocked: string | undefined;

  beforeAll(async () => {
    const upstream = fakeAdbServer();
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const serverPort = (upstream.address() as net.AddressInfo).port;
    const context: AdbContext = {
      blocked: () => blocked,
      allowed: (serial) => serial === "emulator-5554" || serial === "AUTH123",
      serverPort,
      ensureServer: async () => undefined,
      hostPort: (guest) => (guest === 8081 ? 18081 : undefined),
      refreshPorts: async () => undefined,
      forwards: new AdbForwards(ports, serverPort),
    };
    const proxy = net.createServer({ allowHalfOpen: true }, (client) => handleAdb(client, context));
    await listenUnix(proxy, socketPath);
    closers.push(() => upstream.close(), () => proxy.close());
  });

  beforeEach(() => {
    adbRequests.length = 0;
    blocked = undefined;
  });

  it("设备列表只含已授权设备", async () => {
    const output = await adbExchange(socketPath, ["host:devices-l"]);
    expect(output).toContain("AUTH123");
    expect(output).toContain("emulator-5554");
    expect(output).not.toContain("SECRET999");
    expect(parseDevices(DEVICES.join("\n")).map((item) => item.emulator)).toEqual([true, false, false]);
  });

  it("拒绝未授权设备与影响本机 adb 服务的请求", async () => {
    for (const request of [
      "host:transport:SECRET999",
      "host:transport-id:3",
      "host-serial:SECRET999:get-state",
      "host:transport:model:Private",
      "host:kill",
      "host:connect:10.0.0.2:5555",
      "host:pair:000000:10.0.0.2:5555",
    ]) {
      expect(await adbExchange(socketPath, [request]), request).toMatch(/^FAIL/);
    }
    expect(adbRequests.filter((item) => item !== "host:devices-l")).toEqual([]);
  });

  it("有多台设备时不替用户挑选", async () => {
    expect(await adbExchange(socketPath, ["host:transport-any"])).toContain("more than one");
    expect(await adbExchange(socketPath, ["host:transport-usb", "shell:id"])).toContain("ran");
    expect(adbRequests).toContain("host:transport:AUTH123");
  });

  it("reverse 只能指向已映射的虚拟机端口", async () => {
    await adbExchange(socketPath, ["host:transport:AUTH123", "shell:id"]);
    adbRequests.length = 0;
    for (const service of [
      "reverse:forward:tcp:8081;tcp:5037",
      "reverse:forward:tcp:1;localfilesystem:/var/run/docker.sock",
      "root:",
    ]) {
      expect(await adbExchange(socketPath, ["host:transport:AUTH123", service]), service).toContain("FAIL");
    }
    expect(adbRequests.every((item) => item.startsWith("host:"))).toBe(true);
    const client = net.connect(socketPath);
    client.on("error", () => undefined);
    client.write(encode("host:transport:AUTH123"));
    await new Promise((resolve) => client.once("data", resolve));
    client.write(encode("reverse:forward:tcp:8081;tcp:8081"));
    await new Promise((resolve) => client.once("data", resolve));
    client.destroy();
    expect(adbRequests).toContain("reverse:forward:tcp:8081;tcp:18081");
  });

  it("forward 经反向转发接进虚拟机", async () => {
    const output = await adbExchange(socketPath, ["host-serial:AUTH123:forward:tcp:6100;tcp:7000"]);
    expect(output).toBe("OKAYOKAY");
    expect(ports.reverseTarget(6100)).toBe(40001);
    expect(await adbExchange(socketPath, ["host:list-forward"])).toContain("AUTH123 tcp:6100 tcp:7000");
    expect(await adbExchange(socketPath, ["host-serial:AUTH123:killforward:tcp:6100"])).toBe("OKAYOKAY");
    expect(ports.reverseTarget(6100)).toBeUndefined();
    expect(await adbExchange(socketPath, ["host-serial:AUTH123:forward:localfilesystem:/tmp/x;tcp:7000"])).toMatch(/^FAIL/);
  });

  it("通道关闭时只回答版本号", async () => {
    blocked = "Cagemate 未开启 Android 设备";
    expect(await adbExchange(socketPath, ["host:version"])).toBe("OKAY00040029");
    expect(await adbExchange(socketPath, ["host:devices"])).toMatch(/^FAIL/);
    expect(adbRequests).toEqual([]);
  });
});

// ---- Docker ----

const OWNED = "a".repeat(64);
const FOREIGN = "b".repeat(64);

interface Seen {
  method: string;
  url: string;
  body: string;
}

const seen: Seen[] = [];

function fakeDocker(): http.Server {
  const container = (id: string, owned: boolean) => ({
    Id: id,
    Name: owned ? "/mine" : "/mysql8",
    Config: { Labels: owned ? { "dev.cagemate.container": "1" } : {}, Env: ["MYSQL_ROOT_PASSWORD=topsecret"] },
    State: { Status: "running" },
    HostConfig: { Binds: owned ? [`${path.join(shared, "data")}:/data`] : ["/Users/me/private:/data"] },
    Mounts: [{ Source: "/Users/me/private" }],
  });
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, body });
      const url = req.url!.replace(/^\/v[\d.]+/, "").split("?")[0]!;
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (url === "/_ping") {
        res.writeHead(200, { "builder-version": "2" });
        return res.end("OK");
      }
      if (url === `/containers/${OWNED}/json` || url === "/containers/mine/json") return json(200, container(OWNED, true));
      if (url === `/containers/${FOREIGN}/json` || url === "/containers/mysql8/json") return json(200, container(FOREIGN, false));
      if (url === "/containers/create") return json(201, { Id: OWNED });
      if (url === "/volumes/foreignvol") return json(200, { Name: "foreignvol", Labels: {} });
      if (url === "/volumes/create") return json(201, {});
      if (url.startsWith("/volumes/")) return json(404, { message: "no such volume" });
      if (url === "/containers/json") return json(200, []);
      if (url === "/networks/mdm_default") return json(200, { Labels: {} });
      if (url === "/networks/appnet") return json(200, { Labels: {}, Driver: "bridge" });
      if (url === "/networks/abc123") return json(200, { Labels: {}, Driver: "host" });
      if (url === "/exec/abcd/json") return json(200, { ContainerID: FOREIGN });
      if (url === "/exec/beef/json") return json(200, { ContainerID: OWNED });
      json(200, {});
    });
  });
  server.on("upgrade", (req, socket, head) => {
    seen.push({ method: req.method!, url: req.url!, body: head.toString() });
    socket.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    socket.on("data", (chunk) => socket.end(`echo:${chunk}`));
  });
  return server;
}

describe("Docker 白名单代理", () => {
  const upstreamPath = path.join(root, "up.sock");
  const socketPath = path.join(root, "docker.sock");
  let manage = false;

  beforeAll(async () => {
    const upstream = fakeDocker();
    await listenUnix(upstream, upstreamPath);
    const proxy = createDockerProxy({ blocked: () => undefined, socket: () => upstreamPath, shared: () => [shared], manage: () => manage }, new Connections());
    await listenUnix(proxy, socketPath);
    closers.push(() => upstream.close(), () => proxy.close());
  });

  beforeEach(() => {
    seen.length = 0;
    manage = false;
  });

  function call(method: string, route: string, body?: unknown): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        { socketPath, method, path: route, agent: false, headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, text, headers: res.headers }));
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  }

  const create = (body: Record<string, unknown>) => call("POST", "/v1.47/containers/create?name=x", { Image: "alpine", ...body });
  const sent = () => seen.filter((item) => item.method !== "GET");

  it("拒绝越权的容器配置", async () => {
    const cases: Record<string, unknown>[] = [
      { HostConfig: { Privileged: true } },
      { HostConfig: { privileged: true } },
      { hostconfig: { Privileged: true } },
      { HostConfig: { Binds: [`${outside}:/x`] } },
      { HostConfig: { Binds: [`${path.join(shared, "escape")}:/x`] } },
      { HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock"] } },
      { HostConfig: { Binds: ["foreignvol:/x"] } },
      { HostConfig: { Mounts: [{ Type: "bind", Source: "/etc", Target: "/x" }] } },
      { HostConfig: { Mounts: [{ Type: "volume", Target: "/x", VolumeOptions: { DriverConfig: { Name: "local", Options: { o: "bind", device: "/" } } } }] } },
      { HostConfig: { Mounts: [{ type: "bind", source: "/etc", target: "/x" }] } },
      { HostConfig: { NetworkMode: "host" } },
      { HostConfig: { NetworkMode: "mdm_default" } },
      { HostConfig: { NetworkMode: `container:${FOREIGN}` } },
      { HostConfig: { PidMode: "host" } },
      { HostConfig: { CapAdd: ["SYS_ADMIN"] } },
      { HostConfig: { SecurityOpt: ["seccomp=unconfined"] } },
      { HostConfig: { Devices: [{ PathOnHost: "/dev/kvm" }] } },
      { HostConfig: { VolumesFrom: ["mysql8"] } },
    ];
    for (const item of cases) expect((await create(item)).status, JSON.stringify(item)).toBe(403);
    expect(sent()).toEqual([]);
  });

  it("放行的容器会改写路径、端口、重启策略并打标签", async () => {
    const reply = await create({
      HostConfig: {
        Binds: [`${path.join(shared, "data")}:/data:ro`],
        PortBindings: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "8080" }] },
        RestartPolicy: { Name: "unless-stopped" },
        Privileged: false,
        LogConfig: { Type: "", Config: {} },
        MemorySwappiness: -1,
      },
    });
    expect(reply.status).toBe(201);
    const body = JSON.parse(sent()[0]!.body);
    expect(body.HostConfig.PortBindings["80/tcp"][0].HostIp).toBe("127.0.0.1");
    expect(body.HostConfig.RestartPolicy.Name).toBe("no");
    expect(body.Labels["dev.cagemate.container"]).toBe("1");
    expect(sent()[0]!.url).toBe("/v1.47/containers/create?name=x");
  });

  it("现有容器只能看状态和日志", async () => {
    for (const [method, route] of [
      ["POST", `/containers/${FOREIGN}/stop`],
      ["POST", "/containers/mysql8/kill"],
      ["POST", "/containers/mysql8/exec"],
      ["POST", "/containers/mysql8/update"],
      ["POST", "/containers/mysql8/rename?name=y"],
      ["DELETE", "/containers/mysql8?force=1"],
      ["GET", "/containers/mysql8/archive?path=/etc"],
      ["GET", "/containers/mysql8/export"],
      ["GET", "/containers/mysql8/top"],
      ["POST", "/exec/abcd/start"],
    ] as const) {
      expect((await call(method, route, method === "POST" ? {} : undefined)).status, `${method} ${route}`).toBe(403);
    }
    expect(sent()).toEqual([]);

    const inspect = await call("GET", "/containers/mysql8/json");
    expect(inspect.status).toBe(200);
    expect(inspect.text).not.toContain("topsecret");
    expect(inspect.text).not.toContain("/Users/me/private");
    expect((await call("GET", "/containers/mysql8/logs?stdout=1")).status).toBe(200);
  });

  it("开启操作本机原有容器后可以启停、进入和删除，提权配置和卷删除仍拦截", async () => {
    manage = true;
    for (const route of ["/containers/mysql8/stop", "/containers/mysql8/start"]) expect((await call("POST", route)).status, route).toBe(200);
    expect((await call("POST", "/containers/mysql8/exec", { Cmd: ["id"] })).status).toBe(200);
    expect((await call("POST", "/containers/mysql8/exec", { Cmd: ["id"], Privileged: true })).status).toBe(403);
    expect((await call("DELETE", "/containers/mysql8?v=1")).status).toBe(403);
    expect((await call("DELETE", "/containers/mysql8?force=1")).status).toBe(200);
    expect((await call("DELETE", "/volumes/foreignvol")).status).toBe(403);
    expect((await create({ HostConfig: { Privileged: true } })).status).toBe(403);
    expect((await create({ HostConfig: { NetworkMode: "appnet", Binds: ["foreignvol:/x"] } })).status).toBe(201);
    expect((await create({ HostConfig: { NetworkMode: "abc123" } })).status).toBe(403);
    expect((await call("GET", "/containers/mysql8/json")).text).toContain("topsecret");
  });

  it("能提权的原有容器开启后仍只能查看", () => {
    const home = "/Users/me";
    const bind = (source: string) => ({ Mounts: [{ Type: "bind", Source: source }] });
    for (const info of [
      { HostConfig: { Privileged: true } },
      { HostConfig: { PidMode: "host" } },
      { HostConfig: { CapAdd: ["CAP_SYS_ADMIN"] } },
      bind("/var/run/docker.sock"),
      bind("/var/run"),
      bind("/"),
      bind("/Users"),
      bind("/host_mnt/Users/me"),
      bind("/Users/me/.ssh"),
      bind("/Users/me/.kube/config"),
      { HostConfig: { Binds: ["/Users/me/.aws:/aws"] } },
    ]) {
      expect(elevated(info, home), JSON.stringify(info)).toBe(true);
    }
    expect(elevated({ ...bind("/Users/me/work/data"), HostConfig: { CapAdd: ["IPC_LOCK"] } }, home)).toBe(false);
  });

  it("自己创建的容器可以停止与删除", async () => {
    expect((await call("POST", "/containers/mine/stop?t=1")).status).toBe(200);
    expect((await call("DELETE", `/containers/${OWNED}?force=1`)).status).toBe(200);
    expect(sent().map((item) => item.url)).toEqual([`/containers/${OWNED}/stop?t=1`, `/containers/${OWNED}?force=1`]);
  });

  it("拒绝列表外接口、路径绕过和危险参数", async () => {
    for (const [method, route] of [
      ["POST", "/containers/prune"],
      ["POST", "/images/prune"],
      ["DELETE", "/images/mysql:8"],
      ["POST", "/images/mysql/push"],
      ["POST", "/images/load"],
      ["GET", "/images/get?names=mysql"],
      ["POST", "/commit?container=mysql8"],
      ["POST", "/swarm/init"],
      ["POST", "/session"],
      ["POST", "/grpc"],
      ["POST", "/plugins/pull"],
      ["GET", "/containers/mine/%2e%2e/mysql8/json"],
      ["GET", "/containers/../swarm"],
      ["POST", "/build?networkmode=host"],
      ["POST", "/build?remote=http://example.com/x"],
      ["POST", "/images/create?fromSrc=-&repo=mysql"],
      ["DELETE", "/volumes/foreignvol"],
      ["DELETE", "/networks/mdm_default"],
    ] as const) {
      expect((await call(method, route)).status, `${method} ${route}`).toBeGreaterThanOrEqual(400);
    }
    expect(sent()).toEqual([]);
  });

  it("构建走 BuildKit 并打镜像标签", async () => {
    expect((await call("GET", "/_ping")).headers["builder-version"]).toBe("1");
    seen.length = 0;
    expect((await call("POST", "/build?t=a:1&version=1&ulimits=null")).status).toBe(200);
    const url = new URL(sent()[0]!.url, "http://docker");
    expect(url.searchParams.get("version")).toBe("2");
    expect(JSON.parse(url.searchParams.get("labels")!)).toEqual({ "dev.cagemate.image": "1" });
  });

  it("attach 接管连接做双向传输，现有容器拒绝", async () => {
    const upgrade = (id: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(socketPath);
        let output = "";
        let wrote = false;
        socket.on("data", (chunk) => {
          output += chunk;
          if (!wrote && output.startsWith("HTTP/1.1 101")) {
            wrote = true;
            socket.write("hello");
          }
        });
        socket.on("end", () => resolve(output));
        socket.on("error", reject);
        socket.write(`POST /v1.47/containers/${id}/attach?stream=1&stdin=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
      });
    expect(await upgrade(OWNED)).toContain("echo:hello");
    expect(await upgrade(FOREIGN)).toContain("403");
  });

  it("exec start 的请求体经校验后转发", async () => {
    const socket = net.connect(socketPath);
    const body = JSON.stringify({ Detach: false, Tty: false });
    socket.write(
      `POST /exec/abcd/start HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    const output = await new Promise<string>((resolve) => socket.once("data", (chunk) => resolve(chunk.toString())));
    socket.destroy();
    expect(output).toContain("403");
    expect(output).toContain("本机原有的容器");

    const owned = net.connect(socketPath);
    const extra = JSON.stringify({ Detach: false, Tty: false, Privileged: false });
    owned.write(
      `POST /exec/beef/start HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: ${extra.length}\r\n\r\n`,
    );
    setTimeout(() => owned.write(extra), 20);
    const first = await new Promise<string>((resolve) => owned.once("data", (chunk) => resolve(chunk.toString())));
    owned.destroy();
    expect(first).toContain("101 UPGRADED");
    expect(JSON.parse(seen.at(-1)!.body || "{}")).toEqual({ Detach: false, Tty: false });
  });
});

describe("构建进度转换", () => {
  const field = (number: number, value: Buffer) => Buffer.concat([Buffer.from([(number << 3) | 2, value.length]), value]);

  it("把 BuildKit 进度和镜像 ID 换成经典格式", () => {
    const vertex = Buffer.concat([field(1, Buffer.from("sha256:1")), field(3, Buffer.from("[1/1] RUN true"))]);
    const log = Buffer.concat([field(1, Buffer.from("sha256:1")), field(4, Buffer.from("hi\n"))]);
    const trace = Buffer.concat([field(1, vertex), field(3, log)]).toString("base64");
    const output = new BuildOutput(false).push(
      `${JSON.stringify({ id: "moby.buildkit.trace", aux: trace })}\n${JSON.stringify({ id: "moby.image.id", aux: { ID: "sha256:0123456789abcdef" } })}\n`,
    );
    expect(output).toContain("#1 [1/1] RUN true");
    expect(output).toContain("#1 hi");
    expect(output).toContain("Successfully built 0123456789ab");
  });
});

describe("simctl 白名单", () => {
  it("放行清单内子命令", () => {
    expect(parseSimctl(["list", "-j", "devices"], shared).args).toEqual(["list", "-j", "devices"]);
    expect(parseSimctl(["install", "booted", "data/My.app"], shared)).toEqual({ args: ["install", "booted"], app: path.join(shared, "data/My.app") });
    expect(parseSimctl(["io", "booted", "screenshot", "a.png"], shared).screenshot).toBe(path.join(shared, "a.png"));
    expect(() => parseSimctl(["launch", "--console", "booted", "com.example"], shared)).not.toThrow();
    expect(() => parseSimctl(["spawn", "booted", "log", "stream", "--predicate", 'process == "App"'], shared)).not.toThrow();
  });

  it("拒绝执行任意程序、删除设备和读写本机文件", () => {
    for (const args of [
      ["spawn", "booted", "/bin/sh", "-c", "id"],
      ["spawn", "booted", "log", "show", "/Users/me/x.logarchive"],
      ["spawn", "booted", "log", "collect"],
      ["erase", "all"],
      ["delete", "booted"],
      ["create", "x", "y"],
      ["uninstall", "booted", "com.example"],
      ["launch", "--stdout=/Users/me/.zshrc", "booted", "com.example"],
      ["openurl", "booted", "file:///etc/passwd"],
      ["io", "booted", "recordVideo", "a.mov"],
      ["list", "--json-output=/tmp/x"],
      ["getenv", "booted", "HOME"],
    ]) {
      expect(() => parseSimctl(args, shared), args.join(" ")).toThrow();
    }
  });

  it("应用内指向目录外的软链被拒绝", () => {
    const app = path.join(root, "Bad.app");
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, "bin"), "x");
    const first = hashApp(app);
    fs.writeFileSync(path.join(app, "bin"), "y");
    expect(hashApp(app)).not.toBe(first);
    fs.symlinkSync("/etc", path.join(app, "etc"));
    expect(() => hashApp(app)).toThrow("软链");
  });
});

describe("虚拟机内设置", () => {
  it("按开关决定附加组件与环境", () => {
    const bridge = { ...defaultHostBridge(), adb: true, docker: true };
    expect(requiredExtras(bridge)).toEqual(["adb", "docker", "kubectl"]);
    expect(requiredExtras({ ...bridge, hostBuild: true })).toEqual(["docker", "kubectl"]);
    expect(missingExtras(["adb", "docker"], "installed-docker=\n")).toEqual(["adb"]);
    const off = bridgeScript({ bridge, hostHome: "/Users/me", context: "" });
    expect(off).toContain("DOCKER_BUILDKIT=0");
    expect(off).not.toContain("mount --bind");
    expect(off).toContain("-delete");
    const vm = { ...bridge, dockerPrefer: "vm" as const };
    expect(requiredExtras(vm)).toEqual(["adb", "docker", "dockerd", "kubectl"]);
    expect(requiredExtras({ ...vm, docker: false })).toEqual(["adb", "kubectl"]);
    const preferVm = bridgeScript({ bridge: vm, hostHome: "/Users/me", context: "" });
    expect(preferVm).toContain("'DOCKER_HOST=unix:///run/docker-vm.sock' 'DOCKER_BUILDKIT=1' > /etc/cagee/env.d/docker.env");
    expect(preferVm).toContain("/usr/local/bin/docker-mac");
    const on = bridgeScript({ bridge: { ...bridge, hostBuild: true }, hostHome: "/Users/me", context: "" });
    expect(on).toContain("mac-shim");
    expect(on).toContain("/Users/me/Library/Android/sdk/platform-tools");
  });
});
