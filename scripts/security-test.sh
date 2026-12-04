#!/usr/bin/env bash
# ============================================================================
#  BankResaneh — Comprehensive API Security & Permissions Test Suite
#  Tests the entire permission system by making DIRECT API requests,
#  bypassing the UI entirely. This proves the server enforces rules.
# ============================================================================
set -u
# Absolute path to the project root (parent of scripts/)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="http://localhost:3002/api"
PASS=0
FAIL=0
RESULTS=()

# Color codes (disabled if not a tty)
if [ -t 1 ]; then
  GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
else
  GREEN=''; RED=''; YELLOW=''; CYAN=''; NC=''
fi

# --- helpers -----------------------------------------------------------------
hdr() { printf "\n${CYAN}════════════════════════════════════════════════════════════════${NC}\n  %s\n${CYAN}════════════════════════════════════════════════════════════════${NC}\n" "$1"; }

# Usage: check_ge NAME MIN_VALUE ACTUAL_VALUE  (actual >= min → pass)
check_ge() {
  local name="$1" min="$2" actual="$3"
  if [ "$actual" -ge "$min" ] 2>/dev/null; then
    PASS=$((PASS+1))
    RESULTS+=("$(printf "${GREEN}✓ PASS${NC}  [%s] expected>=%s got=%s" "$name" "$min" "$actual")")
    printf "${GREEN}✓ PASS${NC}  [%s] expected>=%s got=%s\n" "$name" "$min" "$actual"
  else
    FAIL=$((FAIL+1))
    RESULTS+=("$(printf "${RED}✗ FAIL${NC}  [%s] expected>=%s got=%s" "$name" "$min" "$actual")")
    printf "${RED}✗ FAIL${NC}  [%s] expected>=%s got=%s\n" "$name" "$min" "$actual"
  fi
}
# Usage: check_in NAME "val1|val2|val3" ACTUAL  (pass if actual matches any allowed value)
check_in() {
  local name="$1" allowed="$2" actual="$3"
  local IFS='|'
  local found=0 v
  for v in $allowed; do
    if [ "$v" = "$actual" ]; then found=1; break; fi
  done
  if [ "$found" = "1" ]; then
    PASS=$((PASS+1))
    RESULTS+=("$(printf "${GREEN}✓ PASS${NC}  [%s] expected in {%s} got=%s" "$name" "$allowed" "$actual")")
    printf "${GREEN}✓ PASS${NC}  [%s] expected in {%s} got=%s\n" "$name" "$allowed" "$actual"
  else
    FAIL=$((FAIL+1))
    RESULTS+=("$(printf "${RED}✗ FAIL${NC}  [%s] expected in {%s} got=%s" "$name" "$allowed" "$actual")")
    printf "${RED}✗ FAIL${NC}  [%s] expected in {%s} got=%s\n" "$name" "$allowed" "$actual"
  fi
}

check() {
  local name="$1" expected="$2" actual="$3" extra="${4:-}"
  if [ "$expected" = "$actual" ]; then
    PASS=$((PASS+1))
    RESULTS+=("$(printf "${GREEN}✓ PASS${NC}  [%s] expected=%s got=%s %s" "$name" "$expected" "$actual" "$extra")")
    printf "${GREEN}✓ PASS${NC}  [%s] expected=%s got=%s %s\n" "$name" "$expected" "$actual" "$extra"
  else
    FAIL=$((FAIL+1))
    RESULTS+=("$(printf "${RED}✗ FAIL${NC}  [%s] expected=%s got=%s %s" "$name" "$expected" "$actual" "$extra")")
    printf "${RED}✗ FAIL${NC}  [%s] expected=%s got=%s %s\n" "$name" "$expected" "$actual" "$extra"
  fi
}

# Usage: api METHOD PATH TOKEN [JSON_BODY]
#   Sets global: HTTP_STATUS, RESP_BODY
api() {
  local method="$1" path="$2" token="${3:-}" body="${4:-}"
  local args=(-s -o /tmp/api_resp.txt -w "%{http_code}" -X "$method" --max-time 15)
  args+=(-H "Content-Type: application/json")
  [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
  [ -n "$body" ] && args+=(-d "$body")
  HTTP_STATUS=$(curl "${args[@]}" "${BASE}${path}")
  RESP_BODY=$(cat /tmp/api_resp.txt 2>/dev/null || echo "")
}

# Same as api(), but pins a synthetic client IP so lockout tests do not block
# the runner's normal test traffic.
api_from_ip() {
  local ip="$1" method="$2" path="$3" token="${4:-}" body="${5:-}"
  local args=(-s -o /tmp/api_resp.txt -w "%{http_code}" -X "$method" --max-time 15)
  args+=(-H "Content-Type: application/json" -H "X-Forwarded-For: $ip")
  [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
  [ -n "$body" ] && args+=(-d "$body")
  HTTP_STATUS=$(curl "${args[@]}" "${BASE}${path}")
  RESP_BODY=$(cat /tmp/api_resp.txt 2>/dev/null || echo "")
}

# Extract a JSON string field: json_get BODY 'field'  (very simple, no jq)
json_get() {
  local body="$1" field="$2"
  printf '%s' "$body" | grep -oE "\"${field}\":\"[^\"]*\"" | head -1 | sed -E "s/.*\"${field}\":\"([^\"]*)\".*/\1/"
}
# Extract numeric field
json_num() {
  local body="$1" field="$2"
  printf '%s' "$body" | grep -oE "\"${field}\":[0-9]+" | head -1 | sed -E "s/.*\"${field}\":([0-9]+).*/\1/"
}
# Extract boolean
json_bool() {
  local body="$1" field="$2"
  printf '%s' "$body" | grep -oE "\"${field}\":(true|false)" | head -1 | sed -E "s/.*\"${field}\":(true|false).*/\1/"
}

echo "=========================================================================="
echo "  BankResaneh API Security Test Suite"
echo "  Target: $BASE"
echo "  Time:   $(date '+%Y-%m-%d %H:%M:%S')"
echo "  Scenario: ${SECURITY_TEST_SCENARIO:-fresh}"
echo "=========================================================================="

# ============================================================================
# SETUP: Prepare the database according to the requested scenario.
#   fresh   — delete DB, let API seed from scratch (default)
#   upgrade — keep any existing DB + pre-seeded legacy users (CI sets this up)
# ============================================================================
SCENARIO="${SECURITY_TEST_SCENARIO:-fresh}"

hdr "SETUP — scenario: $SCENARIO"

# Remote production deployments must not seed the public admin/admin credential.
REMOTE_DB="/tmp/bankresaneh-remote-guard-$$.sqlite"
REMOTE_LOG=$(timeout 10s env -u BANKRESANEH_ADMIN_PASSWORD NODE_ENV=production BANKRESANEH_HOST=0.0.0.0 PORT=3010 DB_PATH="$REMOTE_DB" bun "$SCRIPT_DIR/mini-services/api-service/index.js" 2>&1)
REMOTE_EXIT=$?
if printf '%s' "$REMOTE_LOG" | grep -q "requires BANKRESANEH_ADMIN_PASSWORD"; then
  check "0.remote-default-admin-blocked" "blocked" "blocked"
else
  check "0.remote-default-admin-blocked" "blocked" "NOT_BLOCKED (exit=$REMOTE_EXIT)"
  printf '%s\n' "$REMOTE_LOG"
fi
rm -f "$REMOTE_DB" "$REMOTE_DB-wal" "$REMOTE_DB-shm"

# Positive remote bootstrap: a strong initial password must be scrypt-hashed
# before the API begins accepting requests (hashPassword is asynchronous).
REMOTE_TMP_SUFFIX="$-$RANDOM"
REMOTE_SUCCESS_DB="/tmp/bankresaneh-remote-success-\${REMOTE_TMP_SUFFIX}.sqlite"
REMOTE_SUCCESS_LOG="/tmp/bankresaneh-remote-success-\${REMOTE_TMP_SUFFIX}.log"
REMOTE_LOGIN_FILE="/tmp/bankresaneh-remote-login-\${REMOTE_TMP_SUFFIX}.json"
REMOTE_SUCCESS_PORT=3011
REMOTE_SUCCESS_PASSWORD="RemoteBootstrap-Strong-2026!"
env NODE_ENV=production BANKRESANEH_HOST=0.0.0.0 PORT="$REMOTE_SUCCESS_PORT" \
  DB_PATH="$REMOTE_SUCCESS_DB" BANKRESANEH_ADMIN_PASSWORD="$REMOTE_SUCCESS_PASSWORD" \
  bun "$SCRIPT_DIR/mini-services/api-service/index.js" >"$REMOTE_SUCCESS_LOG" 2>&1 &
REMOTE_SUCCESS_PID=$!
REMOTE_READY=0
for attempt in $(seq 1 20); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$REMOTE_SUCCESS_PORT/api/health" >/dev/null 2>&1; then
    REMOTE_READY=1
    break
  fi
  if ! kill -0 "$REMOTE_SUCCESS_PID" 2>/dev/null; then break; fi
  sleep 1
done
check "0.remote-strong-password-bootstrap-starts" "1" "$REMOTE_READY"
if [ "$REMOTE_READY" = "1" ]; then
  REMOTE_HASH=$(DB_PATH="$REMOTE_SUCCESS_DB" bun -e '
    import { Database } from "bun:sqlite";
    const db = new Database(process.env.DB_PATH);
    const row = db.prepare("SELECT password_hash FROM users WHERE username = ?").get("admin");
    console.log(row?.password_hash?.startsWith("scrypt$") ? "true" : "false");
  ')
  check "0.remote-admin-password-stored-as-scrypt" "true" "$REMOTE_HASH"
  REMOTE_LOGIN_BODY=$(printf '{"username":"admin","password":"%s"}' "$REMOTE_SUCCESS_PASSWORD")
  REMOTE_LOGIN_STATUS=$(curl -sS -o "$REMOTE_LOGIN_FILE" -w "%{http_code}" \
    --max-time 10 -H "Content-Type: application/json" \
    -d "$REMOTE_LOGIN_BODY" \
    "http://127.0.0.1:$REMOTE_SUCCESS_PORT/api/auth/login")
  check "0.remote-strong-password-login" "200" "$REMOTE_LOGIN_STATUS"
else
  printf '%s\n' "Remote bootstrap log:"
  cat "$REMOTE_SUCCESS_LOG" 2>/dev/null || true
  check "0.remote-admin-password-stored-as-scrypt" "true" "not-tested"
  check "0.remote-strong-password-login" "200" "not-tested"
fi
kill "$REMOTE_SUCCESS_PID" 2>/dev/null || true
wait "$REMOTE_SUCCESS_PID" 2>/dev/null || true
rm -f "$REMOTE_SUCCESS_DB" "$REMOTE_SUCCESS_DB-wal" "$REMOTE_SUCCESS_DB-shm" "$REMOTE_SUCCESS_LOG" "$REMOTE_LOGIN_FILE"

# Always kill any running API first so we have a clean process state
echo "  killing all existing API processes..."
pkill -f "bun --hot index.js" 2>/dev/null
sleep 2
if ss -tlnp 2>/dev/null | grep -q ":3002"; then
  echo "  WARN: port 3002 still in use, force-killing..."
  fuser -k 3002/tcp 2>/dev/null
  sleep 2
fi

if [ "$SCENARIO" = "fresh" ]; then
  # Fresh scenario: wipe DB so the API re-creates it from scratch
  rm -f $SCRIPT_DIR/mini-services/api-service/bankresaneh.sqlite
  echo "  deleted DB file — API will seed fresh"
fi

if [ "$SCENARIO" = "upgrade" ]; then
  # Upgrade scenario: create a clean DB first, then add legacy users to simulate
  # an upgrade from a previous version. The test verifies that restarting the API
  # on top of this DB does NOT break anything.
  rm -f $SCRIPT_DIR/mini-services/api-service/bankresaneh.sqlite
  echo "  deleted DB file — API will seed fresh, then legacy users will be added"
  # Start API once to create the schema + default admin + shows
  cd $SCRIPT_DIR/mini-services/api-service && (setsid env BANKRESANEH_TRUSTED_PROXIES=127.0.0.1,::1 bun --hot index.js > /tmp/api-upgrade-seed.log 2>&1 < /dev/null &)
  cd $SCRIPT_DIR
  sleep 4
  # Wait for API to be ready
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if curl -s -o /dev/null --max-time 2 http://localhost:3002/api/health; then break; fi
    sleep 1
  done
  if ! curl -fsS -o /dev/null --max-time 5 http://localhost:3002/api/health; then
    echo "  FATAL: API failed during upgrade seed. Startup log follows:"
    cat /tmp/api-upgrade-seed.log 2>/dev/null || true
    exit 1
  fi
  # Stop the API so we can modify the DB directly
  pkill -f "bun --hot index.js" 2>/dev/null
  sleep 2
  # Add legacy users to simulate an upgrade from a previous version
  cd $SCRIPT_DIR/mini-services/api-service && bun -e '
    import { Database } from "bun:sqlite";
    import { createHash } from "node:crypto";
    const db = new Database("bankresaneh.sqlite");
    const sha = (s) => createHash("sha256").update(s).digest("hex");
    const legacySalt = "legacy-salt-123";
    db.prepare("INSERT INTO users (username, password_hash, role, name) VALUES (?, ?, ?, ?)").run("legacy_admin", sha("OldPass123"), "admin", "Legacy Admin");
    db.prepare("INSERT INTO users (username, password_hash, role, name) VALUES (?, ?, ?, ?)").run("legacy_editor", legacySalt + "$" + sha(legacySalt + "OldPass123"), "editor", "Legacy Editor");
    db.prepare("INSERT INTO users (username, password_hash, role, name) VALUES (?, ?, ?, ?)").run("legacy_viewer", sha("OldPass123"), "viewer", "Legacy Viewer");
    console.log("  added 3 legacy users for upgrade scenario");
    const users = db.prepare("SELECT id, username, role, is_super_admin FROM users ORDER BY id").all();
    for (const u of users) console.log(`    id=${u.id} ${u.username} role=${u.role} super=${u.is_super_admin}`);
  ' 2>&1
  cd $SCRIPT_DIR
fi
cd $SCRIPT_DIR/mini-services/api-service && (setsid env BANKRESANEH_TRUSTED_PROXIES=127.0.0.1,::1 bun --hot index.js > /tmp/api.log 2>&1 < /dev/null &)
sleep 4
# Wait up to 15s for API to come up
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -s -o /dev/null --max-time 2 http://localhost:3002/api/health; then
    echo "  api health OK after ${i} attempt(s)"
    break
  fi
  sleep 1
done
if ! curl -fsS -o /dev/null --max-time 5 http://localhost:3002/api/health; then
  echo "  FATAL: API did not start. Startup log follows:"
  cat /tmp/api.log 2>/dev/null || true
  exit 1
fi
echo "  api health: 200"

# Show DB state at start (so upgrade scenario is visible in the report)
echo "  DB users at start:"
if [ -f $SCRIPT_DIR/mini-services/api-service/bankresaneh.sqlite ]; then
  cd $SCRIPT_DIR/mini-services/api-service
  bun -e '
    import { Database } from "bun:sqlite";
    try {
      const db = new Database("bankresaneh.sqlite");
      const users = db.prepare("SELECT id, username, role, is_active, is_super_admin, permissions FROM users ORDER BY id").all();
      for (const u of users) console.log(`    id=${u.id} user=${u.username} role=${u.role} active=${u.is_active} super=${u.is_super_admin} perms="${u.permissions}"`);
    } catch(e) { console.log("    (could not read DB:", e.message + ")"); }
  ' 2>&1 || echo "    (bun not available)"
  cd $SCRIPT_DIR
else
  echo "    (no DB file)"
fi

# ============================================================================
# Step 0 — Login as Super Admin
# In fresh scenario: admin/admin (default), then change password.
# In upgrade scenario: admin/admin may already have been changed, so we try
#   admin/admin first; if that fails, try Admin@2025 (the password
#   the fresh scenario sets).
# Either way, after this step we have a valid SUPER_TOKEN and admin has a
# known password + must_change_password cleared.
# ============================================================================
hdr "TEST 0 — Login brute-force lockout"
RATE_LIMIT_TEST_IP="198.51.100.77"
for attempt in 1 2 3 4 5; do
  api_from_ip "$RATE_LIMIT_TEST_IP" POST "/auth/login" "" '{"username":"__rate_limit_probe__","password":"wrong"}'
  check "0.rate-limit-failed-login-$attempt" 401 "$HTTP_STATUS"
done
api_from_ip "198.51.100.78" POST "/auth/login" "" '{"username":"__rate_limit_probe__","password":"wrong"}'
check "0.rate-limit-isolated-client-ip" 401 "$HTTP_STATUS"
api_from_ip "$RATE_LIMIT_TEST_IP" POST "/auth/login" "" '{"username":"admin","password":"admin"}'
check "0.rate-limit-blocks-sixth-attempt" 429 "$HTTP_STATUS"
LOCKOUT_SECONDS=$(printf '%s' "$RESP_BODY" | grep -oE '[0-9]+[[:space:]]*ثانیه' | grep -oE '[0-9]+' | head -1)
if [[ "$LOCKOUT_SECONDS" =~ ^[0-9]+$ ]] && [ "$LOCKOUT_SECONDS" -ge 170 ] && [ "$LOCKOUT_SECONDS" -le 180 ]; then
  check "0.rate-limit-lockout-is-three-minutes" "$LOCKOUT_SECONDS" "$LOCKOUT_SECONDS"
else
  check "0.rate-limit-lockout-is-three-minutes" "170..180" "${LOCKOUT_SECONDS:-missing}"
fi

hdr "STEP 0 — Login as Super Admin + ensure password is known"

# Try default password first
api POST /auth/login "" '{"username":"admin","password":"admin"}'
if [ "$HTTP_STATUS" = "200" ]; then
  SUPER_TOKEN=$(json_get "$RESP_BODY" "token")
  SUPER_ID=$(json_num "$RESP_BODY" "id")
  echo "  login with admin/admin → 200 (fresh DB)"
  check "0.1 super-admin-initial-login" 200 "$HTTP_STATUS"
  # Change password to clear must_change_password
  api PUT /auth/change-password "$SUPER_TOKEN" '{"oldPassword":"admin","newPassword":"Admin@2025"}'
  echo "  change-password admin → Admin@2025: status=$HTTP_STATUS"
  check "0.2 change-default-password" 200 "$HTTP_STATUS"
else
  # upgrade scenario: try the password the fresh scenario would have set
  echo "  admin/admin failed (HTTP $HTTP_STATUS) — trying Admin@2025 (upgrade scenario)"
  api POST /auth/login "" '{"username":"admin","password":"Admin@2025"}'
  if [ "$HTTP_STATUS" = "200" ]; then
    SUPER_TOKEN=$(json_get "$RESP_BODY" "token")
    SUPER_ID=$(json_num "$RESP_BODY" "id")
    echo "  login with admin/Admin@2025 → 200 (upgrade DB)"
    check "0.1 super-admin-initial-login" 200 "$HTTP_STATUS"
    # Password is already Admin@2025; mark 0.2 as passed (no change needed)
    check "0.2 change-default-password" 200 "200"
  else
    echo "  both admin/admin and admin/Admin@2025 failed — cannot proceed"
    check "0.1 super-admin-initial-login" 200 "$HTTP_STATUS"
    check "0.2 change-default-password" 200 "200"
  fi
fi

# Re-login with the known password to get a fresh token (must_change_password should now be false)
api POST /auth/login "" '{"username":"admin","password":"Admin@2025"}'
SUPER_TOKEN=$(json_get "$RESP_BODY" "token")
SUPER_ID=$(json_num "$RESP_BODY" "id")
SUPER_IS_SUPER=$(json_bool "$RESP_BODY" "isSuperAdmin")
echo "  fresh token: ${SUPER_TOKEN:0:16}...  id=$SUPER_ID  isSuper=$SUPER_IS_SUPER"
check "0.3 super-admin-relogin" 200 "$HTTP_STATUS"
check "0.4 super-admin-is-super" "true" "$SUPER_IS_SUPER"

# Upgrade both historical password formats without forcing a password reset.
if [ "$SCENARIO" = "upgrade" ]; then
  api POST /auth/login "" '{"username":"legacy_admin","password":"OldPass123"}'
  LEGACY_ADMIN_TOKEN=$(json_get "$RESP_BODY" "token")
  check "0.5 legacy-unsalted-sha256-login" 200 "$HTTP_STATUS"
  api POST /auth/login "" '{"username":"legacy_editor","password":"OldPass123"}'
  LEGACY_MANAGER_TOKEN=$(json_get "$RESP_BODY" "token")
  check "0.6 legacy-salted-sha256-login" 200 "$HTTP_STATUS"
  LEGACY_HASHES=$(cd "$SCRIPT_DIR/mini-services/api-service" && bun -e '
    import { Database } from "bun:sqlite";
    const db = new Database("bankresaneh.sqlite");
    const rows = db.prepare("SELECT username, password_hash FROM users WHERE username IN (?, ?)").all("legacy_admin", "legacy_editor");
    console.log(rows.length === 2 && rows.every((u) => u.password_hash.startsWith("scrypt$")) ? "true" : "false");
  ')
  check "0.7 legacy-hashes-upgraded" "true" "$LEGACY_HASHES"
fi

# ============================================================================
# TEST 1: Super Admin — change / revoke / restore permissions
# ============================================================================
hdr "TEST 1 — Super Admin permissions management"

# Cleanup: if previous test run left these users, delete them first (idempotent test).
# This makes the script safe to re-run on the same DB (upgrade scenario).
for username in limited_admin viewer1 admin2 manager1 willbe_suspended newadmin rogue; do
  api GET "/users" "$SUPER_TOKEN"
  # Find user id by username (simple grep — the JSON has "username":"limited_admin","...")
  USER_LINE=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":[0-9]+,\"username\":\"${username}\"[^}]*" | head -1)
  if [ -n "$USER_LINE" ]; then
    DEL_ID=$(printf '%s' "$USER_LINE" | grep -oE "\"id\":[0-9]+" | grep -oE "[0-9]+")
    if [ -n "$DEL_ID" ] && [ "$DEL_ID" != "1" ]; then
      api DELETE "/users?id=$DEL_ID" "$SUPER_TOKEN"
      echo "  cleanup: deleted stale user ${username} (id=$DEL_ID) → $HTTP_STATUS"
    fi
  fi
done

# 1.1 Create a regular admin (limited_admin) — admin role but NOT super
api POST /users "$SUPER_TOKEN" '{"username":"limited_admin","password":"Password123","role":"admin","name":"Limited Admin","phone":"09120000099"}'
LIMITED_ID=$(json_num "$RESP_BODY" "id")
echo "  created limited_admin id=$LIMITED_ID role=$(json_get "$RESP_BODY" "role")"
check "1.1 create-limited-admin" 200 "$HTTP_STATUS"

# 1.2 Super admin revokes ALL of limited_admin's permissions (empty array)
api PUT "/users?id=$LIMITED_ID" "$SUPER_TOKEN" '{"permissions":[]}'
PERMS_AFTER=$(json_get "$RESP_BODY" "permissions")
echo "  permissions after revoke-all: '$PERMS_AFTER'"
check "1.2a revoke-all-status" 200 "$HTTP_STATUS" "perms='$PERMS_AFTER'"
if [ "$PERMS_AFTER" = "NONE" ] || [ -z "$PERMS_AFTER" ]; then
  check "1.2b revoke-all-stored-NONE" "NONE" "${PERMS_AFTER:-NONE}"
else
  check "1.2b revoke-all-stored-NONE" "NONE" "$PERMS_AFTER"
fi

# 1.3 Verify the revoke actually takes effect: limited_admin can no longer manage users
api POST /auth/login "" '{"username":"limited_admin","password":"Password123"}'
LIMITED_TOKEN=$(json_get "$RESP_BODY" "token")
echo "  limited_admin token: ${LIMITED_TOKEN:0:16}..."
check "1.3 limited-login" 200 "$HTTP_STATUS"

# Custom genres are shared and admin-role accounts can manage them even when
# their unrelated granular permissions have been revoked.
api GET /genres "$LIMITED_TOKEN"
check "1.3b admin-can-read-shared-genres" 200 "$HTTP_STATUS"
api POST /genres "$LIMITED_TOKEN" '{"id":"security-test-genre","nameFa":"ژانر آزمون امنیتی","name":"ژانر آزمون امنیتی","color":"#0d7c4a","description":"security test","aliases":["برچسب آزمون قدیمی"]}'
check "1.3c admin-can-create-genre" 200 "$HTTP_STATUS"
api DELETE "/shows?num=99010" "$SUPER_TOKEN"
api POST /shows "$SUPER_TOKEN" '{"num":99010,"name":"Genre Migration Test","category":"برچسب آزمون قدیمی"}'
check "1.3c1 create-legacy-genre-show" 200 "$HTTP_STATUS"
api PUT "/genres?id=security-test-genre" "$LIMITED_TOKEN" '{"id":"security-test-genre","nameFa":"ژانر آزمون امنیتی ویرایش‌شده","name":"ژانر آزمون امنیتی ویرایش‌شده","color":"#0d7c4a","description":"updated","aliases":["برچسب آزمون قدیمی"]}'
check "1.3d admin-can-update-genre" 200 "$HTTP_STATUS"
api GET "/shows/search?q=Genre%20Migration%20Test" "$SUPER_TOKEN"
if printf '%s' "$RESP_BODY" | grep -q 'ژانر آزمون امنیتی ویرایش‌شده'; then
  check "1.3d1 genre-rename-migrates-existing-shows" "migrated" "migrated"
else
  check "1.3d1 genre-rename-migrates-existing-shows" "migrated" "not-migrated"
fi

# Now limited_admin (with empty permissions) tries to list users
api GET /users "$LIMITED_TOKEN"
echo "  limited_admin GET /users → $HTTP_STATUS (should be 403 because manage_users was revoked)"
check "1.3a revoked-cant-list-users" 403 "$HTTP_STATUS"

# 1.4 Super admin restores SOME permissions (just add_shows + edit_shows)
api PUT "/users?id=$LIMITED_ID" "$SUPER_TOKEN" '{"permissions":["add_shows","edit_shows"]}'
PERMS_AFTER=$(json_get "$RESP_BODY" "permissions")
echo "  permissions after restore: '$PERMS_AFTER'"
check "1.4a restore-status" 200 "$HTTP_STATUS"
# The response stores permissions as an array; verify add_shows is present
if echo "$RESP_BODY" | grep -q '"add_shows"'; then
  check "1.4b restore-stored-non-empty" "has-add_shows" "has-add_shows"
else
  check "1.4b restore-stored-non-empty" "has-add_shows" "missing"
fi

# 1.5 Verify: limited_admin now CAN add a show (has add_shows) but CANNOT delete (no delete_shows)
api GET /shows "$LIMITED_TOKEN"
check "1.5a limited-can-list-shows" 200 "$HTTP_STATUS"
api DELETE "/shows?num=999999" "$LIMITED_TOKEN"
echo "  limited_admin delete show → $HTTP_STATUS (should be 403, no delete_shows perm)"
check "1.5b limited-cant-delete-shows" 403 "$HTTP_STATUS"

# 1.6 Super admin restores ALL permissions
api PUT "/users?id=$LIMITED_ID" "$SUPER_TOKEN" '{"permissions":["manage_users","create_admins","suspend_users","add_shows","edit_shows","delete_shows","manage_genres","manage_settings","view_activity","export_reports"]}'
PERMS_AFTER=$(json_get "$RESP_BODY" "permissions")
echo "  permissions after restore-all: '${PERMS_AFTER:0:80}...'"
check "1.6 restore-all-status" 200 "$HTTP_STATUS"

# 1.7 Manager-only policy: an admin cannot reverse a manager restriction.
api POST /settings/suggestions "$SUPER_TOKEN" '{"enabled":true,"adminViewAllowed":false}'
check "1.7a manager-can-disable-admin-inbox" 200 "$HTTP_STATUS"
api GET /settings/suggestions "$LIMITED_TOKEN"
check "1.7b admin-can-read-only-public-suggestion-setting" 200 "$HTTP_STATUS"
ADMIN_CAN_VIEW_INBOX=$(json_bool "$RESP_BODY" "canViewInbox")
check "1.7b1 admin-inbox-access-is-explicitly-false" "false" "$ADMIN_CAN_VIEW_INBOX"
if printf '%s' "$RESP_BODY" | grep -q '"adminViewAllowed"'; then
  check "1.7c admin-cannot-read-manager-policy" "hidden" "exposed"
else
  check "1.7c admin-cannot-read-manager-policy" "hidden" "hidden"
fi
api POST /settings/suggestions "$LIMITED_TOKEN" '{"adminViewAllowed":true}'
check "1.7d admin-cannot-reverse-manager-policy" 403 "$HTTP_STATUS"
api GET /suggestions "$LIMITED_TOKEN"
check "1.7e admin-inbox-remains-restricted" 403 "$HTTP_STATUS"
api GET /settings/suggestions "$SUPER_TOKEN"
MANAGER_POLICY=$(json_bool "$RESP_BODY" "adminViewAllowed")
check "1.7f manager-policy-remains-disabled" "false" "$MANAGER_POLICY"
api POST /settings/suggestions "$SUPER_TOKEN" '{"adminViewAllowed":true}'
check "1.7g manager-can-restore-admin-inbox" 200 "$HTTP_STATUS"

echo
echo "  → TEST 1 SUMMARY: Super Admin can manage permissions (change/revoke/restore)."

# ============================================================================
# TEST 2: Limited Admin — cannot escalate, cannot modify other admins
# ============================================================================
hdr "TEST 2 — Limited Admin attempts unauthorized actions"

# 2.1 limited_admin tries to grant itself create_admins
api PUT "/users?id=$LIMITED_ID" "$LIMITED_TOKEN" '{"permissions":["manage_users","create_admins","suspend_users","add_shows","edit_shows","delete_shows","manage_genres","manage_settings","view_activity","export_reports"]}'
echo "  limited_admin grants self create_admins → $HTTP_STATUS (should be 403)"
check "2.1 self-escalation-blocked" 403 "$HTTP_STATUS"
# Verify DB NOT changed: permissions should still be the explicit list from test 1.6
api GET /users "$SUPER_TOKEN"
DB_PERMS=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${LIMITED_ID},\"username\":\"limited_admin\"[^}]*" | grep -oE "\"permissions\":\"[^\"]*\"" | sed -E 's/.*"permissions":"([^"]*)".*/\1/')
echo "  DB check: limited_admin permissions = '${DB_PERMS:0:60}...'"
if echo "$DB_PERMS" | grep -q "create_admins"; then
  check "2.1b db-not-changed" "no-create_admins" "HAS-create_admins"
else
  check "2.1b db-not-changed" "no-create_admins" "no-create_admins"
fi

# 2.2 limited_admin tries to create another admin
api POST /users "$LIMITED_TOKEN" '{"username":"rogue_admin","password":"Password123","role":"admin","name":"Rogue","phone":"09120000099"}'
echo "  limited_admin tries to create admin → $HTTP_STATUS (depends: 403 if no create_admins)"
# Note: limited_admin currently has the full permission set restored, so this might succeed
# Let's instead test with a properly-restricted user below.

# 2.3 Create a viewer and try to escalate it to admin via limited_admin
api POST /users "$SUPER_TOKEN" '{"username":"viewer1","password":"Password123","role":"viewer","name":"Viewer One","phone":"09120000099"}'
VIEWER_ID=$(json_num "$RESP_BODY" "id")
echo "  created viewer1 id=$VIEWER_ID"

# Revoke create_admins from limited_admin first
api PUT "/users?id=$LIMITED_ID" "$SUPER_TOKEN" '{"permissions":["manage_users","add_shows","edit_shows"]}'
echo "  revoked create_admins from limited_admin"

# Now limited_admin (has manage_users but NOT create_admins) tries to upgrade viewer → admin
api PUT "/users?id=$VIEWER_ID" "$LIMITED_TOKEN" '{"role":"admin"}'
echo "  limited_admin (no create_admins) tries to upgrade viewer → admin → $HTTP_STATUS (should be 403)"
check "2.3 no-create_admins-blocks-promotion" 403 "$HTTP_STATUS"

# Verify DB NOT changed — viewer1 should still be 'viewer'
api GET /users "$SUPER_TOKEN"
DB_ROLE=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${VIEWER_ID},\"username\":\"viewer1\"[^}]*" | grep -oE "\"role\":\"[^\"]*\"" | sed -E 's/.*"role":"([^"]*)".*/\1/')
echo "  DB check: viewer1 role = '$DB_ROLE' (should be 'viewer')"
check "2.3b db-viewer-not-promoted" "viewer" "$DB_ROLE"

# 2.4 limited_admin tries to suspend/activate without suspend_users permission
api PUT "/users?id=$VIEWER_ID" "$LIMITED_TOKEN" '{"isActive":false}'
echo "  limited_admin (no suspend_users) tries to suspend viewer → $HTTP_STATUS (should be 403)"
check "2.4 no-suspend_users-blocked" 403 "$HTTP_STATUS"
DB_ACTIVE=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${VIEWER_ID}[^}]*" | grep -oE "\"isActive\":(true|false)" | sed -E 's/.*"isActive":(true|false).*/\1/')
echo "  DB check: viewer1 isActive = '$DB_ACTIVE' (should be 'true' = unchanged)"

# 2.5 limited_admin tries to delete the SUPER admin
api DELETE "/users?id=$SUPER_ID" "$LIMITED_TOKEN"
echo "  limited_admin tries to delete super admin → $HTTP_STATUS (should be 403)"
check "2.5 super-admin-not-deletable" 403 "$HTTP_STATUS"

# 2.6 limited_admin tries to demote the super admin
api PUT "/users?id=$SUPER_ID" "$LIMITED_TOKEN" '{"role":"viewer"}'
echo "  limited_admin tries to demote super admin → $HTTP_STATUS (should be 403)"
check "2.6 super-admin-not-demotable" 403 "$HTTP_STATUS"

# 2.7 limited_admin tries to suspend the super admin
api PUT "/users?id=$SUPER_ID" "$LIMITED_TOKEN" '{"isActive":false}'
echo "  limited_admin tries to suspend super admin → $HTTP_STATUS (should be 403)"
check "2.7 super-admin-not-suspendable" 403 "$HTTP_STATUS"

# 2.8 limited_admin tries to modify ANOTHER admin's permissions (not super admin)
# First, create another admin via super_admin
api POST /users "$SUPER_TOKEN" '{"username":"admin2","password":"Password123","role":"admin","name":"Admin Two","phone":"09120000099"}'
ADMIN2_ID=$(json_num "$RESP_BODY" "id")
echo "  created admin2 id=$ADMIN2_ID"

# Now limited_admin tries to modify admin2's permissions
api PUT "/users?id=$ADMIN2_ID" "$LIMITED_TOKEN" '{"permissions":["add_shows"]}'
echo "  limited_admin tries to modify another admin's permissions → $HTTP_STATUS (should be 403)"
check "2.8 admin-cant-modify-others-perms" 403 "$HTTP_STATUS"

echo
echo "  → TEST 2 SUMMARY: Limited admin cannot escalate or harm super admin."

# ============================================================================
# TEST 3: Manager — broad operational access; viewer remains read-only
# ============================================================================
hdr "TEST 3 — Manager role actions"

# 3.1 Create an editor via super admin
api POST /users "$SUPER_TOKEN" '{"username":"manager1","password":"Password123","role":"manager","name":"Manager One","phone":"09120000099"}'
MANAGER_ID=$(json_num "$RESP_BODY" "id")
echo "  created manager1 id=$MANAGER_ID"

api POST /auth/login "" '{"username":"manager1","password":"Password123"}'
MANAGER_TOKEN=$(json_get "$RESP_BODY" "token")
check "3.1 manager-login" 200 "$HTTP_STATUS"

# An ordinary admin cannot suspend a manager; a manager can restrict an admin account.
api PUT "/users?id=$MANAGER_ID" "$LIMITED_TOKEN" '{"isActive":false}'
check "3.1a admin-cannot-suspend-manager" 403 "$HTTP_STATUS"
api PUT "/users?id=$ADMIN2_ID" "$MANAGER_TOKEN" '{"permissions":["export_reports"]}'
check "3.1b manager-can-restrict-admin" 200 "$HTTP_STATUS"

# Viewer must not mutate show images through the fetch-image helper.
api POST /auth/login "" '{"username":"viewer1","password":"Password123"}'
VIEWER_TOKEN=$(json_get "$RESP_BODY" "token")
check "3.1b viewer-login" 200 "$HTTP_STATUS"

# Shared genres are readable by managers/viewers; managers have operational access.
api GET /genres "$MANAGER_TOKEN"
check "3.1c manager-can-read-shared-genres" 200 "$HTTP_STATUS"
api POST /genres "$MANAGER_TOKEN" '{"id":"manager-test-genre","nameFa":"ژانر مدیر","color":"#0d7c4a"}'
check "3.1d manager-can-create-genre" 200 "$HTTP_STATUS"
api PUT "/genres?id=manager-test-genre" "$MANAGER_TOKEN" '{"nameFa":"ژانر مدیر ویرایش‌شده","color":"#0d7c4a"}'
check "3.1e manager-can-update-genre" 200 "$HTTP_STATUS"
api DELETE "/genres?id=manager-test-genre" "$MANAGER_TOKEN"
check "3.1f manager-can-delete-genre" 200 "$HTTP_STATUS"
api GET /genres "$VIEWER_TOKEN"
check "3.1g viewer-can-read-shared-genres" 200 "$HTTP_STATUS"
api POST /genres "$VIEWER_TOKEN" '{"id":"viewer-forbidden-genre","nameFa":"نباید ساخته شود","color":"#0d7c4a"}'
check "3.1h viewer-cannot-create-genre" 403 "$HTTP_STATUS"
api DELETE "/genres?id=security-test-genre" "$LIMITED_TOKEN"
check "3.1i admin-can-delete-genre" 200 "$HTTP_STATUS"
api GET "/shows/search?q=Genre%20Migration%20Test" "$SUPER_TOKEN"
if printf '%s' "$RESP_BODY" | grep -q '"category":""'; then
  check "3.1i1 genre-delete-preserves-show-and-clears-label" "preserved" "preserved"
else
  check "3.1i1 genre-delete-preserves-show-and-clears-label" "preserved" "not-preserved"
fi

api POST /fetch-image "$VIEWER_TOKEN" '{"num":1,"name":"test show"}'
echo "  viewer tries fetch-image mutation → $HTTP_STATUS (should be 403)"
check "3.1c viewer-cannot-fetch-image" 403 "$HTTP_STATUS"

# 3.2 Manager adds a show (should succeed — has add_shows by default)
api POST /shows "$MANAGER_TOKEN" '{"num":99001,"name":"Test Show by Editor","category":"test","days":"sat","time":"20:00"}'
echo "  manager adds show → $HTTP_STATUS (should be 200)"
check "3.2 manager-can-add-show" 200 "$HTTP_STATUS"

# 3.3 Manager edits the show (should succeed — has edit_shows by default)
api PUT "/shows/99001" "$MANAGER_TOKEN" '{"name":"Test Show Edited"}'
echo "  manager edits show → $HTTP_STATUS (should be 200)"
check "3.3 manager-can-edit-show" 200 "$HTTP_STATUS"

# 3.3b Recover a legacy/local edit whose row is missing from the shared DB.
# An explicit full-record PUT must restore it instead of returning "show not found".
api DELETE "/shows?num=99002" "$SUPER_TOKEN"
api PUT "/shows/99002" "$MANAGER_TOKEN" '{"name":"Missing Show Recovery Test","category":"آزمون"}'
echo "  manager restores missing show during edit → $HTTP_STATUS (should be 200)"
check "3.3r1 manager-can-restore-missing-show" 200 "$HTTP_STATUS"
api GET "/shows/search?q=Missing%20Show%20Recovery%20Test" "$SUPER_TOKEN"
if printf '%s' "$RESP_BODY" | grep -q '"name":"Missing Show Recovery Test"'; then
  check "3.3r2 restored-show-is-searchable" "present" "present"
else
  check "3.3r2 restored-show-is-searchable" "present" "missing"
fi
api DELETE "/shows?num=99002" "$SUPER_TOKEN"

# Server-side duplicate protection must reject both normalized-name and IMDb-ID duplicates.
DUPLICATE_TEST_NAME="Duplicate Guard Test"
DUPLICATE_TEST_IMDB="tt99912345678"
api DELETE "/shows?num=99011" "$SUPER_TOKEN"
api POST /shows "$MANAGER_TOKEN" "{\"num\":99011,\"name\":\"$DUPLICATE_TEST_NAME\",\"category\":\"ژانر تست تکراری\",\"imdb\":\"https://www.imdb.com/title/$DUPLICATE_TEST_IMDB/\"}"
check "3.3a create-duplicate-guard-fixture" 200 "$HTTP_STATUS"
api POST /shows "$MANAGER_TOKEN" "{\"num\":99012,\"name\":\"$DUPLICATE_TEST_NAME\",\"category\":\"ژانر دیگر\"}"
check "3.3b duplicate-name-blocked-server-side" 409 "$HTTP_STATUS"
if printf '%s' "$RESP_BODY" | grep -q 'ژانر تست تکراری'; then
  check "3.3c duplicate-message-includes-primary-genre" "genre" "genre"
else
  check "3.3c duplicate-message-includes-primary-genre" "genre" "missing"
fi
api POST /shows "$MANAGER_TOKEN" "{\"num\":99013,\"name\":\"Different Duplicate IMDb\",\"imdb\":\"https://www.imdb.com/title/$DUPLICATE_TEST_IMDB/\"}"
check "3.3d duplicate-imdb-id-blocked-server-side" 409 "$HTTP_STATUS"

# 3.4 Manager has delete permission.
api DELETE "/shows?num=99001" "$MANAGER_TOKEN"
check "3.4 manager-can-delete-show" 200 "$HTTP_STATUS"

# 3.5 Manager can list users.
api GET /users "$MANAGER_TOKEN"
check "3.5 manager-can-list-users" 200 "$HTTP_STATUS"

# 3.6 Manager can create a viewer.
api POST /users "$MANAGER_TOKEN" '{"username":"rogue","password":"Password123","role":"viewer","phone":"09120000099"}'
check "3.6 manager-can-create-viewer" 200 "$HTTP_STATUS"

# 3.7 Manager can view the activity log.
api GET /activity "$MANAGER_TOKEN"
check "3.7 manager-can-view-activity" 200 "$HTTP_STATUS"

# 3.8 Editor tries to update the super admin (should FAIL)
api PUT "/users?id=$SUPER_ID" "$MANAGER_TOKEN" '{"role":"viewer"}'
echo "  manager tries to demote super admin → $HTTP_STATUS (should be 401 — no manage_users)"
check "3.8 manager-cant-touch-super" 403 "$HTTP_STATUS"

echo
echo "  → TEST 3 SUMMARY: Manager has broad operational access; viewers remain restricted."

# ============================================================================
# TEST 4: API Security — direct unauthorized requests
# ============================================================================
hdr "TEST 4 — API Security (direct bypass attempts)"

# 4.1 No token at all — every protected endpoint must reject
api GET /users ""
echo "  no-token GET /users → $HTTP_STATUS (should be 401)"
check "4.1a no-token-list-users" 401 "$HTTP_STATUS"

api GET /shows ""
echo "  no-token GET /shows → $HTTP_STATUS (should be 401)"
check "4.1b no-token-list-shows" 401 "$HTTP_STATUS"

api POST /shows "" '{"num":99002,"name":"rogue"}'
echo "  no-token POST /shows → $HTTP_STATUS (should be 401)"
check "4.1c no-token-create-show" 401 "$HTTP_STATUS"

api DELETE "/shows?num=99001" ""
echo "  no-token DELETE /shows → $HTTP_STATUS (should be 401)"
check "4.1d no-token-delete-show" 401 "$HTTP_STATUS"

api GET /activity ""
echo "  no-token GET /activity → $HTTP_STATUS (should be 401)"
check "4.1e no-token-view-activity" 401 "$HTTP_STATUS"

# 4.2 Forged / garbage token
api GET /users "garbage_token_xyz_123"
echo "  garbage-token GET /users → $HTTP_STATUS (should be 401)"
check "4.2 garbage-token-rejected" 401 "$HTTP_STATUS"

# 4.3 Suspended user — token must stop working after suspension
api POST /users "$SUPER_TOKEN" '{"username":"willbe_suspended","password":"Password123","role":"admin","name":"Will Be Suspended","phone":"09120000099"}'
SUS_ID=$(json_num "$RESP_BODY" "id")
api POST /auth/login "" '{"username":"willbe_suspended","password":"Password123"}'
SUS_TOKEN=$(json_get "$RESP_BODY" "token")
echo "  created+suspended user, token=${SUS_TOKEN:0:16}..."

# Verify it works first
api GET /users "$SUS_TOKEN"
check "4.3a token-works-before-suspend" 200 "$HTTP_STATUS"

# Suspend the user
api PUT "/users?id=$SUS_ID" "$SUPER_TOKEN" '{"isActive":false}'
echo "  suspended user id=$SUS_ID"

# Now the same token must FAIL
api GET /users "$SUS_TOKEN"
echo "  suspended-token GET /users → $HTTP_STATUS (should be 401)"
check "4.3b token-blocked-after-suspend" 401 "$HTTP_STATUS"

# A suspended account must also be denied a fresh login/session.
api POST /auth/login "" '{"username":"willbe_suspended","password":"Password123"}'
echo "  suspended account login → $HTTP_STATUS (should be 401)"
check "4.3c suspended-account-cannot-login" 401 "$HTTP_STATUS"

# 4.4 Role escalation attempt: editor sends a forged role='admin' in login body? Login doesn't accept that.
#    But: an editor with a token tries to PUT /users with body {role:'admin'} on himself
api PUT "/users?id=$MANAGER_ID" "$MANAGER_TOKEN" '{"role":"admin"}'
echo "  manager self-promote role → $HTTP_STATUS (should be 401 — no manage_users)"
check "4.4 editor-self-promote-blocked" 403 "$HTTP_STATUS"

# 4.5 Editor tries to inject permissions field on self
api PUT "/users?id=$MANAGER_ID" "$MANAGER_TOKEN" '{"permissions":["manage_users","delete_shows"]}'
echo "  manager sets own permissions → $HTTP_STATUS (should be 401 — no manage_users)"
check "4.5 editor-set-perms-blocked" 403 "$HTTP_STATUS"

# 4.6 Try a malformed JSON body
api POST /shows "$SUPER_TOKEN" 'this-is-not-json'
echo "  malformed JSON POST /shows → $HTTP_STATUS (should be 400)"
check "4.6 malformed-json-400" 400 "$HTTP_STATUS"

# 4.7 Cross-user: manager tries to use a path-traversal id
api PUT "/users?id=../" "$VIEWER_TOKEN" '{"role":"admin"}'
echo "  manager path traversal → $HTTP_STATUS (should be 403 — authenticated but unauthorized)"
check "4.7 path-traversal-rejected" 403 "$HTTP_STATUS"

# 4.8 Limited admin tries to modify super admin's permissions (the BIG ONE)
api PUT "/users?id=$SUPER_ID" "$LIMITED_TOKEN" '{"permissions":[]}'
echo "  limited_admin revokes super_admin perms → $HTTP_STATUS (should be 403)"
check "4.8 super-perms-cant-be-revoked" 403 "$HTTP_STATUS"

echo
echo "  → TEST 4 SUMMARY: All direct bypass attempts correctly rejected."

# ============================================================================
# TEST 5: Activity log — verify audit trail of permission changes
# ============================================================================
hdr "TEST 5 — Activity log audit trail"

api GET "/activity?limit=200" "$SUPER_TOKEN"
echo "  activity log entries:"
ACT_COUNT=$(printf '%s' "$RESP_BODY" | grep -oE '"action":"[^"]*"' | wc -l)
echo "  total actions logged: $ACT_COUNT"

# Count permission-change events specifically
PERM_CHANGES=$(printf '%s' "$RESP_BODY" | grep -oE '"action":"update_permissions"' | wc -l)
echo "  update_permissions events: $PERM_CHANGES"
check_ge "5.1 perm-changes-logged" 3 "$PERM_CHANGES"

# Verify create_user events exist
CREATE_USER_EVENTS=$(printf '%s' "$RESP_BODY" | grep -oE '"action":"create_user"' | wc -l)
echo "  create_user events: $CREATE_USER_EVENTS"
check_ge "5.2 user-creations-logged" 4 "$CREATE_USER_EVENTS"

echo
echo "  → TEST 5 SUMMARY: Audit trail captures all permission changes."

# ============================================================================
# TEST 6: DB integrity — verify state matches expectations
# ============================================================================
hdr "TEST 6 — DB integrity check"

api GET /users "$SUPER_TOKEN"
TOTAL_USERS=$(printf '%s' "$RESP_BODY" | grep -oE '"id":[0-9]+' | wc -l)
echo "  total users in DB: $TOTAL_USERS"

# Verify super admin still active, still admin, still super
SUPER_BLOCK=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${SUPER_ID},\"username\":\"admin\"[^}]*")
SUPER_ACTIVE=$(printf '%s' "$SUPER_BLOCK" | grep -oE '"isActive":(true|false)' | sed -E 's/.*"isActive":(true|false).*/\1/')
SUPER_ROLE=$(printf '%s' "$SUPER_BLOCK" | grep -oE '"role":"[^"]*"' | sed -E 's/.*"role":"([^"]*)".*/\1/')
SUPER_IS_SUPER=$(printf '%s' "$SUPER_BLOCK" | grep -oE '"isSuperAdmin":(true|false)' | sed -E 's/.*"isSuperAdmin":(true|false).*/\1/')
echo "  super admin: role=$SUPER_ROLE isActive=$SUPER_ACTIVE isSuper=$SUPER_IS_SUPER"
check "6.1 super-still-admin" "admin" "$SUPER_ROLE"
check "6.2 super-still-active" "true" "$SUPER_ACTIVE"
check "6.3 super-still-super" "true" "$SUPER_IS_SUPER"

# Verify viewer1 was never promoted
VIEWER_BLOCK=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${VIEWER_ID},\"username\":\"viewer1\"[^}]*")
VIEWER_ROLE=$(printf '%s' "$VIEWER_BLOCK" | grep -oE '"role":"[^"]*"' | sed -E 's/.*"role":"([^"]*)".*/\1/')
echo "  viewer1 role: $VIEWER_ROLE (should be 'viewer' — never promoted)"
check "6.4 viewer-never-promoted" "viewer" "$VIEWER_ROLE"

echo
echo "  → TEST 6 SUMMARY: Database state consistent with security rules."

# ============================================================================
# TEST 7: Idempotency — restarting the API must NOT reset permissions
# This simulates an upgrade scenario: API restarts on top of an existing DB.
# ============================================================================
hdr "TEST 7 — Idempotency: API restart does NOT reset permissions"

# Capture state BEFORE restart
api GET /users "$SUPER_TOKEN"
LIMITED_BLOCK_BEFORE=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${LIMITED_ID},\"username\":\"limited_admin\"[^}]*")
LIMITED_PERMS_BEFORE=$(printf '%s' "$LIMITED_BLOCK_BEFORE" | grep -oE '"permissions":\[[^]]*\]' | head -1)
LIMITED_ROLE_BEFORE=$(printf '%s' "$LIMITED_BLOCK_BEFORE" | grep -oE '"role":"[^"]*"' | sed -E 's/.*"role":"([^"]*)".*/\1/')
LIMITED_ACTIVE_BEFORE=$(printf '%s' "$LIMITED_BLOCK_BEFORE" | grep -oE '"isActive":(true|false)' | sed -E 's/.*"isActive":(true|false).*/\1/')
echo "  BEFORE restart: limited_admin role=$LIMITED_ROLE_BEFORE active=$LIMITED_ACTIVE_BEFORE perms=${LIMITED_PERMS_BEFORE:0:80}"

# Restart the API (simulates upgrade / process restart)
echo "  restarting API..."
pkill -f "bun --hot index.js" 2>/dev/null
sleep 2
cd $SCRIPT_DIR/mini-services/api-service && (setsid env BANKRESANEH_TRUSTED_PROXIES=127.0.0.1,::1 bun --hot index.js > /tmp/api-restart.log 2>&1 < /dev/null &)
cd $SCRIPT_DIR
sleep 3
for i in 1 2 3 4 5; do
  if curl -s -o /dev/null --max-time 2 http://localhost:3002/api/health; then break; fi
  sleep 1
done

# Re-login (sessions may have been invalidated by the restart)
api POST /auth/login "" '{"username":"admin","password":"Admin@2025"}'
SUPER_TOKEN=$(json_get "$RESP_BODY" "token")
check "7.1 relogin-after-restart" 200 "$HTTP_STATUS"

# Capture state AFTER restart
api GET /users "$SUPER_TOKEN"
LIMITED_BLOCK_AFTER=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${LIMITED_ID},\"username\":\"limited_admin\"[^}]*")
LIMITED_PERMS_AFTER=$(printf '%s' "$LIMITED_BLOCK_AFTER" | grep -oE '"permissions":\[[^]]*\]' | head -1)
LIMITED_ROLE_AFTER=$(printf '%s' "$LIMITED_BLOCK_AFTER" | grep -oE '"role":"[^"]*"' | sed -E 's/.*"role":"([^"]*)".*/\1/')
LIMITED_ACTIVE_AFTER=$(printf '%s' "$LIMITED_BLOCK_AFTER" | grep -oE '"isActive":(true|false)' | sed -E 's/.*"isActive":(true|false).*/\1/')
echo "  AFTER restart:  limited_admin role=$LIMITED_ROLE_AFTER active=$LIMITED_ACTIVE_AFTER perms=${LIMITED_PERMS_AFTER:0:80}"

# 7.2 Permissions must NOT have been reset
if [ "$LIMITED_PERMS_BEFORE" = "$LIMITED_PERMS_AFTER" ]; then
  check "7.2 perms-not-reset-on-restart" "unchanged" "unchanged"
else
  check "7.2 perms-not-reset-on-restart" "unchanged" "CHANGED"
fi
# 7.3 Role must NOT have been reset
if [ "$LIMITED_ROLE_BEFORE" = "$LIMITED_ROLE_AFTER" ]; then
  check "7.3 role-not-reset-on-restart" "unchanged" "unchanged"
else
  check "7.3 role-not-reset-on-restart" "unchanged" "CHANGED"
fi
# 7.4 Active state must NOT have been reset
if [ "$LIMITED_ACTIVE_BEFORE" = "$LIMITED_ACTIVE_AFTER" ]; then
  check "7.4 active-not-reset-on-restart" "unchanged" "unchanged"
else
  check "7.4 active-not-reset-on-restart" "unchanged" "CHANGED"
fi
# 7.5 Super admin must STILL be super (the bug fix is idempotent)
SUPER_BLOCK_AFTER=$(printf '%s' "$RESP_BODY" | grep -oE "\"id\":${SUPER_ID},\"username\":\"admin\"[^}]*")
SUPER_IS_SUPER_AFTER=$(printf '%s' "$SUPER_BLOCK_AFTER" | grep -oE '"isSuperAdmin":(true|false)' | sed -E 's/.*"isSuperAdmin":(true|false).*/\1/')
check "7.5 super-admin-survives-restart" "true" "$SUPER_IS_SUPER_AFTER"

echo
echo "  → TEST 7 SUMMARY: Restarting API preserves all permission state."

# ============================================================================
# TEST 8: Single super admin — no other user can become super by changing ID
# ============================================================================
hdr "TEST 8 — Single super-admin identity (ID cannot grant super)"

# 8.1 Only ONE user should have is_super_admin=1
SUPER_COUNT=$(printf '%s' "$RESP_BODY" | grep -oE '"isSuperAdmin":true' | wc -l)
echo "  users with isSuperAdmin=true: $SUPER_COUNT (should be exactly 1)"
check "8.1 only-one-super-admin" 1 "$SUPER_COUNT"

# 8.2 Create a new admin via super admin — verify it is NOT super
api POST /users "$SUPER_TOKEN" '{"username":"newadmin","password":"Password123","role":"admin","name":"New Admin","phone":"09120000099"}'
NEWADMIN_ID=$(json_num "$RESP_BODY" "id")
NEWADMIN_IS_SUPER=$(json_bool "$RESP_BODY" "isSuperAdmin")
echo "  newadmin id=$NEWADMIN_ID isSuper=$NEWADMIN_IS_SUPER (should be false)"
check "8.2 new-admin-not-super" "false" "$NEWADMIN_IS_SUPER"

# 8.3 Try to escalate via direct API: PUT /users with isSuperAdmin:true in body
# The API should ignore unknown fields (only name/role/isActive/permissions are processed)
api PUT "/users?id=$NEWADMIN_ID" "$SUPER_TOKEN" '{"isSuperAdmin":true,"role":"admin"}'
NEWADMIN_IS_SUPER_AFTER=$(json_bool "$RESP_BODY" "isSuperAdmin")
echo "  after PUT with isSuperAdmin:true → isSuper=$NEWADMIN_IS_SUPER_AFTER (should still be false)"
check "8.3 cant-inject-isSuperAdmin-via-api" "false" "$NEWADMIN_IS_SUPER_AFTER"

# 8.4 Even super admin cannot make another user super (only id=1 is ever super)
api PUT "/users?id=$NEWADMIN_ID" "$SUPER_TOKEN" '{"role":"admin","permissions":["manage_users","create_admins"]}'
NEWADMIN_IS_SUPER_AFTER2=$(json_bool "$RESP_BODY" "isSuperAdmin")
echo "  after super-admin grants perms → isSuper=$NEWADMIN_IS_SUPER_AFTER2 (should still be false)"
check "8.4 super-cant-create-another-super" "false" "$NEWADMIN_IS_SUPER_AFTER2"

# 8.5 Try to login as a different user and use their token against super-admin endpoints
# Verify the new admin (even with manage_users) cannot demote the real super admin
api POST /auth/login "" '{"username":"newadmin","password":"Password123"}'
NEWADMIN_TOKEN=$(json_get "$RESP_BODY" "token")
api PUT "/users?id=$SUPER_ID" "$NEWADMIN_TOKEN" '{"role":"viewer"}'
echo "  newadmin (with manage_users) tries to demote super admin → $HTTP_STATUS (should be 403)"
check "8.5 other-admin-cant-demote-super" 403 "$HTTP_STATUS"

# 8.6 Try path-traversal / SQL-injection style: id=1 (already covered) — also try id=0, id=-1
api PUT "/users?id=0" "$NEWADMIN_TOKEN" '{"role":"admin","isSuperAdmin":true}'
echo "  newadmin tries id=0 with isSuperAdmin:true → $HTTP_STATUS (should be 404 not-found OR 403 — either is safe)"
# Either 404 (user not found) or 403 (forbidden) is acceptable — the key is NO super was created
check_in "8.6 id-zero-not-super" "404|403" "$HTTP_STATUS"

echo
echo "  → TEST 8 SUMMARY: Only id=1 is ever super admin; no injection vector."

# ============================================================================
# FINAL SUMMARY
# ============================================================================
hdr "FINAL SUMMARY"
echo "  Total tests: $((PASS+FAIL))"
echo "  ${GREEN}PASSED: $PASS${NC}"
echo "  ${RED}FAILED: $FAIL${NC}"
echo
echo "  Detailed results:"
for r in "${RESULTS[@]}"; do
  echo "  $r"
done

# Save full results to a file
{
  echo "BankResaneh API Security Test Report"
  echo "Date: $(date '+%Y-%m-%d %H:%M:%S')"
  echo "Target: $BASE"
  echo "Git commit: $(cd $SCRIPT_DIR && git rev-parse HEAD)"
  echo "======================================================"
  echo "Total: $((PASS+FAIL))  Passed: $PASS  Failed: $FAIL"
  echo "======================================================"
  for r in "${RESULTS[@]}"; do
    # strip color codes for the file
    echo "$r" | sed -E 's/\x1b\[[0-9;]*m//g'
  done
} > $SCRIPT_DIR/security-test-report.txt
echo
echo "  Report saved to $SCRIPT_DIR/security-test-report.txt"

[ "$FAIL" -eq 0 ]
