const express = require('express');
const { sql, poolPromise } = require('./db');

const router = express.Router();

// Hanya Admin sahaja boleh akses API Audit Trail (aktifkan semula sebelum penilaian BITU3923)
function requireAdmin(req, res, next) {
  const user = req.session?.user;
  if (!user) {
    return res.status(401).json({ success: false, message: 'Please login first.' });
  }
  if (String(user.role || '').trim().toLowerCase() !== 'admin') {
    return res.status(403).json({ success: false, message: 'Admin access only.' });
  }
  next();
}

// GET /api/audit-logs?role=All|BranchStaff|HubStaff|Admin&search=&dateFrom=&dateTo=&actionType=
router.get('/audit-logs', async (req, res) => {
  try {
    const pool = await poolPromise;
    const {
      role = 'All',
      search = '',
      dateFrom = '',
      dateTo = '',
      actionType = '',
      exportCsv = ''
    } = req.query;

    const request = pool.request();
    const where = ["ISNULL(ActorRole, '') <> 'receiver'"];

    const normalizedRole = String(role).trim().toLowerCase();
    if (normalizedRole === 'branchstaff') {
      where.push("LOWER(ISNULL(ActorRole, '')) = 'branchstaff'");
    } else if (normalizedRole === 'hubstaff') {
      where.push("LOWER(ISNULL(ActorRole, '')) IN ('hubstaff', 'qualitycheckstaff')");
    } else if (normalizedRole === 'admin') {
      where.push("LOWER(ISNULL(ActorRole, '')) = 'admin'");
    }

    if (String(actionType).trim()) {
      request.input('ActionType', sql.VarChar(50), String(actionType).trim());
      where.push('ActionType = @ActionType');
    }

    if (String(dateFrom).trim()) {
      request.input('DateFrom', sql.Date, String(dateFrom).trim());
      where.push('CAST(CreatedAt AS DATE) >= @DateFrom');
    }

    if (String(dateTo).trim()) {
      request.input('DateTo', sql.Date, String(dateTo).trim());
      where.push('CAST(CreatedAt AS DATE) <= @DateTo');
    }

    if (String(search).trim()) {
      request.input('Search', sql.NVarChar(120), `%${String(search).trim()}%`);
      where.push(`(
        ISNULL(ActorName, '') LIKE @Search OR
        ISNULL(ActorRole, '') LIKE @Search OR
        ISNULL(ActionType, '') LIKE @Search OR
        ISNULL(Summary, '') LIKE @Search OR
        ISNULL(ActorBranchID, '') LIKE @Search
      )`);
    }

    const whereSql = 'WHERE ' + where.join(' AND ');

    const logsResult = await request.query(`
      SELECT TOP 500
        AuditID,
        CONVERT(varchar(23), CreatedAt, 126) AS CreatedAt,
        CONVERT(varchar(19), CreatedAt, 120) + '+08:00' AS CreatedAt_KL,
        ActorType,
        ActorID,
        ActorName,
        ActorRole,
        ActorBranchID,
        TargetBranchID,
        ActionType,
        EntityType,
        EntityID,
        Status,
        Summary,
        IpAddress,
        UserAgent
      FROM dbo.AuditLogs
      ${whereSql}
      ORDER BY AuditID DESC
    `);

    if (String(exportCsv).toLowerCase() === 'true') {
      const headers = [
        'AuditID', 'CreatedAt_KL', 'ActorName', 'ActorRole', 'ActorBranchID',
        'ActionType', 'Status', 'Summary', 'IpAddress'
      ];
      const escapeCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = [
        headers.join(','),
        ...logsResult.recordset.map((r) =>
          headers.map((h) => escapeCsv(r[h])).join(',')
        )
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="waste2worth-audit-logs.csv"');
      return res.send(lines.join('\n'));
    }

    const statsResult = await pool.request().query(`
      SELECT
        COUNT(*) AS totalLogs,
        SUM(
          CASE
            WHEN CAST(CreatedAt AS DATE) = CAST(DATEADD(HOUR, 8, GETUTCDATE()) AS DATE)
            THEN 1 ELSE 0
          END
        ) AS todayLogs,
        COUNT(DISTINCT ActionType) AS uniqueActions,
        SUM(CASE WHEN Status IN ('DENIED', 'ALERT') OR ActionType = 'AUTH_DENIED_SCOPE' THEN 1 ELSE 0 END) AS securityAlerts
      FROM dbo.AuditLogs
      WHERE ISNULL(ActorRole, '') <> 'receiver'
    `);

    return res.json({
      success: true,
      stats: statsResult.recordset[0] || {
        totalLogs: 0,
        todayLogs: 0,
        uniqueActions: 0,
        securityAlerts: 0
      },
      logs: logsResult.recordset
    });
  } catch (err) {
    console.error('GET /api/audit-logs error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load audit logs.' });
  }
});

module.exports = router;