const oracledb = require('oracledb');
require('dotenv').config();

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;

async function getOracleConnection() {
    try {
        const connection = await oracledb.getConnection({
            user: process.env.ORACLE_USER,
            password: process.env.ORACLE_PASSWORD,
            connectString: process.env.ORACLE_CONNECT_STRING
        });
        console.log('Connected to Oracle Database successfully!');
        return connection;
    } catch (err) {
        console.error('Oracle Database connection failed:', err);
        throw err;
    }
}

module.exports = { oracledb, getOracleConnection };