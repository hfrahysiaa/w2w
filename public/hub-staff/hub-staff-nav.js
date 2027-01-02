/* Waste2Worth: Hub Staff, sidebar dan tetapan kongsi
   Dimuatkan oleh semua halaman dalam public/hub-staff/. */
(function () {
    'use strict';

    // ---------------------------------------------------------
    // TETAPAN (ubah di sini sahaja, terpakai pada semua halaman)
    // ---------------------------------------------------------
    // Role yang dibenarkan masuk. Nilai dibandingkan selepas membuang
    // ruang, '_' dan '-' dan menukar kepada huruf kecil.
    // Untuk ujian dengan Demo Admin, tambah 'admin' dalam senarai ini.
    var ALLOWED_ROLES = ['hubstaff', 'hub'];

    // Alamat halaman Donate. Kosong = belum dibina (butang memaparkan mesej).
    var LINKS = {
        // Halaman posting milik pasukan QC (satu pelaksanaan sahaja)
        donateFood: '/hub/post-food.html',
        donateCoffee: '/hub/post-coffee.html'
    };

    // ---------------------------------------------------------
    // Semakan akses
    // ---------------------------------------------------------
    var user = null;
    try { user = JSON.parse(sessionStorage.getItem('w2wUser')); } catch (e) { user = null; }
    var role = String((user && user.role) || '').replace(/[\s_-]/g, '').toLowerCase();
    if (!user || ALLOWED_ROLES.indexOf(role) === -1) {
        location.replace('/login.html');
        return;
    }
    window.hubStaff = { user: user, links: LINKS };

    // ---------------------------------------------------------
    // Toast ringkas untuk fungsi yang belum disambungkan
    // ---------------------------------------------------------
    function toast(text) {
        var box = document.getElementById('hubToast');
        if (!box) {
            box = document.createElement('div');
            box.id = 'hubToast';
            box.setAttribute('role', 'status');
            box.style.cssText = 'position:fixed;right:24px;bottom:24px;max-width:340px;padding:14px 18px;' +
                'background:#1b5a45;color:#fff;border-radius:10px;font-size:13px;line-height:1.4;' +
                'box-shadow:0 8px 24px rgba(0,0,0,.18);z-index:9999;display:none;';
            document.body.appendChild(box);
        }
        box.textContent = text;
        box.style.display = 'block';
        clearTimeout(toast.timer);
        toast.timer = setTimeout(function () { box.style.display = 'none'; }, 4500);
    }

    // ---------------------------------------------------------
    // Sidebar
    // ---------------------------------------------------------
    var MENU = [
        { icon: '👤', label: 'My Profile',            href: '/hub-staff/hub-staff-profile.html' },
        { icon: '🏠', label: 'Dashboard',             href: '/hub-staff/hub-staff-dashboard.html' },
        { icon: '✅', label: 'Verify Pickup',         href: '/hub-staff/verify-pickup.html' },
        { icon: '📦', label: 'Pickup Management',     href: '/hub-staff/pickup-management.html' },
        { icon: '🚚', label: 'Send to QC',            href: '/hub-staff/send-to-qc.html' }
    ];

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function link(item, extraClass) {
        var a = el('a', 'nav-btn' + (extraClass ? ' ' + extraClass : ''));
        a.href = item.href || '#';
        a.appendChild(el('span', 'nav-ico', item.icon));
        a.appendChild(el('span', 'nav-txt', item.label));
        return a;
    }

    function renderSidebar() {
        var aside = document.getElementById('hubSidebar');
        if (!aside) return;
        aside.replaceChildren();

        var head = el('div', 'side-head');
        var logo = el('div', 'logo', 'Waste2Worth');
        logo.appendChild(el('small', '', 'GIVING WASTE A PURPOSE'));
        head.appendChild(logo);

        var fullName = user.fullName || user.name || 'Hub Staff';
        var profile = el('div', 'profile');
        profile.appendChild(el('div', 'avatar', String(fullName).trim().charAt(0).toUpperCase() || 'H'));
        var info = el('div', 'pinfo');
        info.appendChild(el('b', '', fullName));
        info.appendChild(el('small', '', 'Hub Staff Workspace'));
        profile.appendChild(info);
        profile.title = 'View My Profile';
        profile.addEventListener('click', function () {
            window.location.href = '/hub-staff/hub-staff-profile.html';
        });

        aside.append(head, profile, el('div', 'nav-label', 'MAIN MENU'));

        var here = location.pathname;
        MENU.forEach(function (item) {
            var a = link(item, item.href && here === item.href ? 'active' : '');
            if (item.soon) a.dataset.soon = item.soon;
            if (item.donate) a.dataset.donate = item.donate;
            aside.appendChild(a);
        });

        aside.appendChild(el('div', 'nav-spacer'));
        var logout = link({ icon: '\u21AA', label: 'Logout', href: '#' }, 'logout');
        logout.id = 'logoutBtn';
        aside.appendChild(logout);
    }

    function bindShortcuts() {
        document.addEventListener('click', function (event) {
            var target = event.target.closest('[data-donate], [data-soon]');
            if (!target) return;

            if (target.dataset.soon) {
                event.preventDefault();
                toast(target.dataset.soon + ' page is not built yet.');
                return;
            }

            var isFood = target.dataset.donate === 'food';
            var url = isFood ? LINKS.donateFood : LINKS.donateCoffee;
            event.preventDefault();
            if (url) { location.href = url; return; }
            toast((isFood ? 'Donate Food' : 'Donate Coffee Grounds') +
                ' page is not connected yet. Set its address in hub-staff-nav.js.');
        });
    }

    renderSidebar();
    bindShortcuts();
})();

/* Lencana bilangan pada menu "Verify Pickup" (bulatan biru).
   Menunjukkan berapa pickup SCHEDULED yang slotnya HARI INI dan masih menunggu untuk diambil
   (sama dengan senarai "Waiting for collection" > Today). Dikemas kini setiap 30 saat. */
(function () {
    'use strict';
    var REFRESH_MS = 30000;

    function findLink() {
        return document.querySelector('#hubSidebar a[href*="verify-pickup"]');
    }

    function todayKL() {
        var p = {};
        new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit' })
            .formatToParts(new Date()).forEach(function (x) { if (x.type !== 'literal') p[x.type] = x.value; });
        return p.year + '-' + p.month + '-' + p.day;
    }

    function paint(count, tries) {
        var a = findLink();
        if (!a) {                                  // sidebar belum siap, cuba sekali lagi sebentar nanti
            if ((tries || 0) < 10) setTimeout(function () { paint(count, (tries || 0) + 1); }, 300);
            return;
        }
        // Buang lencana lama pada menu lain (contoh: Pickup Management)
        document.querySelectorAll('#hubSidebar .booking-badge').forEach(function (b) {
            if (!a.contains(b)) b.remove();
        });
        var badge = a.querySelector('.booking-badge');
        if (!count) {
            if (badge) badge.remove();
            a.removeAttribute('title');
            return;
        }
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'booking-badge';
            badge.style.cssText = 'margin-left:auto;min-width:20px;height:20px;padding:0 6px;border-radius:10px;' +
                'background:#2563eb;color:#fff;font-size:11px;font-weight:700;line-height:1;' +
                'display:inline-flex;align-items:center;justify-content:center;';
            if (getComputedStyle(a).display !== 'flex') { a.style.display = 'flex'; a.style.alignItems = 'center'; }
            var label = a.querySelector('span'); if (label) label.style.whiteSpace = 'nowrap';
            a.appendChild(badge);
        }
        badge.textContent = count > 99 ? '99+' : String(count);
        a.title = count + ' pickup(s) waiting for collection today';
    }

    function load() {
        fetch('/api/pickup/list', { cache: 'no-store', credentials: 'same-origin' })
            .then(function (res) { return res.json(); })
            .then(function (json) {
                if (!json || !json.success) return;
                var today = todayKL();
                var n = (json.data || []).filter(function (p) {
                    return p.pickup_status === 'SCHEDULED' && String(p.scheduled_pickup_time || '').slice(0, 10) === today;
                }).length;
                paint(n);
            })
            .catch(function () { /* senyap: lencana tidak penting sehingga mengganggu halaman */ });
    }

    window.refreshBookingBadge = load;             // dipanggil selepas Verify / Missed / Cancel
    document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });

    function start() { load(); setInterval(load, REFRESH_MS); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

/* Sesi tamat (contoh: server di-restart) -> terus ke halaman login.
   Sesi disimpan dalam memori server, jadi ia hilang bila server restart, sedangkan pelayar masih
   menyimpan w2wUser. Tanpa blok ini halaman kelihatan hidup tetapi semua data kosong.
   Disemak: (1) sebaik halaman dibuka, (2) setiap 15 saat, (3) bila tab kembali aktif,
   (4) bila mana-mana panggilan /api/ dijawab 401. Server yang tidak dapat dihubungi (ralat rangkaian
   atau 5xx) TIDAK dianggap sesi tamat, jadi staf tidak dilog keluar tanpa sebab. */
(function () {
    'use strict';
    var CHECK_MS = 15000, leaving = false;

    function expired() {
        if (leaving) return;
        leaving = true;
        try { sessionStorage.removeItem('w2wUser'); } catch (e) {}
        location.replace('/login.html?expired=1');
    }

    function check() {
        fetch('/api/auth/me', { cache: 'no-store', credentials: 'same-origin' })
            .then(function (res) { if (res.status === 401) expired(); })
            .catch(function () { /* server tidak dapat dihubungi: abaikan */ });
    }

    // Pantau semua panggilan fetch ke /api/ pada halaman ini
    var nativeFetch = window.fetch;
    if (typeof nativeFetch === 'function') {
        window.fetch = function (input) {
            var p = nativeFetch.apply(this, arguments);
            try {
                var url = typeof input === 'string' ? input : (input && input.url) || '';
                var isApi = url.indexOf('/api/') !== -1;
                var isAuth = /\/api\/auth\/(login|logout|register|forgot|reset)/.test(url);
                if (isApi && !isAuth) {
                    p.then(function (res) { if (res && res.status === 401) expired(); }, function () {});
                }
            } catch (e) {}
            return p;
        };
    }

    document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
    setInterval(check, CHECK_MS);
    check();
})();

/* Reka bentuk sidebar (kemas) + boleh dilipat (minimize) dan dibuka semula (maximize).
   Pilihan disimpan dalam localStorage dan terpakai pada semua halaman Hub Staff.
   Mod lipat hanya menunjukkan ikon; letak tetikus pada ikon untuk melihat namanya. */
(function () {
    'use strict';
    var KEY = 'w2wHubSideCollapsed';
    var aside = document.getElementById('hubSidebar');
    if (!aside || aside.querySelector('.hub-side-toggle')) return;

    var W_CLOSED = 72;
    var fixedSide = getComputedStyle(aside).position === 'fixed';
    if (fixedSide) document.body.classList.add('hub-side-fixed');

    var S = '#hubSidebar';
    var css = document.createElement('style');
    css.textContent =
        // ---- Susun atur asas ----
        S + '{display:flex;flex-direction:column;box-sizing:border-box;min-height:100vh;overflow-y:auto;overflow-x:hidden;padding:18px 14px 16px;transition:width .2s ease,min-width .2s ease}' +
        '.hub-side-fixed .main{transition:margin-left .2s ease,width .2s ease}' +
        S + ' .side-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:16px}' +
        S + ' .logo{font-size:22px !important;line-height:1.1;margin:0 !important;padding:0 !important;min-width:0}' +
        S + ' .logo small{display:block;margin-top:4px;font-size:9.5px !important;letter-spacing:.09em}' +
        '.hub-side-toggle{flex:none;width:30px;height:30px;border:1px solid #d5e0d8;border-radius:8px;background:#fff;color:#4b5f54;font-size:15px;line-height:1;cursor:pointer;padding:0}' +
        '.hub-side-toggle:hover{background:#eef5ef;color:#155746}' +
        // ---- Kad profil ----
        S + ' .profile{display:flex;align-items:center;gap:10px;margin:0 0 18px !important;padding:10px 12px !important;border-radius:12px;background:#eef5f0;cursor:pointer}' +
        S + ' .profile:hover{background:#e6f0e9}' +
        S + ' .avatar{flex:none;width:34px;height:34px;border-radius:50%;background:#155746;color:#fff;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700}' +
        S + ' .pinfo{min-width:0}' +
        S + ' .pinfo b{display:block;font-size:13.5px;font-weight:700;color:#15392c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
        S + ' .pinfo small{display:block;font-size:11.5px;color:#7b8880;white-space:nowrap}' +
        S + ' .nav-label{margin:0 0 6px 6px !important;padding:0 !important;font-size:10.5px !important;letter-spacing:.08em;color:#9aa8a0}' +
        // ---- Menu ----
        S + ' .nav-btn{position:relative;display:flex !important;align-items:center;gap:12px;height:44px;margin:0 0 4px !important;padding:0 12px !important;border-radius:10px;' +
            'font-size:14px !important;font-weight:500 !important;color:#45574d !important;text-decoration:none;white-space:nowrap;box-sizing:border-box;background:transparent}' +
        S + ' .nav-btn:hover{background:#f1f6f2 !important;color:#15392c !important}' +
        S + ' .nav-btn.active{background:#e6f1ea !important;color:#155746 !important;font-weight:700 !important}' +
        S + ' .nav-btn.active::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:3px;border-radius:0 3px 3px 0;background:#155746}' +
        S + ' .nav-ico{flex:none;width:24px;text-align:center;font-size:18px;line-height:1}' +
        S + ' .nav-spacer{flex:1;min-height:12px}' +
        S + ' .nav-btn.logout{position:relative !important;margin:0 !important;color:#a33a34 !important;border-top:1px solid #e6ece8;border-radius:0 0 10px 10px;height:50px}' +
        S + ' .nav-btn.logout:hover{background:#fdf0ef !important}' +
        // ---- Mod lipat ----
        'body.hub-collapsed ' + S + '{width:' + W_CLOSED + 'px !important;min-width:' + W_CLOSED + 'px !important;padding:14px 10px 12px}' +
        'body.hub-collapsed.hub-side-fixed .main{margin-left:' + W_CLOSED + 'px !important;width:calc(100% - ' + W_CLOSED + 'px) !important}' +
        'body.hub-collapsed ' + S + ' .side-head{flex-direction:column-reverse;gap:10px;margin-bottom:14px}' +
        'body.hub-collapsed ' + S + ' .logo{font-size:0 !important;text-align:center}' +
        'body.hub-collapsed ' + S + ' .logo::before{content:"W2W";font-size:14px;font-weight:700;color:#155746}' +
        'body.hub-collapsed ' + S + ' .logo small{display:none}' +
        'body.hub-collapsed ' + S + ' .profile{justify-content:center;background:transparent;padding:0 !important;margin-bottom:14px !important}' +
        'body.hub-collapsed ' + S + ' .pinfo{display:none}' +
        'body.hub-collapsed ' + S + ' .nav-label{height:1px;margin:0 8px 10px !important;background:#e3ebe3;font-size:0 !important}' +
        'body.hub-collapsed ' + S + ' .nav-btn{justify-content:center;gap:0;width:44px;margin:0 auto 6px !important;padding:0 !important}' +
        'body.hub-collapsed ' + S + ' .nav-btn.active::before{top:12px;bottom:12px;left:-6px}' +
        'body.hub-collapsed ' + S + ' .nav-txt{display:none}' +
        'body.hub-collapsed ' + S + ' .nav-btn.logout{width:44px;border-radius:10px;border-top:0}' +
        'body.hub-collapsed ' + S + ' .booking-badge{position:absolute;top:3px;right:1px;margin:0 !important;min-width:16px !important;height:16px !important;font-size:10px !important;padding:0 4px !important}' +
        '@media (max-width:600px){.hub-side-toggle{display:none}}';
    document.head.appendChild(css);

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hub-side-toggle';
    var head = aside.querySelector('.side-head');
    if (head) head.appendChild(btn); else aside.insertBefore(btn, aside.firstChild);

    function apply(collapsed) {
        document.body.classList.toggle('hub-collapsed', collapsed);
        btn.textContent = collapsed ? '\u00BB' : '\u00AB';
        btn.title = collapsed ? 'Expand sidebar' : 'Minimise sidebar';
        btn.setAttribute('aria-label', btn.title);
        btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }

    var saved = false;
    try { saved = localStorage.getItem(KEY) === '1'; } catch (e) { saved = false; }
    apply(saved);

    btn.addEventListener('click', function () {
        var now = !document.body.classList.contains('hub-collapsed');
        apply(now);
        try { localStorage.setItem(KEY, now ? '1' : '0'); } catch (e) { /* tidak disimpan */ }
        // Carta dan jadual yang bergantung pada lebar dilukis semula selepas peralihan
        setTimeout(function () { window.dispatchEvent(new Event('resize')); }, 230);
    });

    // Nama menu sebagai tooltip ketika dilipat
    aside.addEventListener('mouseover', function (e) {
        var a = e.target.closest('.nav-btn');
        if (!a || !document.body.classList.contains('hub-collapsed') || a.title) return;
        var label = a.querySelector('.nav-txt');
        if (label) a.title = label.textContent;
    });
})();
