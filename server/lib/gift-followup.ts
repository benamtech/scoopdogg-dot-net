/**
 * The owner mail for a gift whose paid month has ended (daily.ts `giftFollowUps`).
 *
 * THE LINK IS THE CONVERSION, SO IT IS BUILT ONCE. `subscribe_url` is already absolute —
 * daily.ts builds it as `${base}/book?...` — and the mail used to join it to the base again,
 * producing `https://scoopdogg.nethttps://scoopdogg.net/book?...`: the one link that turns a gift
 * into a plan did not open (R2-2). Here the row's URL is the href, escaped as an attribute.
 *
 * Kept out of daily.ts so a test can parse the real HTML without a database, a Stripe client or
 * the server's `.js`-specifier imports.
 */
export type GiftFollowUp = {
  recipient_name: string;
  package_label: string | null;
  starts_on: string;
  subscribe_url: string;
};

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export function giftFollowUpMailHtml(fresh: GiftFollowUp[]): string {
  return `<div style="font-family:system-ui,sans-serif;max-width:560px;font-size:16px;line-height:1.6">
          <p>${fresh.length === 1 ? 'A gift has' : 'These gifts have'} finished ${fresh.length === 1 ? 'its' : 'their'} paid month. The recipient was never emailed, so the ask is yours (or theirs):</p>
          <ul>${fresh.map((g) => `<li>${esc(g.recipient_name)} — ${esc(g.package_label ?? 'weekly scooping')}, started ${esc(g.starts_on)}. <a href="${esc(g.subscribe_url)}">Book the same plan</a></li>`).join('')}</ul>
          <p style="color:#5B6660;font-size:14px">This note is sent once per gift. The list stays on the daily run until it is marked done.</p></div>`;
}
