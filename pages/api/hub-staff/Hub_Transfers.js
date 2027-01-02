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
            SELECT *
            FROM dbo.Quality_Check
            WHERE TransferID = @TransferID AND BatchID IS NOT NULL
            ORDER BY CheckDateTime DESC, QualityID DESC
        `);
        // Lajur ditolak kini bernama QuantityWastage (dahulu QuantityRejected): terima kedua-duanya
        for (const r of qc.recordset) {
            if (r.QuantityRejected === undefined) r.QuantityRejected = r.QuantityWastage;
        }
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

// ===================================
// IMPACT TREE v3.4: mata hub berdasarkan KG makanan/kopi yang LULUS QC
//  - Makanan (pcs): kg = bilangan lulus x WeightPerPieceKg daripada dbo.Food_Menu (ditetapkan Admin)
//  - Kopi (kg): kg = kuantiti lulus
//  - Mata = kg x pointsPerKg. Setiap treeTarget mata = 1 pokok (kemudian reset).
//  - Forest = senarai pokok siap; lencana dan sasaran bulanan dikira daripada data QC yang sama.
// UBAH TETAPAN DI SINI (tiada .env diperlukan):
// ===================================
const IMPACT_SETTINGS = {
    pointsPerKg: 10,          // mata bagi setiap 1 kg lulus QC
    treeTarget: 1000,         // mata untuk melengkapkan 1 pokok (1000 mata = 100 kg)
    monthlyTargetKg: 100,     // sasaran kg lulus QC sebulan (selaras: 1 pokok sebulan)
    clubKg: 250,              // sasaran lencana "250 kg Club"
    club2Kg: 500,             // sasaran lencana "500 kg Club"
    coffeeHeroKg: 100,        // lencana Coffee Hero: kg kopi lulus
    sweetSaverPcs: 100,       // lencana Sweet Saver: pcs makanan lulus
    tonneKg: 1000,            // lencana 1 Tonne Club: jumlah kg lulus QC (susah)
    legendTrees: 25,          // lencana Forest Legend: bilangan pokok siap (susah)
    flawlessRun: 20,          // lencana Flawless 20: transfer berturut-turut tanpa penolakan (susah)
    heroMonths: 6,            // lencana Half-Year Hero: bulan berturut-turut capai sasaran (susah)
    defaultKgPerPiece: 0.1    // anggaran berat 1 pcs jika Food_Menu tiada berat
};

function impactNum(v, fallback) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : fallback; }
function impactCategory(t) {
    const v = norm(t);
    if (v === 'surplus food' || v === 'food') return 'food';
    if (v === 'coffee waste' || v === 'coffee') return 'coffee';
    return 'other';
}
const round2 = x => Math.round(x * 100) / 100;

// Tarikh mengikut waktu Malaysia (selaras dengan paparan lain)
function klParts(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    const p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(d).forEach(x => { if (x.type !== 'literal') p[x.type] = x.value; });
    return { y: Number(p.year), m: Number(p.month), d: Number(p.day) };
}

// Kira keseluruhan Impact Tree (fungsi tulen, mudah diuji)
function buildImpact(batches, qcMap, weightMap, cfg, now) {
    const events = [];                 // item lulus QC yang memberi mata
    const transfers = new Map();       // transferid -> { rejected, last, checked, allPassed }
    const batchTotals = new Map();     // transferid -> jumlah batch
    for (const b of batches) batchTotals.set(Number(b.transferid), (batchTotals.get(Number(b.transferid)) || 0) + 1);
    let rejectedUnits = 0, estimatedBatches = 0;
    let passedFoodPcs = 0, passedFoodKg = 0, passedCoffeeKg = 0;

    for (const batch of batches) {
        const qc = qcMap.get(Number(batch.batchid));
        if (!qc) continue;                                   // belum diperiksa QC: tiada mata
        const rejRaw = qc.QuantityWastage !== undefined ? qc.QuantityWastage : qc.QuantityRejected;
        const rej = rejRaw !== undefined && rejRaw !== null
            ? Number(rejRaw) || 0
            : Math.max(0, (Number(qc.QuantityReceived) || 0) - (Number(qc.QuantityPassed) || 0));
        rejectedUnits += rej;
        const when = new Date(qc.CheckDateTime);
        const tid = Number(batch.transferid);
        const tr = transfers.get(tid) || { rejected: 0, last: 0, checked: 0, allPassed: true };
        tr.rejected += rej;
        tr.checked += 1;
        if (!(Number(qc.QuantityPassed) > 0)) tr.allPassed = false;
        if (!Number.isNaN(when.getTime()) && when.getTime() > tr.last) tr.last = when.getTime();
        transfers.set(tid, tr);

        const cat = impactCategory(batch.itemtype);
        const p = Number(qc.QuantityPassed);
        if (!Number.isFinite(p) || p <= 0 || cat === 'other') continue;   // semua ditolak / jenis tidak dikenali

        let kg, estimated = false;
        const unit = norm(batch.unit) || (cat === 'coffee' ? 'kg' : 'pcs');
        if (cat === 'coffee' || unit === 'kg') {
            kg = p;
            if (cat === 'coffee') passedCoffeeKg += kg;
        } else {
            let w = weightMap.get(norm(batch.itemname));
            if (!(w > 0)) { w = cfg.defaultKgPerPiece; estimated = true; estimatedBatches++; }
            kg = p * w;
            passedFoodPcs += p;
            passedFoodKg += kg;
        }
        events.push({
            batchid: Number(batch.batchid), transferid: tid, itemname: batch.itemname,
            category: cat, unit, passed: p, kg, points: kg * cfg.pointsPerKg, estimated,
            checked: Number.isNaN(when.getTime()) ? null : when
        });
    }

    // ---- Jumlah mata, pokok, forest ----
    events.sort((a, b) => (a.checked ? a.checked.getTime() : 0) - (b.checked ? b.checked.getTime() : 0));
    let cumulative = 0, nextTree = 1;
    const forest = [];
    for (const e of events) {
        cumulative += e.points;
        while (cumulative + 1e-9 >= nextTree * cfg.treeTarget) {
            forest.push({ number: nextTree, completedAt: e.checked, points: cfg.treeTarget, kg: round2(cfg.treeTarget / cfg.pointsPerKg) });
            nextTree++;
        }
    }
    const totalKg = events.reduce((s, e) => s + e.kg, 0);
    const totalPoints = Math.floor(totalKg * cfg.pointsPerKg + 1e-9);
    const treesCompleted = Math.floor(totalPoints / cfg.treeTarget);
    const pointsInTree = totalPoints % cfg.treeTarget;

    // ---- Sasaran bulanan (waktu Malaysia) ----
    const nowP = klParts(now);
    let monthKg = 0;
    for (const e of events) {
        const p = e.checked && klParts(e.checked);
        if (p && p.y === nowP.y && p.m === nowP.m) monthKg += e.kg;
    }
    const daysInMonth = new Date(nowP.y, nowP.m, 0).getDate();
    const monthly = {
        targetKg: cfg.monthlyTargetKg, kg: round2(monthKg),
        percent: Math.min(100, Math.round(monthKg / cfg.monthlyTargetKg * 100)),
        reached: monthKg >= cfg.monthlyTargetKg,
        daysLeft: Math.max(0, daysInMonth - nowP.d),
        month: nowP.y + '-' + String(nowP.m).padStart(2, '0')
    };

    // ---- Clean Run: transfer berturutan tanpa sebarang penolakan ----
    const ordered = [...transfers.values()].sort((a, b) => a.last - b.last);
    let run = 0, bestRun = 0;
    for (const t of ordered) { run = t.rejected === 0 ? run + 1 : 0; bestRun = Math.max(bestRun, run); }

    // ---- Statistik tambahan untuk lencana ----
    const fullyChecked = [...transfers.entries()].filter(([tid, t]) => t.checked >= (batchTotals.get(tid) || 0) && t.checked > 0);
    const perfectTransfers = fullyChecked.filter(([, t]) => t.rejected === 0 && t.allPassed).length;

    // Bulan berturut-turut yang mencapai sasaran bulanan
    const monthKgMap = new Map();
    for (const e of events) {
        const p = e.checked && klParts(e.checked);
        if (p) { const k = p.y * 12 + (p.m - 1); monthKgMap.set(k, (monthKgMap.get(k) || 0) + e.kg); }
    }
    const hitMonths = [...monthKgMap.entries()].filter(([, kg]) => kg >= cfg.monthlyTargetKg).map(([k]) => k).sort((x, y) => x - y);
    let streak = 0, bestStreak = 0, prev = null;
    for (const k of hitMonths) { streak = (prev !== null && k === prev + 1) ? streak + 1 : 1; bestStreak = Math.max(bestStreak, streak); prev = k; }

    // ---- Lencana ----
    const badge = (key, icon, name, desc, value, max, extra) =>
        Object.assign({ key, icon, name, desc, value: round2(Math.min(value, max)), max, earned: value >= max }, extra || {});
    const badges = [
        badge('first_seed', '\uD83C\uDF31', 'First Seed', 'Get your first item through QC', events.length > 0 ? 1 : 0, 1),
        badge('first_tree', '\uD83C\uDF33', 'First Tree', 'Complete 1 tree', treesCompleted, 1),
        badge('tree_trio', '\uD83E\uDD48', 'Tree Trio', 'Complete 3 trees', treesCompleted, 3),
        badge('forest_keeper', '\uD83C\uDF32', 'Forest Keeper', 'Complete 5 trees', treesCompleted, 5),
        badge('grove_master', '\uD83C\uDF34', 'Grove Master', 'Complete 10 trees', treesCompleted, 10),
        badge('club_kg', '\u2696\uFE0F', cfg.clubKg + ' kg Club', cfg.clubKg + ' kg passed QC', totalKg, cfg.clubKg, { unit: 'kg' }),
        badge('club_kg2', '\uD83C\uDFCB\uFE0F', cfg.club2Kg + ' kg Club', cfg.club2Kg + ' kg passed QC', totalKg, cfg.club2Kg, { unit: 'kg' }),
        badge('coffee_hero', '\u2615', 'Coffee Hero', cfg.coffeeHeroKg + ' kg of coffee passed QC', passedCoffeeKg, cfg.coffeeHeroKg, { unit: 'kg' }),
        badge('sweet_saver', '\uD83C\uDF70', 'Sweet Saver', cfg.sweetSaverPcs + ' pcs of food passed QC', passedFoodPcs, cfg.sweetSaverPcs, { unit: 'pcs' }),
        badge('perfect_transfer', '\uD83D\uDCAF', 'Perfect Transfer', '1 transfer with every item passed, none rejected', perfectTransfers, 1),
        badge('ten_transfers', '\uD83D\uDCE6', '10 Transfers', '10 transfers fully checked by QC', fullyChecked.length, 10),
        badge('clean_run', '\u2705', 'Clean Run', '7 transfers in a row with no rejection', bestRun, 7),
        badge('monthly_goal', '\uD83C\uDFC6', 'Monthly Goal', 'Reach this month\'s kg target', monthKg, cfg.monthlyTargetKg, { unit: 'kg', monthly: true }),
        badge('goal_streak', '\uD83D\uDCC5', 'Goal Streak', 'Reach the monthly target 2 months in a row', bestStreak, 2),
        badge('forest_legend', '\uD83C\uDFDE\uFE0F', 'Forest Legend', 'Complete ' + cfg.legendTrees + ' trees', treesCompleted, cfg.legendTrees),
        badge('tonne_club', '\uD83C\uDF0D', cfg.tonneKg + ' kg Club', cfg.tonneKg + ' kg passed QC (1 tonne)', totalKg, cfg.tonneKg, { unit: 'kg' }),
        badge('flawless_run', '\uD83D\uDC8E', 'Flawless ' + cfg.flawlessRun, cfg.flawlessRun + ' transfers in a row with no rejection', bestRun, cfg.flawlessRun),
        badge('half_year_hero', '\uD83D\uDC51', 'Half-Year Hero', 'Reach the monthly target ' + cfg.heroMonths + ' months in a row', bestStreak, cfg.heroMonths)
    ];

    events.sort((a, b) => (b.checked ? b.checked.getTime() : 0) - (a.checked ? a.checked.getTime() : 0));
    return {
        totalPoints, treeTarget: cfg.treeTarget, treesCompleted, pointsInTree,
        totalKg: round2(totalKg),
        passedFoodPcs: round2(passedFoodPcs), passedFoodKg: round2(passedFoodKg), passedCoffeeKg: round2(passedCoffeeKg),
        rejectedUnits: round2(rejectedUnits), estimatedBatches,
        rates: { pointsPerKg: cfg.pointsPerKg },
        monthly, forest, badges,
        recent: events.slice(0, 5).map(e => ({
            batchid: e.batchid, transferid: e.transferid, itemname: e.itemname, category: e.category, unit: e.unit,
            passed: e.passed, kg: round2(e.kg), points: round2(e.points), estimated: e.estimated, checked: e.checked
        }))
    };
}

router.get('/impact', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const auth = await requireHubStaff(req, res);
        if (!auth) return;

        const cfg = IMPACT_SETTINGS;

        const b = await coffeePool.query(`
            SELECT b.batchid, b.transferid, b.itemname, b.itemtype, b.unit
            FROM public.batch b
            JOIN public.branch_transfer t ON t.transfer_id = b.transferid
            WHERE t.branchid = $1
        `, [auth.branchId]);

        // Keputusan QC terkini bagi setiap batch
        const q = await auth.pool.request().query(`
            SELECT * FROM (
                SELECT *,
                       ROW_NUMBER() OVER (PARTITION BY BatchID ORDER BY CheckDateTime DESC, QualityID DESC) AS rn
                FROM dbo.Quality_Check
                WHERE BatchID IS NOT NULL
            ) x WHERE rn = 1
        `);
        const qcMap = new Map(q.recordset.map(r => [Number(r.BatchID), r]));

        // Berat setiap pcs yang ditetapkan Admin dalam Food Directory (baca sahaja)
        const weightMap = new Map();
        try {
            const m = await auth.pool.request().query(`
                SELECT FoodName, WeightPerPieceKg FROM dbo.Food_Menu WHERE WeightPerPieceKg IS NOT NULL
            `);
            m.recordset.forEach(r => weightMap.set(norm(r.FoodName), Number(r.WeightPerPieceKg)));
        } catch (err) {
            console.error('Hub_Transfers impact: Food_Menu tidak dapat dibaca, guna berat anggaran:', err.message);
        }

        res.json({ success: true, data: buildImpact(b.rows, qcMap, weightMap, cfg, new Date()) });
    } catch (err) {
        console.error('Hub_Transfers impact error:', err.message);
        res.status(500).json({ success: false, message: 'Failed to calculate impact tree.' });
    }
});

module.exports = router;
