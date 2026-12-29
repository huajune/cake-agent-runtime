ALTER TABLE strategy_config ADD COLUMN status text DEFAULT 'released', ADD COLUMN version integer DEFAULT 1,
 ADD COLUMN role_setting jsonb DEFAULT '{"content":"隔离招聘咨询"}', ADD COLUMN released_at timestamptz DEFAULT now(), ADD COLUMN version_note text;
INSERT INTO strategy_config(persona,stage_goals,red_lines,industry_skills) VALUES ('{"textDimensions":[]}', '{"stages":[]}', '{"rules":["禁止收费"]}', '{"skills":[]}');
ALTER TABLE user_hosting_status ADD COLUMN tenant_id text REFERENCES tenants(id), ADD COLUMN handoff_scope jsonb,
 ADD COLUMN pause_expires_at timestamptz, ADD COLUMN pause_reason text, ADD COLUMN pause_source text;
ALTER TABLE user_hosting_status ADD COLUMN is_permanent boolean DEFAULT false, ADD COLUMN pause_operator text;

-- 仅隔离库，先登记实际收发号。企业凭据不经运营接口。
INSERT INTO hosting_accounts(bot_im_id,corp_id,wecom_user_id,tenant_id,channel,member_id)
 VALUES('81001','ww_demo_hn','hr01','henan','wecom-peashot','10000000-0000-4000-8000-000000000001');
\if :{?legacy_stride}
DO $$ BEGIN ASSERT NOT EXISTS (SELECT FROM hosting_accounts WHERE channel='wecom-stride'); END $$;
\else
INSERT INTO system_config(key,value) VALUES
 ('wecom_corp:ww_demo_hn','{"name":"隔离测试","archiveConnectionId":"wecom-peashot-hn","credentialRef":"test-corp","revision":1}');
SELECT sync_hosting_directory('stride-primary',clock_timestamp(),'[{"id":"g_hn","name":"测试组"}]',
 (SELECT jsonb_agg(jsonb_build_object('id','8100'||i,'group_id','g_hn','corp_id','ww_demo_hn','employee_user_id','hr0'||i,'status',2)) FROM generate_series(1,5) i));
\endif
