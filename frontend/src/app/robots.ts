import type { MetadataRoute } from "next";

import { siteOrigin } from "@/lib/site";

/** Search engines may read the public pages, not the account or the consoles. */
export default async function robots(): Promise<MetadataRoute.Robots> {
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/dashboard", "/admin"] },
    sitemap: `${await siteOrigin()}/sitemap.xml`,
  };
}
