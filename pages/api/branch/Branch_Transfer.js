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
                t.sentdatetime,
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
// CREATE NEW BRANCH TRANSFER
// ======================================

router.post('/', async (req, res) => {

    let client;
    let transactionStarted = false;

    try {

        const {
            branchid,
            staffid,
            batches
        } = req.body || {};


        // ==================================
        // VERIFY STAFF IDENTITY
        // ==================================

        const staffID = Number(

            req.user?.staffID ??

            (
                process.env.BRANCH_LOCAL_TEST === 'true'
                    ? staffid
                    : null
            )

        );

        const branchID = normalizeBranch(branchid);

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


            // Validate unit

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
                    message:
                        'Invalid preparation or expiry date.'
                });

            }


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
                message:
                    'Only active Branch Staff can create transfers.'
            });

        }


        // Verify staff branch ownership

        if (
            normalizeBranch(staff.BranchID) !== branchID
        ) {

            return res.status(403).json({
                success: false,
                message:
                    'You are not assigned to this branch.'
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

            SELECT branchid, branchname, branchtype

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