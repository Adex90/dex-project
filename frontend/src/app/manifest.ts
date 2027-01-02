/// <reference types="next/image-types/global" />
import type { MetadataRoute } from "next";

import icon192 from "./_icons/icon-192.png";
import icon512 from "./_icons/icon-512.png";
import maskable512 from "./_icons/icon-maskable-512.png";

/**
 * The web app manifest: the name and the icons a phone uses for a shortcut.
 * The icons are bundled like any other asset (there is no public/ folder).
 * `display: "browser"`: a shortcut opens a normal tab, address bar included.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Synthetic Capital",
    short_name: "Synthetic",
    lang: "es-MX",
    start_url: "/",
    display: "browser",
    background_color: "#f6f3ec",
    theme_color: "#f6f3ec",
    icons: [
      { src: icon192.src, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: icon512.src, sizes: "512x512", type: "image/png", purpose: "any" },
      { src: maskable512.src, sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
