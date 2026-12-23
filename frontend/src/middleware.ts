import { NextResponse, type NextRequest } from "next/server";

import { API_URL } from "@/lib/config";
import { contentSecurityPolicy } from "@/lib/csp";

/** A policy with a new nonce for each page (lib/csp.ts). */
export function middleware(request: NextRequest) {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const policy = contentSecurityPolicy({
    nonce,
    apiUrl: API_URL,
    development: process.env.NODE_ENV === "development",
  });
  // Next.js reads the nonce from the request's policy and puts it on its scripts.
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  // Every page; not the build's static files.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
