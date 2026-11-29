# Plan: Issue links (blocks and relates to)

Spec: docs/specs/2026-11-29-issue-links.md
Branch: feat/issue-links (from `main` at `7f7c37d`, after PR #3)
Commands:
- **Test:** `npm test`, with `AUTH_DEV_LOGIN=true npm run dev` running in the background (it listens on 127.0.0.1) so the signed-in API tests don't skip.
- **Full check:** `npm run check`.
- **Build:** `npm run build`. Stop the dev server first, then `rm -rf .next` and restart it.

Notes for whoever runs this plan:
- **Prisma:** after `prisma migrate dev`, run `npx prisma generate` and restart the dev server.
- **`next typegen`/`next build`:** never run them while the dev server is up.
- **No Prettier.** Keep lines to about 100 characters.
- **Where the new API tests go:** in `tests/api.test.ts`, before the final "Registered last" `after` hook. The file reuses `createClient`, `signInAs`, `canAuth`, `testDashboardId`, `created`, `createToken` and `mcp`.
- **Link endpoints:** the `{id}` in the path is the issue's id, like the other issue routes. The `issue` field in the body accepts a key (`JIJI-7`) or an id, resolved with `parseIssueRef` from `src/lib/issue.ts`.
- **Errors:** shared actions return `ActionResult` (`src/lib/issue-actions.ts`). REST turns a failure into a response with `errorResponse`, and MCP turns it into a message with `formatActionError`.

## Task 0: Baseline
- [x] Create the branch: `git checkout -b feat/issue-links`.
- [x] Commit the approved spec and this plan (`docs: spec and plan for issue links`).
- [x] Start the dev server and run `npm run check`. Expect 205 passing and 0 skipped.
- Result: 205 pass, 0 fail, 0 skipped.

## Task 1: Add the IssueLink model
- Files:
  - `prisma/schema.prisma`
  - a new migration, `issue_links`
- Test first: none. This is schema only, and the existing suite is the guard.
- Change:
  - Add `enum IssueLinkType { BLOCKS RELATES_TO }` and `model IssueLink` exactly as in the spec.
  - On `Issue`, add the back-relations `outgoingLinks IssueLink[] @relation("LinkSource")` and `incomingLinks IssueLink[] @relation("LinkTarget")`.
  - On `User`, add `createdLinks IssueLink[]`.
  - Run `npx prisma migrate dev --name issue_links`, then `npx prisma generate`, then restart the dev server.
- Verify:
  - The migration SQL only creates the enum, the table, its unique key, its index and its foreign keys (`ON DELETE CASCADE` for source and target, `SET NULL` for the creator).
  - `npm run check` is green.
- Covers: AC 1
- [x] Done

## Task 2: Validate link input
- Files: `src/lib/validation.ts`, `tests/validation.test.ts`
- Test first, `issueLinkCreateSchema`:
  - `{type:"BLOCKS", issue:" JIJI-7 "}` gives `issue:"JIJI-7"`.
  - Each of `BLOCKS`, `BLOCKED_BY` and `RELATES_TO` passes.
  - `"DUPLICATES"`, `null` and a missing type fail on `type` with "Type must be BLOCKS, BLOCKED_BY or RELATES_TO".
  - `""`, `"  "` and a missing issue fail on `issue` with "Issue is required".
- Change: `issueLinkCreateSchema = z.object({ type: z.enum(["BLOCKS","BLOCKED_BY","RELATES_TO"], "<message>"), issue: z.string("Issue is required").trim().min(1, "Issue is required") })`.
- Verify: `npm test`.
- Covers: AC 3 (type and missing target)
- [x] Done

## Task 3: Pure link helpers
- Files: `src/lib/issue-links.ts` (new), `tests/issue-links.test.ts` (new)
- Test first, all pure functions:
  - **`normalizeLink(thisId, type, otherId)`:**
    - `BLOCKS` gives `{type:"BLOCKS", sourceId:this, targetId:other}`.
    - `BLOCKED_BY` gives `{type:"BLOCKS", sourceId:other, targetId:this}`.
    - `RELATES_TO` gives `{type:"RELATES_TO", sourceId:this, targetId:other}`.
  - **`findBlocksPath(edges, from, to)`:** `edges` is a `Map<string, string[]>` from a blocker to the issues it blocks. It returns the list of ids from `from` to `to`, or null.
    - A direct edge returns `[from, to]`.
    - A chain of three returns the three ids in order.
    - There's no path when the edges only point the other way.
    - A graph that already has a cycle doesn't loop forever.
  - **`loopMessage(keys)`:**
    - `["JIJI-7","JIJI-5"]` gives "That would make a loop: JIJI-7 already blocks JIJI-5".
    - `["JIJI-2","JIJI-3","JIJI-1"]` gives "That would make a loop: JIJI-2 already blocks JIJI-3, JIJI-3 already blocks JIJI-1".
  - **`blockedMessage(key, blockers)`:** `blockers` is a list of `{key, status}`.
    - One blocker gives "JIJI-5 is blocked by JIJI-3 (In Progress)".
    - Two give "… by JIJI-3 (In Progress) and JIJI-4 (To Do)".
    - Three give "… by A (To Do), B (To Do) and C (In Review)".
    - Status labels come from `STATUS_META`.
- Change: implement the four functions. `findBlocksPath` is a breadth-first search with a visited set and parent pointers.
- Verify: `npm test`.
- Covers: AC 4 (loop logic and messages), AC 7 (message)
- [x] Done

## Task 4: Create links (`POST /api/issues/{id}/links`)
- Files:
  - `src/lib/issue-links.ts`
  - `src/lib/types.ts` (`IssueLinkDTO`)
  - `src/app/api/issues/[id]/links/route.ts` (new)
  - `tests/api.test.ts`
- Test first, in `describe("issue links: create")`. Use a Member, a second Member and a Viewer; issues A, B and C are created in `testDashboardId`.
  - **Creating each type:** `BLOCKS` by key and by id gives 201 with `link.type:"BLOCKS"`, `source.key` A and `target.key` B. `BLOCKED_BY` stores the reverse (`source` is the other issue). `RELATES_TO` gives 201.
  - **400 errors**, and nothing is created (checked by counting rows through Prisma):
    - self: `fields.issue` "An issue can't link to itself";
    - unknown: `fields.issue` "Issue JIJI-999999 not found";
    - missing issue;
    - bad type.
  - **404:** an unknown path id.
  - **409 duplicates and loops:**
    - a repeat `A BLOCKS B` gives "Those issues are already linked";
    - `B BLOCKS A` gives "That would make a loop: JIJI-B already blocks JIJI-A" with `path`;
    - with B blocks C, `C BLOCKS A` gives a 409 loop;
    - `B RELATES_TO A` after `A RELATES_TO B` gives "already linked".
  - **Permissions:** a Viewer gets 403 "Viewers can't edit issues". Anonymous gets 401.
- Change:
  - Add `IssueLinkDTO = { id, type: "BLOCKS"|"RELATES_TO", source: LinkedIssueDTO, target: LinkedIssueDTO }`, where `LinkedIssueDTO = { id, key, title, status }`.
  - Add `addLink(actor, issueId, input): Promise<ActionResult<IssueLinkDTO>>`. Check in this order:
    1. `denyReason(actor, "issue:edit")` gives 403.
    2. `issueLinkCreateSchema` gives 400.
    3. Load the path issue; missing gives 404 "Issue not found".
    4. Resolve `input.issue` with `parseIssueRef`; missing gives 400 `fields.issue`.
    5. The same id gives 400 `fields.issue`.
    6. Run `normalizeLink`.
    7. In `prisma.$transaction(..., { isolationLevel: Serializable })`:
       - Check for a duplicate. For BLOCKS, look for a row with the same `type`, `sourceId` and `targetId`. For RELATES_TO, look in either direction.
       - For BLOCKS, load every BLOCKS edge (`select sourceId,targetId`), build the map, and call `findBlocksPath(edges, targetId, sourceId)`. A path gives a 409 with `loopMessage` and `path` as keys.
       - Create the link with `createdById: actor.id`.
    8. `isWriteConflict` gives 409 "Links were changed at the same time. Try again."
  - Add the route `POST`: `currentUser()` returns 401 when null, then `addLink`, then `errorResponse` or 201 `{ link }`.
  - Add `ActionErrorBody.path?: string[]` in `issue-actions.ts`.
- Verify: `npm test`, then `npm run check`.
- Covers: AC 2 (create), 3, 4, 5 (create)
- [x] Done

## Task 5: Remove links (`DELETE /api/issues/{id}/links/{linkId}`)
- Files:
  - `src/lib/issue-links.ts`
  - `src/app/api/issues/[id]/links/[linkId]/route.ts` (new)
  - `tests/api.test.ts`
- Test first, in `describe("issue links: remove")`:
  - A Member deletes A's link from A and gets 204, and the row is gone.
  - The same link deleted through B's path (the other end) also works.
  - A link id that doesn't involve the path issue gives 404 "Link not found", and the row stays.
  - An unknown link id gives 404.
  - A Viewer gets 403. Anonymous gets 401.
- Change:
  - Add `removeLink(actor, issueId, linkId)`:
    1. `issue:edit` gives 403.
    2. `deleteMany({ where: { id: linkId, OR: [{ sourceId: issueId }, { targetId: issueId }] } })`.
    3. A count of 0 gives 404.
  - The route mirrors the issue `DELETE` route.
- Verify: `npm test`.
- Covers: AC 5 (remove), 6
- [x] Done

## Task 6: Show links and the `blocked` flag on issues
- Files:
  - `src/lib/issue-service.ts`, `src/lib/types.ts`
  - `src/lib/queries.ts`
  - `src/app/api/issues/[id]/route.ts`
  - `tests/user-dto.test.ts` or a new `tests/issue-dto.test.ts`
  - `tests/api.test.ts`
- Test first:
  - **Unit:** `toIssueDTO` on a raw issue with `incomingLinks: []` gives `blocked:false`, and with one entry gives `blocked:true`.
  - **API**, in `describe("issue links: reading")`:
    - **Detail:** after `A BLOCKS B` and `A RELATES_TO C`:
      - `GET /api/issues/{A}` has `links.blocks` [B] and `links.relatesTo` [C];
      - B has `links.blockedBy` [A];
      - C has `links.relatesTo` [A].
      - Each entry has exactly `linkId, id, key, title, status`.
    - **`blocked` flag:**
      - B has `blocked:true` in `GET /api/issues/{B}` and in the `GET /api/issues?dashboardId=…` list;
      - after A moves to DONE (via transitions as a Member), B has `blocked:false`;
      - an issue whose only blocker is DONE has `blocked:false`.
    - **Delete cascade:** deleting C through the API removes it from A's `relatesTo`.
- Change:
  - **`ISSUE_INCLUDE`:** add `incomingLinks: { where: { type: "BLOCKS", source: { status: { not: "DONE" } } }, select: { id: true } }`.
  - **`toIssueDTO`:** set `blocked: issue.incomingLinks.length > 0`.
  - **`IssueDTO`:** add `blocked: boolean`.
  - **New `getIssueLinks(issueId): Promise<IssueLinksDTO>`** in `issue-links.ts`:
    - It reads outgoing and incoming links with `select: { id, type, source: {id,number,title,status}, target: {...} }`.
    - It groups them into `{ blocks, blockedBy, relatesTo }`, sorted by key number.
    - `IssueLinksDTO` and `LinkedIssueEntry` are `{ linkId, id, key, title, status }`.
  - **`IssueWithLinksDTO = IssueDTO & { links: IssueLinksDTO }`.**
  - **`getIssue(id)`** in `queries.ts` returns `IssueWithLinksDTO | null`.
  - **`GET /api/issues/{id}`** returns it.
  - **Type fixes:** any component that builds `IssueDTO` by hand (check with `tsc`) gets `blocked`.
- Verify: `npm test`, then `npm run check`.
- Covers: AC 2 (reading), 8, 9
- [x] Done

## Task 7: Enforce the blocking rule
- Files: `src/lib/issue-actions.ts`, `src/lib/issue-links.ts`, `tests/api.test.ts`
- Test first, in `describe("issue links: blocking")`: A blocks B, both in TODO, as a Member.
  - **Moves that are refused** with a 409 body `{error: "JIJI-B is blocked by JIJI-A (In Review)", blockedBy:["JIJI-A"]}`, after which B's status is still IN_REVIEW:
    - moving B TODO → IN_PROGRESS → IN_REVIEW, then to DONE through `/transition`;
    - `PATCH {status:"DONE"}` on B.
  - **After A reaches DONE:** B → DONE gives 200.
  - **Two open blockers:** the message names both, using "and".
  - **Workflow first:** an illegal jump (TODO → DONE) on a blocked issue still gives the workflow 409 ("cannot move straight to"), because the workflow check runs first.
- Change:
  - **`openBlockers(issueId)`:** returns `{key, status}[]` of BLOCKS sources whose status isn't DONE, sorted by number.
  - **`transitionIssue`:** after the `canTransition` check, if the new status is `DONE`, run `openBlockers`. A non-empty list gives 409 `{ error: blockedMessage(issueKey(issue.number), blockers), blockedBy: keys }`.
  - **`updateIssue`:** when `changes.status === "DONE"`, load the issue's current status and number. If it isn't already DONE, run the same check before updating.
  - Add `blockedBy?: string[]` to `ActionErrorBody`.
  - **`formatActionError`:** the 409 already formats as `error`, since there's no `allowed`. Check that MCP shows the plain message.
- Verify: `npm test`, then `npm run check`.
- Covers: AC 7 (REST)
- [x] Done

## Task 8: MCP link tools
- Files: `src/lib/mcp/server.ts`, `src/lib/issue-links.ts`, `tests/api.test.ts`
- Test first, in `describe("mcp issue links")`:
  - **`tools/list`:** eleven names, now including `link_issues` and `unlink_issues`. `unlink_issues` has `destructiveHint: true`. Update the existing "exactly the nine tools" test to eleven.
  - **Member:**
    - `link_issues {issue:A.key, type:"BLOCKS", target:B.key}` returns the link.
    - `get_issue B` shows `links.blockedBy` [A].
    - `search_issues` shows B with `blocked:true`.
    - `transition_issue` B to DONE (after stepping it to IN_REVIEW) gives the error result "JIJI-B is blocked by JIJI-A (…)".
    - `unlink_issues {issue:B.key, target:A.key}` returns `{ removed: 1 }`.
    - Running `unlink_issues` again gives the error "JIJI-B and JIJI-A aren't linked".
    - Bad input (self-link, unknown target) gives the same messages as REST.
  - **Viewer:** both tools give "Forbidden: Viewers can't edit issues".
- Change:
  - **`link_issues`:** `{ issue, type: z.enum(["BLOCKS","BLOCKED_BY","RELATES_TO"]), target }`. It resolves `issue` with `withIssue`, then calls `addLink(actor, id, { type, issue: target })`.
  - **`unlink_issues`:** `{ issue, target }`. It uses `removeLinksBetween(actor, issueId, targetRef)`, which does:
    1. `issue:edit` gives 403.
    2. It resolves the target; missing gives "Issue X not found".
    3. It runs `deleteMany` on both directions and returns `{ removed: count }`.
    4. 0 gives 404 "JIJI-A and JIJI-B aren't linked".
  - **`get_issue`:** returns `{ ...toIssueDTO(issue), links: await getIssueLinks(issue.id) }`.
  - **`search_issues`:** summaries add `blocked`.
  - **Tool descriptions** explain the blocking rule.
- Verify: `npm test`, then `npm run check`.
- Covers: AC 7 (MCP), 11
- [x] Done

## Task 9: Links section on the issue page and popup
- Files:
  - `src/components/IssueLinks.tsx` (new client component)
  - `src/components/IssueDetail.tsx`
  - `src/app/issues/[id]/page.tsx`, `src/app/@modal/(.)issues/[id]/page.tsx` (they already use `getIssue`, so they get `links`)
  - `tests/api.test.ts`
- Test first, in `describe("issue links page")`, after `A BLOCKS B` and `A RELATES_TO C`:
  - **Member on B's page:** the HTML contains "Is blocked by" and A's key and title. A Member's page also has `aria-label="Link type"` and `aria-label="Remove link to JIJI-A"`.
  - **Viewer on B's page:** "Is blocked by" and A's key are present, but there's no `Link type` and no `Remove link`.
  - **A's page:** contains "Blocks" with B's key and "Relates to" with C's key.
- Change: an `IssueLinks({ issueId, links, canEdit })` section with the same card styling as Description.
  - **Groups:** three groups, each shown only when non-empty, with "No links yet." when all are empty.
  - **Rows:** `key` as a `<Link href="/issues/{id}?dashboard=…">`. The `LinkedIssueEntry` doesn't carry the dashboard, so link to `/issues/{id}` and let the page redirect. Then the title and `<StatusBadge>`, and for editors a × `button aria-label="Remove link to {key}"` that sends a DELETE and then `router.refresh()`.
  - **Add form** (editors only):
    - a `select aria-label="Link type"` with "Blocks", "Is blocked by" and "Relates to" (values `BLOCKS`, `BLOCKED_BY`, `RELATES_TO`);
    - an input `aria-label="Issue key"` with the placeholder `JIJI-12`, and an Add button.
    - It POSTs, then refreshes, and shows `fields.issue ?? error` inline on failure.
  - **`IssueDetail`:** render it below Description.
  - **The `issue` prop:** it's `IssueWithLinksDTO` on both pages.
- Verify: `npm test` and `npm run check`, then check in the browser:
  - Add each type, by key, in both the popup and the page.
  - Try a loop and see the error.
  - Remove a link.
  - Drag a blocked issue to Done on the board and see the blocked message.
- Covers: AC 10 (section)
- [x] Done (browser: added an is-blocked-by link on the page and a relates-to link in the popup, the loop error and the blocked Done message appear inline, remove works; board drag-to-Done not driven in the browser, it goes through the same /transition check the API tests cover)

## Task 10: "Blocked" badge on the board and list
- Files: `src/components/Board.tsx`, `src/components/IssueTable.tsx`, `tests/api.test.ts`
- Test first: with A blocking B (A not DONE), the HTML of `/board?dashboard=…` and `/?dashboard=…` contains a `Blocked` badge near B's key. After A reaches DONE, B's badge is gone. Use `data-blocked="JIJI-n"` on the badge to make this checkable.
- Change: when `issue.blocked`, render `<span data-blocked={issue.key} className="rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700">Blocked</span>` next to the key, on board cards and list rows.
- Verify: `npm test` and `npm run check`, then look at the board in the browser.
- Covers: AC 10 (badge)
- [x] Done (browser: the badge shows on a blocked card in In Review; a synthetic mouse drag doesn't fire HTML5 drag events, so drag-to-Done was checked in code: the board posts to /transition and shows the API's error)

## Task 11: Document issue links
- Files: `README.md`
- Change:
  - **Features:** add issue links.
  - **API table:** add the two link endpoints with their error codes.
  - **MCP tools table:** add `link_issues` and `unlink_issues`.
  - **Workflow rules section:** add the blocking rule. A blocked issue can't move to DONE until every issue blocking it is DONE, and already-DONE issues stay DONE.
- Verify: read it through.
- Covers: docs
- [x] Done

## Task 12: Final check
- [x] With the dev server running, `npm run check` passes with everything green and 0 skipped.
- [x] Stop the server, `rm -rf .next`, then run `npm run build`, which passes.
- [x] On a scratch database (`jiji_scratch_links`, dropped afterwards), `migrate deploy` and then `db seed` apply cleanly.
- Result: 241 tests pass, 0 fail, 0 skipped. The build passes; its one warning (jose in the edge middleware) is also on `main`. On a scratch DB, `migrate deploy` + `db seed` apply cleanly, with 12 issues and no links.
- Covers: AC 1, 12

## Acceptance criteria coverage
| AC | Task(s) |
|----|---------|
| 1  | 1, 12 |
| 2  | 4, 6 |
| 3  | 2, 4 |
| 4  | 3, 4 |
| 5  | 4, 5 |
| 6  | 5 |
| 7  | 3, 7, 8 |
| 8  | 6 |
| 9  | 6 |
| 10 | 9, 10 |
| 11 | 8 |
| 12 | 12 |

## Verify-work fixes
- **Loop detection no longer reads every BLOCKS link.** `searchBlocksPath` walks outward from the target, loading one level of links per query (`sourceId IN (...)`, using the unique index that starts with `sourceId`). It only touches issues it can reach. It replaces `findBlocksPath`, and its unit tests check that it never loads unrelated issues.
- **The blocked check and the status update are left as two steps, on purpose.** If a new blocker races a move to Done, the outcome is the same as "finished first, then linked", which the spec allows (an issue that's already Done stays Done). Every interleaving matches some valid order, so a transaction would add nothing.
