
const express = require('express');
const router = express.Router();
const { sql, poolPromise } = require('../../../db');

router.get('/', async (req, res) => {
    try {
        const sessionUser = req.session?.user || req.user || null;
        const staffId = Number(
            sessionUser?.staffID ??
            sessionUser?.StaffID ??
            sessionUser?.staffId ??
            sessionUser?.id ??
            req.query?.staffId
        );

        if (!staffId || Number.isNaN(staffId)) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized: Staff session not found.'
            });
        }

        const pool = await poolPromise;
        const request = pool.request();
        request.input('StaffID', sql.Int, staffId);

        let result;
        try {
            result = await request.query(`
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
        } catch (_) {
            result = await request.query(`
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
        }

        const row = result.recordset?.[0];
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

module.exports = router;