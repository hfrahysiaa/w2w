// Hub_Transfer: Hub Staff menghantar item sendiri ke Quality Check.
// Menulis ke jadual PostgreSQL yang sama seperti Branch Transfer (branch_transfer + batch)
// dengan branchid = '01' (Hub), jadi halaman QC memaparkannya pada pin Hub tanpa perubahan.
// Pasang dalam server.js:  app.use('/api/hub-staff/transfer', require('./pages/api/hub-staff/Hub_Transfer'));
const express = require('express');
const router = express.Router();

const coffeePool = require('../../../coffeeDB');
const { sql, poolPromise } = require('../../../db');

const HUB_BRANCH_ID = '01';

function normalize(value) {
    return String(value ?? '').trim().toLowerCase();
}

function normalizeBranch(value) {
    return String(value ?? '').trim().padStart(2, '0');
}

function validID(value) {
    return Number.isInteger(Number(value)) && Number(value) > 0;
}

function malaysiaDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return new Date(NaN);
    return new Date(value + ':00+08:00');
}

// Staf mesti log masuk (sesi pelayan, sama seperti Branch_Transfer)
function sessionStaffID(req) {
    const id = Number(req.session && req.session.user && req.session.user.staffID);
    return validID(id) ? id : null;
}

// Status QC terkini bagi senarai BatchID (SQL Server, dibaca sahaja).
// Pulangkan { available, map: BatchID -> 'passed' | 'partially passed' | 'wastage' (atau 'rejected' lama) }.
async function qcStatusByBatch(batchIDs) {
    const map = new Map();
    const ids = [...new Set(batchIDs.map(Number).filter(validID))];
    if (ids.length === 0) return { available: true, map };
    try {
        const sqlPool = await poolPromise;
        for (let i = 0; i < ids.length; i += 1000) {          // had 2100 parameter SQL Server
            const chunk = ids.slice(i, i + 1000);
            const request = sqlPool.request();
            const names = chunk.map((id, n) => {
                request.input('b' + n, sql.Int, id);
                return '@b' + n;
            });
            const qc = await request.query(`
                SELECT BatchID, QualityStatus
                FROM dbo.Quality_Check
                WHERE BatchID IN (${names.join(',')})
                ORDER BY QualityID ASC
            `);
            // rekod terkini bagi setiap batch menang
            qc.recordset.forEach(r => map.set(Number(r.BatchID), normalize(r.QualityStatus)));
        }
        return { available: true, map };
    } catch (err) {
        console.error('Could not read Quality_Check:', err.message);
        return { available: false, map: new Map() };
    }
}

// ======================================
// GET /summary?year=YYYY : analisis transfer Hub ke QC untuk dashboard
// ======================================
router.get('/summary', async (req, res) => {
    if (!sessionStaffID(req)) {
        return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }
    try {
        const year = req.query.year === undefined ? new Date().getFullYear() : Number(req.query.year);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) {
            return res.status(400).json({ success: false, message: 'Invalid year.' });
        }

        const transfers = await coffeePool.query(`
            SELECT t.transfer_id, EXTRACT(MONTH FROM t.sentdatetime)::int AS month
            FROM public.branch_transfer t
            WHERE t.branchid = $1 AND EXTRACT(YEAR FROM t.sentdatetime)::int = $2
        `, [HUB_BRANCH_ID, year]);

        const monthlyTransfers = new Array(12).fill(0);
        const monthlyBatches = new Array(12).fill(0);
        const monthOfTransfer = new Map();
        transfers.rows.forEach(t => {
            const m = Number(t.month) - 1;
            if (m >= 0 && m < 12) { monthlyTransfers[m] += 1; monthOfTransfer.set(Number(t.transfer_id), m); }
        });

        let batchRows = [];
        const ids = [...monthOfTransfer.keys()];
        if (ids.length > 0) {
            const batches = await coffeePool.query(
                `SELECT batchid, transferid FROM public.batch WHERE transferid = ANY($1::int[])`, [ids]
            );
            batchRows = batches.rows;
            batchRows.forEach(b => {
                const m = monthOfTransfer.get(Number(b.transferid));
                if (m !== undefined) monthlyBatches[m] += 1;
            });
        }

        const qc = await qcStatusByBatch(batchRows.map(b => b.batchid));
        const totalBatches = batchRows.length;
        const checkedBatches = batchRows.filter(b => qc.map.has(Number(b.batchid))).length;
        const month = new Date().getMonth();

        res.json({
            success: true,
            data: {
                year,
                monthly_transfers: monthlyTransfers,
                monthly_batches: monthlyBatches,
                this_month: { transfers: monthlyTransfers[month], batches: monthlyBatches[month] },
                qc: {
                    available: qc.available,
                    total_batches: totalBatches,
                    checked_batches: checkedBatches,
                    completion_rate: qc.available && totalBatches > 0
                        ? Math.round((checkedBatches / totalBatches) * 1000) / 10
                        : null
                }
            }
        });
    } catch (error) {
        console.error('Hub transfer summary error:', error.message);
        res.status(500).json({ success: false, message: 'Failed to load transfer analysis.' });
    }
});

// ======================================
// GET /recent : 10 transfer terakhir dari Hub + status Quality Check
// Status dikira (seperti halaman QC) daripada rekod Quality_Check di SQL Server:
//   Sent = belum diperiksa, In Progress = sebahagian batch diperiksa, Completed = semua diperiksa.
// Jadual branch_transfer tidak diubah.
// ======================================
router.get('/recent', async (req, res) => {
    if (!sessionStaffID(req)) {
        return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }
    try {
        const transfersResult = await coffeePool.query(`
            SELECT t.transfer_id, t.sentdatetime, t.transferstatus, t.staffid
            FROM public.branch_transfer t
            WHERE t.branchid = $1
            ORDER BY t.transfer_id DESC
            LIMIT 10
        `, [HUB_BRANCH_ID]);

        const transfers = transfersResult.rows;
        const ids = transfers.map(t => Number(t.transfer_id));

        const batchesByTransfer = new Map();
        let batchRows = [];

        if (ids.length > 0) {
            const batchResult = await coffeePool.query(
                `SELECT batchid, transferid FROM public.batch WHERE transferid = ANY($1::int[])`,
                [ids]
            );
            batchRows = batchResult.rows;
            batchRows.forEach(b => {
                const key = Number(b.transferid);
                if (!batchesByTransfer.has(key)) batchesByTransfer.set(key, []);
                batchesByTransfer.get(key).push(Number(b.batchid));
            });
        }

        const qc = await qcStatusByBatch(batchRows.map(b => b.batchid));
        const qcAvailable = qc.available;
        const checkedBatch = qc.map;

        const data = transfers.map(t => {
            const batchIds = batchesByTransfer.get(Number(t.transfer_id)) || [];
            const results = batchIds.map(id => checkedBatch.get(id)).filter(Boolean);
            const checked = results.length;
            const total = batchIds.length;

            let status = t.transferstatus || 'Sent';
            if (qcAvailable && total > 0) {
                status = checked === 0 ? 'Sent' : (checked === total ? 'Completed' : 'In Progress');
            }

            return {
                transfer_id: t.transfer_id,
                sentdatetime: t.sentdatetime,
                staffid: t.staffid,
                total_batches: total,
                checked_batches: checked,
                passed: results.filter(r => r === 'passed').length,
                partially_passed: results.filter(r => r === 'partially passed').length,
                // QC kini menyimpan status 'Wastage' (dahulu 'Rejected'): kira kedua-duanya sebagai gagal
                rejected: results.filter(r => r === 'rejected' || r === 'wastage' || r === 'waste').length,
                qc_available: qcAvailable,
                transferstatus: status
            };
        });

        res.json({ success: true, data });
    } catch (error) {
        console.error('Hub recent transfers error:', error.message);
        res.status(500).json({ success: false, message: 'Failed to load recent transfers.' });
    }
});

// ======================================
// POST / : hantar transfer dari Hub ke Quality Check
// ======================================
router.post('/', async (req, res) => {
    let client;
    let transactionStarted = false;

    try {
        const staffID = sessionStaffID(req);
        if (!staffID) {
            return res.status(401).json({ success: false, message: 'Staff authentication required. Please log in again.' });
        }

        const { batches } = req.body || {};
        if (!Array.isArray(batches) || batches.length === 0 || batches.length > 100) {
            return res.status(400).json({ success: false, message: 'Please provide between 1 and 100 batches.' });
        }

        // ---- sahkan setiap batch (peraturan sama seperti Branch_Transfer) ----
        const validatedBatches = [];
        for (const batch of batches) {
            if (!batch || typeof batch !== 'object') {
                return res.status(400).json({ success: false, message: 'Invalid batch information.' });
            }

            const itemName = String(batch.itemname || '').trim();
            const itemType = String(batch.itemtype || '').trim();
            const quantity = Number(batch.quantitysent);
            const unit = String(batch.unit || '').trim().toUpperCase();
            const preparation = String(batch.preparationdatetime || '');
            const expiry = String(batch.expirydatetime || '');

            if (!itemName || itemName.length > 100) {
                return res.status(400).json({ success: false, message: 'Invalid item name.' });
            }
            if (!['Coffee Waste', 'Surplus Food'].includes(itemType)) {
                return res.status(400).json({ success: false, message: 'Invalid item type.' });
            }
            if (
                !Number.isFinite(quantity) || quantity <= 0 || quantity > 99999999.99 ||
                Math.abs(quantity * 100 - Math.round(quantity * 100)) > 0.00001
            ) {
                return res.status(400).json({ success: false, message: 'Invalid batch quantity.' });
            }
            if (!['KG', 'PCS'].includes(unit)) {
                return res.status(400).json({ success: false, message: 'Invalid measurement unit.' });
            }
            if (itemType === 'Coffee Waste' && unit !== 'KG') {
                return res.status(400).json({ success: false, message: 'Coffee waste must use KG.' });
            }
            if (itemType === 'Surplus Food' && unit !== 'PCS') {
                return res.status(400).json({ success: false, message: 'Surplus food must use PCS.' });
            }
            if (unit === 'PCS' && !Number.isInteger(quantity)) {
                return res.status(400).json({ success: false, message: 'PCS quantity must be a whole number.' });
            }

            const preparationDate = malaysiaDate(preparation);
            const expiryDate = malaysiaDate(expiry);
            if (
                Number.isNaN(preparationDate.getTime()) || Number.isNaN(expiryDate.getTime()) ||
                preparationDate > new Date() || expiryDate <= preparationDate || expiryDate <= new Date()
            ) {
                return res.status(400).json({ success: false, message: 'Invalid preparation or expiry date.' });
            }

            validatedBatches.push({
                itemname: itemName, itemtype: itemType, quantitysent: quantity,
                unit, preparationdatetime: preparation, expirydatetime: expiry
            });
        }

        // ---- sahkan staf dalam SQL Server: mesti Hub Staff aktif di Hub (01) ----
        const sqlPool = await poolPromise;
        const staffResult = await sqlPool.request()
            .input('StaffID', sql.Int, staffID)
            .query(`SELECT StaffID, Role, BranchID, AccountStatus FROM dbo.Staff WHERE StaffID = @StaffID`);

        if (staffResult.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'Staff record not found.' });
        }
        const staff = staffResult.recordset[0];
        const role = normalize(staff.Role).replace(/[\s_-]/g, '');

        if (role !== 'hubstaff' || normalize(staff.AccountStatus) !== 'active') {
            return res.status(403).json({ success: false, message: 'Only active Hub Staff can send items from the Hub.' });
        }
        if (normalizeBranch(staff.BranchID) !== HUB_BRANCH_ID) {
            return res.status(403).json({ success: false, message: 'You are not assigned to the Hub.' });
        }

        // ---- transaksi PostgreSQL ----
        client = await coffeePool.connect();
        await client.query('BEGIN');
        transactionStarted = true;

        const hub = await client.query(
            `SELECT branchid FROM public.branch WHERE branchid = $1 AND LOWER(TRIM(branchtype)) = 'hub'`,
            [HUB_BRANCH_ID]
        );
        if (hub.rows.length === 0) {
            return res.status(400).json({ success: false, message: 'Hub branch was not found.' });
        }

        const transferResult = await client.query(`
            INSERT INTO public.branch_transfer (sentdatetime, transferstatus, branchid, staffid)
            VALUES (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kuala_Lumpur', 'Sent', $1, $2)
            RETURNING *
        `, [HUB_BRANCH_ID, staffID]);

        const transfer = transferResult.rows[0];
        const insertedBatches = [];

        for (const batch of validatedBatches) {
            const inserted = await client.query(`
                INSERT INTO public.batch (
                    transferid, itemname, itemtype, quantitysent, quantityreceived,
                    unit, preparationdatetime, expirydatetime
                )
                VALUES ($1, $2, $3, $4, NULL, $5, $6::timestamp, $7::timestamp)
                RETURNING *
            `, [
                transfer.transfer_id, batch.itemname, batch.itemtype, batch.quantitysent,
                batch.unit, batch.preparationdatetime, batch.expirydatetime
            ]);
            insertedBatches.push(inserted.rows[0]);
        }

        await client.query('COMMIT');
        transactionStarted = false;

        return res.status(201).json({
            success: true,
            message: 'Items sent to Quality Check successfully!',
            transfer_id: transfer.transfer_id,
            total_batches: insertedBatches.length,
            data: transfer,
            batches: insertedBatches
        });

    } catch (error) {
        console.error('Create hub transfer error:', error.message);
        return res.status(500).json({ success: false, message: 'Failed to send items to Quality Check.' });
    } finally {
        if (client) {
            if (transactionStarted) await client.query('ROLLBACK').catch(() => {});
            client.release();
        }
    }
});

module.exports = router;
