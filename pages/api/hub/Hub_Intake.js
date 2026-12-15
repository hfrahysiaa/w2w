// Hub_Intake: derma yang diterima Hub Staff sebelum diperiksa Quality Check.
// Pasang dalam server.js:  app.use('/api/hub-intake', require('./pages/api/hub/Hub_Intake'));
const express = require('express');
const router = express.Router();
const { sql, poolPromise } = require('../../../db');

const TYPES = ['Surplus Food', 'Coffee Waste'];
const MAX_QUANTITY = 100000;

// ===================================
// GET : senarai intake (terbaharu dahulu)
//   ?type=Surplus Food|Coffee Waste   ?status=Pending Inspection|Inspected|Cancelled
// ===================================
router.get('/', async (req, res) => {
    try {
        const { type, status } = req.query;
        const pool = await poolPromise;
        const request = pool.request();
        const where = [];

        if (type) {
            if (!TYPES.includes(type)) return res.status(400).json({ success: false, message: 'Invalid type.' });
            request.input('ItemType', sql.VarChar(20), type);
            where.push('h.ItemType = @ItemType');
        }
        if (status) {
            request.input('IntakeStatus', sql.VarChar(20), status);
            where.push('h.IntakeStatus = @IntakeStatus');
        }

        const result = await request.query(`
            SELECT h.IntakeID, h.ItemName, h.ItemType, h.Category, h.Quantity, h.Unit,
                   h.DonatedBy, h.Notes, h.IntakeDateTime, h.IntakeStatus,
                   h.StaffID, s.FullName AS StaffName, h.QualityID
            FROM dbo.Hub_Intake h
            LEFT JOIN dbo.Staff s ON s.StaffID = h.StaffID
            ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
            ORDER BY h.IntakeDateTime DESC, h.IntakeID DESC
        `);

        res.json({ success: true, data: result.recordset });
    } catch (err) {
        console.error('Error retrieving Hub Intake:', err);
        res.status(500).json({ success: false, message: 'Failed to retrieve hub intake records.' });
    }
});

// ===================================
// POST : rekod derma baharu
// ===================================
router.post('/', async (req, res) => {
    try {
        const { ItemName, ItemType, Category, Quantity, Unit, DonatedBy, Notes, StaffID } = req.body || {};

        const name = String(ItemName || '').trim();
        const donor = String(DonatedBy || '').trim();
        const unit = String(Unit || '').trim();
        const quantity = Number(Quantity);
        const staffID = Number(StaffID);

        if (!name || !donor || !unit || !TYPES.includes(ItemType)) {
            return res.status(400).json({ success: false, message: 'Please provide item name, type, unit and donor.' });
        }
        if (name.length > 100 || donor.length > 100 || unit.length > 20 ||
            String(Category || '').length > 50 || String(Notes || '').length > 500) {
            return res.status(400).json({ success: false, message: 'One of the fields is too long.' });
        }
        if (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_QUANTITY) {
            return res.status(400).json({ success: false, message: 'Quantity must be more than 0 and at most ' + MAX_QUANTITY + '.' });
        }
        if (!Number.isInteger(staffID) || staffID <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid StaffID. Please log in again.' });
        }

        const pool = await poolPromise;
        const result = await pool.request()
            .input('ItemName', sql.VarChar(100), name)
            .input('ItemType', sql.VarChar(20), ItemType)
            .input('Category', sql.VarChar(50), String(Category || '').trim() || null)
            .input('Quantity', sql.Decimal(18, 2), quantity)
            .input('Unit', sql.VarChar(20), unit)
            .input('DonatedBy', sql.VarChar(100), donor)
            .input('Notes', sql.VarChar(500), String(Notes || '').trim() || null)
            .input('StaffID', sql.Int, staffID)
            .query(`
                INSERT INTO dbo.Hub_Intake
                    (ItemName, ItemType, Category, Quantity, Unit, DonatedBy, Notes, StaffID)
                OUTPUT INSERTED.*
                VALUES
                    (@ItemName, @ItemType, @Category, @Quantity, @Unit, @DonatedBy, @Notes, @StaffID)
            `);

        res.status(201).json({
            success: true,
            message: 'Donation recorded. It is now waiting for Quality Check.',
            data: result.recordset[0]
        });
    } catch (err) {
        if (err.number === 547) {
            return res.status(400).json({ success: false, message: 'Staff account not found. Please log in again.' });
        }
        console.error('Error creating Hub Intake:', err);
        res.status(500).json({ success: false, message: 'Failed to record the donation.' });
    }
});

// ===================================
// PATCH /:id/cancel : Hub Staff batalkan rekod yang tersilap (hanya jika belum diperiksa)
// ===================================
router.patch('/:id/cancel', async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid ID.' });

        const pool = await poolPromise;
        const result = await pool.request()
            .input('IntakeID', sql.Int, id)
            .query(`
                UPDATE dbo.Hub_Intake
                SET IntakeStatus = 'Cancelled'
                WHERE IntakeID = @IntakeID AND IntakeStatus = 'Pending Inspection'
            `);

        if (result.rowsAffected[0] === 0) {
            return res.status(409).json({ success: false, message: 'Only records waiting for inspection can be cancelled.' });
        }
        res.json({ success: true, message: 'Donation record cancelled.' });
    } catch (err) {
        console.error('Error cancelling Hub Intake:', err);
        res.status(500).json({ success: false, message: 'Failed to cancel the record.' });
    }
});

// ===================================
// PATCH /:id/inspected : dipanggil oleh Quality Check selepas rekod QC dicipta
//   body: { QualityID }
// ===================================
router.patch('/:id/inspected', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const qualityID = Number((req.body || {}).QualityID);
        if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(qualityID) || qualityID <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid IntakeID or QualityID.' });
        }

        const pool = await poolPromise;
        const result = await pool.request()
            .input('IntakeID', sql.Int, id)
            .input('QualityID', sql.Int, qualityID)
            .query(`
                UPDATE dbo.Hub_Intake
                SET IntakeStatus = 'Inspected', QualityID = @QualityID
                WHERE IntakeID = @IntakeID AND IntakeStatus = 'Pending Inspection'
            `);

        if (result.rowsAffected[0] === 0) {
            return res.status(409).json({ success: false, message: 'This intake is not waiting for inspection.' });
        }
        res.json({ success: true, message: 'Intake marked as inspected.' });
    } catch (err) {
        if (err.number === 547) {
            return res.status(400).json({ success: false, message: 'QualityID does not exist.' });
        }
        console.error('Error updating Hub Intake:', err);
        res.status(500).json({ success: false, message: 'Failed to update the record.' });
    }
});

module.exports = router;
