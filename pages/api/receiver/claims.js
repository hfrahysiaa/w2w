const express = require('express');
const router = express.Router();

// Database connections
const maria = require('../../../mariaDB');
const coffee = require('../../../coffeeDB');
const { sql, poolPromise } = require('../../../db');

const {syncFoodListingToMariaDB} = require('../hub/Food_Listing');

const pickupModule = require('../pickup/pickup');
const { claimBookingDeadlineSQL } = pickupModule;


// ======================================
// HELPER FUNCTIONS
// ======================================

function fail(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    throw error;
}

function isActive(receiver) {
    return receiver &&
        String(receiver.AccountStatus)
            .trim()
            .toLowerCase() === 'active';
}

function normalizePurpose(value) {
    return String(value || '')
        .trim()
        .replace(/\s+/g, '_');
}

async function safeRollback(action) {
    try {
        await action();
    } catch (error) {
        console.error('Rollback error:', error);
    }
}

// Receiver operating hours: 7:30 AM to 11:59 PM Malaysia time
function isReceiverReadOnlyHours() {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kuala_Lumpur',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(new Date());

    const hour = Number(parts.find(p => p.type === 'hour').value);
    const minute = Number(parts.find(p => p.type === 'minute').value);

    return (hour * 60 + minute) < (7 * 60 + 30);
}

function receiverReadOnlyResponse(res) {
    return res.status(403).json({
        success: false,
        readOnly: true,
        message: 'Receiver functions are unavailable from 12:00 AM to 7:29 AM. Please try again after 7:30 AM.'
    });
}

// ======================================
// GET CLAIM LIFECYCLE DATA (FOR HUB STAFF)
// ======================================

router.get('/lifecycle', async (req, res) => {

    try {

        const [rows] = await maria.query(`
            SELECT
                c.ClaimID,
                c.ReceiverID,
                r.ReceiverName,
                c.ListingID,
                c.FoodID,
                c.WasteType,
                c.ClaimedQuantity,
                c.ClaimStatus,
                c.ClaimTimestamp,
                c.StatusUpdatedAt
            FROM Claim c
            LEFT JOIN Receiver r
                ON c.ReceiverID = r.ReceiverID
            WHERE c.ClaimStatus IN ('Reserved', 'Completed')
            ORDER BY c.ClaimID DESC
        `);

        return res.json({
            success: true,
            data: rows
        });

    } catch (error) {

        console.error('Get claim lifecycle error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to load claim lifecycle data.'
        });

    }

});


// ======================================
// RECEIVER AUTHENTICATION
// ======================================

router.use((req, res, next) => {

    const user = req.session?.user;

    if (
        !user ||
        user.role !== 'receiver' ||
        !user.receiverID
    ) {
        return res.status(401).json({
            success: false,
            message: 'Please login as a receiver.'
        });
    }

    next();

});

// ======================================
// FIND EXPIRED RESERVED CLAIMS
// ======================================

async function findExpiredClaims() {

    const [claims] = await maria.query(`
        SELECT *
        FROM Claim c
        WHERE ClaimStatus = 'Reserved'
        AND CancellationProcessing = 0
        AND (${claimBookingDeadlineSQL}) <= NOW()
    `);

    return claims;
}

// ======================================
// CHECK EXPIRED CLAIMS
// ======================================

let expiryCheckerRunning = false;

async function checkExpiredClaims() {

    if (expiryCheckerRunning) return;

    expiryCheckerRunning = true;

    try {

        const [claims] = await maria.query(`

            SELECT
                ClaimID,
                ReceiverID,
                WasteType,
                ClaimDeadline

            FROM Claim c
WHERE ClaimStatus = 'Reserved'

AND CancellationProcessing = 0

AND (${claimBookingDeadlineSQL}) <= NOW()

        `);

        for (const claim of claims) {

            try {

                const pickupStatuses =
                    await pickupModule
                        .getPickupStatusForClaim(
                            claim.ClaimID
                        );

                if (pickupStatuses.some(status =>
                    status !== 'CANCELLED'
                )) {

                

                    continue;

                }

                const result = await cancelClaim(
                    claim.ReceiverID, Number(claim.ClaimID), true
                );
                if (result.body.success) {
                    console.log('Automatically cancelled:', claim.ClaimID, result.body.message);
                } else {
                    console.warn('Automatic cancellation deferred:', claim.ClaimID, result.body.message);
                }

            } catch (error) {

                console.error(
                    'Claim pickup verification failed:',
                    claim.ClaimID,
                    error.message
                );

            }

        }

    } catch (error) {

        console.error(
            'Claim expiry checker error:',
            error.message
        );

    } finally {

        expiryCheckerRunning = false;

    }

}

// ======================================
// GET ALL RECEIVER CLAIMS
// ======================================

router.get('/', async (req, res) => {

    try {

        const receiverID = req.session.user.receiverID;
        const showHistory = req.query.history === 'true';

        const [receivers] = await maria.query(`
            SELECT ReceiverName, AccountStatus
            FROM Receiver
            WHERE ReceiverID = ?
        `, [receiverID]);

        if (!isActive(receivers[0])) {
            fail('Receiver account unavailable.', 403);
        }

        // Get claims from MariaDB

        const [rows] = await maria.query(`
            SELECT
                c.ClaimID,
                c.ListingID,
                c.FoodID,
                c.WasteType,
                c.ClaimedQuantity,
                c.ClaimStatus,
                c.ClaimTimestamp,
                c.ClaimPurpose,
                c.FoodExpiryStatusAtClaim,
                c.ClaimDeadline,
                UNIX_TIMESTAMP(${claimBookingDeadlineSQL}) * 1000 AS BookingDeadlineMs,
                c.CancellationProcessing,
c.StatusUpdatedAt,
c.CancellationReason,

                f.FoodName,
                f.ExpiryDateTime,
                f.LastPickupTime

            FROM Claim c

            LEFT JOIN Surplus_Food_Listing f
                ON c.FoodID = f.FoodID

WHERE c.ReceiverID = ?

${showHistory ? '' : `
    AND (
        c.ClaimStatus = 'Reserved'

        OR COALESCE(
            c.StatusUpdatedAt,
            c.ClaimTimestamp
        ) >= NOW() - INTERVAL 7 DAY
    )
`}

ORDER BY c.ClaimID DESC
        `, [receiverID]);

        // Get coffee waste listing IDs

        const ids = [
            ...new Set(
                rows
                    .filter(r =>
                        r.WasteType === 'Coffee_Waste' &&
                        r.ListingID != null
                    )
                    .map(r => Number(r.ListingID))
            )
        ];

        let coffeeConnected = true;
        let coffeeMap = new Map();

        // Get coffee details from PostgreSQL

        if (ids.length > 0) {

            try {

                const result = await coffee.query(`
                    SELECT
                        coffeeid,
                        expirydatetime

                    FROM public.coffee_waste_listing

                    WHERE coffeeid = ANY($1::int[])
                `, [ids]);

                coffeeMap = new Map(
                    result.rows.map(row => [
                        Number(row.coffeeid),
                        row
                    ])
                );

            } catch (error) {

                coffeeConnected = false;

                console.error(
                    'Coffee lookup error:',
                    error.message
                );

            }

        }

        // Confirm pickup state separately from the MariaDB Reserved status.
        // Fail closed if Oracle cannot be reached.
        let pickupStatuses = new Map();
        let pickupConnected = true;
        if (rows.some(row => row.ClaimStatus === 'Reserved')) {
            try {
                pickupStatuses = await pickupModule.getPickupStatusesForReceiver(receiverID);
            } catch (error) {
                pickupConnected = false;
                console.error('Pickup lookup error:', error.message);
            }
        }

        function pickupState(row) {
            if (row.ClaimStatus !== 'Reserved') return 'INACTIVE';
            if (!pickupConnected) return 'UNKNOWN';
            const statuses = pickupStatuses.get(Number(row.ClaimID)) || [];
            if (statuses.some(status => ['COMPLETED', 'MISSED'].includes(status))) return 'FINALIZED';
            if (statuses.includes('SCHEDULED')) return 'BOOKED';
            return statuses.every(status => status === 'CANCELLED') ? 'UNBOOKED' : 'UNKNOWN';
        }

        // Combine claim details

        const data = rows.map(row => ({

            ...row,
            BookingDeadlineMs: row.BookingDeadlineMs == null ? null : Number(row.BookingDeadlineMs),
            PickupState: pickupState(row),

            ItemName:
                row.WasteType === 'Coffee_Waste'
                    ? 'Used Coffee Grounds'
                    : row.FoodName || `Food #${row.FoodID}`,

            ExpiryDateTime:
                row.WasteType === 'Coffee_Waste'
                    ? (
                        coffeeMap.get(Number(row.ListingID))
                            ?.expirydatetime ?? null
                    )
                    : row.ExpiryDateTime

        }));

        return res.json({
            success: true,
            receiverName: receivers[0].ReceiverName,
            data,
            coffeeConnected,
            pickupConnected,
            serverNowMs: Date.now()
        });

    } catch (error) {

        console.error('Get claims error:', error);

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : 'Unable to load claims.'
        });

    }

});


// ======================================
// POST: CREATE NEW CLAIM
// ======================================

router.post('/', async (req, res) => {
        if (isReceiverReadOnlyHours()) {
        return receiverReadOnlyResponse(res);
    }

    console.log('Claim request:', req.body);

    const wasteType = req.body?.WasteType;

    if (wasteType === 'Surplus_Food') {
        return createSurplusFoodClaim(req, res);
    }

    if (wasteType === 'Coffee_Waste') {
        return createCoffeeWasteClaim(req, res);
    }

    return res.status(400).json({
        success: false,
        message: 'Invalid waste type.'
    });

});


// ======================================
// CREATE SURPLUS FOOD CLAIM
// SQL SERVER + MARIADB
// ======================================

async function createSurplusFoodClaim(req, res) {

    const receiverID = req.session.user.receiverID;

    const {
        FoodID,
        ClaimedQuantity,
        ClaimPurpose,
        RecoveryAcknowledged,
        ClaimBookingAcknowledged
    } = req.body;

    const foodID = Number(FoodID);
    const quantity = Number(ClaimedQuantity);
    const purpose = ClaimPurpose === 'Other Recovery'
    ? 'Other'
    : normalizePurpose(ClaimPurpose);

    // Validate food ID and quantity

    if (
        !Number.isInteger(foodID) ||
        foodID <= 0 ||
        !Number.isInteger(quantity) ||
        quantity <= 0 ||
        quantity > 99999999
    ) {
        return res.status(400).json({
            success: false,
            message: 'Invalid food ID or claim quantity.'
        });
    }

    let mariaConn;
    let sqlTransaction;

    let mariaStarted = false;
    let sqlStarted = false;
    let commitAttempted = false;

    let claimID;

    try {

        // 1. Connect to databases

        mariaConn = await maria.getConnection();

        const pool = await poolPromise;

        sqlTransaction = new sql.Transaction(pool);

        await mariaConn.beginTransaction();
        mariaStarted = true;

        // 2. Check receiver account

        const [receivers] = await mariaConn.query(`
            SELECT
                ReceiverID,
                ReceiverCategory,
                AccountStatus

            FROM Receiver

            WHERE ReceiverID = ?

            FOR UPDATE
        `, [receiverID]);

        if (!isActive(receivers[0])) {
            fail('Receiver account unavailable.', 403);
        }

        const receiver = receivers[0];

        // 3. Start SQL Server transaction

        await sqlTransaction.begin();
        sqlStarted = true;

        // 4. Check food listing

        const foodResult =
            await new sql.Request(sqlTransaction)

                .input('FoodID', sql.Int, foodID)

                .query(`
                    SELECT
                        FoodID,
                        FoodName,
                        Quantity,
                        FoodStatus,
                        ExpiryDateTime,
                        LastPickupTime,

                        CASE
                            WHEN ExpiryDateTime <= GETUTCDATE()
                            THEN 1
                            ELSE 0
                        END AS IsExpired,

                        CASE
                            WHEN LastPickupTime <= GETUTCDATE()
                            THEN 1
                            ELSE 0
                        END AS PickupClosed

                    FROM dbo.Surplus_Food_Listing
                    WITH (UPDLOCK, ROWLOCK)

                    WHERE FoodID = @FoodID
                `);

        if (foodResult.recordset.length === 0) {
            fail('Food listing not found.', 404);
        }

        const item = foodResult.recordset[0];

        if (!item.ExpiryDateTime) {
            fail('Food expiry date is not configured.', 409);
        }

        const availableStock = Number(item.Quantity);

        const isExpired = Number(item.IsExpired) === 1;

        const foodStatus = String(item.FoodStatus)
            .trim()
            .toLowerCase();

        // 5. Check food availability

        const validStatus =
            foodStatus === 'available' ||
            (isExpired && foodStatus === 'expired');

        if (!validStatus) {
            fail('This food is no longer available.', 409);
        }

        if (quantity > availableStock) {
            fail(
                `Only ${availableStock} units are available.`,
                409
            );
        }

        // 6. Validate claim purpose

        const allowedPurposes = isExpired
            ? [
                'Animal_Feed',
                'Composting',
                'Other'
            ]
            : [
                'Human_Consumption',
                'Animal_Feed',
                'Composting',
                'Other'
            ];
console.log('PURPOSE DEBUG:', {
    receivedPurpose: ClaimPurpose,
    normalizedPurpose: purpose,
    allowedPurposes: allowedPurposes
});
        if (!allowedPurposes.includes(purpose)) {
            fail('This claim purpose is not allowed.');
        }

        // 7. Expired food acknowledgement
        // No individual hub approval required

        if (
            isExpired &&
            RecoveryAcknowledged !== true
        ) {
            fail(
                'Please acknowledge the expired food restrictions.'
            );
        }

        //8. Require acknowledgement for 15-minute booking deadline
// Non-expired surplus food only

if (!isExpired && ClaimBookingAcknowledged !== true) {
    fail(
        'Please acknowledge that you must schedule pickup within 15 minutes.',
        400
    );
}

        // 9. Check collection deadline
        // Non-expired food only

        if (
            !isExpired &&
            (
                !item.LastPickupTime ||
                Number(item.PickupClosed) === 1
            )
        ) {
            fail(
                'The collection deadline has passed or is not configured.',
                409
            );
        }     
        // 10. Check daily claim limit
        // Non-expired food only

        let remainingClaimLimit = null;

        if (!isExpired) {

            const [limits] = await mariaConn.query(`
                SELECT DailyClaimLimit

                FROM Receiver_Claim_Limit

                WHERE ReceiverCategory = ?
            `, [receiver.ReceiverCategory]);

            if (limits.length === 0) {
                fail(
                    'Receiver claim limit is not configured.',
                    409
                );
            }

            const dailyClaimLimit = Number(
                limits[0].DailyClaimLimit
            );

            const [usedResult] = await mariaConn.query(`
                SELECT
                    COALESCE(SUM(ClaimedQuantity), 0)
                    AS UsedQuantity

                FROM Claim

                WHERE ReceiverID = ?

                AND WasteType = 'Surplus_Food'

                AND FoodExpiryStatusAtClaim = 'Non_Expired'

                AND ClaimStatus IN (
                    'Reserved',
                    'Completed'
                )

                AND ClaimTimestamp >= CURDATE()

                AND ClaimTimestamp <
                    CURDATE() + INTERVAL 1 DAY
            `, [receiverID]);

            const usedClaimLimit = Number(
                usedResult[0].UsedQuantity
            );

            remainingClaimLimit = Math.max(
                0,
                dailyClaimLimit - usedClaimLimit
            );

            if (quantity > remainingClaimLimit) {

                fail(
                    `You can only claim ${remainingClaimLimit} more units today.`,
                    409
                );

            }

            remainingClaimLimit -= quantity;

        }

        // 11. Deduct food stock in SQL Server

        const updateResult =
            await new sql.Request(sqlTransaction)

                .input('FoodID', sql.Int, foodID)

                .input(
                    'Quantity',
                    sql.Decimal(10, 2),
                    quantity
                )

                .query(`
                    UPDATE dbo.Surplus_Food_Listing

                    SET Quantity = Quantity - @Quantity

                    OUTPUT INSERTED.Quantity

                    WHERE FoodID = @FoodID

                    AND Quantity >= @Quantity
                `);

        if (updateResult.recordset.length !== 1) {
            fail('Insufficient food stock.', 409);
        }

        const remainingStock = Number(
            updateResult.recordset[0].Quantity
        );

// 12. Insert claim into MariaDB

const expiryStatus = isExpired
    ? 'Expired'
    : 'Non_Expired';

let claimDeadline;

if (!isExpired) {

    claimDeadline = new Date(
        Math.min(
            Date.now() + 15 * 60 * 1000,
            new Date(item.ExpiryDateTime).getTime(),
            new Date(item.LastPickupTime).getTime()
        )
    );

} else {

    // Maximum reservation period for eligible recovery food
    claimDeadline = new Date(
        Date.now() + 24 * 60 * 60 * 1000
    );

}

if (
    !Number.isFinite(claimDeadline.getTime()) ||
    claimDeadline.getTime() <= Date.now()
) {

    fail('The collection deadline has passed.', 409);

}

const [claimResult] = await mariaConn.query(`
    INSERT INTO Claim (

        ReceiverID,
        ListingID,
        FoodID,
        WasteType,
        ClaimedQuantity,
        ClaimStatus,
        ClaimTimestamp,
        ClaimPurpose,
FoodExpiryStatusAtClaim,
ClaimDeadline,
StatusUpdatedAt

    )

    VALUES (
        ?,
        NULL,
        ?,
        'Surplus_Food',
        ?,
        'Reserved',
        NOW(),
        ?,
        ?,
        ?,
        NOW()
    )
`, [
    receiverID,
    foodID,
    quantity,
    purpose,
    expiryStatus,
    claimDeadline
]);

claimID = claimResult.insertId;

        // 12. Commit database transactions

        commitAttempted = true;

        await sqlTransaction.commit();
        sqlStarted = false;

        await mariaConn.commit();
        mariaStarted = false;

        // Release before synchronisation

        mariaConn.release();
        mariaConn = null;

        // 13. Synchronise SQL Server to MariaDB

        let syncSuccess = true;

        try {

            await syncFoodListingToMariaDB(foodID);

        } catch (error) {

            syncSuccess = false;

            console.error(
                'Food synchronisation error:',
                error
            );

        }

        console.log(
            'Surplus food claim created:',
            claimID
        );

        // 14. Return successful response

        return res.status(201).json({

            success: true,

            message: syncSuccess
                ? 'Surplus food claimed successfully!'
                : 'Claim created. Stock synchronisation is pending.',

            claimID,

            remainingStock,

            remainingClaimLimit,

            claimStatus: 'Reserved',

            syncSuccess

        });

    } catch (error) {

        if (sqlStarted && sqlTransaction) {
            await safeRollback(
                () => sqlTransaction.rollback()
            );
        }

        if (mariaStarted && mariaConn) {
            await safeRollback(
                () => mariaConn.rollback()
            );
        }

        console.error('Surplus food claim error:', error);

        if (commitAttempted) {

            console.error(
                'RECONCILIATION REQUIRED:',
                { claimID, receiverID, foodID, quantity }
            );

            return res.status(500).json({
                success: false,
                message:
                    'Reservation requires verification. Please do not submit again.'
            });

        }

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : 'Failed to create surplus food claim.'
        });

    } finally {

        if (mariaConn) {
            mariaConn.release();
        }

    }

}


// ======================================
// CREATE COFFEE WASTE CLAIM
// POSTGRESQL + MARIADB
// ======================================

async function createCoffeeWasteClaim(req, res) {

    const receiverID = req.session.user.receiverID;

    const {
        ListingID,
        ClaimedQuantity,
        ClaimPurpose,
        RecoveryAcknowledged
    } = req.body;

    const listingID = Number(ListingID);
    const quantity = Number(ClaimedQuantity);
    const purpose = normalizePurpose(ClaimPurpose);

    // Validate listing ID and quantity

    if (
        !Number.isInteger(listingID) ||
        listingID <= 0 ||
        !Number.isFinite(quantity) ||
        quantity <= 0 ||
        quantity > 99999999.99 ||
        Math.abs(
            quantity * 100 - Math.round(quantity * 100)
        ) > 0.000001
    ) {
        return res.status(400).json({
            success: false,
            message: 'Invalid listing ID or claim quantity.'
        });
    }

    let mariaConn;
    let coffeeConn;

    let mariaStarted = false;
    let coffeeStarted = false;
    let commitAttempted = false;

    let claimID;

    try {

// 1. Connect to databases

mariaConn = await maria.getConnection();

coffeeConn = await coffee.connect();

await mariaConn.beginTransaction();

mariaStarted = true;

        // 2. Check receiver account

        const [receivers] = await mariaConn.query(`
            SELECT
                ReceiverID,
                AccountStatus

            FROM Receiver

            WHERE ReceiverID = ?

            FOR UPDATE
        `, [receiverID]);

        if (!isActive(receivers[0])) {
            fail('Receiver account unavailable.', 403);
        }

        // 3. Start PostgreSQL transaction

        await coffeeConn.query('BEGIN');
        coffeeStarted = true;

        // 4. Check coffee waste listing

        const coffeeResult = await coffeeConn.query(`
            SELECT
                coffeeid,
                weight_kg,
                expirydatetime,
                coffeestatus,

                expirydatetime <=
                    (
                        CURRENT_TIMESTAMP
                        AT TIME ZONE 'Asia/Kuala_Lumpur'
                    )
                    AS is_expired

            FROM public.coffee_waste_listing

            WHERE coffeeid = $1

            FOR UPDATE
        `, [listingID]);

        if (coffeeResult.rows.length === 0) {
            fail('Coffee waste listing not found.', 404);
        }

        const item = coffeeResult.rows[0];

        if (!item.expirydatetime) {
            fail('Coffee waste expiry date is not configured.', 409);
        }

        const availableStock = Number(item.weight_kg);

        const isExpired = item.is_expired === true;

        const coffeeStatus = String(item.coffeestatus)
            .trim()
            .toLowerCase();

        // 5. Check availability

        const validStatus =
            coffeeStatus === 'available' ||
            (isExpired && coffeeStatus === 'expired');

        if (!validStatus) {
            fail(
                'This coffee waste is no longer available.',
                409
            );
        }

        if (quantity > availableStock) {
            fail(
                `Only ${availableStock} kg is available.`,
                409
            );
        }

        // 6. Validate claim purpose

        const allowedPurposes = isExpired
            ? [
                'Composting',
                'Organic_Gardening',
                'Other'
            ]
            : [
                'Mushroom_Cultivation',
                'Skincare_Production',
                'Composting',
                'Organic_Gardening',
                'Other'
            ];
console.log('PURPOSE DEBUG:', {
    receivedPurpose: ClaimPurpose,
    normalizedPurpose: purpose,
    allowedPurposes: allowedPurposes
});
        if (!allowedPurposes.includes(purpose)) {
            fail('This claim purpose is not allowed.');
        }

        // 7. Expired coffee waste acknowledgement

        if (
            isExpired &&
            RecoveryAcknowledged !== true
        ) {
            fail(
                'Please acknowledge the expired waste restrictions.'
            );
        }

        // 8. Deduct coffee stock in PostgreSQL

        const updatedCoffee = await coffeeConn.query(`
            UPDATE public.coffee_waste_listing

            SET weight_kg = weight_kg - $1

            WHERE coffeeid = $2

            AND weight_kg >= $1

            RETURNING weight_kg
        `, [
            quantity,
            listingID
        ]);

        if (updatedCoffee.rowCount !== 1) {
            fail('Insufficient coffee waste stock.', 409);
        }

        const remainingStock = Number(
            updatedCoffee.rows[0].weight_kg
        );

        // 9. Insert claim into MariaDB

 const expiryStatus = isExpired
    ? 'Expired'
    : 'Non_Expired';

const maximumDeadline =
    Date.now() + 24 * 60 * 60 * 1000;

const claimDeadline = new Date(
    isExpired
        ? maximumDeadline
        : Math.min(
            maximumDeadline,
            new Date(item.expirydatetime).getTime()
        )
);

if (
    !Number.isFinite(claimDeadline.getTime()) ||
    claimDeadline.getTime() <= Date.now()
) {
    fail('The collection deadline has passed.', 409);
}

const [claimResult] = await mariaConn.query(`

    INSERT INTO Claim (

        ReceiverID,
        ListingID,
        FoodID,
        WasteType,
        ClaimedQuantity,
        ClaimStatus,
        ClaimTimestamp,
        ClaimPurpose,
        FoodExpiryStatusAtClaim,
        ClaimDeadline,
        StatusUpdatedAt

    )

    VALUES (
        ?,
        ?,
        NULL,
        'Coffee_Waste',
        ?,
        'Reserved',
        NOW(),
        ?,
        ?,
        ?,
        NOW()
    )

`, [
    receiverID,
    listingID,
    quantity,
    purpose,
    expiryStatus,
    claimDeadline
]);

        claimID = claimResult.insertId;

        // 10. Commit transactions

        commitAttempted = true;

        await coffeeConn.query('COMMIT');
        coffeeStarted = false;

        await mariaConn.commit();
        mariaStarted = false;

        console.log(
            'Coffee waste claim created:',
            claimID
        );

        return res.status(201).json({
            success: true,
            message: 'Coffee waste claimed successfully!',
            claimID,
            remainingStock,
            claimStatus: 'Reserved'
        });

    } catch (error) {

        if (coffeeStarted && coffeeConn) {
            await safeRollback(
                () => coffeeConn.query('ROLLBACK')
            );
        }

        if (mariaStarted && mariaConn) {
            await safeRollback(
                () => mariaConn.rollback()
            );
        }

        console.error('Coffee waste claim error:', error);

        if (commitAttempted) {

            console.error(
                'RECONCILIATION REQUIRED:',
                { claimID, receiverID, listingID, quantity }
            );

            return res.status(500).json({
                success: false,
                message:
                    'Reservation requires verification. Please do not submit again.'
            });

        }

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : 'Failed to create coffee waste claim.'
        });

    } finally {

        if (mariaConn) {
            mariaConn.release();
        }

        if (coffeeConn) {
            coffeeConn.release();
        }

    }

}


// ======================================
// PATCH: CANCEL CLAIM
// ======================================


async function cancelClaim(receiverID, claimID, automatic = false) {

    // Shared by the authenticated route and the server-side expiry checker.
    const respond = (status, body) => ({ status, body });

    if (
        !Number.isSafeInteger(claimID) ||
        claimID <= 0
    ) {
        return respond(400, {
            success: false,
            message: 'Invalid claim ID.'
        });
    }

    let mariaConn;
    let coffeeConn;
    let sqlTransaction;

    let mariaStarted = false;
    let coffeeStarted = false;
    let sqlStarted = false;
    let commitAttempted = false;
    let cancellationLocked = false;

    let stockRestored = false;
    let foodID = null;

    try {
        // Prevent duplicate cancellation operations
const [lockResult] = await maria.query(`

    UPDATE Claim

    SET CancellationProcessing = 1

    WHERE ClaimID = ?
    AND ReceiverID = ?
    AND ClaimStatus = 'Reserved'
    AND CancellationProcessing = 0

`, [claimID, receiverID]);

if (lockResult.affectedRows !== 1) {

    fail(
        'Claim is unavailable or cancellation is already being processed.',
        409
    );

}

cancellationLocked = true;

        // 1. Connect to MariaDB

        mariaConn = await maria.getConnection();

        await mariaConn.beginTransaction();
        mariaStarted = true;

        // 2. Check receiver account

        const [receivers] = await mariaConn.query(`
            SELECT AccountStatus

            FROM Receiver

            WHERE ReceiverID = ?

            FOR UPDATE
        `, [receiverID]);

        if (!receivers[0] || (!automatic && !isActive(receivers[0]))) {
            fail('Receiver account unavailable.', 403);
        }

        // 3. Get and lock claim

        const [claims] = await mariaConn.query(`
            SELECT
                ClaimID,
                ReceiverID,
                FoodID,
                ListingID,
                WasteType,
ClaimedQuantity,
ClaimStatus,
ClaimDeadline,
((${claimBookingDeadlineSQL}) <= NOW()) AS DeadlinePassed,
((${claimBookingDeadlineSQL}) > NOW()) AS DeadlineOpen

            FROM Claim c

            WHERE ClaimID = ?

            AND ReceiverID = ?

            FOR UPDATE
        `, [
            claimID,
            receiverID
        ]);

        if (claims.length === 0) {
            fail('Claim not found.', 404);
        }

        const claim = claims[0];

        // 4. Only reserved claims can be cancelled

        if (claim.ClaimStatus !== 'Reserved') {
            fail(
                'Only reserved claims can be cancelled.',
                409
            );
        }

        // Verify automatic cancellation eligibility
if (automatic && !Number(claim.DeadlinePassed)) {

    fail('Claim deadline has not passed.', 409);

}

// Reject a stale manual action once the deadline has passed.
if (!automatic && Number(claim.DeadlineOpen) !== 1) {
    fail('Booking deadline passed. The system will review this claim automatically.', 409);
}

// Protect completed and missed pickups
const pickupStatuses = (
    await pickupModule.getPickupStatusForClaim(claimID)
).map(status => String(status).trim().toUpperCase());

if (
    pickupStatuses.some(status =>
        ['COMPLETED', 'MISSED'].includes(status)
    )
) {

    fail('Pickup has already been finalised.', 409);

}

// Only automatically cancel unbooked claims
if (
    pickupStatuses.some(status => status !== 'CANCELLED')
) {

    fail(automatic ? 'Pickup requires further review.' : 'Cancel the scheduled pickup in My Pickup first, or contact the hub.', 409);

}

        const quantity = Number(claim.ClaimedQuantity);

        if (
            !Number.isFinite(quantity) ||
            quantity <= 0
        ) {
            fail('Invalid stored claim quantity.', 409);
        }

        // ======================================
        // 5. CANCEL SURPLUS FOOD CLAIM
        // ======================================

        if (claim.WasteType === 'Surplus_Food') {

            foodID = Number(claim.FoodID);

            if (
                !Number.isInteger(foodID) ||
                foodID <= 0 ||
                !Number.isInteger(quantity)
            ) {
                fail('Invalid food claim.', 409);
            }

            const pool = await poolPromise;

            sqlTransaction = new sql.Transaction(pool);

            await sqlTransaction.begin();
            sqlStarted = true;

            // Return quantity to eligible food listing

            const result =
                await new sql.Request(sqlTransaction)

                    .input('FoodID', sql.Int, foodID)

                    .input(
                        'Quantity',
                        sql.Decimal(10, 2),
                        quantity
                    )

                    .query(`
                        UPDATE dbo.Surplus_Food_Listing

                        SET Quantity = Quantity + @Quantity

                        OUTPUT INSERTED.Quantity

                        WHERE FoodID = @FoodID

                        AND ExpiryDateTime IS NOT NULL

                        AND (
                            LOWER(FoodStatus) = 'available'

                            OR (
                                LOWER(FoodStatus) = 'expired'

                                AND ExpiryDateTime <= GETUTCDATE()
                            )
                        )

                        AND (
                            ExpiryDateTime <= GETUTCDATE()

                            OR LastPickupTime > GETUTCDATE()
                        )
                    `);

            stockRestored =
                result.recordset.length === 1;

        }

        // ======================================
        // 6. CANCEL COFFEE WASTE CLAIM
        // ======================================

        else if (claim.WasteType === 'Coffee_Waste') {

            const listingID = Number(claim.ListingID);

            if (
                !Number.isInteger(listingID) ||
                listingID <= 0
            ) {
                fail('Invalid coffee waste claim.', 409);
            }

            coffeeConn = await coffee.connect();

            await coffeeConn.query('BEGIN');
            coffeeStarted = true;

            // Return weight to eligible coffee listing

            const result = await coffeeConn.query(`
                UPDATE public.coffee_waste_listing

                SET weight_kg = weight_kg + $1

                WHERE coffeeid = $2

                AND expirydatetime IS NOT NULL

                AND (
                    LOWER(coffeestatus) = 'available'

                    OR (
                        LOWER(coffeestatus) = 'expired'

                        AND expirydatetime <= (
                            CURRENT_TIMESTAMP
                            AT TIME ZONE 'Asia/Kuala_Lumpur'
                        )
                    )
                )

                RETURNING weight_kg
            `, [
                quantity,
                listingID
            ]);

            stockRestored = result.rowCount === 1;

        }

        else {

            fail('Invalid waste type.');

        }

        // ======================================
        // 7. UPDATE CLAIM STATUS IN MARIADB
        // ======================================

 const [updatedClaim] = await mariaConn.query(`
    UPDATE Claim

SET ClaimStatus = 'Cancelled',
    CancellationProcessing = 0,
    StatusUpdatedAt = NOW(),
    CancellationReason = ?

    WHERE ClaimID = ?

    AND ReceiverID = ?

    AND ClaimStatus = 'Reserved'
`, [
automatic
    ? ('Automatically cancelled: claim deadline exceeded. ' +
        (stockRestored ? 'Eligible stock restored to source database.' :
            'Stock not returned: listing unavailable.'))
    : 'Cancelled by receiver',
    claimID,
    receiverID
]);

        if (updatedClaim.affectedRows !== 1) {
            fail('Claim status has changed.', 409);
        }

        // ======================================
        // 8. COMMIT DATABASE TRANSACTIONS
        // ======================================

        commitAttempted = true;

        if (sqlStarted) {

            await sqlTransaction.commit();

            sqlStarted = false;

        }

        if (coffeeStarted) {

            await coffeeConn.query('COMMIT');

            coffeeStarted = false;

        }

        await mariaConn.commit();
        mariaStarted = false;

        mariaConn.release();
        mariaConn = null;

        try {
            await pickupModule.cancelForClaim(claimID);
        } catch (error) {
            console.error('Pickup release error:', error.message);
        }
        
        // ======================================
        // 9. SYNCHRONISE FOOD STOCK
        // ======================================

        let syncSuccess = true;

        if (foodID && stockRestored) {

            try {

                await syncFoodListingToMariaDB(foodID);

            } catch (error) {

                syncSuccess = false;

                console.error(
                    'Cancellation sync error:',
                    error
                );

            }

        }

        // ======================================
        // 10. RETURN SUCCESS RESPONSE
        // ======================================

        console.log('Claim cancelled:', claimID);

        let message;

        if (!stockRestored) {

            message =
                'Claim cancelled. Stock was not returned because the listing is unavailable. Please inform the hub.';

        } else if (!syncSuccess) {

            message =
                'Claim cancelled. Stock synchronisation is pending.';

        } else {

            message =
                'Claim cancelled successfully. Stock returned.';

        }

        return respond(200, {

            success: true,

            message,

            claimID,

            claimStatus: 'Cancelled',

            stockRestored,

            syncSuccess

        });

    } catch (error) {

        // Rollback open transactions

        if (sqlStarted && sqlTransaction) {
            await safeRollback(
                () => sqlTransaction.rollback()
            );
        }

        if (coffeeStarted && coffeeConn) {
            await safeRollback(
                () => coffeeConn.query('ROLLBACK')
            );
        }

        if (mariaStarted && mariaConn) {
            await safeRollback(
                () => mariaConn.rollback()
            );
        }

        console.error('Cancel claim error:', error);

        // Release lock only if no commit was attempted
if (cancellationLocked && !commitAttempted) {

    try {

        await maria.query(`

            UPDATE Claim

            SET CancellationProcessing = 0

            WHERE ClaimID = ?
            AND ReceiverID = ?
            AND ClaimStatus = 'Reserved'

        `, [claimID, receiverID]);

    } catch (unlockError) {

        console.error(
            'Cancellation unlock failed:',
            unlockError.message
        );

    }

}

        if (commitAttempted) {

            console.error(
                'CANCELLATION RECONCILIATION REQUIRED:',
                { claimID, receiverID }
            );

            return respond(500, {
                success: false,
                message:
                    'Cancellation requires verification. Please do not retry. Contact the hub.'
            });

        }

        return respond(error.status || 500, {

            success: false,

            message: error.status
                ? error.message
                : 'Unable to cancel claim.'

        });

    } finally {

        if (mariaConn) {
            mariaConn.release();
        }

        if (coffeeConn) {
            coffeeConn.release();
        }

    }

}



// ======================================
// MANUAL CANCELLATION ROUTE
// ======================================

router.patch('/:claimID/cancel', async (req, res) => {

        if (isReceiverReadOnlyHours()) {
        return receiverReadOnlyResponse(res);
    }
    
    if (
        !req.session?.user ||
        req.session.user.role !== 'receiver'
    ) {

        return res.status(401).json({
            success: false,
            message: 'Please login as a receiver.'
        });

    }

    const result = await cancelClaim(
        req.session.user.receiverID, Number(req.params.claimID), false
    );
    return res.status(result.status).json(result.body);

});

// ======================================
// EXPORT ROUTER
// ======================================

module.exports = router;

module.exports.checkExpiredClaims =
    checkExpiredClaims;
