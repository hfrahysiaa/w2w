const { Pool } = require('pg');
require('dotenv').config();

const coffeePool = new Pool({

    host: process.env.COFFEE_DB_HOST,
    port: Number(process.env.COFFEE_DB_PORT),
    database: process.env.COFFEE_DB_DATABASE,
    user: process.env.COFFEE_DB_USER,
    password: process.env.COFFEE_DB_PASSWORD,

    // Connection pool settings
    max: 10,

    connectionTimeoutMillis: 15000,

    idleTimeoutMillis: 30000,

    query_timeout: 30000,

    // Keep remote connection alive
    keepAlive: true,

    keepAliveInitialDelayMillis: 10000

});

// Handle unexpected idle connection errors
coffeePool.on('error', (err) => {

    console.error(
        'PostgreSQL connection error:',
        err.message
    );

});

module.exports = coffeePool;