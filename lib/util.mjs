// 通用小工具：时间规范化、文本截断、片段提取、SQL LIKE 转义。

export function normalizeTs(value) {
  if (value == null) return null;
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  let s = String(value).trim();
  if (!s) return null;
  // Antigravity 形如 "2026-12-04 03:14:44.3410875+00:00"
  s = s.replace(" ", "T").replace(/\.(\d{3})\d+/, ".$1");
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function fmtTime(value) {
  const iso = normalizeTs(value);
  if (!iso) return "未知时间";
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return (
    d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
    " " + p(d.getHours()) + ":" + p(d.getMinutes())
  );
}

export function fmtBytes(n) {
  const b = Number(n || 0);
  if (!b) return "";
  if (b < 1024) return b + " B";
  if (b < 1048576) return (b / 1024).toFixed(1) + " KB";
  return (b / 1048576).toFixed(1) + " MB";
}

export function clip(text, max) {
  const s = String(text ?? "");
  if (!max || max <= 0 || s.length <= max) return s;
  return s.slice(0, max) + "\n…（本条已截断，原文共 " + s.length + " 字符）";
}

export function makeSnippet(text, at, len, radius = 120) {
  const s = String(text ?? "");
  const start = Math.max(0, at - radius);
  const end = Math.min(s.length, at + len + radius);
  const body = s.slice(start, end).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + body + (end < s.length ? "…" : "");
}

export function escapeLike(q) {
  return String(q).replace(/[\\%_]/g, (c) => "\\" + c);
}

export function oneLine(text, max = 80) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}
