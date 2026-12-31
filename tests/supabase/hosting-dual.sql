BEGIN;
DO $$
DECLARE admin uuid:=gen_random_uuid(); u uuid:=gen_random_uuid(); other_id uuid:=gen_random_uuid();
 mid uuid; other_member uuid; bot text; old_rev int; picked jsonb; personal jsonb;
BEGIN
 INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES(admin,'cakeadmin@dashboard.cake.invalid',
  '{"cake_dashboard_account":{"login_name":"cakeadmin","organization":"headquarters"}}');
 personal:=jsonb_build_object('corpId','ww_test','employeeUserId','B','actor',admin);
 INSERT INTO auth.users(id,phone,raw_app_meta_data) VALUES(u,'12025550100',jsonb_build_object('cake_dashboard_account',
  jsonb_build_object('name','Fixture','organization','henan','peashot_binding',personal)));
 SELECT id,peashot_bot_im_id INTO STRICT mid,bot FROM dashboard_member_bindings WHERE user_id=u AND hosting_group_id IS NULL;
 ASSERT bot IS NOT NULL AND wecom_delivery_route(bot) IS NULL;
 ASSERT (SELECT NOT hosting_enabled AND channel='wecom-peashot' FROM hosting_accounts WHERE bot_im_id=bot);
 ASSERT (SELECT group_id IS NULL AND member_id=mid FROM hosting_accounts WHERE bot_im_id=bot);
 ASSERT NOT EXISTS(SELECT FROM wecom_archive_connections WHERE corp_id='ww_test');
 INSERT INTO system_config(key,value) VALUES('wecom_corp:ww_test','{"name":"Demo","archiveConnectionId":"official","revision":1,"credentialRef":"dulike"}');
 ASSERT hosting_tenant_at('official',bot,NULL,clock_timestamp())='henan';
 PERFORM sync_hosting_directory('stride-primary',clock_timestamp(),'[{"id":"G","name":"Group"},{"id":"E","name":"Empty"}]',
 '[{"id":"A","group_id":"G","corp_id":"ww_test","employee_user_id":"A"},{"id":"C","group_id":"G","corp_id":"ww_other","employee_user_id":"A"}]');
 picked:=jsonb_build_object('groupId','G','actor',admin);
 BEGIN
  INSERT INTO auth.users(id,phone,raw_app_meta_data) VALUES(other_id,'12025550101',jsonb_build_object('cake_dashboard_account',
    jsonb_build_object('name','Other','organization','henan','hosting_binding',picked,'peashot_binding',personal)));
  RAISE EXCEPTION 'partial open';
 EXCEPTION WHEN check_violation THEN NULL; END;
 ASSERT NOT EXISTS(SELECT FROM auth.users WHERE id=other_id);
 ASSERT NOT EXISTS(SELECT FROM tenant_members WHERE hosting_group_id='G');
 PERFORM save_hosting_bindings('stride-primary',mid,'henan',admin,picked,NULL);
 ASSERT (SELECT jsonb_array_length(wecom_details)=3 AND peashot_bot_im_id=bot AND hosting_group_id='G'
    FROM dashboard_member_bindings WHERE id=mid);
 BEGIN
  PERFORM save_hosting_bindings('stride-primary',mid,'henan',admin,'{"groupId":"E","previousGroupId":"G"}',personal);
  RAISE EXCEPTION 'stale personal edit';
 EXCEPTION WHEN check_violation THEN NULL; END;
 ASSERT (SELECT hosting_group_id='G' AND peashot_bot_im_id=bot FROM dashboard_member_bindings WHERE id=mid);
 INSERT INTO auth.users(id,phone,raw_app_meta_data) VALUES(other_id,'12025550101',
 '{"cake_dashboard_account":{"name":"Other","organization":"henan"}}');
 SELECT id INTO STRICT other_member FROM tenant_members WHERE user_id=other_id;
 PERFORM save_hosting_bindings('stride-primary',other_member,'henan',admin,picked||jsonb_build_object('previousOwnerId',mid),NULL);
 ASSERT (SELECT hosting_group_id IS NULL AND peashot_bot_im_id=bot FROM dashboard_member_bindings WHERE id=mid);
 ASSERT (SELECT count(*)=2 AND bool_and(hosting_enabled AND member_id=other_member) FROM hosting_accounts WHERE group_id='G');
 SELECT revision INTO old_rev FROM hosting_accounts WHERE bot_im_id=bot;
 BEGIN
   PERFORM wecom_execution_heartbeat(other_id,bot,old_rev,true);
   RAISE EXCEPTION 'stride owner gained personal execution';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 old_rev:=wecom_execution_heartbeat(u,bot,old_rev,true);
 ASSERT wecom_delivery_route(bot)->>'memberId'=mid::text;
 ASSERT wecom_execution_heartbeat(u,bot,old_rev,true)=old_rev;
 UPDATE hosting_accounts SET execution_expires_at=now()-interval '1 second' WHERE bot_im_id=bot;
 ASSERT wecom_delivery_route(bot) IS NULL;
 PERFORM expire_wecom_connections();
 ASSERT EXISTS(SELECT FROM hosting_accounts WHERE bot_im_id=bot AND NOT hosting_enabled AND member_id=mid);
 SELECT revision INTO old_rev FROM hosting_accounts WHERE bot_im_id=bot;
 old_rev:=wecom_execution_heartbeat(u,bot,old_rev,true);
 UPDATE tenant_members SET disabled=true WHERE id=mid;
 UPDATE tenant_members SET disabled=false WHERE id=mid;
 ASSERT wecom_delivery_route(bot) IS NULL AND (SELECT revision>old_rev FROM hosting_accounts WHERE bot_im_id=bot);
 -- 同步来源相同的企微号不会切换渠道或产生第二条明细。
 PERFORM save_hosting_bindings('stride-primary',mid,'henan',admin,picked||jsonb_build_object('previousOwnerId',other_member),NULL);
 PERFORM sync_hosting_directory('stride-primary',clock_timestamp(),'[{"id":"G","name":"Group"}]',
 '[{"id":"A","group_id":"G","corp_id":"ww_test","employee_user_id":"A"},{"id":"BPlatform","group_id":"G","corp_id":"ww_test","employee_user_id":"B"},{"id":"C","group_id":"G","corp_id":"ww_other","employee_user_id":"A"}]');
 ASSERT (SELECT jsonb_array_length(wecom_details)=3 FROM dashboard_member_bindings WHERE id=mid);
 PERFORM save_hosting_bindings('stride-primary',mid,'henan',admin,NULL,jsonb_build_object('previousBotId',bot));
 ASSERT (SELECT hosting_group_id='G' AND peashot_bot_im_id IS NULL FROM dashboard_member_bindings WHERE id=mid);
 ASSERT (SELECT channel='wecom-peashot' AND group_id IS NULL AND member_id IS NULL FROM hosting_accounts WHERE bot_im_id=bot);
 PERFORM save_hosting_bindings('stride-primary',other_member,'henan',admin,NULL,personal);
 BEGIN
   PERFORM wecom_execution_heartbeat(u,bot,old_rev,true);
   RAISE EXCEPTION 'old connection survived';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 SELECT revision INTO old_rev FROM hosting_accounts WHERE bot_im_id=bot;
 old_rev:=wecom_execution_heartbeat(other_id,bot,old_rev,true);
 PERFORM save_hosting_bindings('stride-primary',other_member,'henan',admin,NULL,jsonb_build_object('previousBotId',bot));
 ASSERT wecom_delivery_route(bot) IS NULL;
 PERFORM save_hosting_bindings('stride-primary',mid,'henan',admin,NULL,personal);
 ASSERT (SELECT peashot_bot_im_id=bot AND jsonb_array_length(wecom_details)=3 FROM dashboard_member_bindings WHERE id=mid);

 -- 暂停 Stride 后仍需切换渠道，不能通过个人绑定直接接管。
 PERFORM set_hosting_group_blacklisted('G',true,'fixture');
 ASSERT (SELECT NOT hosting_enabled FROM hosting_accounts WHERE bot_im_id='A');
 BEGIN
  PERFORM save_hosting_bindings('stride-primary',other_member,'henan',admin,NULL,
   '{"corpId":"ww_test","employeeUserId":"A"}');
  RAISE EXCEPTION 'accepted paused Stride account';
 EXCEPTION WHEN check_violation THEN
  ASSERT SQLERRM='该企微号已归属 Stride，请联系运维切换到 PeaShot 后再绑定。', SQLERRM;
 END;
 -- 跨组织时只提示归属问题，同时提交的小组交接也要回滚。
 INSERT INTO hosting_accounts(bot_im_id,corp_id,wecom_user_id,tenant_id,group_id,channel)
 VALUES('outside','ww_elsewhere','A','headquarters','H','wecom-stride');
 BEGIN
  PERFORM save_hosting_bindings('stride-primary',other_member,'henan',admin,
   picked||jsonb_build_object('previousOwnerId',mid),'{"corpId":"ww_elsewhere","employeeUserId":"A"}');
  RAISE EXCEPTION 'accepted cross-tenant account';
 EXCEPTION WHEN check_violation THEN
  ASSERT SQLERRM='该企微号属于其他组织，请核对成员所属组织、企业 CorpID 和员工 UserID。', SQLERRM;
 END;
 ASSERT (SELECT hosting_group_id='G' AND peashot_bot_im_id=bot FROM dashboard_member_bindings WHERE id=mid);
 ASSERT (SELECT hosting_group_id IS NULL AND peashot_bot_im_id IS NULL FROM dashboard_member_bindings WHERE id=other_member);
 ASSERT NOT has_table_privilege('authenticated','public.wecom_archive_connections','SELECT');
 ASSERT NOT has_function_privilege('anon','public.save_hosting_bindings(text,uuid,text,uuid,jsonb,jsonb)','EXECUTE');
END $$;
ROLLBACK;
