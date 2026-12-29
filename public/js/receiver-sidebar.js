(function () {

    'use strict';

    const DEFAULT_AVATAR =
        '/images/profile/default-avatar.svg';

    const PROFILE_API =
        '/api/receiver/profile';

    // ======================================
    // CREATE SIDEBAR
    // ======================================

    function createSidebar() {

        const sidebar = document.getElementById(
            'receiverSidebar'
        );

        if (!sidebar) return;

        sidebar.innerHTML = `

            <h2>🌱 Waste2Worth</h2>

            <p class="sidebar-subtitle">
                Receiver Portal
            </p>

            <div class="sidebar-profile">

                <img
                    id="sharedSidebarAvatar"
                    class="sidebar-avatar"
                    src="${DEFAULT_AVATAR}"
                    alt="Receiver profile picture"
                >

                <div
                    id="sharedSidebarName"
                    class="sidebar-name">
                    Receiver
                </div>

                <p
                    id="sharedSidebarCategory"
                    class="sidebar-category">
                    Loading...
                </p>

            </div>

            <nav>

                <a href="/receiver/receiver-dashboard.html">
                    <i class="fa-solid fa-house"></i>
                    Dashboard
                </a>

                <a href="/receiver/my-claims.html">
                    <i class="fa-solid fa-box"></i>
                    My Claims
                </a>

                <a href="/receiver/book-pickup.html">
                    <i class="fa-solid fa-ticket"></i>
                    Get Pickup QR
                </a>

                <a href="/receiver/my-pickup.html">
                    <i class="fa-solid fa-qrcode"></i>
                    My Pickup
                </a>

                <a href="/receiver/profile.html">
                    <i class="fa-solid fa-user"></i>
                    My Profile
                </a>

            </nav>

        `;

        // Highlight current page

        sidebar.querySelectorAll('nav a')
            .forEach(link => {

                if (
                    new URL(link.href).pathname ===
                    window.location.pathname
                ) {

                    link.classList.add('active');

                    link.setAttribute(
                        'aria-current',
                        'page'
                    );

                }

            });

    }


    // ======================================
    // LOAD LATEST RECEIVER PROFILE
    // ======================================

    async function loadReceiverProfile() {

        try {

            const response = await fetch(
                PROFILE_API,
                {
                    credentials: 'same-origin',
                    cache: 'no-store'
                }
            );

            if (response.status === 401) {

                window.location.href = '/login.html';

                return;

            }

            const data = await response.json();

            if (!response.ok || !data.success) {

                throw new Error(
                    data.message ||
                    'Unable to load receiver profile.'
                );

            }

            const profile = data.profile;

            const name =
                profile.DisplayName ||
                profile.ReceiverName ||
                'Receiver';

            const category = String(
                profile.ReceiverCategory ||
                'Receiver'
            ).replaceAll('_', ' ');

            const picture =
                profile.ProfilePicture ||
                DEFAULT_AVATAR;


            // Update sidebar name

            const sidebarName = document.getElementById(
                'sharedSidebarName'
            );

            if (sidebarName) {

                sidebarName.textContent = name;

            }


            // Update sidebar category

            const sidebarCategory = document.getElementById(
                'sharedSidebarCategory'
            );

            if (sidebarCategory) {

                sidebarCategory.textContent = category;

            }


            // Update sidebar profile picture

            const avatar = document.getElementById(
                'sharedSidebarAvatar'
            );

            if (avatar) {

                avatar.onerror = function () {

                    this.onerror = null;

                    this.src = DEFAULT_AVATAR;

                };

                avatar.src = picture;

            }


            // Update dashboard welcome message
// Update receiver name on My Claims page

const claimsReceiverName = document.getElementById(
    'claimsReceiverName'
);

if (claimsReceiverName) {

    claimsReceiverName.textContent =
        `Receiver: ${name}`;

}

            // Update receiver name on pickup page

const pickupReceiverName = document.getElementById(
    'pickupReceiverName'
);

if (pickupReceiverName) {

    pickupReceiverName.textContent =
        `Receiver: ${name}`;

}

            const welcome = document.getElementById(
                'welcome'
            );

            if (welcome) {

                welcome.textContent =
                    `Welcome, ${name}!`;

            }


            // Update dashboard category

            const categoryText = document.getElementById(
                'category'
            );

            if (categoryText) {

                categoryText.textContent =
                    `Receiver category: ${category}`;

            }

        } catch (error) {

            console.error(
                'Receiver sidebar error:',
                error
            );

            const category = document.getElementById(
                'sharedSidebarCategory'
            );

            if (category) {

                category.textContent =
                    'Profile unavailable';

            }

        }

    }


    // ======================================
    // MOBILE SIDEBAR
    // ======================================

    function setupMobileSidebar() {

        const sidebar = document.getElementById(
            'receiverSidebar'
        );

        const overlay = document.getElementById(
            'receiverOverlay'
        );

        const button = document.getElementById(
            'receiverMenuToggle'
        );

        if (!sidebar || !overlay || !button) return;

        function setOpen(open) {

            sidebar.classList.toggle('open', open);

            overlay.classList.toggle('show', open);

            button.setAttribute(
                'aria-expanded',
                String(open)
            );

        }

        button.addEventListener('click', () => {

            setOpen(
                !sidebar.classList.contains('open')
            );

        });

        overlay.addEventListener('click', () => {

            setOpen(false);

        });

        document.addEventListener('keydown', event => {

            if (event.key === 'Escape') {

                setOpen(false);

            }

        });

    }


    // ======================================
    // START SIDEBAR
    // ======================================

    function initSidebar() {

        createSidebar();

        setupMobileSidebar();

        loadReceiverProfile();

    }

    if (document.readyState === 'loading') {

        document.addEventListener(
            'DOMContentLoaded',
            initSidebar
        );

    } else {

        initSidebar();

    }

    // Refresh when returning to a cached page

    window.addEventListener('pageshow', event => {

        if (event.persisted) {

            loadReceiverProfile();

        }

    });

})();