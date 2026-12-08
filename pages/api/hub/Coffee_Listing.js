
const express = require('express');
const router = express.Router();

// MariaDB connection
const mariaPool = require('../../../mariaDB');

// PostgreSQL connection
const coffeePool = require('../../../coffeeDB');


// ======================================
// GET RECEIVER DASHBOARD
// ======================================

router.get('/', async (req, res) => {

    try {

        // ======================================
        // 1. CHECK RECEIVER AUTHENTICATION
        // ======================================

        const user = req.session?.user;

        if (!user || user.role !== 'receiver') {

            return res.status(401).json({
                success: false,
                message: 'Please login as a receiver.'
            });

        }

        const receiverID = user.receiverID;


        // ======================================
        // 2. GET RECEIVER INFORMATION
        // ======================================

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


        if (receivers.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Receiver not found.'
            });

        }

        const receiver = receivers[0];


        // ======================================
        // 3. CHECK ACCOUNT STATUS
        // ======================================

        if (
            String(receiver.AccountStatus)
                .trim()
                .toLowerCase() !== 'active'
        ) {

            return res.status(403).json({
                success: false,
                message: 'Your account is inactive.'
            });

        }


        // ======================================
        // 4. GET DAILY CLAIM LIMIT
        // ======================================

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


        // ======================================
        // 5. CALCULATE TODAY'S USED CLAIM LIMIT
        // ======================================

        const [usedResult] = await mariaPool.query(`

            SELECT
                COALESCE(SUM(ClaimedQuantity), 0)
                AS UsedQuantity

            FROM Claim

            WHERE ReceiverID = ?

            AND FoodID IS NOT NULL

            AND FoodExpiryStatusAtClaim = 'Non_Expired'

            AND ClaimStatus IN ('Reserved', 'Completed')

            AND ClaimTimestamp >= CURDATE()

            AND ClaimTimestamp < CURDATE() + INTERVAL 1 DAY

        `, [receiverID]);


        const usedClaimLimit = Number(
            usedResult[0].UsedQuantity
        );


        // ======================================
        // 6. CALCULATE REMAINING CLAIM LIMIT
        // ======================================

        const remainingClaimLimit = Math.max(
            0,
            dailyClaimLimit - usedClaimLimit
        );


        // ======================================
        // 7. GET NON-EXPIRED FOOD
        // ======================================

        const [foodResult] = await mariaPool.query(`

            SELECT
                FoodID,
                FoodName,
                FoodCategory,
                Quantity,
                FoodSafetyTag,
                AllergenInfo,
                FoodPhoto,
                PreparationDateTime,
                ExpiryDateTime,
                LastPickupTime,
                FoodStatus,

                'Non-Expired' AS ExpiryStatus

            FROM Surplus_Food_Listing

            WHERE Quantity > 0

            AND FoodStatus = 'Available'

            AND ExpiryDateTime > NOW()

            ORDER BY FoodName ASC, ExpiryDateTime ASC

        `);


        // ======================================
        // 8. GET EXPIRED FOOD
        // ======================================

        const [expiredFoodResult] = await mariaPool.query(`

            SELECT
                FoodID,
                FoodName,
                FoodCategory,
                Quantity,
                FoodSafetyTag,
                AllergenInfo,
                FoodPhoto,
                PreparationDateTime,
                ExpiryDateTime,
                LastPickupTime,
                FoodStatus,

                'Expired' AS ExpiryStatus

            FROM Surplus_Food_Listing

            WHERE Quantity > 0

            AND FoodStatus IN ('Available', 'Expired')

            AND ExpiryDateTime <= NOW()

            ORDER BY FoodName ASC, ExpiryDateTime ASC

        `);


        // Combine expired and non-expired food

        const foodListings = [
            ...foodResult,
            ...expiredFoodResult
        ];


        // ======================================
        // 9. GET AVAILABLE COFFEE WASTE
        // ======================================


// ======================================
// 9. GET AVAILABLE COFFEE WASTE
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

                WHEN expirydatetime IS NULL
                    THEN 'Unknown'

                WHEN expirydatetime <= CURRENT_TIMESTAMP
                    THEN 'Expired'

                ELSE 'Non-Expired'

            END AS "ExpiryStatus"

        FROM public.coffee_waste_listing

        WHERE weight_kg > 0

        AND LOWER(TRIM(coffeestatus))
            IN ('available', 'expired')

        ORDER BY

            CASE
                WHEN expirydatetime > CURRENT_TIMESTAMP
                    THEN 0
                ELSE 1
            END,

            expirydatetime ASC

    `);


    coffeeListings = coffeeResult.rows;


    // Count all coffee waste listings

    availableCoffee = coffeeListings.length;


    // Count non-expired coffee waste

    nonExpiredCoffee = coffeeListings.filter(
        item => item.ExpiryStatus === 'Non-Expired'
    ).length;


    // Count expired coffee waste

    expiredCoffee = coffeeListings.filter(
        item => item.ExpiryStatus === 'Expired'
    ).length;


    coffeeConnected = true;


    console.log(
        'Total coffee waste:', availableCoffee
    );

    console.log(
        'Non-expired coffee waste:', nonExpiredCoffee
    );

    console.log(
        'Expired coffee waste:', expiredCoffee
    );


} catch (coffeeError) {

    console.error(
        'Coffee waste database error:',
        coffeeError.message
    );

}



        // ======================================
        // 10. COUNT TOTAL RECEIVER CLAIMS
        // ======================================

        const [claimResult] = await mariaPool.query(`

            SELECT COUNT(*) AS total

            FROM Claim

            WHERE ReceiverID = ?

        `, [receiverID]);


        // ======================================
        // 11. COUNT RESERVED CLAIMS
        // ======================================

        const [reservedResult] = await mariaPool.query(`

            SELECT COUNT(*) AS total

            FROM Claim

            WHERE ReceiverID = ?

            AND ClaimStatus = 'Reserved'

        `, [receiverID]);


        // ======================================
        // 12. RETURN DASHBOARD INFORMATION
        // ======================================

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


            // Coffee waste information


            availableCoffee: availableCoffee,

            nonExpiredCoffee: nonExpiredCoffee,

            expiredCoffee: expiredCoffee,

            coffeeListings: coffeeListings,


            // Claim information

            totalClaims: claimResult[0].total,

            reservedClaims: reservedResult[0].total,


            // Oracle not connected yet

            upcomingPickup: null,


            // Database integration status

            integrations: {

                food: true,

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
