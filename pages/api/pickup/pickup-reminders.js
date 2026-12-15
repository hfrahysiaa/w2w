// =====================================================
// Peringatan e-mel untuk receiver semasa tetingkap pickup dibuka.
//  - E-mel pertama: apabila tetingkap mula dibuka
//  - E-mel susulan: setiap REMINDER_INTERVAL_MINUTES (lalai 60 minit) sehingga tetingkap tamat
//  - E-mel terakhir: 30 minit sebelum tutup
// Hanya receiver yang masih ada urusan dihubungi: claim belum ditempah ATAU pickup belum diambil.
//
// Tetapan dalam .env (jangan commit .env):
//   SMTP_HOST, SMTP_PORT (587/465), SMTP_SECURE (true untuk 465), SMTP_USER, SMTP_PASS, MAIL_FROM
//   RECEIVER_EMAIL_COLUMN   nama lajur e-mel dalam jadual Receiver (lalai: Email)
//   REMINDER_INTERVAL_MINUTES  lalai 60 (letak 2 untuk menguji)
//   REMINDER_DRY_RUN=true   hanya cetak e-mel dalam terminal, tidak hantar
//   REMINDER_JOB=off        matikan kerja ini
// Tanpa tetapan SMTP, e-mel hanya dicetak dalam terminal (dry run).
// =====================================================

const sent = new Map();          // `${slot}:${receiver}` -> { lastAt, finalSent }
const warnedNoEmail = new Set();
let transport = null;
let dryRun = true;

function setupMail() {
    dryRun = process.env.REMINDER_DRY_RUN === 'true' || !process.env.SMTP_HOST;
    if (dryRun) return;
    try {
        const nodemailer = require('nodemailer');
        transport = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: Number(process.env.SMTP_PORT || 587),
            secure: process.env.SMTP_SECURE === 'true',
            auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
        });
    } catch (error) {
        console.warn('[reminders] nodemailer is not installed (npm install nodemailer). Using dry run.');
        dryRun = true;
    }
}

async function deliver(to, subject, text) {
    if (dryRun || !transport) {
        console.log(`[reminders] (dry run) to ${to}\n  subject: ${subject}\n  ${text.replace(/\n/g, '\n  ')}`);
        return;
    }
    await transport.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text });
}

const timeText = iso => {
    const d = new Date(iso);
    if (d.getHours() === 0 && d.getMinutes() === 0) return '12:00 AM';
    return d.toLocaleTimeString('en-MY', { hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase();
};

function compose(kind, name, win, toBook, toCollect) {
    const until = timeText(win.slot_end) === '12:00 AM' ? '12:00 AM (midnight)' : timeText(win.slot_end);
    const lines = [`Hello ${name},`, ''];
    if (kind === 'OPEN') lines.push(`The Waste2Worth pickup window is now open at ${win.branch_name}. You can collect until ${until}.`);
    else if (kind === 'FINAL') lines.push(`Last reminder: the pickup window at ${win.branch_name} closes in about ${win.minutes_left} minutes (${until}).`);
    else lines.push(`Reminder: the pickup window at ${win.branch_name} is still open until ${until}.`);

    lines.push('');
    if (toBook > 0) lines.push(`- ${toBook} reserved item(s) are waiting. Log in, open Get Pickup QR and tap "Get my pickup QR".`);
    if (toCollect > 0) lines.push(`- ${toCollect} item(s) are ready. Show your QR code at the hub before the window ends.`);
    lines.push('', 'Items that are not collected in time will be released. Thank you for helping reduce waste!', '', 'Waste2Worth');

    const subject = kind === 'OPEN' ? 'Pickup is open now | Waste2Worth'
        : kind === 'FINAL' ? "Last reminder: don't forget to collect | Waste2Worth"
        : "Don't forget to collect your items | Waste2Worth";
    return { subject, text: lines.join('\n') };
}

async function tick({ execute, maria, lower, currentWindow }) {
    const win = await currentWindow();
    if (!win || !win.is_started) return;

    const intervalMs = Math.max(Number(process.env.REMINDER_INTERVAL_MINUTES || 60), 1) * 60000;
    const emailColumn = (process.env.RECEIVER_EMAIL_COLUMN || 'Email').replace(/[^A-Za-z0-9_]/g, '');

    // Oracle: pickup aktif dan jumlah SCHEDULED bagi setiap receiver
    const records = (await execute(
        `SELECT claim_id, receiver_id, pickup_status FROM pickup_record
         WHERE pickup_status IN ('SCHEDULED', 'COMPLETED')`
    )).rows.map(lower);
    const activeClaims = new Set(records.map(r => Number(r.claim_id)));
    const scheduledBy = {};
    records.filter(r => r.pickup_status === 'SCHEDULED')
        .forEach(r => { scheduledBy[r.receiver_id] = (scheduledBy[r.receiver_id] || 0) + 1; });

    // MariaDB: claim Reserved bersama e-mel receiver
    const [claims] = await maria.query(
        `SELECT c.ClaimID, c.ReceiverID, r.ReceiverName, r.${emailColumn} AS Email
         FROM Claim c JOIN Receiver r ON r.ReceiverID = c.ReceiverID
         WHERE c.ClaimStatus = 'Reserved'`
    );

    const receivers = new Map();
    claims.forEach(c => {
        const entry = receivers.get(c.ReceiverID) || { name: c.ReceiverName, email: c.Email, toBook: 0 };
        if (!activeClaims.has(Number(c.ClaimID))) entry.toBook += 1;
        receivers.set(c.ReceiverID, entry);
    });

    const now = Date.now();
    for (const [rid, info] of receivers) {
        const toCollect = scheduledBy[rid] || 0;
        if (info.toBook === 0 && toCollect === 0) continue;

        if (!info.email) {
            if (!warnedNoEmail.has(rid)) {
                warnedNoEmail.add(rid);
                console.warn(`[reminders] Receiver #${rid} has no email address, skipped.`);
            }
            continue;
        }

        const key = `${win.slot_id}:${rid}`;
        const state = sent.get(key);
        let kind = null;
        if (!state) kind = 'OPEN';
        else if (Number(win.minutes_left) <= 30 && !state.finalSent) kind = 'FINAL';
        else if (now - state.lastAt >= intervalMs) kind = 'REMIND';
        if (!kind) continue;

        const { subject, text } = compose(kind, info.name, win, info.toBook, toCollect);
        try {
            await deliver(info.email, subject, text);
            sent.set(key, { lastAt: now, finalSent: kind === 'FINAL' || (state && state.finalSent) || false });
        } catch (error) {
            console.error(`[reminders] Failed to email receiver #${rid}:`, error.message);
        }
    }
}

function start(deps) {
    if (process.env.REMINDER_JOB === 'off') return;
    setupMail();
    console.log(`[reminders] Hourly pickup reminders are ON (${dryRun ? 'dry run: emails are printed here' : 'sending by email'}).`);

    let running = false;
    const run = async () => {
        if (running) return;
        running = true;
        try { await tick(deps); }
        catch (error) { console.error('[reminders] check failed:', error.message); }
        finally { running = false; }
    };
    setTimeout(run, 15000);
    setInterval(run, 60000);
}

module.exports = { start, tick, compose };
