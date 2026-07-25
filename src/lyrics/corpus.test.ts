import { describe, it, expect } from "vitest";
import { lineId } from "./corpus";

describe("lineId", () => {
  /**
   * GOLDEN VALUE — do not "update to match" a new output.
   *
   * Line ids are persisted: they key the Vectorize index, `posts.line_id` (which
   * is what makes a 👎 retire a line), and the `recent:<id>` KV flags. If this
   * assertion fails, the id derivation changed and every one of those references
   * is orphaned. Fix the code, not the expectation.
   */
  it("is pinned to a stable hash", () => {
    expect(lineId("Example Band", "Sample Song", "a synthetic line")).toBe("d2b8b02b-29");
  });

  it("is deterministic for the same inputs", () => {
    expect(lineId("Band", "Song", "a synthetic line")).toBe(
      lineId("Band", "Song", "a synthetic line"),
    );
  });

  it("is case-insensitive", () => {
    expect(lineId("BAND", "SONG", "LINE")).toBe(lineId("band", "song", "line"));
  });

  it("differs for different lines", () => {
    expect(lineId("Band", "Song", "line one")).not.toBe(lineId("Band", "Song", "line two"));
  });

  it("does not collide when a separator-spanning shift would ambiguate", () => {
    // A space separator would make these identical; the NUL separator keeps them apart.
    expect(lineId("A B", "C", "x")).not.toBe(lineId("A", "B C", "x"));
  });
});
