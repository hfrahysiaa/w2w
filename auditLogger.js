const sql = require("mssql");

function getClientIp(req) {
  const forwarded = req?.headers?.["x-forwarded-for"];
  if (forwarded) {
    return String(forwarded).split(",")[0].trim().slice(0, 64);
  }
  return String(req?.ip || req?.socket?.remoteAddress || "").slice(0, 64);
}

function normalizeBranch(branchId) {
  if (branchId === null || branchId === undefined || branchId === "") return null;
  return String(branchId).padStart(2, "0").slice(0, 10);
}

function toSafeInt(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isInteger(n) ? n : null;
}

/**
 * Menulis log audit staf ke dbo.AuditLogs (SQL Server).
 * Tidak merekod Receiver; gagal log tidak sepatutnya merosakkan aliran utama.
 */
async function writeAuditLog(pool, req, entry) {
  try {
    if (!pool || !entry) return;

    const actorRole = entry.actorRole ? String(entry.actorRole).trim() : null;
    if (actorRole && actorRole.toLowerCase() === "receiver") return;

    const request = pool.request();
    const sourceTag = entry.sourceDb ? `[${String(entry.sourceDb).trim()}] ` : "";
    const summaryText = `${sourceTag}${String(entry.summary || "")}`.slice(0, 500);

    const oldValuesPayload =
      entry.oldValues !== undefined && entry.oldValues !== null
        ? entry.oldValues
        : null;

    const newValuesPayload =
      entry.sourceDb || (entry.newValues !== undefined && entry.newValues !== null)
        ? {
            ...(entry.sourceDb ? { sourceDb: String(entry.sourceDb).trim() } : {}),
            ...(entry.newValues && typeof entry.newValues === "object"
              ? entry.newValues
              : entry.newValues !== undefined
              ? { value: entry.newValues }
              : {})
          }
        : null;

    request.input("CreatedAt", sql.DateTime2, new Date(Date.now() + 8 * 60 * 60 * 1000));
    request.input("ActorType", sql.VarChar(20), entry.actorType || "Staff");
    request.input("ActorID", sql.Int, toSafeInt(entry.actorId));
    request.input("ActorName", sql.NVarChar(100), entry.actorName ? String(entry.actorName).slice(0, 100) : null);
    request.input("ActorRole", sql.VarChar(30), actorRole ? actorRole.slice(0, 30) : null);
    request.input("ActorBranchID", sql.VarChar(10), normalizeBranch(entry.actorBranchId));
    request.input("TargetBranchID", sql.VarChar(10), normalizeBranch(entry.targetBranchId));
    request.input("ActionType", sql.VarChar(50), String(entry.actionType || "").slice(0, 50));
    request.input("EntityType", sql.VarChar(50), entry.entityType ? String(entry.entityType).slice(0, 50) : null);
    request.input("EntityID", sql.VarChar(50), entry.entityId ? String(entry.entityId).slice(0, 50) : null);
    request.input("Status", sql.VarChar(20), String(entry.status || "SUCCESS").slice(0, 20));
    request.input("Summary", sql.NVarChar(500), summaryText);
    request.input("OldValues", sql.NVarChar(sql.MAX), oldValuesPayload ? JSON.stringify(oldValuesPayload) : null);
    request.input("NewValues", sql.NVarChar(sql.MAX), newValuesPayload ? JSON.stringify(newValuesPayload) : null);
    request.input("IpAddress", sql.VarChar(64), getClientIp(req));
    request.input("UserAgent", sql.NVarChar(300), String(req?.headers?.["user-agent"] || "").slice(0, 300));

    await request.query(`
      INSERT INTO dbo.AuditLogs (
        CreatedAt, ActorType, ActorID, ActorName, ActorRole, ActorBranchID, TargetBranchID,
        ActionType, EntityType, EntityID, Status, Summary, OldValues, NewValues,
        IpAddress, UserAgent
      )
      VALUES (
        @CreatedAt, @ActorType, @ActorID, @ActorName, @ActorRole, @ActorBranchID, @TargetBranchID,
        @ActionType, @EntityType, @EntityID, @Status, @Summary, @OldValues, @NewValues,
        @IpAddress, @UserAgent
      )
    `);
  } catch (err) {
    console.error("[AuditLogger] Gagal menulis ke dbo.AuditLogs:", err.message, {
      code: err.code,
      actorName: entry?.actorName,
      actionType: entry?.actionType
    });
  }
}

module.exports = { writeAuditLog, normalizeBranch };