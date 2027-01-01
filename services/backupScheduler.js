
const cron = require('node-cron');
const { createBackup } = require('./databaseBackup');

let scheduledTask = null;

function startBackupScheduler() {
    const enabled =
        String(process.env.BACKUP_SCHEDULE_ENABLED || '').toLowerCase() === 'true';

    if (!enabled) {
        console.log('[backup] Automatic database backup is disabled.');
        return null;
    }

    const expression = process.env.BACKUP_CRON || '0 2 * * *';
    const timezone = process.env.BACKUP_TIMEZONE || 'Asia/Kuala_Lumpur';

    if (!cron.validate(expression)) {
        console.error(`[backup] Invalid BACKUP_CRON expression: ${expression}`);
        return null;
    }

    if (scheduledTask) {
        scheduledTask.stop();
    }

    scheduledTask = cron.schedule(
        expression,
        async () => {
            try {
                const backup = await createBackup({
                    type: 'scheduled',
                    actor: 'Automatic Scheduler'
                });

                console.log(
                    `[backup] Scheduled backup completed: ${backup.filename}`
                );
            } catch (error) {
                console.error(
                    '[backup] Scheduled backup failed:',
                    error.message
                );
            }
        },
        { timezone }
    );

    console.log(
        `[backup] Automatic backup scheduled: ${expression} (${timezone})`
    );

    return scheduledTask;
}

function getSchedulerStatus() {
    const enabled =
        String(process.env.BACKUP_SCHEDULE_ENABLED || '').toLowerCase() === 'true';

    let nextRun = null;

    if (
        enabled &&
        scheduledTask &&
        typeof scheduledTask.getNextRun === 'function'
    ) {
        const nextDate = scheduledTask.getNextRun();

        if (nextDate instanceof Date && !Number.isNaN(nextDate.getTime())) {
            nextRun = nextDate.toISOString();
        }
    }

    return {
        enabled,
        nextRun
    };
}

module.exports = {
    startBackupScheduler,
    getSchedulerStatus
};
