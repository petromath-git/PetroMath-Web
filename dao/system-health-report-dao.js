// dao/system-health-report-dao.js
// Daily server health reports written by scripts/daily-health-check.py (server crontab).
const db = require("../db/db-connection");
const Sequelize = require("sequelize");

module.exports = {
    // Latest report, plus whether this person has already dismissed it
    findLatestForPerson: async (personId) => {
        const rows = await db.sequelize.query(`
            SELECT r.report_id, DATE_FORMAT(r.report_date, '%Y-%m-%d') AS report_date,
                   UPPER(DATE_FORMAT(r.run_at, '%d-%b-%Y %H:%i')) AS run_at_fmt,
                   r.host, r.overall_status, r.summary, r.checks_json,
                   (s.person_id IS NOT NULL) AS seen
            FROM t_system_health_report r
            LEFT JOIN t_system_health_report_seen s
                   ON s.report_id = r.report_id AND s.person_id = :personId
            ORDER BY r.report_id DESC
            LIMIT 1
        `, { replacements: { personId }, type: Sequelize.QueryTypes.SELECT });
        return rows[0] || null;
    },

    markSeen: async (reportId, personId) => {
        await db.sequelize.query(`
            INSERT IGNORE INTO t_system_health_report_seen (report_id, person_id) VALUES (:reportId, :personId)
        `, { replacements: { reportId, personId }, type: Sequelize.QueryTypes.INSERT });
    }
};
