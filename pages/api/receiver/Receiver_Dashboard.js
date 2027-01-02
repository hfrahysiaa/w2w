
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

        // ======================================
// RECEIVER CLAIM SUMMARY
// STORED PROCEDURE
// ======================================

let receiverClaimSummary = {
    TotalCompletedClaims: 0,
    TotalCancelledClaims: 0,
    TotalFoodCollected: 0,
    TotalCoffeeCollected: 0
};

try {

    const [procedureResults] = await mariaPool.query(
        'CALL sp_GetReceiverClaimSummary(?)',
        [receiverID]
    );

    if (
        procedureResults &&
        procedureResults[0] &&
        procedureResults[0].length > 0
    ) {

        const summary = procedureResults[0][0];

        receiverClaimSummary = {
            TotalCompletedClaims:
                Number(summary.TotalCompletedClaims || 0),

            TotalCancelledClaims:
                Number(summary.TotalCancelledClaims || 0),

            TotalFoodCollected:
                Number(summary.TotalFoodCollected || 0),

            TotalCoffeeCollected:
                Number(summary.TotalCoffeeCollected || 0)
        };

    }

    console.log(
        'Receiver claim summary retrieved successfully.'
    );

} catch (summaryError) {

    console.error(
        'Receiver claim summary error:',
        summaryError.message
    );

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

 // ======================================
// MONTHLY PLANT GROWTH AND DAILY STREAK
// ======================================

// Get today's date in Malaysia
const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kuala_Lumpur',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
}).formatToParts(new Date());

const getPart = type =>
    dateParts.find(part => part.type === type).value;

const malaysiaToday =
    `${getPart('year')}-${getPart('month')}-${getPart('day')}`;

const monthStart = malaysiaToday.slice(0, 7) + '-01';

const nextMonthStart = new Date(
    Date.UTC(
        Number(getPart('year')),
        Number(getPart('month')),
        1
    )
).toISOString().slice(0, 10);

// Count monthly and lifetime completed claims
const [growthResult] = await mariaPool.query(`
    SELECT
        COUNT(*) AS lifetimeCompletedClaims,

        COALESCE(SUM(
            CASE
                WHEN StatusUpdatedAt >= ?
                AND StatusUpdatedAt < ?
                THEN 1
                ELSE 0
            END
        ), 0) AS completedClaims

    FROM Claim

    WHERE ReceiverID = ?
    AND ClaimStatus = 'Completed'

`, [monthStart, nextMonthStart, receiverID]);

const completedClaims = Number(
    growthResult[0].completedClaims
);

const lifetimeCompletedClaims = Number(
    growthResult[0].lifetimeCompletedClaims
);
// ======================================
// GREEN JOURNEY - TREE PROGRESS & HISTORY
// ======================================

const totalTreesEarned = Math.floor(
    lifetimeCompletedClaims / 30
);

// Keep the tree at Mature Tree when it reaches 30.
// The next claim will start a new tree.
const currentTreeClaims = lifetimeCompletedClaims === 0
    ? 0
    : ((lifetimeCompletedClaims - 1) % 30) + 1;

// Get the completion date of every fully grown tree
const [treeHistoryResult] = await mariaPool.query(`

    SELECT
        completedNumber AS treeNumber,
        StatusUpdatedAt AS treeCompletedAt

    FROM (
        SELECT
            ClaimID,
            StatusUpdatedAt,

            ROW_NUMBER() OVER (
                ORDER BY StatusUpdatedAt ASC, ClaimID ASC
            ) AS completedNumber

        FROM Claim

        WHERE ReceiverID = ?
        AND ClaimStatus = 'Completed'
        AND StatusUpdatedAt IS NOT NULL

    ) AS completedClaims

    WHERE MOD(completedNumber, 30) = 0

    ORDER BY completedNumber DESC

`, [receiverID]);

// Get distinct pickup completion dates
const [streakDays] = await mariaPool.query(`
    SELECT DISTINCT
        DATE_FORMAT(StatusUpdatedAt, '%Y-%m-%d')
        AS claimDay

    FROM Claim

    WHERE ReceiverID = ?
    AND ClaimStatus = 'Completed'
    AND StatusUpdatedAt IS NOT NULL

    ORDER BY claimDay DESC

`, [receiverID]);

const completedDays = new Set(
    streakDays.map(row => row.claimDay)
);

const streakDate = new Date(
    malaysiaToday + 'T00:00:00Z'
);

let currentStreak = 0;

// Keep yesterday's streak until today ends
if (!completedDays.has(malaysiaToday)) {

    streakDate.setUTCDate(
        streakDate.getUTCDate() - 1
    );

}

while (
    completedDays.has(
        streakDate.toISOString().slice(0, 10)
    )
) {

    currentStreak++;

    streakDate.setUTCDate(
        streakDate.getUTCDate() - 1
    );

}

const journeyMonthLabel = new Intl.DateTimeFormat(
    'en-MY',
    {
        timeZone: 'UTC',
        month: 'long',
        year: 'numeric'
    }
).format(new Date(monthStart + 'T00:00:00Z'));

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
    // Stored Procedure - Receiver Claim Summary
claimSummary: receiverClaimSummary,

// Monthly plant growth and streak
completedClaims: completedClaims,
currentStreak: currentStreak,
lifetimeCompletedClaims: lifetimeCompletedClaims,

// Tree progress and history
totalTreesEarned: totalTreesEarned,
currentTreeClaims: currentTreeClaims,
treeHistory: treeHistoryResult,
journeyMonthLabel: journeyMonthLabel,
journeyDate: malaysiaToday,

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
