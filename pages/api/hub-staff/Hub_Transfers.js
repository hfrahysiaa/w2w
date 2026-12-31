// Hub_Transfers: sejarah pemindahan hub sendiri (Hub -> Quality Check) untuk Hub Staff (baca sahaja).
// Pasang dalam server.js:
//   app.use('/api/hub-transfers', require('./pages/api/hub-staff/Hub_Transfers'));
// Tidak mengubah fail milik pasukan cawangan (branch_transfer.js).
const express = require('express');
const router = express.Router();
const coffeePool = require('../../../coffeeDB');          // PostgreSQL: branch, branch_transfer, batch
const { sql, poolPromise } = require('../../../db');      // SQL Server: Staff, Quality_Check

function norm(v) { return String(v ?? '').trim().toLowerCase(); }
function validID(v) { return Number.isInteger(Number(v)) && Number(v) > 0; }

// Hanya Hub Staff aktif boleh melihat; terhad kepada hub yang ditetapkan
async function requireHubStaff(req, res) {
    const u = req.session && req.session.user;
    const sid = u && Number(u.staffID ?? u.StaffID ?? u.id);
    if (!validID(sid)) {
        res.status(401).json({ success: false, message: 'Please log in as Hub Staff.' });
        return null;
    }
    const pool = await poolPromise;
    const r = await pool.request().input('StaffID', sql.Int, sid)
        .query('SELECT StaffID, Role, AccountStatus, BranchID FROM dbo.Staff WHERE StaffID = @StaffID');
    const s = r.recordset[0];
    const role = s ? norm(s.Role).replace(/[\s_-]/g, '') : '';
    if (!s || !['hubstaff', 'hub'].includes(role) || norm(s.AccountStatus) !== 'active') {
        res.status(403).json({ success: false, message: 'Active Hub Staff access required.' });
        return null;
    }
    if (!s.BranchID) {
        res.status(403).json({ success: false, message: 'No hub is assigned to this account.' });
        return null;
    }
    // Hub Staff hanya melihat pemindahan hub sendiri (contoh '01')
    return { pool, staffId: sid, branchId: String(s.BranchID).trim().padStart(2, '0') };
}

// ===================================
// GET / : senarai pemindahan hub sendiri + bilangan batch + bilangan batch sudah QC
// ===================================
router.get('/', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const auth = await requireHubStaff(req, res);
        if (!auth) return;

        const result = await coffeePool.query(`
            SELECT t.transfer_id, t.sentdatetime, t.transferstatus, t.branchid, t.staffid,
                   br.branchname, COUNT(b.batchid)::int AS total_batches
            FROM public.branch_transfer t
            JOIN public.branch br ON t.branchid = br.branchid
            LEFT JOIN public.batch b ON t.transfer_id = b.transferid
            WHERE t.branchid = $1
            GROUP BY t.transfer_id, t.sentdatetime, t.transferstatus, t.branchid, t.staffid, br.branchname
            ORDER BY t.transfer_id DESC
        `, [auth.branchId]);

        // Bilangan batch yang sudah diperiksa QC (SQL Server). Jika gagal, senarai tetap dipaparkan.
        const checked = new Map();
        let qcLoaded = false;
        try {
            const q = await auth.pool.request().query(`
                SELECT TransferID, COUNT(DISTINCT BatchID) AS Checked
                FROM dbo.Quality_Check
                WHERE BatchID IS NOT NULL
                GROUP BY TransferID
            `);
            q.recordset.forEach(r => checked.set(Number(r.TransferID), Number(r.Checked)));
            qcLoaded = true;
        } catch (err) {
            console.error('Hub_Transfers QC count failed (list still loads):', err.message);
        }

        // Status paparan: Sent (belum ada QC) -> In Progress (sebahagian batch sudah QC) -> Completed (semua batch sudah QC)
        const rows = result.rows.map(r => {
            const total = Number(r.total_batches) || 0;
            const done = checked.get(Number(r.transfer_id)) || 0;
            let status = r.transferstatus || 'Sent';
            if (qcLoaded && total > 0) {
                status = done === 0 ? 'Sent' : (done >= total ? 'Completed' : 'In Progress');
            }
            return { ...r, recorded_status: r.transferstatus, transferstatus: status, checked_batches: done };
        });
        res.json({ success: true, data: rows });
    } catch (err) {
        console.error('Hub_Transfers list error:', err.message);
        res.status(500).json({ success: false, message: 'Failed to retrieve transfers.' });
    }
});

// ===================================
// GET /:id/tracking : butiran satu pemindahan + keputusan QC setiap batch
// (bentuk data sama seperti API cawangan supaya logik halaman sama)
// ===================================
router.get('/:id/tracking', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const transferID = Number(req.params.id);
        if (!validID(transferID) || transferID > 2147483647) {
            return res.status(400).json({ success: false, message: 'Invalid Transfer ID.' });
        }
        const auth = await requireHubStaff(req, res);
        if (!auth) return;

        const t = await coffeePool.query(`
            SELECT t.transfer_id, t.sentdatetime, t.transferstatus, t.branchid, t.staffid, br.branchname
            FROM public.branch_transfer t
            JOIN public.branch br ON t.branchid = br.branchid
            WHERE t.transfer_id = $1 AND t.branchid = $2
        `, [transferID, auth.branchId]);
        if (t.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Transfer not found for your hub.' });
        }
        const transfer = t.rows[0];

        const b = await coffeePool.query(`
            SELECT batchid, transferid, itemname, itemtype, quantitysent, quantityreceived,
                   unit, preparationdatetime, expirydatetime
            FROM public.batch WHERE transferid = $1 ORDER BY batchid ASC
        `, [transferID]);

        const qc = await auth.pool.request().input('TransferID', sql.Int, transferID).query(`
            SELECT QualityID, TransferID, BatchID, QuantityReceived, QuantityPassed,
                   QuantityRejected, QualityStatus, CheckDateTime
            FROM dbo.Quality_Check
            WHERE TransferID = @TransferID AND BatchID IS NOT NULL
            ORDER BY CheckDateTime DESC, QualityID DESC
        `);
        const qMap = new Map();
        for (const r of qc.recordset) {
            const id = Number(r.BatchID);
            if (!qMap.has(id)) qMap.set(id, r);
        }

        const batches = b.rows.map(batch => {
            const q = qMap.get(Number(batch.batchid));
            let reconciled = false;
            if (q) {
                const v = [q.QuantityReceived, q.QuantityPassed, q.QuantityRejected];
                if (v.every(x => x !== null && x !== undefined && x !== '' && Number.isFinite(Number(x)) && Number(x) >= 0)) {
                    reconciled = Math.abs(Number(v[0]) - Number(v[1]) - Number(v[2])) < 0.000001;
                }
            }
            return {
                ...batch,
                qualityID: q?.QualityID ?? null,
                qualityStatus: q?.QualityStatus ?? null,
                qualityReceived: q?.QuantityReceived ?? null,
                quantityPassed: q?.QuantityPassed ?? null,
                quantityRejected: q?.QuantityRejected ?? null,
                checkDateTime: q?.CheckDateTime ?? null,
                inspectionRecorded: Boolean(q),
                quantitiesReconciled: reconciled
            };
        });

        const totalBatches = batches.length;
        const receivedBatches = batches.filter(x => x.quantityreceived !== null && x.quantityreceived !== undefined).length;
        const checkedBatches = batches.filter(x => x.inspectionRecorded).length;
        const reconciledBatches = batches.filter(x => x.quantitiesReconciled).length;

        res.json({
            success: true,
            data: {
                transfer, totalBatches, receivedBatches, checkedBatches, reconciledBatches,
                inspectionProgress: totalBatches ? Math.round((checkedBatches / totalBatches) * 100) : 0,
                allInspectionsRecorded: totalBatches > 0 && checkedBatches === totalBatches,
                batches
            }
        });
    } catch (err) {
        console.error('Hub_Transfers tracking error:', err.message);
        res.status(500).json({ success: false, message: 'Failed to retrieve transfer tracking.' });
    }
});

module.exports = router;
