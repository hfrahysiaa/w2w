require('dotenv').config();
const session = require('express-session');
const express = require('express');
const cors = require('cors');
const path = require('path');

const coffeePool = require('./coffeeDB');
const { poolPromise } = require('./db');

const coffeeListingRoutes = require('./pages/api/hub/Coffee_Listing');
const branchTransferRoutes = require('./pages/api/branch/Branch_Transfer');

const authRoutes = require('./auth');
const qualityCheckRoutes = require('./pages/api/hub/Quality_Check');
const foodListingRoutes = require('./pages/api/hub/Food_Listing');
// Module 4 - Pickup and Collection
const pickupRoutes = require('./pages/api/pickup/pickup');

//Module 3 - Receiver Module
const receiverDashboardRoutes = require('./pages/api/receiver/Receiver_Dashboard');
const receiverFoodRoutes = require('./pages/api/receiver/Receiver_Food');
const claimsRoutes = require('./pages/api/receiver/claims');
const { checkExpiredClaims } = claimsRoutes;
// Receiver Profile
const profileRoutes = require('./pages/api/receiver/profile');

// Module 5 - Waste Tracking and Analytics
const trackingRoutes = require('./pages/api/admin/tracking');
const analyticsRoutes = require('./pages/api/admin/analytics');



const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Session Authentication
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

// Frontend
app.use(express.static(path.join(__dirname, 'public')));


// API Routes

// Routes

app.use('/api/auth', authRoutes);
app.use('/api/quality-check', qualityCheckRoutes);
app.use('/api/food-listing', foodListingRoutes);
app.use('/api/module5/tracking', trackingRoutes);
app.use('/api/module5/analytics', analyticsRoutes);
app.use('/api/pickup', pickupRoutes);
app.use('/api/receiver/dashboard', receiverDashboardRoutes);
app.use('/api/receiver/food',receiverFoodRoutes);
app.use('/api/receiver/claims', claimsRoutes);
app.use('/api/receiver/profile',profileRoutes);
app.use('/api/hub/coffee-listing', coffeeListingRoutes);
app.use('/api/branch/transfer', branchTransferRoutes);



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
                END AS "ExpiryStatus"

            FROM public.coffee_waste_listing

            WHERE weight_kg > 0

            AND LOWER(TRIM(coffeestatus))
                IN ('available', 'expired')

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

// Test SQL Server permissions
app.get('/api/test-permission', async (req, res) => {

    try {

        const pool = await poolPromise;

        const result = await pool.request().query(`

            SELECT
                DB_NAME() AS DatabaseName,
                ORIGINAL_LOGIN() AS LoginName,
                USER_NAME() AS DatabaseUser,

                HAS_PERMS_BY_NAME(
                    'dbo.Surplus_Food_Listing',
                    'OBJECT',
                    'SELECT'
                ) AS CanSelect,

                HAS_PERMS_BY_NAME(
                    'dbo.Surplus_Food_Listing',
                    'OBJECT',
                    'UPDATE'
                ) AS CanUpdate

        `);

        res.json(result.recordset);

    } catch (error) {

        console.error(error);

        res.status(500).json({
            message: error.message
        });

    }

});

// Start Server
app.listen(PORT, () => {

    console.log(
        `Waste2Worth server running at http://localhost:${PORT}`
    );

    // Check expired claims when server starts
    checkExpiredClaims();

    // Check expired claims every 1 minute
    setInterval(() => {

        checkExpiredClaims();

    }, 60 * 1000);

    console.log(
        'Automatic claim expiry checker started.'
    );

});