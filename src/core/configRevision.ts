// 配置版本冲突的约定：界面和命令行按这条消息判断是否基于最新配置重试。不依赖 Node，渲染进程也会引用。
export const CONFIG_CONFLICT = "配置已在别处修改，请重试";
export const CONFIG_RETRIES = 5;
