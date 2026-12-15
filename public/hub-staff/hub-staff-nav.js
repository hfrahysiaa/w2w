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
        donateFood: '/hub-staff/donate-food.html',
        donateCoffee: '/hub-staff/donate-coffee.html'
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
        { icon: '👤', label: 'My Profile',            href: '/hub-staff/hub-staff-profile.html', soon: 'My Profile' },
        { icon: '🏠', label: 'Dashboard',             href: '/hub-staff/hub-staff-dashboard.html' },
        { icon: '✅', label: 'Verify Pickup',         href: '/hub-staff/verify-pickup.html' },
        { icon: '📦', label: 'Pickup Management',     href: '/hub-staff/pickup-management.html' },
        { icon: '🍞', label: 'Donate Food',           href: LINKS.donateFood,   donate: 'food' },
        { icon: '☕', label: 'Donate Coffee Grounds', href: LINKS.donateCoffee, donate: 'coffee' }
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
        a.append(item.icon + ' ');
        a.appendChild(el('span', '', item.label));
        return a;
    }

    function renderSidebar() {
        var aside = document.getElementById('hubSidebar');
        if (!aside) return;
        aside.replaceChildren();

        var logo = el('div', 'logo', 'Waste2Worth');
        logo.appendChild(el('small', '', 'GIVING WASTE A PURPOSE'));

        var profile = el('div', 'profile');
        profile.appendChild(el('b', '', user.fullName || user.name || 'Hub Staff'));
        profile.appendChild(el('small', '', 'Hub Staff Workspace'));

        aside.append(logo, profile, el('div', 'nav-label', 'MAIN MENU'));

        var here = location.pathname;
        MENU.forEach(function (item) {
            var a = link(item, item.href && here === item.href ? 'active' : '');
            if (item.soon) a.dataset.soon = item.soon;
            if (item.donate) a.dataset.donate = item.donate;
            aside.appendChild(a);
        });

        aside.appendChild(el('div', 'nav-label', 'ACCOUNT'));
        aside.appendChild(link({ icon: '←', label: 'Back to Homepage', href: '/index.html' }));
        var logout = link({ icon: '↪', label: 'Logout', href: '#' }, 'logout');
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
