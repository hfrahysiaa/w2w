const express = require('express');
const router = express.Router();
const { sql, poolPromise } = require('../../../db');

// ==========================================
// MIDDLEWARE: CHECK STAFF LOGIN
// ==========================================
function requireStaff(req, res, next) {
    if (!req.session || !req.session.user) {
        return res.status(401).json({
            success: false,
            message: 'Please login first.'
        });
    }

    const user = req.session.user;

    // Normalise role: lowercase, remove spaces / _ / -
    const role = String(user.role || '').toLowerCase().replace(/[\s_-]+/g, '');

    const allowed = ['staff', 'hubstaff', 'hub', 'qualitycheckstaff', 'qualitycheck', 'admin'];

    if (!user.staffID || !allowed.includes(role)) {
        return res.status(403).json({
            success: false,
            message: 'Staff access only.'
        });
    }

    next();
}

// ==========================================
// GET ALL QUALITY CHECK RECORDS
// GET /api/quality-check
// ==========================================
router.get('/', requireStaff, async (req, res) => {
    try {
        const pool = await poolPromise;

        const result = await pool.request().query(`
            SELECT *
            FROM dbo.Quality_Check
            ORDER BY CheckDateTime DESC
        `);

        res.json({
            success: true,
            data: result.recordset
        });

    } catch (error) {
        console.error('GET Quality Check Error:', error);

        res.status(500).json({
            success: false,
            message: 'Failed to retrieve quality check records.'
        });
    }
});

// ==========================================
// GET QUALITY CHECK BY ID
// GET /api/quality-check/:id
// ==========================================
router.get('/:id', requireStaff, async (req, res) => {
    try {
        const qualityID = Number(req.params.id);

        if (!Number.isInteger(qualityID) || qualityID <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid QualityID.'
            });
        }

        const pool = await poolPromise;

        const result = await pool.request()
            .input('QualityID', sql.Int, qualityID)
            .query(`
                SELECT *
                FROM dbo.Quality_Check
                WHERE QualityID = @QualityID
            `);

        if (result.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Quality check record not found.'
            });
        }

        res.json({
            success: true,
            data: result.recordset[0]
        });

    } catch (error) {
        console.error('GET Quality Check By ID Error:', error);

        res.status(500).json({
            success: false,
            message: 'Failed to retrieve quality check record.'
        });
    }
});

// ==========================================
// POST NEW QUALITY CHECK
// POST /api/quality-check
// ==========================================
router.post('/', requireStaff, async (req, res) => {
    try {
        const {
            BatchID,
            TransferID,
            ItemName,
            Category,
            QuantityReceived,
            QuantityPassed,
            QuantityRejected,
            InspectionNotes
        } = req.body;

        // StaffID comes from the logged-in session
        const StaffID = req.session.user.staffID;

        // ----------------------------------
        // VALIDATION
        // ----------------------------------

        if (
            !ItemName ||
            !Category ||
            QuantityReceived === undefined ||
            QuantityPassed === undefined ||
            QuantityRejected === undefined
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please provide all required quality check information.'
            });
        }

        // BatchID / TransferID are OPTIONAL:
        // - Branch transfer inspection  -> both provided
        // - Hub Staff donation (Hub_Intake) -> both null
        const hasBatch = BatchID !== undefined && BatchID !== null && BatchID !== '';
        const hasTransfer = TransferID !== undefined && TransferID !== null && TransferID !== '';

        const batchID = hasBatch ? Number(BatchID) : null;
        const transferID = hasTransfer ? Number(TransferID) : null;
        const received = Number(QuantityReceived);
        const passed = Number(QuantityPassed);
        const rejected = Number(QuantityRejected);
        const staffID = Number(StaffID);

        if (
            (hasBatch && (!Number.isInteger(batchID) || batchID <= 0)) ||
            (hasTransfer && (!Number.isInteger(transferID) || transferID <= 0)) ||
            !Number.isInteger(staffID) || staffID <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid BatchID, TransferID or StaffID.'
            });
        }

        if (
            !Number.isFinite(received) ||
            !Number.isFinite(passed) ||
            !Number.isFinite(rejected) ||
            received <= 0 ||
            passed < 0 ||
            rejected < 0
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid quantity values.'
            });
        }

        // Passed + Rejected must equal Received
        if (Math.abs((passed + rejected) - received) > 0.0001) {
            return res.status(400).json({
                success: false,
                message: 'Quantity Passed and Quantity Rejected must equal Quantity Received.'
            });
        }

        // Determine quality status automatically
        let QualityStatus;

        if (passed === received) {
            QualityStatus = 'Passed';
        } else if (rejected === received) {
            QualityStatus = 'Rejected';
        } else {
            QualityStatus = 'Partially Passed';
        }

        const pool = await poolPromise;

        // ----------------------------------
        // INSERT INTO SQL SERVER
        // ----------------------------------

        const result = await pool.request()
            .input('BatchID', sql.Int, batchID)
            .input('TransferID', sql.Int, transferID)
            .input('ItemName', sql.VarChar(100), ItemName.trim())
            .input('Category', sql.VarChar(50), Category.trim())
            .input('QuantityReceived', sql.Decimal(10, 2), received)
            .input('QuantityPassed', sql.Decimal(10, 2), passed)
            .input('QuantityRejected', sql.Decimal(10, 2), rejected)
            .input('QualityStatus', sql.VarChar(30), QualityStatus)
            .input(
                'InspectionNotes',
                sql.VarChar(500),
                InspectionNotes ? InspectionNotes.trim() : null
            )
            .input('StaffID', sql.Int, staffID)
            .query(`
                INSERT INTO dbo.Quality_Check (
                    ItemName,
                    Category,
                    CheckDateTime,
                    QuantityReceived,
                    QuantityPassed,
                    QuantityRejected,
                    QualityStatus,
                    InspectionNotes,
                    StaffID,
                    TransferID,
                    BatchID
                )
                OUTPUT INSERTED.*
                VALUES (
                    @ItemName,
                    @Category,
                    GETDATE(),
                    @QuantityReceived,
                    @QuantityPassed,
                    @QuantityRejected,
                    @QualityStatus,
                    @InspectionNotes,
                    @StaffID,
                    @TransferID,
                    @BatchID
                )
            `);

        res.status(201).json({
            success: true,
            message: 'Quality check saved successfully.',
            data: result.recordset[0]
        });

    } catch (error) {
        console.error('POST Quality Check Error:', error);

        res.status(500).json({
            success: false,
            message: 'Failed to save quality check.',
            error: error.message
        });
    }
});

module.exports = router;