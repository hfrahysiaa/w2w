const { sql, poolPromise } = require('./db');
const coffeePool = require('./coffeeDB');

const {
    syncFoodListingToMariaDB
} = require('./pages/api/hub/Food_Listing');

let isRunning = false;

// ======================================
// AUTOMATIC FOOD AND COFFEE WASTAGE
// ======================================

async function checkExpiredListings() {

    if (isRunning) return;

    isRunning = true;

    try {

        // ======================================
        // 1. UPDATE FOOD STATUS - SQL SERVER
        // ======================================

        const pool = await poolPromise;

        const foodResult = await pool.request().query(`

            UPDATE dbo.Surplus_Food_Listing

            SET FoodStatus =

                CASE

                    WHEN ExpiryDateTime <=
                        DATEADD(
                            DAY,
                            -2,
                            DATEADD(HOUR, 8, GETUTCDATE())
                        )

                    THEN 'Wastage'

                    ELSE 'Expired'

                END

            WHERE ExpiryDateTime IS NOT NULL

            AND ExpiryDateTime <=
                DATEADD(HOUR, 8, GETUTCDATE())

            AND FoodStatus IN ('Available', 'Expired')

            AND Quantity > 0

        `);

        const updatedFood =
            foodResult.rowsAffected[0] || 0;

        // Synchronise updated food status to MariaDB
        if (updatedFood > 0) {

            await syncFoodListingToMariaDB();

            console.log(
                `${updatedFood} food listing(s) updated and synced.`
            );

        }

        // ======================================
        // 2. UPDATE COFFEE STATUS - POSTGRESQL
        // ======================================

        const coffeeResult = await coffeePool.query(`

            UPDATE public.coffee_waste_listing

            SET coffeestatus =

                CASE

                    WHEN expirydatetime <=
                        (
                            CURRENT_TIMESTAMP
                            AT TIME ZONE 'Asia/Kuala_Lumpur'
                        ) - INTERVAL '2 days'

                    THEN 'Wastage'

                    ELSE 'Expired'

                END

            WHERE expirydatetime IS NOT NULL

            AND expirydatetime <=
                (
                    CURRENT_TIMESTAMP
                    AT TIME ZONE 'Asia/Kuala_Lumpur'
                )

            AND LOWER(TRIM(coffeestatus))
                IN ('available', 'expired')

            AND COALESCE(weight_kg, 0) > 0

        `);

        const updatedCoffee = coffeeResult.rowCount;

        if (updatedCoffee > 0) {

            console.log(
                `${updatedCoffee} coffee listing(s) updated.`
            );

        }

    } catch (error) {

        console.error(
            'Automatic expiry scheduler error:',
            error
        );

    } finally {

        isRunning = false;

    }

}

module.exports = {
    checkExpiredListings
};