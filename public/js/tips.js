// OpenVibe.Tips — progressive touches only; every form works without this file.
(function () {
    'use strict';
    document.documentElement.classList.add('js');
    function wire() {
        var form = document.querySelector('.tip-form');
        if (!form) return;
        function sync() {
            var checked = form.querySelector('input[name=kind]:checked');
            form.setAttribute('data-kind', checked ? checked.value : 'tip');
        }
        form.addEventListener('change', sync);
        sync();
        // The checkout's price follows the amount (12-08): the same tiers and card fee Billing charges by.
        var quote = form.querySelector('[data-pay-quote]');
        var amount = form.querySelector('input[name=amount]');
        var prices = null;
        try { prices = JSON.parse(quote && quote.getAttribute('data-prices') || 'null'); } catch (e) { prices = null; }
        function price() {
            if (!quote || !prices || !amount) return;
            var scale = quote.getAttribute('data-scale') === '2' ? 2 : 0;
            var typed = String(amount.value || '').replace(/,/g, '').trim();
            if (!/^\d+(\.\d+)?$/.test(typed)) { quote.textContent = ''; return; }
            var bits = scale === 2 ? Math.round(Number(typed) * 100) : Math.round(Number(typed));
            if (!(bits > 0)) { quote.textContent = ''; return; }
            var show = function (u) { return scale === 2 ? (u / 100).toFixed(2) : String(u); };
            if (bits < prices.min_bits) { quote.textContent = 'Checkout starts at ' + show(prices.min_bits) + ' Vibes.'; return; }
            var tiers = prices.tiers.slice().sort(function (a, b) { return b.min - a.min; });
            var tier = tiers.filter(function (t) { return bits >= t.min; })[0] || tiers[tiers.length - 1];
            var cents = Math.round(bits * tier.usd_per_bit * 100);
            var fee = cents > 0 && (prices.fee.pct > 0 || prices.fee.cents > 0) ? Math.round(cents * prices.fee.pct / 100 + prices.fee.cents) : 0;
            var usd = function (c) { return '$' + (c / 100).toFixed(2); };
            quote.textContent = 'Checkout: ' + usd(cents + fee) + (fee ? ' (' + usd(cents) + ' + ' + usd(fee) + ' card fee)' : '');
        }
        if (amount) amount.addEventListener('input', price);
        price();
    }
    // Payments closed: Shared's note (ov-payments-note.js) over the words the server wrote. Billing's words when the page
    // carries them; without them, Shared's own "we can't check" note. No OVPayments (not loaded): the words stay.
    function notes() {
        var P = window.OVPayments;
        if (!P) return;
        Array.prototype.forEach.call(document.querySelectorAll('div[data-payments="closed"]'), function (box) {
            var title = box.getAttribute('data-title');
            var message = box.getAttribute('data-message');
            var note = P.note(P.closed(title && message ? { open: false, title: title, message: message } : null),
                { heading: box.getAttribute('data-heading') === 'h2' ? 'h2' : 'h3' });
            note.setAttribute('role', 'note');
            note.setAttribute('data-payments', 'closed');
            box.replaceWith(note);
        });
    }
    function start() { wire(); notes(); }
    document.addEventListener('DOMContentLoaded', start);
    document.addEventListener('ov:boost:load', start);   // a swapped-in page wires the same way
})();
