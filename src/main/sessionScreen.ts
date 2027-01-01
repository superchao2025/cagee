// 在后台渲染会话终端，得到此刻屏幕上的内容和标题。
// CLI 的界面是局部重绘的，原始输出流里会残留旧提示，不能直接拿来匹配。
import { Terminal } from "@xterm/headless";

export class SessionScreen {
  private terminal: Terminal;
  /** CLI 用 OSC 0/2 写进终端的标题。 */
  title = "";

  constructor(cols: number, rows: number) {
    this.terminal = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
    this.terminal.onTitleChange((title) => {
      this.title = title;
    });
  }

  /** 解析是异步的，done 时画面和标题已更新。 */
  write(data: string, done: () => void): void {
    this.terminal.write(data, done);
  }

  resize(cols: number, rows: number): void {
    this.terminal.resize(cols, rows);
  }

  /** 当前屏幕上的非空行。 */
  lines(): string[] {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < this.terminal.rows; row++) {
      const line = buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "";
      if (line.trim()) lines.push(line);
    }
    return lines;
  }
}
