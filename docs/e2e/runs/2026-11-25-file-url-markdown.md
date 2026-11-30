# CodyWork E2E 回归记录 · Markdown 文件链接

- 2026-11-25，Codex 执行。Work `f84e365` 叠加 `codex/acpx-gemini-trae` 工作树改动，服务端和前端使用基于 Core `9960a9b` 的本地候选包。
- 使用临时 SQLite、一次性 Workspace 和 Demand、两个测试 Git 仓库，以及 ACP 和 Codex App Server 协议夹具。Chrome 使用 `http://127.0.0.1:43234`，覆盖 1280 × 900 和 820 × 940。

## 结论

Gemini 消息中的 `file:///…` Markdown 链接显示原标签并打开现有文件预览。中文、空格和行号正确传递。工作区外文件由现有预览接口拒绝。

| 用例 | 结果 | 证据 |
| --- | --- | --- |
| E2E-001、004 | PASS | 登录、第二个标签页、刷新和前进后退恢复正确 Workspace 和 Demand 会话。 |
| E2E-007、008、011 | PASS | 消息只显示一次，尾部输出在 `Worked for` 之前出现，双 Tab 和显式重启后可重连。Gemini 的文件链接刷新后仍显示文件标签。 |
| E2E-016 | PASS | 检查主要页面、工具箱、会话选择器和图片预览。含链接和表格的对话在 820px 下无横向溢出。 |
| E2E-014 文件链接回归 | PASS | 合成 Gemini 回复正文只显示 `context.md`。点击打开 Demand Worktree 内含中文和空格的 Markdown 文件，预览显示第 3 行。工作区外文件返回 400 并显示原有提示。HTTPS 链接和表格正常。 |
| E2E-014 全量 | NOT RUN | 本轮未重跑工具卡合并、Mermaid 导出及所有复制操作。 |

## 修复、验证与清理

- Markdown 解析器允许可转换为文件预览的本地 `file://` 链接。共享组件保留标签及行号，链接内的行内代码保持文本样式。`file://` 图片仅显示替代文字，远程文件地址和无效路径不会成为预览入口。
- Core 337 项、Vue 35 项测试及类型检查通过。Work `pnpm verify` 通过，包含服务端 292 项和 Web 200 项测试、类型检查及构建。
- 使用同一个 Core 候选包挂载 CodyWebUI 的实际 `MessageMarkdown` 组件，浏览器验证点击回传相对路径 `docs/readme.md` 与行号 9。
- 浏览器记录了故意触发的 401、范围外预览的 400，以及停服验证期间的连接错误。服务端未记录异常。已停止临时服务和浏览器，删除临时 SQLite、Workspace、Worktree 及上传文件。CN 仍运行此前的分支快照。
