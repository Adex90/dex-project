/**
 * What the browser suites need to know about Chromium itself: that its request
 * interception can be trusted, and what each page was waiting for when a step
 * times out.
 */

/**
 * The oldest Chromium checked that keeps every request when interception is
 * switched off; Playwright 1.64 is the first release that ships it.
 *
 * Up to version 153, `page.unroute()` of the last route (CDP `Fetch.disable`)
 * drops any request the browser had already intercepted but was still reading
 * the cookies of: it is never sent, and the page gets neither an answer nor an
 * error. Next.js prefetches the links on screen as a page loads and a click
 * reuses the prefetch in flight, so when the one dropped was a prefetch, the
 * navigation it belonged to stayed pending until the test timed out.
 */
const OLDEST_SAFE_CHROMIUM = 156;

/** For the suites that call `page.unroute()`. */
export function requireSafeInterception(browser) {
  const version = browser.version();
  if (Number.parseInt(version, 10) < OLDEST_SAFE_CHROMIUM) {
    throw new Error(
      `Chromium ${version} drops requests when page.unroute() switches interception off, and navigations hang: ` +
        `use Chromium ${OLDEST_SAFE_CHROMIUM} or newer (Playwright 1.64 or newer).`,
    );
  }
}

/** The path alone, without the query (tokens, filters) and with identifiers masked. */
function routeOf(url) {
  const { protocol, pathname } = new URL(url);
  if (protocol !== "http:" && protocol !== "https:") return protocol;
  return pathname.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{6,}/gi, ":id");
}

const followed = new Set();

/**
 * Keeps the list of requests a page is waiting for, for `describePages`. It
 * asks the browser over CDP: Playwright announces an intercepted request only
 * when the browser hands it over, so one that got lost would never be listed.
 */
export async function followRequests(page, label) {
  const pending = new Map();
  const cdp = await page.context().newCDPSession(page);
  cdp.on("Network.requestWillBeSent", ({ requestId, request, type }) => {
    // A new document: what the previous one was waiting for no longer matters.
    if (type === "Document") pending.clear();
    pending.set(requestId, { what: `${request.method} ${routeOf(request.url)}`, type, since: Date.now() });
  });
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    const request = pending.get(requestId);
    if (request) request.status = response.status;
  });
  cdp.on("Network.loadingFinished", ({ requestId }) => pending.delete(requestId));
  cdp.on("Network.loadingFailed", ({ requestId }) => pending.delete(requestId));
  await cdp.send("Network.enable");

  const entry = { page, label, pending };
  followed.add(entry);
  page.once("close", () => followed.delete(entry));
}

/**
 * Where every open page is and what it is waiting for, to print when a step
 * fails. Fit for a public CI log: routes and status codes only.
 */
export function describePages() {
  if (followed.size === 0) return "No page was open when the test stopped.";
  const lines = [...followed].map(({ page, label, pending }) => {
    const waiting = [...pending.values()].map(({ what, type, status, since }) => {
      const seconds = ((Date.now() - since) / 1000).toFixed(1);
      return `${what} (${type}, ${status ? `${status}, body unfinished` : "no answer"}, ${seconds} s)`;
    });
    return `  [${label}] at ${routeOf(page.url())}, waiting for ${waiting.join(", ") || "no request"}`;
  });
  return `Pages open when the test stopped:\n${lines.join("\n")}`;
}
