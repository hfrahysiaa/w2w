const oracledb = require('oracledb');
require('dotenv').config();

// Hasil query sebagai objek, commit automatik
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.autoCommit = true;

let pool;

async function getPool() {
    if (!pool) {
        pool = await oracledb.createPool({
            user: process.env.ORACLE_USER,
            password: process.env.ORACLE_PASSWORD,
            connectString: process.env.ORACLE_CONNECT_STRING,
            poolMin: 1,
            poolMax: 5,
            poolIncrement: 1
        });
        console.log('Pickup Oracle pool created!');
    }
    return pool;
}

// Bantu: buka sambungan, jalankan query, tutup semula
async function execute(sql, binds = [], options = {}) {
    const p = await getPool();
    const conn = await p.getConnection();
    try {
        return await conn.execute(sql, binds, options);
    } finally {
        await conn.close();
    }
}

module.exports = { getPool, execute };