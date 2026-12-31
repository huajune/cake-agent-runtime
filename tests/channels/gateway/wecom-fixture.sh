#!/usr/bin/env bash
# 从迁移中抽取原表与函数，输出 SQL，仅供全新、无网络的 PostgreSQL 实例使用。
set -euo pipefail
cd "$(dirname "$0")/../../.."
migration=supabase/migrations
# 最小数据库没有 Dashboard 登录会话。登录函数由 hosting-isolated.sh 在完整 GoTrue 上单独运行。
account_migration(){
  cat <<'ACCOUNT'
RESET ROLE;
ALTER TABLE tenant_members ADD COLUMN IF NOT EXISTS name text, ADD COLUMN phone text, ADD COLUMN feishu_open_id text;
ALTER TABLE tenants ADD COLUMN reads_all_tenants boolean DEFAULT false;
ACCOUNT
  sed -n '/^CREATE OR REPLACE FUNCTION public.register_hosting_directory(/,/^END \$\$;/p' "$migration/20261228091000_dashboard_bindings.sql"
  sed '/^CREATE OR REPLACE FUNCTION public.current_dashboard_account()/,/^CREATE OR REPLACE FUNCTION public.hosting_tenant_at(/{ /^CREATE OR REPLACE FUNCTION public.hosting_tenant_at(/!d; }' "$migration/20261229090000_hosting_accounts.sql"
  cat "$migration/20261229100000_stride_continuity.sql"
  sed '/^BEGIN;$/d;/^SET LOCAL /d;/^COMMIT;$/d' "$migration/20261229110000_desktop_receipts.sql"
  # 最小网关夹具没有长期记忆表。回填与事务重放由 hosting-isolated.sh 覆盖。
  sed -n '/^DROP FUNCTION IF EXISTS public.wecom_conversation(/,/^NOTIFY pgrst/p' "$migration/20261230120000_stride_conversation_continuity.sql"
  cat "$migration/20261230160000_hosting_binding_messages.sql"
}
if [ "${1:-}" = accounts ]; then
  account_migration
  exit 0
fi
cat <<'SETUP'
BEGIN;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE TABLE tenant_members(id uuid PRIMARY KEY, user_id uuid UNIQUE, login_name text, organization text, tenant_role text DEFAULT 'group_leader', hosting_group_id text, disabled boolean DEFAULT false);
SETUP
sed -n '/^CREATE TABLE IF NOT EXISTS chat_messages (/,/^);/p; /^CREATE TABLE IF NOT EXISTS system_config (/,/^);/p' "$migration/20260310000000_baseline.sql"
sed -n '2,9p;22,35p' "$migration/20261120150000_tenants_and_chat_ownership.sql"
sed -n '2,8p;57,64p' "$migration/20261120152000_hosting_binding_operations.sql"
head -n 56 "$migration/20261021090000_agent_action_records.sql"
head -n 20 "$migration/20261021100000_reply_turns.sql"
sed -n '/^CREATE FUNCTION public.store_action_completion(/,/^END \$\$;/p' "$migration/20261125081000_retire_body_storage_markers.sql"
cat <<'BASE'
ALTER TABLE chat_messages ADD COLUMN tenant_id text, ADD COLUMN hosting_connection_id text,
 ADD COLUMN hosting_group_id text, ADD COLUMN hosting_observed_group_id text, ADD COLUMN history_only_reason text;
BASE
sed -n '/^CREATE OR REPLACE FUNCTION public.hosting_tenant_at(/,/^  SELECT \* FROM public.chat_messages WHERE tenant_id IS NOT NULL;/p' "$migration/20261123130000_fixed_hosting_organizations.sql"
sed -n '294,306p' "$migration/20261123121000_business_event_tenants.sql"
cat <<'SECURITY'
CREATE TRIGGER assign_chat_tenant BEFORE INSERT OR UPDATE OF tenant_id,hosting_connection_id,hosting_group_id,hosting_observed_group_id,im_bot_id,timestamp
  ON public.chat_messages FOR EACH ROW EXECUTE FUNCTION public.assign_chat_tenant();
GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO service_role;
REVOKE INSERT,UPDATE ON hosting_bot_memberships,hosting_group_ownership FROM service_role;
SECURITY
cat <<'SECURITY'
-- 在新增消息列之前冻结一份旧投影，验证升级期间原 Stride 详情可读。
CREATE VIEW legacy_tenant_chat_fixture AS SELECT * FROM chat_messages WHERE tenant_id IS NOT NULL;
GRANT SELECT ON legacy_tenant_chat_fixture TO service_role;
GRANT SELECT ON system_config TO authenticated;
CREATE POLICY existing_read ON system_config FOR SELECT TO authenticated USING(true);
INSERT INTO system_config(key,value) VALUES('hosting_member_config','{"members":{"bot1":{"old":"keep"},"other":{"keep":true}}}'),('visible','{}');
INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp) VALUES('legacy','chat','user','old',now());
SECURITY
cat "$migration/20261222090000_wecom_channels.sql"
if [ "${1:-}" = upgrade ]; then
  cat <<'UPGRADE'
INSERT INTO system_config(key,value) VALUES('wecom_corp:org1','{"archiveConnectionId":"fake","archiveEnabled":true}');
UPDATE system_config SET value=jsonb_set(value,'{members,bot1,wecom}','{"channel":"wecom-stride","hostingEnabled":true}') WHERE key='hosting_member_config';
UPGRADE
fi
cat "$migration/20261223090000_wecom_relations.sql"
cat "$migration/20261223090000_wecom_relations.sql"
cat "$migration/20261228090000_hosting_bindings.sql"
cat "$migration/20261228090000_hosting_bindings.sql"
cat tests/channels/gateway/wecom-relations.sql
sed -n '/^CREATE OR REPLACE FUNCTION public.save_hosting_bindings(/,/^GRANT EXECUTE ON FUNCTION public.save_hosting_bindings/p; /^CREATE OR REPLACE FUNCTION public.end_stride_membership(/,$p' "$migration/20261228091000_dashboard_bindings.sql"
cat tests/channels/gateway/wecom.integration.sql
cat <<'BEFORE'
RESET ROLE;
UPDATE hosting_directory_scans SET bots='[{"id":"stride1","group_id":"g","corp_id":"org1","employee_user_id":"hr02"}]';
BEFORE
account_migration
cat <<'AFTER'
-- 仅在临时网络允许测试用例模拟后台修改账号。
GRANT UPDATE ON hosting_accounts TO service_role;
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM agent_action_records WHERE action_id='a' AND wecom_receipt_id IS NOT NULL);
 BEGIN
  PERFORM wecom_execution_heartbeat(m.user_id,h.bot_im_id,h.revision,true) FROM hosting_accounts h JOIN tenant_members m ON m.id=h.member_id WHERE h.bot_im_id='bot1';
  RAISE EXCEPTION 'unsettled action';
 EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'verify_before_enabling' THEN RAISE; END IF; END;
 UPDATE agent_action_records SET status='succeeded' WHERE action_id='a' AND wecom_receipt_id IS NOT NULL;
END $$;
SELECT wecom_execution_heartbeat(m.user_id,h.bot_im_id,h.revision,true) FROM hosting_accounts h JOIN tenant_members m ON m.id=h.member_id WHERE h.bot_im_id='bot1';
AFTER
cat tests/channels/gateway/wecom-segments.sql
sed '/^BEGIN;$/d;/^COMMIT;$/d' "$migration/20261230183000_peashot_reply_senders.sql"
cat tests/channels/gateway/wecom-senders.sql
echo 'ROLLBACK;'
