/**
 * Tell Google Analytics a lead happened. The tag itself is one settings row
 * (analytics.measurement_id, Base.astro); with no tag on the page this does nothing.
 * The predecessor site sent `generate_lead` from its booking widget, so the name is kept and
 * GA's history reads straight across the change of site.
 */
export function gaLead(method: 'booking' | 'booking_request' | 'waitlist' | 'enquiry' | 'quote_request') {
  try { (window as unknown as { gtag?: (...a: unknown[]) => void }).gtag?.('event', 'generate_lead', { method }); }
  catch { /* never load-bearing */ }
}

/**
 * The GA4 client id, read from the `_ga` cookie (`GA1.1.<client_id>`), or null.
 *
 * It travels in the Checkout metadata so a payment can be joined to the GA4 session that
 * produced it. The cookie is first-party and already on the page; this reads it, it does not
 * create one. `_ga` is `GA<version>.<cookie version>.<random>.<timestamp>`; GA4's client_id is
 * the last two dot-separated parts.
 */
export function gaClientId(): string | null {
  try {
    const m = document.cookie.match(/(?:^|;\s*)_ga=GA\d+\.\d+\.(\d+\.\d+)/);
    return m ? m[1] : null;
  } catch { return null; }
}

/**
 * The GA4 session id, from the `_ga_<container>` cookie (`GS1.<version>.<session_id>...` and the current `GS2.<version>.s<session_id>$...`).
 *
 * A purchase sent through the Measurement Protocol without it lands in GA4 as "(not set)"
 * for session and source. The client id says who; this says which visit.
 */
export function gaSessionId(): string | null {
  try {
    const m = document.cookie.match(/(?:^|;\s*)_ga_[A-Za-z0-9]+=GS\d+\.\d+\.s?(\d+)[.$]/);
    return m ? m[1] : null;
  } catch { return null; }
}
