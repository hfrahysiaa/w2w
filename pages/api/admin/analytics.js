
const express = require('express');
const router = express.Router();
const pool = require('../../../postgresDB');

// =====================================================
// POST: Generate an analytics report manually
// =====================================================
router.post('/generate', async (req, res) => {
    try {
        const {
            report_type,
            period_start_date,
            period_end_date,
            staff_id
        } = req.body || {};

        if (
            !report_type ||
            !period_start_date ||
            !period_end_date ||
            !staff_id
        ) {
            return res.status(400).json({
                success: false,
                message: 'Please provide report type, start date, end date and staff ID.'
            });
        }

        // Validate report type
        const validReportTypes = [
            'Monthly Report',
            'Weekly Report',
            'Custom Report'
        ];

        if (!validReportTypes.includes(report_type)) {
            return res.status(400).json({
                success: false,
                message: 'Invalid report type.'
            });
        }

        // Validate reporting period
        if (period_end_date < period_start_date) {
            return res.status(400).json({
                success: false,
                message: 'End date cannot be earlier than start date.'
            });
        }

        // Call PostgreSQL stored procedure
        const procedureResult = await pool.query(
            `
            CALL public.generate_analytics_report(
                $1, $2, $3, $4, NULL
            );
            `,
            [
                report_type,
                period_start_date,
                period_end_date,
                staff_id
            ]
        );

        // Retrieve generated report ID
        const reportId = procedureResult.rows[0].p_report_id;

        if (!reportId) {
            throw new Error('Stored procedure did not return a report ID.');
        }

        // Retrieve generated report
        const result = await pool.query(
            `
            SELECT *
            FROM public.analytics_report
            WHERE report_id = $1;
            `,
            [reportId]
        );

        if (result.rows.length === 0) {
            throw new Error('Generated report could not be retrieved.');
        }

        return res.status(201).json({
            success: true,
            message: 'Analytics report generated successfully.',
            report: result.rows[0]
        });

    } catch (error) {
        console.error('Generate analytics report error:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to generate analytics report.'
        });
    }
});


// =====================================================
// GET: Retrieve all analytics reports
// =====================================================
router.get('/', async (req, res) => {
    try {
        const result = await pool.query(
            `
            SELECT *
            FROM public.analytics_report
            ORDER BY generated_at DESC;
            `
        );

        return res.status(200).json({
            success: true,
            reports: result.rows
        });

    } catch (error) {
        console.error('Retrieve analytics reports error:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve analytics reports.'
        });
    }
});


// =====================================================
// GET: Retrieve one analytics report
// =====================================================
router.get('/:report_id', async (req, res) => {
    try {
        const { report_id } = req.params;

        const result = await pool.query(
            `
            SELECT *
            FROM public.analytics_report
            WHERE report_id = $1;
            `,
            [report_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Analytics report not found.'
            });
        }

        return res.status(200).json({
            success: true,
            report: result.rows[0]
        });

    } catch (error) {
        console.error('Retrieve analytics report error:', error);

        return res.status(500).json({
            success: false,
            message: 'Failed to retrieve analytics report.'
        });
    }
});

module.exports = router;
