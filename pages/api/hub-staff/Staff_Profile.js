// Staff_Profile: profil staf yang sedang log masuk (nama, telefon, kata laluan).
// Pasang dalam server.js:  app.use('/api/staff-profile', require('./pages/api/hub-staff/Staff_Profile'));
const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();
const { sql, poolPromise } = require('../../../db');
const coffeePool = require('../../../coffeeDB'); // PostgreSQL: jadual public.branch (milik modul cawangan)

const PHONE_PATTERN = /^\+?[0-9][0-9\s-]{6,18}$/;
const MIN_PASSWORD_LENGTH = 8;

function staffId(req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ success: false, message: 'Invalid staff ID.' });
        return null;
    }
    // Jika sesi pelayan mempunyai staf, ia mesti sama dengan ID yang diminta
    const sessionUser = req.session && req.session.user;
    if (sessionUser && sessionUser.staffID && Number(sessionUser.staffID) !== id) {
        res.status(403).json({ success: false, message: 'You can only open your own profile.' });
        return null;
    }
    return id;
}

// Nama cawangan dibaca dari PostgreSQL (baca sahaja). Jika gagal, profil tetap dipaparkan.
// BranchID dalam Staff mungkin 1 atau '01', jadi kedua-dua bentuk dicuba.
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

// ===================================
// GET /:id : butiran profil (tanpa kata laluan)
// ===================================
router.get('/:id', async (req, res) => {
    const id = staffId(req, res);
    if (id === null) return;
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .input('StaffID', sql.Int, id)
            .query(`
                SELECT s.StaffID, s.FullName, s.Username, s.PhoneNumber, s.Role,
                       s.RegistrationDate, s.AccountStatus, s.BranchID
                FROM dbo.Staff s
                WHERE s.StaffID = @StaffID
            `);
        if (result.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'Staff account not found.' });
        }
        const profile = result.recordset[0];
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

// ===================================
// PUT /:id : kemas kini nama dan nombor telefon
// ===================================
router.put('/:id', async (req, res) => {
    const id = staffId(req, res);
    if (id === null) return;
    try {
        const fullName = String((req.body || {}).FullName || '').trim();
        const phone = String((req.body || {}).PhoneNumber || '').trim();

        if (fullName.length < 2 || fullName.length > 100) {
            return res.status(400).json({ success: false, message: 'Full name must be 2 to 100 characters.' });
        }
        if (!PHONE_PATTERN.test(phone)) {
            return res.status(400).json({ success: false, message: 'Enter a valid phone number, for example 012-3456789.' });
        }

        const pool = await poolPromise;
        const result = await pool.request()
            .input('StaffID', sql.Int, id)
            .input('FullName', sql.VarChar(100), fullName)
            .input('PhoneNumber', sql.VarChar(20), phone)
            .query(`
                UPDATE dbo.Staff SET FullName = @FullName, PhoneNumber = @PhoneNumber
                WHERE StaffID = @StaffID
            `);
        if (result.rowsAffected[0] === 0) {
            return res.status(404).json({ success: false, message: 'Staff account not found.' });
        }
        res.json({ success: true, message: 'Profile updated.', data: { FullName: fullName, PhoneNumber: phone } });
    } catch (err) {
        console.error('Error updating staff profile:', err);
        res.status(500).json({ success: false, message: 'Failed to update the profile.' });
    }
});

// ===================================
// PATCH /:id/password : tukar kata laluan (perlu kata laluan semasa)
// ===================================
router.patch('/:id/password', async (req, res) => {
    const id = staffId(req, res);
    if (id === null) return;
    try {
        const current = String((req.body || {}).currentPassword || '');
        const next = String((req.body || {}).newPassword || '');

        if (!current) {
            return res.status(400).json({ success: false, message: 'Enter your current password.' });
        }
        if (next.length < MIN_PASSWORD_LENGTH || next.length > 72) {
            return res.status(400).json({ success: false, message: `New password must be ${MIN_PASSWORD_LENGTH} to 72 characters.` });
        }
        if (next === current) {
            return res.status(400).json({ success: false, message: 'The new password must be different from the current one.' });
        }

        const pool = await poolPromise;
        const found = await pool.request()
            .input('StaffID', sql.Int, id)
            .query('SELECT [Password] FROM dbo.Staff WHERE StaffID = @StaffID');
        if (found.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'Staff account not found.' });
        }

        const match = await bcrypt.compare(current, found.recordset[0].Password);
        if (!match) {
            return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
        }

        const hash = await bcrypt.hash(next, 10);
        await pool.request()
            .input('StaffID', sql.Int, id)
            .input('Password', sql.VarChar(255), hash)
            .query('UPDATE dbo.Staff SET [Password] = @Password WHERE StaffID = @StaffID');

        res.json({ success: true, message: 'Password changed.' });
    } catch (err) {
        console.error('Error changing staff password:', err);
        res.status(500).json({ success: false, message: 'Failed to change the password.' });
    }
});

module.exports = router;
