// 读取器汇总与工具名规范化。

import * as codex from "./codex.mjs";
import * as minimax from "./minimax.mjs";
import * as antigravity from "./antigravity.mjs";

export { codex, minimax, antigravity };

export const ALL_TOOLS = ["codex", "minimax", "antigravity"];

export const TOOL_LABELS = {
  codex: "Codex",
  minimax: "MiniMax Code",
  antigravity: "Antigravity",
};

export function pickTools(value) {
  if (!Array.isArray(value) || !value.length) return ALL_TOOLS.slice();
  const picked = new Set();
  for (const raw of value) {
    const s = String(raw).toLowerCase().replace(/[\s_]+/g, "-");
    if (s.includes("codex")) picked.add("codex");
    else if (s.includes("minimax") || s.includes("mcode") || s === "mm") picked.add("minimax");
    else if (s.includes("antigravity") || s === "agy") picked.add("antigravity");
  }
  return picked.size ? ALL_TOOLS.filter((t) => picked.has(t)) : ALL_TOOLS.slice();
}
