"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { StatusBadge } from "@/components/StatusBadge";
import type { IssueLinksDTO, LinkedIssueEntry } from "@/lib/types";

const fieldClass =
  "rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm shadow-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100";

const GROUPS = [
  { key: "blocks", label: "Blocks" },
  { key: "blockedBy", label: "Is blocked by" },
  { key: "relatesTo", label: "Relates to" },
] as const;

const LINK_TYPES = [
  { value: "BLOCKS", label: "Blocks" },
  { value: "BLOCKED_BY", label: "Is blocked by" },
  { value: "RELATES_TO", label: "Relates to" },
] as const;

type ApiError = { error?: string; fields?: Record<string, string> };

/**
 * An issue's links, grouped as "Blocks", "Is blocked by" and "Relates to".
 * Editors can add a link by key and remove one; everyone else only reads.
 */
export function IssueLinks({
  issueId,
  links,
  canEdit,
}: {
  issueId: string;
  links: IssueLinksDTO;
  canEdit: boolean;
}) {
  const empty = GROUPS.every((group) => links[group.key].length === 0);

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5">
      <h2 className="mb-3 text-sm font-semibold text-slate-700">Links</h2>
      {empty ? <p className="text-sm italic text-slate-400">No links yet.</p> : null}
      <div className="space-y-4">
        {GROUPS.map((group) =>
          links[group.key].length > 0 ? (
            <div key={group.key}>
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                {group.label}
              </h3>
              <ul className="divide-y divide-slate-100">
                {links[group.key].map((entry) => (
                  <LinkRow key={entry.linkId} issueId={issueId} entry={entry} canEdit={canEdit} />
                ))}
              </ul>
            </div>
          ) : null,
        )}
      </div>
      {canEdit ? <AddLinkForm issueId={issueId} /> : null}
    </section>
  );
}

function LinkRow({
  issueId,
  entry,
  canEdit,
}: {
  issueId: string;
  entry: LinkedIssueEntry;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setBusy(true);
    setError(null);
    const response = await fetch(`/api/issues/${issueId}/links/${entry.linkId}`, {
      method: "DELETE",
    }).catch(() => null);
    setBusy(false);
    if (response?.ok) router.refresh();
    else setError("Couldn't remove the link. Try again.");
  }

  return (
    <li className="flex items-center gap-2 py-1.5 text-sm">
      {/* The issue page redirects to add its own dashboard to the URL. */}
      <Link href={`/issues/${entry.id}`} className="font-mono text-xs text-blue-700 hover:underline">
        {entry.key}
      </Link>
      <span className="min-w-0 flex-1 truncate text-slate-700">{entry.title}</span>
      <StatusBadge status={entry.status} />
      {canEdit ? (
        <button
          type="button"
          onClick={remove}
          disabled={busy}
          aria-label={`Remove link to ${entry.key}`}
          className="rounded px-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
        >
          ×
        </button>
      ) : null}
      {error ? <span className="text-xs text-red-600">{error}</span> : null}
    </li>
  );
}

function AddLinkForm({ issueId }: { issueId: string }) {
  const router = useRouter();
  const [type, setType] = useState<string>("BLOCKS");
  const [issue, setIssue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/issues/${issueId}/links`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, issue }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as ApiError | null;
        setError(
          body?.fields?.issue ??
            body?.fields?.type ??
            body?.error ??
            `Request failed (${response.status})`,
        );
        return;
      }
      setIssue("");
      router.refresh();
    } catch {
      setError("Network error. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="mt-4 space-y-1.5 border-t border-slate-100 pt-4">
      <div className="flex flex-wrap gap-2">
        <select
          value={type}
          onChange={(event) => setType(event.target.value)}
          aria-label="Link type"
          className={fieldClass}
        >
          {LINK_TYPES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <input
          value={issue}
          onChange={(event) => setIssue(event.target.value)}
          placeholder="JIJI-12"
          aria-label="Issue key"
          className={`${fieldClass} w-32 font-mono`}
        />
        <button
          type="submit"
          disabled={saving}
          className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white shadow-sm transition hover:bg-blue-700 disabled:opacity-50"
        >
          {saving ? "Adding…" : "Add link"}
        </button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      ) : null}
    </form>
  );
}
