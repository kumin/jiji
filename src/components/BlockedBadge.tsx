/** Shown next to an issue that something unfinished blocks, so it can't be finished yet. */
export function BlockedBadge({ issueKey }: { issueKey: string }) {
  return (
    <span
      data-blocked={issueKey}
      title="An issue blocking this one isn't done yet"
      className="rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 ring-1 ring-inset ring-rose-200"
    >
      Blocked
    </span>
  );
}
