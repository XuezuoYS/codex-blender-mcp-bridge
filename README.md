# Blender Bridge for Codex

[![发布检查](https://github.com/XuezuoYS/codex-blender-mcp-bridge/actions/workflows/publish.yml/badge.svg?branch=release)](https://github.com/XuezuoYS/codex-blender-mcp-bridge/actions/workflows/publish.yml) · [下载已发布版本](https://github.com/XuezuoYS/codex-blender-mcp-bridge/releases)

这是 [dsh-blender-mcp-bridge](https://github.com/XuezuoYS/dsh-blender-mcp-bridge) 0.1.6 的本地 Codex 移植版。Codex 通过标准输入输出启动 Node.js，再通过本机 TCP 连接 Blender Lab 的 MCP 扩展。建模脚本在 Blender 内运行，日常操作不需要单独启动服务。

## 安装

准备 Node.js 24 和 Blender 5.1 或更高版本。实测环境为 Windows、Node.js 24.22.1、Blender 5.3.0 和 Blender Lab MCP 1.0.3。在 Blender 里启用 [MCP 扩展](https://www.blender.org/lab/mcp-server/)，打开目标工程，启动监听。默认地址为 `127.0.0.1:9876`。

### 从 GitHub 安装

1. 在 Codex 中打开「插件 → 添加 → 添加插件市场」。
2. 粘贴本仓库的 HTTPS 地址，例如 `https://github.com/XuezuoYS/codex-blender-mcp-bridge`。如果使用分叉仓库，请换成对应地址。
3. 在 **Blender Bridge** 市场中安装同名插件，开启新对话。若已安装本地开发版，请先停用旧版，避免重复加载。

安装时可以关闭 Blender。第一次使用前，请确认 Codex 能找到 Git 和 Node.js 24，并在 Blender 中启动 MCP 监听。无需手动下载源码、运行构建或安装 npm 依赖。

也可以在终端执行以下命令，仓库地址按实际发布位置替换。

```powershell
codex plugin marketplace add https://github.com/XuezuoYS/codex-blender-mcp-bridge
codex plugin add codex-blender-mcp-bridge@blender-bridge
```

## 怎么协作

每轮先用 `blender_mcp_status` 确认工程，再用 `blender_mcp_inspect` 检查目标。一次成功的 status 开始一个新的快照周期。保持任务名一致，便于找到脚本和历史产物。

| 工具后缀 | 用途 |
| --- | --- |
| `status`、`inspect` | 查看工程、设备、渲染设置和场景数据。大场景按名称、集合和类型筛选，按页读取。 |
| `exec` | 选择 `code`、`batch` 或 `scriptPath` 之一。批处理共享变量，遇错停止。脚本限任务目录内的 UTF-8 Python 文件，最大 256 KiB。用 `result = {...}` 返回结果。 |
| `snapshot` | 另存工程副本，不覆盖当前文件。默认保留三份，重要副本请另外留存。 |
| `capture` | 截取整个 Blender 窗口，包含界面。 |
| `render`、`render_status` | 渲染 PNG 并恢复原设置。长任务用 `background: true`，按返回的任务名和 jobId 查询，避免重复渲染。 |
| `helpers`、`helper` | 查看和运行辅助脚本。默认列出 23 个，另有 3 个维护工具可在设置页开启。 |

## 打开 Blender Bridge 设置

安装或更新到 `0.1.6.6` 后，开启新对话，选择 Blender Bridge，点击快捷提示或直接输入：

> 打开 Blender Bridge 设置

支持 MCP Apps 的客户端可在对话中显示设置面板。打开和保存设置都无需启动 Blender。面板不在 Codex 的系统设置侧栏里。

| 分组 | 可以调整的内容 |
|---|---|
| 连接与超时 | Blender 的监听地址、端口、并发数和等待时间。连接失败时，先核对两端端口是否一致。 |
| 快照与撤销 | 自动快照的触发条件、间隔和保留份数。 |
| 安全与审计 | Python 操作保护和审计记录。建议保留默认保护。 |
| 任务目录 | 选择跟随工程或工作区，也可以指定绝对路径。 |
| Python 辅助环境 | 查看依赖状态、安装或重建环境。首次安装前建议启动 Blender 并开启 MCP 监听。 |
| 高级与辅助分析 | 点击「展开高级设置」调整辅助脚本超时、输出长度和维护工具开关。 |

修改后点击底部的「保存设置」，新配置会用于后续调用。「恢复默认」只修改表单，保存后才生效。若提示配置已在别处更新，请重新载入后再修改，避免覆盖其他窗口的改动。

### 没看到面板时

若客户端只显示文字，或旧对话中的面板已失效，请在新对话中重新打开。也可以在插件安装目录或源码根目录运行以下命令。

```powershell
npm run settings
```

市场安装的用户可让 Codex 帮忙定位插件目录并运行命令。打开终端打印的完整本机链接，使用期间保持终端运行，用完按 Ctrl+C 关闭。链接每次启动都会变化，请勿转发。两种入口共用同一份配置，请使用相同的 `CODEX_HOME`。

## 文件位置

- 配置保存在 `$CODEX_HOME/codex-blender-mcp-bridge`，未指定时使用用户目录下的 `.codex`。连接、快照、安全、任务和辅助环境各有一份 JSON 文件。
- 已保存的工程默认在旁边建立 `.codex-blender-任务名` 目录。未保存时使用 `CODEX_BLENDER_WORKSPACE`，未设置时使用插件数据目录。可在设置页指定绝对路径。目录内包含快照、截图、渲染文件和 `audit.jsonl`，默认不保存脚本正文。
- 需要图像分析时运行 `npm run setup:helpers`。它用 Blender 自带 Python 创建独立虚拟环境。建模、截图和渲染不需要这一步。

## 恢复和限制

多场景文件中，状态、查询、执行前后的物体计数和渲染相机均以当前场景为准。相机查询结果的 `name` 可直接传给渲染工具，`data` 是镜头数据名。自定义 Python 仍可通过 `bpy.data` 访问其他场景。

超过 12 MiB 的图片会保留原文件。辅助环境可用时，插件会为不超过 6400 万像素的大图附上长边最多 1600 像素的 JPEG 预览。检查透明度、色深和局部细节时请打开原图。未安装辅助环境也能按路径取回文件。

默认在首次写入、每满十次写入后的下一次写入和必要的删除操作前拍快照。写入前应拍的快照失败时，插件拒绝执行。用户可在 Blender 中撤销或打开快照。执行出错时可能已经完成了部分修改，超时或取消也可能只中断等待。请先检查结果，避免重复执行。

同一配置目录、同一端口的桥接进程共用写锁。进程异常退出后如果一直提示忙，请核对锁文件中的进程号，确认相关进程已退出且 Blender 空闲后再清理该锁。写锁无法阻止人工编辑。插件在执行前核对进程、工程和场景，依赖选区的脚本也应自行核对目标。

只运行可信 Python。静态检查、运行时防护和 `readOnly` 都不能隔离任意代码。`readOnly` 跳过自动快照，场景变化检测有遗漏风险。请优先用固定查询。不要把 Blender 端口暴露到公网。

### 安装指定版本

在 [GitHub Releases](https://github.com/XuezuoYS/codex-blender-mcp-bridge/releases) 下载 `codex-blender-mcp-bridge-v四段版本号.zip`，解压到长期保留的目录。选择包含 `.agents` 和 `plugins` 的那一层，打开终端执行以下命令。

```powershell
codex plugin marketplace add .
codex plugin add codex-blender-mcp-bridge@blender-local
```

这个 ZIP 使用 `blender-local` 市场。升级时请把新版解压到同一目录，再执行第二条命令。若之前使用 GitHub 市场版，请先停用旧版，避免加载两份工具。

### 本地开发

Codex 通过 `.agents/plugins/marketplace.json` 找到仓库根目录的插件。发布时请包含这份清单，`.agents/` 下的其他文件继续忽略。开发机的工作区可能有未提交文件，本地安装请用下面的精简构建。

```powershell
npm run build
codex plugin marketplace add ./dist/blender-local
codex plugin add codex-blender-mcp-bridge@blender-local
codex plugin list --marketplace blender-local --json
```

保留 `dist/blender-local`，它是本地市场的来源。更新时按项目规则递增 `plugin.json` 的第四段，重新构建并执行 `codex plugin add codex-blender-mcp-bridge@blender-local`。新对话中选择 Blender Bridge 试用。

运行 `npm run check:install` 可在临时 Codex 配置中验证安装。若 Blender 已关闭，可运行 `npm run check:install -- --offline` 同时检查断开提示。验证脚本读取 Git 文件清单，使用工作区中的文件内容，不修改日常配置。

## 检查和发布

在 GitHub Actions 中选择 [Publish Codex plugin](https://github.com/XuezuoYS/codex-blender-mcp-bridge/actions/workflows/publish.yml)，点击 **Run workflow** 可以只运行检查并下载测试包。正式发布沿用上游的 `release` 分支和标签流程，详见[发布说明](docs/publishing.md)。

[迁移预研](docs/migrationResearch.md) · [测试记录](docs/validation.md) · [MIT 许可](LICENSE) · [来源说明](NOTICE)
