
const express = require('express');
const router = express.Router();

const mariaPool = require('../../../mariaDB');
const coffeePool = require('../../../coffeeDB');
// Food synchronisation from SQL Server to MariaDB
const {
    syncFoodListingToMariaDB
} = require('../hub/Food_Listing');

// ======================================
// GET RECEIVER DASHBOARD
// ======================================

router.get('/', async (req, res) => {

    try {

        // 1. Check receiver authentication
        const user = req.session?.user;

        if (!user || user.role !== 'receiver') {

            return res.status(401).json({
                success: false,
                message: 'Please login as a receiver.'
            });

        }

        const receiverID = req.session.user.receiverID;
        // Get receiver information from MariaDB
const [receivers] = await mariaPool.query(`

    SELECT
        ReceiverID,
        ReceiverName,
        Email,
        ReceiverPhone,
        ReceiverCategory,
        OrganizationRegNo,
        AccountStatus

    FROM Receiver

    WHERE ReceiverID = ?

`, [receiverID]);

// Get daily claim limit based on receiver category
const [limitResult] = await mariaPool.query(`

    SELECT
        r.ReceiverCategory,
        l.DailyClaimLimit

    FROM Receiver r

    JOIN Receiver_Claim_Limit l
        ON r.ReceiverCategory = l.ReceiverCategory

    WHERE r.ReceiverID = ?

`, [receiverID]);

if (limitResult.length === 0) {
    return res.status(409).json({
        success: false,
        message: 'Receiver claim limit is not configured.'
    });
}

const dailyClaimLimit = Number(
    limitResult[0].DailyClaimLimit
);
const [usedResult] = await mariaPool.query(`

    SELECT
        COALESCE(SUM(ClaimedQuantity), 0)
        AS UsedQuantity

    FROM Claim

    WHERE ReceiverID = ?

    AND WasteType = 'Surplus_Food'

    AND FoodExpiryStatusAtClaim = 'Non_Expired'

    AND ClaimStatus IN ('Reserved', 'Completed')

    AND ClaimTimestamp >= CURDATE()

    AND ClaimTimestamp < CURDATE() + INTERVAL 1 DAY

`, [receiverID]);

  if (receivers.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Receiver not found.'
            });

        }

        const receiver = receivers[0];

                if (
            String(receiver.AccountStatus)
                .toLowerCase() !== 'active'
        ) {

            return res.status(403).json({
                success: false,
                message: 'Your account is inactive.'
            });

        }

const usedClaimLimit = Number(
    usedResult[0].UsedQuantity
);

const remainingClaimLimit = Math.max(
    0,
    dailyClaimLimit - usedClaimLimit
);

// ======================================
// AUTOMATIC FOOD SYNCHRONISATION
// SQL Server -> MariaDB
// ======================================

let foodSynced = false;

try {

    await syncFoodListingToMariaDB();

    foodSynced = true;

    console.log(
        'Food listings automatically synced to MariaDB.'
    );

} catch (syncError) {

    console.error(
        'Food synchronisation failed:',
        syncError.message
    );

}
      

        // ======================================
// GET NON-EXPIRED FOOD LISTINGS
// ======================================

const [foodResult] = await mariaPool.query(`

    SELECT *,
        'Non-Expired' AS ExpiryStatus

    FROM Surplus_Food_Listing

    WHERE Quantity > 0
    AND FoodStatus = 'Available'
    AND ExpiryDateTime > NOW()

    ORDER BY FoodName ASC, ExpiryDateTime ASC

`);


// ======================================
// GET EXPIRED FOOD LISTINGS
// ======================================

const [expiredFoodResult] = await mariaPool.query(`

    SELECT *,
        'Expired' AS ExpiryStatus

    FROM Surplus_Food_Listing

    WHERE Quantity > 0
    AND FoodStatus IN ('Available', 'Expired')
    AND ExpiryDateTime <= NOW()

    ORDER BY FoodName ASC, ExpiryDateTime ASC

`);


// Combine both food listings

const foodListings = [
    ...foodResult,
    ...expiredFoodResult
];

// ======================================
// GET COFFEE WASTE LISTINGS
// ======================================


// ======================================
// GET COFFEE WASTE LISTINGS
// Expired and Non-Expired
// ======================================

let coffeeListings = [];
let availableCoffee = null;
let expiredCoffee = null;
let nonExpiredCoffee = null;
let coffeeConnected = false;

try {

    const coffeeResult = await coffeePool.query(`

        SELECT
            coffeeid,
            weight_kg,
            preparationdatetime,
            expirydatetime,
            coffeestatus,
            qualityid,
            staffid,

            CASE

                WHEN expirydatetime <= CURRENT_TIMESTAMP
                    THEN 'Expired'

                ELSE 'Non-Expired'

            END AS "ExpiryStatus"

        FROM public.coffee_waste_listing

        WHERE weight_kg > 0

        AND LOWER(TRIM(coffeestatus))
            IN ('available', 'expired')

        AND expirydatetime IS NOT NULL

        ORDER BY expirydatetime ASC

    `);

    coffeeListings = coffeeResult.rows;

    availableCoffee = coffeeListings.length;

    nonExpiredCoffee = coffeeListings.filter(
        item => item.ExpiryStatus === 'Non-Expired'
    ).length;

    expiredCoffee = coffeeListings.filter(
        item => item.ExpiryStatus === 'Expired'
    ).length;

    coffeeConnected = true;

    console.log('PostgreSQL connected successfully!');
    console.log('Total coffee waste:', availableCoffee);
    console.log('Non-expired coffee waste:', nonExpiredCoffee);
    console.log('Expired coffee waste:', expiredCoffee);

} catch (coffeeError) {

    console.error(
        'Coffee waste database error:',
        coffeeError.message
    );

}



        // 5. Count total receiver claims
        const [claimResult] = await mariaPool.query(

            `SELECT COUNT(*) AS total
             FROM Claim
             WHERE ReceiverID = ?`,

            [receiverID]

        );

        // 5. Count reserved claims
        const [reservedResult] = await mariaPool.query(

            `SELECT COUNT(*) AS total
             FROM Claim
             WHERE ReceiverID = ?
             AND ClaimStatus = 'Reserved'`,

            [receiverID]

        );

        // 6. Return dashboard information
      return res.json({

    success: true,

    receiver: receiver,

    // Daily claim allowance
    dailyClaimLimit: dailyClaimLimit,

    usedClaimLimit: usedClaimLimit,

    remainingClaimLimit: remainingClaimLimit,

    // Food counts
    availableFood: foodResult.length,

    expiredFood: expiredFoodResult.length,

    // Actual food listings
    foodListings: foodListings,

    // Coffee waste
    availableCoffee: availableCoffee,

    nonExpiredCoffee: nonExpiredCoffee,

    expiredCoffee: expiredCoffee,

    coffeeListings: coffeeListings,

    // Receiver claims
    totalClaims: claimResult[0].total,

    reservedClaims: reservedResult[0].total,

    // Oracle integration
    upcomingPickup: null,

    integrations: {

        food: foodSynced,

        coffee: coffeeConnected,

        pickup: false

    }

});

    } catch (error) {

        console.error(
            'Receiver dashboard error:',
            error
        );

        return res.status(500).json({
            success: false,
            message: 'Failed to load receiver dashboard.'
        });

    }

});

module.exports = router;
