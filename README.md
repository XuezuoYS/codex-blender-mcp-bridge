# Blender Bridge for Codex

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

## 首次使用

> 检查当前 Blender 的场景、相机和灯光，告诉我接下来会修改哪些物体，暂时不要写入。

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

## 文件和设置

- 在项目根目录运行 `npm run settings`，打开终端打印的本机地址。保存后服务会重新读取配置。用完按 Ctrl+C 关闭。此页面独立于 Codex 设置界面。
- 配置保存在 `$CODEX_HOME/codex-blender-mcp-bridge`，未指定时使用用户目录下的 `.codex`。连接、快照、安全、任务和辅助环境各有一份 JSON 文件。
- 已保存的工程默认在旁边建立 `.codex-blender-任务名` 目录。未保存时使用 `CODEX_BLENDER_WORKSPACE`，未设置时使用插件数据目录。可在设置页指定绝对路径。目录内包含快照、截图、渲染文件和 `audit.jsonl`，默认不保存脚本正文。
- 需要图像分析时运行 `npm run setup:helpers`。它用 Blender 自带 Python 创建独立虚拟环境。建模、截图和渲染不需要这一步。

## 恢复和限制

多场景文件中，状态、查询、执行前后的物体计数和渲染相机均以当前场景为准。相机查询结果的 `name` 可直接传给渲染工具，`data` 是镜头数据名。自定义 Python 仍可通过 `bpy.data` 访问其他场景。

超过 12 MiB 的图片会保留原文件。辅助环境可用时，插件会为不超过 6400 万像素的大图附上长边最多 1600 像素的 JPEG 预览。检查透明度、色深和局部细节时请打开原图。未安装辅助环境也能按路径取回文件。

默认在首次写入、每满十次写入后的下一次写入和必要的删除操作前拍快照。写入前应拍的快照失败时，插件拒绝执行。用户可在 Blender 中撤销或打开快照。执行出错时可能已经完成了部分修改，超时或取消也可能只中断等待。请先检查结果，避免重复执行。

同一配置目录、同一端口的桥接进程共用写锁。进程异常退出后如果一直提示忙，请核对锁文件中的进程号，确认相关进程已退出且 Blender 空闲后再清理该锁。写锁无法阻止人工编辑。插件在执行前核对进程、工程和场景，依赖选区的脚本也应自行核对目标。

只运行可信 Python。静态检查、运行时防护和 `readOnly` 都不能隔离任意代码。`readOnly` 跳过自动快照，场景变化检测有遗漏风险。请优先用固定查询。不要把 Blender 端口暴露到公网。

[迁移预研](docs/migrationResearch.md) · [测试记录](docs/validation.md) · [MIT 许可](LICENSE) · [来源说明](NOTICE)
