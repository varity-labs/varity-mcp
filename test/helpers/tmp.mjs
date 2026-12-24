// The one temporary-directory helper for this test suite (varity-engineering#402: tests left
// directories in /tmp). Each node:test file runs in its own process, so every directory made here
// is removed when that file's process exits, whether its tests passed or failed.
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made = new Set();

// A fixture may leave a directory without write or search permission; restore it so removal can descend.
function grant(dir) {
  try { chmodSync(dir, 0o700); } catch { return; }
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) if (entry.isDirectory()) grant(join(dir, entry.name));
}

process.on("exit", () => {
  for (const dir of made) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {
      grant(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Make a fresh directory `<parent>/<prefix>XXXXXX` that is removed when this test process exits. */
export function tempDir(prefix, parent = tmpdir()) {
  const dir = mkdtempSync(join(parent, prefix));
  made.add(dir);
  return dir;
}
