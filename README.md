# Cagemate（同笼）

在无网卡的虚拟机里运行 Claude Code、Cursor CLI、Codex CLI 和浏览器。虚拟机的全部流量只能经过本机的检查网关，检查不通过就不放行。参考 [Claude-Cage](https://github.com/Lee-xeo/Claude-Cage)，用 Electron + TypeScript 实现的精简版。

## 结构

```
虚拟机（Debian arm64，vfkit，无虚拟网卡）
  claude / cursor agent / codex / chromium
    → tun0（hev-socks5-tunnel）→ vsock 桥接
本机
    → unix socket → SOCKS5 网关（门禁：关闭 / 检查中 / 放行 / 安装）
    → 上游：本机网络 | 本机代理 | 系统代理设置（失败不回退直连）

设备与 Docker（默认关闭，独立于网关）
  adb / xcrun simctl / docker → vsock → 本机过滤代理 → adb 服务 | iOS 模拟器 | Docker
  gradlew / xcodebuild / flutter / adb … → vsock → 在 Mac 上执行，输出实时传回
```

| 目录 | 内容 |
| --- | --- |
| `src/core` | 网关、网络检查、虚拟机生命周期、账号、会话、守护进程与控制接口 |
| `src/main`、`src/renderer` | 桌面应用：主进程、内嵌终端、界面 |
| `src/cli` | `cagemate` 命令行 |
| `src/guest`、`guest` | 虚拟机内的监督进程、探针和安装脚本 |

## 使用

需要 Apple 芯片的 Mac。`vfkit`、系统镜像和虚拟机内组件在首次启动时自动下载。

```bash
npm install
npm start            # 开发运行
npm run package      # 生成 release/mac-arm64/Cagemate.app
```

首次启动会下载系统镜像并安装组件，需要几分钟；之后启动约十几秒。

### 界面

- 左侧：浏览器、网络检查、账号与设置、通用 Agent 和项目列表。点“项目”旁的 `+` 可在本机选定的目录里新建项目，或添加已有目录。项目可用分组整理，最多嵌套两层。项目行上有 Git、启动与部署、修改和移除图标。
- 工作区：点击项目后，中间是终端会话、图文对话和文件混排的标签，右侧是可收起的文件列表，底部是可收起的命令行（虚拟机 / Mac，Mac 命令行不经过检查网关）。关闭会话标签只是收起，可从历史会话里重新打开。标签栏右侧的历史会话、内置任务、回收站按钮按周列出会话。通用 Agent 的文件列表展示虚拟机根目录。`Cmd+J` 开关命令行，`Cmd+Option+B` 开关文件列表，`Cmd+W` 关闭当前标签。
- 重启后进行中且未停止的终端会话会自动恢复；停止的会话在历史会话里手动续接；删除的进入回收站，可续接或彻底删除（连虚拟机里的对话一起去掉，无法恢复）。
- 左侧栏底部：网络状态和延迟，点开可看出口 IP、时区、虚拟机时区时间、网速和已映射端口（在二级菜单里点击复制本机访问地址），也可启动或停止环境。
- 账号与设置：左侧按类别切换通用、账号（Claude、Cursor、Codex 在同一页按工具分组）、会话、快捷任务、MCP 服务、项目与目录、编译与部署、设备与 Docker、网络、虚拟机，也可以搜索设置项。虚拟机页可改 CPU、内存上限、硬盘大小和交换区大小，通用页可选跟随系统（默认）、浅色或深色。内存单位为 G，最多为本机内存的一半。硬盘默认 50G 且只能扩大，交换区默认 16G。
- 登录时只显示虚拟机浏览器，并且每次都打开该账号自己的干净会话；授权完成后自动结束登录，如页面给出代码会自动填回。
- 终端和 HTML 预览里的链接默认在虚拟机浏览器里打开。按住 Ctrl 点击会在本机打开；回环地址会改写成映射后的本机端口。标签右键菜单里的“会话信息”可查看创建时间、当前账号等基础信息。
- 关掉窗口后会话继续运行；退出应用会关闭虚拟机，下次启动会恢复退出前仍在进行中的会话。Codex 续接原来的 thread；0.178 及之后不再重复传入 `--add-dir`。Cursor CLI 与 Grok 同时可用：`agent` 固定为 Cursor CLI，`grok` 固定为 Grok。Cursor 会话只启动 Cursor CLI，Grok 会话只启动 Grok；Grok 续接不再传入 `--add-dir`。

### 命令行

打包版的命令在 `Cagemate.app/Contents/Resources/cagemate`，可自行软链接到 `PATH`。

```bash
cagemate up | stop | status | check | pause | resume
cagemate workspace add <目录>          # 与虚拟机共享项目目录
cagemate workspace group add <名称>    # 新建项目分组，可用 --in 指定上级
cagemate workspace alias <目录> <别名>  # 修改项目显示名称，不改目录
cagemate dep add-common                # 未开启本机编译时，手动添加常见依赖缓存
cagemate login claude --name work      # 登录账号，可添加多个
cagemate claude [参数...]              # 在项目目录内运行
cagemate cursor [参数...]
cagemate grok [参数...]
cagemate login grok --name work
cagemate codex [参数...]
cagemate config upstream proxy socks5://127.0.0.1:7890
cagemate config switch ask|off         # 额度用完时弹框确认或不切换
cagemate config handoff claude,codex,cursor
cagemate ports                         # 查看虚拟机服务映射到本机的端口
cagemate config ports on|off           # 开关端口映射
cagemate config vm cpus 4              # 设置虚拟机 CPU 核数
cagemate config vm memory 8            # 设置虚拟机内存上限（G），最多为本机内存的一半
cagemate config vm disk 50             # 设置虚拟机硬盘大小（G），只能扩大
cagemate config vm swap 16             # 设置虚拟机交换区大小（G），0 为关闭
cagemate devices                       # 查看虚拟机可用的本机设备与容器
cagemate context                       # 查看发给每个会话的通用说明
cagemate config bridge adb|ios|docker|host-build on|off
cagemate config env-agent claude|cursor|codex [模型]   # 选择查找本机编译环境的 agent 和模型
cagemate env [list|scan]               # 查看本机编译环境，或重新扫描
```

## 端口映射

虚拟机启动后，会自动发现其中监听的服务，并映射到本机回环地址。本机端口固定为虚拟机端口加 10000；若已被占用，再继续加 10000，直到 65535。例如虚拟机 `3000` 映射到本机 `13000`，冲突则试 `23000`、`33000`。

- 只映射 `1024` 到 `32767`，不含网关桥接 `1080`、adb 桥接 `5037` 和浏览器显示 `5901`。
- 本机只监听 `127.0.0.1` 和 `::1`，局域网访问不到。
- 映射方向是本机访问虚拟机，不给虚拟机增加出网通道；暂停出网时映射仍可用。
- 用本机浏览器打开这些地址时，页面引用的外部资源走本机网络，不经过检查网关。左侧栏底部的网络状态浮层里可复制本机地址；终端里按住 Ctrl 点击回环地址，也会改写成映射后的本机端口再打开。

## 本机设备与 Docker

虚拟机可以使用本机的 Android 设备、iOS 模拟器以及 Docker。在“设备与 Docker”页开启。在“编译与部署”页开启“在 Mac 上编译和安装”后，编译、打包、部署和安装到真机都在 Mac 上执行。这些开关默认全部关闭。开启后本机 Android 设备和容器端口自动接入。

开启“在 Mac 上编译和安装”后，Cagemate 会让选定的 agent 和模型扫描一次 Mac 上的开发环境，登记结果写进所有会话的通用说明。模型列表由对应工具的 CLI 读取。会话缺少某个环境时执行 `mac env need <名称> [版本]`，本机确实没有的，经你在 Cagemate 里确认后安装。

- 只放行白名单内的请求：Docker 只能挂载项目目录，不能用特权模式，现有容器只读；iOS 应用安装前要在本机确认。
- **“在 Mac 上编译和安装”会突破虚拟机隔离**：构建脚本以你的用户身份在 Mac 上运行，可以读写你的文件。只对可信项目开启。
- **这些通道不经过检查网关**：容器和设备用本机网络直接出网，容器和模拟器还能访问本机回环端口。

完整说明见 [功能与使用说明](docs/功能与使用说明.md#使用本机设备与-docker)。

## MCP 服务

在“账号与设置 → MCP 服务”里添加、启用和删除，Cagemate 把启用的服务写进虚拟机里 Claude Code、Codex、Cursor 和 Grok 的配置。添加可以按字段填写，也可以选 Agent 方式并粘贴安装说明。支持无认证、Bearer、API Key、Basic 和 OAuth 2.0。会话里的 agent 可以用 `cagemate-mcp add` 安装，安装后是“待启用”状态，需要在页面里确认；也可以用 `cagemate-mcp update` 修改、用 `cagemate-mcp remove` 直接删除。远程服务只能是公网地址或虚拟机内的回环地址。公网远程服务由 Cagemate 在本机代理，密钥和令牌不进虚拟机；OAuth 服务（如 Jira）在页面里点一次“登录”，所有工具和账号共用。本地命令的环境变量和虚拟机内服务的密钥在虚拟机里可读。

完整说明见 [功能与使用说明](docs/功能与使用说明.md#mcp-服务)。

## 网络检查

放行前执行 11 项关键检查：出站约束、检测通道、DNS、时区语言（系统跟随出口）、共享目录边界、宿主与局域网隔离、代理故障关闭、UDP、IPv6、出口规则。无论出口国家如何，虚拟机浏览器都使用英文。任一失败或无法验证都会关闭整个网络。出口 IP 通过 `https://checkip.amazonaws.com` 判定。已添加账号的 Claude、Cursor、Codex 还会检查目标域名（`claude.ai`、`api.anthropic.com`、`authenticator.cursor.sh`、`api3.cursor.sh`、`chatgpt.com`、`auth.openai.com`）；某个工具未通过或无法验证时，只限制该工具，其他工具继续使用。没有账号的工具不检查对应目标域名。放行后约每 5 秒复核出口、目标域名和系统设置，约每 30 秒复核浏览器设置；整网检查确认违规时立即断开全部连接并自动重新检查；暂时无法验证或宿主网络变化时只暂停转发（不放行数据），60 秒内验证通过则原连接继续，否则断开。不允许中国大陆出口，但 `cursor.com` 例外：它不做出口检查，按本机分流访问，可能走大陆出口。

## 多账号

每个账号有独立的配置目录，会话历史共享。把某个已登录账号设为当前后，该工具的会话会改用这个账号；正在运行的会话会用新账号续接。确认额度用完后结束当前 CLI，弹出确认框，默认按规则选好下一个可用账号或接手工具；人工确认后才继续。取消或没处理则停留在原会话，原账号额度恢复后自动续接。确认改到其他会话时，原会话停止并留在列表，之后不会自动继续。`off` 时不弹框，同样等待原账号恢复。

## 跨工具接力

同一工具的账号都用完时，确认框默认按可配置的接力顺序改用另一个工具接手（默认 Claude Code → Codex → Cursor）。也可以在界面里右键进行中的会话或回收站里的会话，选“用 … 继续”，弹出与额度耗尽相同的确认框。尚未安装的工具不会出现在这个菜单里。确认后原会话停止并留在列表，再交接。

- 接手方读到的是 [catchup](https://github.com/wilbeibi/catchup) 导出的记录：对话、工具调用和失败输出，不含成功命令的输出，超长内容会截短。不是原生会话状态。
- 同一接力链共用一份追加写入的交接记录。切回原工具时续接它原来的会话，只补充它离开之后的新增内容。
- 交接文件在虚拟机内的 `~/.cage/shared/handoff/`，不写进项目目录。
- 会话记录（可能含代码和密钥）会发送给接手方的服务商。不希望切换时用 `cagemate config switch off`，此时会等待原账号额度恢复。
- 原来的启动参数不带过去，只保留非交互输出（`-p`）和只读的计划模式。

## 验证情况

```bash
npm run typecheck && npm test      # 单元测试
node scripts/e2e.cjs               # 18 项，需要真实虚拟机
```

以下尚未用真实账号验证：

- Claude Code、Cursor CLI 和 Codex CLI 的完整登录。Claude 只验证到打开登录页并等待输入代码。
- 真实的限流信号、确认框选择与额度恢复后续接（目前用虚拟机内的模拟程序验证）。
- Cursor CLI 和 Codex CLI 的实际运行与会话续接。
- 跨工具接力读取真实会话记录（目前用虚拟机内的合成数据和假 CLI 验证）。
- Codex 安装脚本、托管 hook、沙箱，以及 `auth.openai.com` 出口检测。
- 系统代理设置模式。
- MCP 服务在四种工具里的实际加载、Cursor 启用、本机代理与 OAuth 登录（Jira 等真实服务）和本地命令运行环境的安装。
- 设备与 Docker 通道（目前只用模拟的 adb 服务和 Docker 接口做过单元测试），以及转到 Mac 执行的编译和真机安装。

## 已知限制

- Cursor 检查 `authenticator.cursor.sh` 和 `api3.cursor.sh` 的出口；它们走中国大陆出口时只限制 Cursor，其他工具仍可使用。
- 某个工具的目标域名出口检测超时或失败时，只暂停或限制该工具，不会断开整个网络。
- 新增依赖目录，或修改虚拟机 CPU / 内存后，要重启虚拟机才能生效，会中断正在运行的会话。用 `scripts/build-vfkit.sh` 构建修补版 `vfkit` 后，增减项目目录不用重启。
- 依赖缓存目录在开启“在 Mac 上编译和安装”时自动挂载，也可以在“项目与目录 → 缓存目录”里手动添加。挂载按宿主原路径；家目录下的常见缓存会再链接到虚拟机用户目录。`~/.m2/settings.xml` 这类含密钥的配置不会被自动挂载。
- Cursor 会话没有首条提示词记录，标题取终端标题，取不到时显示“Cursor 会话”。
- 端口映射后，若本机服务再启动且只绑定 `127.0.0.1`，会直接报端口占用，这种情况检测不到。
- 应用未签名。

## 许可

移植和参考部分的许可见 `assets/claude-cage.LICENSE`，中国大陆 IP 列表的许可见 `assets/mainland-ipv4.LICENSE`。
