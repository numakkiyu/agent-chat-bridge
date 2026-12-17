#!/usr/bin/env node
// MCP 冒烟测试：以子进程启动服务，走一遍 initialize / tools/list / 四个 tools/call。

import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const serverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "server.mjs");
const TICK = String.fromCharCode(96);

// 模拟 Codex：工作目录是插件目录本身，且不提供 roots。
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const childEnv = { ...process.env, CHAT_BRIDGE_PROJECT: "", CODEX_WORKSPACE_ROOT: "", WORKSPACE_FOLDER: "" };
const child = spawn(process.execPath, [serverPath], {
  stdio: ["pipe", "pipe", "inherit"],
  cwd: pluginRoot,
  env: childEnv,
});
const rl = createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 1;

rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.method === "roots/list") {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { roots: [] } }) + "\n");
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }
});

function call(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(method + " 超时"));
      }
    }, 180000).unref?.();
  });
}

function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed += 1;
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "\n      " + String(detail).replace(/\n/g, "\n      ") : ""));
}

function toolText(res) {
  return res && res.content && res.content[0] ? res.content[0].text : "";
}

try {
  const init = await call("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1.0.0" },
  });
  check("initialize", !!init.serverInfo && init.serverInfo.name === "agent-chat-bridge", JSON.stringify(init.serverInfo));
  notify("notifications/initialized", {});

  const list = await call("tools/list", {});
  const names = (list.tools || []).map((t) => t.name).sort();
  check("tools/list 返回四个工具", names.length === 4, names.join(", "));

  const noScope = await call("tools/call", { name: "chat_list_sessions", arguments: { limit: 1 } });
  check("推断不出项目时给出提示", !noScope.isError && toolText(noScope).includes("无法确定当前项目"), toolText(noScope));

  const listed = await call("tools/call", { name: "chat_list_sessions", arguments: { all_projects: true, limit: 3 } });
  const listText = toolText(listed);
  check("chat_list_sessions", !listed.isError && listText.includes("会话列表"), listText);

  const ids = {};
  let current = null;
  const idRe = new RegExp("^- " + TICK + "([^" + TICK + "]+)" + TICK);
  for (const line of listText.split("\n")) {
    const h = line.match(/^## (.+)$/);
    if (h) {
      current = h[1].trim();
      continue;
    }
    const m = line.match(idRe);
    if (m && current && !ids[current]) ids[current] = m[1];
  }
  console.log("解析到的会话 id：" + JSON.stringify(ids));

  const recent = await call("tools/call", {
    name: "chat_recent_context",
    arguments: { all_projects: true, sessions_per_tool: 1, messages_per_session: 3 },
  });
  const recentText = toolText(recent);
  check("chat_recent_context", !recent.isError && recentText.includes("最近对话"), recentText);

  const probeTool = ids["MiniMax Code"] ? "minimax" : ids["Codex"] ? "codex" : "antigravity";
  const probeId = ids["MiniMax Code"] || ids["Codex"] || ids["Antigravity"];
  let word = "项目";
  if (probeId) {
    const probe = await call("tools/call", {
      name: "chat_read_session",
      arguments: { tool: probeTool, session_id: probeId, limit: 5, max_chars_per_message: 200 },
    });
    const bodyLine = toolText(probe)
      .split("\n")
      .find((l) => l.trim().length >= 8 && !l.startsWith("#") && !l.startsWith("-"));
    if (bodyLine) word = bodyLine.trim().slice(0, 6);
  }
  const searched = await call("tools/call", {
    name: "chat_search",
    arguments: { query: word, all_projects: true, limit: 3, max_sessions: 5 },
  });
  check("chat_search", !searched.isError, "关键词「" + word + "」\n" + toolText(searched));

  for (const [label, tool] of [["Codex", "codex"], ["MiniMax Code", "minimax"], ["Antigravity", "antigravity"]]) {
    if (!ids[label]) {
      check("chat_read_session " + label, false, "列表里没有解析到会话 id");
      continue;
    }
    const r = await call("tools/call", {
      name: "chat_read_session",
      arguments: { tool, session_id: ids[label], limit: 2, max_chars_per_message: 300 },
    });
    check("chat_read_session " + label, !r.isError && toolText(r).includes(ids[label]), toolText(r));
  }

  const bad = await call("tools/call", { name: "chat_read_session", arguments: { tool: "codex", session_id: "no-such-session" } });
  check("不存在的会话给出提示", toolText(bad).includes("没有找到"));

  const badTool = await call("tools/call", { name: "chat_read_session", arguments: { tool: "nope", session_id: "x" } });
  check("非法 tool 返回错误", badTool.isError === true, toolText(badTool));
} catch (e) {
  failed += 1;
  console.log("FAIL  冒烟测试异常：" + (e && e.message ? e.message : e));
} finally {
  try {
    child.stdin.end();
  } catch {}
  child.kill();
}

console.log("");
console.log(failed ? "冒烟测试失败：" + failed + " 项" : "冒烟测试全部通过");
process.exit(failed ? 1 : 0);
