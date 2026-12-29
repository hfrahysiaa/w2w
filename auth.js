const express = require('express');
const bcrypt = require('bcrypt');
const { sql, poolPromise } = require('./db');
const { writeAuditLog } = require('./auditLogger');

// MariaDB connection for Receiver
const mariaPool = require('./mariaDB');

const router = express.Router();


// ======================================
// RECEIVER LOGIN (MARIADB) - NO AUDIT LOG
// ======================================

async function receiverLogin(username, password, req, res) {

    // 1. Find receiver by username
    const [receivers] = await mariaPool.query(
        `SELECT
            ReceiverID,
            ReceiverName,
            Email,
            ReceiverPhone,
            ReceiverCategory,
            AccountStatus,
            Password
        FROM Receiver
        WHERE ReceiverName = ?`,
        [username.trim()]
    );

    // 2. Check whether receiver exists
    if (receivers.length !== 1) {
        return res.status(401).json({
            success: false,
            message: 'Invalid username or password.'
        });
    }

    const receiver = receivers[0];

    // 3. Check account status
    const accountStatus = String(receiver.AccountStatus || '')
        .trim()
        .toLowerCase();

    if (accountStatus !== 'active') {
        return res.status(403).json({
            success: false,
            message: 'Your account is inactive.'
        });
    }

    // 4. Verify receiver password
    const passwordMatch = await bcrypt.compare(
        password,
        receiver.Password
    );

    if (!passwordMatch) {
        return res.status(401).json({
            success: false,
            message: 'Invalid username or password.'
        });
    }

    // 5. Regenerate session after successful login
    await new Promise((resolve, reject) => {
        req.session.regenerate(error => {
            if (error) return reject(error);
            resolve();
        });
    });

    // 6. Store authenticated receiver
    req.session.user = {
        receiverID: receiver.ReceiverID,
        fullName: receiver.ReceiverName,
        role: 'receiver',
        accountType: receiver.ReceiverCategory
    };

    // 7. Save session before returning response
    await new Promise((resolve, reject) => {
        req.session.save(error => {
            if (error) return reject(error);
            resolve();
        });
    });

    // 8. Successful receiver login
    return res.status(200).json({
        success: true,
        message: 'Login successful!',
        user: {
            receiverID: receiver.ReceiverID,
            fullName: receiver.ReceiverName,
            username: receiver.ReceiverName,
            email: receiver.Email,
            phoneNumber: receiver.ReceiverPhone,
            role: 'receiver',
            accountType: receiver.ReceiverCategory
        }
    });

}


// ======================================
// ADMIN / HUB STAFF / QUALITY CHECK / BRANCH STAFF LOGIN
// ======================================

router.post('/login', async (req, res) => {

    try {

        const { username, password } = req.body;

        // 1. Check empty input
        if (!username || !password) {
            return res.status(400).json({
                success: false,
                message: 'Please enter username and password.'
            });
        }

        const cleanUsername = String(username).trim();

        // 2. Connect to SQL Server
        const pool = await poolPromise;

        // 3. Reject uppercase staff username format (e.g. W2W0102)
        if (/^w2w/i.test(cleanUsername) && cleanUsername !== cleanUsername.toLowerCase()) {
            await writeAuditLog(pool, req, {
                actorType: 'Staff',
                actorId: null,
                actorName: cleanUsername,
                actorRole: null,
                actorBranchId: null,
                actionType: 'LOGIN_FAILED',
                entityType: 'Session',
                entityId: cleanUsername,
                status: 'DENIED',
                summary: `Invalid uppercase staff username attempt '${cleanUsername}'`
            });

            return res.status(401).json({
                success: false,
                message: 'Invalid username or password.'
            });
        }

        // 4. Find staff by username
        const result = await pool.request()
            .input(
                'Username',
                sql.VarChar(50),
                cleanUsername
            )
            .query(`
                SELECT
                    StaffID,
                    FullName,
                    Username,
                    [Password],
                    PhoneNumber,
                    Role,
                    BranchID,
                    AccountStatus
                FROM dbo.Staff
                WHERE Username = @Username
            `);

        // 5. If username does not exist in Staff, check Receiver in MariaDB (no audit log)
        if (result.recordset.length === 0) {
            return await receiverLogin(
                cleanUsername,
                password,
                req,
                res
            );
        }

        const staff = result.recordset[0];

        // 6. Check account status
        const accountStatus = String(staff.AccountStatus || '')
            .trim()
            .toLowerCase();

        if (accountStatus !== 'active') {
            await writeAuditLog(pool, req, {
                actorType: 'Staff',
                actorId: staff.StaffID,
                actorName: staff.FullName || staff.Username,
                actorRole: staff.Role,
                actorBranchId: staff.BranchID,
                actionType: 'LOGIN_FAILED',
                entityType: 'Session',
                entityId: String(staff.StaffID),
                status: 'DENIED',
                summary: `Inactive staff login attempt for '${staff.Username}' (${staff.Role})`
            });

            return res.status(403).json({
                success: false,
                message: 'Your account is inactive.'
            });
        }

        // 7. Verify password using bcrypt
        const passwordMatch = await bcrypt.compare(
            password,
            staff.Password
        );

        if (!passwordMatch) {
            await writeAuditLog(pool, req, {
                actorType: 'Staff',
                actorId: staff.StaffID,
                actorName: staff.FullName || staff.Username,
                actorRole: staff.Role,
                actorBranchId: staff.BranchID,
                actionType: 'LOGIN_FAILED',
                entityType: 'Session',
                entityId: String(staff.StaffID),
                status: 'DENIED',
                summary: `Invalid password attempt for staff '${staff.Username}' (${staff.Role})`
            });

            return res.status(401).json({
                success: false,
                message: 'Invalid username or password.'
            });
        }

        // 8. Normalize user role
        const role = String(staff.Role || '')
            .trim()
            .toLowerCase();

        // 9. Allowed roles (termasuk qualitycheckstaff)
        const allowedRoles = [
            'admin',
            'hubstaff',
            'qualitycheckstaff',
            'branchstaff'
        ];

        if (!allowedRoles.includes(role)) {
            await writeAuditLog(pool, req, {
                actorType: 'Staff',
                actorId: staff.StaffID,
                actorName: staff.FullName || staff.Username,
                actorRole: staff.Role,
                actorBranchId: staff.BranchID,
                actionType: 'AUTH_DENIED_SCOPE',
                entityType: 'Session',
                entityId: String(staff.StaffID),
                status: 'DENIED',
                summary: `Disallowed staff role '${staff.Role}' attempted login for '${staff.Username}'`
            });

            return res.status(403).json({
                success: false,
                message: 'You are not allowed to access this login.'
            });
        }

        // 10. Regenerate session after successful staff login
        await new Promise((resolve, reject) => {
            req.session.regenerate(error => {
                if (error) return reject(error);
                resolve();
            });
        });

        // 11. Store authenticated staff session
        req.session.user = {
            staffID: staff.StaffID,
            fullName: staff.FullName,
            username: staff.Username,
            role: staff.Role,
            branchID: staff.BranchID
        };

        // 12. Save session before returning response
        await new Promise((resolve, reject) => {
            req.session.save(error => {
                if (error) return reject(error);
                resolve();
            });
        });

        // 13. Audit successful staff login
        await writeAuditLog(pool, req, {
            actorType: 'Staff',
            actorId: staff.StaffID,
            actorName: staff.FullName || staff.Username,
            actorRole: staff.Role,
            actorBranchId: staff.BranchID,
            actionType: 'LOGIN_SUCCESS',
            entityType: 'Session',
            entityId: String(staff.StaffID),
            status: 'SUCCESS',
            summary: `Staff '${staff.Username}' (${staff.Role}) logged in from branch ${staff.BranchID || '-'}`
        });

        // 14. Successful login
        return res.status(200).json({
            success: true,
            message: 'Login successful!',
            user: {
                staffID: staff.StaffID,
                fullName: staff.FullName,
                username: staff.Username,
                phoneNumber: staff.PhoneNumber,
                role: staff.Role,
                branchID: staff.BranchID
            }
        });

    } catch (err) {
        console.error('Login error:', err);
        return res.status(500).json({
            success: false,
            message: 'Internal server error.'
        });
    }

});


// ======================================
// RECEIVER REGISTRATION (MARIADB) - NO AUDIT LOG
// ======================================

router.post('/register', async (req, res) => {

    try {

        const {
            receiverName,
            email,
            ReceiverPhone,
            receiverCategory,
            organizationRegNo,
            password
        } = req.body;

        // 1. CHECK REQUIRED FIELDS
        if (
            typeof receiverName !== 'string' ||
            typeof email !== 'string' ||
            typeof ReceiverPhone !== 'string' ||
            typeof password !== 'string' ||
            !receiverName.trim() ||
            !email.trim() ||
            !ReceiverPhone.trim() ||
            !receiverCategory ||
            !password
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please fill in all required fields.'
            });
        }

        // 2. VALIDATE INPUT
        if (
            receiverName.trim().length > 50 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
            !/^[0-9+\-()\s]{7,20}$/.test(ReceiverPhone.trim())
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a valid name, email and phone number.'
            });
        }

        // 3. CHECK PASSWORD LENGTH
        if (
            password.length < 8 ||
            Buffer.byteLength(password, 'utf8') > 72
        ) {
            return res.status(400).json({
                success: false,
                message: 'Password must be at least 8 characters and no more than 72 bytes.'
            });
        }

        // 4. ALLOWED RECEIVER CATEGORIES
        const allowedCategories = [
            'B40_Individual',
            'Mushroom_Cultivator',
            'NGO',
            'Organic_Gardener',
            'Skincare_Producer',
            'Other'
        ];

        if (!allowedCategories.includes(receiverCategory)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid receiver category.'
            });
        }

        // 5. OPTIONAL ORGANIZATION REGISTRATION NUMBER
        if (
            organizationRegNo != null &&
            (
                typeof organizationRegNo !== 'string' ||
                organizationRegNo.trim().length > 50
            )
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid organization registration number.'
            });
        }

        // 6. CHECK EXISTING RECEIVER NAME OR EMAIL
        const [existingReceivers] = await mariaPool.query(
            `SELECT ReceiverID
             FROM Receiver
             WHERE ReceiverName = ?
             OR Email = ?`,
            [
                receiverName.trim(),
                email.trim().toLowerCase()
            ]
        );

        if (existingReceivers.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'Receiver name or email already exists.'
            });
        }

        // 7. CHECK EXISTING STAFF USERNAME
        const staffPool = await poolPromise;

        const existingStaff = await staffPool.request()
            .input(
                'Username',
                sql.VarChar(50),
                receiverName.trim()
            )
            .query(`
                SELECT StaffID
                FROM dbo.Staff
                WHERE Username = @Username
            `);

        if (existingStaff.recordset.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'This username is already taken.'
            });
        }

        // 8. HASH PASSWORD
        const hashedPassword = await bcrypt.hash(
            password,
            10
        );

        // 9. INSERT RECEIVER INTO MARIADB
        const [result] = await mariaPool.query(
            `INSERT INTO Receiver (
                ReceiverName,
                Email,
                ReceiverPhone,
                ReceiverCategory,
                OrganizationRegNo,
                AccountStatus,
                CreatedAt,
                Password
            ) VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)`,
            [
                receiverName.trim(),
                email.trim().toLowerCase(),
                ReceiverPhone.trim(),
                receiverCategory,
                organizationRegNo?.trim() || null,
                'Active',
                hashedPassword
            ]
        );

        // 10. SUCCESSFUL REGISTRATION
        return res.status(201).json({
            success: true,
            message: 'Receiver registered successfully.',
            receiverID: result.insertId
        });

    } catch (err) {
        console.error('Receiver registration error:', err);

        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({
                success: false,
                message: 'Receiver name or email already exists.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Internal server error.'
        });
    }

});


// ======================================
// GET CURRENT LOGGED-IN USER
// ======================================

router.get('/me', (req, res) => {

    if (!req.session || !req.session.user) {
        return res.status(401).json({
            success: false,
            message: 'Please login first.'
        });
    }

    return res.status(200).json({
        success: true,
        user: req.session.user
    });

});


// ======================================
// RECEIVER CHANGE PASSWORD - NO AUDIT LOG
// ======================================

router.patch('/change-password', async (req, res) => {

    try {

        const user = req.session?.user;

        // Check receiver authentication

        if (!user || user.role !== 'receiver' || !user.receiverID) {

            return res.status(401).json({
                success: false,
                message: 'Please login as a receiver.'
            });

        }

        const {
            currentPassword,
            newPassword,
            confirmPassword
        } = req.body || {};

        // Validate required fields

        if (
            typeof currentPassword !== 'string' ||
            typeof newPassword !== 'string' ||
            typeof confirmPassword !== 'string' ||
            !currentPassword ||
            !newPassword ||
            !confirmPassword
        ) {

            return res.status(400).json({
                success: false,
                message: 'Please fill in all password fields.'
            });

        }

        // Validate password length

        if (
            newPassword.length < 8 ||
            Buffer.byteLength(newPassword, 'utf8') > 72
        ) {

            return res.status(400).json({
                success: false,
                message: 'Password must be at least 8 characters and no more than 72 bytes.'
            });

        }

        // Confirm new password

        if (newPassword !== confirmPassword) {

            return res.status(400).json({
                success: false,
                message: 'New passwords do not match.'
            });

        }

        // Find logged-in receiver

        const [receivers] = await mariaPool.query(`

            SELECT Password, AccountStatus

            FROM Receiver

            WHERE ReceiverID = ?

        `, [user.receiverID]);

        if (receivers.length !== 1) {

            return res.status(404).json({
                success: false,
                message: 'Receiver account not found.'
            });

        }

        const receiver = receivers[0];

        if (
            String(receiver.AccountStatus)
                .trim()
                .toLowerCase() !== 'active'
        ) {

            return res.status(403).json({
                success: false,
                message: 'Your account is inactive.'
            });

        }

        // Verify current password

        const passwordMatch = await bcrypt.compare(
            currentPassword,
            receiver.Password
        );

        if (!passwordMatch) {

            return res.status(400).json({
                success: false,
                message: 'Current password is incorrect.'
            });

        }

        // Prevent reuse of current password

        if (await bcrypt.compare(newPassword, receiver.Password)) {

            return res.status(400).json({
                success: false,
                message: 'New password must be different from your current password.'
            });

        }

        // Hash new password

        const hashedPassword = await bcrypt.hash(
            newPassword,
            10
        );

        // Update MariaDB

        const [result] = await mariaPool.query(`

            UPDATE Receiver

            SET Password = ?

            WHERE ReceiverID = ?
            AND BINARY Password = BINARY ?
            AND LOWER(TRIM(AccountStatus)) = 'active'

        `, [
            hashedPassword,
            user.receiverID,
            receiver.Password
        ]);

        if (result.affectedRows !== 1) {

            return res.status(409).json({
                success: false,
                message: 'Account has changed. Please try again.'
            });

        }

        return res.json({
            success: true,
            message: 'Password changed successfully.'
        });

    } catch (error) {

        console.error('Change password error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to change password.'
        });

    }

});


// ======================================
// LOGOUT (STAFF ONLY AUDITED)
// ======================================

router.post('/logout', async (req, res) => {

    const currentUser = req.session?.user;
    const isStaff =
        currentUser &&
        String(currentUser.role || '').trim().toLowerCase() !== 'receiver';

    req.session.destroy(async error => {
        if (error) {
            return res.status(500).json({
                success: false,
                message: 'Logout failed.'
            });
        }

        if (isStaff) {
            try {
                const pool = await poolPromise;
                await writeAuditLog(pool, req, {
                    actorType: 'Staff',
                    actorId: currentUser.staffID ?? null,
                    actorName: currentUser.fullName || currentUser.username,
                    actorRole: currentUser.role,
                    actorBranchId: currentUser.branchID ?? null,
                    actionType: 'LOGOUT',
                    entityType: 'Session',
                    entityId: currentUser.staffID ? String(currentUser.staffID) : null,
                    status: 'SUCCESS',
                    summary: `Staff '${currentUser.username}' (${currentUser.role}) logged out`
                });
            } catch (auditErr) {
                console.error('Logout audit error:', auditErr.message);
            }
        }

        res.clearCookie('w2w.sid');

        return res.json({
            success: true,
            message: 'Logout successful.'
        });
    });

});


// ======================================
// EXPORT ROUTER
// ======================================

module.exports = router;