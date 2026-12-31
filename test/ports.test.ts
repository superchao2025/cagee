import { describe, expect, it } from "vitest";
import {
  allocateHostPort,
  GRACE_MS,
  parseSsListen,
  PortForwarder,
  type GuestListen,
  type PortIo,
} from "../src/core/ports";

class FakeIo implements PortIo {
  guest = "";
  occupied = new Set<number>();
  stolen = new Set<number>();
  forwarded = new Map<number, number>();
  fail = new Set<number>();

  async listGuest(): Promise<string> {
    return this.guest;
  }

  async hostOccupied(port: number): Promise<boolean> {
    return this.occupied.has(port) || this.stolen.has(port);
  }

  async hostStolen(port: number): Promise<boolean> {
    return this.stolen.has(port);
  }

  async forward(guest: GuestListen, hostPort: number): Promise<void> {
    if (this.fail.has(hostPort) || this.occupied.has(hostPort) || this.stolen.has(hostPort)) {
      throw new Error(`bind ${hostPort}`);
    }
    this.forwarded.set(guest.port, hostPort);
    this.occupied.add(hostPort);
  }

  async cancel(guest: GuestListen, hostPort: number): Promise<void> {
    this.forwarded.delete(guest.port);
    this.occupied.delete(hostPort);
  }

  reversed = new Map<number, number>();

  async reverse(guestPort: number, hostPort: number): Promise<void> {
    this.reversed.set(guestPort, hostPort);
  }

  async cancelReverse(guestPort: number): Promise<void> {
    this.reversed.delete(guestPort);
  }

  async ensureMaster(): Promise<void> {}
  async closeMaster(): Promise<void> {}
}

function listen(...ports: number[]): string {
  return ports.map((port) => `LISTEN 0 128 127.0.0.1:${port} 0.0.0.0:*`).join("\n");
}

describe("端口解析", () => {
  it("解析 ss 输出并排除内部端口与范围外端口", () => {
    const output = [
      "LISTEN 0 128 127.0.0.1:3000 0.0.0.0:*",
      "LISTEN 0 128 0.0.0.0:5173 0.0.0.0:*",
      "LISTEN 0 128 *:8080 *:*",
      "LISTEN 0 128 [::1]:4173 [::]:*",
      "LISTEN 0 128 [::]:9229 [::]:*",
      "LISTEN 0 128 127.0.0.1:1080 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:5901 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:80 0.0.0.0:*",
      "LISTEN 0 128 127.0.0.1:40000 0.0.0.0:*",
      "LISTEN 0 128 10.0.0.8:3001 0.0.0.0:*",
    ].join("\n");
    expect(parseSsListen(output)).toEqual([
      { port: 3000, host: "127.0.0.1" },
      { port: 4173, host: "::1" },
      { port: 5173, host: "127.0.0.1" },
      { port: 8080, host: "127.0.0.1" },
      { port: 9229, host: "::1" },
    ]);
  });

  it("同一端口同时监听 IPv4 与 IPv6 时走 IPv4", () => {
    expect(parseSsListen("LISTEN 0 128 127.0.0.1:3000 0.0.0.0:*\nLISTEN 0 128 [::1]:3000 [::]:*")).toEqual([
      { port: 3000, host: "127.0.0.1" },
    ]);
  });
});

describe("端口分配", () => {
  it("固定偏移 10000，冲突则继续偏移", async () => {
    const occupied = new Set([13_000, 23_000]);
    expect(await allocateHostPort(13_000, (port) => occupied.has(port))).toBe(33_000);
  });

  it("已被其他映射占用的端口视为冲突", async () => {
    expect(await allocateHostPort(13_000, () => false, new Set([13_000]))).toBe(23_000);
  });

  it("超过 65535 仍无空闲端口则失败", async () => {
    expect(await allocateHostPort(62_767, () => true)).toBeNull();
    expect(await allocateHostPort(65_000, () => false)).toBe(65_000);
    expect(await allocateHostPort(65_536, () => false)).toBeNull();
  });
});

describe("端口转发", () => {
  it("按虚拟机端口从小到大分配，冲突时继续偏移", async () => {
    const io = new FakeIo();
    io.guest = listen(3000, 13_000);
    io.occupied.add(13_000);
    const forwarder = new PortForwarder({ io });
    await forwarder.start();
    try {
      expect(forwarder.list()).toEqual([
        { guest: 3000, host: 23_000, state: "mapped" },
        { guest: 13_000, host: 23_000 + 10_000, state: "mapped" },
      ]);
    } finally {
      await forwarder.stop();
    }
  });

  it("连续偏移后仍无空闲端口则标记冲突", async () => {
    const io = new FakeIo();
    io.guest = listen(30_000);
    io.occupied.add(40_000);
    io.occupied.add(50_000);
    io.occupied.add(60_000);
    const forwarder = new PortForwarder({ io });
    await forwarder.start();
    try {
      expect(forwarder.list()).toEqual([{ guest: 30_000, host: null, state: "conflict" }]);
    } finally {
      await forwarder.stop();
    }
  });

  it("映射后本机端口被其他进程占用则继续偏移", async () => {
    const io = new FakeIo();
    io.guest = listen(3000);
    const forwarder = new PortForwarder({ io });
    await forwarder.start();
    try {
      expect(forwarder.list()).toEqual([{ guest: 3000, host: 13_000, state: "mapped" }]);
      io.stolen.add(13_000);
      await forwarder.tick();
      expect(forwarder.list()).toEqual([{ guest: 3000, host: 23_000, state: "mapped" }]);
    } finally {
      await forwarder.stop();
    }
  });

  it("服务短暂消失后恢复仍使用原映射端口", async () => {
    const io = new FakeIo();
    io.guest = listen(3000);
    let now = 1_000;
    const forwarder = new PortForwarder({ io, now: () => now });
    await forwarder.start();
    try {
      expect(forwarder.list()[0]?.host).toBe(13_000);
      io.guest = "";
      await forwarder.tick();
      expect(forwarder.list()).toEqual([]);
      now += GRACE_MS - 1;
      io.guest = listen(3000);
      await forwarder.tick();
      expect(forwarder.list()).toEqual([{ guest: 3000, host: 13_000, state: "mapped" }]);
    } finally {
      await forwarder.stop();
    }
  });
});

describe("反向转发", () => {
  it("接进虚拟机的端口不再映射回本机，丢失后补上", async () => {
    const io = new FakeIo();
    const forwarder = new PortForwarder({ io });
    io.guest = listen(3306);
    await forwarder.start();
    expect(io.forwarded.get(3306)).toBe(13306);
    await forwarder.reverse(3306, 3306);
    expect(io.forwarded.has(3306)).toBe(false);
    await forwarder.tick();
    expect(io.forwarded.has(3306)).toBe(false);
    io.reversed.clear();
    io.guest = "";
    await forwarder.restore();
    expect(io.reversed.get(3306)).toBe(3306);
    await forwarder.unreverse(3306);
    expect(io.reversed.size).toBe(0);
    expect(forwarder.reverseTarget(3306)).toBeUndefined();
    await forwarder.stop();
  });
});

describe("反向转发失败", () => {
  it("虚拟机端口被占用时保留原有映射", async () => {
    const io = new FakeIo();
    io.reverse = async () => {
      throw new Error("in use");
    };
    const forwarder = new PortForwarder({ io });
    io.guest = listen(3306);
    await forwarder.start();
    await expect(forwarder.reverse(3306, 3306)).rejects.toThrow("in use");
    expect(io.forwarded.get(3306)).toBe(13306);
    expect(forwarder.reverseTarget(3306)).toBeUndefined();
    await forwarder.stop();
  });
});
