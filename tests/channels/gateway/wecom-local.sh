#!/usr/bin/env bash
# 只使用本机已缓存镜像。所有实例、密钥与测试数据随本次运行销毁。
set -euo pipefail
cd "$(dirname "$0")/../../.."
case "${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}" in
  unix://*) ;;
  *) echo '仅允许本机 Docker socket' >&2; exit 2 ;;
esac
umask 077
sandbox=$(mktemp -d "${TMPDIR:-/tmp}/cake-channel.XXXXXXXX")
run="cake-channel-$(openssl rand -hex 6)"
pg= rest= redis= net=
cleanup_channel_test() {
  for id in "$rest" "$pg" "$redis"; do
    if [ -n "$id" ]; then docker stop -t 3 "$id" >/dev/null || true; fi
  done
  if [ -n "$net" ]; then docker network rm "$net" >/dev/null || true; fi
  rm -f "$sandbox/test.key" "$sandbox/test.crt"
  rmdir "$sandbox"
}
trap cleanup_channel_test EXIT
trap 'exit 1' INT TERM
net=$(docker network create "$run")
password=$(openssl rand -hex 24)
pg=$(docker run --rm --pull=never -d --network "$run" --network-alias fixture \
  --tmpfs /var/lib/postgresql/data:rw -e POSTGRES_PASSWORD="$password" postgres:17.11-alpine)
for i in {1..80}; do
  if docker exec "$pg" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep 0.25
done
# 只向本脚本刚创建的临时库提交夹具，绝不接受外部数据库地址。
bash tests/channels/gateway/wecom-fixture.sh upgrade | docker exec -i "$pg" psql -X -q -U postgres -v ON_ERROR_STOP=1
bash tests/channels/gateway/wecom-fixture.sh | sed '$s/^ROLLBACK;$/COMMIT;/' | \
  docker exec -i "$pg" psql -X -q -U postgres -v ON_ERROR_STOP=1
rest=$(docker run --rm --pull=never -d --network "$run" -p 127.0.0.1::3000 \
  -e PGRST_DB_URI="postgres://postgres:$password@fixture:5432/postgres" \
  -e PGRST_DB_ANON_ROLE=service_role -e PGRST_DB_SCHEMAS=public postgrest/postgrest:v12.2.12)
redis=$(docker run --rm --pull=never -d --network "$run" -p 127.0.0.1::6379 \
  --tmpfs /data redis:6-alpine redis-server --save '' --appendonly no)
TEST_WECOM_POSTGREST_PORT=$(docker port "$rest" 3000/tcp | sed 's/^127.0.0.1://')
TEST_WECOM_REDIS_PORT=$(docker port "$redis" 6379/tcp | sed 's/^127.0.0.1://')
TEST_WECOM_TLS_PORT=$(node -e "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>{ console.log(s.address().port); s.close(); })")
TEST_WECOM_TLS_DIR=$sandbox
export TEST_WECOM_POSTGREST_PORT TEST_WECOM_REDIS_PORT TEST_WECOM_TLS_PORT TEST_WECOM_TLS_DIR
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=localhost' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$sandbox/test.key" -out "$sandbox/test.crt" 2>/dev/null
for i in {1..60}; do
  if curl --noproxy '*' -fsS "http://127.0.0.1:$TEST_WECOM_POSTGREST_PORT/chat_messages?limit=0" >/dev/null 2>&1; then break; fi
  sleep 0.25
done
node_modules/.bin/jest --watchman=false --runInBand --silent tests/channels/gateway
