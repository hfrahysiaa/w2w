const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();
const { sql, poolPromise } = require('../../../db');
const { writeAuditLog } = require('../../../auditLogger');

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
                s.Email,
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
        try {
            const fallbackEmail = await request.query(`
                SELECT TOP 1
                    StaffID,
                    FullName,
                    Username,
                    Email,
                    PhoneNumber,
                    Role,
                    RegistrationDate,
                    AccountStatus,
                    BranchID
                FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);
            return fallbackEmail.recordset?.[0] || null;
        } catch (__) {
            const fallbackBasic = await request.query(`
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
            return fallbackBasic.recordset?.[0] || null;
        }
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
        const rawEmail = req.body?.Email ?? req.body?.email;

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

        const emailClean = String(rawEmail ?? '').trim().toLowerCase();
        if (emailClean && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a valid email address.'
            });
        }

        const pool = await poolPromise;

        try {
            const updateReq = pool.request();
            updateReq.input('StaffID', sql.Int, staffId);
            updateReq.input('FullName', sql.NVarChar(100), fullName);
            updateReq.input('PhoneNumber', sql.VarChar(20), phoneClean || null);
            updateReq.input('Email', sql.VarChar(100), emailClean || null);

            const updateResult = await updateReq.query(`
                UPDATE dbo.Staff
                SET
                    FullName = @FullName,
                    PhoneNumber = @PhoneNumber,
                    Email = @Email
                WHERE StaffID = @StaffID
            `);

            if (!updateResult.rowsAffected?.[0]) {
                return res.status(404).json({
                    success: false,
                    message: 'Staff profile not found.'
                });
            }
        } catch (_) {
            const fallbackReq = pool.request();
            fallbackReq.input('StaffID', sql.Int, staffId);
            fallbackReq.input('FullName', sql.NVarChar(100), fullName);
            fallbackReq.input('PhoneNumber', sql.VarChar(20), phoneClean || null);

            const fallbackResult = await fallbackReq.query(`
                UPDATE dbo.Staff
                SET
                    FullName = @FullName,
                    PhoneNumber = @PhoneNumber
                WHERE StaffID = @StaffID
            `);

            if (!fallbackResult.rowsAffected?.[0]) {
                return res.status(404).json({
                    success: false,
                    message: 'Staff profile not found.'
                });
            }
        }

        const updatedRow = await fetchProfileRow(pool, staffId);

        if (req.session?.user) {
            req.session.user.fullName = fullName;
            req.session.user.FullName = fullName;
            req.session.user.phoneNumber = phoneClean || null;
            req.session.user.PhoneNumber = phoneClean || null;
            req.session.user.email = emailClean || null;
            req.session.user.Email = emailClean || null;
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

router.patch('/change-password', async (req, res) => {
    try {
        const staffId = resolveStaffId(req);
        if (!staffId) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized: Staff session not found.'
            });
        }

        const oldPassword = req.body?.oldPassword ?? req.body?.currentPassword ?? '';
        const newPassword = req.body?.newPassword ?? '';
        const confirmPassword = req.body?.confirmPassword ?? '';

        if (
            typeof oldPassword !== 'string' ||
            typeof newPassword !== 'string' ||
            typeof confirmPassword !== 'string' ||
            !oldPassword ||
            !newPassword ||
            !confirmPassword
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please fill in Old Password, New Password, and Confirm Password.'
            });
        }

        if (newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
            return res.status(400).json({
                success: false,
                message: 'New password must be at least 8 characters and no more than 72 bytes.'
            });
        }

        if (newPassword !== confirmPassword) {
            return res.status(400).json({
                success: false,
                message: 'New password and confirm password do not match.'
            });
        }

        const pool = await poolPromise;
        const staffLookup = await pool.request()
            .input('StaffID', sql.Int, staffId)
            .query(`
                SELECT TOP 1
                    StaffID, FullName, Username, Role, BranchID, AccountStatus, [Password]
                FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);

        const staff = staffLookup.recordset?.[0];
        if (!staff) {
            return res.status(404).json({
                success: false,
                message: 'Staff account not found.'
            });
        }

        if (String(staff.AccountStatus || '').trim().toLowerCase() !== 'active') {
            return res.status(403).json({
                success: false,
                message: 'Your account is inactive.'
            });
        }

        const oldMatches = await bcrypt.compare(oldPassword, staff.Password);
        if (!oldMatches) {
            return res.status(400).json({
                success: false,
                message: 'Old password is incorrect.'
            });
        }

        const sameAsOld = await bcrypt.compare(newPassword, staff.Password);
        if (sameAsOld) {
            return res.status(400).json({
                success: false,
                message: 'New password cannot be the same as your old password.'
            });
        }

        const hashedNewPassword = await bcrypt.hash(newPassword, 10);

        await pool.request()
            .input('StaffID', sql.Int, staffId)
            .input('Password', sql.VarChar(255), hashedNewPassword)
            .query(`
                UPDATE dbo.Staff
                SET [Password] = @Password
                WHERE StaffID = @StaffID
            `);

        try {
            await writeAuditLog(pool, req, {
                actorType: 'Staff',
                actorId: staff.StaffID,
                actorName: staff.FullName || staff.Username,
                actorRole: staff.Role,
                actorBranchId: staff.BranchID,
                actionType: 'PASSWORD_CHANGE',
                entityType: 'Staff',
                entityId: String(staff.StaffID),
                status: 'SUCCESS',
                summary: `Staff '${staff.Username}' changed password from profile`
            });
        } catch (_) {}

        return res.json({
            success: true,
            message: 'Password changed successfully.'
        });
    } catch (err) {
        console.error('Hub_Profile change-password error:', err);
        return res.status(500).json({
            success: false,
            message: 'Failed to change password.'
        });
    }
});

router.patch('/', handleUpdateProfile);
router.put('/', handleUpdateProfile);

module.exports = router;