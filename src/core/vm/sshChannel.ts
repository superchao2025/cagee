// 虚拟机 SSH 通道探测与重启决策。vfkit 停止接收新连接时，套接字仍在监听，连接只会排队或被拒绝。
import net from "node:net";

export type ChannelProbe = "ok" | "silent" | "refused";

export const CHANNEL_REASON = "虚拟机的 SSH 通道已失效：新的连接无法建立，需要重启虚拟机";

/** 连接 ssh.sock 并等待 SSH 标识。只连上不算正常：排队中的连接也能连上，但不会有数据。 */
export function probeSshChannel(socketPath: string, timeoutMs = 5_000): Promise<ChannelProbe> {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    let settled = false;
    const finish = (result: ChannelProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("silent"), timeoutMs);
    socket.once("data", (chunk: Buffer) => finish(chunk.toString("latin1").startsWith("SSH-") ? "ok" : "silent"));
    socket.once("error", () => finish("refused"));
    socket.once("close", () => finish("refused"));
  });
}

export interface RestartInput {
  /** 有会话正在执行、正在登录，或命令行会话仍在进行。 */
  busy: boolean;
  /** 最近一小时内的自动重启次数。 */
  recentRestarts: number;
  /** 用户点了“立即重启”。 */
  forced: boolean;
}

export type RestartDecision = "restart" | "wait" | "manual";

export const MAX_AUTO_RESTARTS = 2;

export function decideRestart(input: RestartInput): RestartDecision {
  if (input.forced) return "restart";
  if (input.recentRestarts >= MAX_AUTO_RESTARTS) return "manual";
  return input.busy ? "wait" : "restart";
}
