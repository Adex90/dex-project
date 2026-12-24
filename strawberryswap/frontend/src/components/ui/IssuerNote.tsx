"use client";

import { useApp } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { Notice } from "@/components/ui/primitives";
import type { AssetId } from "@/hooks/useDarkPool";
import { chain } from "@/lib/config";
import { issuerNote } from "@/lib/issuerNote";

/** What to know before holding this asset here, if its issuer can destroy it. It names the others, which are not touched. */
export function IssuerNote({ asset, className }: { asset: AssetId; className?: string }) {
  const { pool } = useApp();
  const { t } = useSettings();
  const ps = pool.state;
  const note = ps && issuerNote(chain.id, [ps.token0, ps.token1, ps.token2][asset]);
  if (!note) return null;
  return <Notice tone="warn" className={className}>{t(note, { sym: asset === 0 ? ps.symbol1 : ps.symbol0 })}</Notice>;
}
