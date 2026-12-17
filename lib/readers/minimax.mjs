// MiniMax Code 会话读取器：<dataDir>/v2/sqlite/runtime-state.sqlite（只读）。

import path from "node:path";
import { openReadOnly, eachRow, asText } from "../sqlite.mjs";
import { matchesProject } from "../paths.mjs";
import { escapeLike, makeSnippet, normalizeTs } from "../util.mjs";

export function dbPath(minimaxHome) {
  return path.join(minimaxHome, "v2", "sqlite", "runtime-state.sqlite");
}

const SESSION_SQL =
  "SELECT s.session_id, s.title, s.workspace_dir, s.project_workspace_dir, s.status, s.archived, " +
  "s.session_type, s.session_kind, s.agent_name, s.parent_session_id, s.updated_at_ms, s.created_at_ms, " +
  "(SELECT COUNT(*) FROM local_runtime_message_rows m WHERE m.session_id = s.session_id " +
  "AND m.role IN ('user','assistant')) AS message_count " +
  "FROM local_runtime_sessions s ORDER BY s.updated_at_ms DESC";

const ONE_SESSION_SQL =
  "SELECT session_id, title, workspace_dir, project_workspace_dir, status, archived, session_type, " +
  "session_kind, agent_name, parent_session_id, updated_at_ms, created_at_ms, 0 AS message_count " +
  "FROM local_runtime_sessions WHERE session_id = ?";

function toSession(row) {
  const roots = [row.workspace_dir, row.project_workspace_dir].filter(Boolean);
  return {
    tool: "minimax",
    id: row.session_id,
    title: row.title || "",
    updated: normalizeTs(Number(row.updated_at_ms) || null),
    workspace: row.project_workspace_dir || row.workspace_dir || "",
    roots,
    status: row.status || "",
    kind: row.session_kind || "",
    agent: row.agent_name || "",
    parent: row.parent_session_id || "",
    archived: Number(row.archived) === 1,
    messageCount: Number(row.message_count || 0),
  };
}

function contentText(obj) {
  if (!obj) return "";
  const c = obj.msg_content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (typeof p === "string" ? p : (p && (p.text || p.content)) || ""))
      .join("");
  }
  if (c && typeof c === "object" && typeof c.text === "string") return c.text;
  return "";
}

function toolNames(obj) {
  if (!obj || !Array.isArray(obj.tool_calls)) return [];
  return obj.tool_calls.map((t) => (t && t.tool_name) || "tool");
}

function loadSessions(h, { project = null, includeChildren = false, includeArchived = false, limit = 30 }) {
  const rows = h.db.prepare(SESSION_SQL).all();
  const sessions = [];
  for (const row of rows) {
    if (sessions.length >= limit) break;
    const s = toSession(row);
    if (!includeArchived && s.archived) continue;
    if (!includeChildren && (s.kind === "task" || s.parent)) continue;
    if (project && !matchesProject(project, s.roots)) continue;
    sessions.push(s);
  }
  return sessions;
}

export async function listSessions({ minimaxHome, project = null, limit = 30, includeChildren = false, includeArchived = false }) {
  const h = await openReadOnly(dbPath(minimaxHome));
  if (!h) return { available: false, reason: "未找到 " + dbPath(minimaxHome), sessions: [] };
  try {
    return { available: true, sessions: loadSessions(h, { project, limit, includeChildren, includeArchived }) };
  } finally {
    h.close();
  }
}

export async function readSession({
  minimaxHome,
  id,
  offset = 0,
  limit = 60,
  tail = 0,
  maxCharsPerMessage = 4000,
  includeToolActivity = false,
}) {
  const h = await openReadOnly(dbPath(minimaxHome));
  if (!h) return null;
  try {
    const row = h.db.prepare(ONE_SESSION_SQL).get(id);
    if (!row) return null;
    const session = toSession(row);
    const stmt = h.db.prepare(
      "SELECT role, created_at_ms, data_json FROM local_runtime_message_rows " +
        "WHERE session_id = ? AND role IN ('user','assistant') ORDER BY id"
    );
    const useTail = tail > 0;
    const window = [];
    let index = 0;
    eachRow(stmt, [id], (r) => {
      const cur = index;
      index += 1;
      let obj = null;
      try {
        obj = JSON.parse(asText(r.data_json));
      } catch {}
      const msg = {
        index: cur,
        role: r.role,
        text: contentText(obj),
        ts: normalizeTs(Number(r.created_at_ms) || null),
        tools: toolNames(obj),
      };
      if (useTail) {
        window.push(msg);
        if (window.length > tail) window.shift();
      } else if (cur >= offset && window.length < limit) {
        window.push(msg);
      }
    });
    session.messageCount = index;
    return {
      session,
      messages: window,
      total: index,
      offset: useTail ? Math.max(0, index - window.length) : offset,
      limit,
      tail,
      maxCharsPerMessage,
      includeToolActivity,
    };
  } finally {
    h.close();
  }
}

export async function search({ minimaxHome, query, project = null, limit = 20, includeChildren = false, includeArchived = false }) {
  const h = await openReadOnly(dbPath(minimaxHome));
  if (!h) return { available: false, reason: "未找到 " + dbPath(minimaxHome), matches: [], scannedSessions: 0 };
  try {
    const sessions = loadSessions(h, { project, includeChildren, includeArchived, limit: 100000 });
    const byId = new Map(sessions.map((s) => [s.id, s]));
    if (!byId.size) return { available: true, matches: [], scannedSessions: 0, truncated: false };

    const like = "%" + escapeLike(query) + "%";
    const stmt = h.db.prepare(
      "SELECT id, session_id, role, created_at_ms, data_json FROM local_runtime_message_rows " +
        "WHERE role IN ('user','assistant') AND data_json LIKE ? ESCAPE '\\' ORDER BY id"
    );
    const needle = String(query).toLowerCase();
    const raw = [];
    eachRow(stmt, [like], (r) => {
      if (raw.length >= limit) return false;
      if (!byId.has(r.session_id)) return undefined;
      let obj = null;
      try {
        obj = JSON.parse(asText(r.data_json));
      } catch {
        return undefined;
      }
      const text = contentText(obj);
      const at = text.toLowerCase().indexOf(needle);
      if (at < 0) return undefined;
      raw.push({
        rowId: r.id,
        sessionId: r.session_id,
        role: r.role,
        ts: normalizeTs(Number(r.created_at_ms) || null),
        snippet: makeSnippet(text, at, needle.length),
      });
      return undefined;
    });

    const countStmt = h.db.prepare(
      "SELECT COUNT(*) AS c FROM local_runtime_message_rows " +
        "WHERE session_id = ? AND id < ? AND role IN ('user','assistant')"
    );
    const matches = raw.map((m) => ({
      tool: "minimax",
      sessionId: m.sessionId,
      title: byId.get(m.sessionId).title,
      messageIndex: Number(countStmt.get(m.sessionId, m.rowId).c),
      role: m.role,
      ts: m.ts,
      snippet: m.snippet,
    }));
    return { available: true, matches, scannedSessions: byId.size, truncated: matches.length >= limit };
  } finally {
    h.close();
  }
}
