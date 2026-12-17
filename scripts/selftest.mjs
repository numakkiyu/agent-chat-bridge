#!/usr/bin/env node
// 读取层自测：直接调用三个读取器，验证列表、读取、末尾读取、搜索与项目过滤。

import zlib from "node:zlib";
import { resolveHomes, fromFileUri, pathsRelated, pathInside, detectProject } from "../lib/paths.mjs";
import { codex, minimax, antigravity, pickTools } from "../lib/readers/index.mjs";
import { sessionMatches } from "../lib/readers/codex.mjs";
import { renderSessions, renderTranscript, renderSearch, renderRecent } from "../lib/format.mjs";

let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed += 1;
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  —  " + detail : ""));
}

const homes = resolveHomes();
console.log("Node " + process.version);
console.log("数据目录：" + JSON.stringify(homes));
console.log("");

check("Node 支持 zstd", typeof zlib.createZstdDecompress === "function");
let sqliteOk = true;
try {
  await import("node:sqlite");
} catch {
  sqliteOk = false;
}
check("Node 支持 node:sqlite", sqliteOk);

check(
  "file:// 解析",
  fromFileUri("file:///f%3A/work/proj") === "f:/work/proj",
  String(fromFileUri("file:///f%3A/work/proj"))
);
check("项目包含匹配", pathsRelated("F:\\work\\proj\\sub", "f:/work"));
check("不同项目不匹配", !pathsRelated("F:\\a", "F:\\b"));
check("子目录判定", pathInside("F:\\proj\\sub", "f:/proj") && !pathInside("F:\\proj2", "F:\\proj"));
check(
  "工具名规范化",
  JSON.stringify(pickTools(["Codex", "MiniMax Code"])) === JSON.stringify(["codex", "minimax"])
);
check(
  "codex 匹配：工作目录相同",
  sessionMatches("F:\\proj", { cwd: "f:/proj", roots: ["F:\\proj"] })
);
check(
  "codex 匹配：隔壁目录不因粗粒度根目录误中",
  !sessionMatches("F:\\root\\a", { cwd: "F:\\root\\b", roots: ["F:\\root"] })
);
check(
  "codex 匹配：工作目录无关但根目录正是项目",
  sessionMatches("F:\\proj", { cwd: "F:\\other", roots: ["F:\\proj"] })
);
check(
  "codex 匹配：缺少工作目录与根目录时不归属任何项目",
  !sessionMatches("F:\\proj", { cwd: null, roots: [] })
);
check("项目推断：参数优先", detectProject({ explicit: "F:\\x" }).source === "argument");
check("项目推断：MCP roots", detectProject({ roots: [{ uri: "file:///f%3A/proj" }] }).path === "f:/proj");
check("项目推断：环境变量", detectProject({ env: { CHAT_BRIDGE_PROJECT: "F:\\proj" } }).source === "env:CHAT_BRIDGE_PROJECT");
check(
  "项目推断：插件目录不算项目",
  detectProject({ cwd: "C:\\plugins\\agent-chat-bridge\\lib", exclude: ["C:\\plugins\\agent-chat-bridge"] }).path === null
);

const readers = [
  { tool: "codex", reader: codex, home: { codexHome: homes.codexHome } },
  { tool: "minimax", reader: minimax, home: { minimaxHome: homes.minimaxHome } },
  { tool: "antigravity", reader: antigravity, home: { antigravityHome: homes.antigravityHome } },
];

const firsts = {};
for (const { tool, reader, home } of readers) {
  const res = await reader.listSessions({ ...home, limit: 5 });
  check(
    tool + " 列出会话",
    res.available && res.sessions.length > 0,
    res.available ? "取回 " + res.sessions.length + " 个" : res.reason
  );
  if (res.available && res.sessions.length) {
    firsts[tool] = res.sessions[0];
    console.log("      最新：" + res.sessions[0].id + " | " + (res.sessions[0].title || "（无标题）") + " | " + res.sessions[0].workspace);
  }
}

for (const { tool, reader, home } of readers) {
  const s = firsts[tool];
  if (!s) {
    check(tool + " 读取会话", false, "没有可用会话");
    continue;
  }
  const res = await reader.readSession({ ...home, id: s.id, limit: 5 });
  check(
    tool + " 读取会话",
    !!res && res.total > 0 && res.messages.length > 0,
    res ? "共 " + res.total + " 条，取回 " + res.messages.length + " 条" : "返回 null"
  );
  if (!res || !res.messages.length) continue;

  const tailRes = await reader.readSession({ ...home, id: s.id, tail: 3 });
  check(
    tool + " 末尾读取",
    !!tailRes && tailRes.messages.length > 0 && tailRes.messages.length <= 3,
    tailRes ? "共 " + tailRes.total + " 条，取回 " + tailRes.messages.length + " 条" : ""
  );

  const firstUser = res.messages.find((m) => m.role === "user" && m.text && m.text.trim().length >= 4);
  if (firstUser) {
    const q = firstUser.text.trim().slice(0, 6);
    const sr = await reader.search({ ...home, query: q, limit: 5 });
    check(
      tool + " 搜索命中",
      sr.available && sr.matches.length > 0,
      "关键词「" + q + "」命中 " + (sr.matches ? sr.matches.length : 0) + " 条"
    );
  } else {
    check(tool + " 搜索命中", false, "没有可用于搜索的用户消息");
  }

  const rendered = renderTranscript({ ...res, maxCharsPerMessage: 200 });
  check(tool + " 渲染包含会话 id", rendered.includes(s.id));
}

for (const { tool, reader, home } of readers) {
  const s = firsts[tool];
  if (!s || !s.workspace) continue;
  const scoped = await reader.listSessions({ ...home, project: s.workspace, limit: 20 });
  const allInside = scoped.sessions.every((x) => x.roots.some((r) => pathsRelated(s.workspace, r)));
  check(tool + " 项目过滤", scoped.sessions.length > 0 && allInside, scoped.sessions.length + " 个会话属于 " + s.workspace);
}

if (firsts.codex && firsts.codex.workspace) {
  const scoped = await codex.listSessions({ codexHome: homes.codexHome, project: firsts.codex.workspace, limit: 20 });
  const precise = scoped.sessions.every(
    (x) => pathsRelated(firsts.codex.workspace, x.workspace) || x.roots.some((r) => pathInside(r, firsts.codex.workspace))
  );
  check(
    "codex 过滤精确到工作目录",
    scoped.sessions.length > 0 && precise,
    scoped.sessions.length + " 个会话属于 " + firsts.codex.workspace
  );
}

const missing = await codex.readSession({ codexHome: homes.codexHome, id: "no-such-session-id" });
check("不存在的会话返回 null", missing === null);

const fake = [{ tool: "codex", result: { available: true, sessions: [{ id: "x", title: "t", updated: null, workspace: "w", roots: ["w"] }] } }];
check("渲染函数不崩溃", renderSessions(fake, { project: null, projectSource: "all_projects" }).includes("x")
  && renderSearch([{ tool: "codex", result: { available: true, matches: [{ sessionId: "x", role: "user", snippet: "s" }] } }], { query: "q", project: null }).includes("x")
  && renderRecent([{ tool: "codex", items: [{ session: { id: "x", title: "t", updated: null }, messages: [{ index: 0, role: "user", text: "hi" }] }] }], { project: null }).includes("hi"));

console.log("");
console.log(failed ? "自测失败：" + failed + " 项" : "自测全部通过");
process.exit(failed ? 1 : 0);
