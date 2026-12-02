const { Pool } = require('pg');
require('dotenv').config();

const coffeePool = new Pool({
    host: process.env.COFFEE_DB_HOST,
    port: Number(process.env.COFFEE_DB_PORT),
    database: process.env.COFFEE_DB_DATABASE,
    user: process.env.COFFEE_DB_USER,
    password: process.env.COFFEE_DB_PASSWORD
});

module.exports = coffeePool;