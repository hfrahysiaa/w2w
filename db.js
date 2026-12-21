const sql = require('mssql');
const { Pool } = require('pg');

require('dotenv').config();

// ===================================
// SQL SERVER CONNECTION (YOUR DATABASE)
// ===================================

const config = {
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    server: process.env.DB_SERVER,
    port: Number(process.env.DB_PORT || 1433),
    database: process.env.DB_NAME,

    options: {
        encrypt: false,
        trustServerCertificate: true
    },

    pool: {
        max: 10,
        min: 0,
        idleTimeoutMillis: 30000
    }
};

if (
    !config.user ||
    !config.password ||
    !config.server ||
    !config.database
) {
    throw new Error('Missing SQL Server settings in .env');
}

const poolPromise = new sql.ConnectionPool(config)
    .connect()
    .then(pool => {
        console.log('Connected to SQL Server successfully!');
        return pool;
    })
    .catch(err => {
        console.error('SQL Server connection failed:', err);
        throw err;
    });

// ===================================
// POSTGRESQL CONNECTION (FRIEND DATABASE)
// ===================================

const pgPool = new Pool({
    host: process.env.COFFEE_DB_HOST,
    port: Number(process.env.COFFEE_DB_PORT || 5432),
    user: process.env.COFFEE_DB_USER,
    password: process.env.COFFEE_DB_PASSWORD,
    database: process.env.COFFEE_DB_DATABASE
});

pgPool.connect()
    .then(client => {
        console.log('Connected to PostgreSQL successfully!');
        client.release();
    })
    .catch(err => {
        console.error('PostgreSQL connection failed:', err.message);
    });

// ===================================
// EXPORT CONNECTIONS
// ===================================

module.exports = {
    sql,
    poolPromise,
    pgPool
};