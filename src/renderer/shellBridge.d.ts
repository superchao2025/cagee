// 底部命令行的预加载接口，与 globals.d.ts 里的 CagemateBridge 合并。
interface CagemateBridge {
  shells: {
    list(): Promise<import("../main/shells").ShellInfo[]>;
    output(id: string): Promise<string>;
    open(request: import("../main/shells").ShellRequest): Promise<string>;
    input(id: string, data: string): void;
    resize(id: string, cols: number, rows: number): void;
    close(id: string): void;
    subscribe(listener: (event: import("../main/shells").ShellEvent) => void): void;
  };
}
