// 虚拟机里的文件在界面上写作 vm: 加绝对路径，和 Mac 上的路径区分开，不会被拿到宿主上解析。

/** 虚拟机根目录。不带结尾斜杠，子路径直接拼成 vm:/etc 这样的形式。 */
export const VM_ROOT = "vm:";

export const isVmPath = (file: string): boolean => file.startsWith(VM_ROOT);

/** 虚拟机内的绝对路径。 */
export const vmPathOf = (file: string): string => (isVmPath(file) ? file.slice(VM_ROOT.length) || "/" : file);

export const vmUri = (absolute: string): string => `${VM_ROOT}${absolute === "/" ? "" : absolute}`;
