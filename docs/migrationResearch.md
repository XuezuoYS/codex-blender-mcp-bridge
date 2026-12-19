# Codex 与 Blender 桥接预研

2026-12-19 · 上游 [dsh-blender-mcp-bridge 0.1.6](https://github.com/XuezuoYS/dsh-blender-mcp-bridge/blob/master/package.json) · 本地核对提交 `da23ef4` · 迁移起点 `0.1.6.0`

建议先做本地插件，复用上游的 Node.js 通信模块和 Blender 内的 Python 脚本。第一步让 Codex 能确认自己连到了哪个场景，再开放写入。最需要补的是用户切换文件、多个会话同时操作、脚本执行结果不明时的处理。

## 已验证的部分

| 检查 | 结果 |
| --- | --- |
| 上游离线测试 | Node.js 24.22.1 下，通信、握手、静态检查、运行时防护脚本生成、并发队列、快照策略共 55 项通过。这个版本低于上游声明的 Node.js 24.22.3 下限，不能据此降低版本要求。 |
| Blender 5.3.0、内置 Python 3.13.13、Blender Lab MCP 1.0.3 | 在独立后台进程中用出厂场景调用扩展的请求解析函数。握手、概览、物体、集合、材质、灯光、相机均成功。三个物体按每页一个查询第二页，返回一个，下一偏移量为 2。 |
| 受保护的 Python | 读场景名未推入撤销步。把默认立方体的 X 坐标设为 1 后，防护自检通过，返回已推入撤销步。进程退出时没有保存文件。 |

这里没有连接用户的 Blender 窗口。TCP 测试使用模拟服务，实际扩展测试在进程内完成。Codex 启动插件、真实套接字通信、交互模式撤销和快照恢复仍需联调。

## 迁移范围

Codex 通过 [MCP 标准输入输出](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 启动本地 Node.js 子进程。子进程按[上游协议](https://github.com/XuezuoYS/dsh-blender-mcp-bridge/blob/da23ef4/lib/protocol.js)连接 Blender Lab 扩展，默认连接 `127.0.0.1:9876`。每次请求单独建连，发送带 `type=execute`、`code` 和 `strict_json=true` 的 JSON，以空字节结尾。扩展端口不能直接填作 Codex 的 HTTP MCP 地址。

| 模块 | 处理建议 |
| --- | --- |
| 通信与场景查询 | 先复用 `protocol.js`、`handshake.js`、`inspect.js` 和 `sendGate.js`。只开放固定查询的 `status` 和 `inspect`，保留分页和回复大小限制。 |
| Python 与恢复 | 第二步开放 `snapshot` 和 `exec`。保留内联代码、批处理、任务目录内的脚本三选一。复用脚本复核、静态检查、运行时防护、撤销、快照和审计，先修正下文的失败处理。 |
| 宿主对接 | 重写 `index.js` 中的会话、回合、工作目录和附件处理。把 `lib/tools.js` 的执行逻辑与 DSH 工具注册分开，替换 `lib/config.js` 的 DSH 配置依赖。协作流程写入 Skill，关键检查由代码执行。 |
| 后续功能 | 截图、渲染、渲染状态随后接入。两个辅助工具和 26 个 Python 脚本按需引入，基础安装不自动运行 pip。迁移代码时保留对应的 [LICENSE 和第三方声明](https://github.com/XuezuoYS/dsh-blender-mcp-bridge/blob/da23ef4/NOTICE)。 |

[MCP for Blender](https://github.com/ahujasid/mcp-for-blender#features) 还集成了在线素材搜索和模型生成。这里优先服务现有场景，复杂建模交给 Blender 内置 Python，首版无需引入这些外部服务。

## 写入前要解决的问题

| 场景与上游行为 | 建议的验收条件 |
| --- | --- |
| 用户在查询后切换文件。[上游](https://github.com/XuezuoYS/dsh-blender-mcp-bridge/blob/da23ef4/lib/tools.js#L998)对路径变化给出警告，空路径也无法区分两个未保存的工程。 | 查询时记录实例、工程和场景标识。在 Blender 内拍快照和执行脚本前分别核对目标。切换文件、重开同名文件、换到另一份未保存工程时，旧请求都应停止并提示重新检查。对依赖选区的操作还要核对目标物体。 |
| 两个 Codex 进程连到同一实例。[上游写锁](https://github.com/XuezuoYS/dsh-blender-mcp-bridge/blob/da23ef4/index.js#L210)只在进程内有效。 | 同一实例的快照和写入要一起串行化。两个进程同时写时，后者等待或收到忙碌提示。该锁只协调桥接进程，不能阻止用户编辑。 |
| [运行时防护安装出错](https://github.com/XuezuoYS/dsh-blender-mcp-bridge/blob/da23ef4/lib/guardPayload.js#L702)后，上游仍会进入用户脚本。 | 安装失败时清理并返回错误，用户脚本执行次数为零。执行后自检失败应暂停后续写入，报告可能已发生的变更和最近快照。 |
| 上游用 DSH 的回合事件决定何时拍快照。任意 Python 即使声明只读，也可能修改场景。 | 先按任务首次写入、累计写入次数和删除前拍副本。所有自定义 Python 按可能写入处理。应拍的快照失败就拒绝写入，原文件路径和未保存状态必须保持。只由用户决定是否恢复。 |
| 发送后超时、取消或断线，Blender 可能仍在执行。 | 只对建立连接前的拒绝做有限重试。已发请求标记为结果未知，暂停后续写入，核实场景后再继续。不得自动重发或撤销。 |

静态检查和运行时防护只能减少误操作。任意 Python 仍在 Blender 进程内执行，不能当作安全沙箱。审计默认只保留脚本摘要、目标、执行结果和快照位置，不保存脚本正文。

## Codex 接入时先验证什么

1. 按 [OpenAI 插件打包说明](https://developers.openai.com/plugins/build/plugins)使用根目录 `plugin.json`、`mcp.json` 和 `skills/`。用独立的本地市场做发现测试，仓库内的插件不能依赖临时工作区。先验证能列出工具，Blender 未启动时能给出明确提示。
2. 保留项目四段版本号。[Agent Plugins 规范](https://agent-plugins.org/specification)允许字符串版本，Plugin Creator 的新包指南要求严格的语义化版本。用 `0.1.6.0` 和 `0.1.6.1` 验证本地发现、升级和缓存刷新，再决定是否需要单独的打包映射。
3. 插件进程默认工作目录是插件根目录。未保存工程不能直接沿用上游的 `process.cwd()` 回退。先验证能否取得可信的项目目录，无法确认时保持查询可用，暂停需要落盘的操作。
4. 用一次性工程完成 Codex 到 Blender 的完整测试。先检查查询无副作用，再测试脚本写入、手动撤销、打开快照副本及上表中的异常情况。通过后再接入渲染和辅助工具。
