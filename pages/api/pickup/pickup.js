const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const oracledb = require('oracledb');
const router = express.Router();
const { getPool, execute } = require('../../../oracleDB');
const maria = require('../../../mariaDB'); // database claim milik modul receiver

const FMT = `'YYYY-MM-DD"T"HH24:MI:SS'`;

// Receiver operating hours: 7:30 AM until midnight (Malaysia time)
function isReceiverReadOnlyHours() {
    const malaysiaTime = new Date().toLocaleString('en-GB', {
        timeZone: 'Asia/Kuala_Lumpur',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });

    const [hour, minute] = malaysiaTime.split(':').map(Number);
    const currentMinutes = hour * 60 + minute;

    return currentMinutes < (7 * 60 + 30);
}

function receiverReadOnlyResponse(res) {
    return res.status(403).json({
        success: false,
        readOnly: true,
        message: 'Receiver functions are unavailable from 12:00 AM to 7:29 AM. Please try again after 7:30 AM.'
    });
}

// Server modul 5 (Tracking), contoh: http://10.95.40.43:3000
const TRACKING_URL = process.env.TRACKING_API_URL || '';

// Waktu tutup hub: tetingkap pickup mesti tamat selewat-lewatnya 12 malam (00:00 hari berikutnya)
const HUB_CLOSING_LABEL = '12:00 AM (midnight)';

// Makanan direkod dalam pcs; kopi dalam kg. Untuk karbon, pcs ditukar kepada kg
// menggunakan berat purata seunit (ANGGARAN: sahkan dengan pasukan, tukar dalam .env).
const FOOD_KG_PER_PIECE = Number(process.env.FOOD_KG_PER_PIECE ?? 0.25);
const MAX_PIECES = 10000;
const unitFor = wasteType => (wasteType === 'Coffee Waste' ? 'kg' : 'pcs');

const CARBON_FACTOR = {
    'Coffee Waste': Number(process.env.CARBON_FACTOR_COFFEE ?? 0.3),
    'Surplus Food': Number(process.env.CARBON_FACTOR_FOOD ?? 2.5)
};

// Empat tetingkap pickup tetap setiap hari. '24:00' bermaksud 12 malam (00:00 hari berikutnya).
// Untuk ujian di luar waktu ini sahaja: PICKUP_ANY_WINDOW=true dalam .env (JANGAN guna semasa demo/penggunaan sebenar).
const PICKUP_WINDOWS = [
    { start: '10:00', end: '12:00', label: '10:00 AM - 12:00 PM (noon)' },
    { start: '14:00', end: '16:00', label: '2:00 PM - 4:00 PM' },
    { start: '18:00', end: '20:00', label: '6:00 PM - 8:00 PM' },
    { start: '22:00', end: '24:00', label: '10:00 PM - 12:00 AM (midnight)' }
];
const ANY_WINDOW = process.env.PICKUP_ANY_WINDOW === 'true';

// Waktu Malaysia (UTC+8). Pelayan Oracle berjalan dalam UTC, jadi "hari ini" mesti dikira dari waktu Malaysia.
const NOW_LOCAL = "CAST(SYSTIMESTAMP AT TIME ZONE '+08:00' AS TIMESTAMP)";

function nextDayText(dateText) {
    const [y, m, d] = dateText.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function isFixedWindow(slotStart, slotEnd) {
    const date = slotStart.slice(0, 10);
    const match = PICKUP_WINDOWS.find(w => w.start === slotStart.slice(11));
    if (!match) return false;
    const expectedEnd = match.end === '24:00' ? `${nextDayText(date)}T00:00` : `${date}T${match.end}`;
    return slotEnd === expectedEnd;
}

// Lajur pickup_slot.closed_at: tetingkap yang ditutup oleh staf. Ditambah secara automatik jika belum wujud.
let closedColumn = false;
const schemaReady = (async () => {
    try {
        const found = await execute(
            `SELECT COUNT(*) AS n FROM user_tab_columns
             WHERE table_name = 'PICKUP_SLOT' AND column_name = 'CLOSED_AT'`
        );
        if (Number(found.rows[0].N) === 0) {
            await execute(`ALTER TABLE pickup_slot ADD (closed_at TIMESTAMP)`);
            console.log('pickup_slot.closed_at column added.');
        }
        closedColumn = true;
    } catch (error) {
        console.error('Could not prepare pickup_slot.closed_at; closing windows is disabled:', error.message);
    }
})();
const notClosed = () => (closedColumn ? ' AND closed_at IS NULL' : '');

// ---------------------------------------------------------
// Tetingkap harian automatik: dari 7:00 pagi setiap hari, empat tetingkap tetap dibuka sendiri.
// Tetingkap yang sudah tamat tidak dibuat. Yang ditutup staf tidak dibuat semula (barisnya sudah wujud).
// ---------------------------------------------------------
const AUTO_BRANCH = (process.env.PICKUP_BRANCH || 'Main Branch').trim();
// Jam hari bermula (lalai 7 pagi). Untuk ujian di luar waktu: PICKUP_DAY_OPENS_HOUR=0 dalam .env
// (tetingkap hari ini dijana serta-merta). Buang baris itu selepas ujian.
const DAY_OPENS_HOUR = Math.min(Math.max(Number(process.env.PICKUP_DAY_OPENS_HOUR ?? 7) || 0, 0), 23);
let lastEnsure = 0;
let ensuring = null;

async function ensureDailySlots(force = false) {
    if (ensuring) return ensuring;
    if (!force && Date.now() - lastEnsure < 15000) return;
    ensuring = (async () => {
        try {
            for (const w of PICKUP_WINDOWS) {
                const sh = Number(w.start.slice(0, 2));
                const eh = Number(w.end.slice(0, 2));
                await execute(
                    `INSERT INTO pickup_slot (branch_name, slot_start, slot_end, max_capacity)
                     SELECT :branch,
                            CAST(TRUNC(${NOW_LOCAL}) + NUMTODSINTERVAL(:sh, 'HOUR') AS TIMESTAMP),
                            CAST(TRUNC(${NOW_LOCAL}) + NUMTODSINTERVAL(:eh, 'HOUR') AS TIMESTAMP),
                            1
                     FROM dual
                     WHERE ${NOW_LOCAL} >= TRUNC(${NOW_LOCAL}) + NUMTODSINTERVAL(:open_h, 'HOUR')
                       AND TRUNC(${NOW_LOCAL}) + NUMTODSINTERVAL(:eh, 'HOUR') > ${NOW_LOCAL}
                       AND NOT EXISTS (
                           SELECT 1 FROM pickup_slot
                           WHERE branch_name = :branch
                             AND slot_start = CAST(TRUNC(${NOW_LOCAL}) + NUMTODSINTERVAL(:sh, 'HOUR') AS TIMESTAMP))`,
                    { branch: AUTO_BRANCH, sh, eh, open_h: DAY_OPENS_HOUR }
                );
            }
            lastEnsure = Date.now();
        } catch (error) {
            console.error('Could not prepare the daily pickup windows:', error.message);
        } finally {
            ensuring = null;
        }
    })();
    return ensuring;
}
// Kekalkan tetingkap harian walaupun tiada sesiapa membuka halaman (semak setiap 5 minit)
setTimeout(() => ensureDailySlots(true), 3000);
setInterval(() => ensureDailySlots(true), 5 * 60000).unref();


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
    ROUND((CAST(p.scheduled_pickup_time AS DATE) - CAST(${NOW_LOCAL} AS DATE)) * 1440) AS minutes_until,
    ROUND((CAST(s.slot_end AS DATE) - CAST(${NOW_LOCAL} AS DATE)) * 1440) AS minutes_until_end,
    TO_CHAR(s.slot_end, ${FMT}) AS slot_end,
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

// =====================================================
// Staf (Hub Staff / Admin) dikenal pasti melalui sesi pelayan
// =====================================================
const STAFF_ROLES = ['admin', 'hubstaff', 'hub'];
function staffOnly(req, res, next) {
    const user = req.session && req.session.user;
    if (!user) {
        return res.status(401).json({ success: false, message: 'Please log in as Hub Staff.' });
    }
    const staffId = Number(user.staffID ?? user.StaffID ?? user.staffId);
    const role = String(user.role || user.Role || '').replace(/[\s_-]/g, '').toLowerCase();
    if (Number.isInteger(staffId) && staffId > 0 && (!role || STAFF_ROLES.includes(role))) {
        return next();
    }
    return res.status(403).json({ success: false, message: 'Hub Staff access required.' });
}

// Booking deadline: preserve an earlier existing cutoff and cap older claims too.
// The alias c must refer to the MariaDB Claim table.
const claimBookingDeadlineSQL = `CASE
    WHEN c.ClaimTimestamp IS NULL THEN c.ClaimDeadline
    WHEN c.ClaimDeadline IS NULL THEN
        CASE WHEN c.WasteType = 'Surplus_Food'
                  AND c.FoodExpiryStatusAtClaim = 'Non_Expired'
             THEN DATE_ADD(c.ClaimTimestamp, INTERVAL 15 MINUTE)
             ELSE DATE_ADD(c.ClaimTimestamp, INTERVAL 24 HOUR) END
    ELSE LEAST(c.ClaimDeadline,
        CASE WHEN c.WasteType = 'Surplus_Food'
                  AND c.FoodExpiryStatusAtClaim = 'Non_Expired'
             THEN DATE_ADD(c.ClaimTimestamp, INTERVAL 15 MINUTE)
             ELSE DATE_ADD(c.ClaimTimestamp, INTERVAL 24 HOUR) END)
END`;
router.claimBookingDeadlineSQL = claimBookingDeadlineSQL;

// Never treat an Oracle connection failure as "no pickup".
router.getPickupStatusForClaim = async claimId => {
    const result = await execute(
        `SELECT pickup_status FROM pickup_record WHERE claim_id = :cid`,
        { cid: Number(claimId) }
    );
    return result.rows.map(row => String(lower(row).pickup_status || '').trim().toUpperCase());
};

router.getPickupStatusesForReceiver = async receiverId => {
    const result = await execute(
        `SELECT claim_id, pickup_status FROM pickup_record WHERE receiver_id = :rid`,
        { rid: Number(receiverId) }
    );
    const statuses = new Map();
    for (const raw of result.rows) {
        const row = lower(raw);
        const id = Number(row.claim_id);
        const list = statuses.get(id) || [];
        list.push(String(row.pickup_status || '').trim().toUpperCase());
        statuses.set(id, list);
    }
    return statuses;
};

// Baca claim milik receiver daripada MariaDB (modul receiver)
async function readClaim(claimId, receiverId, db = maria) {
    const [rows] = await db.query(
        `SELECT c.ClaimID, c.FoodID, c.WasteType, c.ClaimedQuantity, c.ClaimStatus,
                f.FoodName, r.ReceiverName, c.CancellationProcessing,
                (${claimBookingDeadlineSQL} > NOW()) AS CanBook,
                CASE WHEN c.WasteType = 'Surplus_Food'
                          AND c.FoodExpiryStatusAtClaim = 'Non_Expired'
                     THEN 1 ELSE 0 END AS NeedsFoodCutoff,
                UNIX_TIMESTAMP(LEAST(f.ExpiryDateTime, f.LastPickupTime)) * 1000 AS FoodCollectionCutoffMs
         FROM Claim c
         JOIN Receiver r ON r.ReceiverID = c.ReceiverID
         LEFT JOIN Surplus_Food_Listing f ON c.FoodID = f.FoodID
         WHERE c.ClaimID = ? AND c.ReceiverID = ?`,
        [claimId, receiverId]
    );
    return rows[0];
}

// Bilangan receiver yang masih menunggu pickup = receiver berbeza yang mempunyai claim
// "Reserved" tanpa pickup aktif. Digunakan untuk kapasiti masa nyata. null jika tidak dapat dikira.
async function waitingReceivers() {
    if (DEMO_MODE) return null;
    try {
        const active = await execute(
            `SELECT DISTINCT claim_id FROM pickup_record WHERE pickup_status IN ('SCHEDULED', 'COMPLETED')`
        );
        const ids = active.rows.map(r => Number(lower(r).claim_id)).filter(Number.isFinite);
        const where = ids.length ? `AND ClaimID NOT IN (${ids.map(() => '?').join(',')})` : '';

        // Receiver yang sudah ada tempahan SCHEDULED sudah ada tempat (dikira dalam current_bookings),
        // jadi tidak dibilang "menunggu" sekali lagi walaupun masih ada claim lain yang belum ditempah.
        const seated = await execute(
            `SELECT DISTINCT receiver_id FROM pickup_record WHERE pickup_status = 'SCHEDULED'`
        );
        const seatedIds = seated.rows.map(r => Number(lower(r).receiver_id)).filter(Number.isFinite);
        const notSeated = seatedIds.length ? `AND ReceiverID NOT IN (${seatedIds.map(() => '?').join(',')})` : '';

        const [rows] = await maria.query(
            `SELECT COUNT(DISTINCT ReceiverID) AS n FROM Claim
             WHERE ClaimStatus = 'Reserved' ${where} ${notSeated}`,
            [...ids, ...seatedIds]
        );
        return Number(rows[0].n) || 0;
    } catch (error) {
        console.error('Waiting receivers lookup failed:', error.message);
        return null;
    }
}

// Tetingkap pickup semasa: yang belum tamat dan paling awal bermula (bermula sekarang atau akan datang)
async function currentWindow() {
    await schemaReady;
    await ensureDailySlots();
    const result = await execute(
        `SELECT slot_id, branch_name,
                TO_CHAR(slot_start, ${FMT}) AS slot_start,
                TO_CHAR(slot_end,   ${FMT}) AS slot_end,
                ROUND((CAST(slot_end AS DATE) - CAST(${NOW_LOCAL} AS DATE)) * 1440) AS minutes_left,
                CASE WHEN slot_start <= ${NOW_LOCAL} THEN 1 ELSE 0 END AS is_started
         FROM pickup_slot
         WHERE slot_end > ${NOW_LOCAL}${notClosed()}
         ORDER BY slot_start
         FETCH FIRST 1 ROWS ONLY`
    );
    return result.rows.length ? lower(result.rows[0]) : null;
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

// Tandakan claim Completed dalam MariaDB (tidak menggagalkan pickup jika MariaDB tiada)
async function markClaimCompleted(claimId) {
    try {
        const [result] = await maria.query(
            `UPDATE Claim
SET ClaimStatus = 'Completed',
    StatusUpdatedAt = NOW()
WHERE ClaimID = ?
AND ClaimStatus = 'Reserved'`,
            [claimId]
        );
        return result.affectedRows === 1;
    } catch (error) {
        console.error('Claim status update failed:', error.message);
        return false;
    }
}


// =====================================================
// Hantar hasil pickup ke modul 5 (Tracking)
// =====================================================
async function sendToTracking({ pickupId, quantity, diverted }) {

    if (!TRACKING_URL) {
        return {
            sent: false,
            message: 'TRACKING_API_URL is not set in .env.'
        };
    }

    try {
        // Retrieve actual pickup details from Oracle.
        const result = await execute(
            `SELECT p.pickup_id,
                    p.waste_type,
                    p.item_name,
                    p.unit,
                    s.branch_name
             FROM pickup_record p
             LEFT JOIN pickup_slot s ON s.slot_id = p.slot_id
             WHERE p.pickup_id = :id`,
            { id: pickupId }
        );

        if (result.rows.length === 0) {
            return {
                sent: false,
                message: 'Pickup record not found.'
            };
        }

        const pickup = lower(result.rows[0]);

        const wasteType = pickup.waste_type;
        const unit = String(pickup.unit || '').toLowerCase();
        const branchName = pickup.branch_name;
        const itemName = pickup.item_name;
        
        
        console.log('PICKUP DATA SENT TO MODULE 5:', {
        pickupId,
        wasteType,
        unit,
        branchName,
        itemName,
        quantity
    });

        if (!branchName || !itemName || !['kg', 'pcs'].includes(unit)) {
            return {
                sent: false,
                message: 'Pickup branch, item or quantity unit is missing or invalid.'
            };
        }

        // Convert food pieces into estimated kg for carbon calculation only.
        // Original food quantity remains recorded as pcs.
        const kgForCarbon = unit === 'pcs'
            ? quantity * FOOD_KG_PER_PIECE
            : quantity;

        // Calculate estimated carbon savings.
        const carbonSavings = diverted
            ? Math.round(kgForCarbon * CARBON_FACTOR[wasteType] * 100) / 100
            : 0;

        // Send confirmed pickup details to Module 5.
       const response = await fetch(
            `${TRACKING_URL}/api/admin/tracking/confirm-pickup`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(8000),
                body: JSON.stringify({
                    pickup_id: String(pickupId),
                    type: wasteType,
                    actual_quantity: quantity,
                    diversion_status: diverted ? 'Diverted' : 'Not Diverted',
                    estimated_carbon_savings: carbonSavings,
                    branch_name: branchName,
                    item_name: itemName,
                    quantity_unit: unit
                })
            }
        );

        const json = await response.json().catch(() => ({}));

        if (response.ok || response.status === 409) {
            return {
                sent: true,
                message: json.message || 'Recorded in tracking.'
            };
        }

        return {
            sent: false,
            message: json.message || `Tracking responded with ${response.status}.`
        };

    } catch (error) {
        console.error('Tracking call failed:', error.message);

        return {
            sent: false,
            message: 'Tracking server could not be reached.'
        };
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
             RETURNING pickup_id, slot_id, waste_type, receiver_id INTO :opid, :sid, :wt, :orid`,
            {
                status,
                reason: reason || null,
                pid: pickupId,
                cid: claimId,
                rid: receiverId,
                opid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
                sid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
                wt: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 30 },
                orid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
            },
            { autoCommit: false }
        );

        if (update.rowsAffected === 0) {
            await conn.rollback();
            return { changed: false };
        }

        // Satu receiver menggunakan satu tempat walaupun ada banyak claim dalam tetingkap yang sama.
        // Tempat hanya dibebaskan apabila receiver itu tiada lagi pickup SCHEDULED dalam slot tersebut.
        const seen = new Set();
        update.outBinds.sid.forEach((slotId, i) => {
            if (slotId) seen.add(`${slotId}:${update.outBinds.orid[i]}`);
        });
        for (const key of seen) {
            const [slotId, rid] = key.split(':').map(Number);
            const left = await conn.execute(
                `SELECT COUNT(*) AS n FROM pickup_record
                 WHERE slot_id = :sid AND receiver_id = :rid AND pickup_status = 'SCHEDULED'`,
                { sid: slotId, rid },
                { outFormat: oracledb.OUT_FORMAT_OBJECT }
            );
            if (Number(left.rows[0].N) === 0) {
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

// Boleh dipanggil oleh claims.js apabila receiver membatalkan claim
router.cancelForClaim = claimId =>
    cancelPickup({ claimId: Number(claimId) }, 'CANCELLED', 'Claim cancelled by receiver');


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
// GET /slots : tetingkap pickup yang masih dibuka/akan datang beserta baki tempat
// =====================================================
router.get('/slots', async (req, res) => {
    try {
        await schemaReady;
        await ensureDailySlots();
        // ?all=1 : untuk admin, senaraikan semua slot (termasuk yang lepas) dengan status
        const all = req.query.all === '1';
        const result = await execute(
            `SELECT slot_id, branch_name,
                    TO_CHAR(slot_start, ${FMT}) AS slot_start,
                    TO_CHAR(slot_end,   ${FMT}) AS slot_end,
                    max_capacity, current_bookings,
                    (max_capacity - current_bookings) AS seats_left,
                    CASE WHEN slot_end   <= ${NOW_LOCAL} THEN 'PAST'
                    ${closedColumn ? "WHEN closed_at IS NOT NULL THEN 'CLOSED'" : ''}
                    ELSE 'OPEN' END AS slot_state,
                    CASE WHEN slot_start <= ${NOW_LOCAL} THEN 1 ELSE 0 END AS is_started
             FROM pickup_slot
             ${all ? '' : 'WHERE slot_end > ' + NOW_LOCAL + '' + notClosed()}
             ORDER BY slot_start ${all ? 'DESC' : ''}`
        );
        const waiting = await waitingReceivers();
        // Tetingkap sentiasa terbuka untuk tempahan; angka "booked" ialah bilangan receiver yang sudah menempah.
        let data = result.rows.map(lower).map(slot => {
            slot.booked_receivers = Number(slot.current_bookings) || 0;
            return slot;
        });
        // Receiver hanya nampak tetingkap pada hari terdekat yang masih ada (hari ini), bukan hari-hari akan datang
        if (!all && data.length) {
            const day = String(data[0].slot_start).slice(0, 10);
            data = data.filter(slot => String(slot.slot_start).slice(0, 10) === day);
        }
        res.json({
            success: true, data,
            meta: {
                waiting_receivers: waiting,
                windows: PICKUP_WINDOWS,
                can_close: closedColumn
            }
        });
    } catch (error) {
        console.error('Slots error:', error);
        res.status(500).json({ success: false, message: 'Unable to retrieve slots.' });
    }
});


// =====================================================
// POST /slots : Hub Staff buka slot baharu
// =====================================================
router.post('/slots', staffOnly, async (req, res) => {
    try {
        await schemaReady;
        const { branch_name, slot_start, slot_end, max_capacity, staff_id } = req.body || {};
        const shape = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
        const provided = max_capacity !== undefined && max_capacity !== null && max_capacity !== '';
        let capacity = provided ? Number(max_capacity) : null;

        if (!branch_name?.trim() || !shape.test(slot_start || '') || !shape.test(slot_end || '')) {
            return res.status(400).json({ success: false, message: 'Please provide a branch, start time and end time.' });
        }
        if (provided && (!Number.isInteger(capacity) || capacity < 1 || capacity > 500)) {
            return res.status(400).json({ success: false, message: 'Capacity must be a whole number from 1 to 500.' });
        }
        // Kapasiti automatik: bilangan receiver yang menunggu pada masa ini (dikemas kini masa nyata semasa paparan)
        if (!provided) capacity = Math.max((await waitingReceivers()) || 0, 1);

        // Tetingkap mesti habis pada masa depan (permulaan boleh "sekarang")
        const future = await execute(
            `SELECT 1 AS ok FROM dual
             WHERE TO_TIMESTAMP(:e, 'YYYY-MM-DD"T"HH24:MI') > ${NOW_LOCAL}`,
            { e: slot_end }
        );
        if (future.rows.length === 0) {
            return res.status(400).json({ success: false, message: 'The pickup end time must be in the future.' });
        }

        // Mesti tamat selepas masa mula
        if (slot_end <= slot_start) {
            return res.status(400).json({ success: false, message: 'The end time must be after the start time.' });
        }

        // Waktu tutup hub: tamat selewat-lewatnya 12 malam pada hari yang sama dengan masa mula
        const [y, m, d] = slot_start.slice(0, 10).split('-').map(Number);
        const closing = new Date(Date.UTC(y, m - 1, d + 1));
        const closingText = closing.toISOString().slice(0, 10) + 'T00:00';
        if (slot_end > closingText) {
            return res.status(400).json({
                success: false,
                message: `The hub closes at ${HUB_CLOSING_LABEL}. Pickup must end by then.`
            });
        }

        // Hanya empat tetingkap tetap dibenarkan
        if (!ANY_WINDOW && !isFixedWindow(slot_start, slot_end)) {
            return res.status(400).json({
                success: false,
                message: 'Choose one of the four pickup windows: ' + PICKUP_WINDOWS.map(w => w.label).join(', ') + '.'
            });
        }

        // Satu tetingkap pickup sahaja bagi satu cawangan pada satu-satu masa (yang ditutup diabaikan)
        const overlap = await execute(
            `SELECT 1 AS ok FROM pickup_slot
             WHERE branch_name = :branch
               AND slot_end > ${NOW_LOCAL}${notClosed()}
               AND slot_start < TO_TIMESTAMP(:e, 'YYYY-MM-DD"T"HH24:MI')
               AND slot_end   > TO_TIMESTAMP(:s, 'YYYY-MM-DD"T"HH24:MI')`,
            { branch: branch_name.trim(), s: slot_start, e: slot_end }
        );
        if (overlap.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'This pickup window is already open for this branch.'
            });
        }

        // Tetingkap yang sama pernah ditutup: buka semula, bukannya buat rekod pendua
        if (closedColumn) {
            const reopened = await execute(
                `UPDATE pickup_slot SET closed_at = NULL
                 WHERE branch_name = :branch AND closed_at IS NOT NULL
                   AND slot_start = TO_TIMESTAMP(:s, 'YYYY-MM-DD"T"HH24:MI')
                   AND slot_end   = TO_TIMESTAMP(:e, 'YYYY-MM-DD"T"HH24:MI')`,
                { branch: branch_name.trim(), s: slot_start, e: slot_end }
            );
            if (reopened.rowsAffected) {
                return res.json({ success: true, reopened: true, message: 'Pickup window reopened.' });
            }
        }

        const slotBinds = { branch: branch_name.trim(), s: slot_start, e: slot_end, cap: capacity };
        try {
            // Simpan Hub Staff yang membuka slot (lajur created_by_staff_id)
            await execute(
                `INSERT INTO pickup_slot (branch_name, slot_start, slot_end, max_capacity, created_by_staff_id)
                 VALUES (:branch, TO_TIMESTAMP(:s, 'YYYY-MM-DD"T"HH24:MI'),
                         TO_TIMESTAMP(:e, 'YYYY-MM-DD"T"HH24:MI'), :cap, :staff)`,
                { ...slotBinds, staff: staffNumber(staff_id) }
            );
        } catch (insertError) {
            // ORA-00904: lajur belum ditambah dalam jadual, guna cara lama supaya sistem tidak terhenti
            if (insertError.errorNum !== 904) throw insertError;
            console.warn('pickup_slot.created_by_staff_id belum wujud. Jalankan ALTER TABLE.');
            await execute(
                `INSERT INTO pickup_slot (branch_name, slot_start, slot_end, max_capacity)
                 VALUES (:branch, TO_TIMESTAMP(:s, 'YYYY-MM-DD"T"HH24:MI'),
                         TO_TIMESTAMP(:e, 'YYYY-MM-DD"T"HH24:MI'), :cap)`,
                slotBinds
            );
        }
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
// PATCH /slots/:id/close : Hub Staff tutup tetingkap yang sedang dibuka
// Receiver tidak lagi boleh menempah dan peringatan berhenti. Rekod pickup sedia ada tidak diubah.
// =====================================================
router.patch('/slots/:id/close', staffOnly, async (req, res) => {
    try {
        await schemaReady;
        if (!closedColumn) {
            return res.status(501).json({
                success: false,
                message: 'Closing windows is not available yet. Run: ALTER TABLE pickup_slot ADD (closed_at TIMESTAMP);'
            });
        }
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid slot.' });
        }

        const pending = await execute(
            `SELECT COUNT(*) AS n FROM pickup_record WHERE slot_id = :id AND pickup_status = 'SCHEDULED'`,
            { id }
        );
        const result = await execute(
            `UPDATE pickup_slot SET closed_at = ${NOW_LOCAL}
             WHERE slot_id = :id AND closed_at IS NULL AND slot_end > ${NOW_LOCAL}`,
            { id }
        );
        if (!result.rowsAffected) {
            return res.status(409).json({ success: false, message: 'This window has already ended or is already closed.' });
        }

        const scheduled = Number(pending.rows[0].N) || 0;
        res.json({
            success: true,
            scheduled_pickups: scheduled,
            message: scheduled > 0
                ? `Window closed. ${scheduled} pickup(s) are still scheduled: verify them or mark them as missed.`
                : 'Window closed. Receivers can no longer book it.'
        });
    } catch (error) {
        console.error('Close slot error:', error);
        res.status(500).json({ success: false, message: 'Unable to close the window.' });
    }
});


// =====================================================
// PATCH /slots/:id/reopen : buka semula tetingkap yang ditutup (selagi belum tamat)
// =====================================================
router.patch('/slots/:id/reopen', staffOnly, async (req, res) => {
    try {
        await schemaReady;
        if (!closedColumn) return res.status(501).json({ success: false, message: 'Reopening windows is not available yet.' });
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid slot.' });
        const result = await execute(
            `UPDATE pickup_slot SET closed_at = NULL WHERE slot_id = :id AND closed_at IS NOT NULL AND slot_end > ${NOW_LOCAL}`,
            { id }
        );
        if (!result.rowsAffected) {
            return res.status(409).json({ success: false, message: 'This window has already ended or is not closed.' });
        }
        res.json({ success: true, message: 'Window reopened. Receivers can book it again.' });
    } catch (error) {
        console.error('Reopen slot error:', error);
        res.status(500).json({ success: false, message: 'Unable to reopen the window.' });
    }
});


// =====================================================
// GET /slots/:id/receivers : receiver yang sudah menempah tetingkap ini (nama, e-mel, no. telefon)
// Maklumat hubungan dibaca daripada jadual Receiver (MariaDB). Lajur dikesan sendiri; boleh ditetapkan
// dengan RECEIVER_EMAIL_COLUMN / RECEIVER_PHONE_COLUMN dalam .env.
// =====================================================
let receiverColumns = null;
async function detectReceiverColumns() {
    if (receiverColumns) return receiverColumns;
    const safe = v => String(v || '').replace(/[^A-Za-z0-9_]/g, '');
    const [cols] = await maria.query(`SHOW COLUMNS FROM Receiver`);
    const names = cols.map(c => c.Field);
    const pick = (envName, pattern) => safe(process.env[envName]) || names.find(n => pattern.test(n)) || null;
    receiverColumns = {
        email: pick('RECEIVER_EMAIL_COLUMN', /e-?mail/i),
        phone: pick('RECEIVER_PHONE_COLUMN', /phone|mobile|contact|tel|hp/i)
    };
    return receiverColumns;
}

router.get('/slots/:id/receivers', staffOnly, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid slot.' });

        const slot = await execute(
            `SELECT slot_id, branch_name, TO_CHAR(slot_start, ${FMT}) AS slot_start, TO_CHAR(slot_end, ${FMT}) AS slot_end
             FROM pickup_slot WHERE slot_id = :id`, { id }
        );
        if (slot.rows.length === 0) return res.status(404).json({ success: false, message: 'Window not found.' });

        const rows = (await execute(
            `SELECT pickup_id, receiver_id, receiver_name, item_name, waste_type, claimed_quantity, unit, pickup_status
             FROM pickup_record
             WHERE slot_id = :id AND pickup_status IN ('SCHEDULED', 'COMPLETED')
             ORDER BY receiver_name, pickup_id`, { id }
        )).rows.map(lower);

        const byReceiver = new Map();
        rows.forEach(r => {
            const entry = byReceiver.get(r.receiver_id) || {
                receiver_id: r.receiver_id, name: r.receiver_name, email: null, phone: null, items: []
            };
            entry.items.push({
                pickup_id: r.pickup_id, item_name: r.item_name, quantity: r.claimed_quantity,
                unit: r.unit, status: r.pickup_status
            });
            byReceiver.set(r.receiver_id, entry);
        });
        const receivers = [...byReceiver.values()];

        // Maklumat hubungan daripada MariaDB (tidak menggagalkan senarai jika MariaDB tiada)
        let contactNote = null;
        if (receivers.length && !DEMO_MODE) {
            try {
                const cols = await detectReceiverColumns();
                const select = ['ReceiverID', cols.email ? `${cols.email} AS Email` : null, cols.phone ? `${cols.phone} AS Phone` : null]
                    .filter(Boolean).join(', ');
                const ids = receivers.map(r => Number(r.receiver_id)).filter(Number.isFinite);
                if (ids.length) {
                    const [contacts] = await maria.query(
                        `SELECT ${select} FROM Receiver WHERE ReceiverID IN (${ids.map(() => '?').join(',')})`, ids
                    );
                    const map = new Map(contacts.map(c => [Number(c.ReceiverID), c]));
                    receivers.forEach(r => {
                        const c = map.get(Number(r.receiver_id));
                        if (c) { r.email = c.Email || null; r.phone = c.Phone || null; }
                    });
                }
                if (!cols.email || !cols.phone) contactNote = 'Some contact columns were not found in the Receiver table.';
            } catch (error) {
                console.error('Receiver contact lookup failed:', error.message);
                contactNote = 'Contact details are unavailable right now.';
            }
        }

        res.json({ success: true, data: { slot: lower(slot.rows[0]), receivers, note: contactNote } });
    } catch (error) {
        console.error('Slot receivers error:', error);
        res.status(500).json({ success: false, message: 'Unable to load the receivers.' });
    }
});


// =====================================================
// DELETE /slots/:id : admin padam slot yang belum ditempah
// =====================================================
router.delete('/slots/:id', staffOnly, async (req, res) => {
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
// POST /book : receiver tempah satu tetingkap untuk SATU ATAU LEBIH claim (satu transaksi)
// Satu receiver = satu tempat, walaupun ada banyak claim. Setiap claim mendapat rekod
// pickup dan kod pengesahan sendiri. Butiran claim diambil daripada database claim.
// =====================================================
router.post('/book', receiverOnly, async (req, res) => {

    if (isReceiverReadOnlyHours()) {
        return receiverReadOnlyResponse(res);
    }

    await schemaReady;
    await ensureDailySlots();
    let slotId = Number(req.body?.slot_id);
    const rawIds = Array.isArray(req.body?.claim_ids) ? req.body.claim_ids : [req.body?.claim_id];
    const claimIds = [...new Set(rawIds.map(Number))];

    if (claimIds.length === 0 || claimIds.length > 20 ||
        claimIds.some(id => !Number.isInteger(id) || id <= 0)) {
        return res.status(400).json({ success: false, message: 'Please choose at least one claim.' });
    }

    // Tiada pilihan slot: receiver dimasukkan ke tetingkap pickup yang sedang dibuka
    if (!Number.isInteger(slotId) || slotId <= 0) {
        try {
            const win = await currentWindow();
            if (!win) {
                return res.status(409).json({
                    success: false,
                    message: 'No pickup window is open right now. You will be notified when the hub opens one.'
                });
            }
            slotId = Number(win.slot_id);
        } catch (error) {
            console.error('Current window error:', error);
            return res.status(500).json({ success: false, message: 'Unable to find the pickup window.' });
        }
    }

    // Lock the same MariaDB claim rows used by cancellation until Oracle
    // confirms booking. This prevents booking a claim during stock restoration.
    let bookingMariaConn;
    try {
        if (!req.demo) {
            bookingMariaConn = await maria.getConnection();
            await bookingMariaConn.beginTransaction();
            const sortedIds = [...claimIds].sort((a, b) => a - b);
            await bookingMariaConn.query(
                `SELECT ClaimID FROM Claim
                 WHERE ReceiverID = ? AND ClaimID IN (${sortedIds.map(() => '?').join(',')})
                 ORDER BY ClaimID FOR UPDATE`,
                [req.receiverId, ...sortedIds]
            );
        }

    // 1. Baca setiap claim: daripada MariaDB, atau daripada pelayar jika mod demo
    const claims = [];
    try {
        for (const claimId of claimIds) {
            let claim;
            if (req.demo) {
                const entry = (req.body.claims || []).find(c => Number(c.claim_id) === claimId) || req.body;
                claim = demoClaim(entry, claimId);
            } else {
                claim = await readClaim(claimId, req.receiverId, bookingMariaConn);
            }
            if (!claim) {
                return res.status(404).json({ success: false, message: `Claim #${claimId} was not found.` });
            }
            if (claim.ClaimStatus !== 'Reserved') {
                return res.status(409).json({ success: false, message: `Claim #${claimId} is not reserved, so it cannot be scheduled for pickup.` });
            }
            if (!req.demo) {
                if (Number(claim.CancellationProcessing) !== 0 || Number(claim.CanBook) !== 1) {
                    return res.status(409).json({ success: false, message: `Claim #${claimId} has passed its booking deadline or is being cancelled.` });
                }
                const statuses = await router.getPickupStatusForClaim(claimId);
                if (statuses.some(status => status !== 'CANCELLED')) {
                    return res.status(409).json({ success: false, message: `Claim #${claimId} already has a pickup or requires hub review.` });
                }
            }
            claims.push(claim);
        }
    } catch (error) {
        if (error.status) {
            return res.status(error.status).json({ success: false, message: error.message });
        }
        console.error('Claim lookup error:', error.message);
        return res.status(502).json({ success: false, message: 'The claim service is unavailable. Try again shortly.' });
    }

    // 2. Tempah tempat dalam tetingkap dan cipta pickup
    const pool = await getPool();
    const conn = await pool.getConnection();

    try {
        // Receiver ini sudah ada pickup dalam tetingkap yang sama? Jika ya, tempat yang sama digunakan.
        const existing = await conn.execute(
            `SELECT COUNT(*) AS n FROM pickup_record
             WHERE slot_id = :slot_id AND receiver_id = :rid AND pickup_status = 'SCHEDULED'`,
            { slot_id: slotId, rid: req.receiverId },
            { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const alreadyHasSeat = Number(existing.rows[0].N) > 0;

        // Kapasiti dikira masa nyata (bilangan receiver yang menunggu), jadi hanya tetingkap yang
        // masih dibuka disemak. max_capacity dinaikkan jika perlu supaya sentiasa >= tempahan.
        const reserve = await conn.execute(
            alreadyHasSeat
                ? `UPDATE pickup_slot SET current_bookings = current_bookings
                   WHERE slot_id = :slot_id AND slot_end > ${NOW_LOCAL}${notClosed()}`
                : `UPDATE pickup_slot
                   SET current_bookings = current_bookings + 1,
                       max_capacity = GREATEST(max_capacity, current_bookings + 1)
                   WHERE slot_id = :slot_id AND slot_end > ${NOW_LOCAL}${notClosed()}`,
            { slot_id: slotId },
            { autoCommit: false }
        );

        if (reserve.rowsAffected === 0) {
            await conn.rollback();
            return res.status(409).json({ success: false, message: 'This pickup window is no longer available.' });
        }

        // A confirmed food pickup must still finish before the original
        // non-expired food collection cutoff, not the shorter booking deadline.
        if (!req.demo && claims.some(c => Number(c.NeedsFoodCutoff) === 1)) {
            const slotResult = await conn.execute(
                `SELECT TO_CHAR(slot_end, ${FMT}) AS slot_end FROM pickup_slot WHERE slot_id = :sid`,
                { sid: slotId }, { outFormat: oracledb.OUT_FORMAT_OBJECT }
            );
            const endText = slotResult.rows[0] && lower(slotResult.rows[0]).slot_end;
            const slotEnd = endText ? Date.parse(endText + '+08:00') : NaN;
            const invalid = claims.find(c => Number(c.NeedsFoodCutoff) === 1 &&
                (!Number.isFinite(slotEnd) || !Number(c.FoodCollectionCutoffMs) ||
                 slotEnd > Number(c.FoodCollectionCutoffMs)));
            if (invalid) {
                await conn.rollback();
                return res.status(409).json({ success: false, message: `The pickup window ends after the collection cutoff for claim #${invalid.ClaimID}. Please contact the hub.` });
            }
        }

        // Re-check the database clock immediately before creating pickup records.
        if (!req.demo) {
            for (const claim of claims) {
                const [latest] = await bookingMariaConn.query(
                    `SELECT (${claimBookingDeadlineSQL} > NOW()) AS CanBook
                     FROM Claim c WHERE c.ClaimID = ? FOR UPDATE`,
                    [claim.ClaimID]
                );
                if (Number(latest[0]?.CanBook) !== 1) {
                    await conn.rollback();
                    return res.status(409).json({ success: false, message: `Claim #${claim.ClaimID} has passed its booking deadline.` });
                }
            }
        }

        const pickups = [];
        for (const claim of claims) {
            const isCoffee = claim.WasteType === 'Coffee_Waste';
            const wasteType = isCoffee ? 'Coffee Waste' : 'Surplus Food';
            const itemName = isCoffee ? 'Used Coffee Grounds' : (claim.FoodName || `Food #${claim.FoodID}`);
            const unit = isCoffee ? 'kg' : 'pcs';
            const code = crypto.randomBytes(3).toString('hex').toUpperCase();

            const insert = await conn.execute(
                `INSERT INTO pickup_record
                    (claim_id, receiver_id, receiver_name, item_name, waste_type,
                     claimed_quantity, unit, slot_id, verification_code, scheduled_pickup_time)
                 VALUES
                    (:claim_id, :receiver_id, :receiver_name, :item_name, :waste_type,
                     :qty, :unit, :slot_id, :code,
                     (SELECT CASE WHEN slot_start > ${NOW_LOCAL} THEN slot_start
                                  ELSE ${NOW_LOCAL} END
                      FROM pickup_slot WHERE slot_id = :slot_id))
                 RETURNING pickup_id INTO :pid`,
                {
                    claim_id: Number(claim.ClaimID),
                    receiver_id: req.receiverId,
                    receiver_name: claim.ReceiverName,
                    item_name: itemName,
                    waste_type: wasteType,
                    qty: Number(claim.ClaimedQuantity),
                    unit,
                    slot_id: slotId,
                    code,
                    pid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
                },
                { autoCommit: false }
            );
            pickups.push({ pickup_id: insert.outBinds.pid[0], claim_id: Number(claim.ClaimID), verification_code: code });
        }

        // If the deadline passed during a multi-item insert, roll back
        // the whole Oracle booking rather than confirming a partial batch.
        if (!req.demo) {
            for (const claim of claims) {
                const [latest] = await bookingMariaConn.query(
                    `SELECT (${claimBookingDeadlineSQL} > NOW()) AS CanBook
                     FROM Claim c WHERE c.ClaimID = ? FOR UPDATE`,
                    [claim.ClaimID]
                );
                if (Number(latest[0]?.CanBook) !== 1) {
                    await conn.rollback();
                    return res.status(409).json({ success: false, message: `Claim #${claim.ClaimID} expired before the booking was confirmed.` });
                }
            }
        }
        await conn.commit();

        return res.status(201).json({
            success: true,
            message: pickups.length === 1
                ? 'Pickup booked successfully.'
                : `Pickup booked for ${pickups.length} claims.`,
            data: { pickup_id: pickups[0].pickup_id, verification_code: pickups[0].verification_code, pickups }
        });

    } catch (error) {
        await conn.rollback().catch(() => {});
        console.error('Booking error:', error);
        if (error.errorNum === 1) {
            return res.status(409).json({ success: false, message: 'One of these claims already has an active pickup.' });
        }
        return res.status(500).json({ success: false, message: 'Unable to book pickup.' });
    } finally {
        await conn.close();
    }
    } catch (error) {
        console.error('Booking coordination error:', error.message);
        if (!res.headersSent) {
            return res.status(503).json({ success: false, message: 'Unable to verify claim availability. Try again shortly.' });
        }
    } finally {
        // Read-only MariaDB transaction: rollback releases row locks.
        if (bookingMariaConn) {
            await bookingMariaConn.rollback().catch(error =>
                console.error('Booking lock release error:', error.message));
            bookingMariaConn.release();
        }
    }
});


// =====================================================
// GET /notifications : notifikasi untuk receiver yang sedang login
// Dikira daripada data sedia ada (tiada jadual baharu). Halaman receiver memanggil ini setiap minit.
// =====================================================
router.get('/notifications', receiverOnly, async (req, res) => {
    try {
        const win = await currentWindow();
        if (!win) return res.json({ success: true, data: { window: null, notifications: [] } });

        // Pickup SCHEDULED milik receiver ini dan claim yang sudah mempunyai pickup aktif
        const mine = await execute(
            `SELECT claim_id, pickup_status FROM pickup_record WHERE receiver_id = :rid`,
            { rid: req.receiverId }
        );
        const rows = mine.rows.map(lower);
        const scheduled = rows.filter(r => r.pickup_status === 'SCHEDULED').length;
        const active = new Set(rows.filter(r => ['SCHEDULED', 'COMPLETED'].includes(r.pickup_status))
            .map(r => Number(r.claim_id)));

        // Claim Reserved yang belum ditempah (tidak tersedia dalam mod demo)
        let toBook = 0;
        if (!req.demo) {
            try {
                const [claims] = await maria.query(
                    `SELECT ClaimID FROM Claim WHERE ReceiverID = ? AND ClaimStatus = 'Reserved'`,
                    [req.receiverId]
                );
                toBook = claims.filter(c => !active.has(Number(c.ClaimID))).length;
            } catch (error) {
                console.error('Notification claim lookup failed:', error.message);
            }
        }

        const notifications = [];
        if (win.is_started && toBook > 0) {
            notifications.push({
                type: 'BOOK', key: `book-${win.slot_id}`, level: 'info',
                title: 'Pickup is open now',
                text: `You have ${toBook} reserved item(s) waiting. Get your pickup QR and collect at ${win.branch_name}.`,
                link: '/receiver/book-pickup.html'
            });
        }
        if (win.is_started && scheduled > 0) {
            notifications.push({
                type: 'COLLECT', key: `collect-${win.slot_id}`, level: Number(win.minutes_left) <= 30 ? 'urgent' : 'warn',
                title: "Don't forget to collect your items",
                text: `${scheduled} item(s) are ready for you at ${win.branch_name}. Show your QR code before the pickup window ends.`,
                link: '/receiver/my-pickup.html'
            });
        }

        res.json({ success: true, data: { window: win, notifications } });
    } catch (error) {
        console.error('Notifications error:', error);
        res.status(500).json({ success: false, message: 'Unable to load notifications.' });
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

    if (isReceiverReadOnlyHours()) {
        return receiverReadOnlyResponse(res);
    }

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
router.get('/list', staffOnly, async (req, res) => {
    try {
        const result = await execute(
            `SELECT ${PICKUP_COLUMNS}
             FROM pickup_record p
             LEFT JOIN pickup_slot s ON s.slot_id = p.slot_id
             ORDER BY p.scheduled_pickup_time DESC`
        );
        const rows = result.rows.map(lower);

        // Tambah no. telefon receiver (MariaDB) untuk carian. Jika gagal, senarai tetap keluar.
        if (rows.length && !DEMO_MODE) {
            try {
                const cols = await detectReceiverColumns();
                if (cols.phone) {
                    const ids = [...new Set(rows.map(r => Number(r.receiver_id)).filter(Number.isFinite))];
                    if (ids.length) {
                        const [contacts] = await maria.query(
                            `SELECT ReceiverID, ${cols.phone} AS Phone FROM Receiver
                             WHERE ReceiverID IN (${ids.map(() => '?').join(',')})`, ids
                        );
                        const map = new Map(contacts.map(c => [Number(c.ReceiverID), c.Phone]));
                        rows.forEach(r => { r.receiver_phone = map.get(Number(r.receiver_id)) || null; });
                    }
                }
            } catch (error) {
                console.error('List phone lookup failed:', error.message);
            }
        }

        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('List error:', error);
        res.status(500).json({ success: false, message: 'Unable to retrieve pickups.' });
    }
});


// =====================================================
// POST /verify : semak kod atau kandungan QR (tidak mengubah data)
// =====================================================
router.post('/verify', staffOnly, async (req, res) => {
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
// PATCH /complete/:id : complete pickup and send to Tracking
// =====================================================
router.patch('/complete/:id', staffOnly, async (req, res) => {
    try {
        const id = Number(req.params.id);

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid pickup ID.'
            });
        }

        // Accept different quantity field names for frontend compatibility.
        const {
            actual_quantity,
            quantity,
            weight_kg,
            collector_name,
            remarks,
            staff_id
        } = req.body || {};

        const collectedQuantity = Number(
            actual_quantity ?? quantity ?? weight_kg
        );

        // Retrieve pickup details from Oracle.
        const pickupResult = await execute(
            `SELECT pickup_id, waste_type, unit, claimed_quantity
             FROM pickup_record
             WHERE pickup_id = :id
               AND pickup_status = 'SCHEDULED'`,
            { id }
        );

        if (pickupResult.rows.length === 0) {
            return res.status(409).json({
                success: false,
                message: 'This pickup is not waiting for collection.'
            });
        }

        const pickup = lower(pickupResult.rows[0]);

        const wasteType = pickup.waste_type;
        const unit = String(pickup.unit || '').toLowerCase();
        const claimedQty = Number(pickup.claimed_quantity);

        if (!Number.isFinite(collectedQuantity) || collectedQuantity <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Enter a valid collected quantity.'
            });
        }

        // Validate coffee waste: quantity must be in kg.
        if (wasteType === 'Coffee Waste') {

            if (unit !== 'kg') {
                return res.status(400).json({
                    success: false,
                    message: 'Coffee waste must be recorded in kg.'
                });
            }

            if (collectedQuantity > 99999999.99) {
                return res.status(400).json({
                    success: false,
                    message: 'The collected weight is too large.'
                });
            }

        } else if (wasteType === 'Surplus Food') {

            // Validate food: quantity must be a whole number of pieces.
            if (unit !== 'pcs') {
                return res.status(400).json({
                    success: false,
                    message: 'Surplus food must be recorded in pieces.'
                });
            }

            if (!Number.isInteger(collectedQuantity) || collectedQuantity < 1) {
                return res.status(400).json({
                    success: false,
                    message: 'Enter the number of pieces collected as a whole number.'
                });
            }

            if (
                collectedQuantity > MAX_PIECES ||
                (Number.isFinite(claimedQty) && claimedQty > 0 &&
                    collectedQuantity > claimedQty)
            ) {
                return res.status(400).json({
                    success: false,
                    message: `The quantity cannot be more than the ${claimedQty} pcs claimed.`
                });
            }

        } else {
            return res.status(400).json({
                success: false,
                message: 'Invalid waste type.'
            });
        }

        // Update pickup status in Oracle.
        const update = await execute(
            `UPDATE pickup_record
             SET pickup_status = 'COMPLETED',
                 actual_pickup_time = ${NOW_LOCAL},
                 collector_name = :collector,
                 remarks = :remarks,
                 verified_by_staff_id = :staff
             WHERE pickup_id = :id
               AND pickup_status = 'SCHEDULED'`,
            {
                collector: collector_name?.trim() || null,
                remarks: remarks?.trim() || null,
                staff: staffNumber(staff_id),
                id
            }
        );

        if (update.rowsAffected === 0) {
            return res.status(409).json({
                success: false,
                message: 'This pickup is not waiting for collection.'
            });
        }

        // Update the related claim in MariaDB.
        const found = await execute(
            `SELECT claim_id
             FROM pickup_record
             WHERE pickup_id = :id`,
            { id }
        );

        const claimId = found.rows[0]?.CLAIM_ID;

        const claimUpdated = DEMO_MODE
            ? false
            : await markClaimCompleted(claimId);

        // Send confirmed pickup information to Module 5.
        const tracking = await sendToTracking({
            pickupId: id,
            quantity: collectedQuantity,
            diverted: true
        });

        res.json({
            success: true,
            message: 'Pickup completed.',
            quantity: collectedQuantity,
            quantity_unit: unit,
            claim_updated: claimUpdated,
            tracking
        });

    } catch (error) {
        console.error('Complete error:', error);

        res.status(500).json({
            success: false,
            message: 'Unable to complete the pickup.'
        });
    }
});


// =====================================================
// PATCH /cancel/:id : admin tanda CANCELLED atau MISSED + bebaskan slot
// =====================================================
router.patch('/cancel/:id', staffOnly, async (req, res) => {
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
            pickupId: result.pickupId,
            quantity: 0,
            diverted: false
        });
        }
        res.json({ success: true, message: `Pickup marked as ${status}.`, tracking });
    } catch (error) {
        console.error('Cancel error:', error);
        res.status(500).json({ success: false, message: 'Unable to update the pickup.' });
    }
});

// Peringatan e-mel setiap jam (lihat pickup-reminders.js). Matikan dengan REMINDER_JOB=off dalam .env
require('./pickup-reminders').start({ execute, maria, lower, currentWindow });

// Tanda MISSED secara automatik selepas tetingkap tamat (lihat pickup-auto-missed.js). Matikan dengan AUTO_MISSED_JOB=off
require('./pickup-auto-missed').start({ execute, lower, sendToTracking, NOW_LOCAL, getReleaseClaim: () => router.releaseClaimForMissed });

module.exports = router;
