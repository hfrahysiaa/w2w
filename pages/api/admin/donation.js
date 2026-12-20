
const express = require('express');
const router = express.Router();

// Reuse the existing coffee_listing database connection
const coffeePool = require('../../../coffeeDB');

// ======================================
// GET BRANCH DONATION RECORDS
// ======================================

router.get('/', async (req, res) => {
    try {

        const result = await coffeePool.query(`
            SELECT
                bt.transfer_id,
                b.branchid,
                b.branchname,
                bt.sentdatetime,
                bt.transferstatus,
                ba.batchid,
                ba.itemname,
                ba.itemtype,
                ba.quantitysent,
                ba.unit

            FROM public.branch_transfer bt

            JOIN public.batch ba
                ON bt.transfer_id = ba.transferid

            JOIN public.branch b
                ON bt.branchid = b.branchid

            WHERE LOWER(TRIM(bt.transferstatus)) = 'sent'

            ORDER BY
                bt.sentdatetime DESC,
                bt.transfer_id DESC,
                ba.batchid ASC
        `);

        return res.json({
            success: true,
            total: result.rows.length,
            data: result.rows
        });

    } catch (error) {

        console.error('Branch Donation API Error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to retrieve branch donation records.',
            error: error.message
        });

    }
});

module.exports = router;
