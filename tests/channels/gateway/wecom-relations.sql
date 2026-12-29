INSERT INTO tenant_members(id,user_id,login_name,organization)
VALUES(gen_random_uuid(),'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','cakeadmin','headquarters');
SAVEPOINT relation_checks;
DO $$
DECLARE t text; r text; actor uuid:='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; x jsonb; before_data jsonb; at_time timestamptz;
BEGIN
 FOREACH t IN ARRAY ARRAY['wecom_corporations','hosting_accounts'] LOOP
   ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid=t::regclass);
   FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
     ASSERT NOT has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE');
     ASSERT NOT has_function_privilege(r,'wecom_channel_directory()','EXECUTE');
     ASSERT NOT has_function_privilege(r,'wecom_stride_batch(uuid,jsonb,boolean)','EXECUTE');
   END LOOP;
   ASSERT NOT has_table_privilege('service_role',t,'INSERT,UPDATE,DELETE');
 END LOOP;
 ASSERT (SELECT count(*)=3 FROM pg_constraint WHERE conrelid='hosting_accounts'::regclass AND contype='f' AND confdeltype='r');
 ASSERT (SELECT count(*)=2 FROM pg_index WHERE indisprimary AND indrelid IN ('hosting_accounts'::regclass,'wecom_corporations'::regclass));
 ASSERT to_regclass('hosting_accounts_member_uq') IS NULL AND to_regclass('hosting_bindings') IS NOT NULL AND to_regclass('hosting_accounts_scope') IS NOT NULL;
 SELECT jsonb_agg(value ORDER BY key) INTO before_data FROM system_config;
 ASSERT wecom_channel_directory()='{"accounts":[],"corps":[]}'::jsonb;
 BEGIN PERFORM change_wecom_channel(gen_random_uuid(),'{}'); RAISE EXCEPTION 'not admin'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 INSERT INTO tenant_members(id,user_id,organization,hosting_group_id) VALUES
 ('10000000-0000-4000-8000-000000000001',gen_random_uuid(),'henan','g_hn'),
 ('10000000-0000-4000-8000-000000000002',gen_random_uuid(),'headquarters','g_sh');
 INSERT INTO hosting_bindings(member_id,stride_group_id) SELECT id,hosting_group_id FROM tenant_members WHERE hosting_group_id IS NOT NULL;
 INSERT INTO hosting_group_ownership VALUES('stride-primary','g_hn',now(),'henan');
 INSERT INTO hosting_bot_memberships VALUES('stride-primary','81002',now(),'g_hn');
 FOR x IN SELECT jsonb_array_elements('[
 {"id":"ww_demo_hn","value":{"name":"HN","archiveConnectionId":"wecom-peashot-hn","archiveEnabled":true,"credentialRef":"wecom-hn"}},
 {"id":"ww_demo_sh","value":{"name":"SH","archiveConnectionId":"wecom-peashot-sh","archiveEnabled":true,"credentialRef":"wecom-sh"}}]'::jsonb)
 LOOP PERFORM change_wecom_channel(actor,x||'{"kind":"corp","revision":0}'); END LOOP;
 FOR x IN SELECT jsonb_array_elements('[
 {"id":"81001","value":{"corpId":"ww_demo_hn","employeeUserId":"hr01","tenantId":"henan","groupId":"g_hn","memberId":"10000000-0000-4000-8000-000000000001","channel":"wecom-peashot"}},
 {"id":"81002","value":{"corpId":"ww_demo_hn","employeeUserId":"hr02","tenantId":"henan","groupId":"g_hn","channel":"wecom-stride"}},
 {"id":"82001","value":{"corpId":"ww_demo_sh","employeeUserId":"hr01","tenantId":"headquarters","groupId":"g_sh","channel":"wecom-peashot"}},
 {"id":"82002","value":{"corpId":"ww_demo_sh","employeeUserId":"hr02","tenantId":"headquarters","groupId":"g_sh","memberId":"10000000-0000-4000-8000-000000000002","channel":"wecom-peashot"}}]'::jsonb)
 LOOP
   PERFORM change_wecom_channel(actor,x||'{"kind":"account","revision":0}');
   IF x->>'id'<>'82001' THEN PERFORM change_wecom_channel(actor,jsonb_set(x,'{value,hostingEnabled}','true')||'{"kind":"account","revision":1}'); END IF;
 END LOOP;
 ASSERT (SELECT count(*)=4 AND (SELECT count(peashot_bot_im_id) FROM hosting_bindings)=2 AND count(*) FILTER(WHERE hosting_enabled)=3 FROM hosting_accounts);
 ASSERT wecom_delivery_route('81001')->>'tenantId'='henan' AND wecom_delivery_route('82001') IS NULL;
 ASSERT (SELECT jsonb_agg(value ORDER BY key) FROM system_config)=before_data;
 -- 同一个上游编号在两个主体各入库一次。只有河南号可进入派发。
 FOR i IN 1..2 LOOP
  INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,tenant_id,upstream_msgid,archive_seq,ingress_hash,ingress_pending)
    VALUES('hn-1','hn-user','user','sample',clock_timestamp(),'81001','wecom-peashot-hn','henan','same','12','one',true),
          ('sh-1','sh-user','user','sample',clock_timestamp(),'82001','wecom-peashot-sh','headquarters','same','12','two',false)
    ON CONFLICT(message_id) DO NOTHING;
 END LOOP;
 ASSERT (SELECT count(*)=2 AND count(distinct tenant_id)=2 AND count(wecom_delivery_route(im_bot_id))=1
   FROM chat_messages WHERE upstream_msgid='same' AND channel_type='wecom-peashot');
 SELECT effective_at INTO at_time FROM hosting_accounts WHERE bot_im_id='81001';
 UPDATE wecom_corporations SET name='rename' WHERE corp_id='ww_demo_hn';
 ASSERT (SELECT effective_at=at_time FROM hosting_accounts WHERE bot_im_id='81001');
 -- 同一企业内换组后迟到的旧事件仍归属原组，新事件归属新组。
 SELECT clock_timestamp() INTO at_time;
 PERFORM change_wecom_channel(actor,'{"kind":"account","revision":1,"id":"82001","value":{"corpId":"ww_demo_sh","employeeUserId":"hr01","tenantId":"headquarters","groupId":"g_sh2","channel":"wecom-peashot"}}');
 INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,tenant_id,ingress_hash)
  VALUES('past','s','user','sample',at_time,'82001','wecom-peashot-sh','headquarters','old'),
  ('present','s','user','sample',clock_timestamp(),'82001','wecom-peashot-sh','headquarters','new');
 ASSERT (SELECT hosting_group_id='g_sh' AND tenant_id='headquarters' FROM tenant_visible_chat_messages WHERE message_id='past');
 ASSERT (SELECT hosting_group_id='g_sh2' AND tenant_id='headquarters' FROM tenant_visible_chat_messages WHERE message_id='present');
 UPDATE tenant_members SET disabled=true WHERE organization='henan';
 ASSERT wecom_delivery_route('81001') IS NULL;
 UPDATE tenant_members SET disabled=false WHERE organization='henan';
 ASSERT wecom_delivery_route('81001') IS NULL;
 BEGIN DELETE FROM tenant_members WHERE organization='henan'; RAISE EXCEPTION 'deleted member'; EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN DELETE FROM wecom_corporations; RAISE EXCEPTION 'deleted corp'; EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN DELETE FROM tenants WHERE id='henan'; RAISE EXCEPTION 'deleted org'; EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN UPDATE hosting_accounts SET member_id=gen_random_uuid() WHERE bot_im_id='82001'; RAISE EXCEPTION 'orphan'; EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN UPDATE wecom_corporations SET credential_ref=NULL; RAISE EXCEPTION 'empty credential'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE hosting_accounts SET hosting_enabled=true WHERE bot_im_id='82001'; RAISE EXCEPTION 'no member'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN INSERT INTO wecom_corporations(corp_id,name,archive_connection_id,updated_by) VALUES('dup','dup','wecom-peashot-hn',actor); RAISE EXCEPTION 'duplicate connection'; EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN UPDATE hosting_bindings SET peashot_bot_im_id='82002' WHERE stride_group_id='g_hn'; RAISE EXCEPTION 'duplicate member'; EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN PERFORM change_wecom_channel(actor,'{"kind":"account","revision":2,"id":"82001","value":{"corpId":"ww_demo_sh","employeeUserId":"hr01","tenantId":"headquarters","groupId":"g_sh","memberId":"10000000-0000-4000-8000-000000000001","channel":"wecom-peashot"}}');
 RAISE EXCEPTION 'wrong member'; EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'member_unavailable' THEN RAISE; END IF; END;
END $$;
ROLLBACK TO relation_checks;
SELECT 'wecom-relations-ok' AS result;
