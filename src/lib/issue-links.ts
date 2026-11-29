import type { IssueStatus } from "@/generated/prisma/enums";

import { STATUS_META } from "@/lib/issue";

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
 * The chain of BLOCKS edges from `from` to `to` (both ends included), or null
 * when there is none. `edges` maps each blocker to the issues it blocks.
 * Breadth-first, so the shortest chain is reported; the visited set stops it
 * from looping on a graph that is already cyclic.
 */
export function findBlocksPath(
  edges: Map<string, string[]>,
  from: string,
  to: string,
): string[] | null {
  const parent = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node === to) {
      const path = [node];
      for (let step = parent.get(node); step != null; step = parent.get(step)) path.unshift(step);
      return path;
    }
    for (const next of edges.get(node) ?? []) {
      if (!parent.has(next)) {
        parent.set(next, node);
        queue.push(next);
      }
    }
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
