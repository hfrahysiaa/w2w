const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { sql, poolPromise } = require('./db');
const { writeAuditLog } = require('./auditLogger');

// MariaDB connection for Receiver
const mariaPool = require('./mariaDB');

const router = express.Router();

// ======================================
// SMTP TRANSPORTER (DARI .ENV) & OTP STORE
// ======================================
const smtpPort = Number(process.env.SMTP_PORT || 465);
const smtpSecure =
    process.env.SMTP_SECURE !== undefined
        ? String(process.env.SMTP_SECURE).toLowerCase() === 'true'
        : smtpPort === 465;

const mailTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: smtpPort,
    secure: smtpSecure,
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
    }
});

const mailFrom =
    process.env.MAIL_FROM ||
    `"Waste2Worth" <${process.env.SMTP_USER}>`;

const receiverEmailCol = /^[A-Za-z_][A-Za-z0-9_]*$/.test(
    String(process.env.RECEIVER_EMAIL_COLUMN || '')
)
    ? process.env.RECEIVER_EMAIL_COLUMN
    : 'Email';

// Simpan OTP sementara dalam memori (tamat tempoh 10 minit)
const otpStore = new Map();

function hashOtp(otp) {
    return crypto.createHash('sha256').update(String(otp)).digest('hex');
}


// ======================================
// RECEIVER LOGIN (MARIADB) - NO AUDIT LOG
// ======================================

async function receiverLogin(username, password, req, res) {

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

    if (receivers.length !== 1) {
        return res.status(401).json({
            success: false,
            message: 'Invalid username or password.'
        });
    }

    const receiver = receivers[0];

    const accountStatus = String(receiver.AccountStatus || '')
        .trim()
        .toLowerCase();

    if (accountStatus !== 'active') {
        return res.status(403).json({
            success: false,
            message: 'Your account is inactive.'
        });
    }

    const passwordMatch = await bcrypt.compare(password, receiver.Password);

    if (!passwordMatch) {
        return res.status(401).json({
            success: false,
            message: 'Invalid username or password.'
        });
    }

    await new Promise((resolve, reject) => {
        req.session.regenerate(error => {
            if (error) return reject(error);
            resolve();
        });
    });

    req.session.user = {
        receiverID: receiver.ReceiverID,
        fullName: receiver.ReceiverName,
        role: 'receiver',
        accountType: receiver.ReceiverCategory
    };

    await new Promise((resolve, reject) => {
        req.session.save(error => {
            if (error) return reject(error);
            resolve();
        });
    });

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

        if (!username || !password) {
            return res.status(400).json({
                success: false,
                message: 'Please enter username and password.'
            });
        }

        const cleanUsername = String(username).trim();
        const pool = await poolPromise;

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

        const result = await pool.request()
            .input('Username', sql.VarChar(50), cleanUsername)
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

        if (result.recordset.length === 0) {
            return await receiverLogin(cleanUsername, password, req, res);
        }

        const staff = result.recordset[0];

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

        const passwordMatch = await bcrypt.compare(password, staff.Password);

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

        const role = String(staff.Role || '').trim().toLowerCase();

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

        await new Promise((resolve, reject) => {
            req.session.regenerate(error => {
                if (error) return reject(error);
                resolve();
            });
        });

        req.session.user = {
            staffID: staff.StaffID,
            fullName: staff.FullName,
            username: staff.Username,
            role: staff.Role,
            branchID: staff.BranchID
        };

        await new Promise((resolve, reject) => {
            req.session.save(error => {
                if (error) return reject(error);
                resolve();
            });
        });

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
// FORGOT PASSWORD - SEND OTP TO EMAIL
// ======================================

router.post('/forgot-password', async (req, res) => {

    try {
        const email = String(req.body?.identifier || req.body?.email || '')
            .trim()
            .toLowerCase();

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a valid registered email address.'
            });
        }

        let targetUser = null;

        // 1. Cari Receiver dalam MariaDB
        const [receivers] = await mariaPool.query(
            `SELECT ReceiverID, ReceiverName, \`${receiverEmailCol}\` AS Email, AccountStatus
             FROM Receiver
             WHERE LOWER(\`${receiverEmailCol}\`) = ?
             LIMIT 1`,
            [email]
        );

        if (
            receivers.length === 1 &&
            String(receivers[0].AccountStatus || '').trim().toLowerCase() === 'active' &&
            receivers[0].Email
        ) {
            targetUser = {
                type: 'receiver',
                id: receivers[0].ReceiverID,
                name: receivers[0].ReceiverName,
                email: receivers[0].Email
            };
        }

        // 2. Jika bukan Receiver, cari Staff dalam SQL Server
        if (!targetUser) {
            const pool = await poolPromise;
            const staffRes = await pool.request()
                .input('Email', sql.VarChar(100), email)
                .query(`
                    SELECT StaffID, FullName, Username, Role, BranchID, AccountStatus, Email
                    FROM dbo.Staff
                    WHERE LOWER(Email) = @Email
                `);

            if (staffRes.recordset.length === 1) {
                const s = staffRes.recordset[0];
                if (String(s.AccountStatus || '').trim().toLowerCase() === 'active' && s.Email) {
                    targetUser = {
                        type: 'staff',
                        id: s.StaffID,
                        name: s.FullName || s.Username,
                        username: s.Username,
                        role: s.Role,
                        branchId: s.BranchID,
                        email: s.Email
                    };
                }
            }
        }

        // Respons umum untuk elak kebocoran maklumat akaun
        if (!targetUser || !targetUser.email) {
            return res.status(200).json({
                success: true,
                message: 'If the account exists, a 6-digit OTP has been sent to the registered email.'
            });
        }

        const otp = String(crypto.randomInt(100000, 999999));
        otpStore.set(email, {
            otpHash: hashOtp(otp),
            expiresAt: Date.now() + 10 * 60 * 1000,
            attempts: 0,
            targetUser
        });

        await mailTransporter.sendMail({
            from: mailFrom,
            to: targetUser.email,
            subject: 'Waste2Worth Password Reset OTP',
            html: `
                <div style="font-family: Arial, sans-serif; color: #18382D;">
                    <h2>Reset Your Password</h2>
                    <p>Hi <strong>${targetUser.name}</strong>,</p>
                    <p>Use the following 6-digit OTP code to reset your Waste2Worth password:</p>
                    <h1 style="letter-spacing: 6px; color: #079B70;">${otp}</h1>
                    <p>This code expires in <strong>10 minutes</strong>. If you did not request this, ignore this email.</p>
                </div>
            `
        });

        return res.status(200).json({
            success: true,
            message: 'If the account exists, a 6-digit OTP has been sent to the registered email.'
        });

    } catch (err) {
        console.error('Forgot password error:', err);
        return res.status(500).json({
            success: false,
            message: 'Unable to send OTP email right now.'
        });
    }

});


// ======================================
// FORGOT PASSWORD - VERIFY OTP & RESET
// ======================================

router.post('/reset-password', async (req, res) => {

    try {
        const { identifier, email, otp, newPassword, confirmPassword } = req.body || {};
        const key = String(identifier || email || '').trim().toLowerCase();

        if (!key || !otp || !newPassword || !confirmPassword) {
            return res.status(400).json({
                success: false,
                message: 'Please fill in all fields.'
            });
        }

        if (newPassword !== confirmPassword) {
            return res.status(400).json({
                success: false,
                message: 'New passwords do not match.'
            });
        }

        if (newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
            return res.status(400).json({
                success: false,
                message: 'Password must be at least 8 characters and no more than 72 bytes.'
            });
        }

        const record = otpStore.get(key);

        if (!record) {
            return res.status(400).json({
                success: false,
                message: 'OTP not found or already used. Please request a new code.'
            });
        }

        if (Date.now() > record.expiresAt) {
            otpStore.delete(key);
            return res.status(400).json({
                success: false,
                message: 'OTP has expired. Please request a new code.'
            });
        }

        if (record.attempts >= 5) {
            otpStore.delete(key);
            return res.status(429).json({
                success: false,
                message: 'Too many invalid attempts. Please request a new OTP.'
            });
        }

        if (hashOtp(String(otp).trim()) !== record.otpHash) {
            record.attempts += 1;
            return res.status(400).json({
                success: false,
                message: 'Invalid OTP code.'
            });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        const { targetUser } = record;

        if (targetUser.type === 'receiver') {
            await mariaPool.query(
                `UPDATE Receiver SET Password = ? WHERE ReceiverID = ?`,
                [hashedPassword, targetUser.id]
            );
        } else {
            const pool = await poolPromise;
            await pool.request()
                .input('Password', sql.VarChar(255), hashedPassword)
                .input('StaffID', sql.Int, targetUser.id)
                .query(`UPDATE dbo.Staff SET [Password] = @Password WHERE StaffID = @StaffID`);

            await writeAuditLog(pool, req, {
                actorType: 'Staff',
                actorId: targetUser.id,
                actorName: targetUser.name,
                actorRole: targetUser.role,
                actorBranchId: targetUser.branchId,
                actionType: 'PASSWORD_RESET',
                entityType: 'Staff',
                entityId: String(targetUser.id),
                status: 'SUCCESS',
                summary: `Staff '${targetUser.username}' reset password via email OTP`
            });
        }

        otpStore.delete(key);

        return res.status(200).json({
            success: true,
            message: 'Password reset successfully.'
        });

    } catch (err) {
        console.error('Reset password error:', err);
        return res.status(500).json({
            success: false,
            message: 'Unable to reset password.'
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

        if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
            return res.status(400).json({
                success: false,
                message: 'Password must be at least 8 characters and no more than 72 bytes.'
            });
        }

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

        if (
            organizationRegNo != null &&
            (typeof organizationRegNo !== 'string' || organizationRegNo.trim().length > 50)
        ) {
            return res.status(400).json({
                success: false,
                message: 'Invalid organization registration number.'
            });
        }

        const [existingReceivers] = await mariaPool.query(
            `SELECT ReceiverID FROM Receiver WHERE ReceiverName = ? OR Email = ?`,
            [receiverName.trim(), email.trim().toLowerCase()]
        );

        if (existingReceivers.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'Receiver name or email already exists.'
            });
        }

        const staffPool = await poolPromise;

        const existingStaff = await staffPool.request()
            .input('Username', sql.VarChar(50), receiverName.trim())
            .query(`SELECT StaffID FROM dbo.Staff WHERE Username = @Username`);

        if (existingStaff.recordset.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'This username is already taken.'
            });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        const [result] = await mariaPool.query(
            `INSERT INTO Receiver (
                ReceiverName, Email, ReceiverPhone, ReceiverCategory,
                OrganizationRegNo, AccountStatus, CreatedAt, Password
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

        if (!user || user.role !== 'receiver' || !user.receiverID) {
            return res.status(401).json({
                success: false,
                message: 'Please login as a receiver.'
            });
        }

        const { currentPassword, newPassword, confirmPassword } = req.body || {};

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

        if (newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
            return res.status(400).json({
                success: false,
                message: 'Password must be at least 8 characters and no more than 72 bytes.'
            });
        }

        if (newPassword !== confirmPassword) {
            return res.status(400).json({
                success: false,
                message: 'New passwords do not match.'
            });
        }

        const [receivers] = await mariaPool.query(
            `SELECT Password, AccountStatus FROM Receiver WHERE ReceiverID = ?`,
            [user.receiverID]
        );

        if (receivers.length !== 1) {
            return res.status(404).json({
                success: false,
                message: 'Receiver account not found.'
            });
        }

        const receiver = receivers[0];

        if (String(receiver.AccountStatus).trim().toLowerCase() !== 'active') {
            return res.status(403).json({
                success: false,
                message: 'Your account is inactive.'
            });
        }

        const passwordMatch = await bcrypt.compare(currentPassword, receiver.Password);

        if (!passwordMatch) {
            return res.status(400).json({
                success: false,
                message: 'Current password is incorrect.'
            });
        }

        if (await bcrypt.compare(newPassword, receiver.Password)) {
            return res.status(400).json({
                success: false,
                message: 'New password must be different from your current password.'
            });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);

        const [result] = await mariaPool.query(
            `UPDATE Receiver
             SET Password = ?
             WHERE ReceiverID = ?
               AND BINARY Password = BINARY ?
               AND LOWER(TRIM(AccountStatus)) = 'active'`,
            [hashedPassword, user.receiverID, receiver.Password]
        );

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