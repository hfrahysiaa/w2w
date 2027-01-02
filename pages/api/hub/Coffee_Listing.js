const express = require('express');
const router = express.Router();

const coffeePool = require('../../../coffeeDB');
const { sql, poolPromise } = require('../../../db');

const DEFAULT_COFFEE_PHOTO = '/uploads/Coffee Ground.jpg';
const ACTIVE_COFFEE_STATUS = 'Non-Expired';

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

function parseWallClockInput(value) {
    if (value === null || value === undefined || String(value).trim() === '') {
        return null;
    }

    const raw = String(value).trim();
    const match = raw.match(
        /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i
    );

    if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const hour = Number(match[4]);
        const minute = Number(match[5]);
        const second = Number(match[6] || 0);

        const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
        if (
            checkDate.getUTCFullYear() !== year ||
            checkDate.getUTCMonth() !== month - 1 ||
            checkDate.getUTCDate() !== day
        ) {
            return 'INVALID';
        }

        const pad = n => String(n).padStart(2, '0');
        return {
            pgTimestamp: `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)}`,
            epochMs: checkDate.getTime()
        };
    }

    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
        return 'INVALID';
    }

    const pad = n => String(n).padStart(2, '0');
    return {
        pgTimestamp: `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`,
        epochMs: parsed.getTime()
    };
}

function pgValueToEpochMs(value) {
    if (!value) return NaN;
    if (value instanceof Date) {
        return value.getTime();
    }
    const str = String(value).trim();
    const match = str.match(
        /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?/
    );
    if (match) {
        return Date.UTC(
            Number(match[1]),
            Number(match[2]) - 1,
            Number(match[3]),
            Number(match[4]),
            Number(match[5]),
            Number(match[6] || 0)
        );
    }
    return new Date(str).getTime();
}

function normalizePhotoPath(raw) {
    const val = String(raw || '').trim();
    if (!val) return DEFAULT_COFFEE_PHOTO;
    if (val.startsWith('/uploads/') || val.startsWith('https://') || val.startsWith('http://')) {
        return val;
    }
    return DEFAULT_COFFEE_PHOTO;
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
    if (!validQuantity(quality.QuantityPassed)) {
        return false;
    }

    const passed = Number(quality.QuantityPassed);
    if (passed <= 0) {
        return false;
    }

    const received = getEffectiveReceived(batch, quality);
    if (received <= 0) {
        return false;
    }

    if (
        Object.prototype.hasOwnProperty.call(quality, 'QuantityRejected') &&
        validQuantity(quality.QuantityRejected)
    ) {
        const rejected = Number(quality.QuantityRejected);
        const totalChecked = passed + rejected;
        if (totalChecked <= 0) {
            return false;
        }
        if (
            validQuantity(quality.QuantityReceived) &&
            Number(quality.QuantityReceived) > 0 &&
            Math.abs(Number(quality.QuantityReceived) - totalChecked) >= 0.000001
        ) {
            return false;
        }
    }

    return true;
}

async function syncCoffeeLifecycleStatuses() {
    await coffeePool.query(`
        UPDATE public.coffee_waste_listing
        SET coffeestatus = 'Expired'
        WHERE expirydatetime <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kuala_Lumpur')
          AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kuala_Lumpur') < (expirydatetime + INTERVAL '48 hours')
          AND LOWER(TRIM(coffeestatus)) = 'non-expired'
    `);

    await coffeePool.query(`
        UPDATE public.coffee_waste_listing
        SET coffeestatus = 'Wastage'
        WHERE (expirydatetime + INTERVAL '48 hours') <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kuala_Lumpur')
          AND LOWER(TRIM(coffeestatus)) IN ('non-expired', 'expired')
    `);
}


// ======================================
// GET ALL COFFEE WASTE LISTINGS (LATEST POST FIRST)
// ======================================

router.get('/', async (req, res) => {
    try {
        await syncCoffeeLifecycleStatuses();

        const result = await coffeePool.query(`
            SELECT
                c.*,
                COALESCE(NULLIF(TRIM(c.coffeephoto), ''), $1) AS coffeephoto,
                to_char(c.preparationdatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS preparationdatetime,
                to_char(c.expirydatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS expirydatetime,
                to_char(c.lastpickuptime, 'YYYY-MM-DD"T"HH24:MI:SS') AS lastpickuptime,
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

            ORDER BY
                c.postdatetime DESC NULLS LAST,
                c.coffeeid DESC
        `, [DEFAULT_COFFEE_PHOTO]);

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

                to_char(b.preparationdatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS preparationdatetime,

                to_char(b.expirydatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS expirydatetime,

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
                quantityrejected: Number(quality.QuantityRejected ?? 0),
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

        await syncCoffeeLifecycleStatuses();

        const result = await coffeePool.query(`
            SELECT
                c.*,
                COALESCE(NULLIF(TRIM(c.coffeephoto), ''), $2) AS coffeephoto,
                to_char(c.preparationdatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS preparationdatetime,
                to_char(c.expirydatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS expirydatetime,
                to_char(c.lastpickuptime, 'YYYY-MM-DD"T"HH24:MI:SS') AS lastpickuptime,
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
        `, [coffeeID, DEFAULT_COFFEE_PHOTO]);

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
            lastpickuptime,
            coffeephoto
        } = req.body || {};

        const batchID = Number(batchid);
        const qualityID = Number(qualityid);
        const parsedLastPickup = parseWallClockInput(lastpickuptime);
        const photoPath = normalizePhotoPath(coffeephoto);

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
            const prepTime = pgValueToEpochMs(batch.preparationdatetime);
            const expiryTime = pgValueToEpochMs(batch.expirydatetime);
            const pickupTime = parsedLastPickup.epochMs;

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
                staffid,
                coffeephoto
            )

            SELECT
                b.batchid,
                $2,
                $2,
                b.preparationdatetime,
                b.expirydatetime,
                COALESCE($5::timestamp, b.expirydatetime),
                (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kuala_Lumpur'),
                $7,
                $3,
                $4,
                $6

            FROM public.batch b

            WHERE b.batchid = $1

            AND b.expirydatetime >
                (clock_timestamp() AT TIME ZONE
                'Asia/Kuala_Lumpur')

            RETURNING
                *,
                to_char(preparationdatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS preparationdatetime,
                to_char(expirydatetime, 'YYYY-MM-DD"T"HH24:MI:SS') AS expirydatetime,
                to_char(lastpickuptime, 'YYYY-MM-DD"T"HH24:MI:SS') AS lastpickuptime,
                to_char(
                    postdatetime AT TIME ZONE 'Asia/Kuala_Lumpur',
                    'YYYY-MM-DD"T"HH24:MI:SS+08:00'
                ) AS postdatetime_kl
        `, [
            batchID,
            approvedWeight,
            qualityID,
            staffID,
            parsedLastPickup ? parsedLastPickup.pgTimestamp : null,
            photoPath,
            ACTIVE_COFFEE_STATUS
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