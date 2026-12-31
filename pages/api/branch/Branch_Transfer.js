const express = require('express');
const router = express.Router();

const coffeePool = require('../../../coffeeDB');
const { sql, poolPromise } = require('../../../db');


// ======================================
// HELPER FUNCTIONS
// ======================================

function normalize(value) {
    return String(value ?? '').trim().toLowerCase();
}

function validID(value) {
    return Number.isInteger(Number(value)) &&
        Number(value) > 0;
}

function normalizeBranch(value) {
    return String(value ?? '').trim().padStart(2, '0');
}

function malaysiaDate(value) {

    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
        return new Date(NaN);
    }

    return new Date(value + ':00+08:00');

}


// ======================================
// GET ALL BRANCH TRANSFERS
// ======================================

router.get('/', async (req, res) => {

    try {

        const result = await coffeePool.query(`

            SELECT
                t.transfer_id,
                TO_CHAR(t.sentdatetime, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS sentdatetime,
                t.transferstatus,
                t.branchid,
                br.branchname,
                t.staffid,

                COUNT(b.batchid)::int AS total_batches

            FROM public.branch_transfer t

            JOIN public.branch br
                ON t.branchid = br.branchid

            LEFT JOIN public.batch b
                ON t.transfer_id = b.transferid

            GROUP BY
                t.transfer_id,
                t.sentdatetime,
                t.transferstatus,
                t.branchid,
                br.branchname,
                t.staffid

            ORDER BY t.transfer_id DESC

        `);

        return res.status(200).json(result.rows);

    } catch (error) {

        console.error('Get transfers error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve branch transfers.'
        });

    }

});


// ======================================
// GET BATCHES BY TRANSFER ID
// ======================================

router.get('/:id/batches', async (req, res) => {

    try {

        const transferID = Number(req.params.id);

        if (!validID(transferID)) {

            return res.status(400).json({
                success: false,
                message: 'Invalid Transfer ID.'
            });

        }

        const result = await coffeePool.query(`

            SELECT *

            FROM public.batch

            WHERE transferid = $1

            ORDER BY batchid ASC

        `, [transferID]);

        return res.status(200).json(result.rows);

    } catch (error) {

        console.error('Get batches error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve transfer batches.'
        });

    }

});


// ======================================
// GET TRANSFER TRACKING INFORMATION
// POSTGRESQL + SQL SERVER INTEGRATION
// ======================================


// ======================================
// DERIVE TRANSFER TRACKING STATUS
// POSTGRESQL + SQL SERVER
// ======================================

function deriveBranchTracking(transfer, batches) {

    const validQty = v =>
        v !== null &&
        v !== undefined &&
        v !== '' &&
        Number.isFinite(Number(v)) &&
        Number(v) >= 0;

    const same = (a, b) =>
        Math.abs(Number(a) - Number(b)) < 0.000001;

    const finalStatuses = new Set([
        'passed',
        'fully passed',
        'partially passed',
        'rejected',
        'failed',
        'approved'
    ]);

    let receipts = 0;
    let checked = 0;
    let finalized = 0;

    for (const b of batches) {

        // Receipt recorded in PostgreSQL

        const pgReceipt = validQty(
            b.quantityreceived
        );

        // Receipt evidenced by Quality Check

        const qcReceipt =
            b.inspectionRecorded === true &&
            validQty(b.qualityReceived);

        if (pgReceipt || qcReceipt) {
            receipts++;
        }

        if (b.inspectionRecorded === true) {
            checked++;
        }

        // Validate completed inspection

        if (

            qcReceipt &&

            validQty(b.quantityPassed) &&

            validQty(b.quantityRejected) &&

            same(
                b.qualityReceived,
                Number(b.quantityPassed) +
                Number(b.quantityRejected)
            ) &&

            (
                !pgReceipt ||
                same(
                    b.quantityreceived,
                    b.qualityReceived
                )
            ) &&

            finalStatuses.has(
                normalize(b.qualityStatus)
            )

        ) {

            finalized++;

        }

    }

    const total = batches.length;

    const raw = normalize(
        transfer.transferstatus
    );

    const receiptConfirmed =

        raw !== 'rejected' &&

        (
            raw === 'received' ||

            raw === 'completed' ||

            (
                total > 0 &&
                receipts === total
            )
        );

    let trackingStatus =
        transfer.transferstatus || 'Sent';

    if (raw !== 'rejected') {

        if (

            total > 0 &&
            finalized === total &&
            receiptConfirmed

        ) {

            trackingStatus = 'Completed';

        } else if (checked > 0) {

            trackingStatus = 'Quality Check';

        } else if (receiptConfirmed) {

            trackingStatus = 'Received';

        } else if (receipts > 0) {

            trackingStatus = 'Partially Received';

        }

    }

    return {

        trackingStatus,

        trackingReceivedBatches: receipts,

        trackingFinalizedBatches: finalized,

        receiptConfirmed

    };

}


// ======================================
// BRANCH DASHBOARD TRACKING SUMMARY
// ======================================

router.get('/tracking-summary', async (req, res) => {

    try {

        res.set('Cache-Control', 'no-store');

        const staffID = Number(
            req.session?.user?.staffID
        );

        if (
            !validID(staffID) ||
            staffID > 2147483647
        ) {

            return res.status(401).json({
                success: false,
                message: 'Please log in.'
            });

        }

        const pool = await poolPromise;

        // VERIFY STAFF

        const staffResult = await pool.request()

            .input('StaffID', sql.Int, staffID)

            .query(`

                SELECT
                    StaffID,
                    Role,
                    BranchID,
                    AccountStatus

                FROM dbo.Staff

                WHERE StaffID = @StaffID

            `);

        const staff = staffResult.recordset[0];

        if (

            !staff ||

            normalize(staff.Role)
                .replace(/\\s+/g, '') !== 'branchstaff' ||

            normalize(staff.AccountStatus) !== 'active' ||

            !staff.BranchID

        ) {

            return res.status(403).json({

                success: false,

                message:
                    'Active Branch Staff access required.'

            });

        }

        const branchID = normalizeBranch(
            staff.BranchID
        );

        // GET TRANSFERS AND BATCHES

        const result = await coffeePool.query(`

            SELECT

                t.transfer_id,
                t.sentdatetime,
                t.transferstatus,
                t.branchid,
                t.staffid,

                br.branchname,

                b.batchid,
                b.quantityreceived

            FROM public.branch_transfer t

            JOIN public.branch br
                ON br.branchid = t.branchid

            LEFT JOIN public.batch b
                ON b.transferid = t.transfer_id

            WHERE t.branchid = $1

            ORDER BY
                t.transfer_id DESC,
                b.batchid ASC

        `, [branchID]);

        // GROUP BATCHES BY TRANSFER

        const groups = new Map();

        for (const row of result.rows) {

            const {
                batchid,
                quantityreceived,
                ...transfer
            } = row;

            if (!groups.has(row.transfer_id)) {

                groups.set(row.transfer_id, {

                    transfer,

                    batches: []

                });

            }

            if (batchid != null) {

                groups.get(row.transfer_id)
                    .batches.push({

                        batchid,

                        quantityreceived

                    });

            }

        }

        // GET QUALITY CHECK RECORDS

        const qualityMap = new Map();

        const ids = [...groups.keys()];

        for (
            let i = 0;
            i < ids.length;
            i += 500
        ) {

            const request = pool.request();

            const params = ids

                .slice(i, i + 500)

                .map((id, n) => {

                    request.input(
                        't' + n,
                        sql.Int,
                        Number(id)
                    );

                    return '@t' + n;

                });

            const qc = await request.query(`

                SELECT

                    TransferID,
                    BatchID,
                    QualityID,
                    QualityStatus,
                    QuantityReceived,
                    QuantityPassed,
                    QuantityRejected

                FROM dbo.Quality_Check

                WHERE TransferID IN (${params.join(',')})

                AND BatchID IS NOT NULL

                ORDER BY

                    CheckDateTime DESC,

                    QualityID DESC

            `);

            for (const q of qc.recordset) {

                const key =

                    Number(q.TransferID) +

                    ':' +

                    Number(q.BatchID);

                if (!qualityMap.has(key)) {

                    qualityMap.set(key, q);

                }

            }

        }

        // COMBINE BOTH DATABASES

        return res.json(

            [...groups.values()].map(({
                transfer,
                batches
            }) => {

                const joined = batches.map(b => {

                    const key =

                        Number(transfer.transfer_id) +

                        ':' +

                        Number(b.batchid);

                    const q = qualityMap.get(key);

                    return {

                        ...b,

                        inspectionRecorded:
                            Boolean(q),

                        qualityReceived:
                            q?.QuantityReceived,

                        quantityPassed:
                            q?.QuantityPassed,

                        quantityRejected:
                            q?.QuantityRejected,

                        qualityStatus:
                            q?.QualityStatus

                    };

                });

                const progress =
                    deriveBranchTracking(
                        transfer,
                        joined
                    );

                return {

                    ...transfer,

                    total_batches:
                        batches.length,

                    recordedTransferStatus:
                        transfer.transferstatus,

                    transferstatus:
                        progress.trackingStatus,

                    ...progress

                };

            })

        );

    } catch (error) {

        console.error(
            'Tracking summary error:',
            error.message
        );

        return res.status(500).json({

            success: false,

            message:
                'Unable to load tracking summary.'

        });

    }

});

router.get('/:id/tracking', async (req, res) => {

    try {

        res.set('Cache-Control', 'no-store');

        const transferID = Number(req.params.id);

        const user = req.session?.user;


        // ==================================
        // VALIDATE TRANSFER ID
        // ==================================

        if (
            !validID(transferID) ||
            transferID > 2147483647
        ) {

            return res.status(400).json({
                success: false,
                message: 'Invalid Transfer ID.'
            });

        }


        // ==================================
        // VERIFY STAFF SESSION
        // ==================================

        if (!user || !validID(user.staffID)) {

            return res.status(401).json({
                success: false,
                message: 'Please log in as Branch Staff.'
            });

        }


        // ==================================
        // CONNECT TO SQL SERVER
        // ==================================

        const sqlPool = await poolPromise;


        // ==================================
        // VERIFY STAFF INFORMATION
        // ==================================

        const staffResult = await sqlPool.request()

            .input('StaffID', sql.Int, Number(user.staffID))

            .query(`

                SELECT
                    StaffID,
                    Role,
                    BranchID,
                    AccountStatus

                FROM dbo.Staff

                WHERE StaffID = @StaffID

            `);

        const staff = staffResult.recordset[0];

        if (
            !staff ||
            normalize(staff.Role).replace(/\s+/g, '') !== 'branchstaff' ||
            normalize(staff.AccountStatus) !== 'active' ||
            !staff.BranchID
        ) {

            return res.status(403).json({
                success: false,
                message: 'Active Branch Staff access required.'
            });

        }

        const branchID = normalizeBranch(staff.BranchID);


        // ==================================
        // GET TRANSFER INFORMATION
        // FROM POSTGRESQL
        // ==================================

        const transferResult = await coffeePool.query(`

            SELECT
                t.transfer_id,
                TO_CHAR(t.sentdatetime, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS sentdatetime,
                t.transferstatus,
                t.branchid,
                t.staffid,
                br.branchname

            FROM public.branch_transfer t

            JOIN public.branch br
                ON t.branchid = br.branchid

            WHERE t.transfer_id = $1

            AND t.branchid = $2

        `, [transferID, branchID]);

        if (transferResult.rows.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Transfer not found for your branch.'
            });

        }

        const transfer = transferResult.rows[0];


        // ==================================
        // GET BATCH INFORMATION
        // FROM POSTGRESQL
        // ==================================

        const batchResult = await coffeePool.query(`

            SELECT
                batchid,
                transferid,
                itemname,
                itemtype,
                quantitysent,
                quantityreceived,
                unit,
                preparationdatetime,
                expirydatetime

            FROM public.batch

            WHERE transferid = $1

            ORDER BY batchid ASC

        `, [transferID]);

        const batches = batchResult.rows;


        // ==================================
        // GET QUALITY CHECK INFORMATION
        // FROM SQL SERVER
        // ==================================

        const qualityResult = await sqlPool.request()

            .input('TransferID', sql.Int, transferID)

            .query(`

                SELECT
                    QualityID,
                    TransferID,
                    BatchID,
                    QuantityReceived,
                    QuantityPassed,
                    QuantityRejected,
                    QualityStatus,
                    CheckDateTime

                FROM dbo.Quality_Check

                WHERE TransferID = @TransferID

                AND BatchID IS NOT NULL

                ORDER BY
                    CheckDateTime DESC,
                    QualityID DESC

            `);


        // ==================================
        // MAP LATEST QUALITY CHECK
        // TO EACH BATCH
        // ==================================

        const qualityMap = new Map();

        for (const record of qualityResult.recordset) {

            const batchID = Number(record.BatchID);

            if (!qualityMap.has(batchID)) {

                qualityMap.set(batchID, record);

            }

        }


        // ==================================
        // COMBINE POSTGRESQL AND SQL SERVER
        // ==================================

        const trackingBatches = batches.map(batch => {

            const qualityCheck = qualityMap.get(
                Number(batch.batchid)
            );

            let quantitiesReconciled = false;

            if (qualityCheck) {

                const values = [

                    qualityCheck.QuantityReceived,
                    qualityCheck.QuantityPassed,
                    qualityCheck.QuantityRejected

                ];

                if (

                    values.every(value =>

                        value !== null &&
                        value !== undefined &&
                        value !== '' &&
                        Number.isFinite(Number(value)) &&
                        Number(value) >= 0

                    )

                ) {

                    const received = Number(values[0]);

                    const passed = Number(values[1]);

                    const rejected = Number(values[2]);

                    quantitiesReconciled =

                        Math.abs(
                            received - passed - rejected
                        ) < 0.000001;

                }

            }

            return {

                ...batch,

                qualityID:

                    qualityCheck?.QualityID ?? null,

                qualityStatus:

                    qualityCheck?.QualityStatus ?? null,

                qualityReceived:

                    qualityCheck?.QuantityReceived ?? null,

                quantityPassed:

                    qualityCheck?.QuantityPassed ?? null,

                quantityRejected:

                    qualityCheck?.QuantityRejected ?? null,

                checkDateTime:

                    qualityCheck?.CheckDateTime ?? null,

                inspectionRecorded:

                    Boolean(qualityCheck),

                quantitiesReconciled

            };

        });


        // ==================================
        // CALCULATE TRACKING PROGRESS
        // ==================================

        const totalBatches = trackingBatches.length;

        const receivedBatches = trackingBatches.filter(batch =>

            batch.quantityreceived !== null &&
            batch.quantityreceived !== undefined

        ).length;

        const checkedBatches = trackingBatches.filter(batch =>

            batch.inspectionRecorded

        ).length;

        const reconciledBatches = trackingBatches.filter(batch =>

            batch.quantitiesReconciled

        ).length;

        const inspectionProgress = totalBatches > 0

            ? Math.round(
                (checkedBatches / totalBatches) * 100
            )

            : 0;

        const allInspectionsRecorded =

            totalBatches > 0 &&
            checkedBatches === totalBatches;


        // ==================================
        // RETURN TRACKING INFORMATION
        // ==================================

        return res.status(200).json({

            success: true,

            data: {

                transfer,

                totalBatches,

                receivedBatches,

                checkedBatches,

                reconciledBatches,

                inspectionProgress,

                allInspectionsRecorded,

                ...deriveBranchTracking(
                    transfer,
                    trackingBatches
                ),

                batches: trackingBatches

            }

        });

    } catch (error) {

        console.error(
            'Transfer tracking error:',
            error.message
        );

        return res.status(500).json({

            success: false,

            message: 'Failed to retrieve transfer tracking.'

        });

    }

});


// ======================================
// CREATE NEW BRANCH TRANSFER
// ======================================

router.post('/', async (req, res) => {

    let client;

    let transactionStarted = false;

    try {

        const { batches } = req.body || {};


        // ==================================
        // VERIFY STAFF IDENTITY
        // ==================================

        const staffID = Number(
            req.session?.user?.staffID
        );

        const branchID = normalizeBranch(
            req.session?.user?.branchID
        );

        if (!validID(staffID)) {

            return res.status(401).json({
                success: false,
                message: 'Staff authentication required.'
            });

        }


        // ==================================
        // VALIDATE BATCH ARRAY
        // ==================================

        if (

            !Array.isArray(batches) ||
            batches.length === 0 ||
            batches.length > 100

        ) {

            return res.status(400).json({
                success: false,
                message: 'Please provide between 1 and 100 batches.'
            });

        }


        // ==================================
        // VALIDATE EACH BATCH
        // ==================================

        const validatedBatches = [];

        for (const batch of batches) {

            if (!batch || typeof batch !== 'object') {

                return res.status(400).json({
                    success: false,
                    message: 'Invalid batch information.'
                });

            }

            const itemName = String(
                batch.itemname || ''
            ).trim();

            const itemType = String(
                batch.itemtype || ''
            ).trim();

            const quantity = Number(
                batch.quantitysent
            );

            const unit = String(
                batch.unit || ''
            ).trim().toUpperCase();

            const preparation = String(
                batch.preparationdatetime || ''
            );

            const expiry = String(
                batch.expirydatetime || ''
            );


            // Validate item name

            if (!itemName || itemName.length > 100) {

                return res.status(400).json({
                    success: false,
                    message: 'Invalid item name.'
                });

            }


            // Validate item type

            if (

                !['Coffee Waste', 'Surplus Food']
                    .includes(itemType)

            ) {

                return res.status(400).json({
                    success: false,
                    message: 'Invalid item type.'
                });

            }


            // Validate quantity

            if (

                !Number.isFinite(quantity) ||
                quantity <= 0 ||
                quantity > 99999999.99 ||

                Math.abs(
                    quantity * 100 -
                    Math.round(quantity * 100)
                ) > 0.00001

            ) {

                return res.status(400).json({
                    success: false,
                    message: 'Invalid batch quantity.'
                });

            }


            // Validate measurement unit

            if (!['KG', 'PCS'].includes(unit)) {

                return res.status(400).json({
                    success: false,
                    message: 'Invalid measurement unit.'
                });

            }

            if (

                itemType === 'Coffee Waste' &&
                unit !== 'KG'

            ) {

                return res.status(400).json({
                    success: false,
                    message: 'Coffee waste must use KG.'
                });

            }

            if (

                unit === 'PCS' &&
                !Number.isInteger(quantity)

            ) {

                return res.status(400).json({
                    success: false,
                    message: 'PCS quantity must be a whole number.'
                });

            }


            // Validate preparation and expiry dates

            const preparationDate =
                malaysiaDate(preparation);

            const expiryDate =
                malaysiaDate(expiry);

            if (

                Number.isNaN(preparationDate.getTime()) ||
                Number.isNaN(expiryDate.getTime()) ||
                preparationDate > new Date() ||
                expiryDate <= preparationDate ||
                expiryDate <= new Date()

            ) {

                return res.status(400).json({
                    success: false,
                    message: 'Invalid preparation or expiry date.'
                });

            }


            // Store validated batch

            validatedBatches.push({

                itemname: itemName,

                itemtype: itemType,

                quantitysent: quantity,

                unit: unit,

                preparationdatetime: preparation,

                expirydatetime: expiry

            });

        }


        // ==================================
        // VERIFY STAFF USING SQL SERVER
        // ==================================

        const sqlPool = await poolPromise;

        const staffResult = await sqlPool.request()

            .input('StaffID', sql.Int, staffID)

            .query(`

                SELECT
                    StaffID,
                    FullName,
                    Role,
                    BranchID,
                    AccountStatus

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

        const role = normalize(staff.Role)
            .replace(/\s+/g, '');

        if (

            role !== 'branchstaff' ||
            normalize(staff.AccountStatus) !== 'active'

        ) {

            return res.status(403).json({
                success: false,
                message: 'Only active Branch Staff can create transfers.'
            });

        }


        // Verify assigned branch

        if (
            normalizeBranch(staff.BranchID) !== branchID
        ) {

            return res.status(403).json({
                success: false,
                message: 'You are not assigned to this branch.'
            });

        }


        // ==================================
        // START POSTGRESQL TRANSACTION
        // ==================================

        client = await coffeePool.connect();

        await client.query('BEGIN');

        transactionStarted = true;


        // ==================================
        // VERIFY SOURCE BRANCH
        // ==================================

        const branchResult = await client.query(`

            SELECT
                branchid,
                branchname,
                branchtype

            FROM public.branch

            WHERE branchid = $1

            AND LOWER(TRIM(branchtype)) = 'branch'

        `, [branchID]);

        if (branchResult.rows.length === 0) {

            return res.status(400).json({
                success: false,
                message: 'Invalid source branch.'
            });

        }


        // ==================================
        // INSERT BRANCH TRANSFER
        // ==================================

        const transferResult = await client.query(`

            INSERT INTO public.branch_transfer (

                sentdatetime,
                transferstatus,
                branchid,
                staffid

            )

            VALUES (

                CURRENT_TIMESTAMP
                    AT TIME ZONE 'Asia/Kuala_Lumpur',

                'Sent',

                $1,

                $2

            )

            RETURNING *

        `, [branchID, staffID]);

        const transfer = transferResult.rows[0];

        const transferID = transfer.transfer_id;


        // ==================================
        // INSERT ALL BATCHES
        // ==================================

        const insertedBatches = [];

        for (const batch of validatedBatches) {

            const batchResult = await client.query(`

                INSERT INTO public.batch (

                    transferid,
                    itemname,
                    itemtype,
                    quantitysent,
                    quantityreceived,
                    unit,
                    preparationdatetime,
                    expirydatetime

                )

                VALUES (

                    $1,
                    $2,
                    $3,
                    $4,
                    NULL,
                    $5,
                    $6::timestamp,
                    $7::timestamp

                )

                RETURNING *

            `, [

                transferID,

                batch.itemname,

                batch.itemtype,

                batch.quantitysent,

                batch.unit,

                batch.preparationdatetime,

                batch.expirydatetime

            ]);

            insertedBatches.push(
                batchResult.rows[0]
            );

        }


        // ==================================
        // COMMIT TRANSACTION
        // ==================================

        await client.query('COMMIT');

        transactionStarted = false;


        // ==================================
        // SUCCESS RESPONSE
        // ==================================

        return res.status(201).json({

            success: true,

            message:
                'Branch transfer submitted successfully!',

            transfer_id: transferID,

            total_batches: insertedBatches.length,

            data: transfer,

            batches: insertedBatches

        });

    } catch (error) {

        console.error(
            'Create branch transfer error:',
            error.message
        );

        return res.status(500).json({

            success: false,

            message: 'Failed to submit branch transfer.'

        });

    } finally {

        if (client) {

            if (transactionStarted) {

                await client.query('ROLLBACK')
                    .catch(() => {});

            }

            client.release();

        }

    }

});


// ======================================
// EXPORT ROUTER
// ======================================

module.exports = router;