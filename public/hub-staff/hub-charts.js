/* Waste2Worth: reka bentuk semula 3 graf Hub Staff Dashboard + paparan Day / Week / Month / Year.
   Sisipkan dalam hub-staff-dashboard.html, SELEPAS semua <script> lain (sebelum </body>):
   <script src="/hub-staff/hub-charts.js"></script>
   Tiada perubahan backend: data diambil daripada API sedia ada
   (/api/pickup/list, /api/pickup/slots?all=1, /api/hub-transfers). */
(function () {
    'use strict';

    var COLOR_GREEN = '#1d6b4f', COLOR_BROWN = '#7a4a2b';
    var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var DAY = 864e5;
    var PLOT_H = 250;
    var PERIODS = [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year']];

    // ---------- Tarikh (tanpa kesan zon masa peranti) ----------
    function klToday() {
        var p = {};
        new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit' })
            .formatToParts(new Date()).forEach(function (x) { if (x.type !== 'literal') p[x.type] = x.value; });
        return Date.UTC(+p.year, +p.month - 1, +p.day) / DAY;
    }
    // "2027-01-02T14:00:00" -> nombor hari (ambil digit tarikh sahaja, sama seperti dashboard asal)
    function dayOfRaw(v) {
        var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
        return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY : null;
    }
    // Masa sebenar (contoh sentdatetime) -> hari mengikut waktu Malaysia
    function dayOfInstant(v) {
        if (!v) return null;
        var d = new Date(v);
        if (isNaN(d.getTime())) return null;
        var p = {};
        new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit' })
            .formatToParts(d).forEach(function (x) { if (x.type !== 'literal') p[x.type] = x.value; });
        return Date.UTC(+p.year, +p.month - 1, +p.day) / DAY;
    }
    function ymd(n) { var d = new Date(n * DAY); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() }; }
    function fmt(n, withYear) { var t = ymd(n); return t.d + ' ' + MONTHS[t.m] + (withYear ? ' ' + t.y : ''); }
    function monthStart(y, m) { return Date.UTC(y, m, 1) / DAY; }

    // ---------- Tetingkap masa ----------
    // Pulangkan { buckets:[{start,end,label,tip,current}], range }
    var MONTHS_FULL = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    function buildWindow(period, offset, today) {
        var buckets = [], i, t = ymd(today), range;
        if (period === 'day') {
            // Satu bulan kalendar penuh (1 hingga hujung bulan); anak panah = bulan sebelum/seterusnya
            var idx = t.y * 12 + t.m + offset, my = Math.floor(idx / 12), mm = idx - my * 12;
            var first = monthStart(my, mm), dim = monthStart(my, mm + 1) - first;
            for (i = 0; i < dim; i++) {
                var d = first + i;
                buckets.push({ start: d, end: d + 1, label: String(i + 1), main: String(i + 1), sub: '', tip: fmt(d, true), current: d === today });
            }
            range = MONTHS_FULL[mm] + ' ' + my;
        } else if (period === 'week') {
            // Minggu (Isnin-Ahad) dalam SATU bulan sahaja. Minggu di hujung bulan dipotong mengikut sempadan bulan,
            // jadi hari dari bulan lain tidak dikira. Anak panah = bulan sebelum/seterusnya.
            var widx = t.y * 12 + t.m + offset, wy = Math.floor(widx / 12), wm = widx - wy * 12;
            var mFirst = monthStart(wy, wm), mEnd = monthStart(wy, wm + 1);
            var cur = mFirst - ((new Date(mFirst * DAY).getUTCDay() + 6) % 7);      // Isnin pada/sebelum hari pertama
            var wn = 0;
            for (; cur < mEnd; cur += 7) {
                var ws = Math.max(cur, mFirst), we = Math.min(cur + 7, mEnd);         // [ws, we)
                wn++;
                var a1 = ymd(ws), a2 = ymd(we - 1);
                var rng = ws === we - 1 ? (a1.d + ' ' + MONTHS[a1.m]) : (a1.d + '\u2013' + a2.d + ' ' + MONTHS[a2.m]);
                buckets.push({
                    start: ws, end: we, label: 'Week ' + wn + ' ' + rng, main: 'Week ' + wn, sub: rng,
                    tip: 'Week ' + wn + ': ' + fmt(ws) + (ws === we - 1 ? '' : ' \u2013 ' + fmt(we - 1)) + ' ' + wy,
                    current: today >= ws && today < we
                });
            }
            range = MONTHS_FULL[wm] + ' ' + wy;
        } else if (period === 'month') {
            var yr = t.y + offset;
            for (i = 0; i < 12; i++) {
                buckets.push({
                    start: monthStart(yr, i), end: monthStart(yr, i + 1), label: MONTHS[i], main: MONTHS[i], sub: '',
                    tip: MONTHS[i] + ' ' + yr, current: yr === t.y && i === t.m
                });
            }
            range = String(yr);
        } else {
            var firstY = t.y - 5 + offset * 6;
            for (i = 0; i < 6; i++) {
                var yy = firstY + i;
                buckets.push({ start: monthStart(yy, 0), end: monthStart(yy + 1, 0), label: String(yy), main: String(yy), sub: '', tip: String(yy), current: yy === t.y });
            }
            range = firstY + ' \u2013 ' + (firstY + 5);
        }
        return { buckets: buckets, range: range };
    }

    function tally(events, buckets) {
        var vals = buckets.map(function () { return 0; });
        events.forEach(function (e) {
            if (e.day === null) return;
            for (var i = 0; i < buckets.length; i++) {
                if (e.day >= buckets[i].start && e.day < buckets[i].end) { vals[i] += e.v; break; }
            }
        });
        return vals;
    }

    // ---------- Paksi Y yang kemas ----------
    function niceMax(max) {
        if (max <= 4) return 4;
        var step = max / 4, pow = Math.pow(10, Math.floor(Math.log10(step)));
        var base = [1, 2, 5, 10].find(function (b) { return b * pow >= step - 1e-9; });
        return 4 * base * pow;
    }

    // ---------- Lukis carta ----------
    var NS = 'http://www.w3.org/2000/svg';
    function svgEl(parent, tag, attrs, text) {
        var n = document.createElementNS(NS, tag);
        Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
        if (text !== undefined) n.textContent = text;
        parent.appendChild(n);
        return n;
    }

    function drawChart(plot, buckets, values, color, unit, period) {
        var W = Math.max(280, plot.clientWidth || 600), H = PLOT_H;
        var left = 34, right = 8, top = 22, bottom = 36;
        var pw = W - left - right, ph = H - top - bottom;
        var max = Math.max.apply(null, values.concat([0]));
        var top4 = niceMax(max);
        var svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('width', W); svg.setAttribute('height', H);
        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', unit + ' chart');

        for (var g = 0; g <= 4; g++) {
            var y = top + ph - ph * g / 4;
            svgEl(svg, 'line', { x1: left, x2: W - right, y1: y, y2: y, stroke: g === 0 ? '#cfd9d1' : '#eef2ee', 'stroke-width': 1 });
            svgEl(svg, 'text', { x: left - 8, y: y + 4, 'text-anchor': 'end', fill: '#7d8d83', 'font-size': 11 }, String(Math.round(top4 * g / 4 * 100) / 100));
        }

        var n = buckets.length, slot = pw / n;
        var barW = Math.max(6, Math.min(34, slot * 0.58));
        var wide = slot >= 46;
        buckets.forEach(function (b, i) {
            var v = values[i];
            var cx = left + slot * i + slot / 2;
            var grp = svgEl(svg, 'g', { 'class': 'hc-g' });
            svgEl(grp, 'title', {}, b.tip + ': ' + v + ' ' + unit);
            svgEl(grp, 'rect', { 'class': 'hc-col', x: left + slot * i + 1, y: top, width: Math.max(0, slot - 2), height: ph, rx: 6 });
            if (v > 0) {
                var h = Math.max(3, v / top4 * ph), x = cx - barW / 2, yy = top + ph - h, r = Math.min(5, barW / 2, h);
                svgEl(grp, 'path', {
                    'class': 'hc-b', fill: color,
                    d: 'M' + x + ',' + (yy + h) + ' V' + (yy + r) + ' Q' + x + ',' + yy + ' ' + (x + r) + ',' + yy +
                       ' H' + (x + barW - r) + ' Q' + (x + barW) + ',' + yy + ' ' + (x + barW) + ',' + (yy + r) + ' V' + (yy + h) + ' Z'
                });
                svgEl(grp, 'text', { x: cx, y: yy - 6, 'text-anchor': 'middle', fill: '#1d4d3a', 'font-size': 11, 'font-weight': 700 }, String(Math.round(v * 100) / 100));
            }
            // Semua label dipaparkan (tiada yang dilangkau).
            // Ruang cukup: satu baris ("20 Dec"). Ruang sempit: dua baris (tarikh / bulan).
            var lblFill = b.current ? color : '#7d8d83', lblW = b.current ? 700 : 400;
            if ((wide && period !== 'week') || !b.sub) {
                var one = b.sub ? b.label : b.main;
                if (!wide && period === 'month' && slot < 30) one = one.charAt(0);
                svgEl(svg, 'text', { x: cx, y: H - 10, 'text-anchor': 'middle', 'font-size': slot < 15 ? 9 : 11, fill: lblFill, 'font-weight': lblW }, one);
            } else {
                svgEl(svg, 'text', { x: cx, y: H - 19, 'text-anchor': 'middle', 'font-size': 11, fill: lblFill, 'font-weight': lblW }, b.main);
                // hari: bulan hanya pada hari pertama dan bila bulan bertukar; minggu: sentiasa
                var showSub = period !== 'day' || i === 0 || b.sub !== buckets[i - 1].sub;
                if (showSub) svgEl(svg, 'text', { x: cx, y: H - 7, 'text-anchor': 'middle', 'font-size': 10, fill: lblFill, 'font-weight': lblW }, b.sub);
            }
        });

        if (max === 0) {
            svgEl(svg, 'text', { x: left + pw / 2, y: top + ph / 2, 'text-anchor': 'middle', fill: '#9aa8a0', 'font-size': 13 }, 'No data in this period');
        }
        plot.replaceChildren(svg);
    }

    // ---------- CSS ----------
    function injectStyle() {
        if (document.getElementById('hcStyle')) return;
        var s = document.createElement('style');
        s.id = 'hcStyle';
        s.textContent =
            '.hc{display:block;width:100%}' +
            '.hc-bar{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin:2px 0 10px}' +
            '.hc-nav{display:flex;align-items:center;gap:6px}' +
            '.hc-arrow{width:30px;height:30px;border:1px solid #dce5dc;background:#fff;border-radius:8px;cursor:pointer;color:#1d4d3a;font-size:16px;line-height:1;padding:0}' +
            '.hc-arrow:hover{background:#f0f7f2;border-color:#bcd2c4}' +
            '.hc-range{font-size:13px;font-weight:700;color:#243d34;min-width:120px;text-align:center}' +
            '.hc-today{height:30px;border:1px solid #dce5dc;background:#fff;border-radius:8px;cursor:pointer;color:#1d6b4f;font-size:12px;font-weight:700;padding:0 10px}' +
            '.hc-today:hover{background:#f0f7f2}.hc-today[hidden]{display:none}' +
            '.hc-seg{display:inline-flex;background:#eef3ee;border-radius:10px;padding:3px;gap:2px}' +
            '.hc-seg button{border:0;background:transparent;border-radius:8px;padding:6px 12px;font-size:12px;font-weight:700;color:#5c7066;cursor:pointer;font-family:inherit}' +
            '.hc-seg button:hover{color:#1d4d3a}' +
            '.hc-seg button.on{background:#fff;color:#1d6b4f;box-shadow:0 1px 3px rgba(20,60,40,.15)}' +
            '.hc-plot{width:100%;height:' + PLOT_H + 'px;position:relative}' +
            '.hc-plot svg{display:block;width:100%;height:' + PLOT_H + 'px;overflow:visible}' +
            '.hc-col{fill:transparent}.hc-g:hover .hc-col{fill:#f3f7f3}.hc-g:hover .hc-b{filter:brightness(1.15)}' +
            '.hc-foot{display:flex;justify-content:center;align-items:center;gap:8px;font-size:12px;color:#4b5f54;margin-top:8px;flex-wrap:wrap}' +
            '.hc-foot i{width:12px;height:12px;border-radius:3px;display:inline-block}' +
            '.hc-foot b{color:#1d4d3a}.hc-err{color:#b64b45}' +
            '.hc-hide{display:none!important}' +
            '@media(max-width:560px){.hc-bar{justify-content:center}}';
        document.head.appendChild(s);
    }

    // ---------- Komponen satu graf ----------
    function Chart(boxId, opts) {
        var box = document.getElementById(boxId);
        if (!box) return null;
        var self = { opts: opts, period: 'month', offset: 0, events: [], error: '' };

        // Sembunyikan legenda/nota asal yang bersebelahan
        var sib = box.nextElementSibling;
        while (sib && (sib.classList.contains('legend') || sib.classList.contains('transfer-note'))) {
            sib.classList.add('hc-hide'); sib = sib.nextElementSibling;
        }

        box.innerHTML =
            '<div class="hc"><div class="hc-bar">' +
              '<div class="hc-nav"><button type="button" class="hc-arrow" data-a="prev" aria-label="Previous">\u2039</button>' +
                '<span class="hc-range"></span>' +
                '<button type="button" class="hc-arrow" data-a="next" aria-label="Next">\u203A</button>' +
                '<button type="button" class="hc-today" data-a="today" hidden>Today</button></div>' +
              '<div class="hc-seg" role="group" aria-label="Period"></div>' +
            '</div><div class="hc-plot"></div>' +
            '<div class="hc-foot"><i style="background:' + opts.color + '"></i><span></span></div></div>';

        var seg = box.querySelector('.hc-seg');
        PERIODS.forEach(function (p) {
            var b = document.createElement('button');
            b.type = 'button'; b.textContent = p[1]; b.dataset.p = p[0];
            seg.appendChild(b);
        });
        self.box = box;
        self.plot = box.querySelector('.hc-plot');
        self.rangeEl = box.querySelector('.hc-range');
        self.footEl = box.querySelector('.hc-foot span');
        self.todayBtn = box.querySelector('.hc-today');

        box.addEventListener('click', function (e) {
            var pb = e.target.closest('[data-p]'), ab = e.target.closest('[data-a]');
            if (pb) { self.period = pb.dataset.p; self.offset = 0; self.render(); }
            else if (ab) {
                var a = ab.dataset.a;
                if (a === 'prev') self.offset -= 1;
                else if (a === 'next') self.offset += 1;
                else self.offset = 0;
                self.render();
            }
        });

        self.render = function () {
            var w = buildWindow(self.period, self.offset, klToday());
            var vals = tally(self.events, w.buckets);
            var total = vals.reduce(function (a, b) { return a + b; }, 0);
            box.querySelectorAll('.hc-seg button').forEach(function (b) {
                var on = b.dataset.p === self.period;
                b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
            self.rangeEl.textContent = w.range;
            self.todayBtn.hidden = self.offset === 0;
            if (self.error) {
                self.footEl.innerHTML = '<span class="hc-err"></span>';
                self.footEl.firstChild.textContent = self.error;
            } else {
                self.footEl.innerHTML = opts.legend + ': <b>' + (Math.round(total * 100) / 100) + '</b> in this view';
            }
            drawChart(self.plot, w.buckets, vals, opts.color, opts.unit, self.period);
        };
        self.render();
        if (window.ResizeObserver) {
            var last = 0;
            new ResizeObserver(function () {
                var w = self.plot.clientWidth;
                if (Math.abs(w - last) > 1) { last = w; self.render(); }
            }).observe(self.plot);
        }
        return self;
    }

    // ---------- Data ----------
    function getJson(url) {
        return fetch(url, { cache: 'no-store', credentials: 'same-origin' }).then(function (r) {
            return r.json().then(function (j) {
                if (!r.ok || !j.success) throw new Error(j.message || 'Request failed.');
                return j.data;
            });
        });
    }

    var charts = {};
    function loadAll() {
        getJson('/api/pickup/list').then(function (rows) {
            charts.pickups.error = '';
            charts.pickups.events = rows.map(function (p) { return { day: dayOfRaw(p.scheduled_pickup_time), v: 1 }; });
            charts.pickups.render();
        }).catch(function () { charts.pickups.error = 'Unable to load pickup data.'; charts.pickups.render(); });

        getJson('/api/pickup/slots?all=1').then(function (rows) {
            charts.bookings.error = '';
            charts.bookings.events = rows.map(function (s) { return { day: dayOfRaw(s.slot_start), v: Number(s.current_bookings) || 0 }; });
            charts.bookings.render();
        }).catch(function () { charts.bookings.error = 'Unable to load slot data.'; charts.bookings.render(); });

        getJson('/api/hub-transfers').then(function (rows) {
            charts.transfers.error = '';
            charts.transfers.events = rows.map(function (t) { return { day: dayOfInstant(t.sentdatetime), v: 1 }; });
            charts.transfers.render();
        }).catch(function () { charts.transfers.error = 'Unable to load transfer data.'; charts.transfers.render(); });
    }

    function boot() {
        injectStyle();

        // Graf asal tidak lagi melukis ke 3 bekas ini
        var original = window.barChart;
        var mine = { chartPickups: 1, chartBookings: 1, chartTransfers: 1 };
        window.barChart = function (id) {
            if (mine[id]) return;
            if (typeof original === 'function') return original.apply(this, arguments);
        };

        // Tajuk tidak lagi menyebut "Monthly" / tahun tetap
        var h = function (id, text) {
            var card = document.getElementById(id);
            card = card && card.closest('section');
            var t = card && card.querySelector('h2');
            if (t) t.textContent = text;
        };
        h('chartPickups', 'Pickups');
        h('chartBookings', 'Slot Bookings');
        h('chartTransfers', 'Hub Transfers to Quality Check');

        charts.pickups = Chart('chartPickups', { color: COLOR_GREEN, unit: 'pickups', legend: 'Total pickups' });
        charts.bookings = Chart('chartBookings', { color: COLOR_BROWN, unit: 'places booked', legend: 'Places booked' });
        charts.transfers = Chart('chartTransfers', { color: COLOR_GREEN, unit: 'transfers', legend: 'Transfers sent to Quality Check' });
        if (!charts.pickups || !charts.bookings || !charts.transfers) return;
        var tBox = document.getElementById('chartTransfers');
        if (tBox) tBox.style.marginTop = '18px';

        loadAll();
        document.addEventListener('visibilitychange', function () { if (!document.hidden) loadAll(); });
        window.refreshHubCharts = loadAll;
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
