const express = require('express');
const router = express.Router();

const { sql, poolPromise } = require('../../../db');
const mariaDB = require('../../../mariaDB');

const multer = require('multer');
const path = require('path');
const fs = require('fs');

// ===================================
// IMAGE UPLOAD SETTINGS
// ===================================

const uploadFolder = path.join(__dirname, '../../../public/uploads');

if (!fs.existsSync(uploadFolder)) {
    fs.mkdirSync(uploadFolder, { recursive: true });
}

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadFolder);
    },

    filename: function (req, file, cb) {
        const ext = path.extname(file.originalname).toLowerCase();
        const filename = `food-${Date.now()}${ext}`;

        cb(null, filename);
    }
});

const upload = multer({
    storage: storage,

    limits: {
        fileSize: 5 * 1024 * 1024
    },

    fileFilter: function (req, file, cb) {
        const allowedTypes = [
            'image/jpeg',
            'image/png',
            'image/webp'
        ];

        if (allowedTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Only JPG, JPEG, PNG and WEBP images are allowed.'));
        }
    }
});

// ===================================
// AUTO FOOD PHOTO MAPPING
// ===================================

const AUTO_FOOD_PHOTOS = {
    'chocolate croissant': '/uploads/croissant chocolate.jpg',
    'pavlova': '/uploads/pavlova.webp',
    'biscoff cheesecake': '/uploads/Biscoff Cheesecake.jpg',
    'tiramisu donut': '/uploads/Tiramisu Donut.jpg',
    'strawberry donut': '/uploads/Strawberry Donut.jpg',
    'almond croissant': '/uploads/Almond Croissant.jpg',
    'blueberry muffin': '/uploads/Blueberry Muffins.jpg',
    'cinnamon roll': '/uploads/Cinnamon Role.jpg',
    'chocolate eclair': '/uploads/Chocolate Eclair.jpg',
    'matcha cheesecake': '/uploads/Matcha Cheesecake.jpg',
    'used coffee grounds': '/uploads/Coffee Ground.jpg',
    'coffee ground': '/uploads/Coffee Ground.jpg',
    'sandwich': '/uploads/food-1795441417073.jpg'
};

function resolveFoodPhoto(file, bodyFoodPhoto, foodName) {
    if (file && file.filename) {
        return '/uploads/' + file.filename;
    }
    if (bodyFoodPhoto && String(bodyFoodPhoto).trim() !== '') {
        return String(bodyFoodPhoto).trim();
    }
    const key = String(foodName || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();

    for (const [name, photoPath] of Object.entries(AUTO_FOOD_PHOTOS)) {
        if (key.includes(name)) return photoPath;
    }
    return null;
}

// ===================================
// HELPER: CONVERT DATETIME
// ===================================

function convertDate(value) {
    if (!value) return null;

    const date = new Date(value);

    if (isNaN(date.getTime())) {
        throw new Error('Invalid date or time provided.');
    }

    return date;
}

// ===================================
// SYNCHRONISATION FUNCTION
// SQL Server -> MariaDB
// ===================================

async function syncFoodListingToMariaDB(foodId = null) {
    try {
        const pool = await poolPromise;
        const request = pool.request();

        let query = `
            SELECT 
                FoodID, FoodName, FoodCategory, Quantity, 
                FoodSafetyTag, AllergenInfo, FoodPhoto, 
                PreparationDateTime, ExpiryDateTime, LastPickupTime,
                FoodStatus, QualityID, StaffID
            FROM Surplus_Food_Listing
        `;

        if (foodId) {
            query += ` WHERE FoodID = @FoodID`;
            request.input('FoodID', sql.Int, foodId);
        }

        const result = await request.query(query);
        const rows = result.recordset;

        if (!rows || rows.length === 0) return;

        const upsertSql = `
            INSERT INTO Surplus_Food_Listing (
                FoodID, FoodName, FoodCategory, Quantity,
                FoodSafetyTag, AllergenInfo, FoodPhoto,
                PreparationDateTime, ExpiryDateTime, LastPickupTime,
                FoodStatus, QualityID, StaffID
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                FoodName = VALUES(FoodName),
                FoodCategory = VALUES(FoodCategory),
                Quantity = VALUES(Quantity),
                FoodSafetyTag = VALUES(FoodSafetyTag),
                AllergenInfo = VALUES(AllergenInfo),
                FoodPhoto = VALUES(FoodPhoto),
                PreparationDateTime = VALUES(PreparationDateTime),
                ExpiryDateTime = VALUES(ExpiryDateTime),
                LastPickupTime = VALUES(LastPickupTime),
                FoodStatus = VALUES(FoodStatus),
                QualityID = VALUES(QualityID),
                StaffID = VALUES(StaffID)
        `;

        for (const row of rows) {
            await mariaDB.query(upsertSql, [
                row.FoodID,
                row.FoodName,
                row.FoodCategory,
                row.Quantity,
                row.FoodSafetyTag,
                row.AllergenInfo,
                row.FoodPhoto,
                row.PreparationDateTime,
                row.ExpiryDateTime,
                row.LastPickupTime,
                row.FoodStatus,
                row.QualityID,
                row.StaffID
            ]);
        }
    } catch (err) {
        console.error('Sync SQL Server -> MariaDB failed:', err);
        throw err;
    }
}

// Manual trigger route to force a full sync if needed
router.post('/sync', async (req, res) => {
    try {
        await syncFoodListingToMariaDB();
        res.json({
            success: true,
            message: 'All food listings synced to MariaDB.'
        });
    } catch (err) {
        res.status(500).json({
            success: false,
            message: 'Synchronisation failed.',
            error: err.message
        });
    }
});

function formatSqlWallClock(value) {
    if (!value) return null;
    if (value instanceof Date) {
        const y = value.getUTCFullYear();
        const m = String(value.getUTCMonth() + 1).padStart(2, '0');
        const d = String(value.getUTCDate()).padStart(2, '0');
        const hh = String(value.getUTCHours()).padStart(2, '0');
        const mm = String(value.getUTCMinutes()).padStart(2, '0');
        const ss = String(value.getUTCSeconds()).padStart(2, '0');
        return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
    }
    return String(value).trim().replace('T', ' ').replace(/(?:Z|[+-]\d{2}:?\d{2})$/i, '');
}


// ===================================
// SURPLUS TRACKING (SQL Server + MariaDB claim)
// ===================================

router.get('/tracking', async (req, res) => {
    try {
        const pool = await poolPromise;

        const sqlResult = await pool.request().query(`
            SELECT
                sfl.FoodID,
                sfl.FoodName,
                sfl.FoodCategory,
                sfl.Quantity,
                sfl.LastPickupTime,
                sfl.FoodStatus,
                sfl.QualityID,
                sfl.StaffID,
                sfl.PostDateTime,
                qc.CheckDateTime AS QCDateTime
            FROM Surplus_Food_Listing sfl
            LEFT JOIN Quality_Check qc
                ON sfl.QualityID = qc.QualityID
            ORDER BY sfl.FoodID DESC
        `);

        const sqlRows = sqlResult.recordset || [];
        if (sqlRows.length === 0) {
            return res.json({ success: true, data: [] });
        }

        const foodIds = sqlRows.map(r => Number(r.FoodID)).filter(Number.isInteger);
        const placeholders = foodIds.map(() => '?').join(',');

        const [mariaRows] = await mariaDB.query(
            `
            SELECT
                FoodID,
                MAX(
                    CASE
                        WHEN ClaimStatus = 'Completed' THEN COALESCE(StatusUpdatedAt, ClaimTimestamp)
                        ELSE ClaimTimestamp
                    END
                ) AS CollectDateTime
            FROM claim
            WHERE WasteType = 'Surplus_Food'
              AND FoodID IN (${placeholders})
            GROUP BY FoodID
            `,
            foodIds
        );

        const collectMap = new Map(
            mariaRows.map(row => [Number(row.FoodID), row.CollectDateTime || null])
        );

        const data = sqlRows.map(row => ({
            FoodID: row.FoodID,
            FoodName: row.FoodName,
            FoodCategory: row.FoodCategory,
            Quantity: row.Quantity,
            LastPickupTime: formatSqlWallClock(row.LastPickupTime),
            FoodStatus: row.FoodStatus,
            QualityID: row.QualityID,
            StaffID: row.StaffID,
            QCDateTime: formatSqlWallClock(row.QCDateTime),
            PostDateTime: formatSqlWallClock(row.PostDateTime),
            CollectDateTime: collectMap.get(Number(row.FoodID)) || null
        }));

        res.json({ success: true, data });
    } catch (err) {
        console.error('Error retrieving surplus tracking:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve surplus tracking data.'
        });
    }
});

// ===================================
// STAFF: GET ALL FOOD LISTINGS (MariaDB)
// ===================================

router.get('/all', async (req, res) => {
    try {
        const [rows] = await mariaDB.query(`
            SELECT *
            FROM Surplus_Food_Listing
            ORDER BY FoodID DESC
        `);

        res.json({
            success: true,
            data: rows
        });
    } catch (err) {
        console.error('Error retrieving all food from MariaDB:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve all food listings'
        });
    }
});

// ===================================
// YOU: CUSTOMER FOOD LISTING (MariaDB)
// ===================================

router.get('/', async (req, res) => {
    try {
        const [rows] = await mariaDB.query(`
            SELECT *
            FROM Surplus_Food_Listing
            WHERE Quantity > 0 AND FoodStatus = 'Non-Expired'
            ORDER BY FoodID DESC
        `);

        res.json({
            success: true,
            data: rows
        });

    } catch (err) {
        console.error('Error retrieving food from MariaDB:', err);

        res.status(500).json({
            success: false,
            message: 'Failed to retrieve surplus listings'
        });
    }
});

// ===================================
// GET FOOD MENU CATALOG (SQL Server)
// ===================================

router.get('/food-menu', async (req, res) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request().query(`
            SELECT
                MenuID,
                FoodName,
                FoodCategory,
                Unit,
                MenuStatus,
                WeightPerPieceKg,
                AllergenInfo
            FROM dbo.Food_Menu
            ORDER BY MenuID ASC
        `);

        res.json({
            success: true,
            data: result.recordset
        });
    } catch (err) {
        console.error('Error retrieving Food_Menu:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve Food_Menu.'
        });
    }
});

router.get('/:id', async (req, res) => {
    try {
        const foodId = Number(req.params.id);

        if (!Number.isInteger(foodId)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid Food ID'
            });
        }

        const [rows] = await mariaDB.query(
            `SELECT * FROM Surplus_Food_Listing WHERE FoodID = ?`,
            [foodId]
        );

        if (rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Food listing not found'
            });
        }

        res.json({
            success: true,
            data: rows[0]
        });

    } catch (err) {
        console.error('Error retrieving food from MariaDB:', err);

        res.status(500).json({
            success: false,
            message: 'Failed to retrieve food listing'
        });
    }
});

// ===================================
// GROUPMATE: POST NEW FOOD LISTING (SQL Server)
// ===================================

router.post(
    '/',
    (req, res, next) => {
        upload.single('FoodPhoto')(req, res, (err) => {
            if (err) {
                return res.status(400).json({
                    success: false,
                    message: err.message
                });
            }

            next();
        });
    },

    async (req, res) => {
        try {
            const {
                FoodName,
                FoodCategory,
                FoodSafetyTag,
                AllergenInfo,
                FoodPhoto,
                PreparationDateTime,
                ExpiryDateTime,
                LastPickupTime,
                QualityID,
                StaffID,
                WeightPerPiece,
                QuantityUnit
            } = req.body;

            if (!FoodName || !FoodCategory || !QualityID || !StaffID) {
                return res.status(400).json({
                    success: false,
                    message: 'Please provide all required fields.'
                });
            }

            const foodPhoto = resolveFoodPhoto(req.file, FoodPhoto, FoodName);

            if (!foodPhoto) {
                return res.status(400).json({
                    success: false,
                    message: 'Please provide or upload a food photo.'
                });
            }

            const qualityID = Number(QualityID);
            const staffID = Number(StaffID);

            if (!Number.isInteger(qualityID) || !Number.isInteger(staffID)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid Quality ID or Staff ID.'
                });
            }

            const pool = await poolPromise;

            const duplicate = await pool.request()
                .input('QualityID', sql.Int, qualityID)
                .query(`
                    SELECT FoodID
                    FROM Surplus_Food_Listing
                    WHERE QualityID = @QualityID
                `);

            if (duplicate.recordset.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: 'This Quality Check has already been used for a food listing.'
                });
            }

            const quality = await pool.request()
                .input('QualityID', sql.Int, qualityID)
                .query(`
                    SELECT *
                    FROM Quality_Check
                    WHERE QualityID = @QualityID
                `);

            if (quality.recordset.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Quality Check record not found.'
                });
            }

            const check = quality.recordset[0];

            const qualityStatus = String(check.QualityStatus)
                .trim()
                .toLowerCase();

            if (
                qualityStatus !== 'passed' &&
                qualityStatus !== 'partially passed'
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Only Passed or Partially Passed records can be posted.'
                });
            }

            if (Number(check.QuantityPassed) <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'No passed quantity available.'
                });
            }

            if (
                String(check.ItemName).trim().toLowerCase() !==
                    String(FoodName).trim().toLowerCase() ||
                String(check.Category).trim().toLowerCase() !==
                    String(FoodCategory).trim().toLowerCase()
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Food details do not match Quality Check record.'
                });
            }

            const preparationDate = convertDate(PreparationDateTime);
            const expiryDate = convertDate(ExpiryDateTime);
            const lastPickupDate = convertDate(LastPickupTime) || expiryDate;

            if (
                expiryDate &&
                preparationDate &&
                expiryDate < preparationDate
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Expiry date cannot be earlier than preparation date.'
                });
            }

            if (
                lastPickupDate &&
                preparationDate &&
                lastPickupDate < preparationDate
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Last pickup time cannot be earlier than preparation date.'
                });
            }

            if (
                lastPickupDate &&
                expiryDate &&
                lastPickupDate > expiryDate
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Last pickup time cannot be later than expiry date.'
                });
            }

            const weightPerPiece =
                WeightPerPiece !== undefined &&
                WeightPerPiece !== null &&
                WeightPerPiece !== '' &&
                Number.isFinite(Number(WeightPerPiece))
                    ? Number(WeightPerPiece)
                    : null;

            const result = await pool.request()
                .input('FoodName', sql.VarChar(255), FoodName)
                .input('FoodCategory', sql.VarChar(100), FoodCategory)
                .input('Quantity', sql.Decimal(10, 2), check.QuantityPassed)
                .input('FoodSafetyTag', sql.VarChar(100), FoodSafetyTag || null)
                .input('AllergenInfo', sql.VarChar(500), AllergenInfo || null)
                .input('FoodPhoto', sql.VarChar(500), foodPhoto)
                .input('PreparationDateTime', sql.DateTime, preparationDate)
                .input('ExpiryDateTime', sql.DateTime, expiryDate)
                .input('LastPickupTime', sql.DateTime, lastPickupDate)
                .input('QualityID', sql.Int, qualityID)
                .input('StaffID', sql.Int, staffID)
                .input('WeightPerPiece', sql.Decimal(10, 3), weightPerPiece)
                .input('QuantityUnit', sql.VarChar(10), QuantityUnit || 'PCS')
                .query(`
                    DECLARE @InsertedRows TABLE (
                        FoodID INT,
                        FoodName VARCHAR(100),
                        FoodCategory VARCHAR(50),
                        Quantity DECIMAL(9, 2),
                        FoodSafetyTag VARCHAR(100),
                        AllergenInfo VARCHAR(255),
                        FoodPhoto VARCHAR(500),
                        PreparationDateTime DATETIME,
                        ExpiryDateTime DATETIME,
                        LastPickupTime DATETIME2,
                        FoodStatus VARCHAR(30),
                        QualityID INT,
                        StaffID INT,
                        PostDateTime DATETIME,
                        WeightPerPiece DECIMAL(9, 3),
                        QuantityUnit VARCHAR(10)
                    );

                    INSERT INTO Surplus_Food_Listing (
                        FoodName,
                        FoodCategory,
                        Quantity,
                        FoodSafetyTag,
                        AllergenInfo,
                        FoodPhoto,
                        PreparationDateTime,
                        ExpiryDateTime,
                        LastPickupTime,
                        FoodStatus,
                        QualityID,
                        StaffID,
                        PostDateTime,
                        WeightPerPiece,
                        QuantityUnit
                    )
                    OUTPUT
                        INSERTED.FoodID,
                        INSERTED.FoodName,
                        INSERTED.FoodCategory,
                        INSERTED.Quantity,
                        INSERTED.FoodSafetyTag,
                        INSERTED.AllergenInfo,
                        INSERTED.FoodPhoto,
                        INSERTED.PreparationDateTime,
                        INSERTED.ExpiryDateTime,
                        INSERTED.LastPickupTime,
                        INSERTED.FoodStatus,
                        INSERTED.QualityID,
                        INSERTED.StaffID,
                        INSERTED.PostDateTime,
                        INSERTED.WeightPerPiece,
                        INSERTED.QuantityUnit
                    INTO @InsertedRows
                    VALUES (
                        @FoodName,
                        @FoodCategory,
                        @Quantity,
                        @FoodSafetyTag,
                        @AllergenInfo,
                        @FoodPhoto,
                        @PreparationDateTime,
                        @ExpiryDateTime,
                        @LastPickupTime,
                        'Non-Expired',
                        @QualityID,
                        @StaffID,
                        DATEADD(HOUR, 8, GETUTCDATE()),
                        @WeightPerPiece,
                        @QuantityUnit
                    );

                    SELECT * FROM @InsertedRows;
                `);

            const insertedFood = result.recordset[0];

            await syncFoodListingToMariaDB(insertedFood.FoodID);

            res.status(201).json({
                success: true,
                message: 'Food listing created successfully!',
                data: insertedFood
            });

        } catch (err) {
            console.error('Error creating food listing:', err);

            res.status(500).json({
                success: false,
                message: err.message || 'Failed to create food listing.'
            });
        }
    }
);

// ===================================
// YOU: CART MANAGEMENT (SQL Server)
// ===================================

router.post('/cart/add', async (req, res) => {
    const foodId = Number(req.body.foodId);
    const qty = parseFloat(req.body.claimQty);

    if (!Number.isInteger(foodId) || isNaN(qty) || qty <= 0) {
        return res.status(400).json({
            success: false,
            message: 'Invalid Food ID or quantity.'
        });
    }

    const pool = await poolPromise;
    const transaction = new sql.Transaction(pool);

    try {
        await transaction.begin();

        const checkReq = new sql.Request(transaction);
        checkReq.input('FoodID', sql.Int, foodId);
        const stockResult = await checkReq.query(`
            SELECT Quantity, FoodStatus 
            FROM Surplus_Food_Listing WITH (UPDLOCK, ROWLOCK)
            WHERE FoodID = @FoodID
        `);

        if (stockResult.recordset.length === 0) {
            await transaction.rollback();
            return res.status(404).json({
                success: false,
                message: 'Food listing not found.'
            });
        }

        const currentStock = parseFloat(stockResult.recordset[0].Quantity);
        if (currentStock < qty) {
            await transaction.rollback();
            return res.status(400).json({
                success: false,
                message: `Only ${currentStock} items left in stock.`
            });
        }

        const newStock = Number((currentStock - qty).toFixed(2));
        const newStatus = newStock === 0 ? 'Claimed' : 'Non-Expired';

        const updateReq = new sql.Request(transaction);
        updateReq.input('FoodID', sql.Int, foodId);
        updateReq.input('NewStock', sql.Decimal(10, 2), newStock);
        updateReq.input('NewStatus', sql.VarChar(20), newStatus);

        await updateReq.query(`
            UPDATE Surplus_Food_Listing
            SET Quantity = @NewStock, FoodStatus = @NewStatus
            WHERE FoodID = @FoodID
        `);

        await transaction.commit();

        await syncFoodListingToMariaDB(foodId);

        res.json({
            success: true,
            message: 'Stock reserved and added to cart.',
            remainingStock: newStock
        });

    } catch (err) {
        if (!transaction._aborted) {
            await transaction.rollback();
        }
        console.error('SQL Server cart reservation error:', err);

        res.status(500).json({
            success: false,
            message: 'Failed to reserve stock.'
        });
    }
});

router.delete('/cart/remove', async (req, res) => {
    const foodId = Number(req.body.foodId);
    const qty = parseFloat(req.body.releaseQty);

    if (!Number.isInteger(foodId) || isNaN(qty) || qty <= 0) {
        return res.status(400).json({
            success: false,
            message: 'Invalid Food ID or quantity.'
        });
    }

    const pool = await poolPromise;
    const transaction = new sql.Transaction(pool);

    try {
        await transaction.begin();

        const updateReq = new sql.Request(transaction);
        updateReq.input('FoodID', sql.Int, foodId);
        updateReq.input('ReleaseQty', sql.Decimal(10, 2), qty);

        const result = await updateReq.query(`
            DECLARE @UpdatedRows TABLE (Quantity DECIMAL(9, 2));

            UPDATE Surplus_Food_Listing
            SET 
                Quantity = Quantity + @ReleaseQty,
                FoodStatus = 'Non-Expired'
            OUTPUT INSERTED.Quantity INTO @UpdatedRows
            WHERE FoodID = @FoodID;

            SELECT Quantity FROM @UpdatedRows;
        `);

        if (result.recordset.length === 0) {
            await transaction.rollback();
            return res.status(404).json({
                success: false,
                message: 'Food listing not found.'
            });
        }

        await transaction.commit();

        await syncFoodListingToMariaDB(foodId);

        res.json({
            success: true,
            message: 'Stock released back to listing.',
            updatedStock: result.recordset[0].Quantity
        });

    } catch (err) {
        if (!transaction._aborted) {
            await transaction.rollback();
        }
        console.error('SQL Server stock release error:', err);

        res.status(500).json({
            success: false,
            message: 'Failed to release stock.'
        });
    }
});

module.exports = router;

module.exports.syncFoodListingToMariaDB =
    syncFoodListingToMariaDB;