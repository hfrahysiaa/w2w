/* Waste2Worth: Transfer History untuk Hub Staff Dashboard (versi 2).
   Sisipkan dalam hub-staff-dashboard.html (sebelum </body>):
   <script src="/hub-staff/hub-transfer-history.js"></script>
   Skrip ini menambah panel "Transfer History" di hujung <main>. Klik satu baris
   untuk membuka butiran pemindahan.
   Data: GET /api/hub-transfers (senarai penuh) + GET /api/hub-staff/transfer/recent (pecahan lulus / separa / gagal
   untuk 10 transfer terakhir; transfer lebih lama dipaparkan tanpa pecahan). */
(function () {
    'use strict';

    var API = '/api/hub-transfers';
    var RECENT_API = '/api/hub-staff/transfer/recent';
    var DETAILS = '/hub-staff/hub-transfer-details.html';
    var PAGE_SIZE = 10;
    var rows = [];
    var breakdown = {};
    var statusChip = '';
    var page = 1;
    var timer = null;
    var TZ = 'Asia/Kuala_Lumpur';

    function boot() {
        var main = document.querySelector('main.main') || document.querySelector('main');
        if (!main || document.getElementById('transferHistoryPanel')) return;

        var style = document.createElement('style');
        style.textContent =
            '#transferHistoryPanel .th-filters{display:grid;grid-template-columns:2fr 1fr 1fr auto;gap:12px;align-items:end;margin:14px 0 12px}' +
            '#transferHistoryPanel .th-filters .field{margin:0}' +
            '#transferHistoryPanel .th-filters input,#transferHistoryPanel .th-filters button{height:42px;box-sizing:border-box;margin:0}' +
            '#transferHistoryPanel .th-chips{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 10px}' +
            '#transferHistoryPanel .th-chip{border:1px solid #cfdcd3;background:#fff;color:#33453b;border-radius:999px;padding:6px 14px;font-size:12px;font-weight:600;cursor:pointer}' +
            '#transferHistoryPanel .th-chip.on{background:#155746;border-color:#155746;color:#fff}' +
            '#transferHistoryPanel .th-wrap{overflow-x:auto}' +
            '#transferHistoryPanel table{width:100%;border-collapse:collapse}' +
            '#transferHistoryPanel th,#transferHistoryPanel td{text-align:left;padding:12px 10px;border-bottom:1px solid #e4e9e5;font-size:13px;white-space:nowrap;vertical-align:middle}' +
            '#transferHistoryPanel th{color:#788b80;font-size:12px}' +
            '#transferHistoryPanel tbody tr.th-row{cursor:pointer;transition:background .15s}' +
            '#transferHistoryPanel tbody tr.th-row:hover,#transferHistoryPanel tbody tr.th-row:focus{background:#f0f7f2;outline:none}' +
            '#transferHistoryPanel tbody tr.th-pending{background:#f6faff}' +
            '#transferHistoryPanel .th-id{font-weight:700;color:#155746}' +
            '#transferHistoryPanel .th-wait{display:block;font-size:11px;font-weight:600;color:#9a6a12}' +
            '#transferHistoryPanel .th-bar{display:inline-block;width:56px;height:6px;border-radius:3px;background:#e4e9e5;overflow:hidden;vertical-align:middle;margin-right:8px}' +
            '#transferHistoryPanel .th-bar i{display:block;height:100%;background:#1d9e75}' +
            '#transferHistoryPanel .th-b{display:inline-block;padding:3px 9px;border-radius:6px;font-size:11px;font-weight:700;margin-right:4px}' +
            '#transferHistoryPanel .th-pass{background:#dff4e5;color:#237647}' +
            '#transferHistoryPanel .th-part{background:#fff3cd;color:#8a6512}' +
            '#transferHistoryPanel .th-bad{background:#fde8e8;color:#b42318}' +
            '#transferHistoryPanel .th-pend{background:#e4eefc;color:#275ca8}' +
            '#transferHistoryPanel .th-neutral{background:#eef1ef;color:#55665c}' +
            '#transferHistoryPanel .th-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:12px;font-size:12px;color:#788b80;flex-wrap:wrap}' +
            '#transferHistoryPanel .th-pager button{margin-left:6px}' +
            '#transferHistoryPanel .th-msg{font-size:13px;color:#788b80;margin:10px 0 0}' +
            '@media(max-width:860px){#transferHistoryPanel .th-filters{grid-template-columns:1fr 1fr}}' +
            '@media(max-width:520px){#transferHistoryPanel .th-filters{grid-template-columns:1fr}}';
        document.head.appendChild(style);

        var panel = document.createElement('section');
        panel.className = 'panel';
        panel.id = 'transferHistoryPanel';
        panel.style.marginTop = '20px';
        panel.innerHTML =
            '<h2>Transfer History</h2>' +
            '<p class="subtitle" id="thSub">Transfers your hub has sent to Quality Check. Click any row to view its details.</p>' +
            '<div class="th-filters">' +
              '<div class="field"><label for="thSearch">Search transfer</label>' +
                '<input id="thSearch" type="text" placeholder="Transfer ID, e.g. TR-051"></div>' +
              '<div class="field"><label for="thFrom">From</label><input id="thFrom" type="date"></div>' +
              '<div class="field"><label for="thTo">To</label><input id="thTo" type="date"></div>' +
              '<button type="button" class="btn btn-light" id="thRefresh">\u21BB Refresh</button>' +
            '</div>' +
            '<div class="th-chips" id="thChips"></div>' +
            '<div class="th-wrap"><table><thead><tr>' +
              '<th>Transfer</th><th>Sent</th><th>Batches</th><th>QC progress</th><th>QC result</th>' +
            '</tr></thead><tbody id="thBody"><tr><td colspan="5">Loading transfers...</td></tr></tbody></table></div>' +
            '<div class="th-foot"><span id="thCount"></span><span class="th-pager">' +
              '<button type="button" class="btn btn-light" id="thPrev">Previous</button>' +
              '<button type="button" class="btn btn-light" id="thNext">Next</button></span></div>' +
            '<p class="th-msg" id="thMsg"></p>';
        main.appendChild(panel);

        function reset() { page = 1; render(); }
        document.getElementById('thSearch').addEventListener('input', reset);
        document.getElementById('thFrom').addEventListener('change', reset);
        document.getElementById('thTo').addEventListener('change', reset);
        document.getElementById('thChips').addEventListener('click', function (e) {
            var b = e.target.closest('button[data-s]');
            if (!b) return;
            statusChip = b.getAttribute('data-s');
            reset();
        });
        document.getElementById('thPrev').addEventListener('click', function () { page -= 1; render(); });
        document.getElementById('thNext').addEventListener('click', function () { page += 1; render(); });
        document.getElementById('thRefresh').addEventListener('click', function () { load(); });

        load();
        timer = setInterval(function () { if (!document.hidden) load(true); }, 30000);
    }

    function pad(id) { return 'TR-' + String(id).padStart(3, '0'); }
    function cap(v) { return String(v || '').toLowerCase().replace(/\b\w/g, function (c) { return c.toUpperCase(); }); }

    // ---- tarikh / masa (waktu Malaysia) ----
    function parts(d) {
        var p = {};
        new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
            .formatToParts(d).forEach(function (x) { if (x.type !== 'literal') p[x.type] = x.value; });
        return p;
    }
    function ymd(d) {
        var p = {};
        new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
            .formatToParts(d).forEach(function (x) { if (x.type !== 'literal') p[x.type] = x.value; });
        return p.year + '-' + p.month + '-' + p.day;
    }
    function fmt(v) {
        if (!v) return '\u2014';
        var d = new Date(v);
        if (isNaN(d.getTime())) return '\u2014';
        var p = parts(d);
        var time = p.hour + ':' + p.minute + ' ' + String(p.dayPeriod || '').toLowerCase();
        var day = ymd(d), now = new Date();
        if (day === ymd(now)) return 'Today, ' + time;
        if (day === ymd(new Date(now.getTime() - 864e5))) return 'Yesterday, ' + time;
        return p.day + ' ' + p.month + ' ' + p.year + ', ' + time;
    }
    function waiting(v) {
        var d = new Date(v);
        if (isNaN(d.getTime())) return '';
        var min = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
        if (min < 60) return 'waiting ' + min + ' min';
        if (min < 48 * 60) return 'waiting ' + Math.floor(min / 60) + ' h';
        return 'waiting ' + Math.floor(min / 1440) + ' d';
    }

    function badge(cls, text) {
        var s = document.createElement('span');
        s.className = 'th-b ' + cls;
        s.textContent = text;
        return s;
    }

    async function load(silent) {
        var msg = document.getElementById('thMsg');
        try {
            var res = await fetch(API, { credentials: 'include', cache: 'no-store' });
            var json = await res.json().catch(function () { return null; });
            if (!res.ok || !json || json.success === false) {
                throw new Error((json && json.message) || 'Request failed (HTTP ' + res.status + ').');
            }
            rows = json.data || [];
            msg.textContent = '';
            try {
                var r2 = await fetch(RECENT_API, { credentials: 'include', cache: 'no-store' });
                var j2 = await r2.json();
                breakdown = {};
                if (r2.ok && j2.success) (j2.data || []).forEach(function (t) { breakdown[Number(t.transfer_id)] = t; });
            } catch (e) { /* pecahan pilihan: senarai tetap dipaparkan */ }
            var first = rows[0];
            if (first && first.branchname) {
                document.getElementById('thSub').textContent =
                    cap(first.branchname) + ' \u00B7 all transfers sent to Quality Check. Click any row to view its details.';
            }
            render();
        } catch (e) {
            if (!silent || !rows.length) {
                document.getElementById('thBody').innerHTML = '<tr><td colspan="5">Transfers unavailable.</td></tr>';
            }
            msg.textContent = e.message;
        }
    }

    function renderChips() {
        var counts = { '': rows.length };
        rows.forEach(function (r) { var s = r.transferstatus || 'Sent'; counts[s] = (counts[s] || 0) + 1; });
        var order = ['', 'Sent', 'In Progress', 'Completed'];
        Object.keys(counts).forEach(function (s) { if (order.indexOf(s) < 0) order.push(s); });
        var box = document.getElementById('thChips');
        box.replaceChildren();
        order.forEach(function (s) {
            if (s && !counts[s]) return;
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'th-chip' + (statusChip === s ? ' on' : '');
            b.setAttribute('data-s', s);
            b.textContent = (s || 'All') + ' (' + (counts[s] || 0) + ')';
            box.appendChild(b);
        });
    }

    function resultCell(r, cell) {
        var total = Number(r.total_batches) || 0;
        var done = Number(r.checked_batches) || 0;
        var info = breakdown[Number(r.transfer_id)];
        if (done === 0) { cell.appendChild(badge('th-pend', total + ' waiting for QC')); return; }
        if (info && info.qc_available !== false && (info.passed || info.partially_passed || info.rejected)) {
            if (info.passed) cell.appendChild(badge('th-pass', info.passed + ' passed'));
            if (info.partially_passed) cell.appendChild(badge('th-part', info.partially_passed + ' partial'));
            if (info.rejected) cell.appendChild(badge('th-bad', info.rejected + ' failed'));
        } else {
            cell.appendChild(badge(done >= total ? 'th-pass' : 'th-neutral', done + ' inspected'));
        }
        if (done < total) cell.appendChild(badge('th-pend', (total - done) + ' pending'));
    }

    function render() {
        renderChips();
        var q = document.getElementById('thSearch').value.trim().toLowerCase().replace(/^#/, '');
        var from = document.getElementById('thFrom').value;
        var to = document.getElementById('thTo').value;
        var body = document.getElementById('thBody');

        var list = rows.filter(function (r) {
            var text = (pad(r.transfer_id) + ' ' + r.transfer_id + ' ' + (r.branchname || '')).toLowerCase();
            var day = r.sentdatetime ? ymd(new Date(r.sentdatetime)) : '';
            var status = r.transferstatus || 'Sent';
            return (!q || text.indexOf(q) > -1) && (!statusChip || status === statusChip) &&
                (!from || (day && day >= from)) && (!to || (day && day <= to));
        });
        // Transfer yang belum selesai di atas, kemudian yang terbaru dahulu
        list.sort(function (a, b) {
            var pa = a.transferstatus === 'Completed' ? 1 : 0, pb = b.transferstatus === 'Completed' ? 1 : 0;
            return pa - pb || Number(b.transfer_id) - Number(a.transfer_id);
        });

        var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
        page = Math.min(Math.max(page, 1), pages);
        var slice = list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

        body.replaceChildren();
        if (!slice.length) {
            var tr = body.insertRow(); var td = tr.insertCell();
            td.colSpan = 5; td.textContent = rows.length ? 'No matching transfers.' : 'No transfers found.';
        }

        slice.forEach(function (r) {
            var total = Number(r.total_batches) || 0;
            var done = Number(r.checked_batches) || 0;
            var isDone = r.transferstatus === 'Completed';
            var tr = body.insertRow();
            tr.className = 'th-row' + (isDone ? '' : ' th-pending');
            tr.tabIndex = 0;
            tr.setAttribute('role', 'link');
            tr.title = 'Open ' + pad(r.transfer_id) + ' details';

            var idCell = tr.insertCell(); idCell.className = 'th-id';
            idCell.appendChild(document.createTextNode(pad(r.transfer_id)));
            if (!isDone && r.sentdatetime) {
                var w = document.createElement('span'); w.className = 'th-wait'; w.textContent = waiting(r.sentdatetime);
                idCell.appendChild(w);
            }
            tr.insertCell().textContent = fmt(r.sentdatetime);
            tr.insertCell().textContent = total;

            var pc = tr.insertCell();
            var bar = document.createElement('span'); bar.className = 'th-bar';
            var fill = document.createElement('i'); fill.style.width = (total ? Math.round(done / total * 100) : 0) + '%';
            bar.appendChild(fill);
            pc.append(bar, document.createTextNode(done + ' / ' + total));

            resultCell(r, tr.insertCell());

            var url = DETAILS + '?id=' + encodeURIComponent(r.transfer_id);
            tr.addEventListener('click', function () { window.location.href = url; });
            tr.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); window.location.href = url; }
            });
        });

        var startN = list.length ? (page - 1) * PAGE_SIZE + 1 : 0;
        document.getElementById('thCount').textContent =
            'Showing ' + startN + '\u2013' + ((page - 1) * PAGE_SIZE + slice.length) + ' of ' + list.length;
        document.getElementById('thPrev').style.visibility = page > 1 ? 'visible' : 'hidden';
        document.getElementById('thNext').style.visibility = page < pages ? 'visible' : 'hidden';
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
