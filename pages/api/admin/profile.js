
const express = require('express');
const sql = require('mssql');

const { poolPromise } = require('../../../db');
const coffeePool = require('../../../coffeeDB');

const router = express.Router();

// ======================================
// GET AUTHENTICATED ADMIN PROFILE
// ======================================

router.get('/', async (req, res) => {

    try {

        // 1. Verify authenticated Admin session

        const user = req.session?.user;

        if (!user || !user.staffID) {

            return res.status(401).json({
                success: false,
                message: 'Please log in as Admin.'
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
        // 2. RETRIEVE ADMIN FROM SQL SERVER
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
                message: 'Admin profile not found.'
            });

        }

        const staff = staffResult.recordset[0];

        // ======================================
        // 3. VERIFY ADMIN ROLE
        // ======================================

        const role = String(staff.Role || '')
            .trim()
            .toLowerCase()
            .replace(/\s+/g, '');

        if (role !== 'admin') {

            return res.status(403).json({
                success: false,
                message: 'Only Admin can access this profile.'
            });

        }

        // ======================================
        // 4. VERIFY ACCOUNT STATUS
        // ======================================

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
        // 5. RETRIEVE ASSIGNED HUB
        // FROM POSTGRESQL
        // ======================================

        const branchID = String(staff.BranchID || '')
            .trim();

        if (!branchID) {

            return res.status(404).json({
                success: false,
                message: 'No Hub is assigned to this Admin.'
            });

        }

        const hubResult = await coffeePool.query(`

            SELECT
                branchid,
                branchname,
                location,
                branchtype

            FROM public.branch

            WHERE branchid = $1
              AND LOWER(TRIM(branchtype)) = 'hub'

        `, [branchID]);

        if (hubResult.rows.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Assigned Hub not found.'
            });

        }

        const hub = hubResult.rows[0];

        // ======================================
        // 6. RETURN COMBINED ADMIN PROFILE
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

                hubID: hub.branchid,

                hubName: hub.branchname,

                location: hub.location,

                hubType: hub.branchtype

            }

        });

    } catch (error) {

        console.error('Admin profile error:', error);

        return res.status(500).json({

            success: false,

            message: 'Unable to retrieve Admin profile. Check database connections.'

        });

    }

});

// ======================================
// EXPORT ROUTER
// ======================================

module.exports = router;
