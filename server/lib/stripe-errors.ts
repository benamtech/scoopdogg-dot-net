/**
 * The one Stripe failure that means "this object is not there", and nothing else.
 *
 * It lives on its own so the gift's create path (server/lib/gift.ts) and its daily recovery
 * sweep (server/lib/gift-recovery.ts) answer the same question the same way. A 500, a timeout or
 * a rate limit is Stripe being unavailable, and treating any of them as a missing session is how
 * a paid gift gets cancelled.
 */
export const isMissingResource = (e: unknown) => {
  const err = e as { code?: string; statusCode?: number };
  return err?.code === 'resource_missing' || err?.statusCode === 404;
};
