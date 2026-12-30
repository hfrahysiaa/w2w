/* Waste2Worth: Transfer History untuk Hub Staff Dashboard.
   Sisipkan dalam hub-staff-dashboard.html (sebelum </body>):
   <script src="/hub-staff/hub-transfer-history.js"></script>
   Skrip ini menambah panel "Transfer History" di hujung <main>. Klik satu baris
   untuk membuka butiran pemindahan dalam tab baharu. */
(function () {
    'use strict';

    var API = '/api/hub-transfers';
    var DETAILS = '/hub-staff/hub-transfer-details.html';
    var rows = [];
    var timer = null;

    function boot() {
        var main = document.querySelector('main.main') || document.querySelector('main');
        if (!main || document.getElementById('transferHistoryPanel')) return;

        var style = document.createElement('style');
        style.textContent =
            '#transferHistoryPanel .th-filters{display:grid;grid-template-columns:2fr 1fr auto;gap:14px;align-items:end;margin:14px 0}' +
            '#transferHistoryPanel .th-wrap{overflow-x:auto}' +
            '#transferHistoryPanel table{width:100%;border-collapse:collapse}' +
            '#transferHistoryPanel th,#transferHistoryPanel td{text-align:left;padding:13px 10px;border-bottom:1px solid #e4e9e5;font-size:13px;white-space:nowrap}' +
            '#transferHistoryPanel th{color:#788b80;font-size:12px}' +
            '#transferHistoryPanel tbody tr.th-row{cursor:pointer;transition:background .15s}' +
            '#transferHistoryPanel tbody tr.th-row:hover,#transferHistoryPanel tbody tr.th-row:focus{background:#f0f7f2;outline:none}' +
            '#transferHistoryPanel .th-id{font-weight:700;color:#155746}' +
            '#transferHistoryPanel .th-badge{display:inline-block;padding:4px 10px;border-radius:20px;font-size:11px;font-weight:700}' +
            '#transferHistoryPanel .th-sent{background:#fff3cd;color:#997317}' +
            '#transferHistoryPanel .th-done{background:#dff4e5;color:#237647}' +
            '#transferHistoryPanel .th-part{background:#e4eefc;color:#275ca8}' +
            '#transferHistoryPanel .th-bad{background:#fde8e8;color:#b42318}' +
            '#transferHistoryPanel .th-msg{font-size:13px;color:#788b80;margin:10px 0 0}' +
            '@media(max-width:760px){#transferHistoryPanel .th-filters{grid-template-columns:1fr}}';
        document.head.appendChild(style);

        var panel = document.createElement('section');
        panel.className = 'panel';
        panel.id = 'transferHistoryPanel';
        panel.style.marginTop = '20px';
        panel.innerHTML =
            '<h2>Transfer History</h2>' +
            '<p class="subtitle">Transfers your hub has sent to Quality Check. Click any transfer record to view its details.</p>' +
            '<div class="th-filters">' +
              '<div class="field"><label for="thSearch">Search Transfer</label>' +
                '<input id="thSearch" type="text" placeholder="Search transfer ID or branch..."></div>' +
              '<div class="field"><label for="thStatus">Filter Transfer Status</label>' +
                '<select id="thStatus"><option value="">All Statuses</option></select></div>' +
              '<button type="button" class="btn btn-light" id="thRefresh">↻ Refresh</button>' +
            '</div>' +
            '<div class="th-wrap"><table><thead><tr>' +
              '<th>Transfer ID</th><th>Source Hub</th><th>Destination</th>' +
              '<th>Sent Date &amp; Time</th><th>Total Batches</th><th>QC Inspected</th><th>Status</th>' +
            '</tr></thead><tbody id="thBody"><tr><td colspan="7">Loading transfers...</td></tr></tbody></table></div>' +
            '<p class="th-msg" id="thMsg"></p>';
        main.appendChild(panel);

        document.getElementById('thSearch').addEventListener('input', render);
        document.getElementById('thStatus').addEventListener('change', render);
        document.getElementById('thRefresh').addEventListener('click', load);

        load();
        timer = setInterval(function () { if (!document.hidden) load(true); }, 30000);
    }

    function pad(id) { return 'TR-' + String(id).padStart(3, '0'); }
    function cap(v) { return String(v || '—').toLowerCase().replace(/\b\w/g, function (c) { return c.toUpperCase(); }); }
    function fmt(v) {
        if (!v) return '—';
        var d = new Date(v);
        if (isNaN(d.getTime())) return '—';
        return d.toLocaleString('en-MY', {
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kuala_Lumpur'
        });
    }
    function badgeClass(s) {
        s = String(s || '').toLowerCase();
        if (s === 'completed' || s === 'received') return 'th-done';
        if (s.indexOf('partial') > -1 || s === 'quality check' || s === 'in progress') return 'th-part';
        if (s === 'rejected') return 'th-bad';
        return 'th-sent';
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
            fillStatuses();
            render();
            msg.textContent = '';
        } catch (e) {
            if (!silent || !rows.length) {
                document.getElementById('thBody').innerHTML = '<tr><td colspan="7">Transfers unavailable.</td></tr>';
            }
            msg.textContent = e.message;
        }
    }

    function fillStatuses() {
        var sel = document.getElementById('thStatus');
        var keep = sel.value;
        var set = {};
        rows.forEach(function (r) { if (r.transferstatus) set[r.transferstatus] = true; });
        sel.innerHTML = '<option value="">All Statuses</option>' +
            Object.keys(set).sort().map(function (s) {
                return '<option value="' + s.replace(/"/g, '&quot;') + '">' + s.replace(/</g, '&lt;') + '</option>';
            }).join('');
        sel.value = keep;
    }

    function render() {
        var q = document.getElementById('thSearch').value.trim().toLowerCase().replace(/^#/, '');
        var st = document.getElementById('thStatus').value;
        var body = document.getElementById('thBody');

        var list = rows.filter(function (r) {
            var text = (pad(r.transfer_id) + ' ' + r.transfer_id + ' ' + (r.branchname || '')).toLowerCase();
            return (!q || text.indexOf(q) > -1) && (!st || r.transferstatus === st);
        });

        body.replaceChildren();
        if (!list.length) {
            var tr = body.insertRow(); var td = tr.insertCell();
            td.colSpan = 7; td.textContent = rows.length ? 'No matching transfers.' : 'No transfers found.';
            return;
        }

        list.forEach(function (r) {
            var tr = body.insertRow();
            tr.className = 'th-row';
            tr.tabIndex = 0;
            tr.setAttribute('role', 'link');
            tr.title = 'Open ' + pad(r.transfer_id) + ' details';

            var idCell = tr.insertCell(); idCell.className = 'th-id'; idCell.textContent = pad(r.transfer_id);
            tr.insertCell().textContent = cap(r.branchname);
            tr.insertCell().textContent = 'Quality Check';
            tr.insertCell().textContent = fmt(r.sentdatetime);
            tr.insertCell().textContent = r.total_batches;
            tr.insertCell().textContent = (r.checked_batches || 0) + ' / ' + r.total_batches;
            var sc = tr.insertCell();
            var b = document.createElement('span');
            b.className = 'th-badge ' + badgeClass(r.transferstatus);
            b.textContent = r.transferstatus || 'Unknown';
            sc.appendChild(b);

            var url = DETAILS + '?id=' + encodeURIComponent(r.transfer_id);
            tr.addEventListener('click', function () { window.location.href = url; });
            tr.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); window.location.href = url; }
            });
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
