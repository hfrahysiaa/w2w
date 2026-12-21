
const express = require('express');
const bcrypt = require('bcrypt');

const { sql, poolPromise, pgPool } = require('../../../db');

const router = express.Router();

// ======================================
// ALLOWED VALUES
// ======================================

const ALLOWED_ROLES = [
    'Admin',
    'BranchStaff',
    'HubStaff',
    'QualityCheckStaff'
];

const ALLOWED_STATUSES = [
    'Active',
    'Inactive'
];

// ======================================
// HELPER: VALIDATE STAFF ID
// ======================================

function validStaffID(id) {
    return Number.isInteger(Number(id)) && Number(id) > 0;
}

// ======================================
// HELPER: CHECK BRANCH EXISTS
// PostgreSQL - coffee_listing
// ======================================

async function branchExists(branchID) {
    const result = await pgPool.query(
        `SELECT branchid
         FROM public.branch
         WHERE branchid = $1`,
        [branchID]
    );

    return result.rowCount > 0;
}

// ======================================
// HELPER: ADMIN AUTHENTICATION
// Check session AND SQL Server account
// ======================================

async function requireAdmin(req, res, next) {
    try {
        if (!req.session || !req.session.user) {
            return res.status(401).json({
                success: false,
                message: 'Please log in first.'
            });
        }

        const sessionUser = req.session.user;

        if (
            !sessionUser.staffID ||
            String(sessionUser.role).toLowerCase() !== 'admin'
        ) {
            return res.status(403).json({
                success: false,
                message: 'Admin access is required.'
            });
        }

        const pool = await poolPromise;

        const result = await pool.request()
            .input(
                'StaffID',
                sql.Int,
                Number(sessionUser.staffID)
            )
            .query(`
                SELECT StaffID, Role, AccountStatus
                FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);

        if (result.recordset.length === 0) {
            return res.status(403).json({
                success: false,
                message: 'Admin account was not found.'
            });
        }

        const admin = result.recordset[0];

        if (
            admin.Role !== 'Admin' ||
            admin.AccountStatus !== 'Active'
        ) {
            return res.status(403).json({
                success: false,
                message: 'Your Admin account is inactive or unauthorized.'
            });
        }

        req.adminStaffID = Number(admin.StaffID);

        next();

    } catch (error) {
        console.error('Admin authentication error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to verify Admin access.'
        });
    }
}

// Apply Admin authentication to every route below.
router.use(requireAdmin);


// ======================================
// GET BRANCHES
// GET /api/admin/staff/branches
// PostgreSQL
// ======================================

router.get('/branches', async (req, res) => {
    try {
        const result = await pgPool.query(`
            SELECT
                branchid AS "BranchID",
                branchname AS "BranchName",
                location AS "Location",
                branchtype AS "BranchType"
            FROM public.branch
            ORDER BY branchid ASC
        `);

        return res.json({
            success: true,
            branches: result.rows
        });

    } catch (error) {
        console.error('Get branches error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to retrieve branch records.'
        });
    }
});


// ======================================
// GET ALL STAFF
// GET /api/admin/staff
// SQL Server
// ======================================

router.get('/', async (req, res) => {
    try {
        const pool = await poolPromise;

        const result = await pool.request().query(`
            SELECT
                StaffID,
                FullName,
                Username,
                PhoneNumber,
                Role,
                RegistrationDate,
                AccountStatus,
                BranchID
            FROM dbo.Staff
            ORDER BY StaffID DESC
        `);

        return res.json({
            success: true,
            staff: result.recordset
        });

    } catch (error) {
        console.error('Get staff error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to retrieve staff records.'
        });
    }
});


// ======================================
// ADD NEW STAFF
// POST /api/admin/staff
// ======================================

router.post('/', async (req, res) => {
    try {
        const {
            fullName,
            username,
            password,
            phoneNumber,
            role,
            branchID
        } = req.body;

        // Validate required fields

        if (
            typeof fullName !== 'string' ||
            typeof username !== 'string' ||
            typeof password !== 'string' ||
            typeof role !== 'string' ||
            typeof branchID !== 'string' ||
            !fullName.trim() ||
            !username.trim() ||
            !password ||
            !role.trim() ||
            !branchID.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please fill in all required fields.'
            });
        }

        const cleanName = fullName.trim();
        const cleanUsername = username.trim();
        const cleanBranchID = branchID.trim();
        const cleanPhone = typeof phoneNumber === 'string'
            ? phoneNumber.trim()
            : '';

        // Validate lengths

        if (
            cleanName.length > 100 ||
            cleanUsername.length > 50 ||
            cleanPhone.length > 20 ||
            cleanBranchID.length > 10
        ) {
            return res.status(400).json({
                success: false,
                message: 'One or more fields exceed the allowed length.'
            });
        }

        // Validate password

        if (password.length < 8 || password.length > 72) {
            return res.status(400).json({
                success: false,
                message: 'Password must contain 8 to 72 characters.'
            });
        }

        // Validate role

        if (!ALLOWED_ROLES.includes(role)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid staff role.'
            });
        }

        // Validate branch in PostgreSQL

        if (!(await branchExists(cleanBranchID))) {
            return res.status(400).json({
                success: false,
                message: 'Please select a valid branch.'
            });
        }

        const pool = await poolPromise;

        // Check duplicate username

        const duplicate = await pool.request()
            .input('Username', sql.VarChar(50), cleanUsername)
            .query(`
                SELECT StaffID
                FROM dbo.Staff
                WHERE Username = @Username
            `);

        if (duplicate.recordset.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'This username is already registered.'
            });
        }

        // Hash password

        const hashedPassword = await bcrypt.hash(password, 10);

        // Insert staff

        const result = await pool.request()
            .input('FullName', sql.VarChar(100), cleanName)
            .input('Username', sql.VarChar(50), cleanUsername)
            .input('Password', sql.VarChar(255), hashedPassword)
            .input(
                'PhoneNumber',
                sql.VarChar(20),
                cleanPhone || null
            )
            .input('Role', sql.VarChar(20), role)
            .input('BranchID', sql.VarChar(10), cleanBranchID)
            .query(`
                INSERT INTO dbo.Staff (
                    FullName,
                    Username,
                    [Password],
                    PhoneNumber,
                    Role,
                    RegistrationDate,
                    AccountStatus,
                    BranchID
                )
                OUTPUT
                    INSERTED.StaffID,
                    INSERTED.FullName,
                    INSERTED.Username,
                    INSERTED.PhoneNumber,
                    INSERTED.Role,
                    INSERTED.RegistrationDate,
                    INSERTED.AccountStatus,
                    INSERTED.BranchID
                VALUES (
                    @FullName,
                    @Username,
                    @Password,
                    @PhoneNumber,
                    @Role,
                    GETDATE(),
                    'Active',
                    @BranchID
                )
            `);

        return res.status(201).json({
            success: true,
            message: 'Staff account created successfully.',
            staff: result.recordset[0]
        });

    } catch (error) {
        console.error('Add staff error:', error);

        if (error.number === 2627 || error.number === 2601) {
            return res.status(409).json({
                success: false,
                message: 'This username already exists.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Unable to create staff account.'
        });
    }
});


// ======================================
// UPDATE STAFF DETAILS
// PUT /api/admin/staff/:id
// ======================================

router.put('/:id', async (req, res) => {
    try {
        const id = Number(req.params.id);

        if (!validStaffID(id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Staff ID.'
            });
        }

        const {
            fullName,
            username,
            password,
            phoneNumber,
            role,
            branchID
        } = req.body;

        if (
            typeof fullName !== 'string' ||
            typeof username !== 'string' ||
            typeof role !== 'string' ||
            typeof branchID !== 'string' ||
            !fullName.trim() ||
            !username.trim() ||
            !role.trim() ||
            !branchID.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please fill in all required fields.'
            });
        }

        const cleanName = fullName.trim();
        const cleanUsername = username.trim();
        const cleanBranchID = branchID.trim();
        const cleanPhone = typeof phoneNumber === 'string'
            ? phoneNumber.trim()
            : '';

        if (
            cleanName.length > 100 ||
            cleanUsername.length > 50 ||
            cleanPhone.length > 20 ||
            cleanBranchID.length > 10
        ) {
            return res.status(400).json({
                success: false,
                message: 'One or more fields exceed the allowed length.'
            });
        }

        if (
            password !== undefined &&
            password !== '' &&
            (
                typeof password !== 'string' ||
                password.length < 8 ||
                password.length > 72
            )
        ) {
            return res.status(400).json({
                success: false,
                message: 'Password must contain 8 to 72 characters.'
            });
        }

        if (!ALLOWED_ROLES.includes(role)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid staff role.'
            });
        }

        if (!(await branchExists(cleanBranchID))) {
            return res.status(400).json({
                success: false,
                message: 'Please select a valid branch.'
            });
        }

        const pool = await poolPromise;

        // Check staff exists

        const existing = await pool.request()
            .input('StaffID', sql.Int, id)
            .query(`
                SELECT StaffID
                FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);

        if (existing.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Staff account not found.'
            });
        }

        // Check duplicate username excluding current staff

        const duplicate = await pool.request()
            .input('Username', sql.VarChar(50), cleanUsername)
            .input('StaffID', sql.Int, id)
            .query(`
                SELECT StaffID
                FROM dbo.Staff
                WHERE Username = @Username
                  AND StaffID <> @StaffID
            `);

        if (duplicate.recordset.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'This username is already used by another staff member.'
            });
        }

        const request = pool.request()
            .input('StaffID', sql.Int, id)
            .input('FullName', sql.VarChar(100), cleanName)
            .input('Username', sql.VarChar(50), cleanUsername)
            .input(
                'PhoneNumber',
                sql.VarChar(20),
                cleanPhone || null
            )
            .input('Role', sql.VarChar(20), role)
            .input('BranchID', sql.VarChar(10), cleanBranchID);

        let updateQuery;

        if (password && password.trim()) {
            const hashedPassword = await bcrypt.hash(password, 10);

            request.input(
                'Password',
                sql.VarChar(255),
                hashedPassword
            );

            updateQuery = `
                UPDATE dbo.Staff
                SET
                    FullName = @FullName,
                    Username = @Username,
                    [Password] = @Password,
                    PhoneNumber = @PhoneNumber,
                    Role = @Role,
                    BranchID = @BranchID
                WHERE StaffID = @StaffID
            `;
        } else {
            updateQuery = `
                UPDATE dbo.Staff
                SET
                    FullName = @FullName,
                    Username = @Username,
                    PhoneNumber = @PhoneNumber,
                    Role = @Role,
                    BranchID = @BranchID
                WHERE StaffID = @StaffID
            `;
        }

        await request.query(updateQuery);

        const updated = await pool.request()
            .input('StaffID', sql.Int, id)
            .query(`
                SELECT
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

        return res.json({
            success: true,
            message: 'Staff details updated successfully.',
            staff: updated.recordset[0]
        });

    } catch (error) {
        console.error('Update staff error:', error);

        if (error.number === 2627 || error.number === 2601) {
            return res.status(409).json({
                success: false,
                message: 'This username already exists.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Unable to update staff details.'
        });
    }
});


// ======================================
// ACTIVATE / DEACTIVATE STAFF
// PATCH /api/admin/staff/:id/status
// ======================================

router.patch('/:id/status', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { accountStatus } = req.body;

        if (!validStaffID(id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Staff ID.'
            });
        }

        if (!ALLOWED_STATUSES.includes(accountStatus)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid account status.'
            });
        }

        const pool = await poolPromise;

        const existing = await pool.request()
            .input('StaffID', sql.Int, id)
            .query(`
                SELECT StaffID, Role, AccountStatus
                FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);

        if (existing.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Staff account not found.'
            });
        }

        const staff = existing.recordset[0];

        // Prevent Admin from deactivating own account

        if (
            id === req.adminStaffID &&
            accountStatus === 'Inactive'
        ) {
            return res.status(400).json({
                success: false,
                message: 'You cannot deactivate your own Admin account.'
            });
        }

        // Prevent deactivation of the last active Admin

        if (
            staff.Role === 'Admin' &&
            staff.AccountStatus === 'Active' &&
            accountStatus === 'Inactive'
        ) {
            const admins = await pool.request().query(`
                SELECT COUNT(*) AS ActiveAdminCount
                FROM dbo.Staff
                WHERE Role = 'Admin'
                  AND AccountStatus = 'Active'
            `);

            if (admins.recordset[0].ActiveAdminCount <= 1) {
                return res.status(400).json({
                    success: false,
                    message: 'You cannot deactivate the last active Admin.'
                });
            }
        }

        await pool.request()
            .input('StaffID', sql.Int, id)
            .input('AccountStatus', sql.VarChar(20), accountStatus)
            .query(`
                UPDATE dbo.Staff
                SET AccountStatus = @AccountStatus
                WHERE StaffID = @StaffID
            `);

        return res.json({
            success: true,
            message: `Staff account ${accountStatus.toLowerCase()} successfully.`
        });

    } catch (error) {
        console.error('Update account status error:', error);

        return res.status(500).json({
            success: false,
            message: 'Unable to update account status.'
        });
    }
});


// ======================================
// DELETE STAFF
// DELETE /api/admin/staff/:id
// ======================================

router.delete('/:id', async (req, res) => {
    try {
        const id = Number(req.params.id);

        if (!validStaffID(id)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Staff ID.'
            });
        }

        // Prevent deleting own account

        if (id === req.adminStaffID) {
            return res.status(400).json({
                success: false,
                message: 'You cannot delete your own Admin account.'
            });
        }

        const pool = await poolPromise;

        const existing = await pool.request()
            .input('StaffID', sql.Int, id)
            .query(`
                SELECT StaffID, Role, AccountStatus
                FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);

        if (existing.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Staff account not found.'
            });
        }

        const staff = existing.recordset[0];

        // Prevent deleting the last active Admin

        if (
            staff.Role === 'Admin' &&
            staff.AccountStatus === 'Active'
        ) {
            const admins = await pool.request().query(`
                SELECT COUNT(*) AS ActiveAdminCount
                FROM dbo.Staff
                WHERE Role = 'Admin'
                  AND AccountStatus = 'Active'
            `);

            if (admins.recordset[0].ActiveAdminCount <= 1) {
                return res.status(400).json({
                    success: false,
                    message: 'You cannot delete the last active Admin.'
                });
            }
        }

        await pool.request()
            .input('StaffID', sql.Int, id)
            .query(`
                DELETE FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);

        return res.json({
            success: true,
            message: 'Staff account deleted successfully.'
        });

    } catch (error) {
        console.error('Delete staff error:', error);

        // SQL Server foreign key constraint error

        if (error.number === 547) {
            return res.status(409).json({
                success: false,
                message: 'This staff account is linked to other records. Deactivate the account instead.'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Unable to delete staff account.'
        });
    }
});


// ======================================
// EXPORT ROUTER
// ======================================

module.exports = router;
