# CodyWork E2E 回归记录 · Gemini 原生历史恢复

- 2026-11-25，Codex 执行。Work `f84e365` 与 Core `9960a9b` 叠加 `codex/acpx-gemini-trae` 工作树改动。
- Chrome 使用 `http://127.0.0.1:43236`，覆盖 1280 × 900 和 820 × 940。使用临时 SQLite、测试 Workspace、Demand、ACP 和 Codex App Server 夹具。

## 结果

| 用例 | 结果 | 证据 |
| --- | --- | --- |
| E2E-001、004 | PASS | 登录、刷新、双 Tab 和浏览器前进后退保持正确 Workspace 和会话。 |
| E2E-007、008 | PASS | 用户消息和回复各显示一次，尾部增量在 `Worked for` 之前显示。重启后旧回复和正文相同的新回复各保留一次。 |
| E2E-010 | PASS | ACP 模拟错误可单次手动重试。Trae 强制停止后仍可通过原绑定继续发送。 |
| E2E-011 | PASS | 显式重启服务后，浏览器重连并恢复 Gemini 原生历史。新消息追加在原历史之后，刷新后无重复。Codex 和 Trae 旧历史仍可打开。 |
| E2E-016 | PASS | 主要页面、工具箱、选择器、窄屏输入、Markdown 文件预览和健康接口通过。 |

## 根因与验证

- Antigravity 同时声明 `session/resume` 和 `session/load`。acpx 通过 `session/resume` 恢复运行连接，Gemini 的事件列表此前没有初始化历史。新版在恢复同一个 Session 时另读 `session/load` 的消息回放，再开始接收实时事件。
- 使用 CN 当前服务运行环境，在独立进程读取截图所在需求的最近一个已完成 Gemini 会话。新代码读回 3 条用户消息和 2 条回复，原生 ID 保持一致，重复读取结果相同。探测未提交模型提示词，未重启或切换现有 CN 服务。
- Core 337 项、Vue 35 项测试通过。Work `pnpm verify` 通过，包含服务端 293 项、Web 200 项测试、类型检查和构建。本轮恢复范围为用户与助手的文本消息。
- 浏览器出现预期的错误密码 401、范围外预览 400 和显式停服时的连接提示。服务端无异常日志。关闭浏览器及测试服务，清理本机临时 SQLite、Workspace、Worktree、上传数据和 CN 隔离探测目录。CodyWebUI 当前没有调用本次新增历史回放入口。
