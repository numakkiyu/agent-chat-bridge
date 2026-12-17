// Codex 会话读取器：~/.codex/sessions/**/rollout-*.jsonl（部分为 .jsonl.zst）。

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { pathsRelated, pathInside } from "../paths.mjs";
import { makeSnippet, oneLine, normalizeTs } from "../util.mjs";

// Codex 会把环境上下文、AGENTS.md 指令等作为“用户消息”写进会话，这些不是真实对话。
const SYNTHETIC_USER = /^\s*<(environment_context|user_instructions|user_shell|ide_context|system-reminder|INSTRUCTIONS)/i;
const SYNTHETIC_USER_HEADING = /^\s*#\s*AGENTS\.md\s+instructions/i;
const metaCache = new Map();
let threadNames = null;

function isCompressed(file) {
  return file.endsWith(".zst");
}

function sessionFiles(codexHome) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else if (e.name.endsWith(".jsonl") || e.name.endsWith(".jsonl.zst")) {
        let st;
        try {
          st = fs.statSync(p);
        } catch {
          continue;
        }
        out.push({ file: p, mtimeMs: st.mtimeMs, bytes: st.size });
      }
    }
  };
  walk(path.join(codexHome, "sessions"));
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

async function forEachLine(file, onLine, maxLines = Infinity) {
  const raw = fs.createReadStream(file);
  const input = isCompressed(file) ? raw.pipe(zlib.createZstdDecompress()) : raw;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      if (!line) continue;
      const stop = await onLine(line, n);
      n += 1;
      if (stop || n >= maxLines) break;
    }
  } finally {
    rl.close();
    try { input.destroy(); } catch {}
    try { raw.destroy(); } catch {}
  }
}

// Codex 桌面端记录的 runtime_workspace_roots 可能是粗粒度的上层目录，
// 只按它过滤会把隔壁项目的会话也带进来。因此优先用会话自己的工作目录判定，
// 只有工作目录缺失时才退回到“根目录位于项目之内”。
export function sessionMatches(project, meta) {
  if (!project) return true;
  if (meta.cwd && pathsRelated(project, meta.cwd)) return true;
  return meta.roots.some((r) => pathInside(r, project));
}

async function readMeta(entry) {
  const cached = metaCache.get(entry.file);
  if (cached && cached.mtimeMs === entry.mtimeMs) return cached.meta;
  let meta = null;
  try {
    await forEachLine(entry.file, (line) => {
      const o = JSON.parse(line);
      if (o.type === "session_meta" && o.payload) {
        const p = o.payload;
        const roots = Array.isArray(p.runtime_workspace_roots) && p.runtime_workspace_roots.length
          ? p.runtime_workspace_roots
          : (p.cwd ? [p.cwd] : []);
        meta = {
          id: p.id || p.session_id || null,
          cwd: p.cwd || null,
          roots: roots.filter(Boolean),
          timestamp: normalizeTs(p.timestamp || o.timestamp),
          originator: p.originator || p.source || "",
          cliVersion: p.cli_version || "",
        };
      }
      return true;
    }, 1);
  } catch {
    meta = null;
  }
  metaCache.set(entry.file, { mtimeMs: entry.mtimeMs, meta });
  return meta;
}

function loadThreadNames(codexHome) {
  if (threadNames) return threadNames;
  threadNames = new Map();
  try {
    const text = fs.readFileSync(path.join(codexHome, "session_index.jsonl"), "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o.id && o.thread_name) threadNames.set(o.id, o.thread_name);
      } catch {}
    }
  } catch {}
  return threadNames;
}

function extractMessage(o) {
  if (!o || o.type !== "response_item" || !o.payload) return null;
  const p = o.payload;
  if (p.type === "message") {
    const role = p.role;
    if (role !== "user" && role !== "assistant") return null;
    const parts = Array.isArray(p.content) ? p.content : [];
    const text = parts.map((c) => (c && typeof c.text === "string" ? c.text : "")).join("");
    if (!text.trim()) return null;
    if (role === "user" && (SYNTHETIC_USER.test(text) || SYNTHETIC_USER_HEADING.test(text))) return null;
    return { role, text, ts: normalizeTs(o.timestamp), tools: [] };
  }
  if (p.type === "function_call" || p.type === "custom_tool_call") {
    return { role: "tool", text: "", ts: normalizeTs(o.timestamp), tool: p.name || p.tool_name || "tool" };
  }
  return null;
}

async function firstUserExcerpt(entry, maxChars = 80) {
  let text = "";
  try {
    await forEachLine(entry.file, (line) => {
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        return false;
      }
      const m = extractMessage(o);
      if (m && m.role === "user") {
        text = oneLine(m.text, maxChars);
        return true;
      }
      return false;
    }, 800);
  } catch {}
  return text;
}

async function findSession(codexHome, id) {
  for (const entry of sessionFiles(codexHome)) {
    const meta = await readMeta(entry);
    if (!meta || !meta.id) continue;
    if (meta.id === id || path.basename(entry.file).includes(id)) return { entry, meta };
  }
  return null;
}

function toSession(entry, meta, title) {
  return {
    tool: "codex",
    id: meta.id,
    title: title || "",
    updated: meta.timestamp || normalizeTs(entry.mtimeMs),
    workspace: meta.cwd || meta.roots[0] || "",
    roots: meta.roots,
    originator: meta.originator,
    compressed: isCompressed(entry.file),
    bytes: entry.bytes,
    file: entry.file,
  };
}

export async function listSessions({ codexHome, project = null, limit = 30, maxScan = 1500 }) {
  const dir = path.join(codexHome, "sessions");
  if (!fs.existsSync(dir)) {
    return { available: false, reason: "未找到 " + dir, sessions: [], scanned: 0, totalFiles: 0 };
  }
  const files = sessionFiles(codexHome);
  const names = loadThreadNames(codexHome);
  const sessions = [];
  let scanned = 0;
  for (const entry of files) {
    if (sessions.length >= limit || scanned >= maxScan) break;
    scanned += 1;
    const meta = await readMeta(entry);
    if (!meta || !meta.id) continue;
    if (!sessionMatches(project, meta)) continue;
    let title = names.get(meta.id) || "";
    if (!title) title = await firstUserExcerpt(entry);
    sessions.push(toSession(entry, meta, title));
  }
  return {
    available: true,
    sessions,
    scanned,
    totalFiles: files.length,
    truncated: sessions.length >= limit || scanned >= maxScan,
  };
}

export async function readSession({
  codexHome,
  id,
  file = null,
  offset = 0,
  limit = 60,
  tail = 0,
  maxCharsPerMessage = 4000,
  includeToolActivity = false,
}) {
  let entry = null;
  let meta = null;
  if (file && fs.existsSync(file)) {
    const st = fs.statSync(file);
    entry = { file, mtimeMs: st.mtimeMs, bytes: st.size };
    meta = await readMeta(entry);
  } else {
    const found = await findSession(codexHome, id);
    if (!found) return null;
    entry = found.entry;
    meta = found.meta;
  }
  if (!meta || !meta.id) return null;

  const names = loadThreadNames(codexHome);
  let title = names.get(meta.id) || "";
  const useTail = tail > 0;
  const window = [];
  const pendingTools = [];
  let index = 0;

  await forEachLine(entry.file, (line) => {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      return false;
    }
    const m = extractMessage(o);
    if (!m) return false;
    if (m.role === "tool") {
      const last = window[window.length - 1];
      if (last && last.role === "assistant" && last.index === index - 1) last.tools.push(m.tool);
      else pendingTools.push(m.tool);
      return false;
    }
    const cur = index;
    index += 1;
    if (!title && m.role === "user") title = oneLine(m.text, 80);
    if (m.role === "assistant" && pendingTools.length) m.tools = pendingTools.splice(0, pendingTools.length);
    const msg = { index: cur, role: m.role, text: m.text, ts: m.ts, tools: m.tools };
    if (useTail) {
      window.push(msg);
      if (window.length > tail) window.shift();
    } else if (cur >= offset && window.length < limit) {
      window.push(msg);
    }
    return false;
  });

  return {
    session: toSession(entry, meta, title),
    messages: window,
    total: index,
    offset: useTail ? Math.max(0, index - window.length) : offset,
    limit,
    tail,
    maxCharsPerMessage,
    includeToolActivity,
  };
}

export async function search({ codexHome, query, project = null, limit = 20, maxSessions = 30 }) {
  const dir = path.join(codexHome, "sessions");
  if (!fs.existsSync(dir)) return { available: false, reason: "未找到 " + dir, matches: [], scannedSessions: 0 };
  const files = sessionFiles(codexHome);
  const names = loadThreadNames(codexHome);
  const needle = String(query).toLowerCase();
  const matches = [];
  let scannedSessions = 0;

  for (const entry of files) {
    if (matches.length >= limit || scannedSessions >= maxSessions) break;
    const meta = await readMeta(entry);
    if (!meta || !meta.id) continue;
    if (!sessionMatches(project, meta)) continue;
    scannedSessions += 1;
    let title = names.get(meta.id) || "";
    let index = 0;
    let stop = false;
    try {
      await forEachLine(entry.file, (line) => {
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          return false;
        }
        const m = extractMessage(o);
        if (!m || m.role === "tool") return false;
        const cur = index;
        index += 1;
        if (!title && m.role === "user") title = oneLine(m.text, 80);
        const at = m.text.toLowerCase().indexOf(needle);
        if (at >= 0) {
          matches.push({
            tool: "codex",
            sessionId: meta.id,
            title,
            messageIndex: cur,
            role: m.role,
            ts: m.ts,
            snippet: makeSnippet(m.text, at, needle.length),
          });
          if (matches.length >= limit) stop = true;
        }
        return stop;
      });
    } catch {}
  }

  return {
    available: true,
    matches,
    scannedSessions,
    truncated: matches.length >= limit || scannedSessions >= maxSessions,
  };
}
