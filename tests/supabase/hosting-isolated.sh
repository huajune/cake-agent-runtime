#!/usr/bin/env bash
# Fresh GoTrue migrations and the complete Cake migration sequence. No host database, credentials or mounts.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" in unix://*) ;; *) exit 2;; esac
run="cake-bind-$(openssl rand -hex 8)"
pg= auth= rest= net=
cleanup() {
  for id in "$rest" "$auth" "$pg"; do
    if [ -n "$id" ]; then docker stop -t 1 "$id" >/dev/null; fi
  done
  if [ -n "$net" ]; then docker network rm "$net" >/dev/null; fi
}
trap cleanup EXIT
net=$(docker network create --internal "$run")
password=$(openssl rand -hex 24)
pg=$(docker run --rm --pull=never -d --network "$net" --network-alias db --tmpfs /var/lib/postgresql/data:rw -e POSTGRES_DB=cake_hosting_test -e POSTGRES_PASSWORD="$password" postgres:17.11-alpine)
for i in {1..80}; do
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep 0.25
done
sql() { docker exec -i "$pg" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d cake_hosting_test "$@"; }
sql <<'SQL'
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE SCHEMA extensions;
CREATE PUBLICATION supabase_realtime;
CREATE EXTENSION pgcrypto;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (auth.jwt()->>'sub')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt()->>'role' $$;
SQL
# 保存点用例在外层事务中重放，回执迁移自己的事务边界只在下方完整迁移时执行。
replay_account_migrations() {
  cat supabase/migrations/20261229090000_hosting_accounts.sql supabase/migrations/20261229100000_stride_continuity.sql
  sed '/^BEGIN;$/d; /^COMMIT;$/d' supabase/migrations/20261229110000_desktop_receipts.sql
}
jwt_key=$(openssl rand -hex 32)
auth=$(docker run --rm --pull=never -d --network "$net" --network-alias local-auth \
  -e GOTRUE_API_HOST=0.0.0.0 -e GOTRUE_API_PORT=9999 -e GOTRUE_EXTERNAL_PHONE_ENABLED=true \
  -e GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated -e GOTRUE_JWT_AUD=authenticated -e GOTRUE_JWT_ADMIN_ROLES=service_role -e GOTRUE_DB_DRIVER=postgres -e GOTRUE_DB_DATABASE_URL="postgres://postgres:$password@db:5432/cake_hosting_test?sslmode=disable&search_path=auth" \
  -e GOTRUE_SITE_URL=http://localhost -e API_EXTERNAL_URL=http://localhost -e GOTRUE_JWT_SECRET="$jwt_key" -e GOTRUE_DISABLE_SIGNUP=true supabase/gotrue:v2.177.0)
for i in {1..60}; do
  if [[ $(sql -Atc "SELECT to_regclass('auth.sessions') IS NOT NULL") = t ]]; then break; fi
  sleep 0.25
done
sql -c 'SELECT not_after FROM auth.sessions LIMIT 0'
{
 echo 'SET client_min_messages=warning;'
 for f in supabase/migrations/*.sql; do
   echo "\echo applying $f"
   if [[ $f = *20261228090000* ]]; then
     echo 'BEGIN;'
     cat tests/supabase/hosting-upgrade.sql
     cat supabase/migrations/20261228*.sql
     cat tests/supabase/hosting-recheck.sql
     cat supabase/migrations/20261228*.sql
     cat <<'CHECK'
DO $$ BEGIN
 ASSERT NOT EXISTS(SELECT FROM hosting_bindings WHERE peashot_bot_im_id IS NOT NULL);
 ASSERT (SELECT count(*)=3 FROM chat_messages);
END $$;
CHECK
     cat tests/supabase/hosting-accounts-upgrade.sql
     for pass in 1 2; do
       replay_account_migrations
       cat tests/supabase/hosting-accounts-recheck.sql
     done
     cat <<'CHECK'
ROLLBACK TO before_upgrade;
DO $$ BEGIN
 ASSERT to_regclass('public.hosting_bindings') IS NULL;
 ASSERT (SELECT count(*)=2 FROM chat_messages);
 ASSERT EXISTS(SELECT FROM agent_action_records WHERE status='unknown' AND request_id='req' AND attempts=1);
 ASSERT EXISTS(SELECT FROM hosting_accounts WHERE member_id IS NOT NULL AND NOT hosting_enabled);
END $$;
ROLLBACK;
CHECK
   fi
   if [[ $f = *20261229090000* ]]; then
     cat tests/supabase/hosting-accounts-sample.sql
     cat tests/supabase/stride-legacy.sql
     replay_account_migrations
     cat tests/supabase/stride-legacy-check.sql
     for pass in 1 2; do
       cat "$f" tests/supabase/hosting-accounts-sample-check.sql
     done
     cat tests/supabase/hosting-accounts-move.sql
   fi
   if [[ $f = *20261228* || $f = *20261229090000* || $f = *20261229100000* ]]; then echo 'BEGIN;'; fi
   cat "$f"
   echo
   if [[ $f = *20261228* || $f = *20261229090000* || $f = *20261229100000* ]]; then echo 'COMMIT;'; fi
   if [[ $f = *20261230120000* ]]; then
     cat <<'FIXTURE'
BEGIN;
INSERT INTO hosting_group_ownership VALUES ('stride-primary','G',now()-interval '1 day','henan'),
  ('stride-primary','H',now()-interval '1 day','headquarters');
SELECT sync_hosting_directory('stride-primary',clock_timestamp(),'[{"id":"G","name":"G"},{"id":"H","name":"H"}]',
  '[{"id":"A","group_id":"G","corp_id":"ww_test","employee_user_id":"hr"},
    {"id":"B","group_id":"G","corp_id":"ww_test","employee_user_id":"shared"},
    {"id":"C","group_id":"H","corp_id":"ww_other","employee_user_id":"shared"}]');
INSERT INTO system_config(key,value) VALUES ('wecom_corp:ww_test',
  '{"archiveConnectionId":"official","credentialRef":"fixture","revision":1}');
INSERT INTO agent_long_term_memories(corp_id,user_id,bot_user_id,tenant_id) VALUES
  ('mem','customer','hr',NULL), ('mem','customer',NULL,NULL),
  ('mem','kept','hr','henan'), ('mem','kept','hr',NULL),
  ('mem','kept',NULL,'henan'), ('mem','kept',NULL,NULL),
  ('mem','ambiguous','shared',NULL), ('mem','ambiguous',NULL,NULL),
  ('mem','ambiguous','a','henan'), ('mem','ambiguous','b','headquarters');
FIXTURE
     for pass in 1 2; do
       echo "\echo Checking stride-continuity-check.sql pass $pass"
       sed '/^BEGIN;$/d; /^COMMIT;$/d' "$f"
       cat tests/supabase/stride-continuity-check.sql
     done
     echo 'ROLLBACK;'
   fi
 done
} | sql
sql < scripts/peashot/hosting-audit.sql
for f in tests/supabase/{dashboard-account-lifecycle,hosting-binding-operations,dashboard-tenant-roles,dashboard-accounts,hosting-dual}.sql; do
 echo "Checking $f"
 sql < "$f"
done

echo 'Checking the customer history index after migration commit'
sql <<'SQL'
BEGIN;
INSERT INTO hosting_group_ownership VALUES('stride-primary','G',now()-interval '3 days','henan');
INSERT INTO hosting_bot_memberships VALUES('stride-primary','A',now()-interval '3 days','G');
INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self)
 SELECT 'P'||i,'SC'||i,'SU'||i,'WM'||i,'user','fixture',now(),'A','stride-primary',false FROM generate_series(1001,11000) i;
ANALYZE chat_messages;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) SELECT chat_id,im_contact_id,max("timestamp"),bool_or(channel_type='wecom-peashot')
 FROM chat_messages
 WHERE tenant_id='henan' AND im_bot_id='A' AND external_user_id='WM1001'
 AND NOT is_room AND NOT is_self AND role='user' AND im_contact_id IS NOT NULL
 AND im_contact_id<>'' AND chat_id<>'' AND hosting_connection_id IS NOT NULL
 AND (hosting_connection_id='stride-primary' OR channel_type='wecom-peashot')
 GROUP BY chat_id,im_contact_id;
ROLLBACK;
SQL
sql <<'SQL'
INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','cakeadmin@dashboard.cake.invalid',
 '{"cake_dashboard_account":{"login_name":"cakeadmin","organization":"headquarters"}}');
INSERT INTO auth.users(id,phone,raw_app_meta_data) VALUES
 (gen_random_uuid(),'12025550101','{"cake_dashboard_account":{"name":"First","organization":"henan"}}'),
 (gen_random_uuid(),'12025550102','{"cake_dashboard_account":{"name":"Second","organization":"henan"}}');
INSERT INTO system_config(key,value) VALUES('wecom_corp:ww_test','{"name":"Demo","archiveConnectionId":"official","revision":1,"credentialRef":"dulike"}');
CREATE FUNCTION competing_save(candidate text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 PERFORM save_hosting_bindings('stride-primary',(SELECT id FROM tenant_members WHERE name=candidate),
  'henan','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',NULL,'{"corpId":"ww_test","employeeUserId":"B"}');
 PERFORM pg_sleep(0.5);
EXCEPTION WHEN check_violation THEN
 IF SQLERRM<>'小组或个人企微已由其他成员绑定' THEN RAISE; END IF;
END $$;
SQL
# Only the temporary internal network can reach this GoTrue. No real phone, key or SMS.
echo 'Checking GoTrue creation, password login, PostgREST member identity and logout'
rest=$(docker run --rm --pull=never -d --network "$net" --network-alias local-rest \
  -e PGRST_DB_URI="postgres://postgres:$password@db:5432/cake_hosting_test" -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_JWT_SECRET="$jwt_key" -e PGRST_DB_SCHEMAS=public postgrest/postgrest:v12.2.12)
for i in {1..40}; do
  if docker exec "$pg" wget -qO /dev/null -T 2 http://local-rest:3000/ 2>/dev/null; then break; fi
  sleep 0.25
done
token=$(printf '%s' "$jwt_key" | node -e '
  const enc = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = enc({alg:"HS256",typ:"JWT"})+"."+enc({role:"service_role",exp:Math.floor(Date.now()/1000)+120});
  const sig = require("node:crypto").createHmac("sha256",require("node:fs").readFileSync(0)).update(data).digest("base64url");
  process.stdout.write(data+"."+sig);
')
login_password=$(openssl rand -hex 24)
docker exec -i -e TOKEN="$token" -e FIXTURE_PASSWORD="$login_password" "$pg" sh -eu <<'AUTH'
api=http://local-auth:9999
payload='{"phone":"12025550105","password":"'"$FIXTURE_PASSWORD"'","phone_confirm":true,"app_metadata":{"cake_dashboard_account":{"name":"Isolated","tenant_role":"group_leader","organization":"henan","peashot_binding":{"corpId":"ww_test","employeeUserId":"D","actor":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}}}}'
wget -qO /dev/null -T 10 --header="Authorization: Bearer $TOKEN" --header="Content-Type: application/json" --post-data="$payload" "$api/admin/users"
result=$(wget -qO- -T 10 --header="Content-Type: application/json" --post-data='{"phone":"12025550105","password":"'"$FIXTURE_PASSWORD"'"}' "$api/token?grant_type=password")
jwt=$(printf '%s' "$result" | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
test -n "$jwt"
current_member() {
  wget -qO- -T 10 --header="Authorization: Bearer $jwt" --header="Content-Type: application/json" \
    --post-data='{}' http://local-rest:3000/rpc/current_dashboard_account
}
echo 'Checking active dashboard session'
member=$(current_member)
printf '%s' "$member" | grep -Eq '"name": *"Isolated"'
printf '%s' "$member" | grep -Eq '"hostingGroupId": *null'
printf '%s' "$member" | grep -Eq '"tenantRole": *"group_leader"'
echo 'Checking service role access to the same member and bound bot'
member_id=$(printf '%s' "$member" | sed -n 's/.*"memberId": *"\([a-f0-9-]*\)".*/\1/p')
test -n "$member_id"
view=$(wget -qO- -T 10 --header="Authorization: Bearer $TOKEN" \
  "http://local-rest:3000/dashboard_member_bindings?id=eq.$member_id&select=peashot_employee_id,hosting_group_id,wecom_details")
printf '%s' "$view" | grep -Eq '"peashot_employee_id": *"D"'
printf '%s' "$view" | grep -Eq '"hosting_group_id": *null'
printf '%s' "$view" | grep -Eq '"channel": *"wecom-peashot"'
directory=$(wget -qO- -T 10 --header="Authorization: Bearer $TOKEN" --header="Content-Type: application/json" \
  --post-data='{}' http://local-rest:3000/rpc/wecom_channel_directory)
printf '%s' "$directory" | grep -Fq "$member_id"
psql -U postgres -d cake_hosting_test -Xq -v ON_ERROR_STOP=1 -c "DO \$\$ BEGIN ASSERT EXISTS(SELECT FROM auth.sessions s JOIN auth.users u ON u.id=s.user_id WHERE u.phone='12025550105'); END \$\$;"
echo 'Checking GoTrue logout'
wget -qO /dev/null -T 10 --header="Authorization: Bearer $jwt" --header="Content-Type: application/json" --post-data='{}' "$api/logout"
echo 'Checking revoked dashboard session'
revoked=$(current_member)
test "$revoked" = null
AUTH
sql <<'SQL'
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM auth.users u JOIN auth.identities i ON i.user_id=u.id AND i.provider='phone'
   JOIN dashboard_member_bindings m ON m.user_id=u.id
   WHERE u.phone='12025550105' AND m.organization='henan' AND m.hosting_group_id IS NULL
     AND m.peashot_employee_id='D' AND m.peashot_corp_id='ww_test' AND m.peashot_bot_im_id IS NOT NULL);
 ASSERT NOT EXISTS (SELECT FROM hosting_accounts WHERE hosting_enabled);
 ASSERT NOT EXISTS (SELECT FROM agent_action_records);
END $$;
SQL

echo 'Checking competing saves in independent sessions'
sql -c "SELECT competing_save('First')" &
first=$!
sql -c "SELECT competing_save('Second')"
wait "$first"
sql <<'SQL'
DO $$ BEGIN
 ASSERT (SELECT count(*)=1 FROM hosting_accounts WHERE wecom_user_id='B');
 ASSERT (SELECT count(*)=2 AND count(member_id)=2 FROM hosting_accounts WHERE channel='wecom-peashot');
END $$;
SQL

echo 'GoTrue + Cake migration / binding / rollback PASS'
