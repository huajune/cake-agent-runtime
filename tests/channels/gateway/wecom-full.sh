#!/usr/bin/env bash
# 独立账本冷启动、双进程和回归。只接受本机 Docker 和本轮分配的端口。
set -euo pipefail
cd "$(dirname "$0")/../../.."
if [[ "${1:-}" != --isolated ]]; then
  case "${1:-e2e}" in
    e2e|before|cache|pending|mid|after|interrupt|ambiguous|stride-restart|pc|regression) ;;
    *) echo '使用 e2e / cache / before / pending / mid / after / interrupt / ambiguous / stride-restart / pc / regression' >&2; exit 2 ;;
  esac
  TEST_PLAYWRIGHT_DIR="${TEST_PLAYWRIGHT_DIR:-}"
  if [[ "${1:-}" != pc ]]; then TEST_PLAYWRIGHT_DIR=''; fi
  exec env -i TEST_PLAYWRIGHT_DIR="$TEST_PLAYWRIGHT_DIR" HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=test \
    bash tests/channels/gateway/wecom-full.sh --isolated "${1:-e2e}"
fi
case "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" in unix://*) ;; *) exit 2;; esac
umask 077
box=$(mktemp -d "${TMPDIR:-/tmp}/cake-bridge.XXXXXXXX")
run="cake-runtime-pg-$(openssl rand -hex 6)"
pg= rest= redis= net= source_id=
cleanup_bridge() {
  for id in "$rest" "$pg" "$redis" "$source_id"; do
    if [ -n "$id" ]; then docker stop -t 2 "$id" >/dev/null || true; fi
  done
  if [ -n "$net" ]; then docker network rm "$net" >/dev/null || true; fi
  if [[ "$box" == */cake-bridge.???????? ]]; then rm -rf -- "$box"; fi
}
trap cleanup_bridge EXIT
trap 'exit 1' INT TERM
password=$(openssl rand -hex 24)
start_database() {
  docker run --rm --pull=never -d --tmpfs /var/lib/postgresql/data:rw -e POSTGRES_PASSWORD="$password" "$@" postgres:17.11-alpine
}
wait_database() {
  for i in {1..80}; do
    if docker exec "$1" pg_isready -q -h 127.0.0.1 -U postgres; then return; fi
    sleep 0.25
  done
  exit 2
}
source_id=$(start_database --network none --name "$run")
wait_database "$source_id"
python3 tests/biz/action-execution/verify-runtime-postgres.py --container "$run" --database cake_projection_source --output "$box/baseline" 2>"$box/verify.log" | tail -4
net=$(docker network create "$run")
pg=$(start_database --network "$run" --network-alias fixture)
wait_database "$pg"
sql_bridge() {
  docker exec -i "$pg" psql -Xq -v ON_ERROR_STOP=1 -U postgres "$@"
}
echo 'CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;' | sql_bridge
docker exec "$source_id" pg_dump -U postgres --schema-only --no-owner cake_projection_source | sql_bridge
migration=supabase/migrations
{
  sed -n '2,9p;22,35p' "$migration/20261120150000_tenants_and_chat_ownership.sql"
  sed -n '2,8p;57,64p' "$migration/20261120152000_hosting_binding_operations.sql"
  sed -n '/^ALTER TABLE chat_messages ADD COLUMN tenant_id/,/^ ADD COLUMN hosting_group_id/p' tests/channels/gateway/wecom-fixture.sh
  sed -n '/^CREATE OR REPLACE FUNCTION public.hosting_tenant_at(/,/^  SELECT \* FROM public.chat_messages WHERE tenant_id IS NOT NULL;/p' "$migration/20261123130000_fixed_hosting_organizations.sql"
  sed -n '50,51p' "$migration/20261120153000_handover_chat_reconciliation.sql"
  sed -n '294,306p' "$migration/20261123121000_business_event_tenants.sql"
  sed -n '183,192p;205,217p' "$migration/20260310000000_baseline.sql"
  sed -n '10,32p' "$migration/20260611170000_candidate_blacklist_table_and_pause_audit.sql"
  sed -n '9,10p' "$migration/20260612100000_candidate_blacklist_bot_snapshot.sql"
  sed -n '3p' "$migration/20261123123000_tenant_memories.sql"
  sed -n '/^CREATE OR REPLACE FUNCTION/,$p' "$migration/20261123123000_tenant_memories.sql"
  sed -n '142,150p;153,169p' "$migration/20260310000000_baseline.sql"
  echo 'ALTER TABLE user_activity ADD COLUMN im_bot_id text, ADD COLUMN bot_user_id text;'
  sed -n '5,16p' "$migration/20260707151000_create_agent_execution_events.sql"
  sed -n '11,47p;58p' "$migration/20260703100000_add_guardrail_review_records.sql"
  sed -n '1,7p;10,11p;16,58p;66,98p;194,238p;310,332p' "$migration/20261123121000_business_event_tenants.sql"
  sed -n '5,134p' "$migration/20261126090000_tenant_processing_snapshots.sql"
  cat tests/channels/gateway/wecom-full.sql
  if [[ "$2" = stride-restart ]]; then
    cat tests/channels/gateway/wecom-stride-legacy.sql
  fi
  cat "$migration/20261222090000_wecom_channels.sql" "$migration/20261223090000_wecom_relations.sql" "$migration/20261228090000_hosting_bindings.sql"
  sed -n '/^CREATE OR REPLACE FUNCTION public.save_hosting_bindings(/,/^GRANT EXECUTE ON FUNCTION public.save_hosting_bindings/p' "$migration/20261228091000_dashboard_bindings.sql"
  bash tests/channels/gateway/wecom-fixture.sh accounts
  cat tests/channels/gateway/wecom-support.sql
} | sql_bridge
rest=$(docker run --rm --pull=never -d --network "$run" -p 127.0.0.1::3000 \
  -e PGRST_DB_URI="postgres://postgres:$password@fixture:5432/postgres" \
  -e PGRST_DB_ANON_ROLE=service_role -e PGRST_DB_SCHEMAS=public postgrest/postgrest:v12.2.12)
redis=$(docker run --rm --pull=never -d --network "$run" -p 127.0.0.1::6379 \
  --tmpfs /data redis:6-alpine redis-server --appendonly yes --appendfsync always --maxmemory-policy noeviction)
TEST_WECOM_POSTGREST_PORT=$(docker port "$rest" 3000/tcp | sed 's/^127.0.0.1://')
TEST_WECOM_REDIS_PORT=$(docker port "$redis" 6379/tcp | sed 's/^127.0.0.1://')
TEST_WECOM_TLS_PORT=$(node -e "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>{ console.log(s.address().port); s.close(); })")
TEST_WECOM_TLS_DIR=$box
export TEST_WECOM_POSTGREST_PORT TEST_WECOM_REDIS_PORT TEST_WECOM_TLS_PORT TEST_WECOM_TLS_DIR
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=localhost' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$box/test.key" -out "$box/test.crt" 2>/dev/null
for i in {1..60}; do
  if curl --noproxy '*' -fsS "http://127.0.0.1:$TEST_WECOM_POSTGREST_PORT/chat_messages?limit=0" >/dev/null 2>&1; then break; fi
  sleep 0.25
done
if [[ "$2" = regression ]]; then
  export CAKE_REPLY_TEST_CONTAINER="$run" CAKE_ACTION_TEST_CONTAINER="$run" ISOLATED_MESSAGE_WORKER_REDIS_PORT="$TEST_WECOM_REDIS_PORT"
  export CAKE_REPLY_TEST_DATABASE=cake_projection_reply_chain_app_test CAKE_ACTION_TEST_DATABASE=cake_projection_action_attempts_test
  for db in "$CAKE_ACTION_TEST_DATABASE" "$CAKE_REPLY_TEST_DATABASE"; do
    docker exec "$source_id" createdb -U postgres -T cake_projection_source "$db"
  done
  pnpm exec jest --watchman=false --runInBand --silent tests/channels/wecom tests/biz/action-execution tests/biz/reply-execution tests/biz/hosting-config tests/biz/message tests/biz/action-permit tests/infra/server tests/infra/supabase tests/wecom tests/biz/center-dashboard tests/memory/short-term
else
  if [[ "$2" = e2e ]]; then
    TEST_WECOM_TWO_PROCESSES=1 pnpm exec jest --watchman=false --runInBand --verbose tests/channels/gateway/desktop-turns.spec.ts
  fi
  export NODE_PATH="$PWD/node_modules/.pnpm/express@4.21.2/node_modules"
  node -r ts-node/register/transpile-only -r tsconfig-paths/register tests/channels/gateway/wecom-full.ts "$2"
fi
