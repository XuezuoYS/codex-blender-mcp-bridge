# 发布 Blender Bridge

仓库链接安装使用默认分支。需要固定版本时，使用 GitHub Release 附带的市场 ZIP。两种安装方式都不需要 npm 账号。

## 先检查

在 Actions 里选择 **Publish Codex plugin → Run workflow**。手动运行只验证和打包，即使有标签也不会发布。检查通过后可下载 `codex-marketplace` 构件，取出其中的插件 ZIP。

Windows、macOS 和 Linux 都运行依赖锁定安装、类型检查、自动化测试、Python 脚本检查和构建。Linux 还会用独立的 Codex 配置分别安装仓库和解压后的 ZIP，检查工具、设置面板和 Blender 离线提示。

本地复查需要 Node.js 24、Python 3.13、Git 和 Codex CLI。先确认终端能调用 `python` 和 `codex`，离线检查时关闭 Blender 的 MCP 监听。

```sh
npm ci --ignore-scripts
npm run check
npm test
node diagnostics/probePythonSyntax.js
node diagnostics/probeGuardOffline.js
npm run build
npm run check:install -- --offline
npm run package:release
npm run check:install -- --archive --offline
```

## 正式发布

1. 更新 `plugin.json` 四段版本号。将发布说明写在提交标题下方，每条改动单独一行。工作流会去掉标题和空行，正文为空时显示「无更新内容」。
2. 确认工作流已进入待发布的提交。为该提交创建与版本匹配的标签，再把标签和同一个提交一起推到远端。以当前提交和 `0.1.6.8` 为例。

   ```sh
   git tag -a v0.1.6.8 -m "v0.1.6.8"
   git push --atomic origin HEAD:refs/heads/release refs/tags/v0.1.6.8
   ```

3. 只有推送到 `release` 分支且对应标签指向本次提交时才会发布。单独推送标签不会触发工作流。没有匹配标签时只运行检测。轻量标签和附注标签都支持。
4. 检查全部通过后，工作流用仓库自带的 `GITHUB_TOKEN` 创建同名 Release 并附上已验证的 ZIP。已有同名 Release 时跳过，不覆盖发布说明或附件。若检查失败，可在修复环境后重跑；代码需要变更时请递增版本号并重新发布。
