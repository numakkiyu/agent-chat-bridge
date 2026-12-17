// Antigravity 会话读取器：~/.gemini/antigravity/conversation_summaries.db（只读）。
// 文本来自 FTS 内容表 conversations_fts：每个 chunk 覆盖一段步骤，含 user_body / agent_body。

import path from "node:path";
import { openReadOnly, asText } from "../sqlite.mjs";
import { fromFileUri, matchesProject } from "../paths.mjs";
import { escapeLike, makeSnippet, normalizeTs } from "../util.mjs";

export function dbPath(antigravityHome) {
  return path.join(antigravityHome, "conversation_summaries.db");
}

const SUMMARY_SQL =
  "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, project_id " +
  "FROM conversation_summaries ORDER BY last_modified_time DESC";

function parseRoots(v) {
  try {
    const arr = JSON.parse(asText(v));
    if (Array.isArray(arr)) return arr.map((u) => fromFileUri(u)).filter(Boolean);
  } catch {}
  return [];
}

function toSession(row) {
  const roots = parseRoots(row.workspace_uris);
  return {
    tool: "antigravity",
    id: row.conversation_id,
    title: row.title || row.preview || "",
    updated: normalizeTs(asText(row.last_modified_time)) || null,
    workspace: roots[0] || "",
    roots,
    stepCount: Number(row.step_count || 0),
    projectId: row.project_id || "",
  };
}

// user_step_byte_offsets 形如 [[stepIdx, byteOffset], ...]，是 user_body 的 UTF-8 字节偏移。
function splitByOffsets(body, offsetsRaw) {
  const text = asText(body);
  if (!text) return [];
  const buf = Buffer.from(text, "utf8");
  let offs = null;
  try {
    offs = JSON.parse(asText(offsetsRaw));
  } catch {
    offs = null;
  }
  if (!Array.isArray(offs) || !offs.length) return [text.trim()].filter(Boolean);
  const starts = [];
  for (const o of offs) {
    const n = Array.isArray(o) ? Number(o[1]) : Number(o);
    if (Number.isFinite(n) && n >= 0 && n <= buf.length && !starts.includes(n)) starts.push(n);
  }
  if (!starts.length) return [text.trim()].filter(Boolean);
  starts.sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length;
    const piece = buf.subarray(starts[i], end).toString("utf8").trim();
    if (piece) parts.push(piece);
  }
  return parts.length ? parts : [text.trim()].filter(Boolean);
}

function chunkRange(row) {
  return "步骤 " + row.chunk_first_step + "–" + row.chunk_last_step;
}

export async function listSessions({ antigravityHome, project = null, limit = 30 }) {
  const h = await openReadOnly(dbPath(antigravityHome));
  if (!h) return { available: false, reason: "未找到 " + dbPath(antigravityHome), sessions: [] };
  try {
    const sessions = [];
    for (const row of h.db.prepare(SUMMARY_SQL).all()) {
      if (sessions.length >= limit) break;
      const s = toSession(row);
      if (project && !matchesProject(project, s.roots)) continue;
      sessions.push(s);
    }
    return { available: true, sessions };
  } finally {
    h.close();
  }
}

export async function readSession({ antigravityHome, id, offset = 0, limit = 60, tail = 0, maxCharsPerMessage = 4000 }) {
  const h = await openReadOnly(dbPath(antigravityHome));
  if (!h) return null;
  try {
    const row = h.db
      .prepare(
        "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, project_id " +
          "FROM conversation_summaries WHERE conversation_id = ?"
      )
      .get(id);
    if (!row) return null;
    const session = toSession(row);
    const chunks = h.db
      .prepare(
        "SELECT chunk_index, chunk_first_step, chunk_last_step, user_body, agent_body, user_step_byte_offsets " +
          "FROM conversations_fts WHERE conversation_id = ? AND chunk_index >= 0 ORDER BY chunk_index"
      )
      .all(id);

    const useTail = tail > 0;
    const window = [];
    let index = 0;
    const push = (role, text, chunk) => {
      const cur = index;
      index += 1;
      const msg = { index: cur, role, text, ts: null, tools: [], chunk };
      if (useTail) {
        window.push(msg);
        if (window.length > tail) window.shift();
      } else if (cur >= offset && window.length < limit) {
        window.push(msg);
      }
    };

    for (const c of chunks) {
      const chunk = chunkRange(c);
      for (const part of splitByOffsets(c.user_body, c.user_step_byte_offsets)) push("user", part, chunk);
      const agent = asText(c.agent_body).replace(/^\s*\n+/, "").trim();
      if (agent) push("assistant", agent, chunk);
    }

    return {
      session,
      messages: window,
      total: index,
      offset: useTail ? Math.max(0, index - window.length) : offset,
      limit,
      tail,
      maxCharsPerMessage,
      includeToolActivity: false,
      note: "Antigravity 以步骤块（chunk）为单位提供文本：同一块内的多个 Agent 步骤合并为一条，没有逐条时间戳。",
    };
  } finally {
    h.close();
  }
}

export async function search({ antigravityHome, query, project = null, limit = 20 }) {
  const h = await openReadOnly(dbPath(antigravityHome));
  if (!h) return { available: false, reason: "未找到 " + dbPath(antigravityHome), matches: [], scannedSessions: 0 };
  try {
    const byId = new Map();
    for (const row of h.db.prepare(SUMMARY_SQL).all()) {
      const s = toSession(row);
      if (project && !matchesProject(project, s.roots)) continue;
      byId.set(s.id, s);
    }
    if (!byId.size) return { available: true, matches: [], scannedSessions: 0, truncated: false };

    const like = "%" + escapeLike(query) + "%";
    const rows = h.db
      .prepare(
        "SELECT conversation_id, chunk_index, chunk_first_step, chunk_last_step, user_body, agent_body, user_step_byte_offsets " +
          "FROM conversations_fts WHERE chunk_index >= 0 AND (user_body LIKE ? ESCAPE '\\' OR agent_body LIKE ? ESCAPE '\\')"
      )
      .all(like, like);

    const needle = String(query).toLowerCase();
    const matches = [];
    for (const row of rows) {
      if (matches.length >= limit) break;
      const s = byId.get(row.conversation_id);
      if (!s) continue;
      const chunk = chunkRange(row);
      for (const part of splitByOffsets(row.user_body, row.user_step_byte_offsets)) {
        const at = part.toLowerCase().indexOf(needle);
        if (at >= 0) {
          matches.push({
            tool: "antigravity",
            sessionId: s.id,
            title: s.title,
            messageIndex: null,
            chunk,
            role: "user",
            ts: null,
            snippet: makeSnippet(part, at, needle.length),
          });
          if (matches.length >= limit) break;
        }
      }
      if (matches.length >= limit) break;
      const agent = asText(row.agent_body);
      const at = agent.toLowerCase().indexOf(needle);
      if (at >= 0) {
        matches.push({
          tool: "antigravity",
          sessionId: s.id,
          title: s.title,
          messageIndex: null,
          chunk,
          role: "assistant",
          ts: null,
          snippet: makeSnippet(agent, at, needle.length),
        });
      }
    }
    return { available: true, matches, scannedSessions: byId.size, truncated: matches.length >= limit };
  } finally {
    h.close();
  }
}
