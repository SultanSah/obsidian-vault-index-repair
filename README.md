# Obsidian 库索引与修复

> A MiniMax Code Mini App that indexes the Markdown files and tables in an Obsidian vault, watches local changes, lists broken links and suspected rendering problems, and writes fixes back only after you approve each one.

扫描 Obsidian 库内的 Markdown，生成可浏览的文件与表格索引，监测本地变更，列出新增、修改、失效链接与疑似渲染异常。修复先看差异，逐项批准后才写回，并保留变更记录。

## 它做什么

- **索引**：按文件与表格两个视图浏览库内 Markdown，可搜索、可翻页。
- **变更监测**：监听库目录，列出新增、修改的文件，可一键确认。
- **问题清单**：
  - `broken-link`：失效的 `[[wikilink]]` 与 Markdown 链接，含指向点目录的链接。
  - `table-pipe`：表格单元格里未转义的管道（会把这行切成多列）。
  - `table-columns`：列数与表头不一致。
  - `table-overflow`：超长且不可断行的标识符。
  - `encoding`：疑似编码损坏。
- **修复**：每条问题先显示修改前后差异，你逐项批准后才写回文件；可忽略、可查看变更记录、可清空记录。写回总开关可关闭。

## 怎么装

需要 MiniMax Code 3.1.20 或更高版本（`miniapp.json` 的 `engines.mcode`）。三种方式任选：

1. **从 Git 仓库导入**（v3.1.11 起）：插件市场 → 创建 → 轻应用 → 从 Git 仓库导入，粘贴本仓库地址。本仓库根目录就是完整的插件包。
2. **手动复制**：把整个仓库目录（含隐藏的 `.minimax-plugin`）复制到 `<dataDir>/plugins/obsidian-vault-index-repair/`，重启 MiniMax Code。
3. **交给 Agent**：把目录或 ZIP 直接交给 MiniMax Code 的 Agent，按成品包流程发布。

## 怎么用

1. 打开面板（示例 query：「打开 Obsidian 库索引与修复面板。」）。
2. 在设置里填写库的**绝对路径**，按需配置 include / exclude（支持 `*` 与 `**` 通配）、写回开关、监听开关。
3. 点扫描，查看文件、表格、问题三个视图。
4. 对每条问题查看差异后选择批准修复或忽略。

## 依赖

- **不需要任何 Obsidian 插件，也不需要端口。** 它直接读写本地库文件夹，Obsidian 开着或关着都可以。
- **不需要 Obsidian 的 Local REST API / MCP，也不需要 API Key。**
- 不需要 `npm install`：包内只用 Node 内置模块，宿主负责启动 Node 进程。

## 已知限制

- 只处理 UTF-8 文本；非 UTF-8（例如 GBK）文件会被标为疑似编码损坏，并拒绝写回（`encoding_unsupported`）。
- 单文件解析上限 8 MB；每个文件最多解析 4000 条链接、1500 个表格。
- 递归监听依赖操作系统支持；不支持时状态显示为 `unsupported`，仍可手动扫描。
- 修复是直接改写库内文件。**建议库先有 Git 或其他备份**。
- GitHub 连接状态只是一个只读探测（调用连接器 `get_me`），不上传任何内容；未连接 GitHub 不影响其他功能。
- 面板不可见时宿主可能回收服务，状态已持久化，重新打开后会恢复。

## Tested environment

- MiniMax Code 3.1.24（桌面端），Windows 10.0.26300 x64，Node v24.14.0。
- 验证内容：`node selfcheck.mjs` 与 `node selfcheck-github.mjs` 全部通过；宿主 `inspect` 显示本机运行状态为 `running`。
- 未在 macOS、Linux 或云端（MiniMax Code 云端）验证。

## Data & access

- **读取**：你在设置里填写的库路径下的 Markdown 文件。始终跳过 `.git`、`.obsidian`、`node_modules`，并按 include / exclude 过滤。
- **写入**：只在你逐项批准修复时，改写被修复的那个 Markdown 文件。状态文件（配置、索引、问题、变更记录）写在宿主分配的 `dataDir`。
- **网络**：不访问任何网络主机。
- **进程**：只启动自身的 Node 服务，监听宿主分配的 `127.0.0.1` 端口。
- **工具调用**：仅在你点击检查 GitHub 连接时，只读调用 GitHub 连接器的 `get_me`（对应 `permissions.tool: ["call"]`）。
- **会话、麦克风、摄像头、通知**：均不使用。

## 许可证

MIT，见 [LICENSE](LICENSE)。
