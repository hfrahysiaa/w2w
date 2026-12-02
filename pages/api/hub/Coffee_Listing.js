const express = require('express');
const router = express.Router();

const coffeePool = require('../../../coffeeDB');
const { sql, poolPromise } = require('../../../db');


// ======================================
// GET ALL COFFEE WASTE LISTINGS
// ======================================

router.get('/', async (req, res) => {

    try {

        const result = await coffeePool.query(`
            SELECT *
            FROM public.coffee_waste_listing
            ORDER BY coffeeid DESC
        `);

        res.status(200).json(result.rows);

    } catch (error) {

        console.error('Coffee listing error:', error.message);

        res.status(500).json({
            message: 'Failed to retrieve coffee waste listings'
        });

    }

});


// ======================================
// POST NEW COFFEE WASTE LISTING
// ======================================

router.post('/', async (req, res) => {

    let client;

    try {

        const {
            weight_kg,
            preparationdatetime,
            expirydatetime,
            targetcategory,
            qualityid,
            staffid
        } = req.body || {};


        // ======================================
        // VALIDATE REQUIRED FIELDS
        // ======================================

        if (
            !weight_kg ||
            !preparationdatetime ||
            !expirydatetime ||
            !targetcategory ||
            !qualityid ||
            !staffid
        ) {

            return res.status(400).json({
                success: false,
                message: 'Please provide all required fields.'
            });

        }


        const weight = Number(weight_kg);
        const qualityID = Number(qualityid);
        const staffID = Number(staffid);


        // ======================================
        // VALIDATE WEIGHT AND IDS
        // ======================================

        if (
            !Number.isFinite(weight) ||
            weight <= 0 ||
            !Number.isInteger(qualityID) ||
            qualityID <= 0 ||
            !Number.isInteger(staffID) ||
            staffID <= 0
        ) {

            return res.status(400).json({
                success: false,
                message: 'Invalid weight, Quality ID or Staff ID.'
            });

        }


        // ======================================
        // VALIDATE TARGET CATEGORY
        // ======================================

        const allowedCategories = [
            'Gardening',
            'Composting'
        ];

        if (!allowedCategories.includes(targetcategory)) {

            return res.status(400).json({
                success: false,
                message: 'Invalid target category.'
            });

        }


        // ======================================
        // VALIDATE PREPARATION AND EXPIRY DATE
        // ======================================

        const preparationDate = new Date(preparationdatetime);
        const expiryDate = new Date(expirydatetime);

        if (
            isNaN(preparationDate.getTime()) ||
            isNaN(expiryDate.getTime())
        ) {

            return res.status(400).json({
                success: false,
                message: 'Invalid preparation or expiry date.'
            });

        }

        if (expiryDate <= preparationDate) {

            return res.status(400).json({
                success: false,
                message: 'Expiry date must be later than preparation date.'
            });

        }

        if (expiryDate <= new Date()) {

            return res.status(400).json({
                success: false,
                message: 'Expiry date must be in the future.'
            });

        }


        // ======================================
        // CONNECT TO MICROSOFT SQL SERVER
        // ======================================

        let sqlPool;

        try {

            sqlPool = await poolPromise;

        } catch (error) {

            console.error('SQL Server unavailable:', error.message);

            return res.status(503).json({
                success: false,
                message: 'Quality Check database is currently unavailable.'
            });

        }


        // ======================================
        // VERIFY QUALITY CHECK RECORD
        // ======================================

        const qualityResult = await sqlPool.request()

            .input('QualityID', sql.Int, qualityID)

            .query(`
                SELECT
                    QualityID,
                    ItemName,
                    Category,
                    QuantityPassed,
                    QualityStatus,
                    TransferID
                FROM dbo.Quality_Check
                WHERE QualityID = @QualityID
            `);


        if (qualityResult.recordset.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Quality Check record not found.'
            });

        }


        const quality = qualityResult.recordset[0];


        // ======================================
        // VERIFY QUALITY APPROVAL STATUS
        // ======================================

        const qualityStatus = String(quality.QualityStatus || '')
            .trim()
            .toLowerCase();


        if (
            qualityStatus !== 'passed' &&
            qualityStatus !== 'partially passed'
        ) {

            return res.status(400).json({
                success: false,
                message: 'Only Passed or Partially Passed inspections can be published.'
            });

        }


        // ======================================
        // VERIFY COFFEE WASTE CATEGORY
        // ======================================

        const category = String(quality.Category || '')
            .trim()
            .toLowerCase();


        const coffeeCategories = [
            'coffee',
            'coffee waste',
            'coffee grounds',
            'used coffee grounds'
        ];


        if (!coffeeCategories.includes(category)) {

            return res.status(400).json({
                success: false,
                message: 'Selected Quality Check is not a coffee waste inspection.'
            });

        }


        // ======================================
        // VERIFY APPROVED COFFEE WEIGHT
        // ======================================

        const approvedWeight = Number(quality.QuantityPassed);

        if (
            !Number.isFinite(approvedWeight) ||
            approvedWeight <= 0
        ) {

            return res.status(400).json({
                success: false,
                message: 'No approved coffee weight is available.'
            });

        }


        if (weight !== approvedWeight) {

            return res.status(400).json({
                success: false,
                message: 'Coffee weight must match the approved Quality Check quantity.'
            });

        }


        // ======================================
        // VERIFY STAFF RECORD
        // ======================================

        const staffResult = await sqlPool.request()

            .input('StaffID', sql.Int, staffID)

            .query(`
                SELECT
                    StaffID,
                    FullName,
                    Role,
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


        const staffRole = String(staff.Role || '')
            .trim()
            .toLowerCase();


        const accountStatus = String(staff.AccountStatus || '')
            .trim()
            .toLowerCase();


        if (accountStatus !== 'active') {

            return res.status(403).json({
                success: false,
                message: 'Staff account is inactive.'
            });

        }


        if (
            staffRole !== 'hubstaff' &&
            staffRole !== 'hub staff' &&
            staffRole !== 'admin'
        ) {

            return res.status(403).json({
                success: false,
                message: 'Only Hub Staff or Admin can publish coffee waste.'
            });

        }


        // ======================================
        // CONNECT TO POSTGRESQL
        // ======================================

        client = await coffeePool.connect();

        await client.query('BEGIN');


        // Prevent simultaneous duplicate publishing
        await client.query(`
            LOCK TABLE public.coffee_waste_listing
            IN SHARE ROW EXCLUSIVE MODE
        `);


        // ======================================
        // CHECK DUPLICATE QUALITY ID
        // ======================================

        const duplicate = await client.query(`
            SELECT coffeeid
            FROM public.coffee_waste_listing
            WHERE qualityid = $1
        `, [qualityID]);


        if (duplicate.rows.length > 0) {

            await client.query('ROLLBACK');

            return res.status(409).json({
                success: false,
                message: 'This Quality Check has already been published.'
            });

        }


        // ======================================
        // INSERT INTO POSTGRESQL
        // ======================================

        const result = await client.query(`

            INSERT INTO public.coffee_waste_listing (

                weight_kg,
                preparationdatetime,
                expirydatetime,
                coffeestatus,
                targetcategory,
                qualityid,
                staffid

            )

            VALUES (

                $1,
                $2,
                $3,
                'Available',
                $4,
                $5,
                $6

            )

            RETURNING *

        `, [

            approvedWeight,
            preparationDate,
            expiryDate,
            targetcategory,
            qualityID,
            staffID

        ]);


        await client.query('COMMIT');


        // ======================================
        // SUCCESS RESPONSE
        // ======================================

        return res.status(201).json({

            success: true,

            message: 'Coffee waste listing published successfully!',

            data: result.rows[0]

        });


    } catch (error) {

        if (client) {

            await client.query('ROLLBACK').catch(() => {});

        }

        console.error('Error publishing coffee waste:', error.message);

        return res.status(500).json({

            success: false,

            message: 'Failed to publish coffee waste listing.'

        });

    } finally {

        if (client) {

            client.release();

        }

    }

});


module.exports = router;