import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { RECORD_POST_SQL, DOWNVOTED_LINE_IDS_SQL } from "./analytics";

/**
 * These run the project's real SQL against the real schema.sql in an in-memory
 * SQLite. The unit tests elsewhere use a mocked D1, which cannot catch a
 * statement that is well-formed JavaScript but invalid SQL against our schema —
 * exactly how `ON CONFLICT(uri)` shipped while the partial unique index made it
 * unresolvable.
 */
function db() {
  const d = new DatabaseSync(":memory:");
  d.exec(readFileSync("schema.sql", "utf8"));
  return d;
}

const row = (uri: string | null, text: string) => [
  uri, null, "reply", text, null, null, null,
  null, null, null, null,
  null, null, null, uri ? 0 : 1, 1_700_000_000,
];

describe("RECORD_POST_SQL against the real schema", () => {
  it("inserts a post", () => {
    const d = db();
    d.prepare(RECORD_POST_SQL).run(...row("at://a", "one"));
    expect(d.prepare("SELECT COUNT(*) AS n FROM posts").get()).toEqual({ n: 1 });
  });

  it("ignores a repeat of the same uri", () => {
    const d = db();
    d.prepare(RECORD_POST_SQL).run(...row("at://a", "one"));
    d.prepare(RECORD_POST_SQL).run(...row("at://a", "duplicate"));
    const rows = d.prepare("SELECT text FROM posts").all();
    expect(rows).toEqual([{ text: "one" }]);
  });

  it("records every dry-run post, which all have a NULL uri", () => {
    const d = db();
    d.prepare(RECORD_POST_SQL).run(...row(null, "dry 1"));
    d.prepare(RECORD_POST_SQL).run(...row(null, "dry 2"));
    expect(d.prepare("SELECT COUNT(*) AS n FROM posts").get()).toEqual({ n: 2 });
  });
});

describe("DOWNVOTED_LINE_IDS_SQL against the real schema", () => {
  it("selects only downvoted lines", () => {
    const d = db();
    const ins = d.prepare(
      `INSERT INTO posts (uri, kind, text, line_id, dry_run, created_at, vote)
       VALUES (?, 'reply', 'x', ?, 0, 1, ?)`,
    );
    ins.run("at://1", "line-up", 1);
    ins.run("at://2", "line-down", -1);
    ins.run("at://3", "line-none", 0);
    expect(d.prepare(DOWNVOTED_LINE_IDS_SQL).all()).toEqual([{ line_id: "line-down" }]);
  });
});
