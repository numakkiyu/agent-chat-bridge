#!/usr/bin/env node
// 安装 / 卸载：把本插件复制到 MiniMax Code、Codex、Antigravity 的用户级插件目录。
//
// 用法：
//   node scripts/install.mjs                      安装到三个平台
//   node scripts/install.mjs --only codex,minimax  只装指定平台
//   node scripts/install.mjs --uninstall           卸载
//   node scripts/install.mjs --dry-run             只打印将要做什么
//
// 可选路径参数：--minimax-home <dir> --codex-home <dir> --antigravity-config <dir> --codex-bin <file>

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "agent-chat-bridge";
const MARKETPLACE = "agent-chat-bridge";

function parseArgs(argv) {
  const out = { only: null, uninstall: false, dryRun: false, opts: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--uninstall") out.uninstall = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--only") {
      out.only = String(argv[++i] || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (a.startsWith("--") && argv[i + 1]) {
      out.opts[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const home = os.homedir();
const minimaxHome = args.opts["minimax-home"] || process.env.MINIMAX_DATA_DIR || path.join(home, ".minimax");
const codexHome = args.opts["codex-home"] || process.env.CODEX_HOME || path.join(home, ".codex");
const antigravityConfig = args.opts["antigravity-config"] || path.join(home, ".gemini", "config");
const targets = args.only || ["minimax", "codex", "antigravity"];

const SKIP_TOP = new Set([".git", "node_modules"]);

function copyPackage(src, dest) {
  if (path.resolve(src) === path.resolve(dest)) throw new Error("源目录与目标目录相同：" + dest);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const filter = (s) => {
    const rel = path.relative(src, s);
    if (!rel) return true;
    const parts = rel.split(path.sep);
    if (SKIP_TOP.has(parts[0])) return false;
    const base = parts[parts.length - 1];
    return base !== ".DS_Store" && base !== "Thumbs.db";
  };
  const backup = dest + ".bak-" + Date.now();
  let moved = false;
  if (fs.existsSync(dest)) {
    try {
      fs.renameSync(dest, backup);
      moved = true;
    } catch {
      moved = false;
    }
  }
  try {
    fs.cpSync(src, dest, { recursive: true, filter });
  } catch (e) {
    if (moved) {
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
      try { fs.renameSync(backup, dest); } catch {}
    }
    throw e;
  }
  if (moved) {
    try { fs.rmSync(backup, { recursive: true, force: true }); } catch {}
  }
}

function manifestName(dir, rel) {
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
    return obj && obj.name;
  } catch {
    return null;
  }
}

function ownedDir(dir, rel) {
  return manifestName(dir, rel) === NAME;
}

function removeOwned(dir, rel) {
  if (!fs.existsSync(dir)) return { ok: true, detail: "未安装" };
  if (!ownedDir(dir, rel)) return { ok: false, reason: dir + " 不是本插件的目录，拒绝删除" };
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true, detail: "已删除 " + dir };
}

// ---------- MiniMax Code ----------

const MINIMAX_MANIFEST = path.join(".minimax-plugin", "plugin.json");

function installMinimax() {
  if (!fs.existsSync(minimaxHome)) return { ok: false, skipped: true, reason: "未找到 MiniMax 数据目录 " + minimaxHome };
  const dest = path.join(minimaxHome, "plugins", NAME);
  if (args.dryRun) return { ok: true, detail: "将安装到 " + dest + "（dry-run）" };
  copyPackage(PKG_ROOT, dest);
  const ok = ownedDir(dest, MINIMAX_MANIFEST);
  return { ok, detail: dest, reason: ok ? "" : "安装后清单校验失败" };
}

function uninstallMinimax() {
  return removeOwned(path.join(minimaxHome, "plugins", NAME), MINIMAX_MANIFEST);
}

// ---------- Antigravity ----------

const ANTIGRAVITY_MANIFEST = path.join(".antigravity-plugin", "plugin.json");

function installAntigravity() {
  if (!fs.existsSync(antigravityConfig)) {
    return { ok: false, skipped: true, reason: "未找到 Antigravity 配置目录 " + antigravityConfig };
  }
  const dest = path.join(antigravityConfig, "plugins", NAME);
  if (args.dryRun) return { ok: true, detail: "将安装到 " + dest + "（dry-run）" };
  copyPackage(PKG_ROOT, dest);
  const ok = ownedDir(dest, ANTIGRAVITY_MANIFEST);
  return { ok, detail: dest, reason: ok ? "" : "安装后清单校验失败" };
}

function uninstallAntigravity() {
  return removeOwned(path.join(antigravityConfig, "plugins", NAME), ANTIGRAVITY_MANIFEST);
}

// ---------- Codex ----------

function findCodexBin(explicit) {
  const exe = process.platform === "win32" ? "codex.exe" : "codex";
  const cands = [];
  if (explicit) cands.push(explicit);
  if (process.env.CODEX_BIN) cands.push(process.env.CODEX_BIN);
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (dir) cands.push(path.join(dir, exe));
  }
  cands.push(path.join(codexHome, "plugins", ".plugin-appserver", exe));
  cands.push(path.join(codexHome, "bin", exe));
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return null;
}

function runCodex(bin, argv) {
  const r = spawnSync(bin, argv, { encoding: "utf8", windowsHide: true, timeout: 240000 });
  return {
    ok: r.status === 0,
    out: (r.stdout || "").trim(),
    err: (r.stderr || "").trim(),
    error: r.error ? String(r.error) : "",
  };
}

function parseMarketplaces(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(.+)$/);
    if (m && /[\\/]/.test(m[2])) map.set(m[1], m[2].trim());
  }
  return map;
}

function parsePluginStatus(text) {
  const re = new RegExp("^" + NAME + "@" + MARKETPLACE + "\\s+(.+)$", "m");
  const m = text.match(re);
  if (!m) return { installed: false, enabled: false, raw: "" };
  const raw = m[1].trim();
  return { installed: raw.includes("installed"), enabled: raw.includes("enabled"), raw };
}

function codexMarketplaceRoot() {
  return path.join(codexHome, "local-marketplaces", NAME);
}

function writeCodexCatalog(root) {
  const catalog = {
    name: MARKETPLACE,
    interface: { displayName: "Agent Chat Bridge（本地）" },
    plugins: [
      {
        name: NAME,
        source: { source: "local", path: "./plugins/" + NAME },
        policy: { installation: "AVAILABLE", authentication: "ON_USE" },
        category: "Productivity",
      },
    ],
  };
  const file = path.join(root, ".agents", "plugins", "marketplace.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(catalog, null, 2) + "\n", "utf8");
}

function installCodex() {
  const root = codexMarketplaceRoot();
  const pluginDir = path.join(root, "plugins", NAME);
  if (args.dryRun) return { ok: true, detail: "将安装到 " + pluginDir + " 并执行 codex plugin add（dry-run）" };

  copyPackage(PKG_ROOT, pluginDir);
  writeCodexCatalog(root);
  const manifestOk = ownedDir(pluginDir, path.join(".codex-plugin", "plugin.json"));
  if (!manifestOk) return { ok: false, detail: pluginDir, reason: "安装后清单校验失败" };

  const bin = findCodexBin(args.opts["codex-bin"]);
  if (!bin) {
    return {
      ok: false,
      detail: pluginDir,
      reason: "找不到 codex 可执行文件；目录已就绪，可手动执行 codex plugin marketplace add " + root,
    };
  }

  let r = runCodex(bin, ["plugin", "marketplace", "list"]);
  if (!r.ok) return { ok: false, detail: bin, reason: "codex plugin marketplace list 失败：" + (r.err || r.out || r.error) };
  const current = parseMarketplaces(r.out).get(MARKETPLACE);
  const sameRoot = current && path.resolve(current) === path.resolve(root);
  if (current && !sameRoot) runCodex(bin, ["plugin", "marketplace", "remove", MARKETPLACE]);
  if (!sameRoot) {
    r = runCodex(bin, ["plugin", "marketplace", "add", root]);
    if (!r.ok) return { ok: false, detail: bin, reason: "codex plugin marketplace add 失败：" + (r.err || r.out || r.error) };
  }

  r = runCodex(bin, ["plugin", "list"]);
  if (r.ok && parsePluginStatus(r.out).installed) {
    runCodex(bin, ["plugin", "remove", NAME + "@" + MARKETPLACE]);
  }
  r = runCodex(bin, ["plugin", "add", NAME + "@" + MARKETPLACE]);
  if (!r.ok) return { ok: false, detail: bin, reason: "codex plugin add 失败：" + (r.err || r.out || r.error) };

  r = runCodex(bin, ["plugin", "list"]);
  const status = parsePluginStatus(r.out);
  return {
    ok: status.installed && status.enabled,
    detail: bin + " → " + (status.raw || "未在 plugin list 中找到"),
    reason: status.installed && status.enabled ? "" : "codex plugin list 未显示为 installed, enabled",
  };
}

function uninstallCodex() {
  const bin = findCodexBin(args.opts["codex-bin"]);
  const notes = [];
  if (bin) {
    const r1 = runCodex(bin, ["plugin", "remove", NAME + "@" + MARKETPLACE]);
    notes.push("plugin remove " + (r1.ok ? "成功" : "跳过：" + (r1.err || r1.out || r1.error).slice(0, 120)));
    const r2 = runCodex(bin, ["plugin", "marketplace", "remove", MARKETPLACE]);
    notes.push("marketplace remove " + (r2.ok ? "成功" : "跳过：" + (r2.err || r2.out || r2.error).slice(0, 120)));
  } else {
    notes.push("找不到 codex 可执行文件，仅删除本地目录");
  }
  const root = codexMarketplaceRoot();
  if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  return { ok: true, detail: notes.join("；") };
}

// ---------- 主流程 ----------

const table = {
  minimax: args.uninstall ? uninstallMinimax : installMinimax,
  codex: args.uninstall ? uninstallCodex : installCodex,
  antigravity: args.uninstall ? uninstallAntigravity : installAntigravity,
};

const results = [];
for (const t of targets) {
  const fn = table[t];
  if (!fn) {
    results.push({ target: t, ok: false, reason: "未知目标" });
    continue;
  }
  try {
    results.push({ target: t, ...fn() });
  } catch (e) {
    results.push({ target: t, ok: false, reason: e && e.message ? e.message : String(e) });
  }
}

let failed = 0;
for (const r of results) {
  const mark = r.skipped ? "跳过" : r.ok ? "成功" : "失败";
  if (!r.ok && !r.skipped) failed += 1;
  console.log("[" + mark + "] " + r.target + (r.detail ? "：" + r.detail : "") + (r.reason ? "（" + r.reason + "）" : ""));
}

console.log("");
if (args.uninstall) {
  console.log("已执行卸载。新会话生效；已打开的会话可能仍缓存着旧插件。");
} else {
  console.log("验证方式：");
  console.log("  MiniMax Code：插件页出现 Agent Chat Bridge；新会话里可调用 chat_list_sessions 等工具。");
  console.log("  Codex：codex plugin list 中 " + NAME + "@" + MARKETPLACE + " 显示 installed, enabled。");
  console.log("  Antigravity：Customizations > Installed 中出现 Agent Chat Bridge。");
  console.log("提示：三个平台都需要新开一个会话才会加载新插件。");
}
process.exit(failed ? 1 : 0);
