// Backups: a full copy of the database every night (14 kept on the volume), plus downloads on demand.
// Railway also snapshots the whole volume on its own schedule (set up separately).
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { db, all, setSetting } = require('./db');

const dir = () => path.join(config.dataDir, 'backups');

function snapshot(target) {
  const file = target || path.join(dir(), `rise-locating-${new Date().toISOString().slice(0, 10)}.db`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.unlinkSync(file);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}

function nightly(keep = 14) {
  const file = snapshot();
  const files = fs.readdirSync(dir()).filter((f) => /^rise-locating-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.unlinkSync(path.join(dir(), f));
  setSetting('last_backup_at', new Date().toISOString());
  return file;
}

function list() {
  if (!fs.existsSync(dir())) return [];
  return fs.readdirSync(dir()).filter((f) => f.endsWith('.db')).sort().reverse().map((f) => ({ file: f, bytes: fs.statSync(path.join(dir(), f)).size }));
}

const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function toCsv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');
}
const dealsCsv = () => toCsv(all('SELECT d.*, s.name AS stage_name FROM deals d LEFT JOIN stages s ON s.id = d.stage_id ORDER BY d.id'));
const invoicesCsv = () => toCsv(all('SELECT * FROM invoices ORDER BY id'));

module.exports = { snapshot, nightly, list, dir, dealsCsv, invoicesCsv, toCsv };
