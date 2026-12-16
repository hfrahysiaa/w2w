const express = require('express');
const router = express.Router();

const maria = require('../../../mariaDB');
const multer = require('multer');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');

// ======================================
// PROFILE PICTURE UPLOAD CONFIGURATION
// ======================================

const uploadFolder = path.join(
    __dirname,
    '../../../public/uploads/profiles'
);

fs.mkdirSync(uploadFolder, { recursive: true });

const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 5 * 1024 * 1024
    },

    fileFilter: (req, file, cb) => {

        const allowedTypes = [
            'image/jpeg',
            'image/png',
            'image/webp'
        ];

        if (!allowedTypes.includes(file.mimetype)) {
            return cb(new Error(
                'Only JPG, PNG and WEBP images are allowed.'
            ));
        }

        cb(null, true);
    }
});

// ======================================
// RECEIVER AUTHENTICATION
// ======================================

function receiverOnly(req, res, next) {

    const user = req.session?.user;

    if (!user || user.role !== 'receiver') {

        return res.status(401).json({
            success: false,
            message: 'Please log in as a receiver.'
        });

    }

    req.receiverID =
        user.receiverID || user.ReceiverID;

    if (!req.receiverID) {

        return res.status(401).json({
            success: false,
            message: 'Invalid receiver session.'
        });

    }

    next();
}


// ======================================
// GET RECEIVER PROFILE
// ======================================

router.get('/', receiverOnly, async (req, res) => {

    try {

        const [rows] = await maria.query(`
            SELECT
                ReceiverID,
                ReceiverName,
                COALESCE(
                    DisplayName,
                    ReceiverName
                ) AS DisplayName,
                Email,
                ReceiverPhone,
                ReceiverCategory,
                OrganizationRegNo,
                AccountStatus,
                CreatedAt,
                COALESCE(
                    ProfilePicture,
                    '/images/profile/default-avatar.jpg'
                ) AS ProfilePicture

            FROM Receiver

            WHERE ReceiverID = ?
        `, [req.receiverID]);

        if (rows.length === 0) {

            return res.status(404).json({
                success: false,
                message: 'Receiver not found.'
            });

        }

        res.json({
            success: true,
            profile: rows[0]
        });

    } catch (error) {

        console.error('Profile error:', error);

        res.status(500).json({
            success: false,
            message: 'Unable to retrieve profile.'
        });

    }

});


// ======================================
// UPDATE RECEIVER DISPLAY NAME
// ======================================

router.put('/', receiverOnly, async (req, res) => {

    try {

        const displayName =
            String(req.body.DisplayName || '').trim();

        if (
            !displayName ||
            displayName.length > 100
        ) {

            return res.status(400).json({
                success: false,
                message: 'Please enter a valid name.'
            });

        }

        const [result] = await maria.query(`
            UPDATE Receiver

            SET DisplayName = ?,
                UpdatedAt = NOW()

            WHERE ReceiverID = ?
        `, [
            displayName,
            req.receiverID
        ]);

        if (result.affectedRows === 0) {

            return res.status(404).json({
                success: false,
                message: 'Receiver not found.'
            });

        }

        res.json({
            success: true,
            message: 'Profile updated successfully.'
        });

    } catch (error) {

        console.error('Update profile error:', error);

        res.status(500).json({
            success: false,
            message: 'Unable to update profile.'
        });

    }

});

// ======================================
// UPLOAD PROFILE PICTURE
// ======================================

router.post('/picture', receiverOnly, (req, res) => {

    upload.single('ProfilePicture')(req, res, async (error) => {

        if (error) {
            return res.status(400).json({
                success: false,
                message: error.message
            });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'Please select a picture.'
            });
        }

        let filePath;

        try {

            const filename =
                `receiver-${req.receiverID}-${randomUUID()}.webp`;

            filePath = path.join(uploadFolder, filename);

            // Validate and resize the uploaded picture

            await sharp(req.file.buffer, {
                limitInputPixels: 25000000
            })
                .rotate()
                .resize(400, 400, {
                    fit: 'cover'
                })
                .webp({ quality: 85 })
                .toFile(filePath);

            const pictureUrl =
                `/uploads/profiles/${filename}`;

            const [result] = await maria.query(`
                UPDATE Receiver

                SET ProfilePicture = ?,
                    UpdatedAt = NOW()

                WHERE ReceiverID = ?
            `, [
                pictureUrl,
                req.receiverID
            ]);

            if (result.affectedRows === 0) {
                throw new Error('Receiver not found.');
            }

            res.json({
                success: true,
                message: 'Profile picture updated successfully.',
                ProfilePicture: pictureUrl
            });

        } catch (error) {

            if (filePath) {
                await fs.promises.unlink(filePath)
                    .catch(() => {});
            }

            console.error('Profile upload error:', error);

            res.status(500).json({
                success: false,
                message: 'Unable to save profile picture.'
            });
        }
    });
});

// ======================================
// GET RECEIVER PROFILE STATISTICS
// ======================================

router.get('/statistics', receiverOnly, async (req, res) => {

    try {

        const receiverID = req.receiverID;

        // ======================================
        // GET DAILY CLAIM LIMIT
        // ======================================

        const [limitResult] = await maria.query(`

            SELECT
                r.ReceiverCategory,
                l.DailyClaimLimit

            FROM Receiver r

            JOIN Receiver_Claim_Limit l
                ON r.ReceiverCategory = l.ReceiverCategory

            WHERE r.ReceiverID = ?

        `, [receiverID]);

        if (limitResult.length === 0) {

            return res.status(409).json({
                success: false,
                message: 'Receiver claim limit is not configured.'
            });

        }

        const dailyClaimLimit = Number(
            limitResult[0].DailyClaimLimit
        );


        // ======================================
        // GET USED CLAIM LIMIT TODAY
        // ======================================

        const [usedResult] = await maria.query(`

            SELECT
                COALESCE(SUM(ClaimedQuantity), 0)
                AS UsedQuantity

            FROM Claim

            WHERE ReceiverID = ?

            AND WasteType = 'Surplus_Food'

            AND FoodExpiryStatusAtClaim = 'Non_Expired'

            AND ClaimStatus IN ('Reserved', 'Completed')

            AND ClaimTimestamp >= CURDATE()

            AND ClaimTimestamp < CURDATE() + INTERVAL 1 DAY

        `, [receiverID]);


        const usedClaimLimit = Number(
            usedResult[0].UsedQuantity
        );

        const remainingClaimLimit = Math.max(
            0,
            dailyClaimLimit - usedClaimLimit
        );


        // ======================================
        // GET SUSTAINABILITY STATISTICS
        // ======================================

        const [impactResult] = await maria.query(`

            SELECT

                COALESCE(SUM(
                    CASE
                        WHEN WasteType = 'Surplus_Food'
                        THEN ClaimedQuantity
                        ELSE 0
                    END
                ), 0) AS FoodRescued,

                COALESCE(SUM(
                    CASE
                        WHEN WasteType = 'Coffee_Waste'
                        THEN ClaimedQuantity
                        ELSE 0
                    END
                ), 0) AS CoffeeRescued,

                COUNT(*) AS CompletedClaims

            FROM Claim

            WHERE ReceiverID = ?

            AND ClaimStatus = 'Completed'

        `, [receiverID]);


        // ======================================
        // RETURN PROFILE STATISTICS
        // ======================================

        return res.json({

            success: true,

            dailyClaimLimit: dailyClaimLimit,

            usedClaimLimit: usedClaimLimit,

            remainingClaimLimit: remainingClaimLimit,

            foodRescued: Number(
                impactResult[0].FoodRescued
            ),

            coffeeRescued: Number(
                impactResult[0].CoffeeRescued
            ),

            completedClaims: Number(
                impactResult[0].CompletedClaims
            )

        });

    } catch (error) {

        console.error(
            'Profile statistics error:',
            error
        );

        return res.status(500).json({

            success: false,

            message: 'Unable to load profile statistics.'

        });

    }

});

module.exports = router;