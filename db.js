
const sql = require('mssql');
<<<<<<< HEAD
require('dotenv').config();
=======
//require('dotenv').config();
>>>>>>> origin/main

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

// Check environment variables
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
        console.error('Database connection failed:', err);
        //throw err;
    });

module.exports = { sql, poolPromise };
