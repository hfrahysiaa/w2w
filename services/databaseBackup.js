const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');

const BACKUP_DIR = path.resolve(__dirname, '..', 'backups');
const HISTORY_FILE = path.join(BACKUP_DIR, 'backup-history.json');
const DATABASE_NAME = process.env.PG_DATABASE || 'waste_tracking';

function getToolPath(toolName) {
    const executable = process.platform === 'win32' ? `${toolName}.exe` : toolName;
    const configuredBin = process.env.PG_BIN_DIR;

    if (configuredBin) return path.join(configuredBin, executable);

    if (process.platform === 'win32') {
        const standardPath = path.join('C:', 'Program Files', 'PostgreSQL', 'bin', executable);
        if (fs.existsSync(standardPath)) return standardPath;
    }

    return executable;
}

function getPgEnvironment() {
    return {
        ...process.env,
        PGPASSWORD: process.env.PG_PASSWORD || ''
    };
}

function runPgTool(toolName, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(getToolPath(toolName), args, {
            env: getPgEnvironment(),
            windowsHide: true,
            shell: false
        });

        let stderr = '';
        child.stderr.on('data', chunk => {
            stderr += chunk.toString();
        });

        child.on('error', error => {
            reject(new Error(`Unable to start ${toolName}: ${error.message}`));
        });

        child.on('close', code => {
            if (code === 0) return resolve({ stderr });
            reject(new Error(`${toolName} failed with exit code ${code}. ${stderr.trim()}`));
        });
    });
}

async function ensureBackupDirectory() {
    await fs.promises.mkdir(BACKUP_DIR, { recursive: true });
}

async function readHistory() {
    await ensureBackupDirectory();

    try {
        const raw = await fs.promises.readFile(HISTORY_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            backups: Array.isArray(parsed.backups) ? parsed.backups : [],
            events: Array.isArray(parsed.events) ? parsed.events : []
        };
    } catch (error) {
        if (error.code === 'ENOENT') return { backups: [], events: [] };
        throw new Error(`Unable to read backup history: ${error.message}`);
    }
}

async function writeHistory(history) {
    await ensureBackupDirectory();
    const temporaryFile = `${HISTORY_FILE}.tmp`;
    await fs.promises.writeFile(temporaryFile, JSON.stringify(history, null, 2), 'utf8');
    await fs.promises.rename(temporaryFile, HISTORY_FILE);
}

async function addEvent(event) {
    const history = await readHistory();
    history.events.unshift({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        ...event
    });
    history.events = history.events.slice(0, 500);
    await writeHistory(history);
}

function getConnectionArgs() {
    const host = process.env.PG_HOST || 'localhost';
    const port = String(Number(process.env.PG_PORT) || 5432);
    const user = process.env.PG_USER || 'postgres';

    if (!process.env.PG_PASSWORD) {
        throw new Error('PG_PASSWORD is not configured in the server environment.');
    }

    return ['-h', host, '-p', port, '-U', user];
}

async function createBackup({ type = 'manual', actor = 'Admin' } = {}) {
    const id = randomUUID();
    const timestamp = new Date();
    const safeTimestamp = timestamp.toISOString().replace(/[:.]/g, '-');
    const filename = `waste_tracking_${safeTimestamp}_${id.slice(0, 8)}.backup`;
    const finalPath = path.join(BACKUP_DIR, filename);
    const partialPath = `${finalPath}.partial`;

    await ensureBackupDirectory();

    try {
        const args = [
            ...getConnectionArgs(),
            '-d', DATABASE_NAME,
            '-F', 'c',
            '--no-owner',
            '--no-acl',
            '-f', partialPath
        ];

        await runPgTool('pg_dump', args);
        await fs.promises.rename(partialPath, finalPath);
        const stats = await fs.promises.stat(finalPath);

        const record = {
            id,
            filename,
            database: DATABASE_NAME,
            type,
            createdAt: timestamp.toISOString(),
            createdBy: actor,
            sizeBytes: stats.size,
            status: 'completed',
            validationStatus: 'not_checked'
        };

        const history = await readHistory();
        history.backups.unshift(record);
        await writeHistory(history);
        await addEvent({
            action: 'BACKUP_CREATED',
            status: 'SUCCESS',
            actor,
            backupId: id,
            details: `Created ${type} backup for ${DATABASE_NAME}.`
        });

        return record;
    } catch (error) {
        await fs.promises.rm(partialPath, { force: true }).catch(() => {});
        await addEvent({
            action: 'BACKUP_CREATED',
            status: 'FAILED',
            actor,
            backupId: id,
            details: error.message
        }).catch(() => {});
        throw error;
    }
}

async function getBackupById(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
    const history = await readHistory();
    const record = history.backups.find(item => item.id === id);
    if (!record) return null;

    // Resolve only a filename generated and stored by this service.
    if (typeof record.filename !== 'string' || path.basename(record.filename) !== record.filename) {
        return null;
    }

    const filePath = path.resolve(BACKUP_DIR, record.filename);
    if (path.dirname(filePath) !== BACKUP_DIR) return null;
    return { record, filePath };
}

async function listBackups() {
    const history = await readHistory();
    return history.backups;
}

async function listEvents() {
    const history = await readHistory();
    return history.events;
}

async function validateBackup(id, actor = 'Admin') {
    const backup = await getBackupById(id);
    if (!backup) throw new Error('Backup record not found.');

    try {
        await fs.promises.access(backup.filePath, fs.constants.R_OK);
        await runPgTool('pg_restore', ['--list', backup.filePath]);

        const history = await readHistory();
        const record = history.backups.find(item => item.id === id);
        record.validationStatus = 'valid';
        record.validatedAt = new Date().toISOString();
        await writeHistory(history);
        await addEvent({
            action: 'BACKUP_VALIDATED', status: 'SUCCESS', actor,
            backupId: id, details: 'Archive table of contents was read successfully.'
        });
        return record;
    } catch (error) {
        const history = await readHistory();
        const record = history.backups.find(item => item.id === id);
        if (record) {
            record.validationStatus = 'invalid';
            record.validatedAt = new Date().toISOString();
            await writeHistory(history);
        }
        await addEvent({
            action: 'BACKUP_VALIDATED', status: 'FAILED', actor,
            backupId: id, details: error.message
        }).catch(() => {});
        throw error;
    }
}

async function restoreBackup(id, actor = 'Admin') {
    const backup = await getBackupById(id);
    if (!backup) throw new Error('Backup record not found.');

    const stats = await fs.promises.stat(backup.filePath).catch(() => null);
    if (!stats || !stats.isFile()) throw new Error('Backup file is missing.');

    // Always validate the archive before making changes to the live database.
    await validateBackup(id, actor);

    // Create a fresh safety backup of the current database before restoring.
    const safetyBackup = await createBackup({ type: 'pre_restore_safety', actor });

    try {
        const args = [
            ...getConnectionArgs(),
            '--clean',
            '--if-exists',
            '--no-owner',
            '--no-acl',
            '--exit-on-error',
            '-d', DATABASE_NAME,
            backup.filePath
        ];

        await runPgTool('pg_restore', args);
        await addEvent({
            action: 'DATABASE_RESTORED', status: 'SUCCESS', actor,
            backupId: id,
            details: `Restored ${DATABASE_NAME} from ${backup.record.filename}. Safety backup: ${safetyBackup.filename}.`
        });
        return { restoredBackup: backup.record, safetyBackup };
    } catch (error) {
        await addEvent({
            action: 'DATABASE_RESTORED', status: 'FAILED', actor,
            backupId: id,
            details: `${error.message} Safety backup created: ${safetyBackup.filename}.`
        }).catch(() => {});
        throw error;
    }
}

function getBackupStatus() {
    return {
        database: DATABASE_NAME,
        backupDirectory: BACKUP_DIR,
        pgDump: getToolPath('pg_dump'),
        pgRestore: getToolPath('pg_restore'),
        scheduleEnabled: String(process.env.BACKUP_SCHEDULE_ENABLED || '').toLowerCase() === 'true',
        schedule: process.env.BACKUP_CRON || '0 2 * * *',
        timezone: process.env.BACKUP_TIMEZONE || 'Asia/Kuala_Lumpur'
    };
}

module.exports = {
    BACKUP_DIR,
    createBackup,
    listBackups,
    listEvents,
    getBackupById,
    validateBackup,
    restoreBackup,
    getBackupStatus,
    addEvent
};
