// Notifikasi receiver: banner dalam halaman + notifikasi pelayar.
// Muatkan pada halaman receiver dengan: <script src="/receiver/receiver-notify.js"></script>
// Menyemak /api/pickup/notifications setiap minit.
(function () {
    'use strict';
    if (window.__w2wNotify) return;
    window.__w2wNotify = true;

    var POLL_MS = 60 * 1000;
    var REMIND_EVERY_MS = 60 * 60 * 1000;   // peringatan pelayar setiap 1 jam
    var user = null;
    try { user = JSON.parse(sessionStorage.getItem('w2wUser')); } catch (e) {}
    if (!user || String(user.role).toLowerCase() !== 'receiver') return;

    var demoHeaders = (user.accountType === 'Demo' && user.receiverID)
        ? { 'x-demo-receiver': String(user.receiverID) } : {};

    function store(key, value) {
        try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch (e) {}
        return null;
    }

    var box = document.createElement('div');
    box.id = 'w2wNotify';
    box.setAttribute('role', 'status');
    box.style.cssText = 'position:sticky;top:0;z-index:9999;display:none;';
    document.body.insertBefore(box, document.body.firstChild);

    var COLORS = {
        info:   { bg: '#e8f3ec', fg: '#1d5a3a', bd: '#b9d9c5' },
        warn:   { bg: '#fff4de', fg: '#8a5a00', bd: '#f1d79a' },
        urgent: { bg: '#fdebea', fg: '#a12626', bd: '#f1b9b6' }
    };

    function untilText(iso) {
        var d = new Date(iso);
        if (d.getHours() === 0 && d.getMinutes() === 0) return '12:00 AM (midnight)';
        return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    }

    function render(data) {
        box.replaceChildren();
        if (!data.notifications.length) { box.style.display = 'none'; return; }
        box.style.display = 'block';

        data.notifications.forEach(function (n) {
            var c = COLORS[n.level] || COLORS.info;
            var row = document.createElement('div');
            row.style.cssText = 'display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;' +
                'padding:12px 18px;font:14px Arial,sans-serif;background:' + c.bg + ';color:' + c.fg +
                ';border-bottom:1px solid ' + c.bd;

            var text = document.createElement('div');
            var strong = document.createElement('strong');
            strong.textContent = n.title;
            var span = document.createElement('span');
            span.textContent = ' ' + n.text + (data.window ? ' Pickup until ' + untilText(data.window.slot_end) + '.' : '');
            text.append(strong, span);

            var link = document.createElement('a');
            link.href = n.link;
            link.textContent = 'Open';
            link.style.cssText = 'color:' + c.fg + ';font-weight:bold;text-decoration:underline;';
            row.append(text, link);
            box.append(row);
        });

        if ('Notification' in window && Notification.permission === 'default') {
            var ask = document.createElement('div');
            ask.style.cssText = 'padding:8px 18px;font:13px Arial,sans-serif;background:#f3f6f2;color:#263b32;border-bottom:1px solid #dce5dd;';
            ask.append('Get alerts even when this tab is in the background. ');
            var btn = document.createElement('button');
            btn.textContent = 'Enable notifications';
            btn.style.cssText = 'border:none;background:#176047;color:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;';
            btn.addEventListener('click', function () {
                Notification.requestPermission().then(function () { poll(); });
            });
            ask.append(btn);
            box.append(ask);
        }
    }

    // Notifikasi pelayar: sekali bagi setiap tetingkap, kemudian peringatan setiap jam
    function browserNotify(data) {
        if (!('Notification' in window) || Notification.permission !== 'granted') return;
        var now = Date.now();
        data.notifications.forEach(function (n) {
            var stamp = 'w2wNotifiedAt:' + n.key;
            var last = Number(store(stamp) || 0);
            if (last && now - last < REMIND_EVERY_MS) return;
            store(stamp, String(now));
            try {
                new Notification(n.title, { body: n.text, tag: n.key });
            } catch (e) {}
        });
    }

    function poll() {
        fetch('/api/pickup/notifications', { credentials: 'same-origin', cache: 'no-store', headers: demoHeaders })
            .then(function (res) { return res.ok ? res.json() : null; })
            .then(function (json) {
                if (!json || !json.success) return;
                render(json.data);
                browserNotify(json.data);
            })
            .catch(function () { /* senyap: cuba lagi minit seterusnya */ });
    }

    poll();
    setInterval(poll, POLL_MS);
})();
