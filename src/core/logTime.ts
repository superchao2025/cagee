// 日志时间：按当前时区格式化，并把旧的 UTC ISO 时间转成同一格式。

const ISO_PREFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)(?=\s|$)/;

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** 当前时区的 `YYYY-MM-DD HH:mm:ss.SSS`。 */
export function formatLogTime(date: Date): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  );
}

/** 把日志行开头的 UTC 时间转成当前时区；已经是本地格式的行保持原样。 */
export function formatLogLine(line: string): string {
  const match = ISO_PREFIX.exec(line);
  if (!match) return line;
  const stamp = Date.parse(match[1]!);
  if (Number.isNaN(stamp)) return line;
  return `${formatLogTime(new Date(stamp))}${line.slice(match[1]!.length)}`;
}
