
const express = require('express');
const router = express.Router();

const { sql, poolPromise, pgPool } = require('../../../db');
const trackingPool = require('../../../postgresDB');


// =====================================================
// POST: Automatically record a confirmed pickup
// =====================================================
router.post('/confirm-pickup', async (req, res) => {
    try {
        const {
            pickup_id,
            type,
            actual_quantity,
            diversion_status,
            estimated_carbon_savings,
            tracking_date_time,
            branch_name,
            item_name,
            quantity_unit
        } = req.body || {};

        if (
            pickup_id === undefined ||
            pickup_id === null ||
            !String(pickup_id).trim() ||
            !type ||
            actual_quantity === undefined ||
            !diversion_status ||
            estimated_carbon_savings === undefined ||
            typeof branch_name !== 'string' ||
            !branch_name.trim() ||
            typeof item_name !== 'string' ||
            !item_name.trim() ||
            typeof quantity_unit !== 'string' ||
            !quantity_unit.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please provide all required pickup information.'
            });
        }

        const validTypes = ['Coffee Waste', 'Surplus Food'];
        const validStatuses = ['Diverted', 'Not Diverted'];
        const validUnits = ['kg', 'pcs'];

        if (!validTypes.includes(type)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid waste type.'
            });
        }

        if (!validStatuses.includes(diversion_status)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid diversion status.'
            });
        }

        const unit = quantity_unit.trim().toLowerCase();

        if (!validUnits.includes(unit)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid quantity unit. Only kg or pcs are allowed.'
            });
        }

        // Validate waste type and measurement unit
        if (
            (type === 'Coffee Waste' && unit !== 'kg') ||
            (type === 'Surplus Food' && unit !== 'pcs')
        ) {
            return res.status(400).json({
                success: false,
                message: 'Coffee Waste must use kg and Surplus Food must use pcs.'
            });
        }

        const quantity = Number(actual_quantity);
        const carbonSavings = Number(estimated_carbon_savings);

        // Food quantity must be a whole number of pieces.
        if (type === 'Surplus Food' && !Number.isInteger(quantity)) {
            return res.status(400).json({
             success: false,
            message: 'Surplus Food quantity must be a whole number of pcs.'
            });
        }

        if (
            !Number.isFinite(quantity) ||
            quantity < 0 ||
            !Number.isFinite(carbonSavings) ||
            carbonSavings < 0 ||
            (diversion_status === 'Not Diverted' && carbonSavings !== 0)
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid quantity or carbon savings.'
            });
        }

        const query = `
            INSERT INTO tracking_report (
                type,
                actual_quantity,
                tracking_date_time,
                diversion_status,
                estimated_carbon_savings,
                pickup_id,
                branch_name,
                item_name,
                quantity_unit
            )
            VALUES (
                $1, $2, COALESCE($3::timestamptz, NOW()),
                $4, $5, $6, $7, $8, $9
            )
            RETURNING *;
        `;

        const values = [
            type,
            quantity,
            tracking_date_time || null,
            diversion_status,
            carbonSavings,
            String(pickup_id).trim(),
            branch_name.trim(),
            item_name.trim(),
            unit
        ];

        const result = await trackingPool.query(query, values);

        return res.status(201).json({
            success: true,
            message: 'Pickup tracking record created successfully.',
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Pickup Tracking Error:', error);

        if (error.code === '23505') {
            return res.status(409).json({
                success: false,
                message: 'This pickup has already been recorded.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Unable to create pickup tracking record.'
        });
    }
});


// =====================================================
// POST: Record tracking from a Quality Check
// =====================================================
router.post('/quality-check/:quality_id', async (req, res) => {
    try {
        const qualityId = Number(req.params.quality_id);

        const {
            diversion_status,
            estimated_carbon_savings
        } = req.body || {};

        if (!Number.isInteger(qualityId) || qualityId <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Quality Check ID.'
            });
        }

        const validStatuses = ['Diverted', 'Not Diverted'];

        if (
            !validStatuses.includes(diversion_status) ||
            estimated_carbon_savings === undefined
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please provide the confirmed diversion status and carbon savings.'
            });
        }

        const carbonSavings = Number(estimated_carbon_savings);

        if (
            !Number.isFinite(carbonSavings) ||
            carbonSavings < 0 ||
            (diversion_status === 'Not Diverted' && carbonSavings !== 0)
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid carbon savings value.'
            });
        }

        // 1. Retrieve Quality Check from SQL Server
        const sqlPool = await poolPromise;

        const qualityResult = await sqlPool.request()
            .input('qualityId', sql.Int, qualityId)
            .query(`
                SELECT
                    QualityID AS quality_id,
                    ItemName AS item_name,
                    Category AS category,
                    QuantityPassed AS actual_quantity,
                    CheckDateTime AS tracking_date_time,
                    TransferID AS transfer_id,
                    BatchID AS batch_id,
                    QualityStatus AS quality_status
                FROM dbo.Quality_Check
                WHERE QualityID = @qualityId;
            `);

        if (qualityResult.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Quality Check record not found.'
            });
        }

        const quality = qualityResult.recordset[0];

        // 2. Validate source references
        if (
            quality.transfer_id === null ||
            quality.batch_id === null
        ) {
            return res.status(422).json({
                success: false,
                message: 'This Quality Check has no linked transfer or batch.'
            });
        }

        // 3. Retrieve batch and branch from coffee_listing
        const batchResult = await pgPool.query(`
            SELECT
                b.batchid,
                b.transferid,
                b.unit AS quantity_unit,
                br.branchid AS branch_id,
                br.branchname AS branch_name
            FROM public.batch b
            JOIN public.branch_transfer bt
                ON bt.transfer_id = b.transferid
            JOIN public.branch br
                ON br.branchid = bt.branchid
            WHERE b.batchid = $1
              AND b.transferid = $2;
        `, [quality.batch_id, quality.transfer_id]);

        if (batchResult.rowCount === 0) {
            return res.status(422).json({
                success: false,
                message: 'Matching batch or branch information was not found.'
            });
        }

        const batch = batchResult.rows[0];

        // 4. Determine tracking category
        let type;

        if (quality.category?.toLowerCase() === 'coffee') {
            type = 'Coffee Waste';
        } else if (quality.category?.toLowerCase() === 'food') {
            type = 'Surplus Food';
        } else {
            return res.status(422).json({
                success: false,
                message: 'Unsupported Quality Check category.'
            });
        }

        // 5. Normalize original batch measurement unit
        const originalUnit = String(batch.quantity_unit || '')
            .trim()
            .toLowerCase();

        let quantityUnit;

        if (originalUnit === 'kg') {
            quantityUnit = 'kg';
        } else if (
            originalUnit === 'pcs' ||
            originalUnit === 'units'
        ) {
            quantityUnit = 'units';
        } else {
            return res.status(422).json({
                success: false,
                message: `Unsupported batch measurement unit: ${batch.quantity_unit}`
            });
        }

        // 6. Validate waste type and measurement unit
        if (
            (type === 'Coffee Waste' && quantityUnit !== 'kg') ||
            (type === 'Surplus Food' && quantityUnit !== 'units')
        ) {
            return res.status(422).json({
                success: false,
                message: 'Batch measurement unit does not match the waste category.'
            });
        }

        // 7. Validate accepted quantity
        const acceptedQuantity = Number(quality.actual_quantity);

        if (
            !Number.isFinite(acceptedQuantity) ||
            acceptedQuantity < 0
        ) {
            return res.status(422).json({
                success: false,
                message: 'Invalid accepted quantity from Quality Check.'
            });
        }

        // 8. Insert tracking record into Module 5 database
        const insertResult = await trackingPool.query(`
            INSERT INTO tracking_report (
                type,
                actual_quantity,
                tracking_date_time,
                diversion_status,
                estimated_carbon_savings,
                pickup_id,
                branch_name,
                item_name,
                quantity_unit,
                quality_id,
                transfer_id,
                batch_id,
                branch_id
            )
            VALUES (
                $1, $2, COALESCE($3::timestamptz, NOW()),
                $4, $5, NULL, $6, $7, $8,
                $9, $10, $11, $12
            )
            RETURNING *;
        `, [
            type,
            acceptedQuantity,
            quality.tracking_date_time,
            diversion_status,
            carbonSavings,
            batch.branch_name,
            quality.item_name,
            quantityUnit,
            quality.quality_id,
            quality.transfer_id,
            quality.batch_id,
            String(batch.branch_id)
        ]);

        return res.status(201).json({
            success: true,
            message: 'Quality Check tracking record created successfully.',
            data: insertResult.rows[0]
        });

    } catch (error) {
        console.error('Quality Check Tracking Error:', error);

        if (error.code === '23505') {
            return res.status(409).json({
                success: false,
                message: 'This Quality Check has already been recorded.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Unable to create Quality Check tracking record.'
        });
    }
});


// =====================================================
// GET: Retrieve all tracking records
// =====================================================
router.get('/', async (req, res) => {
    try {
        const result = await trackingPool.query(`
            SELECT *
            FROM tracking_report
            ORDER BY tracking_date_time DESC;
        `);

        return res.status(200).json({
            success: true,
            total_records: result.rowCount,
            data: result.rows
        });

    } catch (error) {
        console.error('Tracking Retrieval Error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to retrieve tracking records.'
        });
    }
});


// =====================================================
// GET: Retrieve one tracking record by pickup ID
// =====================================================
router.get('/pickup/:pickup_id', async (req, res) => {
    try {
        const { pickup_id } = req.params;

        const result = await trackingPool.query(
            `SELECT * FROM tracking_report WHERE pickup_id = $1`,
            [pickup_id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Tracking record not found.'
            });
        }

        return res.status(200).json({
            success: true,
            data: result.rows[0]
        });

    } catch (error) {
        console.error('Tracking Retrieval Error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to retrieve tracking record.'
        });
    }
});

module.exports = router;
