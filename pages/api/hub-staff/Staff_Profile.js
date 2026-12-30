// Staff_Profile: profil staf Hub yang sedang log masuk (nama, emel, telefon, kata laluan).
// Dipasang dalam server.js:  app.use('/api/staff-profile', require('./pages/api/hub-staff/Staff_Profile'));
const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();
const { sql, poolPromise } = require('../../../db');
const coffeePool = require('../../../coffeeDB'); // PostgreSQL: jadual public.branch (milik modul cawangan)

const PHONE_PATTERN = /^[0-9+\-()\s]{7,20}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

function sessionStaffId(req) {
    const u = (req.session && req.session.user) || null;
    if (!u) return null;
    const v = Number(u.staffID ?? u.StaffID ?? u.staffId ?? u.id);
    return Number.isInteger(v) && v > 0 ? v : null;
}

function staffId(req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ success: false, message: 'Invalid staff ID.' });
        return null;
    }
    // Jika sesi pelayan mempunyai staf, ia mesti sama dengan ID yang diminta
    const sid = sessionStaffId(req);
    if (sid && sid !== id) {
        res.status(403).json({ success: false, message: 'You can only open your own profile.' });
        return null;
    }
    return id;
}

// Nama cawangan dibaca dari PostgreSQL (baca sahaja). Jika gagal, profil tetap dipaparkan.
async function findBranch(branchId) {
    if (branchId === null || branchId === undefined || branchId === '') return null;
    try {
        const raw = String(branchId).trim();
        const padded = raw.padStart(2, '0');
        const result = await coffeePool.query(
            `SELECT branchid, branchname, location, branchtype
             FROM public.branch
             WHERE TRIM(branchid::text) IN ($1, $2)
             LIMIT 1`,
            [raw, padded]
        );
        return result.rows[0] || null;
    } catch (err) {
        console.error('Branch lookup failed (profile still loads):', err.message);
        return null;
    }
}

// Cuba dengan Email dahulu; jika lajur Email tiada, guna versi tanpa Email.
async function fetchProfileRow(pool, id) {
    try {
        const r = await pool.request().input('StaffID', sql.Int, id).query(`
            SELECT StaffID, FullName, Username, Email, PhoneNumber, Role,
                   RegistrationDate, AccountStatus, BranchID
            FROM dbo.Staff WHERE StaffID = @StaffID`);
        return r.recordset[0] || null;
    } catch (_) {
        const r = await pool.request().input('StaffID', sql.Int, id).query(`
            SELECT StaffID, FullName, Username, PhoneNumber, Role,
                   RegistrationDate, AccountStatus, BranchID
            FROM dbo.Staff WHERE StaffID = @StaffID`);
        return r.recordset[0] || null;
    }
}

// GET /:id : butiran profil (tanpa kata laluan)
router.get('/:id', async (req, res) => {
    const id = staffId(req, res);
    if (id === null) return;
    try {
        const pool = await poolPromise;
        const profile = await fetchProfileRow(pool, id);
        if (!profile) {
            return res.status(404).json({ success: false, message: 'Staff account not found.' });
        }
        const branch = await findBranch(profile.BranchID);
        profile.BranchName = branch ? branch.branchname : null;
        profile.BranchLocation = branch ? branch.location : null;
        profile.BranchType = branch ? branch.branchtype : null;
        res.json({ success: true, data: profile });
    } catch (err) {
        console.error('Error retrieving staff profile:', err);
        res.status(500).json({ success: false, message: 'Failed to load the profile.' });
    }
});

// PUT /:id : kemas kini nama, emel dan nombor telefon
router.put('/:id', async (req, res) => {
    const id = staffId(req, res);
    if (id === null) return;
    try {
        const body = req.body || {};
        const fullName = String(body.FullName ?? body.fullName ?? '').trim();
        const phone = String(body.PhoneNumber ?? body.phoneNumber ?? '').trim();
        const email = String(body.Email ?? body.email ?? '').trim().toLowerCase();

        if (fullName.length < 2 || fullName.length > 100) {
            return res.status(400).json({ success: false, message: 'Full name must be 2 to 100 characters.' });
        }
        if (phone && !PHONE_PATTERN.test(phone)) {
            return res.status(400).json({ success: false, message: 'Please enter a valid phone number.' });
        }
        if (email && !EMAIL_PATTERN.test(email)) {
            return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        }

        const pool = await poolPromise;
        let emailSaved = true;
        let rows;
        try {
            const r = await pool.request()
                .input('StaffID', sql.Int, id)
                .input('FullName', sql.NVarChar(100), fullName)
                .input('PhoneNumber', sql.VarChar(20), phone || null)
                .input('Email', sql.VarChar(100), email || null)
                .query(`UPDATE dbo.Staff SET FullName = @FullName, PhoneNumber = @PhoneNumber, Email = @Email
                        WHERE StaffID = @StaffID`);
            rows = r.rowsAffected[0];
        } catch (_) {
            // Lajur Email tiada dalam dbo.Staff: simpan nama dan telefon sahaja
            emailSaved = false;
            const r = await pool.request()
                .input('StaffID', sql.Int, id)
                .input('FullName', sql.NVarChar(100), fullName)
                .input('PhoneNumber', sql.VarChar(20), phone || null)
                .query(`UPDATE dbo.Staff SET FullName = @FullName, PhoneNumber = @PhoneNumber
                        WHERE StaffID = @StaffID`);
            rows = r.rowsAffected[0];
        }
        if (!rows) {
            return res.status(404).json({ success: false, message: 'Staff account not found.' });
        }

        if (req.session && req.session.user) {
            req.session.user.fullName = fullName;
            req.session.user.FullName = fullName;
            req.session.user.phoneNumber = phone || null;
            if (emailSaved) req.session.user.email = email || null;
        }

        res.json({
            success: true,
            message: emailSaved ? 'Profile updated.' : 'Name and phone updated (the Staff table has no Email column).',
            data: { FullName: fullName, PhoneNumber: phone, Email: emailSaved ? email : undefined, emailSaved }
        });
    } catch (err) {
        console.error('Error updating staff profile:', err);
        res.status(500).json({ success: false, message: 'Failed to update the profile.' });
    }
});

// PATCH /:id/password : tukar kata laluan (perlu kata laluan lama)
router.patch('/:id/password', async (req, res) => {
    const id = staffId(req, res);
    if (id === null) return;
    try {
        const body = req.body || {};
        const current = String(body.currentPassword ?? body.oldPassword ?? '');
        const next = String(body.newPassword ?? '');
        const confirm = body.confirmPassword === undefined ? next : String(body.confirmPassword);

        if (!current) {
            return res.status(400).json({ success: false, message: 'Enter your current password.' });
        }
        if (next.length < MIN_PASSWORD_LENGTH || Buffer.byteLength(next, 'utf8') > 72) {
            return res.status(400).json({ success: false, message: `New password must be ${MIN_PASSWORD_LENGTH} to 72 characters.` });
        }
        if (next !== confirm) {
            return res.status(400).json({ success: false, message: 'New password and confirm password do not match.' });
        }
        if (next === current) {
            return res.status(400).json({ success: false, message: 'New password cannot be the same as your old password.' });
        }

        const pool = await poolPromise;
        const found = await pool.request()
            .input('StaffID', sql.Int, id)
            .query('SELECT [Password] FROM dbo.Staff WHERE StaffID = @StaffID');
        if (found.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'Staff account not found.' });
        }
        if (!(await bcrypt.compare(current, found.recordset[0].Password))) {
            return res.status(400).json({ success: false, message: 'Old password is incorrect.' });
        }

        const hash = await bcrypt.hash(next, 10);
        await pool.request()
            .input('StaffID', sql.Int, id)
            .input('Password', sql.VarChar(255), hash)
            .query('UPDATE dbo.Staff SET [Password] = @Password WHERE StaffID = @StaffID');

        res.json({ success: true, message: 'Password changed successfully.' });
    } catch (err) {
        console.error('Error changing staff password:', err);
        res.status(500).json({ success: false, message: 'Failed to change the password.' });
    }
});

module.exports = router;
