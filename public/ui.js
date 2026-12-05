// Shared popups, loaded on every page. A link to a customer opens the customer in a popup instead of leaving
// the page; anything with data-invoice opens that invoice as a document. Escape, the close button or a click
// outside closes it.
(function () {
  var MONO = "font-family: 'Geist Mono', ui-monospace, monospace";
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(cents) { var n = typeof cents === 'number' && isFinite(cents) ? cents : 0, s = '$' + (Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return n < 0 ? '(' + s + ')' : s; }
  function get(url) { return fetch(url, { cache: 'no-store' }).then(function (r) { return r.json().then(function (d) { if (!r.ok || d.error) throw new Error(d.error || 'Could not load (HTTP ' + r.status + ')'); return d; }); }); }

  var overlay = null, opener = null;
  function close() { if (!overlay) return; overlay.remove(); overlay = null; document.removeEventListener('keydown', onKey); if (opener && opener.focus) opener.focus(); }
  function onKey(e) { if (e.key === 'Escape') close(); }
  function open(label, width) {
    close();
    opener = document.activeElement;
    overlay = document.createElement('div');
    overlay.className = 'modal-backdrop';
    overlay.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-label="' + esc(label) + '" style="max-width: ' + width + 'px" tabindex="-1"><button type="button" class="modal-close" aria-label="Close">×</button><div class="modal-body"><div class="modal-loading">Loading…</div></div></div>';
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
    overlay.querySelector('.modal-close').addEventListener('click', close);
    document.body.appendChild(overlay);
    document.addEventListener('keydown', onKey);
    overlay.querySelector('.modal').focus();
    return overlay.querySelector('.modal-body');
  }
  function fail(body, e) { body.innerHTML = '<div class="modal-loading">' + esc(e.message || 'Could not load.') + '</div>'; }
  function stat(k, v, s) { return '<div class="modal-stat"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span>' + (s ? '<span class="s">' + s + '</span>' : '') + '</div>'; }

  // ---------- Customer ----------
  function openCustomer(id) {
    var body = open('Customer', 1040);
    get('/api/view/customer?id=' + encodeURIComponent(id)).then(function (d) {
      if (!overlay) return;
      var c = d.customer, h = d.header;
      var rows = d.orders.map(function (o) {
        return '<tr class="link" data-href="' + esc(o.href) + '">' +
          '<td><a href="' + esc(o.href) + '">' + esc(o.id) + '</a><span class="sub">' + esc(o.title) + '</span></td>' +
          '<td>' + esc(o.type_label) + '</td>' +
          '<td>' + esc(o.term_label) + '<span class="sub">' + esc(o.effective_label) + ' to ' + esc(o.end_label) + '</span></td>' +
          '<td class="num">' + (o.tcv_was_cents != null ? '<s class="old">' + esc(money(o.tcv_was_cents)) + '</s> ' : '') + esc(money(o.tcv_cents)) + '</td>' +
          '<td class="num">' + esc(money(o.billed_cents)) + '</td><td class="num">' + esc(money(o.recognized_cents)) + '</td>' +
          '<td class="num">' + esc(money(o.open_ar_cents)) + (o.overdue_cents ? '<span class="sub" style="color: #B42318">' + esc(money(o.overdue_cents)) + ' overdue</span>' : '') + '</td>' +
          '<td><span class="chip ' + (o.overdue_cents ? 'warn' : o.status === 'active' ? 'good' : '') + '">' + esc(o.status_label) + '</span></td></tr>';
      }).join('');
      var t = d.totals;
      body.innerHTML =
        '<div class="modal-head"><h2 class="modal-title">' + esc(c.name) + '</h2>' + (c.tier ? '<span class="tier" title="Tier ' + esc(c.tier) + '">' + esc(c.tier) + '</span>' : '') +
        '<span class="modal-sub">' + esc([c.contact_name, c.contact_title, c.contact_email].filter(Boolean).join(' · ')) + '</span></div>' +
        '<div class="modal-stats">' +
        stat('Total contract value', esc(money(h.tcv_cents)), d.orders.length + (d.orders.length === 1 ? ' sales order' : ' sales orders')) +
        stat('Open AR', esc(money(h.open_ar_cents)), 'Billed ' + esc(money(h.billed_cents))) +
        stat('Overdue', '<span style="color: ' + (h.overdue_cents ? '#B42318' : 'inherit') + '">' + esc(money(h.overdue_cents)) + '</span>', h.overdue_count + (h.overdue_count === 1 ? ' invoice past due' : ' invoices past due')) +
        stat('Deferred revenue', esc(money(h.deferred_cents)), 'Recognized ' + esc(money(h.recognized_cents))) +
        stat('Risk', c.risk_score == null ? '—' : esc(c.risk_score), c.value_score == null ? 'Not assessed yet' : 'Value ' + esc(c.value_score) + ' · ' + h.promises_kept + ' kept, ' + h.promises_broken + ' broken') +
        '</div>' +
        '<div class="modal-section"><h3>Sales orders</h3><div class="modal-table"><table class="grid" style="width: 100%; min-width: 860px"><thead><tr><th scope="col">Sales order</th><th scope="col">Contract type</th><th scope="col">Term</th><th scope="col" class="num">Contract value</th><th scope="col" class="num">Billed</th><th scope="col" class="num">Recognized</th><th scope="col" class="num">Open AR</th><th scope="col">Status</th></tr></thead><tbody>' +
        (rows || '<tr><td colspan="8">No sales orders for this customer.</td></tr>') + '</tbody>' +
        '<tfoot><tr><td colspan="3">Total</td><td class="num">' + esc(money(t.tcv_cents)) + '</td><td class="num">' + esc(money(t.billed_cents)) + '</td><td class="num">' + esc(money(t.recognized_cents)) + '</td><td class="num">' + esc(money(t.open_ar_cents)) + '</td><td></td></tr></tfoot></table></div></div>';
      body.addEventListener('click', function (e) { var tr = e.target.closest('tr[data-href]'); if (tr && !e.target.closest('a')) location.href = tr.getAttribute('data-href'); });
    }).catch(function (e) { if (overlay) fail(body, e); });
  }

  // ---------- Invoice ----------
  function openInvoice(id) {
    var body = open('Invoice ' + id, 760);
    get('/api/view/invoice?id=' + encodeURIComponent(id)).then(function (d) {
      if (!overlay) return;
      var v = d.invoice, tone = v.status === 'paid' ? 'good' : v.status === 'overdue' ? 'warn' : '';
      function party(label, name, lines) { return '<div><div class="modal-label">' + label + '</div><div style="font-weight: 600">' + esc(name) + '</div>' + lines.filter(Boolean).map(function (l) { return '<div class="modal-sub" style="margin: 0">' + esc(l) + '</div>'; }).join('') + '</div>'; }
      function meta(k, val) { return '<div><div class="modal-label">' + k + '</div><div style="' + MONO + '; font-size: 13px">' + val + '</div></div>'; }
      function total(k, val, strong) { return '<tr><td style="border: 0; text-align: right; padding: 4px 14px; font-family: inherit; color: #7A6A5D">' + k + '</td><td class="num" style="border: 0; padding: 4px 14px; width: 150px' + (strong ? '; font-weight: 600; color: #2B211B; font-size: 14px' : '') + '">' + val + '</td></tr>'; }
      body.innerHTML =
        '<div class="modal-head"><h2 class="modal-title">Invoice ' + esc(v.id) + '</h2><span class="chip ' + tone + '">' + esc(v.status_label) + '</span></div>' +
        '<div class="modal-doc">' +
        '<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px 24px">' +
        party('From', v.seller, []) + party('Bill to', v.customer.name, [v.customer.contact, v.customer.email]) + '</div>' +
        '<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 12px 24px; padding: 14px 0; margin-top: 16px; border-top: 1px solid #EADFD2; border-bottom: 1px solid #EADFD2">' +
        meta('Invoice date', esc(v.issued_label)) + meta('Terms', esc(v.terms_label)) + meta('Due date', esc(v.due_label)) + meta('Sales order', v.sales_order ? '<a href="' + esc(v.sales_order.href) + '">' + esc(v.sales_order.id) + '</a>' : '—') + '</div>' +
        '<div class="modal-table" style="margin-top: 16px"><table style="width: 100%"><thead><tr><th scope="col">Description</th><th scope="col" class="num" style="width: 150px">Amount</th></tr></thead><tbody><tr><td style="font-family: inherit; white-space: normal">' + esc(v.description) + '</td><td class="num">' + esc(money(v.amount_cents)) + '</td></tr></tbody></table></div>' +
        '<table style="width: 100%; margin-top: 8px"><tbody>' + total('Invoice total', esc(money(v.amount_cents))) + total(v.paid_label ? 'Paid ' + esc(v.paid_label) : 'Payments received', esc(money(-v.paid_cents))) + total('Balance due', esc(money(v.balance_cents)), true) + '</tbody></table></div>' +
        '<div class="modal-section"><h3>Collection</h3>' +
        '<div style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px"><span style="font-weight: 500">' + esc(v.collection) + '</span>' +
        (v.mandate ? '<span class="modal-sub" style="margin: 0">Tier ' + esc(v.mandate.tier) + ' · perk budget ' + esc(money(v.mandate.used_cents)) + ' of ' + esc(money(v.mandate.budget_cents)) + ' used</span>' : '') +
        (v.negotiation_href ? '<a href="' + esc(v.negotiation_href) + '" style="margin-left: auto; font-weight: 600">Open negotiation</a>' : '') + '</div>' +
        (v.perks.length ? '<div style="display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px">' + v.perks.map(function (p) { return '<span class="chip note">' + esc(p.status + ': ' + p.name + (p.condition ? ', ' + p.condition : '')) + '</span>'; }).join('') + '</div>' : '') +
        (v.activity.length ? '<ul class="feed" style="margin-top: 12px; border: 1px solid #EADFD2; border-radius: 10px">' + v.activity.map(function (a) { return '<li style="padding: 9px 12px"><div style="min-width: 0; display: flex; flex-direction: column; gap: 2px"><span class="t" style="font-size: 13px">' + esc(a.what) + ' <span style="color: #7A6A5D; font-weight: 400">· ' + esc(a.result) + '</span></span><span class="m">' + esc(a.who) + (a.detail ? ' · ' + esc(a.detail) : '') + '</span></div><span class="tag" style="margin-left: auto">' + esc(a.when) + '</span></li>'; }).join('') + '</ul>' : '<div class="modal-sub" style="margin: 8px 0 0">No agent activity on this invoice.</div>') +
        '</div>';
    }).catch(function (e) { if (overlay) fail(body, e); });
  }

  // ---------- Wiring ----------
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    var inv = e.target.closest('[data-invoice]');
    if (inv) { e.preventDefault(); openInvoice(inv.getAttribute('data-invoice')); return; }
    var a = e.target.closest('a[href*="customer.html?id="]');
    if (a) { e.preventDefault(); openCustomer(new URL(a.href, location.href).searchParams.get('id')); }
  });
  window.BottomlineUI = { openCustomer: openCustomer, openInvoice: openInvoice, close: close };
})();
