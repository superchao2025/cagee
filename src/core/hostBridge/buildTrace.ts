// 虚拟机里的 docker 只用经典构建接口；宿主用 BuildKit 执行后，把进度换成经典格式。

interface Field {
  number: number;
  varint: number;
  bytes: Buffer;
}

function* fields(buffer: Buffer): Generator<Field> {
  let at = 0;
  const varint = () => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (at >= buffer.length) throw new Error("构建进度数据不完整");
      const byte = buffer[at++]!;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
  };
  while (at < buffer.length) {
    const key = varint();
    const number = Math.floor(key / 8);
    const type = key % 8;
    if (type === 0) yield { number, varint: varint(), bytes: Buffer.alloc(0) };
    else if (type === 2) {
      const length = varint();
      yield { number, varint: 0, bytes: buffer.subarray(at, at + length) };
      at += length;
    } else if (type === 1) at += 8;
    else if (type === 5) at += 4;
    else throw new Error("构建进度数据无法解析");
  }
}

export class BuildOutput {
  private readonly steps = new Map<string, { index: number; done: boolean }>();
  private rest = "";

  constructor(private readonly quiet: boolean) {}

  /** 输入上游的 JSON 行，返回发给虚拟机的 JSON 行。 */
  push(chunk: string): string {
    const lines = (this.rest + chunk).split("\n");
    this.rest = lines.pop() ?? "";
    return lines.map((line) => this.line(line)).join("");
  }

  private line(raw: string): string {
    if (!raw.trim()) return "";
    let message: { id?: string; aux?: unknown };
    try {
      message = JSON.parse(raw) as { id?: string; aux?: unknown };
    } catch {
      return `${raw}\n`;
    }
    const json = (value: unknown) => `${JSON.stringify(value)}\r\n`;
    if (message.id === "moby.buildkit.trace" && typeof message.aux === "string") {
      const text = this.trace(Buffer.from(message.aux, "base64"));
      return text && !this.quiet ? json({ stream: text }) : "";
    }
    if (message.id === "moby.image.id") {
      const id = (message.aux as { ID?: string })?.ID ?? "";
      const stream = this.quiet ? `${id}\n` : `Successfully built ${id.replace(/^sha256:/, "").slice(0, 12)}\n`;
      return json({ aux: message.aux }) + json({ stream });
    }
    return `${raw}\n`;
  }

  private trace(data: Buffer): string {
    let out = "";
    const step = (digest: string) => {
      let found = this.steps.get(digest);
      if (!found) {
        found = { index: this.steps.size + 1, done: false };
        this.steps.set(digest, found);
      }
      return found;
    };
    for (const field of fields(data)) {
      if (field.number === 1) {
        let digest = "";
        let name = "";
        let cached = false;
        let completed = false;
        let error = "";
        for (const item of fields(field.bytes)) {
          if (item.number === 1) digest = item.bytes.toString();
          if (item.number === 3) name = item.bytes.toString();
          if (item.number === 4) cached = item.varint === 1;
          if (item.number === 6) completed = true;
          if (item.number === 7) error = item.bytes.toString();
        }
        const known = this.steps.has(digest);
        const current = step(digest);
        if (!known) out += `#${current.index} ${name}\n`;
        if (completed && !current.done) {
          current.done = true;
          if (error) out += `#${current.index} ERROR: ${error}\n`;
          else out += `#${current.index} ${cached ? "CACHED" : "DONE"}\n`;
        }
      } else if (field.number === 3) {
        let digest = "";
        let text = "";
        for (const item of fields(field.bytes)) {
          if (item.number === 1) digest = item.bytes.toString();
          if (item.number === 4) text = item.bytes.toString();
        }
        out += text.replace(/^(?=.)/gm, `#${step(digest).index} `);
      }
    }
    return out;
  }
}
