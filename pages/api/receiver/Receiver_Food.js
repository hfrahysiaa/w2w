
const express = require('express');
const router = express.Router();

const mariaPool = require('../../../mariaDB');

// ======================================
// GET FOOD LISTINGS FOR RECEIVER
// ======================================

router.get('/', async (req, res) => {

    try {

        // Check receiver authentication
        const user = req.session?.user;

        if (!user || user.role !== 'receiver') {

            return res.status(401).json({
                success: false,
                message: 'Please login as a receiver.'
            });

        }

        // Check account status
        const [receivers] = await mariaPool.query(
            `SELECT ReceiverID
             FROM Receiver
             WHERE ReceiverID = ?
             AND AccountStatus = 'Active'`,
            [user.receiverID]
        );

        if (receivers.length === 0) {
            return res.status(403).json({
                success: false,
                message: 'Receiver account is inactive.'
            });
        }

        // Retrieve expired and non-expired food
        const [foods] = await mariaPool.query(`

            SELECT

                FoodID,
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

                CASE

                    WHEN ExpiryDateTime <= NOW()
                    THEN 'Expired'

                    ELSE 'Non-Expired'

                END AS ExpiryStatus

            FROM Surplus_Food_Listing

            WHERE Quantity > 0

            AND ExpiryDateTime IS NOT NULL

            AND (
                FoodStatus = 'Available'
                OR (
                    FoodStatus = 'Expired'
                    AND ExpiryDateTime <= NOW()
                )
            )

            ORDER BY

                CASE
                    WHEN ExpiryDateTime > NOW()
                    THEN 0
                    ELSE 1
                END,

                ExpiryDateTime ASC

        `);

        return res.json({
            success: true,
            foods: foods
        });

    } catch (error) {

        console.error(
            'Receiver food listing error:',
            error
        );

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve food listings.'
        });

    }

});

module.exports = router;
