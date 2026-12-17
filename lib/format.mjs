// 把读取结果渲染成给 Agent 看的 Markdown。

import { clip, fmtBytes, fmtTime, oneLine } from "./util.mjs";
import { TOOL_LABELS } from "./readers/index.mjs";

const TICK = String.fromCharCode(96);

const SOURCE_LABELS = {
  argument: "参数指定",
  "mcp-roots": "MCP 工作区根目录",
  cwd: "进程工作目录",
  all_projects: "全部项目",
  none: "未知",
};

export function sourceLabel(source) {
  if (source && source.startsWith("env:")) return "环境变量 " + source.slice(4);
  return SOURCE_LABELS[source] || source || "未知";
}

function toolLabel(tool) {
  return TOOL_LABELS[tool] || tool;
}

function roleLabel(role) {
  if (role === "user") return "用户";
  if (role === "assistant") return "Agent";
  return String(role);
}

function scopeLines(project, projectSource, note) {
  const lines = [];
  lines.push(project ? "- 项目：" + project + "（来源：" + sourceLabel(projectSource) + "）" : "- 范围：全部项目");
  if (note) lines.push("- 说明：" + note);
  return lines;
}

export function renderSessions(perTool, { project, projectSource, note }) {
  const lines = ["# 跨 Agent 会话列表", ...scopeLines(project, projectSource, note)];
  for (const { tool, result } of perTool) {
    lines.push("", "## " + toolLabel(tool));
    if (!result.available) {
      lines.push("不可用：" + (result.reason || "未知原因"));
      continue;
    }
    if (!result.sessions.length) {
      lines.push("（没有会话）");
      continue;
    }
    for (const s of result.sessions) {
      const bits = ["- " + TICK + s.id + TICK];
      if (s.title) bits.push("「" + oneLine(s.title, 60) + "」");
      bits.push(fmtTime(s.updated));
      if (s.workspace) bits.push(s.workspace);
      const extra = [];
      if (s.messageCount) extra.push(s.messageCount + " 条消息");
      if (s.stepCount) extra.push(s.stepCount + " 个步骤");
      if (s.kind === "task") extra.push("子 Agent 会话");
      if (s.tool === "minimax" && s.agent) extra.push("agent=" + s.agent);
      if (s.archived) extra.push("已归档");
      if (s.compressed) extra.push("zstd 压缩");
      if (s.bytes) extra.push(fmtBytes(s.bytes));
      if (extra.length) bits.push("（" + extra.join("，") + "）");
      lines.push(bits.join(" · "));
    }
    if (result.truncated) lines.push("（结果已截断，可用 limit 参数取更多）");
  }
  lines.push("", "读取某段对话：chat_read_session（tool + session_id）。");
  return lines.join("\n");
}

export function renderTranscript(res) {
  const { session, messages, total, offset, limit, tail, maxCharsPerMessage, includeToolActivity, note } = res;
  const lines = ["# " + toolLabel(session.tool) + " 会话 " + session.id];
  if (session.title) lines.push("- 标题：" + oneLine(session.title, 120));
  if (session.workspace) lines.push("- 项目：" + session.workspace);
  lines.push("- 最后更新：" + fmtTime(session.updated));
  lines.push(
    "- 消息总数：" + total + "，本次返回 " + messages.length + " 条（" +
      (tail ? "末尾 " + tail + " 条" : "从第 " + offset + " 条起，最多 " + limit + " 条") + "）"
  );
  if (note) lines.push("- 说明：" + note);
  lines.push("");
  if (!messages.length) lines.push("（没有可显示的消息）");
  for (const m of messages) {
    lines.push(
      "### [" + m.index + "] " + roleLabel(m.role) +
        (m.ts ? " · " + fmtTime(m.ts) : "") +
        (m.chunk ? " · " + m.chunk : "")
    );
    if (includeToolActivity && m.tools && m.tools.length) lines.push("工具调用：" + m.tools.join(", "));
    const body = String(m.text ?? "").trim();
    lines.push(body ? clip(body, maxCharsPerMessage) : "（无文本）");
    lines.push("");
  }
  const next = offset + messages.length;
  if (!tail && next < total) lines.push("还有 " + (total - next) + " 条后续消息：用 offset=" + next + " 继续读取。");
  return lines.join("\n");
}

export function renderSearch(perTool, { query, project, projectSource, note }) {
  const lines = ["# 跨 Agent 对话搜索：" + query, ...scopeLines(project, projectSource, note)];
  let total = 0;
  for (const { tool, result } of perTool) {
    lines.push("", "## " + toolLabel(tool));
    if (!result.available) {
      lines.push("不可用：" + (result.reason || "未知原因"));
      continue;
    }
    if (!result.matches.length) {
      lines.push("（没有命中）");
      continue;
    }
    total += result.matches.length;
    for (const m of result.matches) {
      const ref = m.messageIndex != null ? "第 " + m.messageIndex + " 条" : m.chunk || "";
      lines.push(
        "- " + TICK + m.sessionId + TICK +
          (m.title ? "「" + oneLine(m.title, 50) + "」" : "") +
          " · " + roleLabel(m.role) +
          (ref ? " · " + ref : "") +
          (m.ts ? " · " + fmtTime(m.ts) : "")
      );
      lines.push("  > " + m.snippet);
    }
    if (result.truncated) lines.push("（结果已截断）");
  }
  if (!total) lines.push("", "没有找到包含「" + query + "」的对话。");
  lines.push("", "读取完整上下文：chat_read_session（tool + session_id + offset）。");
  return lines.join("\n");
}

export function renderRecent(groups, { project, projectSource, note }) {
  const lines = ["# 跨 Agent 最近对话", ...scopeLines(project, projectSource, note)];
  for (const g of groups) {
    lines.push("", "## " + toolLabel(g.tool));
    if (g.error) {
      lines.push("不可用：" + g.error);
      continue;
    }
    if (!g.items.length) {
      lines.push("（没有会话）");
      continue;
    }
    for (const item of g.items) {
      const s = item.session;
      lines.push("### " + s.id + (s.title ? "「" + oneLine(s.title, 80) + "」" : "") + " · " + fmtTime(s.updated));
      if (item.error) {
        lines.push("读取失败：" + item.error);
        continue;
      }
      if (!item.messages.length) {
        lines.push("（没有可显示的消息）");
        continue;
      }
      for (const m of item.messages) {
        lines.push(
          "- [" + m.index + "] " + roleLabel(m.role) +
            (m.ts ? " · " + fmtTime(m.ts) : "") +
            "：" + (oneLine(m.text, 500) || "（无文本）")
        );
      }
    }
  }
  lines.push("", "需要更多上下文时：chat_read_session（tool + session_id），或 chat_search 搜关键词。");
  return lines.join("\n");
}
