require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');

// ======================================
// DATABASE CONNECTION
// ======================================

const { poolPromise } = require('./db');


// ======================================
// IMPORT ROUTES
// ======================================

// Authentication
const authRoutes = require('./auth');

// Hub Modules
const qualityCheckRoutes = require('./pages/api/hub/Quality_Check');
const foodListingRoutes = require('./pages/api/hub/Food_Listing');

// Module 1 - Coffee Waste and Branch Transfer
const coffeeListingRoutes = require('./pages/api/hub/Coffee_Listing');
const branchTransferRoutes = require('./pages/api/branch/Branch_Transfer');

// Module 5 - Waste Tracking and Analytics
const trackingRoutes = require('./pages/api/admin/tracking');
const analyticsRoutes = require('./pages/api/admin/analytics');


const app = express();
const PORT = process.env.PORT || 3000;


// ======================================
// MIDDLEWARE
// ======================================

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Frontend and uploaded images
app.use(express.static(path.join(__dirname, 'public')));


// ======================================
// API ROUTES
// ======================================

// Authentication Routes
app.use('/api/auth', authRoutes);

// Quality Check Routes
app.use('/api/quality-check', qualityCheckRoutes);

// Food Listing Routes
app.use('/api/food-listing', foodListingRoutes);

// Module 1 - Coffee Waste Listing
app.use('/api/hub/coffee-listing', coffeeListingRoutes);

// Module 1 - Branch Transfer
app.use('/api/branch/transfer', branchTransferRoutes);

// Module 5 - Tracking
app.use('/api/module5/tracking', trackingRoutes);

// Module 5 - Analytics
app.use('/api/module5/analytics', analyticsRoutes);


// ======================================
// TEST DATABASE CONNECTION (SQL SERVER)
// ======================================

app.get('/api/test-db', async (req, res) => {

    try {

        const pool = await poolPromise;

        const result = await pool.request().query(
            'SELECT DB_NAME() AS DatabaseName'
        );

        res.json({
            success: true,
            message: 'Database connected successfully!',
            database: result.recordset[0].DatabaseName
        });

    } catch (err) {

        console.error(err.message);

        res.status(500).json({
            success: false,
            message: 'Database connection failed'
        });

    }

});


// ======================================
// START SERVER
// ======================================

app.listen(PORT, () => {

    console.log(`Waste2Worth server running at http://localhost:${PORT}`);

    console.log('Coffee Listing API registered: /api/hub/coffee-listing');

    console.log('Branch Transfer API registered: /api/branch/transfer');

});