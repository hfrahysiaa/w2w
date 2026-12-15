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

const uploadFolder = path.join(__dirname, 'public', 'uploads');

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

        // Sync a single record if FoodID is passed, otherwise sync all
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

// ===================================
// YOU: CUSTOMER FOOD LISTING (MariaDB)
// ===================================

// GET: Display all available food listings from MariaDB
router.get('/', async (req, res) => {
    try {
        const [rows] = await mariaDB.query(`
            SELECT *
            FROM Surplus_Food_Listing
            WHERE Quantity > 0 AND FoodStatus = 'Available'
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

// GET: Display food details by ID from MariaDB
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
                StaffID
            } = req.body;

            // Check required fields
            if (!FoodName || !FoodCategory || !QualityID || !StaffID) {
                return res.status(400).json({
                    success: false,
                    message: 'Please provide all required fields.'
                });
            }

            // Terima gambar upload ATAU laluan gambar automatik dari folder /uploads/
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

            // Check duplicate QualityID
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

            // Verify Quality Check record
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

            // Allow Passed and Partially Passed records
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

            // Check quantity
            if (Number(check.QuantityPassed) <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'No passed quantity available.'
                });
            }

            // Verify food details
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

            // Convert dates
            const preparationDate = convertDate(PreparationDateTime);
            const expiryDate = convertDate(ExpiryDateTime);
            const pickupDate = convertDate(LastPickupTime);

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
                pickupDate &&
                expiryDate &&
                pickupDate > expiryDate
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Last pickup time cannot be later than expiry time.'
                });
            }

            // Insert into SQL Server
            const result = await pool.request()
                .input('FoodName', sql.VarChar(255), FoodName)
                .input('FoodCategory', sql.VarChar(100), FoodCategory)
                .input('Quantity', sql.Decimal(10, 2), check.QuantityPassed)
                .input('FoodSafetyTag', sql.VarChar(100), FoodSafetyTag || null)
                .input('AllergenInfo', sql.VarChar(500), AllergenInfo || null)
                .input('FoodPhoto', sql.VarChar(500), foodPhoto)
                .input('PreparationDateTime', sql.DateTime, preparationDate)
                .input('ExpiryDateTime', sql.DateTime, expiryDate)
                .input('LastPickupTime', sql.DateTime, pickupDate)
                .input('QualityID', sql.Int, qualityID)
                .input('StaffID', sql.Int, staffID)
                .query(`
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
                        StaffID
                    )
                    OUTPUT INSERTED.*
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
                        'Available',
                        @QualityID,
                        @StaffID
                    )
                `);

            const insertedFood = result.recordset[0];

            // Sync newly created food listing to MariaDB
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

// POST: Add food to cart (SQL Server stock reservation)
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

        // 1. Lock row and check available stock in SQL Server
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

        // 2. Deduct stock and update status if stock reaches 0
        const newStock = Number((currentStock - qty).toFixed(2));
        const newStatus = newStock === 0 ? 'Claimed' : 'Available';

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

        // 3. Sync updated stock immediately to MariaDB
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

// DELETE: Remove food from cart (SQL Server stock release)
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
            UPDATE Surplus_Food_Listing
            SET 
                Quantity = Quantity + @ReleaseQty,
                FoodStatus = 'Available'
            OUTPUT INSERTED.Quantity
            WHERE FoodID = @FoodID
        `);

        if (result.recordset.length === 0) {
            await transaction.rollback();
            return res.status(404).json({
                success: false,
                message: 'Food listing not found.'
            });
        }

        await transaction.commit();

        // Sync restored stock immediately to MariaDB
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