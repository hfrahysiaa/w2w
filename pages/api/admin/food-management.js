const express = require('express');
const { sql, poolPromise } = require('../../../db');

const router = express.Router();

// =====================================
// ADMIN AUTHENTICATION
// SQL SERVER - dbo.Staff
// =====================================

async function requireAdmin(req, res, next) {
    try {
        const user = req.session?.user;

        if (!user || !user.staffID) {
            return res.status(401).json({
                success: false,
                message: 'Please log in as Admin.'
            });
        }

        const staffID = Number(user.staffID);

        if (!Number.isSafeInteger(staffID) || staffID <= 0) {
            return res.status(401).json({
                success: false,
                message: 'Invalid staff session.'
            });
        }

        const pool = await poolPromise;

        const result = await pool.request()
            .input('StaffID', sql.Int, staffID)
            .query(`
                SELECT Role, AccountStatus
                FROM dbo.Staff
                WHERE StaffID = @StaffID
            `);

        if (result.recordset.length === 0) {
            return res.status(403).json({
                success: false,
                message: 'Staff account not found.'
            });
        }

        const staff = result.recordset[0];

        if (
            String(staff.Role || '').trim().toLowerCase() !== 'admin' ||
            String(staff.AccountStatus || '').trim().toLowerCase() !== 'active'
        ) {
            return res.status(403).json({
                success: false,
                message: 'Only active Admin accounts can access Food Management.'
            });
        }

        next();

    } catch (err) {
        console.error('Food Management authentication error:', err);

        return res.status(500).json({
            success: false,
            message: 'Unable to verify Admin access.'
        });
    }
}

router.use(requireAdmin);


// =====================================
// GET REJECTED FOOD RECORDS
// GET /api/admin/food-management/rejected
// SQL SERVER - surplusfood_db
// =====================================

router.get('/rejected', async (req, res) => {
    try {
        const pool = await poolPromise;

        const result = await pool.request().query(`
            SELECT
                q.QualityID AS quality_id,
                q.ItemName AS item_name,
                q.Category AS category,
                q.QuantityReceived AS quantity_received,
                q.QuantityPassed AS quantity_passed,
                q.QuantityRejected AS quantity_rejected,
                q.QualityStatus AS quality_status,
                q.InspectionNotes AS inspection_notes,
                q.CheckDateTime AS check_datetime,

                s.FoodID AS food_id,
                s.FoodName AS food_name,
                s.FoodStatus AS food_status,
                s.ExpiryDateTime AS expiry_datetime

            FROM dbo.Quality_Check q

            LEFT JOIN dbo.Surplus_Food_Listing s
                ON q.QualityID = s.QualityID

            WHERE q.QuantityRejected > 0

            ORDER BY q.CheckDateTime DESC
        `);

        const records = result.recordset;

        const summary = {
            rejected_count: records.length,

            rejected_quantity: records.reduce(
                (total, item) =>
                    total + Number(item.quantity_rejected || 0),
                0
            ),

            quality_issues: records.filter(
                item =>
                    String(item.inspection_notes || '').trim() !== ''
            ).length,

            expiry_issues: records.filter(
                item =>
                    item.expiry_datetime &&
                    new Date(item.expiry_datetime) <= new Date()
            ).length
        };

        return res.status(200).json({
            success: true,
            count: records.length,
            summary,
            data: records
        });

    } catch (err) {
        console.error('Rejected Food retrieval error:', err);

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve rejected food records.'
        });
    }
});


// =====================================
// GET UNCLAIMED AND EXPIRED FOOD LISTINGS
// GET /api/admin/food-management/unclaimed
// SQL SERVER - surplusfood_db
// =====================================

router.get('/unclaimed', async (req, res) => {
    try {
        const pool = await poolPromise;

        const result = await pool.request().query(`
            SELECT
                FoodID AS food_id,
                FoodName AS food_name,
                FoodCategory AS category,
                Quantity AS quantity,
                FoodStatus AS food_status,
                FoodSafetyTag AS food_safety_tag,
                ExpiryDateTime AS expiry_datetime,
                PreparationDateTime AS preparation_datetime,
                QualityID AS quality_id,

                CASE
                    WHEN ExpiryDateTime < GETDATE() THEN 'Expired'
                    ELSE 'Unclaimed'
                END AS waste_type

            FROM dbo.Surplus_Food_Listing

            WHERE
                FoodStatus = 'Available'
                AND ExpiryDateTime IS NOT NULL

            ORDER BY ExpiryDateTime ASC
        `);

        const records = result.recordset;

        const summary = {
            unclaimed_count: records.filter(
                item => item.waste_type === 'Unclaimed'
            ).length,

            expired_count: records.filter(
                item => item.waste_type === 'Expired'
            ).length,

            total_count: records.length,

            total_quantity: records.reduce(
                (total, item) =>
                    total + Number(item.quantity || 0),
                0
            )
        };

        return res.status(200).json({
            success: true,
            count: records.length,
            summary,
            data: records
        });

    } catch (err) {
        console.error('Unclaimed/Expired Food retrieval error:', err);

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve unclaimed and expired food records.'
        });
    }
});


// =====================================
// VALIDATE FOOD MENU INPUT
// =====================================

function validateFoodMenu(
    foodName,
    foodCategory,
    unit,
    weightPerPiece,
    allergenInfo
) {
    const name = String(foodName || '').trim();
    const category = String(foodCategory || '').trim();
    const foodUnit = String(unit || '').trim().toUpperCase();

    if (!name) {
        return 'Food name is required.';
    }

    if (name.length > 100) {
        return 'Food name cannot exceed 100 characters.';
    }

    if (!['Surplus Food', 'Coffee Waste'].includes(category)) {
        return 'Invalid food category.';
    }

    if (!['PCS', 'KG'].includes(foodUnit)) {
        return 'Unit must be PCS or KG.';
    }

    if (
        (category === 'Surplus Food' && foodUnit !== 'PCS') ||
        (category === 'Coffee Waste' && foodUnit !== 'KG')
    ) {
        return 'Surplus Food must use PCS and Coffee Waste must use KG.';
    }

    if (
        weightPerPiece !== null &&
        weightPerPiece !== undefined &&
        weightPerPiece !== ''
    ) {
        const weight = Number(weightPerPiece);

        if (!Number.isFinite(weight) || weight < 0) {
            return 'Weight per piece must be a valid non-negative number.';
        }

        if (weight > 9999999.999) {
            return 'Weight per piece is too large.';
        }

        if (Math.round(weight * 1000) !== weight * 1000) {
            return 'Weight per piece can have a maximum of 3 decimal places.';
        }
    }

    if (
        allergenInfo !== null &&
        allergenInfo !== undefined &&
        String(allergenInfo).length > 500
    ) {
        return 'Allergen information cannot exceed 500 characters.';
    }

    return null;
}


// =====================================
// PREPARE FOOD MENU VALUES
// =====================================

function prepareFoodValues(
    foodName,
    foodCategory,
    unit,
    weightPerPiece,
    allergenInfo
) {
    const category = String(foodCategory).trim();

    const weight = category === 'Coffee Waste'
        ? null
        : (
            weightPerPiece === null ||
            weightPerPiece === undefined ||
            weightPerPiece === ''
                ? null
                : Number(weightPerPiece)
        );

    const allergens = String(allergenInfo || '').trim() || null;

    return {
        foodName: String(foodName).trim(),
        foodCategory: category,
        unit: String(unit).trim().toUpperCase(),
        weightPerPiece: weight,
        allergenInfo: allergens
    };
}


// =====================================
// COMMON SQL SELECT COLUMNS
// Return names expected by the frontend
// =====================================

const foodColumns = `
    MenuID AS menu_id,
    FoodName AS food_name,
    FoodCategory AS food_category,
    Unit AS unit,
    WeightPerPieceKg AS weight_per_piece_kg,
    AllergenInfo AS allergen_info,
    MenuStatus AS menu_status
`;


// =====================================
// GET FOOD DIRECTORY
// GET /api/admin/food-management
// SQL SERVER - surplusfood_db
// =====================================

router.get('/', async (req, res) => {
    try {
        const pool = await poolPromise;

        const result = await pool.request().query(`
            SELECT ${foodColumns}
            FROM dbo.Food_Menu
            ORDER BY FoodName ASC
        `);

        const summaryResult = await pool.request().query(`
            SELECT
                COUNT(*) AS total_items,

                SUM(
                    CASE WHEN MenuStatus = 'Active'
                    THEN 1 ELSE 0 END
                ) AS active_items,

                SUM(
                    CASE WHEN MenuStatus = 'Discontinued'
                    THEN 1 ELSE 0 END
                ) AS discontinued_items

            FROM dbo.Food_Menu
        `);

        return res.status(200).json({
            success: true,
            count: result.recordset.length,
            summary: summaryResult.recordset[0],
            data: result.recordset
        });

    } catch (err) {
        console.error('Food Directory retrieval error:', err);

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve food directory.'
        });
    }
});


// =====================================
// ADD NEW FOOD MENU ITEM
// POST /api/admin/food-management
// =====================================

router.post('/', async (req, res) => {
    try {
        const {
            food_name,
            food_category,
            unit,
            weight_per_piece_kg,
            allergen_info
        } = req.body;

        const validationError = validateFoodMenu(
            food_name,
            food_category,
            unit,
            weight_per_piece_kg,
            allergen_info
        );

        if (validationError) {
            return res.status(400).json({
                success: false,
                message: validationError
            });
        }

        const values = prepareFoodValues(
            food_name,
            food_category,
            unit,
            weight_per_piece_kg,
            allergen_info
        );

        const pool = await poolPromise;

        const result = await pool.request()
            .input('FoodName', sql.VarChar(100), values.foodName)
            .input('FoodCategory', sql.VarChar(30), values.foodCategory)
            .input('Unit', sql.VarChar(10), values.unit)
            .input('WeightPerPieceKg', sql.Decimal(10, 3), values.weightPerPiece)
            .input('AllergenInfo', sql.VarChar(500), values.allergenInfo)
            .query(`
                INSERT INTO dbo.Food_Menu (
                    FoodName,
                    FoodCategory,
                    Unit,
                    MenuStatus,
                    WeightPerPieceKg,
                    AllergenInfo
                )

                OUTPUT
                    INSERTED.MenuID AS menu_id,
                    INSERTED.FoodName AS food_name,
                    INSERTED.FoodCategory AS food_category,
                    INSERTED.Unit AS unit,
                    INSERTED.WeightPerPieceKg AS weight_per_piece_kg,
                    INSERTED.AllergenInfo AS allergen_info,
                    INSERTED.MenuStatus AS menu_status

                VALUES (
                    @FoodName,
                    @FoodCategory,
                    @Unit,
                    'Active',
                    @WeightPerPieceKg,
                    @AllergenInfo
                )
            `);

        return res.status(201).json({
            success: true,
            message: 'Food item added successfully.',
            data: result.recordset[0]
        });

    } catch (err) {
        if (err.number === 2627 || err.number === 2601) {
            return res.status(409).json({
                success: false,
                message: 'This food item already exists in the directory.'
            });
        }

        console.error('Add Food Menu error:', err);

        return res.status(500).json({
            success: false,
            message: 'Failed to add food item.'
        });
    }
});


// =====================================
// EDIT FOOD MENU ITEM
// PUT /api/admin/food-management/:id
// =====================================

router.put('/:id', async (req, res) => {
    try {
        const menuID = Number(req.params.id);

        if (!Number.isSafeInteger(menuID) || menuID <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid menu ID.'
            });
        }

        const {
            food_name,
            food_category,
            unit,
            weight_per_piece_kg,
            allergen_info
        } = req.body;

        const validationError = validateFoodMenu(
            food_name,
            food_category,
            unit,
            weight_per_piece_kg,
            allergen_info
        );

        if (validationError) {
            return res.status(400).json({
                success: false,
                message: validationError
            });
        }

        const values = prepareFoodValues(
            food_name,
            food_category,
            unit,
            weight_per_piece_kg,
            allergen_info
        );

        const pool = await poolPromise;

        const result = await pool.request()
            .input('MenuID', sql.Int, menuID)
            .input('FoodName', sql.VarChar(100), values.foodName)
            .input('FoodCategory', sql.VarChar(30), values.foodCategory)
            .input('Unit', sql.VarChar(10), values.unit)
            .input('WeightPerPieceKg', sql.Decimal(10, 3), values.weightPerPiece)
            .input('AllergenInfo', sql.VarChar(500), values.allergenInfo)
            .query(`
                UPDATE dbo.Food_Menu

                SET
                    FoodName = @FoodName,
                    FoodCategory = @FoodCategory,
                    Unit = @Unit,
                    WeightPerPieceKg = @WeightPerPieceKg,
                    AllergenInfo = @AllergenInfo

                OUTPUT
                    INSERTED.MenuID AS menu_id,
                    INSERTED.FoodName AS food_name,
                    INSERTED.FoodCategory AS food_category,
                    INSERTED.Unit AS unit,
                    INSERTED.WeightPerPieceKg AS weight_per_piece_kg,
                    INSERTED.AllergenInfo AS allergen_info,
                    INSERTED.MenuStatus AS menu_status

                WHERE MenuID = @MenuID
            `);

        if (result.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Food menu item not found.'
            });
        }

        return res.status(200).json({
            success: true,
            message: 'Food menu item updated successfully.',
            data: result.recordset[0]
        });

    } catch (err) {
        if (err.number === 2627 || err.number === 2601) {
            return res.status(409).json({
                success: false,
                message: 'Another menu item already uses this food name.'
            });
        }

        console.error('Edit Food Menu error:', err);

        return res.status(500).json({
            success: false,
            message: 'Failed to update food menu item.'
        });
    }
});


// =====================================
// DISCONTINUE / REACTIVATE MENU ITEM
// PATCH /api/admin/food-management/:id/status
// =====================================

router.patch('/:id/status', async (req, res) => {
    try {
        const menuID = Number(req.params.id);
        const menuStatus = String(req.body.menu_status || '').trim();

        if (!Number.isSafeInteger(menuID) || menuID <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Invalid menu ID.'
            });
        }

        if (!['Active', 'Discontinued'].includes(menuStatus)) {
            return res.status(400).json({
                success: false,
                message: 'Status must be Active or Discontinued.'
            });
        }

        const pool = await poolPromise;

        const result = await pool.request()
            .input('MenuID', sql.Int, menuID)
            .input('MenuStatus', sql.VarChar(20), menuStatus)
            .query(`
                UPDATE dbo.Food_Menu

                SET MenuStatus = @MenuStatus

                OUTPUT
                    INSERTED.MenuID AS menu_id,
                    INSERTED.FoodName AS food_name,
                    INSERTED.FoodCategory AS food_category,
                    INSERTED.Unit AS unit,
                    INSERTED.WeightPerPieceKg AS weight_per_piece_kg,
                    INSERTED.AllergenInfo AS allergen_info,
                    INSERTED.MenuStatus AS menu_status

                WHERE MenuID = @MenuID
            `);

        if (result.recordset.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Food menu item not found.'
            });
        }

        return res.status(200).json({
            success: true,
            message: `Food menu item ${menuStatus.toLowerCase()} successfully.`,
            data: result.recordset[0]
        });

    } catch (err) {
        console.error('Food Menu Status error:', err);

        return res.status(500).json({
            success: false,
            message: 'Failed to update food menu status.'
        });
    }
});


module.exports = router;