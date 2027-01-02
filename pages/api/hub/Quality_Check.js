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
    const allowedRoles = [
        'staff',
        'hubstaff',
        'hub staff',
        'qualitycheckstaff',
        'quality check staff',
        'admin'
    ];

    if (!user.staffID || !allowedRoles.includes(
        String(user.role || '').toLowerCase().trim()
    )) {
        return res.status(403).json({
            success: false,
            message: 'Staff access only.'
        });
    }

    next();
}

function computeQualityStatus(received, passed, wastage) {
    if (passed === received) return 'Passed';
    if (wastage === received) return 'Wastage';
    return 'Partially Passed';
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
// RUN AUTO-WASTAGE STORED PROCEDURE (24h / 48h)
// POST /api/quality-check/mark-wastage
// ==========================================
router.post('/mark-wastage', requireStaff, async (req, res) => {
    try {
        const hoursRaw = Number(req.body?.hoursAfterExpiry ?? 48);
        const hoursAfterExpiry = Number.isFinite(hoursRaw) && hoursRaw > 0 ? Math.floor(hoursRaw) : 48;
        const reason = String(req.body?.reason || 'Auto-moved to Wastage after expiry window').trim().slice(0, 200);

        const pool = await poolPromise;
        const result = await pool.request()
            .input('HoursAfterExpiry', sql.Int, hoursAfterExpiry)
            .input('Reason', sql.VarChar(200), reason)
            .execute('dbo.usp_MarkExpiredSurplusAsWastage');

        const affectedRows = Number(result.recordset?.[0]?.AffectedRows ?? 0);

        res.json({
            success: true,
            message: 'Expired surplus checked and moved to Wastage.',
            affectedRows
        });
    } catch (error) {
        console.error('Mark Wastage Procedure Error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to execute wastage procedure.',
            error: error.message
        });
    }
});

// ==========================================
// POST NEW QUALITY CHECK (PREVENT DUPLICATE)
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
            QuantityWastage,
            QuantityRejected,
            InspectionNotes
        } = req.body;

        const StaffID = req.session.user.staffID;
        const rawWastage = QuantityWastage !== undefined ? QuantityWastage : QuantityRejected;

        if (
            BatchID === undefined ||
            TransferID === undefined ||
            !ItemName ||
            !Category ||
            QuantityReceived === undefined ||
            QuantityPassed === undefined ||
            rawWastage === undefined
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please provide all required quality check information.'
            });
        }

        const batchID = Number(BatchID);
        const transferID = Number(TransferID);
        const received = Number(QuantityReceived);
        const passed = Number(QuantityPassed);
        const wastage = Number(rawWastage);
        const staffID = Number(StaffID);

        if (
            !Number.isInteger(batchID) || batchID <= 0 ||
            !Number.isInteger(transferID) || transferID <= 0 ||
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
            !Number.isFinite(wastage) ||
            received <= 0 ||
            passed < 0 ||
            wastage < 0
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid quantity values.'
            });
        }

        if (Math.abs((passed + wastage) - received) > 0.0001) {
            return res.status(400).json({
                success: false,
                message: 'Quantity Passed and Quantity Wastage must equal Quantity Received.'
            });
        }

        const QualityStatus = computeQualityStatus(received, passed, wastage);
        const pool = await poolPromise;

        // ----------------------------------
        // PREVENT DUPLICATE BATCH QUALITY CHECK
        // ----------------------------------
        const existing = await pool.request()
            .input('BatchID', sql.Int, batchID)
            .query(`
                SELECT TOP 1 QualityID
                FROM dbo.Quality_Check
                WHERE BatchID = @BatchID
            `);

        if (existing.recordset.length > 0) {
            return res.status(409).json({
                success: false,
                message: `Quality check for Batch #${batchID} has already been submitted.`
            });
        }

        // ----------------------------------
        // INSERT INTO SQL SERVER
        // ----------------------------------
        const result = await pool.request()
            .input('BatchID', sql.Int, batchID)
            .input('TransferID', sql.Int, transferID)
            .input('ItemName', sql.VarChar(100), ItemName.trim())
            .input('Category', sql.VarChar(50), Category.trim())
            .input('QuantityReceived', sql.Decimal(9, 2), received)
            .input('QuantityPassed', sql.Decimal(9, 2), passed)
            .input('QuantityWastage', sql.Decimal(9, 2), wastage)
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
                    QuantityWastage,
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
                    @QuantityWastage,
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

// ==========================================
// UPDATE QUALITY CHECK RECORD
// PUT /api/quality-check/:id
// ==========================================
router.put('/:id', requireStaff, async (req, res) => {
    try {
        const qualityID = Number(req.params.id);

        if (!Number.isInteger(qualityID) || qualityID <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid QualityID.'
            });
        }

        const { QuantityPassed, QuantityWastage, QuantityRejected, InspectionNotes } = req.body;
        const rawWastage = QuantityWastage !== undefined ? QuantityWastage : QuantityRejected;
        const passed = Number(QuantityPassed);
        const wastage = Number(rawWastage);

        if (!Number.isFinite(passed) || !Number.isFinite(wastage) || passed < 0 || wastage < 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid QuantityPassed or QuantityWastage.'
            });
        }

        const pool = await poolPromise;

        const existingRes = await pool.request()
            .input('QualityID', sql.Int, qualityID)
            .query(`
                SELECT TOP 1 *
                FROM dbo.Quality_Check
                WHERE QualityID = @QualityID
            `);

        if (existingRes.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Quality check record not found.'
            });
        }

        const current = existingRes.recordset[0];
        const received = Number(current.QuantityReceived);

        if (Math.abs((passed + wastage) - received) > 0.0001) {
            return res.status(400).json({
                success: false,
                message: 'Quantity Passed and Quantity Wastage must equal Quantity Received.'
            });
        }

        const QualityStatus = computeQualityStatus(received, passed, wastage);

        const result = await pool.request()
            .input('QualityID', sql.Int, qualityID)
            .input('QuantityPassed', sql.Decimal(9, 2), passed)
            .input('QuantityWastage', sql.Decimal(9, 2), wastage)
            .input('QualityStatus', sql.VarChar(30), QualityStatus)
            .input(
                'InspectionNotes',
                sql.VarChar(500),
                InspectionNotes !== undefined && InspectionNotes !== null
                    ? String(InspectionNotes).trim() || null
                    : current.InspectionNotes
            )
            .query(`
                UPDATE dbo.Quality_Check
                SET
                    QuantityPassed = @QuantityPassed,
                    QuantityWastage = @QuantityWastage,
                    QualityStatus = @QualityStatus,
                    InspectionNotes = @InspectionNotes
                OUTPUT INSERTED.*
                WHERE QualityID = @QualityID
            `);

        res.json({
            success: true,
            message: 'Quality check updated successfully.',
            data: result.recordset[0]
        });

    } catch (error) {
        console.error('PUT Quality Check Error:', error);

        res.status(500).json({
            success: false,
            message: 'Failed to update quality check record.',
            error: error.message
        });
    }
});

// ==========================================
// DELETE QUALITY CHECK RECORD (IF UNPOSTED)
// DELETE /api/quality-check/:id
// ==========================================
router.delete('/:id', requireStaff, async (req, res) => {
    try {
        const qualityID = Number(req.params.id);

        if (!Number.isInteger(qualityID) || qualityID <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid QualityID.'
            });
        }

        const pool = await poolPromise;

        // Guard: block delete if already referenced by Surplus Food listing
        try {
            const foodRef = await pool.request()
                .input('QualityID', sql.Int, qualityID)
                .query(`
                    SELECT TOP 1 FoodID
                    FROM dbo.Surplus_Food_Listing
                    WHERE QualityID = @QualityID
                `);

            if (foodRef.recordset.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Cannot delete QC record because it is already posted as Surplus Food.'
                });
            }
        } catch (_) {
            // Ignore if table/column name differs on this environment
        }

        const result = await pool.request()
            .input('QualityID', sql.Int, qualityID)
            .query(`
                DELETE FROM dbo.Quality_Check
                OUTPUT DELETED.*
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
            message: 'Quality check deleted successfully.',
            data: result.recordset[0]
        });

    } catch (error) {
        console.error('DELETE Quality Check Error:', error);

        if (error && (error.number === 547 || /foreign key|reference/i.test(error.message || ''))) {
            return res.status(409).json({
                success: false,
                message: 'Cannot delete QC record because it is referenced by another record.'
            });
        }

        res.status(500).json({
            success: false,
            message: 'Failed to delete quality check record.',
            error: error.message
        });
    }
});

module.exports = router;