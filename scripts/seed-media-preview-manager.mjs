import { createHmac, randomBytes, scryptSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const password = process.env.PREVIEW_MANAGER_PASSWORD || '';
const pepper = process.env.BANKRESANEH_AUTH_PEPPER || '';
if (password.length < 12) throw new Error('PREVIEW_MANAGER_PASSWORD must contain at least 12 characters.');
if (!/^[a-f0-9]{64}$/i.test(pepper)) throw new Error('BANKRESANEH_AUTH_PEPPER must be exactly 64 hexadecimal characters.');

const salt = randomBytes(16).toString('hex');
const derivedKey = scryptSync(password, Buffer.from(salt, 'hex'), 32, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
const mac = createHmac('sha256', Buffer.from(pepper, 'hex')).update(derivedKey).digest('hex');
const passwordHash = 'scrypt-peppered$131072$8$1$' + salt + '$' + mac;
const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
const sql = [
  "DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = 'preview-manager');",
  "INSERT INTO users (username, password_hash, role, name, created_at, last_seen, must_change_password, is_active, is_super_admin, permissions)",
  "VALUES ('preview-manager', " + quote(passwordHash) + ", 'manager', 'Media Preview Manager', unixepoch(), 0, 1, 1, 1, '')",
  "ON CONFLICT(username) DO UPDATE SET password_hash=excluded.password_hash, role='manager', name=excluded.name, created_at=excluded.created_at, last_seen=0, must_change_password=1, is_active=1, is_super_admin=1, permissions='';"
].join('\n') + '\n';
writeFileSync('/tmp/bankresaneh-media-preview-manager.sql', sql, { mode: 0o600 });
process.stdout.write('Prepared preview manager seed SQL; credentials are not printed.\n');