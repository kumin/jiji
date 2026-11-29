import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  blockedMessage,
  loopMessage,
  normalizeLink,
  searchBlocksPath,
} from "@/lib/issue-links";

describe("normalizeLink", () => {
  it("keeps BLOCKS and RELATES_TO in the order given", () => {
    assert.deepEqual(normalizeLink("a", "BLOCKS", "b"), {
      type: "BLOCKS",
      sourceId: "a",
      targetId: "b",
    });
    assert.deepEqual(normalizeLink("a", "RELATES_TO", "b"), {
      type: "RELATES_TO",
      sourceId: "a",
      targetId: "b",
    });
  });

  it("stores BLOCKED_BY as BLOCKS from the other issue", () => {
    assert.deepEqual(normalizeLink("a", "BLOCKED_BY", "b"), {
      type: "BLOCKS",
      sourceId: "b",
      targetId: "a",
    });
  });
});

describe("searchBlocksPath", () => {
  /** A loader over a fixed edge list that records which issues it was asked about. */
  function loader(pairs: Array<[string, string]>) {
    const asked: string[][] = [];
    const load = async (sources: string[]) => {
      asked.push([...sources].sort());
      return pairs
        .filter(([from]) => sources.includes(from))
        .map(([sourceId, targetId]) => ({ sourceId, targetId }));
    };
    return { load, asked };
  }

  it("finds a chain, loading one level at a time", async () => {
    const { load, asked } = loader([
      ["a", "b"],
      ["b", "c"],
      ["x", "y"],
    ]);
    assert.deepEqual(await searchBlocksPath(load, "a", "c"), ["a", "b", "c"]);
    assert.deepEqual(asked, [["a"], ["b"]], "never loads unrelated issues like x");
  });

  it("returns null when the target is unreachable, and stops on loops", async () => {
    const { load } = loader([
      ["a", "b"],
      ["b", "a"],
      ["c", "a"],
    ]);
    assert.equal(await searchBlocksPath(load, "a", "c"), null);
  });

  it("finds a direct edge", async () => {
    const { load } = loader([["a", "b"]]);
    assert.deepEqual(await searchBlocksPath(load, "a", "b"), ["a", "b"]);
  });
});

describe("loopMessage", () => {
  it("describes a direct loop", () => {
    assert.equal(
      loopMessage(["JIJI-7", "JIJI-5"]),
      "That would make a loop: JIJI-7 already blocks JIJI-5",
    );
  });

  it("describes each step of a longer loop", () => {
    assert.equal(
      loopMessage(["JIJI-2", "JIJI-3", "JIJI-1"]),
      "That would make a loop: JIJI-2 already blocks JIJI-3, JIJI-3 already blocks JIJI-1",
    );
  });
});

describe("blockedMessage", () => {
  it("names one blocker with its status", () => {
    assert.equal(
      blockedMessage("JIJI-5", [{ key: "JIJI-3", status: "IN_PROGRESS" }]),
      "JIJI-5 is blocked by JIJI-3 (In Progress)",
    );
  });

  it("joins two blockers with 'and'", () => {
    assert.equal(
      blockedMessage("JIJI-5", [
        { key: "JIJI-3", status: "IN_PROGRESS" },
        { key: "JIJI-4", status: "TODO" },
      ]),
      "JIJI-5 is blocked by JIJI-3 (In Progress) and JIJI-4 (To Do)",
    );
  });

  it("lists three or more with commas and a final 'and'", () => {
    assert.equal(
      blockedMessage("JIJI-9", [
        { key: "A", status: "TODO" },
        { key: "B", status: "TODO" },
        { key: "C", status: "IN_REVIEW" },
      ]),
      "JIJI-9 is blocked by A (To Do), B (To Do) and C (In Review)",
    );
  });
});
