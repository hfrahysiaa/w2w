
const mariaPool = require('./mariaDB');

async function testProcedure() {
    try {
        const [rows] = await mariaPool.query(
            'CALL sp_GetReceiverClaimSummary(?)',
            [11]
        );

        console.log('Stored procedure result:');
        console.log(rows[0]);

    } catch (error) {
        console.error('Stored procedure error:', error.message);

    } finally {
        await mariaPool.end();
    }
}

testProcedure();
