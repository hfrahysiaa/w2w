// =====================================================
// Tanda MISSED secara automatik untuk pickup yang tidak diambil.
//
// Setiap minit: cari pickup_record berstatus SCHEDULED yang tetingkap (slot_end) sudah tamat
// (ditambah tempoh tangguh), tukar kepada MISSED, dan hantar "Not Diverted" ke modul 5 (Tracking),
// sama seperti butang Missed yang ditekan secara manual.
//
// Tetapan dalam .env (semuanya pilihan):
//   AUTO_MISSED_JOB=off                    matikan kerja ini
//   PICKUP_AUTO_MISSED_GRACE_MINUTES=5     tangguh selepas slot tamat (lalai 5; letak 0 untuk segera)
//   PICKUP_AUTO_MISSED_INTERVAL_SECONDS=60 kekerapan semakan (lalai 60)
//
// Nota: bilangan tempahan slot (current_bookings) TIDAK diubah, supaya sejarah "Places booked" kekal betul.
//
// Bahagian "pulangkan item ke senarai Food/Coffee" dipanggil melalui fungsi pilihan releaseClaim
// (disediakan oleh modul claim). Jika tiada, pickup tetap ditanda MISSED dan amaran dicetak.
// =====================================================

let running = false;
let timer = null;

function start({ execute, lower, sendToTracking, NOW_LOCAL, releaseClaim, getReleaseClaim }) {
    if (process.env.AUTO_MISSED_JOB === 'off') {
        console.log('[auto-missed] Job is OFF (AUTO_MISSED_JOB=off).');
        return;
    }
    if (timer) return;                                   // jangan mula dua kali

    const grace = Math.max(0, Number(process.env.PICKUP_AUTO_MISSED_GRACE_MINUTES ?? 5) || 0);
    const everyMs = Math.max(10, Number(process.env.PICKUP_AUTO_MISSED_INTERVAL_SECONDS ?? 60) || 60) * 1000;
    const reason = 'Auto: not collected before the pickup window closed.';
    let warnedRelease = false;

    async function tick() {
        if (running) return;
        running = true;
        try {
            const due = await execute(
                `SELECT p.pickup_id, p.claim_id
                 FROM pickup_record p
                 JOIN pickup_slot s ON s.slot_id = p.slot_id
                 WHERE p.pickup_status = 'SCHEDULED'
                   AND s.slot_end + NUMTODSINTERVAL(:grace, 'MINUTE') <= ${NOW_LOCAL}`,
                { grace }
            );
            const rows = due.rows.map(lower);
            if (!rows.length) return;

            let marked = 0;
            for (const row of rows) {
                // UPDATE bersyarat: jika staf sempat Verify / Cancel dalam masa yang sama, baris ini tidak berubah
                const update = await execute(
                    `UPDATE pickup_record
                     SET pickup_status = 'MISSED', remarks = :reason
                     WHERE pickup_id = :id AND pickup_status = 'SCHEDULED'`,
                    { reason, id: Number(row.pickup_id) }
                );
                if (!update.rowsAffected) continue;
                marked += 1;

                try {
                    if (typeof sendToTracking === 'function') {
                        await sendToTracking({ pickupId: Number(row.pickup_id), quantity: 0, diverted: false });
                    }
                } catch (error) {
                    console.error(`[auto-missed] Tracking update failed for #PK${row.pickup_id}:`, error.message);
                }

                // getReleaseClaim dibaca setiap kali supaya fungsi yang dipasang kemudian (oleh modul claim) turut dikesan
                const release = typeof getReleaseClaim === 'function' ? getReleaseClaim() : releaseClaim;
                if (typeof release === 'function') {
                    try {
                        await release(Number(row.claim_id), reason);
                    } catch (error) {
                        console.error(`[auto-missed] Could not release the item for claim ${row.claim_id}:`, error.message);
                    }
                } else if (!warnedRelease) {
                    warnedRelease = true;
                    console.warn('[auto-missed] No releaseClaim function is connected: missed items are NOT returned to the listing yet.');
                }
            }
            if (marked) console.log(`[auto-missed] Marked ${marked} pickup(s) as MISSED.`);
        } catch (error) {
            console.error('[auto-missed] Check failed:', error.message);
        } finally {
            running = false;
        }
    }

    setTimeout(tick, 8000);                              // semak sebentar selepas server hidup
    timer = setInterval(tick, everyMs);
    console.log(`[auto-missed] Auto-missed job is ON (grace ${grace} min, checks every ${everyMs / 1000}s).`);
    return tick;
}

module.exports = { start };
