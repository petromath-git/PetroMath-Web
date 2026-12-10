-- Daily server health report. scripts/daily-health-check.py runs from the server's
-- crontab every morning, checks disk / memory / app / MySQL / backups / restarts,
-- and writes one row here. SuperUsers see the latest report in a popup on their
-- first page after it is written, until they press "Got it" (t_system_health_report_seen).
-- Additive only; run on prod too (beta DB is restored from prod every 4h).

CREATE TABLE IF NOT EXISTS t_system_health_report (
    report_id       INT          NOT NULL AUTO_INCREMENT,
    report_date     DATE         NOT NULL COMMENT 'IST date of the run (MySQL itself is on UTC)',
    run_at          DATETIME     NOT NULL COMMENT 'IST time of the run',
    host            VARCHAR(100) DEFAULT NULL,
    overall_status  VARCHAR(10)  NOT NULL COMMENT 'OK / WARN / FAIL (worst of the checks)',
    summary         VARCHAR(500) DEFAULT NULL COMMENT 'One line: the WARN/FAIL items, or All good',
    checks_json     MEDIUMTEXT   NOT NULL COMMENT '[{name, status, value, note}]',
    created_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (report_id),
    KEY idx_health_report_date (report_date, report_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Daily server health check results';

CREATE TABLE IF NOT EXISTS t_system_health_report_seen (
    report_id       INT          NOT NULL,
    person_id       INT          NOT NULL,
    seen_at         TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (report_id, person_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Who has dismissed which health report popup';
