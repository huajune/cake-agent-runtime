-- 由 hosting-isolated.sh 在升级前、临时库的单个事务中加载。
INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','cakeadmin@dashboard.cake.invalid',
 '{"cake_dashboard_account":{"login_name":"cakeadmin","organization":"headquarters"}}');
INSERT INTO auth.users(id,phone,raw_app_meta_data) VALUES('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','12025550100',
 '{"cake_dashboard_account":{"name":"Fixture","organization":"henan"}}');
UPDATE tenant_members SET hosting_group_id='G' WHERE name='Fixture';
INSERT INTO tenant_members(name,organization,hosting_group_id) VALUES('Empty','henan','empty-legacy');
INSERT INTO hosting_group_ownership VALUES('stride-primary','G',now()-interval '3 days','henan');
INSERT INTO hosting_bot_memberships VALUES('stride-primary','A',now()-interval '3 days','G');
INSERT INTO wecom_corporations(corp_id,name,archive_connection_id,archive_enabled,credential_ref,updated_by)
 VALUES('ww_test','Fixture','official',true,'demo','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self)
 VALUES('M1','SC001','SU001','WM001','user','fixture',now()-interval '2 days','A','stride-primary',false),
 ('M2','SC001','staff','WM001','assistant','fixture',now()-interval '1 day','A','stride-primary',true);
INSERT INTO agent_reply_turns(corp_id,account_id,chat_id,logical_turn_id,input_ids,input_occurred_at,mode,status)
 VALUES('stride-org','A','SC001','t1',ARRAY['M1'],now(),'execute','acked');
INSERT INTO agent_reply_inputs VALUES('stride-org','A','SC001','M1','t1');
INSERT INTO agent_long_term_memories(corp_id,user_id,bot_user_id,active_booking)
 VALUES('stride-org','SU001','user-A','{}'),('stride-org','SU001',NULL,'{"work_order_id":17}');
INSERT INTO user_hosting_status(user_id,is_paused,paused_at) VALUES('SC001',true,now());
INSERT INTO candidate_blacklist(target_id,reason,chat_id,im_contact_id) VALUES('SU001','fixture','SC001','SU001');
INSERT INTO agent_action_records(corp_id,action_id,account_id,chat_id,logical_turn_id,kind,resource_hash,payload_hash,request_id,
 intent,input_occurred_at,recovery_deadline,mode,status,dispatch_attempt_id,attempts)
 VALUES('stride-org','a1','A','SC001','t1','wecom.reply_segment','r','p','req','{}',now(),now()+interval '1 day','execute','unknown','attempt',1);
INSERT INTO hosting_accounts(bot_im_id,corp_id,employee_user_id,tenant_id,group_id,channel,updated_by)
 VALUES('A','ww_test','user-A','henan','G','wecom-stride','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
INSERT INTO hosting_accounts(bot_im_id,corp_id,employee_user_id,tenant_id,group_id,member_id,channel,updated_by)
 SELECT 'B','ww_test','user-B','henan','G',id,'wecom-peashot','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
 FROM tenant_members WHERE name='Fixture';
SAVEPOINT before_upgrade;
