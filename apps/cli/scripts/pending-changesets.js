import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function markdownFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith(".md") && file !== "README.md");
}

function readPreState(changesetDir) {
  const path = join(changesetDir, "pre.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function hasPendingChangesets(rootDir) {
  const changesetDir = join(rootDir, ".changeset");
  const pre = readPreState(changesetDir);

  // In exit mode the prerelease changesets become the stable release, and the
  // CLI still has a version run to finish even when the pre directory is empty.
  if (pre?.mode === "exit") return true;

  // Changesets v2 left applied files in the root and recorded their ids here.
  // v3 moves consumed prerelease files into .changeset/pre/ instead; those are
  // not pending while mode remains "pre".
  const applied = new Set(
    pre?.mode === "pre" && Array.isArray(pre.changesets) ? pre.changesets : [],
  );
  if (markdownFiles(changesetDir).some((file) => !applied.has(file.slice(0, -3)))) {
    return true;
  }

  // A pre directory without active pre mode contains unconsumed stable notes
  // (or an interrupted/corrupt release state) and must never be invisible.
  return pre?.mode !== "pre" && markdownFiles(join(changesetDir, "pre")).length > 0;
}

const invokedAs = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (invokedAs === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href) {
  console.log(hasPendingChangesets(process.cwd()) ? "true" : "false");
}
