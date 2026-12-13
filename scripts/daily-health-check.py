#!/usr/bin/env python3
"""
Daily server health check -> t_system_health_report.

Runs from the ubuntu user's crontab on prod (and beta) every morning:
    0 7 * * * /usr/bin/python3 /home/ubuntu/petroMath/scripts/daily-health-check.py >> /home/ubuntu/health-check.log 2>&1

Read-only on the server: it only inspects disk, memory, pm2, MySQL, the backup
logs, the nightly restart log and the system journal, then INSERTs one row.
SuperUsers see the result as a popup in the app (utils/health-report-notice.js).

DB access is `sudo -n mysql` (root over the local socket), so no password is
stored or read here; only DB_NAME (and SERVER_PORT) is taken from the app's .env.

Beta: HEALTH_PM2_APP=petromath-beta HEALTH_SKIP_BACKUPS=1 \
      HEALTH_PUBLIC_URL=https://beta.petromath.co.in/login python3 .../daily-health-check.py

    --dry-run   print the report as JSON, don't write to the DB
"""
import gzip
import json
import os
import re
import socket
import subprocess
import sys
from datetime import datetime, timedelta

HOME = os.path.expanduser('~')
# The checkout this script lives in (~/petroMath on prod, ~/petromath_prod_beta on beta)
APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_FILE = os.path.join(HOME, '.daily-health-check-state.json')
HOURLY_LOG = os.path.join(HOME, 'backup/logs/mysql_hourly_backup.log')
DAILY_LOG = os.path.join(HOME, 'backup/logs/mysql_backup.log')
RESTART_LOG = os.path.join(HOME, 'restart.log')
PM2_APP = os.environ.get('HEALTH_PM2_APP', 'petromath')  # beta: petromath-beta
APP_ERROR_LOG = os.path.join(HOME, f'.pm2/logs/{PM2_APP}-error.log')
PUBLIC_URL = os.environ.get('HEALTH_PUBLIC_URL', 'https://petromath.co.in/login')

RANK = {'OK': 0, 'WARN': 1, 'FAIL': 2}
checks = []


def add(name, status, value, note=''):
    checks.append({'name': name, 'status': status, 'value': str(value), 'note': note})


def run(cmd, timeout=30):
    """Run a shell command, return (exit_code, stdout). Never raises."""
    try:
        p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout.strip()
    except Exception as e:  # timeout etc.
        return 1, str(e)


def env_value(key):
    """Read one KEY=value from the app's .env without sourcing it (values may contain $)."""
    try:
        with open(os.path.join(APP_DIR, '.env')) as f:
            for line in f:
                if line.startswith(key + '='):
                    return line.split('=', 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return None


_mysql_cmd = None


def mysql_cmd(db):
    """argv + env for the mysql client: root over the local socket (prod), else the
    app's own DB login from .env via MYSQL_PWD (beta, where root needs a password).
    The password goes in the environment only; it is never printed or logged."""
    global _mysql_cmd
    if _mysql_cmd is None:
        env = dict(os.environ)
        if subprocess.run(['sudo', '-n', 'mysql', '-N', '-e', 'SELECT 1', db],
                          capture_output=True, text=True, timeout=20).returncode == 0:
            _mysql_cmd = (['sudo', '-n', 'mysql', '-N', '-B', db], env)
        else:
            env['MYSQL_PWD'] = env_value('DB_PASSWORD') or ''
            _mysql_cmd = (['mysql', '-N', '-B', '-h', env_value('DB_HOST') or '127.0.0.1',
                           '-P', env_value('DB_PORT') or '3306', '-u', env_value('DB_USER') or '', db], env)
    return _mysql_cmd


def mysql(db, sql):
    """Run SQL (via stdin), return (exit_code, stdout). Never raises."""
    argv, env = mysql_cmd(db)
    try:
        p = subprocess.run(argv, input=sql, env=env, capture_output=True, text=True, timeout=30)
        return p.returncode, (p.stdout if p.returncode == 0 else p.stderr).strip()
    except Exception as e:
        return 1, str(e)


def sql_str(s):
    return "'" + str(s).replace('\\', '\\\\').replace("'", "''") + "'"


def last_log_time(path, pattern):
    """Timestamp of the last '[Thu Dec 10 11:30:36 IST 2026] ...pattern...' line.
    logrotate empties the live log weekly (Sunday 00:00), so fall back to the
    newest rotated copy (path.1 or path.1.gz) when the live one has no match."""
    for candidate in (path, path + '.1', path + '.1.gz'):
        dt = _last_log_time_in(candidate, pattern)
        if dt:
            return dt
    return None


def _last_log_time_in(path, pattern):
    try:
        opener = gzip.open if path.endswith('.gz') else open
        with opener(path, 'rt', errors='replace') as f:
            lines = f.readlines()[-400:]
    except OSError:
        return None
    for line in reversed(lines):
        if pattern in line:
            m = re.match(r'\[(\w{3}) (\w{3})\s+(\d+) (\d\d:\d\d:\d\d) \w+ (\d{4})\]', line)
            if m:
                try:
                    return datetime.strptime(f'{m.group(2)} {m.group(3)} {m.group(5)} {m.group(4)}', '%b %d %Y %H:%M:%S')
                except ValueError:
                    return None
    return None


def ago(dt):
    mins = int((datetime.now() - dt).total_seconds() // 60)
    if mins < 90:
        return f'{mins} min ago'
    if mins < 48 * 60:
        return f'{mins // 60} h ago'
    return f'{mins // 1440} days ago'


# ---------------------------------------------------------------- checks

def check_disk():
    code, out = run("df -P / | tail -1")
    if code:
        return add('Disk space', 'FAIL', 'df failed', out)
    parts = out.split()
    size_gb, avail_gb, pct = int(parts[1]) / 1048576, int(parts[3]) / 1048576, int(parts[4].rstrip('%'))
    status = 'FAIL' if pct >= 90 else 'WARN' if pct >= 80 else 'OK'
    add('Disk space', status, f'{avail_gb:.1f} GB free of {size_gb:.0f} GB ({pct}% used)',
        'Warn at 80%, fail at 90%')


def check_memory():
    code, out = run("free -m")
    m = re.search(r'^Mem:\s+(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)', out, re.M)
    s = re.search(r'^Swap:\s+(\d+)\s+(\d+)', out, re.M)
    if not m:
        return add('Memory', 'WARN', 'could not read', out[:200])
    avail = int(m.group(2))
    swap_used = int(s.group(2)) if s else 0
    status = 'FAIL' if avail < 250 else 'WARN' if avail < 500 or swap_used > 1500 else 'OK'
    add('Memory', status, f'{avail} MB available, swap {swap_used} MB used',
        'Warn under 500 MB available or swap over 1.5 GB')


def check_oom():
    code, out = run("sudo -n journalctl -k --since '24 hours ago' --no-pager 2>/dev/null | grep -ciE 'out of memory|oom-kill|killed process'")
    n = int(out) if out.isdigit() else 0
    add('Out-of-memory kills (24h)', 'FAIL' if n else 'OK', n,
        'The kernel killed a process for lack of memory' if n else '')


def check_pm2():
    code, out = run("pm2 jlist")
    try:
        apps = json.loads(out)
    except ValueError:
        return add('App process (pm2)', 'FAIL', 'pm2 not responding', out[:200])
    app = next((a for a in apps if a.get('name') == PM2_APP), None)
    if not app:
        return add('App process (pm2)', 'FAIL', f'{PM2_APP} missing from pm2', 'Run: pm2 resurrect')
    env = app['pm2_env']
    status = env.get('status')
    since = datetime.fromtimestamp(env.get('pm_uptime', 0) / 1000)
    mem = app.get('monit', {}).get('memory', 0) / 1048576
    unstable = env.get('unstable_restarts', 0)
    st = 'FAIL' if status != 'online' else 'WARN' if unstable else 'OK'
    add('App process (pm2)', st,
        f'{status}, up since {since:%d-%b %H:%M}, {mem:.0f} MB, restarts {env.get("restart_time", 0)}',
        f'{unstable} crash-loop restarts' if unstable else '')


def check_http():
    port = env_value('SERVER_PORT') or '3000'
    for label, url, warn_s in (('App responds (local)', f'http://127.0.0.1:{port}/login', 2),
                               ('Website responds (public)', PUBLIC_URL, 3)):
        code, out = run(f"curl -s -o /dev/null -m 20 -w '%{{http_code}} %{{time_total}}' {url}")
        try:
            http, secs = out.split()
            secs = float(secs)
        except ValueError:
            add(label, 'FAIL', 'no response', out[:200])
            continue
        st = 'FAIL' if http != '200' else 'WARN' if secs > warn_s else 'OK'
        add(label, st, f'HTTP {http} in {secs:.2f}s', f'Warn over {warn_s}s')


def check_mysql(db):
    code, out = mysql(db, "SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME IN ('Threads_connected','Uptime') ORDER BY VARIABLE_NAME; SELECT @@max_connections;")
    vals = out.split()
    if code or len(vals) < 3:
        return add('MySQL', 'FAIL', 'not reachable', out[:200])
    threads, uptime, maxc = int(vals[0]), int(vals[1]), int(vals[2])
    started = datetime.now() - timedelta(seconds=uptime)
    pct = threads * 100 // max(maxc, 1)
    st = 'FAIL' if pct >= 90 else 'WARN' if pct >= 70 else 'OK'
    add('MySQL', st, f'up since {started:%d-%b %H:%M}, {threads}/{maxc} connections',
        'Warn at 70% of max connections')
    code, out = mysql(db, "SELECT ROUND(SUM(data_length+index_length)/1048576) FROM information_schema.tables WHERE table_schema = DATABASE();")
    if out.isdigit():
        add('Database size', 'OK', f'{out} MB')


def check_backups():
    if os.environ.get('HEALTH_SKIP_BACKUPS') == '1':  # beta: no backup jobs of its own
        return
    hourly = last_log_time(HOURLY_LOG, 'Successfully uploaded')
    if not hourly:
        add('Half-hourly backup to S3', 'FAIL', 'no successful upload found', HOURLY_LOG)
    else:
        mins = (datetime.now() - hourly).total_seconds() / 60
        add('Half-hourly backup to S3', 'FAIL' if mins > 180 else 'WARN' if mins > 75 else 'OK',
            f'last at {hourly:%d-%b %H:%M} ({ago(hourly)})', 'Runs every 30 min')
    daily = last_log_time(DAILY_LOG, 'completed successfully')
    if not daily:
        add('Daily backup to S3', 'FAIL', 'no successful backup found', DAILY_LOG)
    else:
        hrs = (datetime.now() - daily).total_seconds() / 3600
        add('Daily backup to S3', 'FAIL' if hrs > 50 else 'WARN' if hrs > 26 else 'OK',
            f'last at {daily:%d-%b %H:%M} ({ago(daily)})', 'Runs 21:07 daily')


def check_nightly_restart():
    try:
        mtime = datetime.fromtimestamp(os.path.getmtime(RESTART_LOG))
        with open(RESTART_LOG, 'rb') as f:
            f.seek(max(0, os.path.getsize(RESTART_LOG) - 4000))
            tail = f.read().decode(errors='replace')
    except OSError:
        return add('Nightly 3 AM app restart', 'WARN', 'restart.log not found')
    hrs = (datetime.now() - mtime).total_seconds() / 3600
    done = 'CLEANUP COMPLETED' in tail
    st = 'OK' if hrs <= 26 and done else 'WARN'
    add('Nightly 3 AM app restart', st, f'last ran {mtime:%d-%b %H:%M}' + ('' if done else ', did not finish'))


def check_restarts_24h():
    code, out = run("sudo -n journalctl --since '24 hours ago' --no-pager -o short-iso -u mysql -u pm2-ubuntu 2>/dev/null")
    # e.g. "2026-12-10T06:06:25+05:30 host systemd[1]: Started mysql.service - MySQL Community Server."
    hits = re.findall(r'^\S+T(\d\d:\d\d)\S* \S+ systemd\[1\]: Started (mysql|pm2-ubuntu)\.service', out, re.M)
    if hits:
        add('Service restarts (24h)', 'OK', ', '.join(f'{svc.replace("-ubuntu", "")} at {t}' for t, svc in hits),
            'Usually the automatic security updates around 06:00')


def check_reboot_pending():
    path = '/var/run/reboot-required'
    if os.path.exists(path):
        # The marker file is re-touched by every update, so date the pending reboot from the
        # first kernel installed after the last boot (falls back to the marker's own date).
        code, kern = run("uname -r")
        code, boot_s = run("uptime -s")
        boot = datetime.strptime(boot_s, '%Y-%m-%d %H:%M:%S').timestamp() if boot_s else 0
        newer = [os.path.getmtime(os.path.join('/boot', f)) for f in os.listdir('/boot')
                 if f.startswith('vmlinuz-') and f != f'vmlinuz-{kern}'
                 and os.path.getmtime(os.path.join('/boot', f)) > boot]
        since = datetime.fromtimestamp(min(newer) if newer else os.path.getmtime(path))
        days = (datetime.now() - since).days
        add('Reboot pending (kernel/security updates)', 'WARN' if days >= 14 else 'OK',
            f'since {since:%d-%b-%Y} ({days} days); running {kern}',
            'Reboot at a quiet hour to apply. Warn after 14 days.')


def check_failed_units():
    code, out = run("systemctl --failed --no-legend --plain | awk '{print $1}'")
    units = [u for u in out.split() if u]
    add('Failed system services', 'WARN' if units else 'OK', ', '.join(units) if units else 'none')


def check_uptime():
    code, out = run("uptime -s")
    code2, load = run("cut -d' ' -f1-3 /proc/loadavg")
    add('Server', 'OK', f'up since {out}, load {load}')


def check_app_errors(state):
    try:
        st = os.stat(APP_ERROR_LOG)
        with open(APP_ERROR_LOG, errors='replace') as f:
            lines = f.readlines()
    except OSError:
        return
    # Count error headlines, not stack-trace lines ("    at ...")
    heads = [l for l in lines if l.strip() and not l.startswith((' ', '\t'))]
    prev = state.get('app_error_log', {})
    new = heads[prev.get('count', 0):] if prev.get('inode') == st.st_ino else heads
    state['app_error_log'] = {'inode': st.st_ino, 'count': len(heads)}
    if not prev:
        return add('App error log', 'OK', f'{len(heads)} entries (baseline, first run)')
    top = {}
    for l in new:
        key = l.strip()[:90]
        top[key] = top.get(key, 0) + 1
    common = sorted(top.items(), key=lambda kv: -kv[1])[:3]
    note = ' | '.join(f'{n}x {k}' for k, n in common)
    add('New app errors since last check', 'WARN' if len(new) > 200 else 'OK', len(new), note)


# ---------------------------------------------------------------- main

def main():
    dry = '--dry-run' in sys.argv
    db = env_value('DB_NAME')
    if not db or not re.fullmatch(r'[A-Za-z0-9_]+', db):
        print(f'{datetime.now():%F %T} DB_NAME not found in {APP_DIR}/.env', file=sys.stderr)
        sys.exit(1)
    try:
        with open(STATE_FILE) as f:
            state = json.load(f)
    except (OSError, ValueError):
        state = {}

    for fn in (check_disk, check_memory, check_oom, check_pm2, check_http,
               lambda: check_mysql(db), check_backups, check_nightly_restart,
               check_restarts_24h, check_reboot_pending, check_failed_units,
               check_uptime, lambda: check_app_errors(state)):
        try:
            fn()
        except Exception as e:  # one broken check must not lose the report
            add(getattr(fn, '__name__', 'check'), 'WARN', 'check failed', repr(e)[:200])

    overall = max((c['status'] for c in checks), key=lambda s: RANK[s])
    bad = [f"{c['name']}: {c['value']}" for c in checks if c['status'] != 'OK']
    summary = ('; '.join(bad) if bad else 'All good')[:500]

    if dry:
        print(json.dumps({'overall': overall, 'summary': summary, 'checks': checks}, indent=2))
        return

    now = datetime.now()  # server clock is IST; MySQL's is UTC, so don't use CURDATE()/NOW()
    sql = ("INSERT INTO t_system_health_report (report_date, run_at, host, overall_status, summary, checks_json) VALUES ("
           f"{sql_str(f'{now:%Y-%m-%d}')}, {sql_str(f'{now:%Y-%m-%d %H:%M:%S}')}, {sql_str(socket.gethostname())},{sql_str(overall)}, {sql_str(summary)}, "
           f"{sql_str(json.dumps(checks))});")
    code, out = mysql(db, sql)
    if code:
        print(f'{datetime.now():%F %T} insert failed: {out}', file=sys.stderr)
        sys.exit(1)
    with open(STATE_FILE, 'w') as f:
        json.dump(state, f)
    print(f'{datetime.now():%F %T} {overall}: {summary}')


if __name__ == '__main__':
    main()
