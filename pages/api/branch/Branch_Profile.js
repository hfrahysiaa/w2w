const express = require('express');
const sql = require('mssql');

const { poolPromise } = require('../../../db');
const coffeePool = require('../../../coffeeDB');

const router = express.Router();

// ======================================
// GET AUTHENTICATED BRANCH STAFF PROFILE
// ======================================

router.get('/', async (req, res) => {

    try {

        // 1. Verify authenticated staff session

        const user = req.session?.user;

        if (!user || !user.staffID) {

            return res.status(401).json({
                success: false,
                message: 'Please log in as Branch Staff.'
            });

        }

        const staffID = Number(user.staffID);

        if (!Number.isSafeInteger(staffID) || staffID <= 0) {

            return res.status(401).json({
                success: false,
                message: 'Invalid staff session.'
            });

        }

        // ======================================
        // 2. RETRIEVE STAFF FROM SQL SERVER
        // ======================================

        const sqlPool = await poolPromise;

        const staffResult = await sqlPool.request()

            .input('StaffID', sql.Int, staffID)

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

        if (staffResult.recordset.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Staff profile not found.'
            });

        }

        const staff = staffResult.recordset[0];

        // ======================================
        // 3. VERIFY BRANCH STAFF ROLE
        // ======================================

        const role = String(staff.Role || '')
            .trim()
            .toLowerCase()
            .replace(/\s+/g, '');

        if (role !== 'branchstaff') {

            return res.status(403).json({
                success: false,
                message: 'Only Branch Staff can access this profile.'
            });

        }

        // Verify account status

        if (
            String(staff.AccountStatus || '')
                .trim()
                .toLowerCase() !== 'active'
        ) {

            return res.status(403).json({
                success: false,
                message: 'Your account is deactivated or inactive.'
            });

        }

        // ======================================
        // 4. RETRIEVE BRANCH FROM POSTGRESQL
        // ======================================

        const branchID = String(staff.BranchID || '')
            .trim();

        if (!branchID) {

            return res.status(404).json({
                success: false,
                message: 'No branch assigned to this staff.'
            });

        }

        const branchResult = await coffeePool.query(`

            SELECT
                branchid,
                branchname,
                location,
                branchtype

            FROM public.branch

            WHERE branchid = $1

        `, [branchID]);

        if (branchResult.rows.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Assigned branch not found.'
            });

        }

        const branch = branchResult.rows[0];

        // ======================================
        // 5. COMBINE STAFF AND BRANCH DETAILS
        // ======================================

        return res.status(200).json({

            success: true,

            data: {

                staffID: staff.StaffID,

                fullName: staff.FullName,

                username: staff.Username,

                phoneNumber: staff.PhoneNumber,

                role: staff.Role,

                registrationDate: staff.RegistrationDate,

                accountStatus: staff.AccountStatus,

                branchID: branch.branchid,

                branchName: branch.branchname,

                location: branch.location,

                branchType: branch.branchtype

            }

        });

    } catch (error) {

        console.error('Branch profile error:', error.message);

        return res.status(500).json({

            success: false,

            message: 'Unable to retrieve staff profile. Check database connections.'

        });

    }

});

// ======================================
// EXPORT ROUTER
// ======================================


// ======================================
// UPDATE BRANCH STAFF PROFILE
// ======================================

router.patch('/', async (req, res) => {

    try {

        if (
            !req.is('application/json') ||
            req.get('origin') !== req.protocol + '://' + req.get('host')
        ) {
            return res.status(403).json({
                success: false,
                message: 'Invalid request origin.'
            });
        }

        const staffID = Number(req.session?.user?.staffID);

        if (!Number.isSafeInteger(staffID) || staffID <= 0) {
            return res.status(401).json({
                success: false,
                message: 'Please log in first.'
            });
        }

        const { fullName, phoneNumber } = req.body || {};

        if (
            typeof fullName !== 'string' ||
            !fullName.trim() ||
            Buffer.byteLength(fullName.trim(), 'utf8') > 100
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a valid full name.'
            });
        }

        if (
            typeof phoneNumber !== 'string' ||
            !/^\+?[0-9 ()-]{7,20}$/.test(phoneNumber.trim()) ||
            phoneNumber.replace(/\D/g, '').length < 7
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a valid phone number.'
            });
        }

        const name = fullName.trim();
        const phone = phoneNumber.trim();

        const sqlPool = await poolPromise;

        const result = await sqlPool.request()

            .input('StaffID', sql.Int, staffID)
            .input('FullName', sql.VarChar(100), name)
            .input('PhoneNumber', sql.VarChar(20), phone)

            .query(`

                UPDATE dbo.Staff

                SET
                    FullName = @FullName,
                    PhoneNumber = @PhoneNumber

                WHERE StaffID = @StaffID

                AND LOWER(REPLACE(Role, ' ', '')) = 'branchstaff'

                AND LOWER(LTRIM(RTRIM(AccountStatus))) = 'active'

            `);

        if (result.rowsAffected[0] !== 1) {

            return res.status(403).json({
                success: false,
                message: 'Profile could not be updated.'
            });

        }

        req.session.user.fullName = name;

        return res.status(200).json({

            success: true,

            message: 'Profile updated successfully.',

            data: {
                fullName: name,
                phoneNumber: phone
            }

        });

    } catch (error) {

        console.error('Branch profile update error:', error.message);

        return res.status(500).json({

            success: false,

            message: 'Unable to update profile.'

        });

    }

});


module.exports = router;