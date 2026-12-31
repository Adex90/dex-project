import { ImageResponse } from "next/og";

import { BRAND_DESCRIPTOR_ES } from "@/components/brand";

export const alt = `Synthetic Capital · ${BRAND_DESCRIPTOR_ES}`;
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

/** The card a shared link shows: the two slabs, the name and what it is, ink on bone. */
export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "center", padding: 96, background: "#F6F3EC", color: "#1B1A17" }}>
        {/* The mark on its 16-unit grid, ten pixels a unit (app/icon.svg). */}
        <div style={{ display: "flex", position: "relative", width: 160, height: 160, background: "#141516" }}>
          <div style={{ position: "absolute", left: 30, top: 30, width: 100, height: 40, border: "10px solid #F6F3EC" }} />
          <div style={{ position: "absolute", left: 30, top: 90, width: 100, height: 40, background: "#F6F3EC" }} />
        </div>
        <div style={{ display: "flex", marginTop: 56, fontSize: 76, letterSpacing: -2 }}>Synthetic Capital</div>
        <div style={{ display: "flex", marginTop: 16, fontSize: 34, color: "#5A564D" }}>{BRAND_DESCRIPTOR_ES}</div>
      </div>
    ),
    size,
  );
}
