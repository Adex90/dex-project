"use client";

import { LogOut } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { Brand } from "@/components/brand";
import { Badge, Button, type Tone } from "@/components/ui/primitives";

/** Where any staff member manages their passkeys (migration 0040). */
export const STAFF_SECURITY_PATH = "/admin/security";

/**
 * The sticky header of a staff console (compliance or operations): the brand
 * linking to the console's home, the console's name, the signed-in role,
 * their email and Sign out.
 */
export function StaffHeader({
  home,
  title,
  roleLabel,
  roleTone,
  roleIcon,
  email,
  onSignOut,
}: {
  home: string;
  title: string;
  roleLabel: string;
  roleTone: Tone;
  roleIcon: ReactNode;
  email: string | null;
  onSignOut: () => void;
}) {
  return (
    <header className="sticky top-0 z-20 border-b border-border bg-bg/85 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-[96rem] items-center justify-between gap-4 px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <Brand href={home} compact />
          <span className="truncate text-sm font-semibold tracking-tight text-ink">{title}</span>
        </div>
        <div className="flex items-center gap-2 sm:gap-3">
          <Badge tone={roleTone} icon={roleIcon}>
            {roleLabel}
          </Badge>
          {email ? <span className="hidden text-xs text-muted md:inline">{email}</span> : null}
          <Link
            href={STAFF_SECURITY_PATH}
            className="text-xs font-medium text-ink-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            data-testid="staff-security-link"
          >
            Your sign-in
          </Link>
          <Button variant="secondary" size="sm" onClick={onSignOut}>
            <LogOut className="size-3.5" aria-hidden />
            <span className="hidden sm:inline">Sign out</span>
          </Button>
        </div>
      </div>
    </header>
  );
}

/** A full-height centered message of a console guard (checking the session, wrong role). */
export function GuardMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-3 px-5 text-center text-sm">{children}</div>
  );
}
