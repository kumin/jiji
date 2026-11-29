import { IssuePriority, IssueStatus, Role } from "@/generated/prisma/enums";

/**
 * Wire format for issue data handed to client components. Mirrors the JSON the
 * API returns, where every timestamp is an ISO string.
 */
export type UserDTO = {
  id: string;
  name: string;
  email: string;
  color: string;
  /** Google profile picture, when the account has one. */
  image: string | null;
  role: Role;
};

export type IssueDTO = {
  id: string;
  number: number;
  key: string;
  title: string;
  description: string | null;
  status: IssueStatus;
  priority: IssuePriority;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  assignee: UserDTO | null;
  reporter: UserDTO | null;
  dashboard: { id: string; name: string };
  /** At least one issue blocking this one isn't DONE, so it can't be finished yet. */
  blocked: boolean;
};

export type DashboardDTO = {
  id: string;
  name: string;
  description: string | null;
  issueCount: number;
  createdAt: string;
  updatedAt: string;
};

/** A personal access token as listed to its owner. The token itself is never included. */
export type ApiTokenDTO = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
};

/** The other issue in a link, as much as a link list needs to show. */
export type LinkedIssueDTO = {
  id: string;
  key: string;
  title: string;
  status: IssueStatus;
};

/** A stored link. For BLOCKS the source blocks the target. */
export type IssueLinkDTO = {
  id: string;
  type: "BLOCKS" | "RELATES_TO";
  source: LinkedIssueDTO;
  target: LinkedIssueDTO;
};

/** One entry in an issue's link list: the other issue, plus the link to remove. */
export type LinkedIssueEntry = LinkedIssueDTO & { linkId: string };

/** An issue's links, grouped the way the UI shows them. */
export type IssueLinksDTO = {
  blocks: LinkedIssueEntry[];
  blockedBy: LinkedIssueEntry[];
  relatesTo: LinkedIssueEntry[];
};

/** An issue with its links, for the detail page, the popup and GET /api/issues/{id}. */
export type IssueWithLinksDTO = IssueDTO & { links: IssueLinksDTO };
