import type { IssueStatus } from "@/generated/prisma/enums";

import { issueKey, parseIssueRef, STATUS_META } from "@/lib/issue";
import type { ActionError, ActionResult } from "@/lib/issue-actions";
import { type Actor, denyReason } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { isWriteConflict } from "@/lib/prisma-errors";
import type { IssueLinkDTO, IssueLinksDTO, LinkedIssueDTO, LinkedIssueEntry } from "@/lib/types";
import { fieldErrors, issueLinkCreateSchema } from "@/lib/validation";

/**
 * Links between issues. "Blocks" is directional (the source blocks the
 * target); "relates to" is symmetric. An issue can't move to DONE while any
 * issue blocking it isn't DONE.
 */

export type LinkInputType = "BLOCKS" | "BLOCKED_BY" | "RELATES_TO";
export type StoredLinkType = "BLOCKS" | "RELATES_TO";

/** How a link is stored: BLOCKED_BY is BLOCKS from the other issue. */
export function normalizeLink(
  thisId: string,
  type: LinkInputType,
  otherId: string,
): { type: StoredLinkType; sourceId: string; targetId: string } {
  if (type === "BLOCKED_BY") return { type: "BLOCKS", sourceId: otherId, targetId: thisId };
  return { type, sourceId: thisId, targetId: otherId };
}

/**
 * The chain of BLOCKS links from `from` to `to` (both ends included), or null
 * when there is none. Breadth-first, so the shortest chain is reported, and it
 * only loads the links of issues it actually reaches, one level per call to
 * `loadEdges` (which returns the BLOCKS links whose source is in `sources`).
 * The visited set stops it from looping on a graph that is already cyclic.
 */
export async function searchBlocksPath(
  loadEdges: (sources: string[]) => Promise<Array<{ sourceId: string; targetId: string }>>,
  from: string,
  to: string,
): Promise<string[] | null> {
  const parent = new Map<string, string | null>([[from, null]]);
  let frontier = [from];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const edge of await loadEdges(frontier)) {
      if (parent.has(edge.targetId)) continue;
      parent.set(edge.targetId, edge.sourceId);
      if (edge.targetId === to) {
        const path = [to];
        for (let step = parent.get(to); step != null; step = parent.get(step)) path.unshift(step);
        return path;
      }
      next.push(edge.targetId);
    }
    frontier = next;
  }
  return null;
}

/** Why a new BLOCKS link was refused, given the existing chain as issue keys. */
export function loopMessage(keys: string[]): string {
  const steps = keys.slice(0, -1).map((key, i) => `${key} already blocks ${keys[i + 1]}`);
  return `That would make a loop: ${steps.join(", ")}`;
}

/** Why an issue can't move to DONE yet. */
export function blockedMessage(
  key: string,
  blockers: Array<{ key: string; status: IssueStatus }>,
): string {
  const named = blockers.map((b) => `${b.key} (${STATUS_META[b.status].label})`);
  const list =
    named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0];
  return `${key} is blocked by ${list}`;
}

// --- Database operations ------------------------------------------------------
// Same contract as issue-actions.ts: permission first, then validation, and a
// failure carries the REST status and body (MCP turns it into a message).

function fail(status: number, body: ActionError["body"]): ActionError {
  return { ok: false, status, body };
}

const LINKED_ISSUE_SELECT = { id: true, number: true, title: true, status: true } as const;

type LinkedIssueRow = { id: string; number: number; title: string; status: IssueStatus };

export function toLinkedIssueDTO(issue: LinkedIssueRow): LinkedIssueDTO {
  return { id: issue.id, key: issueKey(issue.number), title: issue.title, status: issue.status };
}

class LinkRefused extends Error {
  constructor(readonly refusal: ActionError) {
    super(refusal.body.error);
  }
}

/** Link the issue `issueId` to another one, as `actor`. */
export async function addLink(
  actor: Actor,
  issueId: string,
  input: unknown,
): Promise<ActionResult<IssueLinkDTO>> {
  const reason = denyReason(actor, "issue:edit");
  if (reason) return fail(403, { error: "Forbidden", reason });

  const parsed = issueLinkCreateSchema.safeParse(input);
  if (!parsed.success) {
    return fail(400, { error: "Validation failed", fields: fieldErrors(parsed.error) });
  }

  const issue = await prisma.issue.findUnique({ where: { id: issueId }, select: { id: true } });
  if (!issue) return fail(404, { error: "Issue not found" });

  const other = await prisma.issue.findUnique({
    where: parseIssueRef(parsed.data.issue),
    select: { id: true },
  });
  if (!other) {
    return fail(400, {
      error: "Validation failed",
      fields: { issue: `Issue ${parsed.data.issue} not found` },
    });
  }
  if (other.id === issue.id) {
    return fail(400, {
      error: "Validation failed",
      fields: { issue: "An issue can't link to itself" },
    });
  }

  const link = normalizeLink(issue.id, parsed.data.type, other.id);

  try {
    // Serializable, so two people adding the two halves of a loop at the same
    // moment can't both pass the check; the loser gets a write conflict.
    const created = await prisma.$transaction(
      async (tx) => {
        const duplicate = await tx.issueLink.findFirst({
          where:
            link.type === "BLOCKS"
              ? { type: "BLOCKS", sourceId: link.sourceId, targetId: link.targetId }
              : {
                  type: "RELATES_TO",
                  OR: [
                    { sourceId: link.sourceId, targetId: link.targetId },
                    { sourceId: link.targetId, targetId: link.sourceId },
                  ],
                },
          select: { id: true },
        });
        if (duplicate) {
          throw new LinkRefused(fail(409, { error: "Those issues are already linked" }));
        }

        if (link.type === "BLOCKS") {
          // Adding source → target closes a loop if target already reaches source.
          const path = await searchBlocksPath(
            (sources) =>
              tx.issueLink.findMany({
                where: { type: "BLOCKS", sourceId: { in: sources } },
                select: { sourceId: true, targetId: true },
              }),
            link.targetId,
            link.sourceId,
          );
          if (path) {
            const issues = await tx.issue.findMany({
              where: { id: { in: path } },
              select: { id: true, number: true },
            });
            const keyOf = new Map(issues.map((row) => [row.id, issueKey(row.number)]));
            const keys = path.map((id) => keyOf.get(id) ?? id);
            throw new LinkRefused(fail(409, { error: loopMessage(keys), path: keys }));
          }
        }

        return tx.issueLink.create({
          data: { ...link, createdById: actor.id },
          select: {
            id: true,
            type: true,
            source: { select: LINKED_ISSUE_SELECT },
            target: { select: LINKED_ISSUE_SELECT },
          },
        });
      },
      { isolationLevel: "Serializable" },
    );

    return {
      ok: true,
      value: {
        id: created.id,
        type: created.type,
        source: toLinkedIssueDTO(created.source),
        target: toLinkedIssueDTO(created.target),
      },
    };
  } catch (error) {
    if (error instanceof LinkRefused) return error.refusal;
    if (isWriteConflict(error)) {
      return fail(409, { error: "Links were changed at the same time. Try again." });
    }
    throw error;
  }
}

/** Remove a link, through either of the two issues it connects. */
export async function removeLink(
  actor: Actor,
  issueId: string,
  linkId: string,
): Promise<ActionResult<null>> {
  const reason = denyReason(actor, "issue:edit");
  if (reason) return fail(403, { error: "Forbidden", reason });

  const { count } = await prisma.issueLink.deleteMany({
    where: { id: linkId, OR: [{ sourceId: issueId }, { targetId: issueId }] },
  });
  if (count === 0) return fail(404, { error: "Link not found" });
  return { ok: true, value: null };
}

/** Every link on an issue, grouped into blocks / blocked by / relates to, by key. */
export async function getIssueLinks(issueId: string): Promise<IssueLinksDTO> {
  const select = {
    id: true,
    type: true,
    source: { select: LINKED_ISSUE_SELECT },
    target: { select: LINKED_ISSUE_SELECT },
  } as const;
  const [outgoing, incoming] = await Promise.all([
    prisma.issueLink.findMany({ where: { sourceId: issueId }, select }),
    prisma.issueLink.findMany({ where: { targetId: issueId }, select }),
  ]);

  const entry = (linkId: string, issue: LinkedIssueRow): LinkedIssueEntry => ({
    linkId,
    ...toLinkedIssueDTO(issue),
  });
  const byNumber = (a: LinkedIssueEntry, b: LinkedIssueEntry) =>
    Number(a.key.split("-")[1]) - Number(b.key.split("-")[1]);

  const links: IssueLinksDTO = { blocks: [], blockedBy: [], relatesTo: [] };
  for (const link of outgoing) {
    (link.type === "BLOCKS" ? links.blocks : links.relatesTo).push(entry(link.id, link.target));
  }
  for (const link of incoming) {
    (link.type === "BLOCKS" ? links.blockedBy : links.relatesTo).push(entry(link.id, link.source));
  }
  links.blocks.sort(byNumber);
  links.blockedBy.sort(byNumber);
  links.relatesTo.sort(byNumber);
  return links;
}

/** The issues blocking `issueId` that aren't DONE yet, as keys with their status. */
export async function openBlockers(
  issueId: string,
): Promise<Array<{ key: string; status: IssueStatus }>> {
  const links = await prisma.issueLink.findMany({
    where: { type: "BLOCKS", targetId: issueId, source: { status: { not: "DONE" } } },
    select: { source: { select: { number: true, status: true } } },
    orderBy: { source: { number: "asc" } },
  });
  return links.map((link) => ({ key: issueKey(link.source.number), status: link.source.status }));
}

/**
 * The refusal for moving `issue` to DONE while something still blocks it, or
 * null when it may finish. Only moves *into* DONE are checked.
 */
export async function blockedRefusal(issue: {
  id: string;
  number: number;
}): Promise<ActionError | null> {
  const blockers = await openBlockers(issue.id);
  if (blockers.length === 0) return null;
  return fail(409, {
    error: blockedMessage(issueKey(issue.number), blockers),
    blockedBy: blockers.map((blocker) => blocker.key),
  });
}

/**
 * Remove every link between two issues, whatever its type or direction. For
 * MCP, where naming the two issues is easier than finding a link id.
 */
export async function removeLinksBetween(
  actor: Actor,
  issueId: string,
  otherRef: string,
): Promise<ActionResult<{ removed: number }>> {
  const reason = denyReason(actor, "issue:edit");
  if (reason) return fail(403, { error: "Forbidden", reason });

  const [issue, other] = await Promise.all([
    prisma.issue.findUnique({ where: { id: issueId }, select: { id: true, number: true } }),
    prisma.issue.findUnique({ where: parseIssueRef(otherRef), select: { id: true, number: true } }),
  ]);
  if (!issue) return fail(404, { error: "Issue not found" });
  if (!other) return fail(404, { error: `Issue ${otherRef.trim()} not found` });

  const { count } = await prisma.issueLink.deleteMany({
    where: {
      OR: [
        { sourceId: issue.id, targetId: other.id },
        { sourceId: other.id, targetId: issue.id },
      ],
    },
  });
  if (count === 0) {
    return fail(404, {
      error: `${issueKey(issue.number)} and ${issueKey(other.number)} aren't linked`,
    });
  }
  return { ok: true, value: { removed: count } };
}
