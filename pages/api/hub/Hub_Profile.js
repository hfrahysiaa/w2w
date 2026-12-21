const express = require('express');
const router = express.Router();
const { sql, poolPromise } = require('../../../db');

function resolveStaffId(req) {
    const sessionUser = req.session?.user || req.user || null;
    const staffId = Number(
        sessionUser?.staffID ??
        sessionUser?.StaffID ??
        sessionUser?.staffId ??
        sessionUser?.id ??
        req.query?.staffId
    );
    return (!staffId || Number.isNaN(staffId)) ? null : staffId;
}

async function fetchProfileRow(pool, staffId) {
    const request = pool.request();
    request.input('StaffID', sql.Int, staffId);

    try {
        const result = await request.query(`
            SELECT TOP 1
                s.StaffID,
                s.FullName,
                s.Username,
                s.PhoneNumber,
                s.Role,
                s.RegistrationDate,
                s.AccountStatus,
                s.BranchID,
                b.BranchName,
                b.BranchLocation,
                b.BranchType
            FROM dbo.Staff s
            LEFT JOIN dbo.Branch b
                ON RIGHT('00' + CAST(s.BranchID AS VARCHAR(10)), 2) = RIGHT('00' + CAST(b.BranchID AS VARCHAR(10)), 2)
            WHERE s.StaffID = @StaffID
        `);
        return result.recordset?.[0] || null;
    } catch (_) {
        const fallback = await request.query(`
            SELECT TOP 1
                StaffID,
                FullName,
                Username,
                PhoneNumber,
                Role,
                RegistrationDate,
                AccountStatus,
                BranchID
            FROM dbo.Staff
            WHERE StaffID = @StaffID
        `);
        return fallback.recordset?.[0] || null;
    }
}

router.get('/', async (req, res) => {
    try {
        const staffId = resolveStaffId(req);
        if (!staffId) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized: Staff session not found.'
            });
        }

        const pool = await poolPromise;
        const row = await fetchProfileRow(pool, staffId);

        if (!row) {
            return res.status(404).json({
                success: false,
                message: 'Staff profile not found.'
            });
        }

        return res.json({
            success: true,
            data: row
        });
    } catch (err) {
        console.error('Hub_Profile GET error:', err);
        return res.status(500).json({
            success: false,
            message: 'Failed to load staff profile.'
        });
    }
});

async function handleUpdateProfile(req, res) {
    try {
        const staffId = resolveStaffId(req);
        if (!staffId) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized: Staff session not found.'
            });
        }

        const rawFullName = req.body?.FullName ?? req.body?.fullName;
        const rawPhone = req.body?.PhoneNumber ?? req.body?.phoneNumber;

        const fullName = String(rawFullName ?? '').trim();
        if (!fullName) {
            return res.status(400).json({
                success: false,
                message: 'Full Name is required.'
            });
        }
        if (fullName.length > 100) {
            return res.status(400).json({
                success: false,
                message: 'Full Name must not exceed 100 characters.'
            });
        }

        const phoneClean = String(rawPhone ?? '').trim();
        if (phoneClean && !/^[0-9+\-()\s]{7,20}$/.test(phoneClean)) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a valid phone number.'
            });
        }

        const pool = await poolPromise;
        const updateReq = pool.request();
        updateReq.input('StaffID', sql.Int, staffId);
        updateReq.input('FullName', sql.NVarChar(100), fullName);
        updateReq.input('PhoneNumber', sql.VarChar(20), phoneClean || null);

        const updateResult = await updateReq.query(`
            UPDATE dbo.Staff
            SET
                FullName = @FullName,
                PhoneNumber = @PhoneNumber
            WHERE StaffID = @StaffID
        `);

        if (!updateResult.rowsAffected?.[0]) {
            return res.status(404).json({
                success: false,
                message: 'Staff profile not found.'
            });
        }

        const updatedRow = await fetchProfileRow(pool, staffId);

        if (req.session?.user) {
            req.session.user.fullName = fullName;
            req.session.user.FullName = fullName;
            req.session.user.phoneNumber = phoneClean || null;
            req.session.user.PhoneNumber = phoneClean || null;
        }

        return res.json({
            success: true,
            message: 'Profile updated successfully.',
            data: updatedRow
        });
    } catch (err) {
        console.error('Hub_Profile PATCH error:', err);
        return res.status(500).json({
            success: false,
            message: 'Failed to update staff profile.'
        });
    }
}

router.patch('/', handleUpdateProfile);
router.put('/', handleUpdateProfile);

module.exports = router;