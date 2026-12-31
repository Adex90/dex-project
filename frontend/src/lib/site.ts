import { headers } from "next/headers";

/**
 * The site's public origin, for absolute addresses (the sitemap, social
 * images): NEXT_PUBLIC_SITE_URL, else the host the request came to.
 */
export async function siteOrigin(): Promise<string> {
  const configured = process.env.NEXT_PUBLIC_SITE_URL;
  if (configured) return new URL(configured).origin;
  const request = await headers();
  const host = request.get("host") ?? "";
  if (!/^[a-z0-9.-]+(:\d+)?$|^\[[0-9a-f:]+\](:\d+)?$/i.test(host)) return "http://localhost:3000";
  const local = /^(localhost|127\.|\[::1\])/.test(host);
  return `${request.get("x-forwarded-proto") === "http" || local ? "http" : "https"}://${host}`;
}
