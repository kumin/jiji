"use client";

import Link from "next/link";
import { signOut } from "next-auth/react";
import { useEffect, useRef, useState } from "react";

import { avatarColor } from "@/lib/avatar-color";
import type { UserDTO } from "@/lib/types";

const itemClass =
  "block w-full rounded-md px-3 py-1.5 text-left text-sm text-slate-700 transition hover:bg-slate-100 disabled:opacity-60";

/**
 * The signed-in user's avatar. Clicking it opens a menu with their settings
 * (API tokens) and Sign out. The menu stays in the page while closed, just
 * hidden, so its links are always there for keyboard and assistive tech.
 */
export function UserMenu({ user }: { user: Omit<UserDTO, "role"> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  // Close on a click outside the menu or on Escape.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="user-menu"
        aria-label="Account menu"
        className="flex items-center gap-2 rounded-md px-1.5 py-1 text-sm text-slate-700 transition hover:bg-slate-200"
      >
        {user.image ? (
          // Google-hosted avatar, so a plain <img> avoids an image proxy setup.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={user.image} alt="" width={26} height={26} className="rounded-full" referrerPolicy="no-referrer" />
        ) : (
          <span
            className="grid size-6 place-items-center rounded-full text-[10px] font-semibold text-white"
            style={{ backgroundColor: user.color || avatarColor(user.id) }}
            aria-hidden="true"
          >
            {user.name?.slice(0, 1).toUpperCase() ?? "?"}
          </span>
        )}
        <span className="hidden sm:inline">{user.name ?? user.email}</span>
        {/* Vertical three dots: "more options". */}
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="size-5 text-slate-500">
          <circle cx="10" cy="4" r="1.75" />
          <circle cx="10" cy="10" r="1.75" />
          <circle cx="10" cy="16" r="1.75" />
        </svg>
      </button>

      <div
        id="user-menu"
        role="menu"
        hidden={!open}
        className="absolute right-0 z-50 mt-2 w-60 rounded-lg border border-slate-200 bg-white p-1.5 shadow-lg"
      >
        <div className="px-3 py-2">
          <p className="truncate text-sm font-medium text-slate-900">{user.name}</p>
          {user.email ? <p className="truncate text-xs text-slate-500">{user.email}</p> : null}
        </div>
        <div className="my-1 border-t border-slate-100" />
        <p className="px-3 pb-1 pt-1.5 text-xs font-semibold uppercase tracking-wide text-slate-400">
          Settings
        </p>
        <Link
          href="/settings/tokens"
          role="menuitem"
          onClick={() => setOpen(false)}
          className={itemClass}
        >
          API tokens
        </Link>
        <div className="my-1 border-t border-slate-100" />
        <button
          type="button"
          role="menuitem"
          disabled={pending}
          onClick={() => {
            setPending(true);
            void signOut({ callbackUrl: "/login" });
          }}
          className={itemClass}
        >
          {pending ? "Signing out…" : "Sign out"}
        </button>
      </div>
    </div>
  );
}
