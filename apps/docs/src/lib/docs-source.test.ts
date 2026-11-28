import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "../../../..");
const usersDir = join(repoRoot, "docs/users");

describe("documentation source of truth", () => {
  test("every user guide markdown file is in the public navigation", () => {
    const files = readdirSync(usersDir)
      .filter((file) => file.endsWith(".md"))
      .map((file) => file.replace(/\.md$/, ""));
    const meta = JSON.parse(readFileSync(join(usersDir, "meta.json"), "utf8")) as {
      pages: string[];
    };

    expect(meta.pages).toHaveLength(files.length);
    for (const file of files) expect(meta.pages).toContain(file);
  });

  test("the docs app does not duplicate markdown content", () => {
    const entries = readdirSync(join(repoRoot, "apps/docs/src"), { recursive: true }) as string[];
    expect(entries.filter((entry) => /\.mdx?$/.test(entry))).toEqual([]);
  });
});
