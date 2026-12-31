import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Gate, HOLD_MS, LEASE_MS, PROBE_HOST } from "../src/core/gateway/gate";
import { probeableHostAddresses } from "../src/core/gateway/hostnet";
import { isPublicIPv4, isPublicName } from "../src/core/gateway/policy";
import { listenGateway } from "../src/core/gateway/socks";
import { readExact, readUntil } from "../src/core/gateway/streams";
import { parseScutilProxy, proxyDialer, systemDialer } from "../src/core/gateway/upstream";
import { tempDir } from "./helpers";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((task) => task()));

function fakeClock() {
  let now = 1_000_000;
  return { clock: { mono: () => now, wall: () => now }, advance: (ms: number) => (now += ms) };
}

function openGate(gate = new Gate()): Gate {
  const { epoch } = gate.beginCheck();
  gate.open(epoch, "r1");
  cleanup.push(() => gate.close("测试结束"));
  return gate;
}

async function serve(handler: (socket: net.Socket) => void): Promise<number> {
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    handler(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
  return (server.address() as net.AddressInfo).port;
}

describe("地址策略", () => {
  it("拒绝回环、内网、链路本地与类 IP 域名", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1"]) {
      expect(isPublicIPv4(ip), ip).toBe(false);
    }
    expect(isPublicIPv4("1.1.1.1")).toBe(true);
    for (const name of ["localhost", "a.local", "router.lan", "0x7f.0x1", "127.1", "single"]) {
      expect(isPublicName(name), name).toBe(false);
    }
    expect(isPublicName("api.anthropic.com")).toBe(true);
  });
});

describe("隔离检查用的宿主地址", () => {
  it("不包含回环与虚拟机自身网段", () => {
    const item = (address: string, internal = false) => ({ address, internal, family: "IPv4" }) as os.NetworkInterfaceInfo;
    const list = probeableHostAddresses({ lo0: [item("127.0.0.1", true)], en0: [item("192.168.1.5")], utun4: [item("198.18.0.1")] });
    expect(list).toEqual(["192.168.1.5"]);
  });
});

describe("门禁", () => {
  const web = { host: "example.com", port: 443 };

  it("默认关闭，检查期间只放行探测服务", () => {
    const gate = new Gate();
    expect(gate.authorize(web).allow).toBe(false);
    gate.beginCheck();
    cleanup.push(() => gate.close("测试结束"));
    expect(gate.authorize(web).allow).toBe(false);
    expect(gate.authorize({ host: PROBE_HOST, port: 80 })).toEqual({ allow: true, route: "probe" });
  });

  it("租约到期关闭，续期可以延长", () => {
    const { clock, advance } = fakeClock();
    const gate = openGate(new Gate(clock));
    advance(LEASE_MS.open - 1);
    expect(gate.renew("r1")).toBe(true);
    advance(LEASE_MS.open - 1);
    expect(gate.authorize(web).allow).toBe(true);
    advance(2);
    expect(gate.authorize(web).allow).toBe(false);
    expect(gate.mode).toBe("closed");
    expect(gate.renew("r1")).toBe(false);
  });

  it("复核进行中推迟到期，检查通过后续期且不断开", () => {
    const { clock, advance } = fakeClock();
    const gate = openGate(new Gate(clock));
    advance(LEASE_MS.open - 1_000);
    expect(gate.extend(HOLD_MS.recheck)).toBe(true);
    advance(30_000);
    expect(gate.authorize(web).allow).toBe(true);
    expect(gate.mode).toBe("open");
    expect(gate.renew("r1")).toBe(true);
    advance(LEASE_MS.open - 1);
    expect(gate.authorize(web).allow).toBe(true);
  });

  it("过期的检查结果不能放行", () => {
    const gate = new Gate();
    const { epoch } = gate.beginCheck();
    gate.close("用户暂停");
    expect(gate.open(epoch, "r1")).toBe(false);
  });

  it("安装状态只放行软件源", () => {
    const gate = new Gate();
    gate.install();
    cleanup.push(() => gate.close("测试结束"));
    expect(gate.authorize({ host: "deb.debian.org", port: 80 }).allow).toBe(true);
    expect(gate.authorize(web).allow).toBe(false);
    expect(gate.authorize({ host: "cursor.com", port: 443 }).allow).toBe(true);
    expect(gate.authorize({ host: "claude.ai", port: 443 }).allow).toBe(true);
    expect(gate.authorize({ host: "chatgpt.com", port: 443 }).allow).toBe(true);
    expect(gate.authorize({ host: "releases.openai.com", port: 443 }).allow).toBe(true);
  });

  it("某个工具受限时只拒绝它的域名，恢复后重新放行", () => {
    const gate = openGate();
    gate.applyTargets({ claude: { state: "failed", detail: "claude.ai：大陆出口" } });
    expect(gate.authorize({ host: "api.anthropic.com", port: 443 }).allow).toBe(false);
    expect(gate.authorize({ host: "claude.ai", port: 443 }).allow).toBe(false);
    expect(gate.authorize({ host: "chatgpt.com", port: 443 }).allow).toBe(true);
    expect(gate.authorize({ host: "example.com", port: 443 }).allow).toBe(true);
    gate.applyTargets({ claude: { state: "passed", detail: "ok" } });
    expect(gate.authorize({ host: "claude.ai", port: 443 }).allow).toBe(true);
  });

  it("DNS 端口一律拒绝", () => {
    const gate = openGate();
    expect(gate.authorize({ host: "api.anthropic.com", port: 443 }).allow).toBe(true);
    expect(gate.authorize({ host: "1.1.1.1", port: 53 }).allow).toBe(false);
    expect(gate.authorize({ host: "1.1.1.1", port: 853 }).allow).toBe(false);
  });

  it("自测通过", () => {
    expect(new Gate().selfTest()).toBe(true);
  });
});

describe("SOCKS5 网关", () => {
  async function start(gate: Gate, echoPort: number) {
    const socketPath = path.join(tempDir(), "g.sock");
    const server = await listenGateway(socketPath, {
      gate,
      // 目标地址的合法性由门禁判断；这里把放行的连接接到本地回显服务。
      dialer: () => async () => net.connect(echoPort, "127.0.0.1"),
      probe: http.createServer(),
    });
    cleanup.push(() => server.close());
    return socketPath;
  }

  async function connect(socketPath: string, host: string, port: number) {
    const socket = net.connect(socketPath);
    socket.on("error", () => undefined);
    cleanup.push(() => socket.destroy());
    socket.write(Buffer.from([5, 1, 0]));
    await readExact(socket, 2);
    const name = Buffer.from(host);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
    const reply = await readExact(socket, 10);
    return { socket, code: reply[1] };
  }

  it("放行时转发数据，关闭门禁立即断开已有连接", async () => {
    const echo = await serve((socket) => socket.pipe(socket));
    const gate = openGate();
    const { socket, code } = await connect(await start(gate, echo), "example.com", 443);
    expect(code).toBe(0);
    socket.write("ping");
    expect((await readExact(socket, 4)).toString()).toBe("ping");
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.resume();
    gate.close("出口变化");
    await closed;
  });

  it("暂停时不转发，恢复后原连接继续传输", async () => {
    let received = "";
    const echo = await serve((socket) => {
      socket.on("data", (chunk) => (received += chunk.toString()));
      socket.pipe(socket);
    });
    const gate = openGate();
    const { socket } = await connect(await start(gate, echo), "example.com", 443);
    socket.write("ping");
    expect((await readExact(socket, 4)).toString()).toBe("ping");
    gate.suspend("出口超时");
    socket.write("pong");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toBe("ping");
    expect(socket.destroyed).toBe(false);
    gate.resume();
    expect((await readExact(socket, 4)).toString()).toBe("pong");
    expect(gate.traffic).toEqual({ up: 8, down: 8 });
  });

  it("暂停期间的新连接排队，恢复后建立", async () => {
    const echo = await serve((socket) => socket.pipe(socket));
    const gate = openGate();
    const socketPath = await start(gate, echo);
    gate.suspend("出口超时");
    let code: number | undefined;
    const pending = connect(socketPath, "example.com", 443).then((result) => {
      code = result.code;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(code).toBeUndefined();
    gate.resume();
    const { socket } = await pending;
    expect(code).toBe(0);
    socket.write("ping");
    expect((await readExact(socket, 4)).toString()).toBe("ping");
  });

  it("暂停中关闭门禁时，已有连接断开，排队连接被拒绝", async () => {
    const echo = await serve((socket) => socket.pipe(socket));
    const gate = openGate();
    const socketPath = await start(gate, echo);
    const { socket } = await connect(socketPath, "example.com", 443);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.resume();
    gate.suspend("出口超时");
    const pending = connect(socketPath, "example.com", 443);
    await new Promise((resolve) => setTimeout(resolve, 50));
    gate.close("出口变化");
    await closed;
    expect((await pending).code).toBe(2);
  });

  it("大量数据经过背压和暂停后完整到达", async () => {
    const echo = await serve((socket) => socket.pipe(socket));
    const gate = openGate();
    const { socket } = await connect(await start(gate, echo), "example.com", 443);
    const payload = Buffer.alloc(4 * 1024 * 1024, 7);
    socket.write(payload);
    gate.suspend("出口超时");
    await new Promise((resolve) => setTimeout(resolve, 50));
    gate.resume();
    let total = 0;
    await new Promise<void>((resolve) => {
      socket.on("data", (chunk) => {
        total += chunk.length;
        if (total >= payload.length) resolve();
      });
      socket.resume();
    });
    expect(total).toBe(payload.length);
  });

  it("关闭状态回复拒绝", async () => {
    const gate = new Gate();
    const { code } = await connect(await start(gate, 1), "example.com", 443);
    expect(code).toBe(2);
    expect(gate.counters.tcpDenied).toBe(1);
  });
});

describe("上游拨号", () => {
  it("SOCKS5 代理收到目标域名", async () => {
    let requested = "";
    const port = await serve(async (socket) => {
      await readExact(socket, 3);
      socket.write(Buffer.from([5, 0]));
      const head = await readExact(socket, 5);
      requested = (await readExact(socket, head[4])).toString();
      await readExact(socket, 2);
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    });
    const socket = await proxyDialer(`socks5://127.0.0.1:${port}`, async () => ["1.2.3.4"])({ host: "example.com", port: 443 });
    socket.destroy();
    expect(requested).toBe("example.com");
  });

  it("HTTP CONNECT 代理，并带认证头", async () => {
    let request = "";
    const port = await serve(async (socket) => {
      request = (await readUntil(socket, "\r\n\r\n")).toString();
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
    });
    const socket = await proxyDialer(`http://u:p@127.0.0.1:${port}`)({ host: "1.1.1.1", port: 443 });
    socket.destroy();
    expect(request).toContain("CONNECT 1.1.1.1:443 HTTP/1.1");
    expect(request).toContain(`Proxy-Authorization: Basic ${Buffer.from("u:p").toString("base64")}`);
  });

  it("代理不可用时直接失败，不回退直连", async () => {
    await expect(proxyDialer("socks5://127.0.0.1:1")({ host: "1.1.1.1", port: 443 })).rejects.toThrow();
  });

  it("域名解析到内网时拒绝", async () => {
    await expect(systemDialer(undefined, async () => ["192.168.1.10"])({ host: "evil.example.com", port: 443 })).rejects.toThrow(/内网/);
  });

  it("绑定的网卡不存在时拒绝", async () => {
    await expect(systemDialer("203.0.113.77")({ host: "1.1.1.1", port: 443 })).rejects.toThrow(/不存在/);
  });

  it("解析系统代理设置", () => {
    expect(parseScutilProxy("  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n")).toBe("http://127.0.0.1:7890");
    expect(() => parseScutilProxy("  HTTPEnable : 0\n")).toThrow();
  });
});
