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
 */
const EVERY_MS = 300_000;
// The form fields that hold Vibes (web/pages.js): the tip, its minimums, goal targets, alert thresholds.
const FIELDS = ['amount', 'min_amount', 'paid_message_min', 'tts_min_amount', 'media_request_min', 'sound_min', 'target_amount', 'current_amount'];

function createVibesScale({ billing = null, now = Date.now, log = console } = {}) {
    let scale = 0;
    let at = -Infinity;
    let asking = null;
    async function fresh() {
        if (!billing || typeof billing.rates !== 'function' || now() - at < EVERY_MS) return scale;
        if (!asking) {
            asking = (async () => {
                try {
                    const r = await billing.rates();
                    if (r && (r.vibes_scale === 0 || r.vibes_scale === 2)) scale = r.vibes_scale;
                } catch (err) {
                    if (log && log.warn) log.warn(`[tips] the Vibes scale from Billing: ${err.message}`);
                } finally {
                    at = now();
                    asking = null;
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

module.exports = { createVibesScale, FIELDS };
