require('dotenv').config();

const fs = require('fs');
const session = require('express-session');
const express = require('express');
const cors = require('cors');
const path = require('path');

// ======================================
// DATABASE CONNECTIONS
// ======================================

const coffeePool = require('./coffeeDB');
const { poolPromise } = require('./db');

// ======================================
// IMPORT API ROUTES
// ======================================

// Authentication
const authRoutes = require('./auth');

// Audit
const auditRoutes = require('./auditRoutes');

// Module 1 - Coffee Waste and Branch Transfer
const coffeeListingRoutes = require('./pages/api/hub/Coffee_Listing');
const branchTransferRoutes = require('./pages/api/branch/Branch_Transfer');
const branchProfileRoutes = require('./pages/api/branch/Branch_Profile');

// Quality Check and Surplus Food
const qualityCheckRoutes = require('./pages/api/hub/Quality_Check');
const foodListingRoutes = require('./pages/api/hub/Food_Listing');
const {checkExpiredListings} = require('./expiryScheduler');

// Module 3 - Receiver Module
const receiverDashboardRoutes = require('./pages/api/receiver/Receiver_Dashboard');
const receiverFoodRoutes = require('./pages/api/receiver/Receiver_Food');
const claimsRoutes = require('./pages/api/receiver/claims');

// Module 4 - Pickup and Collection
const pickupRoutes = require('./pages/api/pickup/pickup');
const { checkExpiredClaims } = claimsRoutes;
// Receiver Profile
const profileRoutes = require('./pages/api/receiver/profile');

// Hub Staff Profile (auto-detect lokasi fail jika ada)
const hubProfileCandidates = [
    path.join(__dirname, 'pages/api/hub-staff/Hub_Profile.js'),
    path.join(__dirname, 'pages/api/hub/Hub_Profile.js'),
    path.join(__dirname, 'routes/hub/Hub_Profile.js'),
    path.join(__dirname, 'Hub_Profile.js')
];
const hubProfilePath = hubProfileCandidates.find((p) => fs.existsSync(p));
const hubProfileRoutes = hubProfilePath ? require(hubProfilePath) : null;

// Module 5 - Waste Tracking and Analytics
const trackingRoutes = require('./pages/api/admin/tracking');
const analyticsRoutes = require('./pages/api/admin/analytics');
const adminProfileRoutes = require('./pages/api/admin/profile');
const donationsRoutes = require('./pages/api/admin/donation');
const staffRoutes = require('./pages/api/admin/staff');
const foodManagementRoutes = require('./pages/api/admin/food-management');
const backupRecoveryRoutes = require('./pages/api/admin/backup-recovery');
const { startBackupScheduler } = require('./services/backupScheduler');

// ======================================
// EXPRESS APPLICATION
// ======================================

const app = express();
const PORT = process.env.PORT || 3000;

// ======================================
// MIDDLEWARE
// ======================================

app.use(cors());
app.use(express.json());

// ======================================
// SESSION AUTHENTICATION
// ======================================

app.use(session({
    name: 'w2w.sid',
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        maxAge: 24 * 60 * 60 * 1000
    }
}));

// ======================================
// FRONTEND
// ======================================

app.use(express.static(path.join(__dirname, 'public')));

// ======================================
// API ROUTES
// ======================================

// Authentication
app.use('/api/auth', authRoutes);

// Audit Trail
app.use('/api', auditRoutes);

// Module 1 - Coffee Waste and Branch Transfer
app.use('/api/hub/coffee-listing', coffeeListingRoutes);
app.use('/api/branch/transfer', branchTransferRoutes);
app.use('/api/branch/profile', branchProfileRoutes);

// Quality Check
app.use('/api/quality-check', qualityCheckRoutes);

// Surplus Food
app.use('/api/food-listing', foodListingRoutes);

// Module 3 - Receiver
app.use('/api/receiver/dashboard', receiverDashboardRoutes);
app.use('/api/receiver/food', receiverFoodRoutes);
app.use('/api/receiver/claims', claimsRoutes);
app.use('/api/receiver/profile', profileRoutes);

// Module 4 - Pickup and Collection & Hub Staff Profile
app.use('/api/pickup', pickupRoutes);
if (hubProfileRoutes) {
    app.use('/api/hub/profile', hubProfileRoutes);
} else {
    console.warn('[warn] Hub_Profile.js not found; /api/hub/profile not mounted.');
}
app.use('/api/staff-profile', require('./pages/api/hub-staff/Staff_Profile'));
app.use('/api/hub-staff/transfer', require('./pages/api/hub-staff/Hub_Transfer'));
app.use('/api/hub-transfers', require('./pages/api/hub-staff/Hub_Transfers'));

// Module 5 - Waste Tracking and Analytics
app.use('/api/admin/tracking', trackingRoutes);
app.use('/api/admin/analytics', analyticsRoutes);
app.use('/api/admin/profile', adminProfileRoutes);
app.use('/api/admin/donation', donationsRoutes);
app.use('/api/admin/staff', staffRoutes);
app.use('/api/admin/food-management', foodManagementRoutes);
app.use('/api/admin/backup-recovery', backupRecoveryRoutes);

// Test Database Connection (SQL Server)
app.get('/api/test-db', async (req, res) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request().query('SELECT DB_NAME() AS DatabaseName');
        res.json({
            success: true,
            message: 'Database connected successfully!',
            database: result.recordset[0].DatabaseName
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Database connection failed'
        });
    }
});

// ======================================
// PUBLIC COFFEE WASTE LISTING (EXPIRED ALLOWED FOR CLAIM)
// ======================================

app.get('/api/coffee-listing', async (req, res) => {
    try {
        const result = await coffeePool.query(`
            SELECT
                coffeeid,
                weight_kg,
                preparationdatetime,
                expirydatetime,
                coffeestatus,
                CASE
                    WHEN expirydatetime <=
                        (CURRENT_TIMESTAMP
                        AT TIME ZONE 'Asia/Kuala_Lumpur')
                    THEN 'Expired'
                    ELSE 'Non-Expired'
                END AS "ExpiryStatus",
                TRUE AS "CanClaim"
            FROM public.coffee_waste_listing
            WHERE weight_kg > 0
            AND LOWER(TRIM(coffeestatus)) IN ('available', 'expired')
            ORDER BY expirydatetime ASC
        `);

        return res.json({
            success: true,
            data: result.rows
        });
    } catch (error) {
        console.error('Coffee listing error:', error);
        return res.status(500).json({
            success: false,
            message: 'Unable to load coffee waste.'
        });
    }
});

// ======================================
// TEST SQL SERVER PERMISSIONS
// ======================================

app.get('/api/test-permission', async (req, res) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request().query(`
            SELECT
                DB_NAME() AS DatabaseName,
                ORIGINAL_LOGIN() AS LoginName,
                USER_NAME() AS DatabaseUser,
                HAS_PERMS_BY_NAME('dbo.Surplus_Food_Listing', 'OBJECT', 'SELECT') AS CanSelect,
                HAS_PERMS_BY_NAME('dbo.Surplus_Food_Listing', 'OBJECT', 'UPDATE') AS CanUpdate
        `);
        res.json(result.recordset);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: error.message });
    }
});

// ======================================
// START SERVER
// ======================================

app.listen(PORT, (err) => {
    if (err) {
        console.error('Listen error:', err);
        process.exit(1);
    }

    console.log(`Waste2Worth server running at http://localhost:${PORT}`);

    startBackupScheduler();

    // NEW: Automatic claim cancellation
    void checkExpiredClaims();

    setInterval(() => {
        void checkExpiredClaims();
    }, 60 * 1000);

     // ======================================
    // AUTOMATIC FOOD AND COFFEE WASTAGE
    // ======================================

    void checkExpiredListings();

    setInterval(() => {

        void checkExpiredListings();

    }, 60 * 1000);

    
});