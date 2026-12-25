'use strict';
/**
 * One currency (D13, the owner 12-04: "$1 equals 1.00 in vibes"). Billing counts Vibes in units and, at par (from
 * 2026-12-11), says scale 2: 500 units read 5.00 Vibes, the dollars they are worth. Tips asks Billing's public rates
 * (vibes_scale) at most every five minutes and keeps the last answer while Billing is away; until Billing first
 * answers, whole units as before. Amounts stay units everywhere else (the API, the database, Billing).
 *
 *   fresh()                the scale, asked again when five minutes old (a page or a form awaits it first)
 *   text(units)            500 → "5.00" at par, "500" before
 *   input(units)           a form field's value: "5.00" at par, "500" before
 *   units(typed)           what a person typed → units ("5.00" → 500 at par); null when it is not an amount
 *   step                   a form field's step: "0.01" at par, "1" before
 *   fromForm(body)         a form's amount fields (FIELDS) to units, in place
 *   payments               whether a checkout may be offered (the owner, 12-22/12-23: payments are closed for now):
 *                          { open: true } only when Billing's last answer says so; otherwise { open: false, title,
 *                          message } with Billing's own words, or null words when Billing did not answer or sent none
 *   stale(words)           closed now (with Billing's words, if any), and ask Billing again on the next fresh()
 *                          (Billing refused a checkout as closed)
 */
const EVERY_MS = 300_000;
// After a failed ask: closed until Billing answers, so ask again sooner than five minutes.
const RETRY_MS = 30_000;
const CLOSED = Object.freeze({ open: false, title: null, message: null });
const words = (v) => (typeof v === 'string' && v.trim() && v.length <= 400 ? v.trim() : null);
/** Billing's `payments` (GET /api/v1/rates): open only on `open: true`; anything else, a missing field included, is closed. */
function readPayments(p) {
    if (p && p.open === true) return Object.freeze({ open: true });
    const title = words(p && p.title);
    const message = words(p && p.message);
    return title && message ? Object.freeze({ open: false, title, message }) : CLOSED;
}
// The form fields that hold Vibes (web/pages.js): the tip, its minimums, goal targets, alert thresholds.
const FIELDS = ['amount', 'min_amount', 'paid_message_min', 'tts_min_amount', 'media_request_min', 'sound_min', 'target_amount', 'current_amount'];

function createVibesScale({ billing = null, now = Date.now, log = console } = {}) {
    let scale = 0;
    let prices = null;
    let payments = CLOSED;
    let at = -Infinity;
    let asking = null;
    let askedAt = 0;   // the generation the ask in flight was sent for
    let generation = 0;
    async function fresh() {
        if (!billing || typeof billing.rates !== 'function' || now() - at < EVERY_MS) return scale;
        // An ask sent before a stale() may carry an answer older than the refusal: a new ask, never that one joined.
        if (!asking || askedAt !== generation) {
            const mine = generation;
            askedAt = mine;
            asking = (async () => {
                try {
                    const r = await billing.rates();
                    // A stale() while this ask was out: the answer may predate the refusal, so it changes nothing;
                    // the newer ask decides (or the next fresh() makes one, as stale() left `at` at -Infinity).
                    if (mine !== generation) return scale;
                    payments = readPayments(r && r.payments);
                    if (r && (r.vibes_scale === 0 || r.vibes_scale === 2)) scale = r.vibes_scale;
                    // The price list a checkout is charged by (12-08: the form showed no dollar price before Send).
                    if (r && Array.isArray(r.price_tiers) && r.price_tiers.length) {
                        prices = {
                            tiers: r.price_tiers.map((t) => ({ min: Number(t.min) || 0, usd_per_bit: Number(t.usd_per_bit) })),
                            fee: { pct: Number(r.processing_fee && r.processing_fee.pct) || 0, cents: Number(r.processing_fee && r.processing_fee.cents) || 0 },
                            min_bits: Number(r.min_purchase_bits) || 0,
                        };
                    }
                    at = now();
                } catch (err) {
                    // The scale stands; a checkout does not (an error is never read as "open").
                    if (mine === generation) {
                        payments = CLOSED;
                        at = now() - EVERY_MS + RETRY_MS;
                    }
                    if (log && log.warn) log.warn(`[tips] the Vibes scale from Billing: ${err.message}`);
                } finally {
                    if (askedAt === mine) asking = null;
                }
                return scale;
            })();
        }
        return asking;
    }
    const group = (n) => n.toLocaleString('en-US');
    const api = {
        fresh,
        get scale() { return scale; },
        get payments() { return payments; },
        // Closed from now: a page rendered before the fresh answer lands must not offer the checkout Billing just
        // refused. Billing's words, when the refusal carried them; the fresh answer decides after that.
        stale(p) { generation++; at = -Infinity; payments = readPayments(p && typeof p === 'object' ? { ...p, open: false } : null); },
        get step() { return scale === 2 ? '0.01' : '1'; },
        text(units) {
            const n = Math.round(Number(units) || 0);
            if (scale !== 2) return group(n);
            const a = Math.abs(n);
            return `${n < 0 ? '-' : ''}${group(Math.floor(a / 100))}.${String(a % 100).padStart(2, '0')}`;
        },
        input(units) { const n = Math.round(Number(units) || 0); return scale === 2 ? (n / 100).toFixed(2) : String(n); },
        units(typed) {
            const s = String(typed == null ? '' : typed).trim().replace(/,/g, '');
            if (!/^\d+(\.\d+)?$/.test(s)) return null;
            return scale === 2 ? Math.round(Number(s) * 100) : Math.round(Number(s));
        },
        /** What a checkout of `units` costs, as Billing prices it: the tier's price plus the card fee (Billing's rates.js). */
        quote(units) {
            const bits = Math.round(Number(units) || 0);
            if (!prices || !(bits > 0)) return null;
            if (bits < prices.min_bits) return { below_min: true, min_bits: prices.min_bits };
            const tiers = [...prices.tiers].sort((a, b) => b.min - a.min);
            const tier = tiers.find((t) => bits >= t.min) || tiers[tiers.length - 1];
            const cents = Math.round(bits * tier.usd_per_bit * 100);
            const fee = cents > 0 && (prices.fee.pct > 0 || prices.fee.cents > 0) ? Math.round((cents * prices.fee.pct) / 100 + prices.fee.cents) : 0;
            return { cents, fee_cents: fee, total_cents: cents + fee };
        },
        /** The same list for the page's script, so the price follows what is typed. */
        get prices() { return prices; },
        fromForm(body) {
            if (scale !== 2 || !body) return body;
            for (const f of FIELDS) {
                if (body[f] == null || body[f] === '') continue;
                const u = api.units(body[f]);
                if (u != null) body[f] = String(u);
            }
            return body;
        },
    };
    return api;
}

module.exports = { createVibesScale, readPayments, FIELDS };
