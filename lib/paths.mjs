// 路径规范化、file:// 解析、项目匹配与各工具数据目录定位。

import os from "node:os";
import path from "node:path";

const WIN = process.platform === "win32";

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// "file:///e%3A/Work/x" -> "e:/Work/x"；"file://server/share/x" -> "\\\\server\\share\\x"
export function fromFileUri(uri) {
  if (typeof uri !== "string" || !uri) return null;
  if (!uri.startsWith("file:")) return uri;
  let rest = uri.slice(5);
  if (rest.startsWith("//")) {
    const after = rest.slice(2);
    const slash = after.indexOf("/");
    if (slash === -1) return null;
    const hostPart = after.slice(0, slash);
    const pathPart = after.slice(slash + 1);
    if (hostPart) {
      return decodeSafe("\\\\" + hostPart + "\\" + pathPart.replace(/\//g, "\\"));
    }
    rest = "/" + pathPart;
  }
  let decoded = decodeSafe(rest);
  if (/^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1);
  return decoded;
}

export function normPath(p) {
  if (!p) return "";
  let s = String(p).trim();
  if (!s) return "";
  if (s.startsWith("\\\\?\\")) s = s.slice(4);
  if (WIN) {
    s = s.replace(/\//g, "\\").replace(/\\+$/, "");
    return s.toLowerCase();
  }
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  return s;
}

// child 是否等于 parent 或位于 parent 之内（不含 parent 是 child 上级目录的反向情况）。
export function pathInside(child, parent) {
  const c = normPath(child);
  const p = normPath(parent);
  if (!c || !p) return false;
  if (c === p) return true;
  const sep = WIN ? "\\" : "/";
  return c.startsWith(p + sep);
}

// 两个路径相同，或其中一个是另一个的父目录，即视为同一项目。
export function pathsRelated(a, b) {
  const x = normPath(a);
  const y = normPath(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const sep = WIN ? "\\" : "/";
  return x.startsWith(y + sep) || y.startsWith(x + sep);
}

export function matchesProject(project, roots) {
  if (!project) return true;
  if (!Array.isArray(roots) || !roots.length) return false;
  return roots.some((r) => r && pathsRelated(project, r));
}

export function resolveHomes(env = process.env) {
  const home = os.homedir();
  return {
    codexHome: expandHome(env.CHAT_BRIDGE_CODEX_HOME || env.CODEX_HOME || path.join(home, ".codex")),
    minimaxHome: expandHome(env.CHAT_BRIDGE_MINIMAX_HOME || env.MINIMAX_DATA_DIR || path.join(home, ".minimax")),
    antigravityHome: expandHome(env.CHAT_BRIDGE_ANTIGRAVITY_HOME || path.join(home, ".gemini", "antigravity")),
  };
}

function isInside(candidate, base) {
  const c = normPath(candidate);
  const b = normPath(base);
  if (!c || !b) return false;
  if (c === b) return true;
  const sep = WIN ? "\\" : "/";
  return c.startsWith(b + sep);
}

// exclude 里的目录（插件自身安装目录）永远不当作项目目录：
// Codex 等宿主会把 MCP 进程的工作目录设成插件目录，那不是用户的项目。
export function detectProject({
  explicit = null,
  roots = null,
  env = process.env,
  cwd = process.cwd(),
  exclude = [],
} = {}) {
  if (explicit) return { path: explicit, source: "argument" };
  const blocked = (p) => (exclude || []).some((x) => x && isInside(p, x));
  for (const r of roots || []) {
    const p = fromFileUri(typeof r === "string" ? r : r && r.uri);
    if (p && path.isAbsolute(p) && !blocked(p)) return { path: p, source: "mcp-roots" };
  }
  for (const key of ["CHAT_BRIDGE_PROJECT", "CODEX_WORKSPACE_ROOT", "WORKSPACE_FOLDER"]) {
    const v = env[key];
    if (v && path.isAbsolute(v) && !blocked(v)) return { path: v, source: "env:" + key };
  }
  if (cwd && path.isAbsolute(cwd) && !blocked(cwd)) return { path: cwd, source: "cwd" };
  return { path: null, source: "none" };
}
