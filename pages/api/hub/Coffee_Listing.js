const express = require('express');
const router = express.Router();

const coffeePool = require('../../../coffeeDB');
const { sql, poolPromise } = require('../../../db');


// ======================================
// HELPER FUNCTIONS
// ======================================

function normalize(value) {
    return String(value || '').trim().toLowerCase();
}

function validID(value) {
    return Number.isInteger(Number(value)) &&
        Number(value) > 0;
}

function validQuantity(value) {
    return value !== null &&
        value !== undefined &&
        value !== '' &&
        Number.isFinite(Number(value)) &&
        Number(value) >= 0;
}

function parseOptionalDate(value) {
    if (value === null || value === undefined || String(value).trim() === '') {
        return null;
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
        return 'INVALID';
    }
    return parsed;
}

function isApprovedQuality(quality) {
    const approvedStatuses = [
        'passed',
        'partially passed',
        'approved'
    ];

    return approvedStatuses.includes(
        normalize(quality.QualityStatus)
    );
}

function getEffectiveReceived(batch, quality) {
    if (validQuantity(batch.quantityreceived) && Number(batch.quantityreceived) > 0) {
        return Number(batch.quantityreceived);
    }
    if (validQuantity(batch.quantitysent) && Number(batch.quantitysent) > 0) {
        return Number(batch.quantitysent);
    }
    if (validQuantity(quality.QuantityReceived) && Number(quality.QuantityReceived) > 0) {
        return Number(quality.QuantityReceived);
    }
    return 0;
}

function quantitiesMatch(batch, quality) {
    if (
        !validQuantity(quality.QuantityPassed) ||
        !validQuantity(quality.QuantityRejected)
    ) {
        return false;
    }

    const passed = Number(quality.QuantityPassed);
    const rejected = Number(quality.QuantityRejected);
    const totalChecked = passed + rejected;

    if (passed <= 0 || totalChecked <= 0) {
        return false;
    }

    const received = getEffectiveReceived(batch, quality);
    if (received <= 0) {
        return false;
    }

    if (
        validQuantity(quality.QuantityReceived) &&
        Number(quality.QuantityReceived) > 0 &&
        Math.abs(Number(quality.QuantityReceived) - totalChecked) >= 0.000001
    ) {
        return false;
    }

    return true;
}


// ======================================
// GET ALL COFFEE WASTE LISTINGS
// ======================================

router.get('/', async (req, res) => {
    try {
        await coffeePool.query(`
            UPDATE public.coffee_waste_listing
            SET coffeestatus = 'Expired'
            WHERE expirydatetime <=
                (CURRENT_TIMESTAMP AT TIME ZONE
                'Asia/Kuala_Lumpur')
            AND LOWER(coffeestatus) = 'available'
        `);

        const result = await coffeePool.query(`
            SELECT
                c.*,
                to_char(
                    c.postdatetime AT TIME ZONE 'Asia/Kuala_Lumpur',
                    'YYYY-MM-DD"T"HH24:MI:SS+08:00'
                ) AS postdatetime_kl,
                b.itemname,
                b.itemtype,
                b.unit,
                b.transferid,
                br.branchid,
                br.branchname

            FROM public.coffee_waste_listing c

            LEFT JOIN public.batch b
                ON c.batchid = b.batchid

            LEFT JOIN public.branch_transfer t
                ON b.transferid = t.transfer_id

            LEFT JOIN public.branch br
                ON t.branchid = br.branchid

            ORDER BY c.coffeeid DESC
        `);

        return res.status(200).json(result.rows);
    } catch (error) {
        console.error('Coffee listing error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve coffee waste listings.'
        });
    }
});


// ======================================
// GET ELIGIBLE COFFEE BATCHES
// ======================================

router.get('/eligible-batches', async (req, res) => {
    try {
        const batchResult = await coffeePool.query(`
            SELECT
                b.batchid,
                b.transferid,
                b.itemname,
                b.itemtype,
                b.quantitysent,
                b.quantityreceived,
                b.unit,

                to_char(
                    b.preparationdatetime AT TIME ZONE 'Asia/Kuala_Lumpur',
                    'YYYY-MM-DD"T"HH24:MI:SS+08:00'
                ) AS preparationdatetime,

                to_char(
                    b.expirydatetime AT TIME ZONE 'Asia/Kuala_Lumpur',
                    'YYYY-MM-DD"T"HH24:MI:SS+08:00'
                ) AS expirydatetime,

                t.branchid,
                br.branchname

            FROM public.batch b

            JOIN public.branch_transfer t
                ON b.transferid = t.transfer_id

            JOIN public.branch br
                ON t.branchid = br.branchid

            WHERE LOWER(TRIM(b.itemtype)) = 'coffee waste'

            AND LOWER(TRIM(b.unit)) = 'kg'

            AND COALESCE(b.quantityreceived, b.quantitysent, 0) > 0

            AND b.preparationdatetime <=
                (CURRENT_TIMESTAMP AT TIME ZONE
                'Asia/Kuala_Lumpur')

            AND b.expirydatetime >
                (CURRENT_TIMESTAMP AT TIME ZONE
                'Asia/Kuala_Lumpur')

            AND b.expirydatetime > b.preparationdatetime

            AND NOT EXISTS (
                SELECT 1
                FROM public.coffee_waste_listing c
                WHERE c.batchid = b.batchid
            )

            ORDER BY b.batchid ASC
        `);

        const batches = batchResult.rows;

        if (batches.length === 0) {
            return res.status(200).json([]);
        }

        const sqlPool = await poolPromise;

        const qualityResult = await sqlPool.request()
            .query(`
                WITH LatestQuality AS (
                    SELECT
                        QualityID,
                        BatchID,
                        ItemName,
                        Category,
                        QuantityReceived,
                        QuantityPassed,
                        QuantityRejected,
                        QualityStatus,

                        ROW_NUMBER() OVER (
                            PARTITION BY BatchID
                            ORDER BY
                                CheckDateTime DESC,
                                QualityID DESC
                        ) AS row_num

                    FROM dbo.Quality_Check

                    WHERE BatchID IS NOT NULL
                )

                SELECT *
                FROM LatestQuality
                WHERE row_num = 1
            `);

        const publishedResult = await coffeePool.query(`
            SELECT qualityid
            FROM public.coffee_waste_listing
            WHERE qualityid IS NOT NULL
        `);

        const publishedQualityIDs = new Set(
            publishedResult.rows.map(row => Number(row.qualityid))
        );

        const qualityMap = new Map(
            qualityResult.recordset.map(quality => [
                Number(quality.BatchID),
                quality
            ])
        );

        const eligibleBatches = [];

        for (const batch of batches) {
            const quality = qualityMap.get(Number(batch.batchid));

            if (!quality) continue;
            if (!isApprovedQuality(quality)) continue;
            if (!quantitiesMatch(batch, quality)) continue;
            if (publishedQualityIDs.has(Number(quality.QualityID))) continue;

            const effectiveReceived = getEffectiveReceived(batch, quality);

            eligibleBatches.push({
                batchid: batch.batchid,
                transferid: batch.transferid,
                qualityid: quality.QualityID,
                itemname: batch.itemname,
                itemtype: batch.itemtype,
                branchid: batch.branchid,
                branchname: batch.branchname,
                quantitysent: Number(batch.quantitysent ?? effectiveReceived),
                quantityreceived: effectiveReceived,
                quantitypassed: Number(quality.QuantityPassed),
                quantityrejected: Number(quality.QuantityRejected),
                qualitystatus: quality.QualityStatus,
                unit: batch.unit,
                preparationdatetime: batch.preparationdatetime,
                expirydatetime: batch.expirydatetime
            });
        }

        return res.status(200).json(eligibleBatches);
    } catch (error) {
        console.error('Eligible batches error:', error.message);
        return res.status(500).json({
            success: false,
            message:
                'Failed to retrieve eligible batches. ' +
                'Check PostgreSQL and Quality Check integration.'
        });
    }
});


// ======================================
// GET SINGLE COFFEE LISTING
// ======================================

router.get('/:id', async (req, res) => {
    try {
        const coffeeID = Number(req.params.id);

        if (!validID(coffeeID)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Coffee ID.'
            });
        }

        const result = await coffeePool.query(`
            SELECT
                c.*,
                to_char(
                    c.postdatetime AT TIME ZONE 'Asia/Kuala_Lumpur',
                    'YYYY-MM-DD"T"HH24:MI:SS+08:00'
                ) AS postdatetime_kl,
                b.itemname,
                br.branchname

            FROM public.coffee_waste_listing c

            LEFT JOIN public.batch b
                ON c.batchid = b.batchid

            LEFT JOIN public.branch_transfer t
                ON b.transferid = t.transfer_id

            LEFT JOIN public.branch br
                ON t.branchid = br.branchid

            WHERE c.coffeeid = $1
        `, [coffeeID]);

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Coffee listing not found.'
            });
        }

        return res.status(200).json(result.rows[0]);
    } catch (error) {
        console.error('Get coffee listing error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve coffee listing.'
        });
    }
});


// ======================================
// POST NEW COFFEE WASTE LISTING
// ======================================

router.post('/', async (req, res) => {
    let client;
    let transactionStarted = false;

    try {
        const {
            batchid,
            qualityid,
            lastpickuptime
        } = req.body || {};

        const batchID = Number(batchid);
        const qualityID = Number(qualityid);
        const parsedLastPickup = parseOptionalDate(lastpickuptime);

        if (parsedLastPickup === 'INVALID') {
            return res.status(400).json({
                success: false,
                message: 'Invalid Last Pickup Time.'
            });
        }

        const staffID = Number(req.session?.user?.staffID);

        if (!validID(staffID)) {
            return res.status(401).json({
                success: false,
                message: 'Staff authentication required.'
            });
        }

        if (!validID(batchID) || !validID(qualityID)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Batch ID or Quality ID.'
            });
        }

        const sqlPool = await poolPromise;

        const staffResult = await sqlPool.request()
            .input('StaffID', sql.Int, staffID)
            .query(`
                SELECT
                    StaffID,
                    FullName,
                    Role,
                    AccountStatus,
                    BranchID

                FROM dbo.Staff

                WHERE StaffID = @StaffID
            `);

        if (staffResult.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Staff record not found.'
            });
        }

        const staff = staffResult.recordset[0];

        const allowedRoles = [
            'hubstaff',
            'hub staff',
            'admin',
            'qualitycheckstaff',
            'quality check staff',
            'qc staff'
        ];

        if (
            normalize(staff.AccountStatus) !== 'active' ||
            !allowedRoles.includes(normalize(staff.Role))
        ) {
            return res.status(403).json({
                success: false,
                message:
                    'Only active Hub Staff, Quality Check Staff, or Admin can publish.'
            });
        }

        client = await coffeePool.connect();
        await client.query('BEGIN');
        transactionStarted = true;

        await client.query(`
            LOCK TABLE public.coffee_waste_listing
            IN SHARE ROW EXCLUSIVE MODE
        `);

        const batchResult = await client.query(`
            SELECT *
            FROM public.batch
            WHERE batchid = $1
            AND LOWER(TRIM(itemtype)) = 'coffee waste'
            AND LOWER(TRIM(unit)) = 'kg'
            AND COALESCE(quantityreceived, quantitysent, 0) > 0
            AND preparationdatetime <=
                (CURRENT_TIMESTAMP AT TIME ZONE
                'Asia/Kuala_Lumpur')
            AND expirydatetime >
                (CURRENT_TIMESTAMP AT TIME ZONE
                'Asia/Kuala_Lumpur')
            AND expirydatetime > preparationdatetime
            FOR UPDATE
        `, [batchID]);

        if (batchResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message:
                    'Batch is missing, expired, not received, ' +
                    'or not valid coffee waste.'
            });
        }

        const batch = batchResult.rows[0];

        if (parsedLastPickup) {
            const prepTime = new Date(batch.preparationdatetime).getTime();
            const expiryTime = new Date(batch.expirydatetime).getTime();
            const pickupTime = parsedLastPickup.getTime();

            if (Number.isFinite(prepTime) && pickupTime < prepTime) {
                return res.status(400).json({
                    success: false,
                    message: 'Last Pickup Time cannot be earlier than preparation date.'
                });
            }
            if (Number.isFinite(expiryTime) && pickupTime > expiryTime) {
                return res.status(400).json({
                    success: false,
                    message: 'Last Pickup Time cannot be later than expiry date.'
                });
            }
        }

        const qualityResult = await sqlPool.request()
            .input('BatchID', sql.Int, batchID)
            .query(`
                SELECT TOP 1
                    QualityID,
                    BatchID,
                    QuantityReceived,
                    QuantityPassed,
                    QuantityRejected,
                    QualityStatus

                FROM dbo.Quality_Check

                WHERE BatchID = @BatchID

                ORDER BY
                    CheckDateTime DESC,
                    QualityID DESC
            `);

        if (qualityResult.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message:
                    'Quality Check record not found for this batch.'
            });
        }

        const quality = qualityResult.recordset[0];

        if (Number(quality.QualityID) !== qualityID) {
            return res.status(409).json({
                success: false,
                message:
                    'Quality Check has changed. Reload the page.'
            });
        }

        if (!isApprovedQuality(quality)) {
            return res.status(400).json({
                success: false,
                message:
                    'Only approved coffee batches can be published.'
            });
        }

        if (!quantitiesMatch(batch, quality)) {
            return res.status(400).json({
                success: false,
                message:
                    'Batch and Quality Check quantities do not match.'
            });
        }

        const approvedWeight = Number(quality.QuantityPassed);

        const duplicate = await client.query(`
            SELECT coffeeid
            FROM public.coffee_waste_listing
            WHERE batchid = $1
            OR qualityid = $2
        `, [batchID, qualityID]);

        if (duplicate.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message:
                    'This coffee batch has already been published.'
            });
        }

        const result = await client.query(`
            INSERT INTO public.coffee_waste_listing (
                batchid,
                weight_kg,
                available_weight_kg,
                preparationdatetime,
                expirydatetime,
                lastpickuptime,
                postdatetime,
                coffeestatus,
                qualityid,
                staffid
            )

            SELECT
                b.batchid,
                $2,
                $2,
                b.preparationdatetime,
                b.expirydatetime,
                COALESCE($5::timestamp, b.expirydatetime),
                (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kuala_Lumpur'),
                'Available',
                $3,
                $4

            FROM public.batch b

            WHERE b.batchid = $1

            AND b.expirydatetime >
                (clock_timestamp() AT TIME ZONE
                'Asia/Kuala_Lumpur')

            RETURNING
                *,
                to_char(
                    postdatetime AT TIME ZONE 'Asia/Kuala_Lumpur',
                    'YYYY-MM-DD"T"HH24:MI:SS+08:00'
                ) AS postdatetime_kl
        `, [
            batchID,
            approvedWeight,
            qualityID,
            staffID,
            parsedLastPickup ? parsedLastPickup.toISOString() : null
        ]);

        if (result.rows.length === 0) {
            return res.status(409).json({
                success: false,
                message: 'Batch has expired.'
            });
        }

        await client.query('COMMIT');
        transactionStarted = false;

        return res.status(201).json({
            success: true,
            message:
                'Coffee waste listing published successfully!',
            data: result.rows[0]
        });
    } catch (error) {
        console.error('Publish coffee waste error:', error.message);
        return res.status(500).json({
            success: false,
            message:
                'Failed to publish coffee waste listing.'
        });
    } finally {
        if (client) {
            if (transactionStarted) {
                await client.query('ROLLBACK').catch(() => {});
            }
            client.release();
        }
    }
});


// ======================================
// EXPORT ROUTER
// ======================================

module.exports = router;