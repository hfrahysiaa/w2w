const express = require('express');
const router = express.Router();
const backupService = require('../../../services/databaseBackup');
const backupScheduler = require('../../../services/backupScheduler');

function requireAdmin(req, res, next) {
    const user = req.session?.user;
    const role = String(user?.role || '').trim().toLowerCase();

    if (!user) {
        return res.status(401).json({
            success: false,
            message: 'Please login first.'
        });
    }

    if (role !== 'admin') {
        return res.status(403).json({
            success: false,
            message: 'Administrator access is required.'
        });
    }

    next();
}

router.use(requireAdmin);

function getActor(req) {
    return req.session?.user?.fullName || req.session?.user?.username || 'Admin';
}

router.get('/status', async (req, res) => {
    try {
        const [backups] = await Promise.all([
            backupService.listBackups()
        ]);

        const scheduler = backupScheduler.getSchedulerStatus();

        // Find the latest successfully completed automatic backup.
        const automaticBackups = backups
            .filter(item =>
                item.type === 'scheduled' &&
                item.status === 'completed'
            )
            .sort(
                (a, b) =>
                    new Date(b.createdAt) - new Date(a.createdAt)
            );

        const lastAutomaticBackup = automaticBackups[0] || null;

        return res.json({
            success: true,
            data: {
                ...backupService.getBackupStatus(),
                lastAutomaticBackup: lastAutomaticBackup
                    ? lastAutomaticBackup.createdAt
                    : null,
                nextAutomaticBackup: scheduler.nextRun
            }
        });

    } catch (error) {
        console.error('Backup status error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Unable to load backup status.'
        });
    }
});

// Backup history and recent backup/recovery activity.
router.get('/history', async (req, res) => {
    try {
        const [backups, events] = await Promise.all([
            backupService.listBackups(),
            backupService.listEvents()
        ]);
        return res.json({ success: true, backups, events });
    } catch (error) {
        console.error('Backup history error:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to load backup history.' });
    }
});

// Create a real PostgreSQL custom-format backup.
router.post('/create', async (req, res) => {
    try {
        const backup = await backupService.createBackup({ type: 'manual', actor: getActor(req) });
        return res.status(201).json({ success: true, message: 'Database backup completed.', backup });
    } catch (error) {
        console.error('Manual backup error:', error.message);
        return res.status(500).json({ success: false, message: 'Backup failed. Check the server log and PostgreSQL configuration.' });
    }
});

// Inspect the PostgreSQL archive table of contents.
router.post('/:id/validate', async (req, res) => {
    try {
        const backup = await backupService.validateBackup(req.params.id, getActor(req));
        return res.json({ success: true, message: 'Backup archive passed the archive-list check.', backup });
    } catch (error) {
        console.error('Backup validation error:', error.message);
        return res.status(400).json({ success: false, message: 'Backup validation failed. The file may be missing or unreadable.' });
    }
});

// Download only a backup whose ID exists in the server-side manifest.
router.get('/:id/download', async (req, res) => {
    try {
        const backup = await backupService.getBackupById(req.params.id);
        if (!backup) {
            return res.status(404).json({ success: false, message: 'Backup record not found.' });
        }

        return res.download(backup.filePath, backup.record.filename, error => {
            if (error && !res.headersSent) {
                console.error('Backup download error:', error.message);
                res.status(404).json({ success: false, message: 'Backup file is unavailable.' });
            }
        });
    } catch (error) {
        console.error('Backup download error:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to download backup.' });
    }
});

// Destructive restore requires an exact confirmation phrase from the admin.
router.post('/:id/restore', async (req, res) => {
    if (req.body?.confirmation !== 'RESTORE waste_tracking') {
        return res.status(400).json({
            success: false,
            message: 'Confirmation phrase does not match. No database changes were made.'
        });
    }

    try {
        const result = await backupService.restoreBackup(req.params.id, getActor(req));
        return res.json({
            success: true,
            message: 'Database restore completed.',
            restoredBackup: result.restoredBackup,
            safetyBackup: result.safetyBackup
        });
    } catch (error) {
        console.error('Database restore error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Restore failed. A pre-restore safety backup may have been created; check the backup history and server log.'
        });
    }
});

module.exports = router;
