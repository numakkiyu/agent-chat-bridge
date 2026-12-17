---
name: agent-chat-bridge
description: 在 Codex、MiniMax Code 与 Antigravity 之间检索同一个项目的历史聊天对话。当用户提到“在 Codex 里说过”“MiniMax 那边怎么做的”“Antigravity 上次的方案”“另一个 Agent 的结论”，或需要跨工具找回之前讨论的需求、决定、文件位置时使用。只读，不修改任何会话。
---

# Agent Chat Bridge

三个 Agent 工具的聊天记录都保存在本机。这个技能通过 chat-bridge MCP 服务只读地检索它们。

## 四个工具

1. chat_recent_context：快速了解当前项目在三个工具里最近聊了什么（每个工具最近一个会话的末尾几条消息）。
2. chat_list_sessions：列出三个工具的会话（会话 id、标题、时间、项目目录）。
3. chat_search：按关键词搜索对话内容，返回命中片段与会话定位。
4. chat_read_session：读取某个会话的完整对话，支持 offset/limit 翻页、tail 取末尾、max_chars_per_message 截断。

## 使用步骤

1. 先确定项目目录：默认自动推断当前项目；Codex 不提供工作区根目录，自动推断通常失败，这时把当前工作区的绝对路径作为 project_path 传入；确实要跨项目查找才用 all_projects: true。工具不会自动扩大到全部项目。
2. 只想快速了解背景：调用 chat_recent_context。
3. 找具体内容：调用 chat_search 传入 query，再用 chat_read_session 传入 tool、session_id 和命中位置 offset 读上下文。
4. 读长会话：用 offset 与 limit 分页；只看最新进展用 tail。
5. tools 参数可以限定来源，例如只查 Codex。

## 注意事项

- 数据来源：Codex 的会话文件、MiniMax Code 的会话数据库、Antigravity 的会话摘要数据库，全部只读。
- 工具调用与工具输出默认不展示；需要时在 chat_read_session 里加 include_tool_activity: true。
- Antigravity 的对话按“步骤块”提供，同一块内的多个 Agent 步骤会合并成一条，没有逐条时间戳。
- MiniMax 的子 Agent 会话默认不列出，需要时加 include_children: true。
- 引用这些对话时说明来源（哪个工具、哪个会话），不要当成本次会话里说过的话。
