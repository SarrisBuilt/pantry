// Keeps the automated browser on Instacart. A page address outside the allowed
// ones is refused BEFORE the request leaves the browser, so neither a bad link
// nor a redirect can make it contact another site or a private address.
//
// Two layers, because each one covers what the other cannot:
//  - ctx.route sees the first request of every navigation, popups included, but
//    Playwright never calls it for the later hops of an HTTP redirect.
//  - Chromium's own Fetch interception, switched on per page, pauses each hop. It
//    comes too late for the first navigation of a popup, so a popup is not
//    allowed to open anything at all, on Instacart or elsewhere.
//
// Only page addresses are limited. Images, scripts and other parts of a page may
// come from anywhere, as they do for any visitor.
import { isAllowedInstacartPageUrl } from "./instacart-url.mjs";

/** page -> promise that its redirect interception is on */
const guarded = new WeakMap();

/** The tabs we opened ourselves. Only these may navigate. */
const ours = new WeakSet();

/** Was this request made by one of our own tabs? */
function isFromOurTab(request) {
  try {
    return ours.has(request.frame().page());
  } catch {
    // Playwright has no frame to give for the first request of a new popup.
    return false;
  }
}

/**
 * Claim a tab as ours and pause every page request it makes, redirect hops
 * included. Await it before the tab's first visit; calling it again is free.
 * @param {import("playwright").Page} page
 * @param {(url: string) => boolean} isAllowed
 */
export function guardRedirects(page, isAllowed = isAllowedInstacartPageUrl) {
  ours.add(page);
  return interceptHops(page, isAllowed);
}

function interceptHops(page, isAllowed) {
  let ready = guarded.get(page);
  if (!ready) {
    ready = (async () => {
      const session = await page.context().newCDPSession(page);
      session.on("Fetch.requestPaused", ({ requestId, request }) => {
        const verdict = isAllowed(request.url)
          ? session.send("Fetch.continueRequest", { requestId })
          : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        verdict.catch(() => {}); // the tab was closed in the meantime
      });
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] });
    })();
    guarded.set(page, ready);
  }
  return ready;
}

/**
 * Install both layers on a browser context, before anything is opened in it.
 * Launch the context with serviceWorkers: "block", since requests made through a
 * service worker are not seen by either.
 * @param {import("playwright").BrowserContext} ctx
 * @param {(url: string) => boolean} isAllowed
 */
export async function guardNavigation(ctx, isAllowed = isAllowedInstacartPageUrl) {
  ctx.on("page", async (page) => {
    // A failure here is not lost: visiting awaits the same promise.
    interceptHops(page, isAllowed).catch(() => {});
    // The tabs we open have no opener. A tab that has one is a popup; its
    // navigation was refused below, and there is never a use for it.
    if (await page.opener().catch(() => null)) await page.close().catch(() => {});
  });
  await ctx.route("**/*", async (route) => {
    const request = route.request();
    const blocked = request.isNavigationRequest() && !(isAllowed(request.url()) && isFromOurTab(request));
    // Rejects only when the tab is already gone, which must not crash the app.
    await (blocked ? route.abort("blockedbyclient") : route.continue()).catch(() => {});
  });
  await Promise.all(ctx.pages().map((page) => guardRedirects(page, isAllowed)));
}

/** Did a visit fail because one of the two layers refused it? */
export function wasBlocked(err) {
  return /ERR_BLOCKED_BY_CLIENT/.test(err?.message ?? "");
}
