import assert from "node:assert/strict";
import { test } from "node:test";

import { contentSecurityPolicy } from "./csp.ts";

function directive(policy: string, name: string): string {
  return policy.split("; ").find((d) => d === name || d.startsWith(`${name} `)) ?? "";
}

test("scripts need the nonce: no inline script and no eval", () => {
  const policy = contentSecurityPolicy({ nonce: "abc123", apiUrl: "https://vault.example.mx" });
  assert.equal(directive(policy, "script-src"), "script-src 'self' 'nonce-abc123' 'strict-dynamic'");
  for (const [name, value] of [["object-src", "'none'"], ["base-uri", "'none'"], ["frame-ancestors", "'none'"]]) {
    assert.equal(directive(policy, name!), `${name} ${value}`);
  }
});

test("only the development server may evaluate code", () => {
  const policy = contentSecurityPolicy({ nonce: "n", apiUrl: "http://localhost:8080", development: true });
  assert.match(directive(policy, "script-src"), /'unsafe-eval'/);
});

test("the API and its WebSocket can be reached, and insecure requests are upgraded only over https", () => {
  const live = contentSecurityPolicy({ nonce: "n", apiUrl: "https://api.example.mx/base" });
  assert.equal(directive(live, "connect-src"), "connect-src 'self' https://api.example.mx wss://api.example.mx");
  assert.equal(directive(live, "upgrade-insecure-requests"), "upgrade-insecure-requests");
  const local = contentSecurityPolicy({ nonce: "n", apiUrl: "http://localhost:8080" });
  assert.equal(directive(local, "connect-src"), "connect-src 'self' http://localhost:8080 ws://localhost:8080");
  assert.equal(directive(local, "upgrade-insecure-requests"), "");
});
