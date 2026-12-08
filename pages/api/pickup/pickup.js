const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const oracledb = require('oracledb');
const router = express.Router();
const { getPool, execute } = require('../../../oracleDB');

const VALID_TYPES = ['Coffee Waste', 'Surplus Food'];
const FMT = `'YYYY-MM-DD"T"HH24:MI:SS'`;

// Server modul 5 (Tracking), contoh: http://10.95.40.43:3000
const TRACKING_URL = process.env.TRACKING_API_URL || '';

// kg CO2e per kg. NILAI ANGGARAN: sahkan dengan pemilik modul 5 dan tukar dalam .env
const CARBON_FACTOR = {
    'Coffee Waste': Number(process.env.CARBON_FACTOR_COFFEE ?? 0.3),
    'Surplus Food': Number(process.env.CARBON_FACTOR_FOOD ?? 2.5)
};

// Oracle pulangkan nama column HURUF BESAR, tukar ke huruf kecil untuk frontend
const lower = row =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));

const PICKUP_COLUMNS = `
    p.pickup_id, p.claim_id, p.receiver_id, p.receiver_name, p.item_name,
    p.waste_type, p.claimed_quantity, p.unit, p.verification_code, p.pickup_status,
    p.collector_name, p.remarks,
    TO_CHAR(p.scheduled_pickup_time, ${FMT}) AS scheduled_pickup_time,
    TO_CHAR(p.actual_pickup_time, ${FMT}) AS actual_pickup_time,
    s.branch_name`;

const staffNumber = value => (Number.isFinite(Number(value)) ? Number(value) : null);


// =====================================================
// Hantar hasil pickup ke modul 5 (Tracking)
// =====================================================
async function sendToTracking({ pickupId, wasteType, quantity, diverted }) {
    if (!TRACKING_URL) {
        return { sent: false, message: 'TRACKING_API_URL is not set in .env.' };
    }
    try {
        const response = await fetch(`${TRACKING_URL}/api/module5/tracking/confirm-pickup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(8000),
            body: JSON.stringify({
                pickup_id: String(pickupId),            // Tracking mahu string
                type: wasteType,                         // 'Coffee Waste' | 'Surplus Food'
                actual_quantity: quantity,
                diversion_status: diverted ? 'Diverted' : 'Not Diverted',
                estimated_carbon_savings: diverted
                    ? Math.round(quantity * CARBON_FACTOR[wasteType] * 1000) / 1000
                    : 0
            })
        });
        const json = await response.json().catch(() => ({}));
        if (response.ok || response.status === 409) {
            return { sent: true, message: json.message || 'Recorded in tracking.' };
        }
        return { sent: false, message: json.message || `Tracking responded with ${response.status}.` };
    } catch (error) {
        console.error('Tracking call failed:', error.message);
        return { sent: false, message: 'Tracking server could not be reached.' };
    }
}


// =====================================================
// GET /health : ujian sambungan Oracle
// =====================================================
router.get('/health', async (req, res) => {
    try {
        const result = await execute(`SELECT USER AS DB_USER, SYSTIMESTAMP AS NOW FROM dual`);
        res.json({ success: true, message: 'Pickup Oracle connected successfully!', data: result.rows[0] });
    } catch (error) {
        console.error('Oracle connection error:', error);
        res.status(500).json({ success: false, message: 'Oracle connection failed', detail: error.message });
    }
});


// =====================================================
// GET /slots : slot akan datang beserta baki tempat
// =====================================================
router.get('/slots', async (req, res) => {
    try {
        const result = await execute(
            `SELECT slot_id, branch_name,
                    TO_CHAR(slot_start, ${FMT}) AS slot_start,
                    TO_CHAR(slot_end,   ${FMT}) AS slot_end,
                    max_capacity, current_bookings,
                    (max_capacity - current_bookings) AS seats_left
             FROM pickup_slot
             WHERE slot_start > SYSTIMESTAMP
             ORDER BY slot_start`
        );
        res.json({ success: true, data: result.rows.map(lower) });
    } catch (error) {
        console.error('Slots error:', error);
        res.status(500).json({ success: false, message: 'Unable to retrieve slots.' });
    }
});


// =====================================================
// POST /slots : admin buka slot baharu
// =====================================================
router.post('/slots', async (req, res) => {
    try {
        const { branch_name, slot_start, slot_end, max_capacity } = req.body || {};
        const shape = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
        const capacity = Number(max_capacity);

        if (!branch_name?.trim() || !shape.test(slot_start || '') || !shape.test(slot_end || '')) {
            return res.status(400).json({ success: false, message: 'Please provide a branch, start time and end time.' });
        }
        if (!Number.isInteger(capacity) || capacity < 1 || capacity > 50) {
            return res.status(400).json({ success: false, message: 'Capacity must be a whole number from 1 to 50.' });
        }

        await execute(
            `INSERT INTO pickup_slot (branch_name, slot_start, slot_end, max_capacity)
             VALUES (:branch, TO_TIMESTAMP(:s, 'YYYY-MM-DD"T"HH24:MI'),
                     TO_TIMESTAMP(:e, 'YYYY-MM-DD"T"HH24:MI'), :cap)`,
            { branch: branch_name.trim(), s: slot_start, e: slot_end, cap: capacity }
        );
        res.status(201).json({ success: true, message: 'Pickup slot created.' });
    } catch (error) {
        if (error.errorNum === 2290) { // CHECK slot_end > slot_start
            return res.status(400).json({ success: false, message: 'The end time must be after the start time.' });
        }
        console.error('Create slot error:', error);
        res.status(500).json({ success: false, message: 'Unable to create slot.' });
    }
});


// =====================================================
// POST /book : tempah slot dan cipta pickup (satu transaksi)
// =====================================================
router.post('/book', async (req, res) => {
    const {
        claim_id, receiver_id, receiver_name,
        item_name, waste_type, claimed_quantity, unit, slot_id
    } = req.body;

    if (!claim_id || !receiver_id || !receiver_name?.trim() ||
        !item_name?.trim() || !slot_id || claimed_quantity === undefined) {
        return res.status(400).json({ success: false, message: 'Please provide all required booking information.' });
    }
    if (!VALID_TYPES.includes(waste_type)) {
        return res.status(400).json({ success: false, message: 'Invalid waste type.' });
    }
    const qty = Number(claimed_quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ success: false, message: 'Quantity must be a positive number.' });
    }

    const pool = await getPool();
    const conn = await pool.getConnection();

    try {
        const reserve = await conn.execute(
            `UPDATE pickup_slot
             SET current_bookings = current_bookings + 1
             WHERE slot_id = :slot_id
               AND current_bookings < max_capacity
               AND slot_start > SYSTIMESTAMP`,
            { slot_id: Number(slot_id) },
            { autoCommit: false }
        );

        if (reserve.rowsAffected === 0) {
            await conn.rollback();
            return res.status(409).json({ success: false, message: 'This slot is full or no longer available.' });
        }

        const code = crypto.randomBytes(3).toString('hex').toUpperCase();

        const insert = await conn.execute(
            `INSERT INTO pickup_record
                (claim_id, receiver_id, receiver_name, item_name, waste_type,
                 claimed_quantity, unit, slot_id, verification_code, scheduled_pickup_time)
             VALUES
                (:claim_id, :receiver_id, :receiver_name, :item_name, :waste_type,
                 :qty, :unit, :slot_id, :code,
                 (SELECT slot_start FROM pickup_slot WHERE slot_id = :slot_id))
             RETURNING pickup_id INTO :pid`,
            {
                claim_id: Number(claim_id),
                receiver_id: Number(receiver_id),
                receiver_name: receiver_name.trim(),
                item_name: item_name.trim(),
                waste_type,
                qty,
                unit: unit || null,
                slot_id: Number(slot_id),
                code,
                pid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
            },
            { autoCommit: false }
        );

        await conn.commit();

        return res.status(201).json({
            success: true,
            message: 'Pickup booked successfully.',
            data: { pickup_id: insert.outBinds.pid[0], verification_code: code }
        });

    } catch (error) {
        await conn.rollback();
        console.error('Booking error:', error);
        if (error.errorNum === 1) {
            return res.status(409).json({ success: false, message: 'This claim already has a pickup booked.' });
        }
        return res.status(500).json({ success: false, message: 'Unable to book pickup.' });
    } finally {
        await conn.close();
    }
});


// =====================================================
// GET /my/:receiverId : pickup milik receiver + kod QR
// =====================================================
router.get('/my/:receiverId', async (req, res) => {
    try {
        const result = await execute(
            `SELECT ${PICKUP_COLUMNS}
             FROM pickup_record p
             LEFT JOIN pickup_slot s ON s.slot_id = p.slot_id
             WHERE p.receiver_id = :id
             ORDER BY p.scheduled_pickup_time DESC`,
            { id: Number(req.params.receiverId) }
        );

        const data = await Promise.all(result.rows.map(async row => {
            const r = lower(row);
            r.qr_image = await QRCode.toDataURL(`W2W-PK-${r.pickup_id}-${r.verification_code}`);
            return r;
        }));

        res.json({ success: true, data });
    } catch (error) {
        console.error('My pickups error:', error);
        res.status(500).json({ success: false, message: 'Unable to retrieve pickups.' });
    }
});


// =====================================================
// GET /list : semua pickup (admin)
// =====================================================
router.get('/list', async (req, res) => {
    try {
        const result = await execute(
            `SELECT ${PICKUP_COLUMNS}
             FROM pickup_record p
             LEFT JOIN pickup_slot s ON s.slot_id = p.slot_id
             ORDER BY p.scheduled_pickup_time DESC`
        );
        res.json({ success: true, data: result.rows.map(lower) });
    } catch (error) {
        console.error('List error:', error);
        res.status(500).json({ success: false, message: 'Unable to retrieve pickups.' });
    }
});


// =====================================================
// POST /verify : semak kod atau kandungan QR (tidak mengubah data)
// =====================================================
router.post('/verify', async (req, res) => {
    try {
        const raw = String(req.body?.code || '').trim().toUpperCase();
        let id = null;
        let code = null;

        const full = raw.match(/^W2W-PK-(\d+)-([0-9A-F]{6})$/);
        if (full) { id = Number(full[1]); code = full[2]; }
        else if (/^[0-9A-F]{6}$/.test(raw)) { code = raw; }
        else {
            return res.status(400).json({ success: false, message: 'That is not a valid pickup code.' });
        }

        const result = await execute(
            `SELECT ${PICKUP_COLUMNS}
             FROM pickup_record p
             LEFT JOIN pickup_slot s ON s.slot_id = p.slot_id
             WHERE p.verification_code = :code
               AND (:id IS NULL OR p.pickup_id = :id)`,
            { code, id }
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'No pickup matches this code.' });
        }
        res.json({ success: true, data: lower(result.rows[0]) });
    } catch (error) {
        console.error('Verify error:', error);
        res.status(500).json({ success: false, message: 'Unable to verify the code.' });
    }
});


// =====================================================
// PATCH /complete/:id : tandakan selesai + hantar ke Tracking
// =====================================================
router.patch('/complete/:id', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { weight_kg, collector_name, remarks, staff_id } = req.body || {};
        const weight = Number(weight_kg);

        if (!Number.isFinite(weight) || weight <= 0) {
            return res.status(400).json({ success: false, message: 'Enter the weight collected in kg.' });
        }

        const update = await execute(
            `UPDATE pickup_record
             SET pickup_status = 'COMPLETED',
                 actual_pickup_time = SYSTIMESTAMP,
                 collector_name = :collector,
                 remarks = :remarks,
                 verified_by_staff_id = :staff
             WHERE pickup_id = :id AND pickup_status = 'SCHEDULED'`,
            {
                collector: collector_name?.trim() || null,
                remarks: remarks?.trim() || null,
                staff: staffNumber(staff_id),
                id
            }
        );

        if (update.rowsAffected === 0) {
            return res.status(409).json({ success: false, message: 'This pickup is not waiting for collection.' });
        }

        const found = await execute(`SELECT waste_type FROM pickup_record WHERE pickup_id = :id`, { id });
        const tracking = await sendToTracking({
            pickupId: id,
            wasteType: found.rows[0].WASTE_TYPE,
            quantity: weight,
            diverted: true
        });

        res.json({ success: true, message: 'Pickup completed.', tracking });
    } catch (error) {
        console.error('Complete error:', error);
        res.status(500).json({ success: false, message: 'Unable to complete the pickup.' });
    }
});


// =====================================================
// PATCH /cancel/:id : CANCELLED atau MISSED + bebaskan slot
// =====================================================
router.patch('/cancel/:id', async (req, res) => {
    const id = Number(req.params.id);
    const { status, reason } = req.body || {};

    if (!['CANCELLED', 'MISSED'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Status must be CANCELLED or MISSED.' });
    }

    const pool = await getPool();
    const conn = await pool.getConnection();

    try {
        const update = await conn.execute(
            `UPDATE pickup_record
             SET pickup_status = :status,
                 remarks = :reason
             WHERE pickup_id = :id AND pickup_status = 'SCHEDULED'
             RETURNING slot_id, waste_type INTO :sid, :wt`,
            {
                status,
                reason: reason?.trim() || null,
                id,
                sid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
                wt: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 30 }
            },
            { autoCommit: false }
        );

        if (update.rowsAffected === 0) {
            await conn.rollback();
            return res.status(409).json({ success: false, message: 'This pickup is not waiting for collection.' });
        }

        const slotId = update.outBinds.sid[0];
        const wasteType = update.outBinds.wt[0];

        if (slotId) {
            await conn.execute(
                `UPDATE pickup_slot SET current_bookings = GREATEST(current_bookings - 1, 0)
                 WHERE slot_id = :sid`,
                { sid: slotId },
                { autoCommit: false }
            );
        }
        await conn.commit();

        // MISSED dikira "Not Diverted" dalam laporan modul 5
        let tracking = null;
        if (status === 'MISSED') {
            tracking = await sendToTracking({ pickupId: id, wasteType, quantity: 0, diverted: false });
        }

        res.json({ success: true, message: `Pickup marked as ${status}.`, tracking });
    } catch (error) {
        await conn.rollback();
        console.error('Cancel error:', error);
        res.status(500).json({ success: false, message: 'Unable to update the pickup.' });
    } finally {
        await conn.close();
    }
});

module.exports = router;