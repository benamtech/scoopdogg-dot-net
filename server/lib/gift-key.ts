/**
 * The row a giver's idempotency key already wrote (F6a/F6b), read under the key's advisory lock.
 *
 * Two parallel POSTs — a double-click, a retry racing the first request — used to pass a plain
 * lookup and write two subscription shells; the orphan then poisoned every later retry with
 * Stripe's reused-key error for 23 hours. The lookup, the lock and the re-read are one sequence:
 * a row committed between the first lookup and the lock is found by the re-read, and the caller
 * returns it instead of inserting a second.
 *
 * Kept out of gift.ts so a test can drive the sequence with a fake client: Node's type-stripper
 * cannot follow gift.ts's `./db.js` imports.
 */
export type GiftQuery = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
};

export type GiftPriorRow = {
  id: string;
  state: string;
  customer_id: string;
  package_id: string | null;
  price_tier_label: string | null;
  monthly_price_cents: number | null;
  stripe_customer_id: string | null;
  created_at: string | Date;
  booking_answers: {
    checkout_session?: unknown;
    checkout_attempts?: unknown;
    gift?: Record<string, unknown>;
  } | null;
};

/** The row this key wrote in the last 23 hours, if any. */
export async function giftByKey(q: GiftQuery, key: string): Promise<GiftPriorRow | undefined> {
  const { rows } = await q.query(
    `select id, state, customer_id, package_id, package_version, price_tier_label,
            monthly_price_cents, stripe_customer_id, created_at, booking_answers
       from subscriptions
      where booking_answers->>'idempotency_key' = $1
        and booking_answers->'gift' is not null
        and created_at > now() - interval '23 hours'
      order by created_at desc limit 1`, [key]);
  return rows[0] as GiftPriorRow | undefined;
}

/**
 * Take the key's transaction lock, THEN read: the read is what the lock is for.
 * The caller must already be inside the transaction that will insert the row.
 */
export async function giftRowUnderLock(client: GiftQuery, key: string): Promise<GiftPriorRow | undefined> {
  await client.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [`gift:${key}`]);
  return giftByKey(client, key);
}
