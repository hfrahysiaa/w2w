const sql = require("mssql");

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return String(forwarded).split(",")[0].trim().slice(0, 64);
  }
  return String(req.ip || req.socket?.remoteAddress || "").slice(0, 64);
}

function normalizeBranch(branchId) {
  if (branchId === null || branchId === undefined || branchId === "") return null;
  return String(branchId).padStart(2, "0").slice(0, 10);
}

/**
 * Menulis log audit staf ke dbo.AuditLogs (SQL Server).
 * Tidak merekod Receiver; gagal log tidak sepatutnya merosakkan aliran utama.
 */
async function writeAuditLog(pool, req, entry) {
  try {
    if (!pool || !entry) return;

    const actorRole = entry.actorRole ? String(entry.actorRole) : null;
    if (actorRole && actorRole.toLowerCase() === "receiver") return;

    const request = pool.request();
    request.input("ActorType", sql.VarChar(20), entry.actorType || "Staff");
    request.input("ActorID", sql.Int, entry.actorId ?? null);
    request.input("ActorName", sql.VarChar(100), entry.actorName ? String(entry.actorName).slice(0, 100) : null);
    request.input("ActorRole", sql.VarChar(30), actorRole ? actorRole.slice(0, 30) : null);
    request.input("ActorBranchID", sql.VarChar(10), normalizeBranch(entry.actorBranchId));
    request.input("TargetBranchID", sql.VarChar(10), normalizeBranch(entry.targetBranchId));
    request.input("ActionType", sql.VarChar(50), String(entry.actionType).slice(0, 50));
    request.input("EntityType", sql.VarChar(50), entry.entityType ? String(entry.entityType).slice(0, 50) : null);
    request.input("EntityID", sql.VarChar(50), entry.entityId ? String(entry.entityId).slice(0, 50) : null);
    request.input("Status", sql.VarChar(20), (entry.status || "SUCCESS").slice(0, 20));
    request.input("Summary", sql.NVarChar(500), String(entry.summary || "").slice(0, 500));
    request.input(
      "OldValues",
      sql.NVarChar(sql.MAX),
      entry.oldValues !== undefined && entry.oldValues !== null
        ? JSON.stringify(entry.oldValues)
        : null
    );
    request.input(
      "NewValues",
      sql.NVarChar(sql.MAX),
      entry.newValues !== undefined && entry.newValues !== null
        ? JSON.stringify(entry.newValues)
        : null
    );
    request.input("IpAddress", sql.VarChar(64), getClientIp(req));
    request.input("UserAgent", sql.NVarChar(300), String(req.headers["user-agent"] || "").slice(0, 300));

    await request.query(`
      INSERT INTO dbo.AuditLogs (
        ActorType, ActorID, ActorName, ActorRole, ActorBranchID, TargetBranchID,
        ActionType, EntityType, EntityID, Status, Summary, OldValues, NewValues,
        IpAddress, UserAgent
      )
      VALUES (
        @ActorType, @ActorID, @ActorName, @ActorRole, @ActorBranchID, @TargetBranchID,
        @ActionType, @EntityType, @EntityID, @Status, @Summary, @OldValues, @NewValues,
        @IpAddress, @UserAgent
      )
    `);
  } catch (err) {
    console.error("[AuditLogger] Gagal menulis ke dbo.AuditLogs:", err.message);
  }
}

module.exports = { writeAuditLog, normalizeBranch };