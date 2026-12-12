/**
 * The fingerprint of one "Charge for a job" form.
 *
 * WHY IT EXISTS (b8-fix2 F16). The screen makes a `request_id` per form submit, and the lead row
 * stores it under a unique index, so a retried tap returns the first quote instead of making a
 * second job. But the key alone cannot tell a retry from an edit: the owner could tap Back, change
 * $50 to $120 and the wording, and the repeat replayed the $50 job — the screen said $120 and the
 * customer was asked for $50. The hash of the normalized form travels next to the key; the same
 * key with a different hash is refused, never replayed.
 *
 * PURE. The server hashes with this, and `tests/charge-fingerprint.test.ts` pins the rules: the
 * same form written two ways (spaces, phone punctuation, email case) is one job; any different
 * amount, tier, wording or customer is another.
 */
import { createHash } from 'node:crypto';
import { phoneDigits } from './contact.ts';

/** The fields that decide which job this is. Anything not here (a note) cannot change the price. */
export type ChargeForm = {
  customer_id?: string;
  name?: string;
  phone?: string;
  email?: string;
  address?: string;
  postal_code?: string;
  amount_cents?: number;
  tier_id?: string;
  description?: string;
  title?: string;
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function requestFingerprint(input: ChargeForm): string {
  const canonical = JSON.stringify([
    str(input.customer_id, 64),
    str(input.name, 200),
    phoneDigits(str(input.phone, 40)),
    str(input.email, 200).toLowerCase(),
    str(input.address, 300),
    str(input.postal_code, 20),
    input.amount_cents,
    str(input.tier_id, 64),
    str(input.description, 300),
    str(input.title, 200),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}
