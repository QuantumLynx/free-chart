// Everything you save (layouts, watchlists, drawings, alerts, paper account) lives in ./data as
// plain JSON files you own. Writes go to a temp file first so a crash can't corrupt them.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.QT_DATA_DIR || path.join(root, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

function storePath(name) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(String(name || ""))) {
    throw new Error(`Invalid store name "${name}"`);
  }
  const file = path.resolve(DATA_DIR, `${name}.json`);
  if (!file.startsWith(path.resolve(DATA_DIR) + path.sep)) {
    throw new Error(`Invalid store path "${name}"`);
  }
  return file;
}

export function read(name, fallback) {
  try {
    return JSON.parse(
      fs.readFileSync(storePath(name), "utf8"),
    );
  } catch {
    return fallback;
  }
}

export function write(name, value) {
  const file = storePath(name);
  const tmp = `${file}.${process.pid}.tmp`;
  const text = JSON.stringify(value, null, 2);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows refuses to rename over a file that antivirus or the indexer has open.
    // Fall back to writing in place rather than losing the save.
    if (!["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.rmSync(tmp, { force: true });
  }
}
