import type { MetadataRoute } from "next";

import { PUBLIC_ROUTES } from "@/lib/public-routes";
import { siteOrigin } from "@/lib/site";

/** The public routes only. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const origin = await siteOrigin();
  return PUBLIC_ROUTES.map((path) => ({ url: `${origin}${path}` }));
}
