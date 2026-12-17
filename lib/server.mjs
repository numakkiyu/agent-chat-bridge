#!/usr/bin/env node
// Agent Chat Bridge —— 跨 Codex / MiniMax Code / Antigravity 的只读对话检索 MCP 服务（stdio）。
// 协议：JSON-RPC 2.0，按行分隔；stdout 只输出协议消息，日志走 stderr。

import { createInterface } from "node:readline";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHomes, detectProject } from "./paths.mjs";
import { codex, minimax, antigravity, pickTools } from "./readers/index.mjs";
import { renderSessions, renderTranscript, renderSearch, renderRecent } from "./format.mjs";

const SERVER_INFO = { name: "agent-chat-bridge", version: "1.0.1" };
// 插件自身的安装目录，永远不当作项目目录。
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "需要了解当前项目在 Codex、MiniMax Code 或 Antigravity 里聊过什么时，先用 chat_recent_context 或 " +
  "chat_list_sessions，再用 chat_read_session 读具体会话，或用 chat_search 按关键词找。" +
  "所有数据来自本机只读存储，不会写入或修改任何会话。";

function log(...args) {
  if (process.env.CHAT_BRIDGE_DEBUG) console.error("[chat-bridge]", ...args);
}

if (typeof zlib.createZstdDecompress !== "function") {
  console.error("[chat-bridge] 当前 Node 不支持 zstd，无法读取 Codex 的 .jsonl.zst 会话（需要 Node 22.15+）。");
}

// ---------- 参数处理 ----------

function intArg(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function boolArg(v, def = false) {
  return v === undefined || v === null ? def : v === true;
}

function strArg(v) {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function normalizeTool(v) {
  const picked = pickTools([v]);
  return picked.length === 1 ? picked[0] : null;
}

// ---------- 工具定义 ----------

const TOOLS = [
  {
    name: "chat_list_sessions",
    title: "列出跨 Agent 会话",
    description:
      "列出 Codex、MiniMax Code、Antigravity 在本机保存的聊天会话（会话 id、标题、时间、项目目录）。" +
      "默认只列 project_path 指定项目下的会话，省略时自动推断当前项目（推断不出时返回提示，不会自动扩大到全部项目）；" +
      "all_projects 为 true 时列出全部项目。只读。",
    inputSchema: {
      type: "object",
      properties: {
        project_path: { type: "string", description: "项目目录绝对路径；省略时自动推断当前项目。" },
        all_projects: { type: "boolean", description: "为 true 时忽略项目过滤。" },
        tools: {
          type: "array",
          items: { type: "string", enum: ["codex", "minimax", "antigravity"] },
          description: "只列这些工具的会话；省略表示全部。",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "每个工具最多返回的会话数，默认 30。" },
        include_children: { type: "boolean", description: "MiniMax 的子 Agent 会话默认不列出；为 true 时包含。" },
        include_archived: { type: "boolean", description: "包含已归档会话（目前只有 MiniMax 有此标记）。" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "chat_read_session",
    title: "读取某个会话的对话",
    description:
      "读取指定会话的完整对话（用户与 Agent 的消息文本）。支持 offset/limit 翻页、tail 只取末尾若干条、" +
      "max_chars_per_message 控制单条长度。只读。",
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", enum: ["codex", "minimax", "antigravity"], description: "会话所属工具。" },
        session_id: { type: "string", description: "chat_list_sessions 或 chat_search 返回的会话 id。" },
        offset: { type: "integer", minimum: 0, description: "从第几条消息开始（从 0 计），默认 0。" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "最多返回多少条消息，默认 60。" },
        tail: { type: "integer", minimum: 0, maximum: 500, description: "大于 0 时只返回末尾这么多条，忽略 offset/limit。" },
        max_chars_per_message: { type: "integer", minimum: 0, maximum: 200000, description: "单条消息最多返回的字符数，默认 4000；0 表示不截断。" },
        include_tool_activity: { type: "boolean", description: "为 true 时附带每条消息调用过的工具名。" },
      },
      required: ["tool", "session_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "chat_search",
    title: "搜索跨 Agent 对话",
    description:
      "按关键词搜索 Codex、MiniMax Code、Antigravity 的对话内容，返回命中片段、所属会话与位置，" +
      "再用 chat_read_session 读上下文。默认只在当前项目内搜索，推断不出项目时返回提示。只读。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词或短语（子串匹配，不区分大小写）。" },
        project_path: { type: "string", description: "项目目录绝对路径；省略时自动推断当前项目。" },
        all_projects: { type: "boolean", description: "为 true 时搜索全部项目。" },
        tools: {
          type: "array",
          items: { type: "string", enum: ["codex", "minimax", "antigravity"] },
          description: "只在这些工具里搜索；省略表示全部。",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "每个工具最多返回的命中数，默认 20。" },
        max_sessions: { type: "integer", minimum: 1, maximum: 300, description: "Codex 最多扫描多少个会话（按时间从新到旧），默认 30。" },
        include_children: { type: "boolean", description: "包含 MiniMax 的子 Agent 会话。" },
        include_archived: { type: "boolean", description: "包含已归档会话。" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "chat_recent_context",
    title: "查看跨 Agent 最近对话",
    description:
      "快速了解当前项目在 Codex、MiniMax Code、Antigravity 里最近聊了什么：每个工具取最近若干个会话，" +
      "返回每个会话末尾若干条消息。适合接手上下文、回答“另一个工具那边做了什么”。只读。",
    inputSchema: {
      type: "object",
      properties: {
        project_path: { type: "string", description: "项目目录绝对路径；省略时自动推断当前项目。" },
        all_projects: { type: "boolean", description: "为 true 时查看全部项目。" },
        tools: {
          type: "array",
          items: { type: "string", enum: ["codex", "minimax", "antigravity"] },
          description: "只看这些工具；省略表示全部。",
        },
        sessions_per_tool: { type: "integer", minimum: 1, maximum: 5, description: "每个工具取最近几个会话，默认 1。" },
        messages_per_session: { type: "integer", minimum: 1, maximum: 60, description: "每个会话取末尾多少条消息，默认 8。" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

// ---------- 数据访问 ----------

function guard(tool, fn) {
  return Promise.resolve()
    .then(fn)
    .then((result) => ({ tool, result }))
    .catch((e) => ({
      tool,
      result: {
        available: false,
        reason: "读取失败：" + (e && e.message ? e.message : String(e)),
        sessions: [],
        matches: [],
      },
    }));
}

function listAll({ project, tools, limit, includeChildren, includeArchived }) {
  const homes = resolveHomes();
  const jobs = [];
  if (tools.includes("codex")) {
    jobs.push(guard("codex", () => codex.listSessions({ codexHome: homes.codexHome, project, limit })));
  }
  if (tools.includes("minimax")) {
    jobs.push(
      guard("minimax", () =>
        minimax.listSessions({ minimaxHome: homes.minimaxHome, project, limit, includeChildren, includeArchived })
      )
    );
  }
  if (tools.includes("antigravity")) {
    jobs.push(guard("antigravity", () => antigravity.listSessions({ antigravityHome: homes.antigravityHome, project, limit })));
  }
  return Promise.all(jobs);
}

function searchAll({ query, project, tools, limit, maxSessions, includeChildren, includeArchived }) {
  const homes = resolveHomes();
  const jobs = [];
  if (tools.includes("codex")) {
    jobs.push(guard("codex", () => codex.search({ codexHome: homes.codexHome, query, project, limit, maxSessions })));
  }
  if (tools.includes("minimax")) {
    jobs.push(
      guard("minimax", () =>
        minimax.search({ minimaxHome: homes.minimaxHome, query, project, limit, includeChildren, includeArchived })
      )
    );
  }
  if (tools.includes("antigravity")) {
    jobs.push(guard("antigravity", () => antigravity.search({ antigravityHome: homes.antigravityHome, query, project, limit })));
  }
  return Promise.all(jobs);
}

function readOne(tool, opts) {
  const homes = resolveHomes();
  if (tool === "codex") return codex.readSession({ codexHome: homes.codexHome, ...opts });
  if (tool === "minimax") return minimax.readSession({ minimaxHome: homes.minimaxHome, ...opts });
  if (tool === "antigravity") return antigravity.readSession({ antigravityHome: homes.antigravityHome, ...opts });
  return Promise.resolve(null);
}

// ---------- 项目范围 ----------

let clientCapabilities = {};
let rootsCache; // undefined 未尝试；null 不可用；数组 已取得

function getRoots() {
  if (rootsCache !== undefined) return Promise.resolve(rootsCache);
  if (!clientCapabilities || !clientCapabilities.roots) {
    rootsCache = null;
    return Promise.resolve(null);
  }
  return request("roots/list", {}, 3000)
    .then((res) => {
      rootsCache = res && Array.isArray(res.roots) ? res.roots : null;
      log("roots/list：", JSON.stringify(rootsCache));
      return rootsCache;
    })
    .catch((e) => {
      log("roots/list 失败：", e.message);
      rootsCache = null;
      return null;
    });
}

async function resolveScope(args) {
  if (boolArg(args.all_projects)) return { project: null, source: "all_projects" };
  const explicit = strArg(args.project_path);
  if (explicit) return { project: explicit, source: "argument" };
  const roots = await getRoots();
  const exclude = [PLUGIN_ROOT];
  if (process.env.PLUGIN_ROOT) exclude.push(process.env.PLUGIN_ROOT);
  const d = detectProject({ roots, exclude });
  log("项目范围：", JSON.stringify(d), "cwd=" + process.cwd());
  return { project: d.path, source: d.source };
}

// 推断不出项目时直接说明，不猜测，也不悄悄扩大到全部项目。
const NO_PROJECT =
  "无法确定当前项目目录：客户端没有提供工作区根目录，进程工作目录也不是项目目录。\n" +
  "请传入 project_path（项目绝对路径），或传 all_projects: true 检索全部项目。";

// 项目范围是硬约束：自动推断的项目没有结果时只给出提示。
function emptyNote(scope) {
  if (!scope.project || scope.source === "argument") return "";
  return "在自动推断的项目「" + scope.project + "」下没有结果；如需跨项目检索请传 all_projects: true。";
}

// ---------- 工具实现 ----------

const HANDLERS = {
  async chat_list_sessions(args) {
    const tools = pickTools(args.tools);
    const limit = intArg(args.limit, 30, 1, 200);
    const includeChildren = boolArg(args.include_children);
    const includeArchived = boolArg(args.include_archived);
    const scope = await resolveScope(args);
    if (!scope.project && scope.source !== "all_projects") return NO_PROJECT;
    const out = await listAll({ project: scope.project, tools, limit, includeChildren, includeArchived });
    const note = out.every((x) => !x.result.available || !x.result.sessions.length) ? emptyNote(scope) : "";
    return renderSessions(out, { project: scope.project, projectSource: scope.source, note });
  },

  async chat_read_session(args) {
    const tool = normalizeTool(args.tool);
    if (!tool) throw new Error("tool 必须是 codex、minimax 或 antigravity 之一。");
    const id = strArg(args.session_id);
    if (!id) throw new Error("session_id 不能为空。");
    const res = await readOne(tool, {
      id,
      offset: intArg(args.offset, 0, 0, 1000000),
      limit: intArg(args.limit, 60, 1, 500),
      tail: intArg(args.tail, 0, 0, 500),
      maxCharsPerMessage: intArg(args.max_chars_per_message, 4000, 0, 200000),
      includeToolActivity: boolArg(args.include_tool_activity),
    });
    if (!res) {
      return "没有找到会话：" + tool + " / " + id + "。先用 chat_list_sessions 确认 session_id。";
    }
    return renderTranscript(res);
  },

  async chat_search(args) {
    const query = strArg(args.query);
    if (!query) throw new Error("query 不能为空。");
    const tools = pickTools(args.tools);
    const limit = intArg(args.limit, 20, 1, 100);
    const maxSessions = intArg(args.max_sessions, 30, 1, 300);
    const includeChildren = boolArg(args.include_children);
    const includeArchived = boolArg(args.include_archived);
    const scope = await resolveScope(args);
    if (!scope.project && scope.source !== "all_projects") return NO_PROJECT;
    const out = await searchAll({ query, project: scope.project, tools, limit, maxSessions, includeChildren, includeArchived });
    const note = out.every((x) => !x.result.available || !x.result.matches.length) ? emptyNote(scope) : "";
    return renderSearch(out, { query, project: scope.project, projectSource: scope.source, note });
  },

  async chat_recent_context(args) {
    const tools = pickTools(args.tools);
    const sessionsPerTool = intArg(args.sessions_per_tool, 1, 1, 5);
    const messagesPerSession = intArg(args.messages_per_session, 8, 1, 60);
    const scope = await resolveScope(args);
    if (!scope.project && scope.source !== "all_projects") return NO_PROJECT;
    const build = async (project) => {
      const listed = await listAll({ project, tools, limit: sessionsPerTool, includeChildren: false, includeArchived: false });
      const groups = [];
      for (const { tool, result } of listed) {
        if (!result.available) {
          groups.push({ tool, error: result.reason, items: [] });
          continue;
        }
        const items = [];
        for (const s of result.sessions) {
          try {
            const res = await readOne(tool, {
              id: s.id,
              tail: messagesPerSession,
              maxCharsPerMessage: 2000,
              includeToolActivity: false,
            });
            items.push({ session: s, messages: res ? res.messages : [], error: res ? null : "读取失败" });
          } catch (e) {
            items.push({ session: s, messages: [], error: e && e.message ? e.message : String(e) });
          }
        }
        groups.push({ tool, items });
      }
      return groups;
    };
    const out = await build(scope.project);
    const note = out.every((g) => g.error || !g.items.length) ? emptyNote(scope) : "";
    return renderRecent(out, { project: scope.project, projectSource: scope.source, note });
  },
};

// ---------- JSON-RPC ----------

let nextId = 1;
const pending = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function request(method, params, timeoutMs) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(method + " 超时"));
      }
    }, timeoutMs).unref?.();
  });
}

async function handle(msg) {
  // 对我们发出的请求的响应
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || "请求失败"));
    else p.resolve(msg.result);
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    clientCapabilities = (params && params.capabilities) || {};
    log("initialize：", JSON.stringify({ clientInfo: params && params.clientInfo, capabilities: clientCapabilities }));
    const wanted = params && params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(wanted) ? wanted : SUPPORTED_PROTOCOLS[0];
    reply(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    });
    return;
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "notifications/roots/list_changed") {
    rootsCache = undefined;
    return;
  }

  if (method === "ping") {
    reply(id, {});
    return;
  }

  if (method === "tools/list") {
    reply(id, { tools: TOOLS });
    return;
  }

  if (method === "tools/call") {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const handler = Object.prototype.hasOwnProperty.call(HANDLERS, name) ? HANDLERS[name] : null;
    if (!handler) {
      replyError(id, -32602, "未知工具：" + String(name));
      return;
    }
    try {
      const text = await handler(args);
      reply(id, { content: [{ type: "text", text }] });
    } catch (e) {
      log("tools/call 失败：", e);
      reply(id, {
        content: [{ type: "text", text: "执行失败：" + (e && e.message ? e.message : String(e)) }],
        isError: true,
      });
    }
    return;
  }

  // 部分宿主会例行询问资源与提示词；本服务只提供工具，返回空列表即可。
  if (method === "resources/list") {
    reply(id, { resources: [] });
    return;
  }
  if (method === "resources/templates/list") {
    reply(id, { resourceTemplates: [] });
    return;
  }
  if (method === "prompts/list") {
    reply(id, { prompts: [] });
    return;
  }

  if (id === undefined) return; // 未知通知
  replyError(id, -32601, "不支持的方法：" + String(method));
}

process.stdout.on("error", () => {});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    log("忽略无法解析的消息");
    return;
  }
  handle(msg).catch((e) => log("处理消息出错：", e));
});
rl.on("close", () => process.exit(0));
