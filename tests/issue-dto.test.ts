import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type IssueWithRelations, toIssueDTO } from "@/lib/issue-service";

function rawIssue(incomingLinks: Array<{ id: string }>): IssueWithRelations {
  const now = new Date("2026-11-29T00:00:00.000Z");
  return {
    id: "i1",
    number: 5,
    title: "Ship it",
    description: null,
    status: "TODO",
    priority: "MEDIUM",
    dueDate: null,
    assigneeId: null,
    reporterId: null,
    dashboardId: "d1",
    createdAt: now,
    updatedAt: now,
    assignee: null,
    reporter: null,
    dashboard: { id: "d1", name: "Web" },
    incomingLinks,
  };
}

describe("toIssueDTO blocked flag", () => {
  it("is false with no open blockers", () => {
    assert.equal(toIssueDTO(rawIssue([])).blocked, false);
  });

  it("is true with an open blocker", () => {
    assert.equal(toIssueDTO(rawIssue([{ id: "l1" }])).blocked, true);
  });
});
