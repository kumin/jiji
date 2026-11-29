# Issue links: blocks and relates to

Ticket: none (feature request in chat, 2026-11-28)
Status: Approved

## Problem
Issues in Jiji stand alone. People can't record that one issue has to finish before another, or that two issues are about the same thing. As a result, work gets marked Done while what it depends on is still open, and related issues are hard to find from each other. Members need to link issues, see those links on every issue, and the app should stop a blocked issue from being finished too early.

## Scope
- **In:**
  - Two link types:
    - **blocks**: directional. "JIJI-1 blocks JIJI-2" is shown on JIJI-2 as "is blocked by JIJI-1".
    - **relates to**: symmetric.
  - Adding and removing links from the issue page and the popup.
  - A "Blocked" badge on the board and in the list.
  - **The blocking rule:** an issue can't move to DONE while any issue that blocks it isn't DONE. This applies to the status dropdown, board drag, the edit form, the REST API and MCP.
  - MCP tools to link and unlink issues, and links in `get_issue`.
- **Out (not doing now):**
  - Other link types: duplicates, clones, parent/child (sub-tasks).
  - Cascading status changes, such as auto-unblocking or reopening.
  - Link history in an activity log.
  - Filtering the list by "blocked".
  - Links to external URLs.

## Design
### Components touched
- **`prisma/schema.prisma`** plus a migration: the `IssueLinkType` enum and the `IssueLink` model.
- **`src/lib/issue-links.ts`** (new): `addLink(actor, issueId, input)`, `removeLink(actor, issueId, linkId)`, and `openBlockers(issueId)`.
  - They return the same `ActionResult` shape as `issue-actions.ts`, so REST and MCP share one path.
  - Cycle detection uses a breadth-first search over BLOCKS links.
- **`src/lib/issue-actions.ts`:**
  - `transitionIssue` and `updateIssue` refuse a move to DONE while `openBlockers` is non-empty.
  - The 409 body says which issues block it.
- **`src/lib/issue-service.ts` and `src/lib/types.ts`:** `IssueDTO` gains `links` (on the detail and popup) and `blocked: boolean` (list and board).
- **Routes:** `src/app/api/issues/[id]/links/route.ts` (`POST`) and `src/app/api/issues/[id]/links/[linkId]/route.ts` (`DELETE`).
- **UI:**
  - A **Links** section in `IssueDetail` (page and popup), from a new `IssueLinks` client component:
    - Groups: "Blocks", "Is blocked by" and "Relates to".
    - Each row shows the key, title and status badge, links to that issue, and has a remove (×) button for editors.
    - An add form has a type select and an issue key or id input.
  - A "Blocked" badge in `Board` cards and `IssueTable` rows.
  - `StatusSelect` and the board already show the API's error message, so a refused move to DONE explains itself.
- **`src/lib/mcp/server.ts`:**
  - New `link_issues` and `unlink_issues` tools.
  - `get_issue` includes `links`, and `search_issues` summaries include `blocked`.
- **`README.md`:** links, the blocking rule, the new endpoints and tools.

### API / interface
Issues are referred to by key (`JIJI-12`) or id, as in MCP.

```json
// POST /api/issues/{id}/links     (id = the issue you're on)
{ "type": "BLOCKS", "issue": "JIJI-7" }          // this issue blocks JIJI-7
{ "type": "BLOCKED_BY", "issue": "JIJI-3" }      // JIJI-3 blocks this issue
{ "type": "RELATES_TO", "issue": "JIJI-9" }
// 201
{ "link": { "id": "l1", "type": "BLOCKS", "source": { "id": "...", "key": "JIJI-5", ... },
            "target": { "id": "...", "key": "JIJI-7", "title": "...", "status": "TODO" } } }

// DELETE /api/issues/{id}/links/{linkId} → 204
// The link must involve issue {id}; otherwise 404.
```

**Errors.** Permission is checked first, as in the other issue routes.
- **401:** no session.
- **403** `{error:"Forbidden", reason:"Viewers can't edit issues"}`.
- **400** `fields.type`: the type isn't one of `BLOCKS`, `BLOCKED_BY` or `RELATES_TO`.
- **400** `fields.issue`:
  - empty: "Issue is required";
  - unknown: "Issue JIJI-99 not found";
  - the issue itself: "An issue can't link to itself".
- **404:** the issue in the path doesn't exist.
- **409** `{error:"Those issues are already linked"}`: the same pair already has that type. For RELATES_TO either direction counts.
- **409** `{error:"That would make a loop: JIJI-7 already blocks JIJI-5", path:["JIJI-7","JIJI-5"]}`: the new BLOCKS link would create a cycle, including a direct reverse link.

**The blocking rule.** The rule doesn't change which status steps are allowed; it only adds this one check.
- **What's refused:** moving an issue to DONE through `POST /transition`, `PATCH` (status field), board drag or MCP `transition_issue`, while any issue blocking it isn't DONE.
- **The response:** **409** `{ "error": "JIJI-5 is blocked by JIJI-3 (In Progress) and JIJI-4 (To Do)", "blockedBy": ["JIJI-3","JIJI-4"] }`.
- **What's still allowed:** every other move, such as starting work on a blocked issue. Reopening a blocker never changes the issues it blocks.

**Issue JSON.**
- `GET /api/issues/{id}`, the issue page and the popup add `links: { blocks: [...], blockedBy: [...], relatesTo: [...] }`. Each entry is `{ linkId, id, key, title, status }`.
- Every issue (list, board, detail) adds `blocked: boolean`, which means at least one issue blocking it isn't DONE.

**MCP.**
- `link_issues { issue, type: "BLOCKS"|"BLOCKED_BY"|"RELATES_TO", target }`.
- `unlink_issues { issue, target }` removes every link between the two issues.
- Errors come back as error results with the same messages as REST.
- Viewers get "Forbidden: Viewers can't edit issues".

### Data
```prisma
enum IssueLinkType {
  BLOCKS
  RELATES_TO
}

model IssueLink {
  id          String        @id @default(cuid())
  type        IssueLinkType
  sourceId    String        // for BLOCKS: the blocker
  source      Issue         @relation("LinkSource", fields: [sourceId], references: [id], onDelete: Cascade)
  targetId    String        // for BLOCKS: the blocked issue
  target      Issue         @relation("LinkTarget", fields: [targetId], references: [id], onDelete: Cascade)
  createdById String?
  createdBy   User?         @relation(fields: [createdById], references: [id], onDelete: SetNull)
  createdAt   DateTime      @default(now())

  @@unique([sourceId, targetId, type])
  @@index([targetId])
}
```
- `BLOCKED_BY` is only an input shape: it's stored as BLOCKS with source and target swapped.
- RELATES_TO is stored once, in the direction it was created. Reads and the duplicate check look at both directions.
- The migration only adds things. Deleting an issue deletes its links.

### Flow
1. A Member opens JIJI-5, picks "Is blocked by", types `JIJI-3` and clicks Add.
2. The route checks the session and `issue:edit`, then validates the input and resolves both issues.
3. It rejects self-links, duplicates and cycles, then creates the link.
4. The page refreshes. JIJI-5 shows "Is blocked by JIJI-3 (In Progress)" and a "Blocked" badge on the board. JIJI-3 shows "Blocks JIJI-5".
5. Dragging JIJI-5 to Done returns 409, and the board shows "JIJI-5 is blocked by JIJI-3 (In Progress)".
6. Once JIJI-3 reaches DONE, `blocked` becomes false and JIJI-5 can be finished.

## Acceptance criteria
1. Given the migration runs, the `IssueLink` table and enum exist, and no existing data changes.
2. **Creating each type:** given a Member on JIJI-A:
   - `POST {type:"BLOCKS", issue:B}` returns 201. A's `links.blocks` contains B, and B's `links.blockedBy` contains A.
   - `BLOCKED_BY` stores the reverse.
   - `RELATES_TO` shows in `relatesTo` on both issues.
   - Keys and ids both work.
3. **Invalid input:** each of these returns 400 on the field named, and nothing is created:
   - a link to the issue itself;
   - an unknown target;
   - a missing target;
   - a type outside the three allowed.
   An unknown issue in the path returns 404.
4. **Duplicates and loops:** given A blocks B:
   - another `A BLOCKS B` returns 409 "already linked";
   - `B BLOCKS A` returns 409 with the loop path;
   - with B blocks C, `C BLOCKS A` returns 409.
   - Given A relates to B, `B RELATES_TO A` returns 409.
5. **Permissions:** given a Viewer, `POST` and `DELETE` on links return 403 and nothing changes. Given no session, they return 401.
6. **Removing a link:** `DELETE /api/issues/{A}/links/{linkId}` returns 204 and the link disappears from both issues. A link id that doesn't involve the issue in the path returns 404.
7. **Can't finish a blocked issue:** given A blocks B and A isn't DONE:
   - each of these returns 409 naming A, and B's status is unchanged:
     - moving B to DONE through `/transition`;
     - moving B to DONE through `PATCH` with `status`;
     - moving B to DONE through MCP `transition_issue`.
   - Moving B to IN_PROGRESS or IN_REVIEW succeeds.
   - After A reaches DONE, B can move to DONE.
8. **The `blocked` flag:** `blocked` is true on B (in list, detail and board data) while A isn't DONE, and false otherwise. It's false for an issue whose blockers are all DONE.
9. **Deleting an issue** deletes its links, and the other issue no longer lists it.
10. **The Links section:**
    - The issue page and the popup show "Blocks", "Is blocked by" and "Relates to" with each issue's key, title and status.
    - A Member can add and remove links there; a Viewer sees no add form or remove buttons.
    - The board card and list row of a blocked issue show "Blocked".
11. **MCP:**
    - `link_issues` and `unlink_issues` work by key for a Member, and give error results with the REST messages for bad input.
    - A Viewer gets "Forbidden: Viewers can't edit issues".
    - `get_issue` includes `links`, and `search_issues` summaries include `blocked`.
    - `tools/list` lists eleven tools.
12. `npm run check` passes with no signed-in tests skipped, and `npm run build` passes.

## Risks and open questions
- **Risk: the `blocked` flag costs a query.** Computing it for every issue in the list or board could add one query per issue.
  - Mitigation: include `incomingLinks: { where: { type: BLOCKS, source: { status: { not: DONE } } }, select: { id } }` in `ISSUE_INCLUDE`, which Prisma resolves in one batched query.
- **Risk: two people link at the same time.** Two concurrent BLOCKS creates could form a cycle between the check and the insert.
  - Mitigation: create inside a Serializable transaction, reusing `isWriteConflict` to return 409 "try again".
- **Risk: issues that were already Done.** An issue that's DONE and later becomes blocked (a new link, or its blocker reopened) stays DONE.
  - The rule only stops new moves to DONE. This is an assumption; tell me if you want something different.
- **Decided with you:**
  - Two types: blocks and relates to.
  - Blocking only stops finishing.
  - PR #3 merged first, so MCP gets link tools.
- **Assumption: who can link.** Linking is `issue:edit`: Members and Admins, any issue, any dashboard. Linking across dashboards is allowed.
- **Assumption: removing links in MCP.** `unlink_issues` removes every link between the two issues, rather than asking for a link id, which is easier for Claude.
