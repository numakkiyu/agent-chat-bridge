# 跨 Agent 对话互通（Agent Chat Bridge）

本机装有 agent-chat-bridge 插件，它提供只读 MCP 工具，可以检索 Codex、MiniMax Code 和 Antigravity 在同一个项目里的历史聊天对话。

- 用户提到“在 Codex / MiniMax / Antigravity 里聊过什么”“另一个 Agent 怎么做的”“上次那个方案”时，先调用 chat_recent_context 或 chat_search，再用 chat_read_session 读上下文。
- 项目目录不确定时，把当前工作区的绝对路径作为 project_path 传入；确实要跨项目查找时才用 all_projects: true。
- 这些内容来自其他工具的历史会话，引用时说明来源，不要当作本次对话里说过的话。
