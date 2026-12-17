// node:sqlite 只读封装：优先直接只读打开；失败时复制快照到临时目录再只读打开，绝不写入原库。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let modPromise = null;
function loadSqlite() {
  if (!modPromise) modPromise = import("node:sqlite");
  return modPromise;
}

export async function openReadOnly(dbPath) {
  if (!fs.existsSync(dbPath)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await loadSqlite());
  } catch (err) {
    throw new Error("当前 Node 不支持 node:sqlite（需要 Node 22.5+）：" + err.message);
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    return { db, close: () => { try { db.close(); } catch {} } };
  } catch (err) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-bridge-"));
    try {
      for (const suffix of ["", "-wal", "-shm"]) {
        const src = dbPath + suffix;
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, "snapshot" + suffix));
      }
      const db = new DatabaseSync(path.join(dir, "snapshot"), { readOnly: true });
      return {
        db,
        close: () => {
          try { db.close(); } catch {}
          fs.rmSync(dir, { recursive: true, force: true });
        },
      };
    } catch (err2) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error("无法只读打开 " + dbPath + "：" + err.message + "；快照回退也失败：" + err2.message);
    }
  }
}

// 逐行遍历；回调返回 false 时提前结束。
export function eachRow(stmt, params, fn) {
  if (typeof stmt.iterate === "function") {
    for (const row of stmt.iterate(...params)) {
      if (fn(row) === false) break;
    }
  } else {
    for (const row of stmt.all(...params)) {
      if (fn(row) === false) break;
    }
  }
}

export function asText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) return Buffer.from(v).toString("utf8");
  return String(v);
}
