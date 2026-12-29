ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS visual_facts jsonb;
CREATE TABLE tenant_members(id uuid PRIMARY KEY, user_id uuid UNIQUE, name text NOT NULL, login_name text, organization text REFERENCES tenants(id), hosting_group_id text, disabled boolean DEFAULT false);
INSERT INTO tenant_members VALUES
(gen_random_uuid(),'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','管理','cakeadmin','headquarters',NULL),
('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','成员甲',NULL,'henan','g_hn'),
('10000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000002','成员乙',NULL,'headquarters','g_sh');
INSERT INTO tenant_members VALUES('10000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000003','成员丙',NULL,'headquarters',NULL,true);
ALTER TABLE tenant_members ADD COLUMN tenant_role text DEFAULT 'group_leader';
INSERT INTO hosting_group_ownership VALUES('stride-primary','g_hn',now()-interval '1 hour','henan');
INSERT INTO hosting_bot_memberships SELECT 'stride-primary',k,now()-interval '1 hour','g_hn' FROM unnest(ARRAY['81001','81002','81003','81004','81005']) k;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO service_role;
REVOKE INSERT,UPDATE,DELETE ON hosting_bot_memberships,hosting_group_ownership FROM service_role;
INSERT INTO system_config(key,value) VALUES ('ai_reply_enabled','true'),('message_merge_enabled','true'),('group_blacklist','[]'),('hosting_member_config','{"members":{}}');
