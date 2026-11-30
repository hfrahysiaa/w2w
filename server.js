
const express = require('express');
const cors = require('cors');
const path = require('path');

const authRoutes = require('./auth');
const qualityCheckRoutes = require('./pages/api/hub/Quality_Check');
const foodListingRoutes = require('./pages/api/hub/Food_Listing');

const app = express();
const PORT = 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Frontend
app.use(express.static(path.join(__dirname, 'public')));

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/quality-check', qualityCheckRoutes);
app.use('/api/food-listing', foodListingRoutes);

// Start Server
app.listen(PORT, () => {
    console.log(`Waste2Worth server running at http://localhost:${PORT}`);
});
