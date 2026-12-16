const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const oracledb = require('oracledb');
const router = express.Router();
const { getPool, execute } = require('../../../oracleDB');
const maria = require('../../../mariaDB'); // database claim milik modul receiver

const FMT = `'YYYY-MM-DD"T"HH24:MI:SS'`;

// Server modul 5 (Tracking), contoh: http://10.95.40.43:3000
const TRACKING_URL = process.env.TRACKING_API_URL || '';

// kg CO2e per kg. NILAI ANGGARAN: sahkan dengan pemilik modul 5 dan tukar dalam .env
// Had berat munasabah (kg). Tracking menyimpan NUMERIC(10,2), jadi nilai besar akan ditolak.
const MAX_WEIGHT_KG = 10000;

const CARBON_FACTOR = {
    'Coffee Waste': Number(process.env.CARBON_FACTOR_COFFEE ?? 0.3),
    'Surplus Food': Number(process.env.CARBON_FACTOR_FOOD ?? 2.5)
};

// Mod demo (PICKUP_DEMO_MODE=true dalam .env): benarkan butang "Demo Receiver"
// tanpa sesi pelayan dan tanpa MariaDB. MATIKAN untuk penggunaan sebenar.
const DEMO_MODE = process.env.PICKUP_DEMO_MODE === 'true';
if (DEMO_MODE) console.log('Pickup demo mode is ON: demo receivers are accepted.');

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
// Receiver dikenal pasti melalui sesi pelayan (sama seperti claims.js)
// =====================================================
function receiverOnly(req, res, next) {
    const user = req.session && req.session.user;
    const id = Number(user && user.receiverID);
    if (user && user.role === 'receiver' && Number.isInteger(id) && id > 0) {
        req.receiverId = id;
        return next();
    }

    // Mod demo: receiver demo dikenal pasti melalui header, tanpa sesi pelayan
    const demoId = Number(req.get('x-demo-receiver'));
    if (DEMO_MODE && Number.isInteger(demoId) && demoId > 0) {
        req.receiverId = demoId;
        req.demo = true;
        return next();
    }

    return res.status(401).json({ success: false, message: 'Please login as a receiver.' });
}

// Baca claim milik receiver daripada MariaDB (modul receiver)
async function readClaim(claimId, receiverId) {

    const [rows] = await maria.query(
        `SELECT
            c.ClaimID,
            c.FoodID,
            c.WasteType,
            c.ClaimedQuantity,
 c.ClaimStatus,
c.CancellationProcessing,
c.ClaimDeadline,
            CASE
                WHEN c.ClaimDeadline > NOW()
                THEN 1
                ELSE 0
            END AS DeadlineValid,
            f.FoodName,
            r.ReceiverName

         FROM Claim c

         JOIN Receiver r
            ON r.ReceiverID = c.ReceiverID

         LEFT JOIN Surplus_Food_Listing f
            ON c.FoodID = f.FoodID

         WHERE c.ClaimID = ?
         AND c.ReceiverID = ?`,

        [claimId, receiverId]
    );

    return rows[0];
}

// Claim demo: butiran datang daripada pelayar (hanya apabila mod demo hidup)
function demoClaim(body, claimId) {
    const b = body || {};
    const quantity = Number(b.claimed_quantity);
    const name = String(b.item_name || '').trim();
    if (!['Surplus_Food', 'Coffee_Waste'].includes(b.waste_type) || !name ||
        !Number.isFinite(quantity) || quantity <= 0) {
        const error = new Error('The demo claim details are incomplete.');
        error.status = 400;
        throw error;
    }
    return {
        ClaimID: claimId, FoodID: null, WasteType: b.waste_type, ClaimedQuantity: quantity,
        ClaimStatus: 'Reserved', FoodName: name.slice(0, 100),
        ReceiverName: String(b.receiver_name || 'Demo Receiver').trim().slice(0, 100)
    };
}

// ======================================
// SHARED CLAIM PROCESSING LOCK
// ======================================

async function lockClaimForPickup(claimId) {

    const [result] = await maria.query(`

        UPDATE Claim

        SET CancellationProcessing = 1

        WHERE ClaimID = ?
        AND ClaimStatus = 'Reserved'
        AND CancellationProcessing = 0

    `, [claimId]);

    return result.affectedRows === 1;

}

async function unlockClaimForPickup(claimId) {

    await maria.query(`

        UPDATE Claim

        SET CancellationProcessing = 0

        WHERE ClaimID = ?
        AND ClaimStatus = 'Reserved'

    `, [claimId]);

}
// Tandakan claim Completed dalam MariaDB (tidak menggagalkan pickup jika MariaDB tiada)
async function markClaimCompleted(claimId) {

    const [result] = await maria.query(`

        UPDATE Claim

        SET ClaimStatus = 'Completed',
            CancellationProcessing = 0,
            StatusUpdatedAt = NOW()

        WHERE ClaimID = ?
        AND ClaimStatus = 'Reserved'
        AND CancellationProcessing = 1

    `, [claimId]);

    return result.affectedRows === 1;

}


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
                pickup_id: String(pickupId),
                type: wasteType,
                actual_quantity: quantity,
                diversion_status: diverted ? 'Diverted' : 'Not Diverted',
                estimated_carbon_savings: diverted
                    ? Math.round(quantity * CARBON_FACTOR[wasteType] * 100) / 100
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
// Batalkan pickup yang SCHEDULED dan bebaskan tempat dalam slot.
// Digunakan oleh admin, receiver, dan (jika dipanggil) modul claim.
// =====================================================
async function cancelPickup({ pickupId = null, claimId = null, receiverId = null }, status, reason) {
    if (pickupId === null && claimId === null) {
        throw new Error('A pickup or claim is required.');
    }

    const pool = await getPool();
    const conn = await pool.getConnection();
    try {
        const update = await conn.execute(
            `UPDATE pickup_record
             SET pickup_status = :status, remarks = :reason
             WHERE pickup_status = 'SCHEDULED'
               AND (:pid IS NULL OR pickup_id = :pid)
               AND (:cid IS NULL OR claim_id = :cid)
               AND (:rid IS NULL OR receiver_id = :rid)
             RETURNING pickup_id, slot_id, waste_type INTO :opid, :sid, :wt`,
            {
                status,
                reason: reason || null,
                pid: pickupId,
                cid: claimId,
                rid: receiverId,
                opid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
                sid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
                wt: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 30 }
            },
            { autoCommit: false }
        );

        if (update.rowsAffected === 0) {
            await conn.rollback();
            return { changed: false };
        }

        for (const slotId of update.outBinds.sid) {
            if (slotId) {
                await conn.execute(
                    `UPDATE pickup_slot
                     SET current_bookings = GREATEST(current_bookings - 1, 0)
                     WHERE slot_id = :sid`,
                    { sid: slotId },
                    { autoCommit: false }
                );
            }
        }
        await conn.commit();

        return { changed: true, pickupId: update.outBinds.opid[0], wasteType: update.outBinds.wt[0] };
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        await conn.close();
    }
}

// ======================================
// CHECK PICKUP STATUS FOR A CLAIM
// ======================================

router.getPickupStatusForClaim = async (claimID) => {

    const result = await execute(`

        SELECT pickup_status

        FROM pickup_record

        WHERE claim_id = :cid

    `, {
        cid: Number(claimID)
    });

    return result.rows.map(row => {

        const pickup = lower(row);

        return pickup.pickup_status;

    });

};

// Boleh dipanggil oleh claims.js apabila receiver membatalkan claim
router.cancelForClaim = (
    claimId,
    reason = 'Claim cancelled by receiver'
) =>
    cancelPickup(
        { claimId: Number(claimId) },
        'CANCELLED',
        reason
    );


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
        // ?all=1 : untuk admin, senaraikan semua slot (termasuk yang lepas) dengan status
        const all = req.query.all === '1';
        const result = await execute(
            `SELECT slot_id, branch_name,
                    TO_CHAR(slot_start, ${FMT}) AS slot_start,
                    TO_CHAR(slot_end,   ${FMT}) AS slot_end,
                    max_capacity, current_bookings,
                    (max_capacity - current_bookings) AS seats_left,
                    CASE WHEN slot_end   <= SYSTIMESTAMP THEN 'PAST'
                         WHEN slot_start <= SYSTIMESTAMP THEN 'STARTED'
                         WHEN current_bookings >= max_capacity THEN 'FULL'
                         ELSE 'OPEN' END AS slot_state
             FROM pickup_slot
             ${all ? '' : 'WHERE slot_start > SYSTIMESTAMP'}
             ORDER BY slot_start ${all ? 'DESC' : ''}`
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

        const future = await execute(
            `SELECT 1 AS ok FROM dual
             WHERE TO_TIMESTAMP(:s, 'YYYY-MM-DD"T"HH24:MI') > SYSTIMESTAMP`,
            { s: slot_start }
        );
        if (future.rows.length === 0) {
            return res.status(400).json({ success: false, message: 'The start time must be in the future.' });
        }

        await execute(
            `INSERT INTO pickup_slot (branch_name, slot_start, slot_end, max_capacity)
             VALUES (:branch, TO_TIMESTAMP(:s, 'YYYY-MM-DD"T"HH24:MI'),
                     TO_TIMESTAMP(:e, 'YYYY-MM-DD"T"HH24:MI'), :cap)`,
            { branch: branch_name.trim(), s: slot_start, e: slot_end, cap: capacity }
        );
        res.status(201).json({ success: true, message: 'Pickup slot created.' });
    } catch (error) {
        if (error.errorNum === 2290) {
            return res.status(400).json({ success: false, message: 'The end time must be after the start time.' });
        }
        console.error('Create slot error:', error);
        res.status(500).json({ success: false, message: 'Unable to create slot.' });
    }
});


// =====================================================
// DELETE /slots/:id : admin padam slot yang belum ditempah
// =====================================================
router.delete('/slots/:id', async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) {
            return res.status(400).json({ success: false, message: 'Invalid slot.' });
        }
        const result = await execute(
            `DELETE FROM pickup_slot
             WHERE slot_id = :id AND current_bookings = 0
               AND NOT EXISTS (SELECT 1 FROM pickup_record WHERE slot_id = :id)`,
            { id }
        );
        if (!result.rowsAffected) {
            return res.status(409).json({ success: false, message: 'This slot has bookings or records and cannot be deleted.' });
        }
        res.json({ success: true, message: 'Slot deleted.' });
    } catch (error) {
        console.error('Delete slot error:', error);
        res.status(500).json({ success: false, message: 'Unable to delete slot.' });
    }
});


// =====================================================
// POST /book : receiver tempah slot untuk satu claim (satu transaksi)
// Butiran claim diambil dari database claim, bukan dipercayai dari pelayar.
// =====================================================
router.post('/book', receiverOnly, async (req, res) => {
    const claimId = Number(req.body?.claim_id);
    const slotId = Number(req.body?.slot_id);

    if (!Number.isInteger(claimId) || claimId <= 0 || !Number.isInteger(slotId) || slotId <= 0) {
        return res.status(400).json({ success: false, message: 'Please choose a claim and a time slot.' });
    }

    // 1. Baca claim: daripada MariaDB, atau daripada pelayar jika mod demo
    let claim;
    try {
        claim = req.demo ? demoClaim(req.body, claimId) : await readClaim(claimId, req.receiverId);
    } catch (error) {
        if (error.status) {
            return res.status(error.status).json({ success: false, message: error.message });
        }
        console.error('Claim lookup error:', error.message);
        return res.status(502).json({ success: false, message: 'The claim service is unavailable. Try again shortly.' });
    }

    if (!claim) {
        return res.status(404).json({ success: false, message: 'Claim not found.' });
    }
    if (claim.ClaimStatus !== 'Reserved') {
        return res.status(409).json({ success: false, message: 'Only reserved claims can be scheduled for pickup.' });
    }

    // Prevent booking while cancellation is processing

if (!req.demo && Number(claim.CancellationProcessing) !== 0) {

    return res.status(409).json({
        success: false,
        message: 'This claim is currently being processed.'
    });

}

    // Validate claim deadline

if (!req.demo && Number(claim.DeadlineValid) !== 1) {

    return res.status(409).json({
        success: false,
        message: 'This claim has exceeded its pickup deadline or has no valid deadline.'
    });

}

    const isCoffee = claim.WasteType === 'Coffee_Waste';
    const wasteType = isCoffee ? 'Coffee Waste' : 'Surplus Food';
    const itemName = isCoffee ? 'Used Coffee Grounds' : (claim.FoodName || `Food #${claim.FoodID}`);
    const unit = isCoffee ? 'kg' : 'units';
    const qty = Number(claim.ClaimedQuantity);

    // 2. Tempah tempat dalam slot dan cipta pickup
    const pool = await getPool();
    const conn = await pool.getConnection();

    try {
        const reserve = await conn.execute(
            `UPDATE pickup_slot
             SET current_bookings = current_bookings + 1
             WHERE slot_id = :slot_id
               AND current_bookings < max_capacity
               AND slot_start > SYSTIMESTAMP`,
            { slot_id: slotId },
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
                claim_id: claimId,
                receiver_id: req.receiverId,
                receiver_name: claim.ReceiverName,
                item_name: itemName,
                waste_type: wasteType,
                qty,
                unit,
                slot_id: slotId,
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
        await conn.rollback().catch(() => {});
        console.error('Booking error:', error);
        if (error.errorNum === 1) {
            return res.status(409).json({ success: false, message: 'This claim already has an active pickup.' });
        }
        return res.status(500).json({ success: false, message: 'Unable to book pickup.' });
    } finally {
        await conn.close();
    }
});


// =====================================================
// GET /my : pickup milik receiver yang sedang login + kod QR
// =====================================================
router.get('/my', receiverOnly, async (req, res) => {
    try {
        const result = await execute(
            `SELECT ${PICKUP_COLUMNS}
             FROM pickup_record p
             LEFT JOIN pickup_slot s ON s.slot_id = p.slot_id
             WHERE p.receiver_id = :id
             ORDER BY p.scheduled_pickup_time DESC`,
            { id: req.receiverId }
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
// PATCH /my/:id/cancel : receiver batalkan pickup sendiri
// (claim kekal Reserved, jadi boleh ditempah semula)
// =====================================================
router.patch('/my/:id/cancel', receiverOnly, async (req, res) => {
    try {
        const result = await cancelPickup(
            { pickupId: Number(req.params.id), receiverId: req.receiverId },
            'CANCELLED',
            'Cancelled by receiver'
        );
        if (!result.changed) {
            return res.status(409).json({ success: false, message: 'This pickup can no longer be cancelled.' });
        }
        res.json({ success: true, message: 'Pickup cancelled. Your claim is still reserved, so you can book a new time.' });
    } catch (error) {
        console.error('Receiver cancel error:', error);
        res.status(500).json({ success: false, message: 'Unable to cancel the pickup.' });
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
// PATCH /complete/:id : tandakan selesai, kemas kini claim, hantar ke Tracking
// =====================================================
// ======================================
// COMPLETE PICKUP
// ======================================

router.patch('/complete/:id', async (req, res) => {

    let claimId = null;
    let claimLocked = false;
    let oracleUpdateAttempted = false;

    try {

        const id = Number(req.params.id);

        const {
            weight_kg,
            collector_name,
            remarks,
            staff_id
        } = req.body || {};

        const weight = Number(weight_kg);

        if (!Number.isSafeInteger(id) || id <= 0) {

            return res.status(400).json({
                success: false,
                message: 'Invalid pickup ID.'
            });

        }

        if (!Number.isFinite(weight) || weight <= 0) {

            return res.status(400).json({
                success: false,
                message: 'Enter the weight collected in kg.'
            });

        }

        if (weight > MAX_WEIGHT_KG) {

            return res.status(400).json({
                success: false,
                message: `Maximum weight is ${MAX_WEIGHT_KG} kg.`
            });

        }

        // 1. Find scheduled pickup

        const found = await execute(`

            SELECT claim_id, waste_type

            FROM pickup_record

            WHERE pickup_id = :id
            AND pickup_status = 'SCHEDULED'

        `, { id });

        if (found.rows.length === 0) {

            return res.status(409).json({
                success: false,
                message: 'Pickup is no longer available.'
            });

        }

        const pickup = lower(found.rows[0]);

        claimId = Number(pickup.claim_id);

        const wasteType = pickup.waste_type;

        // 2. Lock claim in MariaDB

        claimLocked = await lockClaimForPickup(claimId);

        if (!claimLocked) {

            return res.status(409).json({
                success: false,
                message: 'Claim is unavailable or another operation is in progress.'
            });

        }

        // 3. Complete pickup in Oracle

        oracleUpdateAttempted = true;

        const update = await execute(`

            UPDATE pickup_record

            SET pickup_status = 'COMPLETED',
                actual_pickup_time = SYSTIMESTAMP,
                collector_name = :collector,
                remarks = :remarks,
                verified_by_staff_id = :staff

            WHERE pickup_id = :id
            AND pickup_status = 'SCHEDULED'

        `, {

            collector: collector_name?.trim() || null,
            remarks: remarks?.trim() || null,
            staff: staffNumber(staff_id),
            id

        });

        if (update.rowsAffected === 0) {

            oracleUpdateAttempted = false;

            await unlockClaimForPickup(claimId);

            claimLocked = false;

            return res.status(409).json({
                success: false,
                message: 'Pickup status has changed.'
            });

        }

        // 4. Complete claim in MariaDB

        const claimUpdated =
            await markClaimCompleted(claimId);

        if (!claimUpdated) {

            throw new Error(
                'Pickup completed but claim requires verification.'
            );

        }

        claimLocked = false;

        // 5. Send data to tracking module

        const tracking = await sendToTracking({

            pickupId: id,
            wasteType,
            quantity: weight,
            diverted: true

        });

        return res.json({

            success: true,
            message: 'Pickup completed.',
            claim_updated: true,
            tracking

        });

    } catch (error) {

        console.error('Complete error:', error);

        if (claimLocked && !oracleUpdateAttempted) {

            try {

                await unlockClaimForPickup(claimId);

            } catch (unlockError) {

                console.error(
                    'Pickup unlock failed:',
                    unlockError
                );

            }

        }

        if (claimLocked && oracleUpdateAttempted) {

            console.error(
                'PICKUP RECONCILIATION REQUIRED:',
                claimId
            );

            return res.status(500).json({

                success: false,
                message: 'Pickup requires verification. Please do not retry.'

            });

        }

        return res.status(500).json({

            success: false,
            message: 'Unable to complete the pickup.'

        });

    }

});

// =====================================================
// PATCH /cancel/:id : admin tanda CANCELLED atau MISSED + bebaskan slot
// =====================================================
router.patch('/cancel/:id', async (req, res) => {
    const { status, reason } = req.body || {};
    if (!['CANCELLED', 'MISSED'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Status must be CANCELLED or MISSED.' });
    }

    try {
        const result = await cancelPickup({ pickupId: Number(req.params.id) }, status, reason);
        if (!result.changed) {
            return res.status(409).json({ success: false, message: 'This pickup is not waiting for collection.' });
        }

        // MISSED dikira "Not Diverted" dalam laporan modul 5
        let tracking = null;
        if (status === 'MISSED') {
            tracking = await sendToTracking({
                pickupId: result.pickupId, wasteType: result.wasteType, quantity: 0, diverted: false
            });
        }
        res.json({ success: true, message: `Pickup marked as ${status}.`, tracking });
    } catch (error) {
        console.error('Cancel error:', error);
        res.status(500).json({ success: false, message: 'Unable to update the pickup.' });
    }
});

module.exports = router;
