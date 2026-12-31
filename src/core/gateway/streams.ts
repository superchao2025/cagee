import type { Socket } from "node:net";

/** 从暂停模式的 socket 精确读取 n 字节，不吞掉后续数据。 */
export function readExact(socket: Socket, n: number): Promise<Buffer> {
  if (n === 0) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off("readable", tryRead);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("连接提前关闭"));
    };
    const tryRead = () => {
      const chunk = socket.read(n) as Buffer | null;
      if (chunk === null) return;
      cleanup();
      if (chunk.length < n) reject(new Error("连接提前关闭"));
      else resolve(chunk);
    };
    socket.on("readable", tryRead);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
    tryRead();
  });
}

/** 读到分隔符为止（含），多读的数据放回缓冲。 */
export function readUntil(socket: Socket, delimiter: string, maxBytes = 16 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      socket.off("readable", tryRead);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("连接提前关闭"));
    };
    const tryRead = () => {
      let chunk: Buffer | null;
      while ((chunk = socket.read() as Buffer | null) !== null) {
        buffer = Buffer.concat([buffer, chunk]);
        const index = buffer.indexOf(delimiter);
        if (index >= 0) {
          cleanup();
          const end = index + delimiter.length;
          if (end < buffer.length) socket.unshift(buffer.subarray(end));
          resolve(buffer.subarray(0, end));
          return;
        }
        if (buffer.length > maxBytes) {
          cleanup();
          reject(new Error("响应头过长"));
          return;
        }
      }
    };
    socket.on("readable", tryRead);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
    tryRead();
  });
}
