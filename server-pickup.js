require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const pickupRoutes = require('./pages/api/pickup/pickup');

const app = express();
const PORT = process.env.PICKUP_PORT || 3004;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api/pickup', pickupRoutes);

app.listen(PORT, () => {
    console.log(`Pickup dev server running at http://localhost:${PORT}`);
});