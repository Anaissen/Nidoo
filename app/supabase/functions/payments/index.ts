// Pimou payments: Supabase Edge Function talking to Stripe Connect.
//
// Money flow ("separate charges and transfers"): the buyer pays Pimou on a Stripe Checkout page, and right away
// Pimou transfers the price minus its commission to the seller's Stripe account (their porte-monnaie), where it stays
// locked until the buyer confirms reception. Pimou's own Stripe balance thus only holds Pimou's money: the
// commissions, and the shipping, which pays the labels. Before reception, the seller can call the sale off, and the
// buyer can once the parcel is 7 days late: the seller's part comes back and the buyer is refunded.
//
// Porte-monnaie (supabase/schema-13-porte-monnaie.sql): that Stripe account keeps the money (payouts only on request)
// until the parent withdraws it to their bank or pays a purchase with it, fully or with a card for the rest.
//
// Setup (Supabase dashboard): Edge Functions → Deploy a new function → name "payments", paste this
// file, turn OFF "Verify JWT" (the function checks the user itself), and add the secret
// STRIPE_SECRET_KEY (sk_test_… in test mode, sk_live_… for real payments: see "Passage en mode réel" in the
// README) under Edge Functions → Secrets. Optional: the secret
// RESEND_API_KEY (the Resend key) sends e-mails on each sale, shipment and payout.
//
// It also closes accounts ("delete-account"), which needs the server's rights (supabase/schema-9-suppression-compte.sql).
//
// Shipping labels (supabase/schema-10-bordereaux.sql) come from Boxtal: Mondial Relay to a point relais, Colissimo to
// the door. Secrets BOXTAL_ACCESS_KEY and BOXTAL_SECRET_KEY (an "API v3" application on Boxtal's developer site);
// BOXTAL_API_URL is the test server until set to https://api.boxtal.com. Optional: BOXTAL_RELAY_OFFER and
// BOXTAL_HOME_OFFER (offer codes), BOXTAL_CONTENT_ID (content category). Without the keys, no label is made.
// Each label's real cost goes to the label_costs table (supabase/schema-11-couts-bordereaux.sql), if it's there.

import Stripe from 'npm:stripe@23.0.0';
import { createClient, type SupabaseClient, type User } from 'npm:@supabase/supabase-js@2';

const APP_URL = 'https://anaissen.github.io/Nidoo/';
/** Pimou's commission on the price of each article, paid by the seller. */
const COMMISSION = 0.08;
const DELIVERIES = ['relais', 'domicile', 'main'] as const;
const DELIVERY_LABEL: Record<Delivery, string> = { relais: 'Livraison en point relais', domicile: 'Livraison à domicile', main: 'Remise en main propre' };
const MAX_ITEMS = 20;

/** The seller picks petit, moyen or grand when publishing: up to 0,5, 1 or 2 kg. */
const SIZES = ['petit', 'moyen', 'grand'] as const;
type ParcelSize = (typeof SIZES)[number];
const SIZE_KG: Record<ParcelSize, number> = { petit: 0.5, moyen: 1, grand: 2 };
/**
 * The carriers' weight brackets. One parcel per seller, declared at the smallest bracket its articles fit in
 * (a "grand" and a "petit": 2,5 kg, so the 3 kg one). Sides in cm, within Mondial Relay's and Colissimo's limits.
 */
const PARCELS = [
  { name: 'petit', weight: 0.5, length: 30, width: 20, height: 5 },
  { name: 'moyen', weight: 1, length: 35, width: 25, height: 10 },
  { name: 'grand', weight: 2, length: 40, width: 30, height: 15 },
  { name: '3 kg', weight: 3, length: 45, width: 35, height: 20 },
  { name: '5 kg', weight: 5, length: 50, width: 40, height: 20 },
  { name: '7 kg', weight: 7, length: 55, width: 40, height: 30 },
  { name: '10 kg', weight: 10, length: 60, width: 40, height: 30 },
] as const;
type Parcel = (typeof PARCELS)[number];
/**
 * What the buyer pays for one parcel, bracket by bracket (same order as PARCELS); it pays for the label. Boxtal's price
 * (page /verifier-tarifs, November 2026) + 20 % VAT, which Pimou can't get back, + 2 % for Stripe + 0,25 €, rounded up
 * to x,x9. Same figures as SHIPPING_PRICES in the app.
 */
const SHIPPING: Record<Exclude<Delivery, 'main'>, number[]> = {
  relais: [4.99, 5.39, 7.09, 7.29, 11.69, 13.89, 14.99],
  domicile: [8.49, 10.19, 11.39, 12.49, 14.69, 16.39, 19.59],
};
const shippingPrice = (d: Delivery, parcel: Parcel) => (d === 'main' ? 0 : SHIPPING[d][PARCELS.indexOf(parcel)]);
/** A parcel saved on an order ("tres-grand" was the 5 kg one before the brackets). */
const parcelNamed = (name?: string | null) => PARCELS.find((p) => p.name === name) ?? (name === 'tres-grand' ? PARCELS[4] : PARCELS[1]);

type Delivery = (typeof DELIVERIES)[number];
type Listing = {
  id: number; seller_id: string; title: string; price: number | string; photos: string[] | null; status: string;
  type?: string; count?: number | null; category?: string | null; parcel_size?: ParcelSize | null;
};
/** The Mondial Relay point the buyer picked, and a home address for Colissimo. */
type Relay = { code: string; name: string; street: string; zip: string; city: string };
type ShipAddress = { name: string; street: string; zip: string; city: string };
type Order = {
  id: string; group_id: string; listing_id: number | null; buyer_id: string; seller_id: string; title: string; photo: string | null;
  price: number | string; shipping: number | string; commission: number | string; delivery: Delivery; address: string;
  status: 'pending' | 'paid' | 'shipped' | 'received' | 'cancelled'; stripe_session_id: string | null;
  payment_intent: string | null; charge_id: string | null; transfer_id: string | null;
  parcel_size?: string | null; relay?: Relay | null; ship_address?: ShipAddress | null;
  shipping_order_id?: string | null; tracking_number?: string | null; tracking_url?: string | null; tracking_status?: string | null; label_error?: string | null;
  /** Part of the price and shipping paid from the buyer's porte-monnaie (supabase/schema-13-porte-monnaie.sql). */
  wallet_amount?: number | string | null; wallet_transfer_id?: string | null; paid_at?: string | null; created_at?: string;
};
type Profile ={ first_name?: string; last_name?: string; phone?: string; street?: string; zip?: string; city?: string };

/** Size of one listing's parcel, guessed when the seller didn't say (listings from before). */
function listingSize(l: Listing): ParcelSize {
  if (l.parcel_size && SIZES.includes(l.parcel_size)) return l.parcel_size;
  if (l.category === 'chaussures') return 'moyen';
  if (l.type === 'lot') return (l.count ?? 0) >= 6 ? 'grand' : 'moyen';
  return 'petit';
}
/** One parcel for all of a seller's articles: the smallest bracket their weights fit in, null over 10 kg. */
function parcelFor(listings: Listing[]): Parcel | null {
  const weight = listings.reduce((n, l) => n + SIZE_KG[listingSize(l)], 0);
  return PARCELS.find((p) => p.weight >= weight) ?? null;
}
/** A French mobile number as carriers want it ("+33612345678"), or null: they text the buyer when the parcel arrives. */
export function mobile(phone: string | null | undefined) {
  const m = /^(?:\+33|0033|0)([67]\d{8})$/.exec((phone ?? '').replace(/[\s.()-]/g, ''));
  return m ? `+33${m[1]}` : null;
}
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
function cleanRelay(v: unknown): Relay | null {
  const r = (v ?? {}) as Record<string, unknown>;
  const relay = { code: text(r.code, 40), name: text(r.name, 120), street: text(r.street, 160), zip: text(r.zip, 10), city: text(r.city, 80) };
  return relay.code && relay.name && /^\d{5}$/.test(relay.zip) && relay.city ? relay : null;
}
function cleanAddress(v: unknown): ShipAddress | null {
  const a = (v ?? {}) as Record<string, unknown>;
  const ship = { name: text(a.name, 80), street: text(a.street, 160), zip: text(a.zip, 10), city: text(a.city, 80) };
  return ship.name && ship.street.length >= 3 && /^\d{5}$/.test(ship.zip) && ship.city ? ship : null;
}
/** "Marie Dupont" → first and last name, as carriers print them. */
function splitName(full: string) {
  const [first, ...rest] = full.trim().split(/\s+/);
  return rest.length ? { firstName: first, lastName: rest.join(' ') } : { firstName: '-', lastName: first || '-' };
}

// ── Boxtal ────────────────────────────────────────────────────────────────────────────────

export class BoxtalError extends Error {
  constructor(readonly status: number, readonly body: unknown) {
    super(`Boxtal ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
}
export type Boxtal = {
  test: boolean;
  get: (path: string, query?: Record<string, string>) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  post: (path: string, body: unknown) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  del?: (path: string) => Promise<unknown>;
};
/** Boxtal's temporary token, kept between calls while it's valid (an instance of the function serves many calls). */
let boxtalToken: { value: string; until: number; keys: string } | null = null;

/**
 * Boxtal's API v3. Each call carries a temporary token ("Bearer"); the application's keys only get that token,
 * from /iam/account-app/token (basic auth: accessKey:secretKey). Null until the keys are in the secrets.
 */
export function boxtalClient(): Boxtal | null {
  const key = Deno.env.get('BOXTAL_ACCESS_KEY')?.trim(), secret = Deno.env.get('BOXTAL_SECRET_KEY')?.trim();
  if (!key || !secret) return null;
  const base = (Deno.env.get('BOXTAL_API_URL')?.trim() || 'https://api.boxtal.build').replace(/\/$/, '');
  const keys = `${base} ${key}`;
  const token = async (fresh: boolean) => {
    if (!fresh && boxtalToken?.keys === keys && boxtalToken.until > Date.now()) return boxtalToken.value;
    const res = await fetch(`${base}/iam/account-app/token`, { method: 'POST', headers: { Authorization: `Basic ${btoa(`${key}:${secret}`)}`, Accept: 'application/json' } });
    const json = await res.json().catch(() => null);
    if (!res.ok || typeof json?.accessToken !== 'string') throw new BoxtalError(res.status, { step: 'token', answer: json });
    // A little before it expires, to be safe.
    boxtalToken = { value: json.accessToken, until: Date.now() + Math.max(60, (Number(json.expiresIn) || 3600) - 120) * 1000, keys };
    return boxtalToken.value;
  };
  const call = async (method: string, path: string, query?: Record<string, string>, body?: unknown, again = false): Promise<unknown> => {
    const res = await fetch(`${base}${path}${query ? `?${new URLSearchParams(query)}` : ''}`, {
      method,
      headers: { Authorization: `Bearer ${await token(again)}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // The token was refused (expired early, keys changed): a new one, once. Nothing was done with the refused call.
    if (res.status === 401 && !again) return call(method, path, query, body, true);
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new BoxtalError(res.status, json);
    return json;
  };
  return { test: !base.includes('api.boxtal.com'), get: (p, q) => call('GET', p, q), post: (p, b) => call('POST', p, undefined, b), del: (p) => call('DELETE', p) };
}
const RELAY_OFFER = () => Deno.env.get('BOXTAL_RELAY_OFFER') ?? 'MONR-CpourToi';
const HOME_OFFER = () => Deno.env.get('BOXTAL_HOME_OFFER') ?? 'POFR-ColissimoAccess';
/** How long a call that started ordering a label keeps the parcel to itself (see claimParcel). */
const LABEL_CLAIM_MS = 2 * 60_000;
/** Stripe's smallest card payment in euros: when the porte-monnaie almost covers a purchase, the card pays at least this. */
const CARD_MIN = 50;
/** A Stripe page stays open 30 minutes: until then, its porte-monnaie part is promised (not withdrawable, not spendable). */
const WALLET_HOLD_MS = 40 * 60_000;
/** The seller has this long after the payment to drop the parcel off; then the buyer may call the order off. */
const LATE_MS = 7 * 24 * 3600_000;
/** Tracking statuses once the seller has dropped the parcel. */
const ON_ITS_WAY = ['SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_ATTEMPT', 'REACHED_DELIVERY_PICKUP_POINT', 'DELIVERED'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
/** A message the app shows as is. */
class Refusal extends Error {}

const cents = (euros: number) => Math.round(euros * 100);
const round2 = (n: number) => Math.round(n * 100) / 100;
const euros = (n: number) => `${n.toFixed(2).replace('.', ',')} €`;
/** Where parents write when something goes wrong. The e-mails themselves can't be answered. */
const CLAIM_EMAIL = 'reclamation@pimou.fr';
const claimLink = `<a href="mailto:${CLAIM_EMAIL}" style="color:#b2622d;">${CLAIM_EMAIL}</a>`;

/** Platforms must remind sellers of their tax and social duties at each sale (article 242 bis du CGI). */
const TAX_NOTE = "Impôts : vendre tes propres affaires d'occasion n'est en principe pas imposable. Acheter pour revendre, ou vendre très souvent, peut être une activité à déclarer. Plus d'informations sur <a href=\"https://www.impots.gouv.fr\" style=\"color:#8a8070;\">impots.gouv.fr</a> et <a href=\"https://www.urssaf.fr\" style=\"color:#8a8070;\">urssaf.fr</a>.";

const escapeHtml = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export type SendMail = (to: string, subject: string, html: string) => Promise<void>;

/** Through Resend, from a no-reply address (no mailbox behind it). Without a RESEND_API_KEY secret, no e-mail is sent. */
export const resendMail: SendMail = async (to, subject, html) => {
  const key = Deno.env.get('RESEND_API_KEY');
  if (!key) return;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Pimou <ne-pas-repondre@pimou.fr>', to: [to], subject, html }),
  });
  if (!res.ok) console.error('Resend', res.status, await res.text());
};

/** Same look as the account e-mails (supabase/emails). `paragraphs` and `note` are already HTML-escaped. */
function mailHtml(title: string, paragraphs: string[], cta: { label: string; url: string }, note?: string) {
  return `<!doctype html><html lang="fr"><body style="margin:0;padding:0;background:#f5ead8;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5ead8;padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#f9f4ed;border-radius:28px;padding:32px 28px;font-family:Helvetica,Arial,sans-serif;color:#201e1d;">
<tr><td align="center" style="padding-bottom:8px;"><img src="${APP_URL}email-logo.png" width="140" alt="Pimou" style="display:block;width:140px;height:auto;border:0;"></td></tr>
<tr><td style="font-size:24px;font-weight:bold;line-height:1.3;padding:8px 0 12px;">${title}</td></tr>
<tr><td style="font-size:16px;line-height:1.55;color:#474238;">${paragraphs.map((p) => `<p style="margin:0 0 12px;">${p}</p>`).join('')}</td></tr>
<tr><td align="center" style="padding:12px 0 20px;"><a href="${cta.url}" style="display:inline-block;background:#b2622d;color:#f9f4ed;text-decoration:none;font-weight:bold;font-size:17px;padding:16px 30px;border-radius:999px;">${cta.label}</a></td></tr>
<tr><td style="font-size:13px;line-height:1.5;color:#645c50;">À très vite,<br>L'équipe Pimou 🌱</td></tr>
<tr><td style="height:20px;line-height:20px;font-size:0;">&nbsp;</td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#8a8070;padding-top:16px;border-top:1px solid #e8dcc8;">${note ? `${note}<br><br>` : ''}Cet e-mail est envoyé automatiquement : merci de ne pas y répondre. Un souci avec une commande ? Écris à ${claimLink} en indiquant l'article concerné.</td></tr>
</table></td></tr></table></body></html>`;
}

export function makeHandler(stripe: Stripe, admin: SupabaseClient, sendMail: SendMail = resendMail, boxtal: Boxtal | null = boxtalClient()) {
  /** E-mail a parent about one of their orders. Never blocks or breaks the payment itself. */
  async function mailTo(userId: string, subject: string, paragraphs: string[], cta: { label: string; url: string }, note?: string) {
    try {
      const { data } = await admin.auth.admin.getUserById(userId);
      const to = data?.user?.email;
      if (to) await sendMail(to, subject, mailHtml(escapeHtml(subject), paragraphs, cta, note));
    } catch (e) {
      console.error('mail', e);
    }
  }
  async function displayName(userId: string) {
    const { data } = await admin.from('public_profiles').select('display_name').eq('id', userId).maybeSingle();
    return (data?.display_name as string | undefined) || 'Un parent';
  }

  // ── Sellers ───────────────────────────────────────────────────────────────────────────

  async function payoutAccount(user: User) {
    const { data } = await admin.from('payout_accounts').select('*').eq('user_id', user.id).maybeSingle();
    if (data) return data as { stripe_account_id: string; ready: boolean };
    // The seller's Stripe account, where Pimou sends their money; Stripe collects the identity checks.
    // (Stripe's lighter "recipient" agreement isn't available for a French platform paying French sellers.)
    const account = await stripe.accounts.create({
      type: 'express',
      country: 'FR',
      email: user.email,
      business_type: 'individual',
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
      business_profile: {
        mcc: '5931', // used merchandise and second-hand stores
        product_description: "Vente de vêtements d'enfants d'occasion entre particuliers sur Pimou",
        url: APP_URL,
      },
      metadata: { pimou_user: user.id },
    });
    await keepInWallet(account);
    const row = { user_id: user.id, stripe_account_id: account.id, ready: false };
    const { error } = await admin.from('payout_accounts').insert(row);
    if (error) throw error;
    return row;
  }

  /**
   * The porte-monnaie: the money of a parent's sales stays on their own Stripe account until they withdraw it
   * (payouts "manual", only when they ask) or spend it on Pimou. Pimou never holds it.
   */
  async function keepInWallet(a: Stripe.Account) {
    if (a.settings?.payouts?.schedule?.interval === 'manual') return true;
    try {
      await stripe.accounts.update(a.id, { settings: { payouts: { schedule: { interval: 'manual' } } } });
      return true;
    } catch (e) {
      console.error('manual payouts', a.id, e);
      return false;
    }
  }

  async function refreshSeller(user: User) {
    const acc = await payoutAccount(user);
    const a = await stripe.accounts.retrieve(acc.stripe_account_id);
    await keepInWallet(a);
    const ready = !!a.payouts_enabled && a.capabilities?.transfers === 'active';
    if (ready !== acc.ready) await admin.from('payout_accounts').update({ ready, updated_at: new Date().toISOString() }).eq('user_id', user.id);
    return { ready, submitted: !!a.details_submitted };
  }

  // ── Porte-monnaie ─────────────────────────────────────────────────────────────────────

  async function walletAccount(userId: string) {
    const { data } = await admin.from('payout_accounts').select('stripe_account_id, ready').eq('user_id', userId).maybeSingle();
    return data as { stripe_account_id: string; ready: boolean } | null;
  }
  /** In cents: usable now, and on its way (a few days, until the buyer's bank has confirmed the payment). */
  async function balanceOf(account: string) {
    const b = await stripe.balance.retrieve({}, { stripeAccount: account });
    const eur = (list?: { amount: number; currency: string }[]) => (list ?? []).filter((x) => x.currency === 'eur').reduce((n, x) => n + x.amount, 0);
    return { available: eur(b.available), pending: eur(b.pending) };
  }
  /** In cents: promised to purchases whose card page is still open (taken once the card is paid). */
  async function reservedOf(userId: string, exceptSession?: string) {
    const since = new Date(Date.now() - WALLET_HOLD_MS).toISOString();
    const { data } = await admin.from('orders').select('wallet_amount, stripe_session_id').eq('buyer_id', userId).eq('status', 'pending').gt('wallet_amount', 0).gte('created_at', since);
    return ((data ?? []) as Order[]).filter((o) => o.stripe_session_id !== exceptSession).reduce((n, o) => n + cents(Number(o.wallet_amount)), 0);
  }
  /** One line of a parent's history, in words. Never in the way of the money itself. */
  async function movement(userId: string, amount: number, kind: 'sale' | 'purchase' | 'refund' | 'withdrawal', label: string, orderId?: string | null, stripeId?: string | null) {
    try {
      const { error } = await admin.from('wallet_movements').insert({ user_id: userId, amount: round2(amount), kind, label, order_id: orderId ?? null, stripe_id: stripeId ?? null });
      if (error) console.error('wallet movement', error.message);
    } catch (e) {
      console.error('wallet movement', e);
    }
  }
  /**
   * In cents: the seller's part of sales not received yet. It is in their porte-monnaie since the payment (paySeller),
   * locked until the buyer confirms reception: neither withdrawable nor spendable. What came from the buyer's card is
   * pending there as long as that payment is on Pimou's side; what came from the buyer's porte-monnaie is available.
   */
  async function heldOf(userId: string) {
    const { data } = await admin.from('orders').select('price, commission, wallet_amount, charge_id, transfer_id, wallet_transfer_id')
      .eq('seller_id', userId).in('status', ['paid', 'shipped']);
    const ready = new Map<string, boolean>();
    let available = 0, pending = 0;
    const transfers: string[] = [];
    for (const o of (data ?? []) as Order[]) {
      const due = cents(Number(o.price) - Number(o.commission));
      const fromWallet = Math.min(due, cents(Number(o.wallet_amount ?? 0)));
      if (o.wallet_transfer_id) { available += fromWallet; transfers.push(o.wallet_transfer_id); }
      if (!o.transfer_id || o.transfer_id === o.wallet_transfer_id || due - fromWallet <= 0) continue;
      transfers.push(o.transfer_id);
      if (o.charge_id && !ready.has(o.charge_id)) ready.set(o.charge_id, await chargeReady(o.charge_id));
      if (!o.charge_id || ready.get(o.charge_id)) available += due - fromWallet;
      else pending += due - fromWallet;
    }
    return { total: available + pending, available, pending, transfers };
  }
  /** Are a card payment's funds available yet? (Its transfers become available in the porte-monnaie the same day.) */
  async function chargeReady(chargeId: string) {
    try {
      const c = await stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] });
      const bt = c.balance_transaction as Stripe.BalanceTransaction | string | null;
      return !bt || typeof bt === 'string' || bt.available_on * 1000 <= Date.now();
    } catch (e) {
      // Unknown: counted as available, so the locked money is never taken for usable money.
      console.error('charge', chargeId, e);
      return true;
    }
  }
  /** In cents: what a parent can withdraw or spend now (not locked by a sale on its way, not promised to a purchase). */
  async function spendableOf(userId: string, account: string, exceptSession?: string) {
    const [{ available }, reserved, held] = await Promise.all([balanceOf(account), reservedOf(userId, exceptSession), heldOf(userId)]);
    return { spendable: Math.max(0, available - held.available - reserved), held };
  }

  /**
   * Take an amount (cents) from a parent's porte-monnaie for a purchase. The money there came from Pimou's transfers
   * (their sales): Pimou takes part of them back, oldest first, never those of sales still on their way. All or nothing.
   */
  async function takeFromWallet(userId: string, amount: number, key: string, session?: string) {
    const acc = await walletAccount(userId);
    if (!acc) throw new Error('no porte-monnaie');
    const { spendable, held } = await spendableOf(userId, acc.stripe_account_id, session);
    if (spendable < amount) throw new Error(`porte-monnaie short: ${spendable} < ${amount}`);
    const locked = new Set(held.transfers);
    const { data } = await stripe.transfers.list({ destination: acc.stripe_account_id, limit: 100 });
    let taken = 0;
    try {
      for (const t of [...data].filter((x) => !locked.has(x.id)).sort((x, y) => x.created - y.created)) {
        const room = t.amount - (t.amount_reversed ?? 0);
        if (taken >= amount || room <= 0) continue;
        const take = Math.min(room, amount - taken);
        await stripe.transfers.createReversal(t.id, { amount: take, metadata: { pimou: key } }, { idempotencyKey: `${key}-${t.id}` });
        taken += take;
      }
      if (taken < amount) throw new Error(`porte-monnaie: only ${taken} of ${amount} found in transfers`);
    } catch (e) {
      if (taken > 0) await giveToWallet(userId, taken, `${key}-undo`);
      throw e;
    }
  }
  /** Money (cents) back into a parent's porte-monnaie. */
  async function giveToWallet(userId: string, amount: number, key: string) {
    const acc = await walletAccount(userId);
    if (!acc) throw new Error('no porte-monnaie');
    return stripe.transfers.create({ amount, currency: 'eur', destination: acc.stripe_account_id, metadata: { pimou: key } }, { idempotencyKey: key });
  }

  /** What the porte-monnaie screen shows (euros). */
  async function walletInfo(user: User) {
    const { data: moves } = await admin.from('wallet_movements').select('amount, kind, label, order_id, created_at')
      .eq('user_id', user.id).order('created_at', { ascending: false }).limit(30);
    const movements = ((moves ?? []) as { amount: number | string }[]).map((m) => ({ ...m, amount: Number(m.amount) }));
    const acc = await walletAccount(user.id);
    if (!acc) return { account: false, ready: false, available: 0, pending: 0, held: 0, reserved: 0, spendable: 0, movements };
    const [{ available, pending }, reserved, held] = await Promise.all([balanceOf(acc.stripe_account_id), reservedOf(user.id), heldOf(user.id)]);
    // The money of sales on their way is shown apart: it isn't usable yet.
    const free = Math.max(0, available - held.available);
    return {
      account: true, ready: acc.ready, available: free / 100, pending: Math.max(0, pending - held.pending) / 100, held: held.total / 100,
      reserved: reserved / 100, spendable: Math.max(0, free - reserved) / 100, movements,
    };
  }

  /** Everything usable goes to the parent's bank account. */
  async function withdraw(user: User) {
    const acc = await walletAccount(user.id);
    if (!acc) throw new Refusal("Ton porte-monnaie est vide : l'argent de tes ventes y arrive quand l'acheteur confirme la réception.");
    const a = await stripe.accounts.retrieve(acc.stripe_account_id);
    if (!a.payouts_enabled) throw new Refusal("Termine d'abord la vérification de ton compte de paiement (bouton « Reprendre »).");
    if (!(await keepInWallet(a))) throw new Refusal("Le retrait n'est pas disponible pour le moment : écris à reclamation@pimou.fr.");
    // Never the money of sales still on their way: it stays locked until their buyers confirm reception.
    const { spendable: amount } = await spendableOf(user.id, acc.stripe_account_id);
    if (amount < 100) throw new Refusal(amount > 0 ? 'Il faut au moins 1 € disponible pour faire un retrait.' : "Rien à retirer pour l'instant.");
    const payout = await stripe.payouts.create({ amount, currency: 'eur', metadata: { pimou_user: user.id } },
      { stripeAccount: acc.stripe_account_id, idempotencyKey: `withdraw-${user.id}-${amount}-${Math.floor(Date.now() / 60_000)}` });
    await movement(user.id, -amount / 100, 'withdrawal', 'Retrait vers ton compte bancaire', null, payout.id);
    return { amount: amount / 100, arrival: payout.arrival_date ?? null, wallet: await walletInfo(user) };
  }

  // ── Orders ────────────────────────────────────────────────────────────────────────────

  /** Price agreed in the chat (the last word on price is an "accept"), else the listed price. */
  async function agreedPrice(listing: Listing, buyerId: string) {
    const listed = Number(listing.price);
    const { data: conv } = await admin.from('conversations').select('id').eq('listing_id', listing.id).eq('buyer_id', buyerId).maybeSingle();
    if (!conv) return listed;
    const { data: last } = await admin.from('messages').select('kind, amount').eq('conversation_id', conv.id)
      .neq('kind', 'text').order('created_at', { ascending: false }).limit(1).maybeSingle();
    const amount = Number(last?.amount);
    return last?.kind === 'accept' && amount > 0 && amount <= listed ? amount : listed;
  }

  async function checkout(user: User, body: { listingIds?: unknown; delivery?: unknown; address?: unknown; relay?: unknown; shipAddress?: unknown; fromApp?: unknown; useWallet?: unknown }) {
    const delivery = body.delivery as Delivery;
    if (!DELIVERIES.includes(delivery)) throw new Refusal('Choisis un mode de livraison');
    const ids = [...new Set(Array.isArray(body.listingIds) ? body.listingIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [])].slice(0, MAX_ITEMS);
    if (!ids.length) throw new Refusal('Ton panier est vide');
    const ship = delivery === 'domicile' ? cleanAddress(body.shipAddress) : null;
    // (Older app versions send the address as one line.)
    const address = ship ? `${ship.name}, ${ship.street}, ${ship.zip} ${ship.city}` : text(body.address, 300);
    if (delivery === 'domicile' && address.length < 8) throw new Refusal('Indique ton adresse de livraison');
    const relay = delivery === 'relais' ? cleanRelay(body.relay) : null;
    if (delivery === 'relais' && boxtal && !relay) throw new Refusal('Choisis ton point relais');
    if (delivery !== 'main' && boxtal && !mobile((await contactOf(user.id)).phone)) {
      throw new Refusal("Ajoute ton numéro de portable : le transporteur t'envoie un SMS quand ton colis arrive.");
    }

    const { data, error } = await admin.from('listings').select('*').in('id', ids);
    if (error) throw error;
    const listings = (data ?? []) as Listing[];
    for (const id of ids) {
      const l = listings.find((x) => x.id === id);
      if (!l || l.status !== 'active') throw new Refusal(`« ${l?.title ?? 'Un article'} » n'est plus disponible`);
      if (l.seller_id === user.id) throw new Refusal('Tu ne peux pas acheter ta propre annonce');
    }
    // Every seller must be able to receive their money.
    const sellerIds = [...new Set(listings.map((l) => l.seller_id))];
    const { data: accounts } = await admin.from('payout_accounts').select('user_id, ready').in('user_id', sellerIds);
    const notReady = sellerIds.filter((id) => !accounts?.some((a) => a.user_id === id && a.ready));
    if (notReady.length) {
      const { data: names } = await admin.from('public_profiles').select('id, display_name').in('id', notReady);
      const who = (names ?? []).map((n) => n.display_name).join(', ') || 'Ce vendeur';
      throw new Refusal(`${who} n'a pas encore activé ses paiements : écris-lui pour le prévenir.`);
    }

    const group = crypto.randomUUID();
    // One parcel per seller, sized for all of their articles; its shipping is counted on their first article.
    const parcelOf = new Map(sellerIds.map((id) => [id, parcelFor(listings.filter((l) => l.seller_id === id))]));
    if (delivery !== 'main' && [...parcelOf.values()].some((p) => !p)) {
      throw new Refusal("Trop d'articles du même vendeur pour un seul colis (plus de 10 kg) : partage ta commande en deux.");
    }
    const charged = new Set<string>();
    const rows: Omit<Order, 'id' | 'status' | 'stripe_session_id' | 'payment_intent' | 'charge_id' | 'transfer_id'>[] = [];
    for (const l of listings) {
      const price = await agreedPrice(l, user.id);
      const parcel = parcelOf.get(l.seller_id) ?? PARCELS[0];
      const shipping = charged.has(l.seller_id) ? 0 : shippingPrice(delivery, parcel);
      charged.add(l.seller_id);
      rows.push({
        group_id: group, listing_id: l.id, buyer_id: user.id, seller_id: l.seller_id, title: l.title, photo: l.photos?.[0] ?? null,
        price, shipping, commission: round2(price * COMMISSION), delivery, address: delivery === 'domicile' ? address : '',
        ...(delivery === 'main' ? {} : { parcel_size: parcel.name, relay, ship_address: ship }),
      });
    }

    // The porte-monnaie pays first (what isn't promised elsewhere), the card the rest: at least 0,50 €, Stripe's minimum.
    const total = rows.reduce((n, r) => n + cents(Number(r.price) + Number(r.shipping)), 0);
    let fromWallet = 0;
    if (body.useWallet === true) {
      const acc = await walletAccount(user.id);
      if (acc) {
        const { spendable } = await spendableOf(user.id, acc.stripe_account_id);
        fromWallet = Math.min(spendable, total);
        if (fromWallet < total && total - fromWallet < CARD_MIN) fromWallet = Math.max(0, total - CARD_MIN);
      }
    }
    if (fromWallet > 0) {
      // Each article knows its part (for a refund, and to pay its seller).
      let left = fromWallet;
      for (const r of rows) {
        const part = Math.min(left, cents(Number(r.price) + Number(r.shipping)));
        r.wallet_amount = part / 100;
        left -= part;
      }
    }
    if (fromWallet > 0 && fromWallet === total) {
      // All from the porte-monnaie: no Stripe page, the purchase is done right away.
      const sessionId = `wallet_${group}`;
      const { data: inserted, error: insertError } = await admin.from('orders').insert(rows.map((r) => ({ ...r, stripe_session_id: sessionId }))).select('*');
      if (insertError) throw insertError;
      const done = await finishPayment((inserted ?? []) as Order[], null);
      return { sessionId, paid: true, status: done.status };
    }

    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = rows.map((r) => ({
      quantity: 1,
      price_data: { currency: 'eur', unit_amount: cents(Number(r.price)), product_data: { name: r.title, ...(r.photo ? { images: [r.photo] } : {}) } },
    }));
    for (const r of rows.filter((x) => Number(x.shipping) > 0)) {
      lineItems.push({
        quantity: 1,
        price_data: { currency: 'eur', unit_amount: cents(Number(r.shipping)), product_data: { name: `${DELIVERY_LABEL[delivery]} · colis ${r.parcel_size}` } },
      });
    }

    // The porte-monnaie part shows on Stripe's page as a discount; it's taken from the porte-monnaie once the card is paid.
    const coupon = fromWallet > 0
      ? await stripe.coupons.create({ amount_off: fromWallet, currency: 'eur', duration: 'once', max_redemptions: 1, name: 'Porte-monnaie Pimou', metadata: { pimou_group: group } })
      : null;
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      locale: 'fr',
      customer_email: user.email,
      line_items: lineItems,
      ...(coupon ? { discounts: [{ coupon: coupon.id }] } : {}),
      payment_intent_data: { transfer_group: group, metadata: { pimou_group: group } },
      metadata: { pimou_group: group, pimou_buyer: user.id },
      // From the phone app, the Stripe page opens in a browser: the page it ends on just says to go back to the app.
      success_url: `${APP_URL}paid?session_id={CHECKOUT_SESSION_ID}${body.fromApp ? '&app=1' : ''}`,
      cancel_url: `${APP_URL}cart?cancelled=1${body.fromApp ? '&app=1' : ''}`,
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
    });
    const { error: insertError } = await admin.from('orders').insert(rows.map((r) => ({ ...r, stripe_session_id: session.id })));
    if (insertError) throw insertError;
    return { url: session.url, sessionId: session.id };
  }

  /** Once Stripe says a Checkout is paid: claim the articles, refund any sold to someone else meanwhile. */
  async function settle(sessionId: string, buyerId: string) {
    const { data } = await admin.from('orders').select('*').eq('stripe_session_id', sessionId).eq('buyer_id', buyerId);
    const orders = (data ?? []) as Order[];
    if (!orders.some((o) => o.status === 'pending')) return { status: orders.every((o) => o.status === 'cancelled') ? 'cancelled' : 'paid', orders };
    // Paid in full from the porte-monnaie, no Stripe page: finish what a call stopped half-way didn't.
    if (sessionId.startsWith('wallet_')) return finishPayment(orders, null);

    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
    if (session.status === 'expired') {
      // Nothing was taken from the porte-monnaie: its part is only taken once the card is paid.
      await admin.from('orders').update({ status: 'cancelled' }).eq('stripe_session_id', sessionId).eq('status', 'pending');
      return { status: 'cancelled', orders: orders.map((o) => ({ ...o, status: 'cancelled' as const })) };
    }
    if (session.payment_status !== 'paid') return { status: 'pending', orders };

    const pi = session.payment_intent as Stripe.PaymentIntent;
    const charge = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id ?? null;
    return finishPayment(orders, { pi: pi.id, charge });
  }

  /**
   * The buyer has paid, by card, from the porte-monnaie or both: each article is claimed, or everything paid for it goes
   * back (the card part to the card, the rest to the porte-monnaie) if someone else bought it meanwhile.
   */
  async function finishPayment(orders: Order[], card: { pi: string; charge: string | null } | null) {
    const now = new Date().toISOString();
    const out: Order[] = [];
    for (const o of orders) {
      if (o.status !== 'pending') { out.push(o); continue; }
      // The app may ask twice at once (payment page + background check): only one of them handles
      // each order. Stamping paid_at on a pending order is the atomic "I'm on it".
      const { data: mine } = await admin.from('orders').update({ paid_at: now }).eq('id', o.id).eq('status', 'pending').is('paid_at', null).select('id');
      if (!mine?.length) { out.push(await settledElsewhere(o)); continue; }
      const walletPart = cents(Number(o.wallet_amount ?? 0));
      const cardPart = cents(Number(o.price) + Number(o.shipping)) - walletPart;
      const paidWith = { payment_intent: card?.pi ?? null, charge_id: card?.charge ?? null };
      const cancel = async () => {
        if (card && cardPart > 0) await stripe.refunds.create({ payment_intent: card.pi, amount: cardPart, metadata: { pimou_order: o.id } }, { idempotencyKey: `refund-${o.id}` });
        // payment_intent and paid_at kept: they tell the app this one was paid, then refunded.
        const patch = { status: 'cancelled' as const, ...paidWith, paid_at: now };
        await admin.from('orders').update(patch).eq('id', o.id);
        out.push({ ...o, ...patch });
      };
      // The porte-monnaie part is taken now. Gone meanwhile (it was promised, so it shouldn't): the purchase is undone.
      if (walletPart > 0) {
        try {
          await takeFromWallet(o.buyer_id, walletPart, `wallet-${o.id}`, o.stripe_session_id ?? undefined);
        } catch (e) {
          console.error('porte-monnaie', o.id, e);
          await cancel();
          continue;
        }
        await movement(o.buyer_id, -walletPart / 100, 'purchase', `Achat « ${o.title} »`, o.id);
      }
      // Atomic: only one buyer can turn the listing from active to sold.
      const { data: claimed } = await admin.from('listings').update({ status: 'sold' }).eq('id', o.listing_id).eq('status', 'active').select('id');
      if (claimed?.length) {
        const patch: Partial<Order> = { status: 'paid' as const, ...paidWith, paid_at: now };
        await admin.from('orders').update(patch).eq('id', o.id);
        // The seller's part goes to their porte-monnaie now, locked until reception. If it can't, it goes at reception.
        try {
          const sent = await paySeller({ ...o, ...patch } as Order);
          await admin.from('orders').update(sent).eq('id', o.id);
          Object.assign(patch, sent);
        } catch (e) {
          console.error('pay seller', o.id, e);
        }
        out.push({ ...o, ...patch });
        const buyer = escapeHtml(await displayName(o.buyer_id));
        await mailTo(o.seller_id, `Tu as vendu « ${o.title} » sur Pimou 🎉`, [
          `Bonne nouvelle : ${buyer} vient d'acheter <strong>« ${escapeHtml(o.title)} »</strong>. ${euros(Number(o.price) - Number(o.commission))} t'attendent dans ton porte-monnaie : ils seront débloqués dès que l'acheteur aura confirmé la réception.`,
          o.delivery === 'main'
            ? 'Fixez ensemble le lieu et l\'heure de la remise en main propre dans la messagerie de Pimou.'
            : boxtal
              ? `Ton bordereau prépayé t'attend dans l'appli : imprime-le, colle-le sur le colis et dépose-le sous 3 jours ${o.delivery === 'relais' ? 'dans un point Mondial Relay' : 'dans un bureau de poste'}.`
              : 'Prépare le colis et expédie-le sous 3 jours, puis indique-le dans l\'appli.',
        ], { label: 'Voir ma vente', url: `${APP_URL}commande/${o.id}` }, TAX_NOTE);
      } else {
        if (walletPart > 0) {
          await giveToWallet(o.buyer_id, walletPart, `wallet-back-${o.id}`);
          await movement(o.buyer_id, walletPart / 100, 'refund', `Remboursement « ${o.title} » (déjà vendu)`, o.id);
        }
        await cancel();
      }
    }
    // Paid parcels get their label (Pimou pays it with the shipping fee).
    for (const sellerId of new Set(out.filter((o) => o.status === 'paid' && o.delivery !== 'main').map((o) => o.seller_id))) {
      const labelled = await createLabel(out.filter((o) => o.seller_id === sellerId && o.status === 'paid'));
      for (const l of labelled) out[out.findIndex((o) => o.id === l.id)] = l;
    }
    return { status: 'paid', orders: out };
  }

  /** Another call is settling this order: wait (briefly) for its result. */
  async function settledElsewhere(o: Order) {
    for (let i = 0; i < 10; i++) {
      const { data } = await admin.from('orders').select('*').eq('id', o.id).single();
      if (data && data.status !== 'pending') return data as Order;
      await new Promise((r) => setTimeout(r, 300));
    }
    return o;
  }

  async function orderFor(user: User, orderId: unknown, role: 'buyer' | 'seller' | 'either') {
    const { data } = await admin.from('orders').select('*').eq('id', String(orderId)).maybeSingle();
    const o = data as Order | null;
    const mine = o && (role === 'buyer' ? o.buyer_id === user.id : role === 'seller' ? o.seller_id === user.id : [o.buyer_id, o.seller_id].includes(user.id));
    if (!o || !mine) throw new Refusal('Commande introuvable');
    return o;
  }

  /** The articles of one seller in one payment: they travel in the same parcel, with one label. */
  async function parcelOf(o: Order) {
    const { data } = await admin.from('orders').select('*').eq('group_id', o.group_id).eq('seller_id', o.seller_id).in('status', ['paid', 'shipped', 'received']);
    return (data ?? []) as Order[];
  }

  /** The parcel left: the buyer is told once. */
  async function shipped(parcel: Order[]) {
    const ids = parcel.filter((o) => o.status === 'paid').map((o) => o.id);
    if (!ids.length) return parcel;
    const patch = { status: 'shipped' as const, shipped_at: new Date().toISOString() };
    const { data: moved } = await admin.from('orders').update(patch).in('id', ids).eq('status', 'paid').select('id');
    if (moved?.length) {
      const o = parcel[0], titles = parcel.map((x) => `« ${escapeHtml(x.title)} »`).join(', ');
      await mailTo(o.buyer_id, parcel.length > 1 ? 'Ton colis est en route 📦' : `« ${o.title} » est en route 📦`, [
        `${escapeHtml(await displayName(o.seller_id))} a expédié <strong>${titles}</strong>.`,
        ...(o.tracking_url ? [`Suis ton colis ici : <a href="${escapeHtml(o.tracking_url)}" style="color:#b2622d;">suivi ${o.delivery === 'relais' ? 'Mondial Relay' : 'Colissimo'}</a>.`] : []),
        'Dès que tu l\'as entre les mains, confirme la réception dans Pimou : c\'est ce qui débloque le paiement du vendeur.',
        `Un problème à la réception (colis abîmé, article différent de l'annonce) ? Ne confirme pas et écris à ${claimLink} avec des photos.`,
      ], { label: 'Voir ma commande', url: `${APP_URL}commande/${o.id}` });
    }
    return parcel.map((o) => (ids.includes(o.id) ? { ...o, ...patch } : o));
  }

  async function markShipped(user: User, orderId: unknown) {
    const o = await orderFor(user, orderId, 'seller');
    if (o.status !== 'paid') throw new Refusal(o.status === 'shipped' ? 'Déjà indiqué comme expédié' : "Cette commande n'est pas à expédier");
    const parcel = await shipped(await parcelOf(o));
    return { order: parcel.find((x) => x.id === o.id) ?? o };
  }

  // ── Labels and tracking (Boxtal) ──────────────────────────────────────────────────────

  async function contactOf(userId: string) {
    const { data: p } = await admin.from('profiles').select('first_name, last_name, phone, street, zip, city').eq('id', userId).maybeSingle();
    const { data: u } = await admin.auth.admin.getUserById(userId);
    return { ...((p ?? {}) as Profile), email: u?.user?.email ?? '' };
  }

  let contentCache: string | null = null;
  /** Boxtal's content category for children's clothes. */
  async function contentId() {
    if (contentCache) return contentCache;
    const fixed = Deno.env.get('BOXTAL_CONTENT_ID');
    if (fixed) return (contentCache = fixed);
    const res = await boxtal!.get('/shipping/v3.1/content-category', { language: 'fr' });
    const list = (res?.content ?? []) as { id: string; label: string }[];
    const hit = list.find((c) => /v[êe]tement|habill|textile/i.test(c.label ?? ''));
    if (!hit) throw new Error(`no clothing content category among ${list.map((c) => c.label).join(', ')}`);
    return (contentCache = hit.id);
  }

  /**
   * What the label really costs (Boxtal's price before VAT) next to what the buyer paid for the parcel, for Pimou to
   * check its shipping prices (supabase/schema-11-couts-bordereaux.sql). Never in the way of the label itself.
   */
  async function saveLabelCost(parcel: Order[], shippingOrderId: string, costHt: unknown) {
    const lead = parcel[0];
    const cost = Number(costHt);
    try {
      const { error } = await admin.from('label_costs').insert({
        shipping_order_id: shippingOrderId, group_id: lead.group_id, delivery: lead.delivery, parcel_size: lead.parcel_size ?? null,
        paid_by_buyer: round2(parcel.reduce((n, o) => n + Number(o.shipping), 0)), boxtal_ht: costHt == null || !Number.isFinite(cost) ? null : cost,
      });
      if (error) console.error('label cost', error.message);
    } catch (e) {
      console.error('label cost', e);
    }
  }

  /**
   * After a payment the app can ask several times at once (payment page, background check…), and Boxtal bills every
   * label it makes. So a call first claims the parcel, by stamping its first order (supabase/schema-12-un-seul-bordereau.sql):
   * only the call that stamps it orders the label. A claim left by a call that stopped half-way expires after 2 minutes.
   * Returns the parcel as it is now in the database, and whether this call has it.
   */
  async function claimParcel(parcel: Order[]) {
    const lead = parcel[0];
    const { data: rows } = await admin.from('orders').select('*').eq('group_id', lead.group_id).eq('seller_id', lead.seller_id).order('id', { ascending: true });
    const all = (rows ?? []) as Order[];
    const first = all[0]?.id ?? lead.id;
    const now = Date.now();
    const { data: stamped, error } = await admin.from('orders').update({ label_claimed_at: new Date(now).toISOString() })
      .eq('id', first).is('shipping_order_id', null)
      .or(`label_claimed_at.is.null,label_claimed_at.lt."${new Date(now - LABEL_CLAIM_MS).toISOString()}"`)
      .select('id');
    if (error) throw new Error(`label claim (has supabase/schema-12-un-seul-bordereau.sql been run?): ${error.message}`);
    return { mine: !!stamped?.length, first, now: parcel.map((o) => all.find((r) => r.id === o.id) ?? o) };
  }

  /** Order the parcel's label. A failure is written on the orders, for the seller to fix and retry; the sale itself stands. */
  async function createLabel(parcel: Order[]): Promise<Order[]> {
    const lead = parcel[0];
    if (!boxtal || !lead || lead.delivery === 'main' || parcel.some((o) => o.shipping_order_id)) return parcel;
    let claim: Awaited<ReturnType<typeof claimParcel>>;
    try {
      claim = await claimParcel(parcel);
    } catch (e) {
      // Without the claim, no label rather than maybe two.
      console.error(e);
      const patch = { label_error: `Le bordereau n'a pas pu être créé. Réessaie dans un moment ou écris à reclamation@pimou.fr.${boxtal.test ? ' (Boxtal test : lance le script SQL n°12 dans Supabase)' : ''}` };
      await admin.from('orders').update(patch).in('id', parcel.map((o) => o.id));
      return parcel.map((o) => ({ ...o, ...patch }));
    }
    // Another call is ordering it, or already has.
    if (!claim.mine || claim.now.some((o) => o.shipping_order_id)) return claim.now;
    let patch: Partial<Order>;
    try {
      const [from, to] = await Promise.all([contactOf(lead.seller_id), contactOf(lead.buyer_id)]);
      const fromPhone = mobile(from.phone), toPhone = mobile(to.phone);
      if (!fromPhone || !from.street?.trim() || !/^\d{5}$/.test(from.zip ?? '') || !from.city?.trim()) {
        throw new Refusal('Ajoute ton adresse complète et ton numéro de portable dans « Mes informations », puis touche « Créer mon bordereau ».');
      }
      if (!toPhone) throw new Refusal("Le numéro de portable de l'acheteur manque : écris-lui pour qu'il l'ajoute dans « Mes informations ».");
      const contact = (c: Profile & { email: string }, phone: string) => ({ firstName: c.first_name || '-', lastName: c.last_name || '-', email: c.email, phone });
      const where = (street: string, zip: string, city: string) => ({ street, postalCode: zip, city, countryIsoCode: 'FR' });
      const relay = lead.relay, home = lead.ship_address;
      if (lead.delivery === 'relais' && !relay) throw new Refusal("Le point relais de l'acheteur manque : écris à reclamation@pimou.fr.");
      if (lead.delivery === 'domicile' && !home) throw new Refusal("L'adresse de l'acheteur manque : écris à reclamation@pimou.fr.");
      const toLocation = lead.delivery === 'domicile' ? where(home!.street, home!.zip, home!.city)
        : to.street && to.zip && to.city ? where(to.street, to.zip, to.city) : where(relay!.street, relay!.zip, relay!.city);
      const p = parcelNamed(lead.parcel_size);
      const res = await boxtal.post('/shipping/v3.1/shipping-order', {
        shippingOfferCode: lead.delivery === 'relais' ? RELAY_OFFER() : HOME_OFFER(),
        labelType: 'PDF_A4',
        shipment: {
          externalId: lead.id,
          packages: [{
            type: 'PARCEL', weight: p.weight, length: p.length, width: p.width, height: p.height,
            value: { value: round2(parcel.reduce((n, o) => n + Number(o.price), 0)), currency: 'EUR' },
            content: { id: await contentId(), description: "Vêtements d'enfants d'occasion" },
          }],
          fromAddress: { type: 'RESIDENTIAL', contact: contact(from, fromPhone), location: where(from.street!.trim(), from.zip!, from.city!.trim()) },
          toAddress: { type: 'RESIDENTIAL', contact: home ? { ...contact(to, toPhone), ...splitName(home.name) } : contact(to, toPhone), location: toLocation },
          ...(relay ? { pickupPointCode: relay.code } : {}),
        },
      });
      const id = res?.content?.id as string | undefined;
      if (!id) throw new Error(`no shipping order id: ${JSON.stringify(res).slice(0, 300)}`);
      patch = { shipping_order_id: id, label_error: null };
      await saveLabelCost(parcel, id, res?.content?.deliveryPriceExclTax?.value);
    } catch (e) {
      console.error('label', e);
      // In test mode, Boxtal's own words help setting things up.
      const detail = boxtal.test && e instanceof BoxtalError ? ` (Boxtal test : ${JSON.stringify(e.body).slice(0, 200)})` : '';
      patch = { label_error: e instanceof Refusal ? e.message : `Le bordereau n'a pas pu être créé. Réessaie dans un moment ou écris à reclamation@pimou.fr.${detail}` };
      // No label: the next try (the seller's button, the background check) can claim the parcel right away.
      await admin.from('orders').update({ label_claimed_at: null }).eq('id', claim.first);
    }
    await admin.from('orders').update(patch).in('id', parcel.map((o) => o.id));
    return parcel.map((o) => ({ ...o, ...patch }));
  }

  /** The seller retries after fixing what was missing (phone, address…). */
  async function retryLabel(user: User, orderId: unknown) {
    const o = await orderFor(user, orderId, 'seller');
    const parcel = (await parcelOf(o)).filter((x) => x.status === 'paid');
    if (!parcel.length) throw new Refusal("Cette commande n'est pas à expédier");
    const done = await createLabel(parcel);
    const mine = done.find((x) => x.id === o.id) ?? done[0];
    if (mine.label_error) throw new Refusal(mine.label_error);
    return { order: mine };
  }

  /** A fresh link to the label PDF (Boxtal's links expire after 7 days). */
  async function labelLink(user: User, orderId: unknown) {
    const o = await orderFor(user, orderId, 'seller');
    if (!boxtal || !o.shipping_order_id) throw new Refusal("Ce bordereau n'existe pas encore.");
    try {
      const res = await boxtal.get(`/shipping/v3.1/shipping-order/${encodeURIComponent(o.shipping_order_id)}/shipping-document`);
      const doc = ((res?.content ?? []) as { type: string; url: string }[]).find((d) => d.type === 'LABEL');
      if (doc?.url) return { url: doc.url };
    } catch (e) {
      if (!(e instanceof BoxtalError && e.status === 422)) throw e;
    }
    throw new Refusal('Ton bordereau est en cours de création : réessaie dans une minute.');
  }

  /** Where the parcel is. Once dropped off, the order counts as shipped (and the buyer is told). */
  async function refreshTracking(parcel: Order[]): Promise<Order[]> {
    const lead = parcel.find((o) => o.shipping_order_id);
    if (!boxtal || !lead) return parcel;
    let t: { status?: string; trackingNumber?: string; packageTrackingUrl?: string } | undefined;
    try {
      t = (await boxtal.get(`/shipping/v3.1/shipping-order/${encodeURIComponent(lead.shipping_order_id!)}/tracking`))?.content?.[0];
    } catch (e) {
      // 422: no tracking yet.
      if (!(e instanceof BoxtalError && e.status === 422)) console.error('tracking', e);
      return parcel;
    }
    if (!t?.status) return parcel;
    const patch = { tracking_status: t.status, tracking_number: t.trackingNumber ?? null, tracking_url: t.packageTrackingUrl ?? null };
    if (parcel.some((o) => o.tracking_status !== patch.tracking_status || o.tracking_url !== patch.tracking_url)) {
      await admin.from('orders').update(patch).in('id', parcel.map((o) => o.id));
    }
    const out = parcel.map((o) => ({ ...o, ...patch }));
    return ON_ITS_WAY.includes(t.status) ? await shipped(out) : out;
  }

  async function tracking(user: User, orderId: unknown) {
    const o = await orderFor(user, orderId, 'either');
    const parcel = await refreshTracking(await parcelOf(o));
    return { order: parcel.find((x) => x.id === o.id) ?? o };
  }

  /** Relay points near the buyer where Mondial Relay can deliver. */
  async function parcelPoints(body: { postalCode?: unknown; city?: unknown }) {
    if (!boxtal) throw new Refusal("Le choix du point relais n'est pas encore disponible.");
    const postalCode = text(body.postalCode, 5), city = text(body.city, 80);
    if (!/^\d{5}$/.test(postalCode)) throw new Refusal('Indique un code postal à 5 chiffres');
    const res = await boxtal.get('/shipping/v3.2/parcel-point-by-shipping-offer', {
      shippingOfferCode: RELAY_OFFER(), operationType: 'ARRIVAL', postalCode, ...(city ? { city } : {}), countryIsoCode: 'FR',
    });
    type Found = { parcelPoint?: { code?: string; name?: string; location?: { number?: string; street?: string; postalCode?: string; city?: string } }; distanceFromSearchLocation?: number };
    const points = ((res?.content ?? []) as Found[]).flatMap(({ parcelPoint: p, distanceFromSearchLocation: d }) => {
      if (!p?.code || !p.name || !p.location?.postalCode || !p.location.city) return [];
      return [{ code: String(p.code), name: p.name, street: [p.location.number, p.location.street].filter(Boolean).join(' '), zip: String(p.location.postalCode), city: p.location.city, distance: d ?? null }];
    });
    return { points: points.slice(0, 15) };
  }

  /**
   * Boxtal's real price for each parcel bracket, with Mondial Relay and Colissimo, next to what Pimou charges
   * (the page /verifier-tarifs). Test server only: each label is ordered (free there) then cancelled; for real, every
   * label ordered would be paid.
   */
  async function priceCheck(user: User) {
    if (!boxtal) throw new Refusal('Les bordereaux ne sont pas encore activés : il manque les clés Boxtal.');
    if (!boxtal.test) throw new Refusal('Seulement en mode test : en réel, chaque bordereau commandé serait payé.');
    const me = await contactOf(user.id);
    const phone = mobile(me.phone);
    if (!phone || !me.street?.trim() || !/^\d{5}$/.test(me.zip ?? '') || !me.city?.trim()) {
      throw new Refusal('Ajoute ton adresse complète et ton numéro de portable dans « Mes informations », puis réessaie.');
    }
    const { points } = await parcelPoints({ postalCode: me.zip, city: me.city });
    if (!points.length) throw new Refusal('Aucun point relais trouvé près de ton adresse.');
    const contact = { firstName: me.first_name || '-', lastName: me.last_name || '-', email: me.email, phone };
    const location = { street: me.street.trim(), postalCode: me.zip, city: me.city.trim(), countryIsoCode: 'FR' };
    const content = { id: await contentId(), description: "Vêtements d'enfants d'occasion" };
    const one = async (delivery: 'relais' | 'domicile', p: Parcel, i: number) => {
      const row = { delivery, parcel: p.name, kg: p.weight, price: SHIPPING[delivery][i] };
      try {
        const res = await boxtal!.post('/shipping/v3.1/shipping-order', {
          shippingOfferCode: delivery === 'relais' ? RELAY_OFFER() : HOME_OFFER(),
          labelType: 'PDF_A4',
          shipment: {
            externalId: `verif-tarif-${delivery}-${p.weight}kg`,
            packages: [{ type: 'PARCEL', weight: p.weight, length: p.length, width: p.width, height: p.height, value: { value: 10, currency: 'EUR' }, content }],
            fromAddress: { type: 'RESIDENTIAL', contact, location },
            toAddress: { type: 'RESIDENTIAL', contact, location },
            ...(delivery === 'relais' ? { pickupPointCode: points[0].code } : {}),
          },
        });
        const id = res?.content?.id as string | undefined;
        if (id) await boxtal!.del?.(`/shipping/v3.1/shipping-order/${encodeURIComponent(id)}`).catch((e) => console.error('price-check cancel', id, e));
        const ht = Number(res?.content?.deliveryPriceExclTax?.value);
        if (res?.content?.deliveryPriceExclTax?.value == null || !Number.isFinite(ht)) return { ...row, error: "Boxtal n'a pas donné de prix" };
        const ttc = round2(ht * 1.2);
        return { ...row, boxtalHt: ht, boxtalTtc: ttc, margin: round2(row.price - ttc) };
      } catch (e) {
        console.error('price-check', delivery, p.name, e);
        return { ...row, error: e instanceof BoxtalError ? `Boxtal : erreur ${e.status} ${JSON.stringify(e.body ?? '').slice(0, 160)}` : 'Erreur' };
      }
    };
    // Mondial Relay and Colissimo side by side, bracket after bracket.
    const [relais, domicile] = await Promise.all((['relais', 'domicile'] as const).map(async (d) => {
      const rows = [];
      for (const [i, p] of PARCELS.entries()) rows.push(await one(d, p, i));
      return rows;
    }));
    return { rows: [...relais, ...domicile] };
  }

  /**
   * Other carriers Boxtal may offer, to compare with Mondial Relay and Colissimo. Not every code is confirmed by Boxtal's
   * documentation: one Boxtal doesn't know just shows as unavailable.
   */
  const CARRIERS = [
    { code: 'MONR-CpourToi', name: 'Mondial Relay' },
    { code: 'SOGP-RelaisColis', name: 'Relais Colis' },
    { code: 'CHRP-ChronoRelais', name: 'Chronopost Relais' },
    { code: 'CHRP-Chrono2ShopDirect', name: 'Chronopost Shop2Shop' },
    { code: 'UPSE-StandardAP', name: 'UPS Access Point' },
    { code: 'UPSE-StandardAccessPoint', name: 'UPS Access Point' },
    { code: 'COPR-CoprRelaisRelaisNat', name: 'Colis Privé' },
    { code: 'POFR-ColissimoAccess', name: 'Colissimo' },
    { code: 'COPR-CoprRelaisDomicileNat', name: 'Colis Privé' },
    { code: 'UPSE-Standard', name: 'UPS' },
  ];
  /** What the buyer would pay with a label costing this much (VAT included): Stripe's share added, rounded up to x,x9. */
  const pimouPrice = (ttc: number) => round2(Math.ceil((ttc * 1.02 + 0.25 - 0.09) * 10 - 1e-6) / 10 + 0.09);

  /**
   * The price of each carrier for the three usual parcels (0,5, 1 and 2 kg), and what the buyer would pay with it
   * (the page /verifier-tarifs). Test server only, like the price check: each label is ordered, then cancelled.
   */
  async function compareCarriers(user: User) {
    if (!boxtal) throw new Refusal('Les bordereaux ne sont pas encore activés : il manque les clés Boxtal.');
    if (!boxtal.test) throw new Refusal('Seulement en mode test : en réel, chaque bordereau commandé serait payé.');
    const me = await contactOf(user.id);
    const phone = mobile(me.phone);
    if (!phone || !me.street?.trim() || !/^\d{5}$/.test(me.zip ?? '') || !me.city?.trim()) {
      throw new Refusal('Ajoute ton adresse complète et ton numéro de portable dans « Mes informations », puis réessaie.');
    }
    const contact = { firstName: me.first_name || '-', lastName: me.last_name || '-', email: me.email, phone };
    const location = { street: me.street.trim(), postalCode: me.zip, city: me.city.trim(), countryIsoCode: 'FR' };
    const content = { id: await contentId(), description: "Vêtements d'enfants d'occasion" };
    const near = async (code: string, operationType: 'ARRIVAL' | 'DEPARTURE') => {
      try {
        const res = await boxtal!.get('/shipping/v3.2/parcel-point-by-shipping-offer', { shippingOfferCode: code, operationType, postalCode: me.zip, city: me.city, countryIsoCode: 'FR' });
        return ((res?.content ?? []) as { parcelPoint?: { code?: string } }[]).find((x) => x.parcelPoint?.code)?.parcelPoint?.code ?? null;
      } catch {
        return null;
      }
    };
    const perCarrier = await Promise.all(CARRIERS.map(async (c) => {
      // A relay offer has points where the buyer collects the parcel; a home offer has none.
      const [arrival, departure] = await Promise.all([near(c.code, 'ARRIVAL'), near(c.code, 'DEPARTURE')]);
      const kind = arrival ? 'relais' as const : 'domicile' as const;
      const rows = [];
      for (const p of PARCELS.slice(0, 3)) {
        const row = { carrier: c.name, code: c.code, kind, kg: p.weight };
        const order = (dropOff: boolean) => boxtal!.post('/shipping/v3.1/shipping-order', {
          shippingOfferCode: c.code,
          labelType: 'PDF_A4',
          shipment: {
            externalId: `compare-${c.code}-${p.weight}kg`,
            packages: [{ type: 'PARCEL', weight: p.weight, length: p.length, width: p.width, height: p.height, value: { value: 10, currency: 'EUR' }, content }],
            fromAddress: { type: 'RESIDENTIAL', contact, location },
            toAddress: { type: 'RESIDENTIAL', contact, location },
            ...(arrival ? { pickupPointCode: arrival } : {}),
            ...(dropOff && departure ? { dropOffPointCode: departure } : {}),
          },
        });
        try {
          let res;
          try {
            res = await order(false);
          } catch (e) {
            // Some offers want the point where the seller drops the parcel off.
            if (!(departure && e instanceof BoxtalError && /drop/i.test(JSON.stringify(e.body ?? '')))) throw e;
            res = await order(true);
          }
          const id = res?.content?.id as string | undefined;
          if (id) await boxtal!.del?.(`/shipping/v3.1/shipping-order/${encodeURIComponent(id)}`).catch((e) => console.error('compare cancel', id, e));
          const ht = Number(res?.content?.deliveryPriceExclTax?.value);
          if (res?.content?.deliveryPriceExclTax?.value == null || !Number.isFinite(ht)) { rows.push({ ...row, error: "Boxtal n'a pas donné de prix" }); continue; }
          const ttc = round2(ht * 1.2);
          rows.push({ ...row, boxtalHt: ht, boxtalTtc: ttc, price: pimouPrice(ttc) });
        } catch (e) {
          console.error('compare', c.code, p.weight, e);
          rows.push({ ...row, error: e instanceof BoxtalError ? `Boxtal : erreur ${e.status} ${JSON.stringify(e.body ?? '').slice(0, 160)}` : 'Erreur' });
          // Unknown to Boxtal, or not for this kind of parcel: the other sizes won't do better.
          break;
        }
      }
      return rows;
    }));
    return { rows: perCarrier.flat() };
  }

  /**
   * The seller's part (price less commission) goes to their porte-monnaie, where it stays locked until the buyer
   * confirms reception (heldOf): Pimou's own balance then only holds Pimou's money (commission and shipping). What the
   * buyer paid by card is sent from that payment (available when it is); what they paid from their own porte-monnaie,
   * from Pimou's balance, where it already is. Only what is missing is sent: nothing twice when a call stopped
   * half-way, and a part taken back by an interrupted cancellation goes again.
   */
  async function paySeller(o: Order) {
    const acc = await walletAccount(o.seller_id);
    if (!acc) throw new Error(`no porte-monnaie for ${o.seller_id}`);
    const due = cents(Number(o.price) - Number(o.commission));
    const fromWallet = Math.min(due, cents(Number(o.wallet_amount ?? 0)));
    const { data: earlier } = await stripe.transfers.list({ transfer_group: o.group_id, limit: 100 });
    const ids: Record<'card' | 'wallet', string | null> = { card: null, wallet: null };
    for (const [part, amount] of [['card', due - fromWallet], ['wallet', fromWallet]] as const) {
      // (Transfers made at reception before this change have no part: the card one came from the card payment.)
      const before = earlier.filter((t) => t.metadata?.pimou_order === o.id && (t.metadata?.pimou_part ?? (t.source_transaction ? 'card' : 'wallet')) === part);
      const net = before.reduce((n, t) => n + t.amount - (t.amount_reversed ?? 0), 0);
      if (net >= amount) { ids[part] = before.find((t) => t.amount > (t.amount_reversed ?? 0))?.id ?? null; continue; }
      const t = await stripe.transfers.create({
        amount: amount - net, currency: 'eur', destination: acc.stripe_account_id, transfer_group: o.group_id,
        ...(part === 'card' && o.charge_id ? { source_transaction: o.charge_id } : {}), metadata: { pimou_order: o.id, pimou_part: part },
      }, { idempotencyKey: `${part === 'card' ? 'release' : 'release-wallet'}-${o.id}${before.length ? `-${before.length}` : ''}` });
      ids[part] = t.id;
    }
    return { transfer_id: ids.card ?? ids.wallet, wallet_transfer_id: ids.wallet };
  }

  /** The buyer has the clothes: the seller's money, locked in their porte-monnaie since the payment, is theirs. */
  async function confirmReception(user: User, orderId: unknown) {
    const o = await orderFor(user, orderId, 'buyer');
    if (o.status === 'received') return { order: o };
    if (o.status !== 'paid' && o.status !== 'shipped') throw new Refusal("Cette commande n'est pas encore payée");
    if (o.delivery !== 'main' && o.status !== 'shipped') throw new Refusal("Le vendeur n'a pas encore expédié le colis");
    const due = cents(Number(o.price) - Number(o.commission));
    // Normally already there since the payment. Paid before that was the rule, or sending it failed then: it goes now.
    const sent = await paySeller(o);
    // Only one call turns it into a reception (the buyer may tap twice).
    const patch = { status: 'received' as const, ...sent, received_at: new Date().toISOString() };
    const { data: mine } = await admin.from('orders').update(patch).eq('id', o.id).in('status', ['paid', 'shipped']).select('id');
    if (!mine?.length) {
      const { data: now } = await admin.from('orders').select('*').eq('id', o.id).single();
      if ((now as Order | null)?.status === 'received') return { order: now as Order };
      throw new Refusal("Cette commande a été annulée : l'acheteur a été remboursé.");
    }
    await movement(o.seller_id, due / 100, 'sale', `Vente « ${o.title} »`, o.id, sent.transfer_id ?? sent.wallet_transfer_id);
    await mailTo(o.seller_id, 'Ton argent est débloqué 💶', [
      `${escapeHtml(await displayName(o.buyer_id))} a bien reçu <strong>« ${escapeHtml(o.title)} »</strong>.`,
      `Les ${euros(due / 100)} de cette vente sont débloqués dans ton porte-monnaie Pimou. Tu peux les retirer vers ton compte bancaire quand tu veux, ou t'en servir pour tes achats sur Pimou. S'ils sont encore « en cours », ils seront disponibles d'ici quelques jours.`,
    ], { label: 'Voir mon porte-monnaie', url: `${APP_URL}payouts` });
    return { order: { ...o, ...patch } };
  }

  // ── Calling an order off before reception ─────────────────────────────────────────────

  /**
   * Before reception, an order can be called off: the seller can't send it, or it wasn't dropped off within 7 days of
   * the payment. The whole parcel goes (one label, one shipping fee): the seller's locked part comes back from their
   * porte-monnaie, the buyer gets everything back (the card part to the card, the porte-monnaie part to the
   * porte-monnaie), and an unused label is cancelled. Returns the orders called off and what went back where (cents).
   */
  async function refundParcel(parcel: Order[], by: 'seller' | 'buyer') {
    const done: Order[] = [];
    let toCard = 0, toWallet = 0;
    for (const o of parcel) {
      // Only one call calls an order off, and never once it's received.
      const { data: mine } = await admin.from('orders').update({ status: 'cancelled' }).eq('id', o.id).in('status', ['paid', 'shipped']).select('id');
      if (!mine?.length) continue;
      try {
        // 1. The seller's part comes back from their porte-monnaie, where it was locked.
        for (const id of new Set([o.transfer_id, o.wallet_transfer_id].filter(Boolean) as string[])) {
          const t = await stripe.transfers.retrieve(id);
          const left = t.amount - (t.amount_reversed ?? 0);
          if (left > 0) await stripe.transfers.createReversal(id, { amount: left, metadata: { pimou_order: o.id } }, { idempotencyKey: `cancel-${o.id}-${id}` });
        }
        // 2. The buyer gets everything back (what an interrupted earlier try already gave back isn't given twice).
        const walletPart = cents(Number(o.wallet_amount ?? 0));
        const cardPart = cents(Number(o.price) + Number(o.shipping)) - walletPart;
        if (cardPart > 0 && o.payment_intent) {
          const { data: refunds } = await stripe.refunds.list({ payment_intent: o.payment_intent, limit: 100 });
          const already = refunds.filter((r) => r.metadata?.pimou_order === o.id && r.metadata?.pimou_cancel && !['failed', 'canceled'].includes(r.status ?? ''))
            .reduce((n, r) => n + r.amount, 0);
          if (cardPart > already) {
            await stripe.refunds.create({ payment_intent: o.payment_intent, amount: cardPart - already, metadata: { pimou_order: o.id, pimou_cancel: by } }, { idempotencyKey: `cancel-refund-${o.id}-${already}` });
          }
          toCard += cardPart;
        }
        if (walletPart > 0) {
          const back = await walletAccount(o.buyer_id);
          const { data: given } = back ? await stripe.transfers.list({ destination: back.stripe_account_id, limit: 100 }) : { data: [] };
          if (!given.some((t) => t.metadata?.pimou === `cancel-wallet-${o.id}`)) {
            await giveToWallet(o.buyer_id, walletPart, `cancel-wallet-${o.id}`);
            await movement(o.buyer_id, walletPart / 100, 'refund', `Remboursement « ${o.title} » (commande annulée)`, o.id);
          }
          toWallet += walletPart;
        }
      } catch (e) {
        // Nothing is lost: the order stays open and can be called off again (each step is done once).
        console.error('cancel', o.id, e);
        await admin.from('orders').update({ status: o.status }).eq('id', o.id).eq('status', 'cancelled');
        throw e;
      }
      // 3. Called off by the seller before sending it: the article is for sale again. Never sent, or already on its way: off the feed.
      if (o.listing_id) await admin.from('listings').update({ status: by === 'seller' && o.status === 'paid' ? 'active' : 'removed' }).eq('id', o.listing_id).eq('status', 'sold');
      done.push({ ...o, status: 'cancelled' });
    }
    // A label never dropped off is cancelled: Boxtal doesn't bill it.
    const label = parcel.find((o) => o.shipping_order_id)?.shipping_order_id;
    if (done.length && label && boxtal?.del && parcel.every((o) => o.status === 'paid')) {
      await boxtal.del(`/shipping/v3.1/shipping-order/${label}`).catch((e: unknown) => console.error('label cancel', label, e));
    }
    return { done, toCard, toWallet };
  }

  /** "Rembourser l'acheteur" in the e-mails: where the money went back. */
  const refundWords = (toCard: number, toWallet: number) => [
    toCard ? `${euros(toCard / 100)} sur ta carte (sous quelques jours)` : '',
    toWallet ? `${euros(toWallet / 100)} dans ton porte-monnaie Pimou` : '',
  ].filter(Boolean).join(' et ');

  /** The seller calls a sale off (can't send it, the buyer asked…): the buyer is refunded at once. */
  async function cancelSale(user: User, orderId: unknown) {
    const o = await orderFor(user, orderId, 'seller');
    if (o.status !== 'paid' && o.status !== 'shipped') {
      throw new Refusal(o.status === 'received' ? "L'acheteur a confirmé la réception : la vente est définitive." : "Cette vente n'est plus en cours.");
    }
    const parcel = (await parcelOf(o)).filter((x) => x.status === 'paid' || x.status === 'shipped');
    const { done, toCard, toWallet } = await refundParcel(parcel, 'seller');
    if (done.length) {
      const titles = done.map((x) => `« ${escapeHtml(x.title)} »`).join(', ');
      await mailTo(o.buyer_id, 'Ta commande a été annulée', [
        `${escapeHtml(await displayName(o.seller_id))} a annulé la vente de <strong>${titles}</strong>.`,
        `Tu es remboursé·e en totalité : ${refundWords(toCard, toWallet)}.`,
      ], { label: 'Voir ma commande', url: `${APP_URL}commande/${o.id}` });
    }
    return { orders: done };
  }

  /** Not dropped off 7 days after the payment: the buyer may call the order off and is refunded at once. */
  async function cancelLate(user: User, orderId: unknown) {
    const o = await orderFor(user, orderId, 'buyer');
    if (o.delivery === 'main') throw new Refusal("Pour une remise en main propre, vois avec le vendeur dans la messagerie : c'est lui qui peut annuler la vente.");
    if (o.status !== 'paid') {
      throw new Refusal(o.status === 'shipped' ? "Le colis est en route : attends-le. En cas de souci, écris à reclamation@pimou.fr." : "Cette commande ne peut plus être annulée.");
    }
    const since = new Date(o.paid_at ?? o.created_at ?? Date.now()).getTime();
    if (Date.now() - since < LATE_MS) {
      const day = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', timeZone: 'Europe/Paris' }).format(new Date(since + LATE_MS));
      throw new Refusal(`Le vendeur a 7 jours pour déposer le colis : tu pourras annuler à partir du ${day} s'il ne l'a pas fait.`);
    }
    // Dropped off at the last minute? The carrier says so.
    const parcel = boxtal ? await refreshTracking(await parcelOf(o)) : await parcelOf(o);
    if (parcel.some((x) => x.status === 'shipped')) throw new Refusal('Le colis vient d\'être déposé : il est en route !');
    const { done, toCard, toWallet } = await refundParcel(parcel.filter((x) => x.status === 'paid'), 'buyer');
    if (done.length) {
      const titles = done.map((x) => `« ${escapeHtml(x.title)} »`).join(', ');
      await mailTo(o.buyer_id, 'Commande annulée et remboursée', [
        `Ta commande de <strong>${titles}</strong> est annulée : le colis n'avait pas été déposé 7 jours après ton paiement.`,
        `Tu es remboursé·e en totalité : ${refundWords(toCard, toWallet)}.`,
      ], { label: 'Voir ma commande', url: `${APP_URL}commande/${o.id}` });
      await mailTo(o.seller_id, 'Commande annulée : colis non déposé', [
        `${escapeHtml(await displayName(o.buyer_id))} a annulé sa commande de <strong>${titles}</strong> : le colis n'avait pas été déposé 7 jours après le paiement. L'acheteur a été remboursé.`,
        "L'annonce est retirée du fil. Si l'article est toujours disponible, tu peux le remettre en vente.",
      ], { label: 'Voir ma vente', url: `${APP_URL}commande/${o.id}` });
    }
    return { orders: done };
  }

  // ── Closing an account ─────────────────────────────────────────────────────────────────

  /**
   * Everything personal goes with the account (profile, passports, listings and their photos, conversations).
   * What the law makes Pimou keep stays: past orders (accounting) without the address, the CGU acceptance,
   * and, in closed_accounts, the e-mail and Stripe account (yearly tax declarations). Reviews written stay, unsigned.
   */
  async function deleteAccount(user: User) {
    // A payment left open on Stripe's page: settle it, or close it so it can't go through afterwards.
    const { data: pending } = await admin.from('orders').select('stripe_session_id').eq('buyer_id', user.id).eq('status', 'pending');
    for (const id of new Set((pending ?? []).map((r) => r.stripe_session_id).filter(Boolean)) as Set<string>) {
      if ((await settle(id, user.id)).status !== 'pending') continue;
      // Paid in the meantime, expiring fails: the second look settles it either way (paid, or cancelled).
      await stripe.checkout.sessions.expire(id).catch((e: unknown) => console.error('expire', e));
      await settle(id, user.id);
    }
    // Nobody is left waiting for an article or for their money.
    for (const side of ['buyer_id', 'seller_id']) {
      const { data: open } = await admin.from('orders').select('id').eq(side, user.id).in('status', ['paid', 'shipped']).limit(1);
      if (open?.length) {
        throw new Refusal(side === 'buyer_id'
          ? "Tu attends encore un article : confirme sa réception (ou écris à reclamation@pimou.fr en cas de problème), puis tu pourras supprimer ton compte."
          : "Tu as une vente en cours : une fois l'article reçu par l'acheteur, tu pourras supprimer ton compte.");
      }
    }
    const { data: acc } = await admin.from('payout_accounts').select('stripe_account_id').eq('user_id', user.id).maybeSingle();
    // Money left in the porte-monnaie is the parent's: it goes to their bank first.
    if (acc?.stripe_account_id) {
      const { available, pending } = await balanceOf(acc.stripe_account_id);
      if (available + pending > 0) {
        throw new Refusal(available > 0
          ? `Il reste ${euros((available + pending) / 100)} dans ton porte-monnaie : retire-les d'abord (Profil → Mon porte-monnaie), puis tu pourras supprimer ton compte.`
          : `${euros(pending / 100)} arrivent dans ton porte-monnaie d'ici quelques jours : retire-les dès qu'ils sont disponibles, puis tu pourras supprimer ton compte.`);
      }
    }
    const { error: keptError } = await admin.from('closed_accounts').upsert({ user_id: user.id, email: user.email ?? '', stripe_account_id: acc?.stripe_account_id ?? null });
    if (keptError) throw new Error(`closed_accounts: ${keptError.message}`);
    // Orders stay for the accounts, without the delivery address or the photo (the photos go below).
    await admin.from('orders').update({ address: '' }).eq('buyer_id', user.id);
    await admin.from('orders').update({ photo: null }).eq('seller_id', user.id);
    // Photos: they live in photos/<user id>/, and only the storage API may delete them.
    for (let round = 0; round < 50; round++) {
      const { data: files } = await admin.storage.from('photos').list(user.id, { limit: 100 });
      if (!files?.length) break;
      await admin.storage.from('photos').remove(files.map((f) => `${user.id}/${f.name}`));
    }
    // The rest goes with the account itself (profile, passports, listings, conversations…).
    const { error } = await admin.auth.admin.deleteUser(user.id);
    if (error) throw new Error(`deleteUser: ${error.message}`);
    return { ok: true };
  }

  // ── Entry point ───────────────────────────────────────────────────────────────────────

  return async (req: Request) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    let action = '';
    try {
      const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
      const { data: { user } } = await admin.auth.getUser(token);
      if (!user) return reply({ error: 'Connecte-toi pour continuer' }, 401);
      const body = await req.json().catch(() => ({}));
      action = String(body.action ?? '');

      switch (body.action) {
        case 'seller-onboarding': {
          const acc = await payoutAccount(user);
          const link = await stripe.accountLinks.create({
            account: acc.stripe_account_id, type: 'account_onboarding',
            refresh_url: `${APP_URL}payouts?refresh=1`, return_url: `${APP_URL}payouts?done=1`,
          });
          return reply({ url: link.url });
        }
        case 'seller-status':
          return reply(await refreshSeller(user));
        case 'seller-dashboard': {
          const acc = await payoutAccount(user);
          const link = await stripe.accounts.createLoginLink(acc.stripe_account_id);
          return reply({ url: link.url });
        }
        case 'checkout':
          return reply(await checkout(user, body));
        case 'checkout-status':
          return reply(await settle(String(body.sessionId ?? ''), user.id));
        case 'sync': {
          // Payments left half-way (app closed on the Stripe page): settle them now.
          const { data } = await admin.from('orders').select('stripe_session_id').eq('buyer_id', user.id).eq('status', 'pending');
          for (const id of new Set((data ?? []).map((r) => r.stripe_session_id).filter(Boolean))) await settle(id as string, user.id);
          // Parcels on their way: where are they? And labels that failed for want of a phone or an address: try again.
          const open: Order[] = [];
          for (const side of ['buyer_id', 'seller_id']) {
            const { data: rows } = await admin.from('orders').select('*').eq(side, user.id).in('status', ['paid', 'shipped']).neq('delivery', 'main').limit(20);
            open.push(...((rows ?? []) as Order[]));
          }
          const seen = new Set<string>();
          for (const o of open) {
            const key = `${o.group_id}/${o.seller_id}`;
            if (seen.has(key) || seen.size >= 10) continue;
            seen.add(key);
            const parcel = await parcelOf(o);
            if (!o.shipping_order_id && o.label_error && o.seller_id === user.id) await createLabel(parcel.filter((x) => x.status === 'paid'));
            else await refreshTracking(parcel);
          }
          // The app shows its "mode test" hints (test cards…) only while Stripe runs with a test key.
          return reply({ ok: true, test: !/^(sk|rk)_live_/.test(Deno.env.get('STRIPE_SECRET_KEY') ?? '') });
        }
        case 'wallet':
          return reply(await walletInfo(user));
        case 'withdraw':
          return reply(await withdraw(user));
        case 'parcel-points':
          return reply(await parcelPoints(body));
        case 'price-check':
          return reply(await priceCheck(user));
        case 'carrier-compare':
          return reply(await compareCarriers(user));
        case 'label':
          return reply(await labelLink(user, body.orderId));
        case 'create-label':
          return reply(await retryLabel(user, body.orderId));
        case 'tracking':
          return reply(await tracking(user, body.orderId));
        case 'mark-shipped':
          return reply(await markShipped(user, body.orderId));
        case 'confirm-reception':
          return reply(await confirmReception(user, body.orderId));
        case 'cancel-sale':
          return reply(await cancelSale(user, body.orderId));
        case 'cancel-late':
          return reply(await cancelLate(user, body.orderId));
        case 'delete-account':
          try {
            return reply(await deleteAccount(user));
          } catch (e) {
            if (e instanceof Refusal) throw e;
            console.error('delete-account', e);
            return reply({ error: "La suppression n'a pas pu aboutir, réessaie dans un instant ou écris à reclamation@pimou.fr." }, 500);
          }
        default:
          return reply({ error: 'Action inconnue' }, 400);
      }
    } catch (e) {
      if (e instanceof Refusal) return reply({ error: e.message }, 400);
      console.error(e);
      // In test mode, show Stripe's own explanation: it makes setting things up much easier.
      const testMode = (Deno.env.get('STRIPE_SECRET_KEY') ?? '').startsWith('sk_test_');
      const stripeMessage = (e as { type?: string; message?: string })?.type?.startsWith('Stripe') ? (e as Error).message : null;
      if (testMode && stripeMessage) return reply({ error: `Stripe (test) : ${stripeMessage}` }, 500);
      // Same for Boxtal while on its test server.
      if (e instanceof BoxtalError && boxtal?.test) {
        const keysRefused = (e.body as { step?: string } | null)?.step === 'token';
        return reply({ error: keysRefused
          ? `Boxtal (test) : clés refusées (erreur ${e.status}). Vérifie BOXTAL_ACCESS_KEY et BOXTAL_SECRET_KEY : ce doivent être celles de l'espace de test de Boxtal.`
          : `Boxtal (test) : erreur ${e.status} ${JSON.stringify(e.body ?? '').slice(0, 300)}` }, 500);
      }
      const what = action === 'parcel-points' ? 'La recherche de points relais' : action === 'label' || action === 'tracking' ? 'La demande au transporteur'
        : action === 'price-check' || action === 'carrier-compare' ? 'La vérification des prix' : action === 'wallet' || action === 'withdraw' ? 'Le porte-monnaie'
        : action === 'cancel-sale' || action === 'cancel-late' ? "L'annulation" : 'Le paiement';
      return reply({ error: `${what} n'a pas pu aboutir, réessaie dans un instant.` }, 500);
    }
  };
}

const stripeClient = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', { httpClient: Stripe.createFetchHttpClient() });
const adminClient = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SECRET_KEY') ?? '',
  { auth: { persistSession: false } },
);
Deno.serve(makeHandler(stripeClient, adminClient));
