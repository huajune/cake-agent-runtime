-- 全部数据为虚构值。最外层事务由 wecom-fixture.sh 回滚。
INSERT INTO tenant_members(id,user_id,organization) VALUES('11111111-1111-4111-8111-111111111111',gen_random_uuid(),'henan');
INSERT INTO tenant_members(id,user_id,organization) VALUES('22222222-2222-4222-8222-222222222222',gen_random_uuid(),'henan');
INSERT INTO hosting_group_ownership VALUES('stride-primary','g',now()-interval '1 hour','henan');
INSERT INTO hosting_bot_memberships VALUES('stride-primary','stride1',now()-interval '1 hour','g'),('stride-primary','stride2',now()-interval '1 hour','g');
INSERT INTO hosting_bindings(member_id,stride_group_id) VALUES('11111111-1111-4111-8111-111111111111','g');
SET LOCAL ROLE service_role;
DO $$
DECLARE actor uuid:='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; binding jsonb; i int; at_time timestamptz; msg text; r jsonb; permit jsonb; ack jsonb;
BEGIN
 FOR i IN 1..3 LOOP
  PERFORM change_wecom_channel(actor,jsonb_build_object('kind','corp','id','org'||i,'revision',0,'value',
    jsonb_build_object('name','sample'||i,'archiveConnectionId','archive'||i,'credentialRef','key'||i,'archiveEnabled',true)));
  binding:=jsonb_build_object('kind','account','id','bot'||i,'revision',0,'value',jsonb_strip_nulls(jsonb_build_object(
    'tenantId','henan','groupId','g','employeeUserId','hr01','corpId','org'||i,'channel','wecom-peashot',
    'memberId',case when i=1 then '11111111-1111-4111-8111-111111111111' when i=2 then '22222222-2222-4222-8222-222222222222' end,'hostingEnabled',false)));
  PERFORM change_wecom_channel(actor,binding);
  IF i=1 THEN
    PERFORM change_wecom_channel(actor,jsonb_set(jsonb_set(binding,'{revision}','1'),'{value,hostingEnabled}','true'));
    BEGIN PERFORM change_wecom_channel(actor,binding); RAISE EXCEPTION 'stale_revision_accepted';
    EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'verify_rebinding_or_revision' THEN RAISE; END IF; END;
  END IF;
  BEGIN PERFORM change_wecom_channel(actor,jsonb_set(binding,'{id}','"another"')); RAISE EXCEPTION 'duplicate_employee_accepted';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'wecom_duplicate_binding' THEN RAISE; END IF; END;
  ASSERT hosting_tenant_at('archive'||i,'bot'||i,NULL,clock_timestamp())='henan';
  ASSERT hosting_tenant_at('archive'||i,'bot'||i,NULL,now()-interval '1 day') IS NULL;
 END LOOP;
 ASSERT (SELECT value#>>'{members,bot1,old}'='keep' AND value#>>'{members,other,keep}'='true' FROM system_config WHERE key='hosting_member_config');
 ASSERT jsonb_array_length(wecom_channel_directory()->'accounts')=3;
 ASSERT wecom_channel_directory()#>>'{accounts,0,memberActive}'='true';
 ASSERT (SELECT channel_type IS NULL FROM chat_messages WHERE message_id='legacy');
 BEGIN
  INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,hosting_connection_id,ingress_hash) VALUES('bad','chat','user','x',now(),'archive-fake','hash');
  RAISE EXCEPTION 'forged_connection_accepted';
 EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'unregistered_inbound_source' THEN RAISE; END IF; END;
 FOR i IN 1..3 LOOP
  msg:='message'||i;at_time:=clock_timestamp();
  BEGIN
    INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,tenant_id)
      VALUES(msg,'chat','user','question',at_time,'bot'||i,'archive'||i,'other');
    RAISE EXCEPTION 'tenant_mismatch_accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  FOR n IN 1..2 LOOP
    INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,tenant_id,upstream_msgid,archive_seq,ingress_hash,ingress_pending)
      VALUES(msg,'chat','user','question',at_time,'bot'||i,'archive'||i,'henan','same','9007199254740993','safe',i=1) ON CONFLICT(message_id) DO NOTHING;
  END LOOP;
  ASSERT hosting_event_tenants('archive'||i,jsonb_build_array(jsonb_build_object('bot','bot'||i,'at',at_time,'message_id',msg)))='["henan"]';
  ASSERT hosting_event_tenants('stride-primary',jsonb_build_array(jsonb_build_object('bot','bot'||i,'at',at_time,'message_id',msg)))='[null]';
 END LOOP;
 ASSERT (SELECT count(*)=3 AND count(*) FILTER(WHERE ingress_pending)=1 FROM tenant_visible_chat_messages WHERE channel_type='wecom-peashot');
 UPDATE chat_messages SET ingress_claim=gen_random_uuid(),ingress_expires=now()-interval '1 minute' WHERE message_id='message1';
 UPDATE chat_messages SET ingress_pending=false WHERE ingress_expires<now() AND ingress_pending;
 ASSERT FOUND;
 UPDATE chat_messages SET ingress_pending=false WHERE ingress_expires<now() AND ingress_pending;
 ASSERT NOT FOUND;
 INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,upstream_msgid,archive_seq)
 VALUES('message4','chat','user','second',clock_timestamp(),'bot1','archive1','next','9007199254740994');
 INSERT INTO agent_reply_turns(corp_id,account_id,chat_id,logical_turn_id,input_ids,input_occurred_at,mode,status,owner,generation_until,recovery)
 VALUES('org1','bot1','chat','turn',ARRAY['message1','message4'],now(),'execute','planned','owner',now()+interval '1 minute','{"tenantId":"henan"}');
 INSERT INTO agent_reply_inputs SELECT 'org1','bot1','chat',id,'turn' FROM unnest(ARRAY['message1','message4','message4']) AS id ON CONFLICT DO NOTHING;
 ASSERT (SELECT count(*)=2 FROM agent_reply_inputs) AND (SELECT count(*)=1 FROM agent_reply_turns);
 INSERT INTO agent_action_records(corp_id,account_id,chat_id,logical_turn_id,action_id,kind,resource_hash,payload_hash,request_id,intent,
 input_occurred_at,mode,status,recovery_deadline,next_check_at,dispatch_attempt_id)
 VALUES('org1','bot1','chat','turn','a','wecom.reply_segment','r','p','req','{"parameters":{"text":"answer"}}',now(),'execute','executing',now()+interval '1 hour',now()+interval '5 minutes','attempt')
 RETURNING wecom_route INTO r;
 ASSERT r->>'connectionId'='archive1';
 permit:=jsonb_build_object('route',r,'userId',(SELECT user_id FROM tenant_members WHERE id='11111111-1111-4111-8111-111111111111'),'corpId','org1','turn','turn','action','a','attempt','attempt','request','req','session','s','permit','p','owner','owner','fence',1,'until',clock_timestamp()+interval '30 seconds');
 ASSERT NOT wecom_issue_permit(jsonb_set(permit,'{attempt}','"wrong"'));
 ASSERT NOT wecom_issue_permit(jsonb_set(permit,'{userId}',to_jsonb(gen_random_uuid())));
 UPDATE agent_action_records SET wecom_desktop_evidence='{"outcome":"disconnected"}' WHERE action_id='a';
 ASSERT NOT wecom_issue_permit(permit);
 UPDATE agent_action_records SET wecom_desktop_evidence=NULL WHERE action_id='a';
 ASSERT wecom_issue_permit(permit);
 ASSERT NOT append_agent_reply_callback('{"corpId":"org1","accountId":"bot1","chatId":"chat","requestId":"req","messageId":"cross","messageType":7,"text":"answer"}');
 ASSERT NOT wecom_issue_permit(permit);
 UPDATE agent_action_records SET wecom_desktop_evidence='{"outcome":"ui_observed"}';
 ASSERT NOT wecom_issue_permit(permit);
 BEGIN
   binding:='{"kind":"account","id":"bot1","revision":2,"value":{"tenantId":"henan","groupId":"g","employeeUserId":"hr01","corpId":"org1","channel":"wecom-peashot","memberId":"11111111-1111-4111-8111-111111111111","hostingEnabled":false}}';
   PERFORM change_wecom_channel(actor,binding);
   ASSERT wecom_channel_directory()#>>'{accounts,0,hostingEnabled}'='false';
   ASSERT NOT wecom_issue_permit(permit);
   PERFORM change_wecom_channel(actor,jsonb_set(jsonb_set(binding,'{revision}','3'),'{value,channel}','"wecom-stride"'));
   RAISE EXCEPTION 'cutover_with_pending_attempt';
 EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'unresolved_wecom_attempt' THEN RAISE; END IF; END;
 ASSERT NOT EXISTS(SELECT FROM agent_action_evidence);
 INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self,upstream_msgid,archive_seq,message_type)
 VALUES('message5','chat','assistant','answer',clock_timestamp(),'bot1','archive1',true,'receipt','9007199254740995','TEXT');
 ASSERT NOT EXISTS(SELECT FROM agent_action_evidence);
 ack:='{"verifiedOriginalAttempt":true,"requestId":"req","attemptId":"attempt","corpId":"org1","messageId":"message5"}';
 UPDATE agent_action_records SET wecom_desktop_evidence='{"outcome":"not_sent"}' WHERE action_id='a';
 ASSERT NOT wecom_confirm_receipt(actor,ack);
 UPDATE agent_action_records SET wecom_desktop_evidence='{"outcome":"ui_observed","session":"another"}' WHERE action_id='a';
 ASSERT NOT wecom_confirm_receipt(actor,ack);
 UPDATE agent_action_records SET wecom_desktop_evidence='{"outcome":"ui_observed","session":"s"}' WHERE action_id='a';
 BEGIN
   INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self,upstream_msgid,archive_seq)
   VALUES('duplicate-receipt','chat','assistant','answer',clock_timestamp(),'bot1','archive1',true,'duplicate','9007199254740996');
   ASSERT NOT wecom_confirm_receipt(actor,ack);
   ASSERT NOT EXISTS(SELECT FROM agent_action_evidence);
   RAISE EXCEPTION USING ERRCODE='PS002';
 EXCEPTION WHEN SQLSTATE 'PS002' THEN NULL; END;
 ASSERT wecom_confirm_receipt(actor,ack);
 ASSERT wecom_confirm_receipt(actor,ack);
 ASSERT (SELECT count(*)=1 FROM agent_action_evidence);
 ASSERT wecom_message_counts(now()-interval '1 day',now()+interval '1 day','henan')->>'wecom-peashot'='5';
 ASSERT (SELECT count(*)=3 FROM wecom_archive_tail('henan','archive1','bot1','chat'));
 PERFORM change_wecom_channel(actor,'{"id":"org3","revision":1,"kind":"corp","value":{"name":"three","archiveEnabled":false,"archiveConnectionId":"archive3","credentialRef":"key3"}}');
 ASSERT wecom_delivery_route('bot1')=r;
 binding:='[{"id":"stride1","corpRevision":1,"value":{"corpId":"org1","employeeUserId":"hr02","tenantId":"henan","groupId":"g","hostingEnabled":true,"channel":"wecom-stride"}}]';
 ASSERT wecom_stride_batch(actor,binding,false)=0;
 BEGIN
   PERFORM wecom_stride_batch(actor,jsonb_set(binding,'{0,corpRevision}','2'),true);
   RAISE EXCEPTION 'expected_stale_batch_rejection';
 EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'unverified_batch' THEN RAISE; END IF; END;
 ASSERT wecom_delivery_route('stride1') IS NULL;
 BEGIN
   PERFORM wecom_stride_batch(actor,binding||jsonb_set(binding,'{0,id}','"unknown"'),true);
   RAISE EXCEPTION 'expected_batch_conflict';
 EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT IN ('unverified_batch','wecom_duplicate_binding','verify_binding_before_enabling') THEN RAISE; END IF; END;
 ASSERT wecom_delivery_route('stride1') IS NULL;
 ASSERT wecom_stride_batch(actor,binding,true)=1;
 ASSERT wecom_stride_batch(actor,binding,true)=0;
 ASSERT wecom_delivery_route('stride1')->>'connectionId'='stride-primary';
 ASSERT wecom_delivery_route('bot1')=r;
END $$;
SAVEPOINT callback_checks;
DO $$
DECLARE ack jsonb;
BEGIN
 INSERT INTO agent_action_records(corp_id,account_id,chat_id,logical_turn_id,action_id,kind,resource_hash,payload_hash,request_id,intent,
   input_occurred_at,mode,status,recovery_deadline,next_check_at,dispatch_attempt_id)
 SELECT 'org1','stride1','stride-chat','turn-'||n,'out-'||n,'wecom.reply_segment','r-'||n,'p','request-'||n,
   '{"parameters":{"text":"sample"}}',now(),'execute','executing',now()+interval '1 hour',now()+interval '5 minutes','attempt-'||n
 FROM generate_series(1,2) AS n;
 ack:='{"corpId":"org1","accountId":"stride1","chatId":"stride-chat","requestId":"request-1","messageId":"stride-receipt","messageType":7,"text":"sample"}';
 ASSERT NOT append_agent_reply_callback(ack);
 INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self,message_type,payload)
 VALUES('stride-receipt','stride-chat','assistant','sample',clock_timestamp(),'stride1','stride-primary',true,'TEXT','{"externalRequestId":"request-1"}');
 ASSERT NOT append_agent_reply_callback(ack||'{"requestId":"request-2"}');
 ASSERT append_agent_reply_callback(ack);
 ASSERT append_agent_reply_callback(ack);
 ASSERT (SELECT count(*)=1 FROM agent_action_evidence WHERE action_id='out-1');
 ASSERT NOT EXISTS(SELECT FROM agent_action_evidence WHERE action_id='out-2');
END $$;
ROLLBACK TO callback_checks;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
 ASSERT (SELECT count(*)=1 AND min(key)='visible' FROM system_config);
 ASSERT NOT has_function_privilege('authenticated','public.change_wecom_channel(uuid,jsonb)','EXECUTE');
END $$;
RESET ROLE;
-- 凭证已落库，原动作尚未由恢复器推进。此时仍必须阻止回切。
-- 完整的恢复结算及回切由 wecom-full.sh 启动真实恢复器验证。
SAVEPOINT held;
INSERT INTO hosting_bot_memberships VALUES('stride-primary','bot1',clock_timestamp(),'g');
SET LOCAL ROLE service_role;
DO $$
DECLARE actor uuid:='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; binding jsonb;
BEGIN
 binding:='{"kind":"account","id":"bot1","revision":2,"value":{"tenantId":"henan","groupId":"g","employeeUserId":"hr01","corpId":"org1","channel":"wecom-peashot","memberId":"11111111-1111-4111-8111-111111111111","hostingEnabled":false}}';
 PERFORM change_wecom_channel(actor,binding);
 BEGIN
  PERFORM change_wecom_channel(actor,jsonb_set(jsonb_set(binding,'{revision}','3'),'{value,channel}','"wecom-stride"'));
  RAISE EXCEPTION 'premature_cutover';
 EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'unresolved_wecom_attempt' THEN RAISE; END IF; END;
 ASSERT wecom_delivery_route('bot1') IS NULL;
 ASSERT (SELECT channel_type='wecom-peashot' FROM chat_messages WHERE message_id='message5');
 ASSERT (SELECT wecom_route->>'connectionId'='archive1' AND wecom_receipt_id='message5' FROM agent_action_records WHERE action_id='a');
END $$;
ROLLBACK TO held;
RESET ROLE;
-- 测试使用的已核实小组和接下来移出 B 的完整扫描。
INSERT INTO hosting_bot_memberships VALUES('stride-primary','bot2',clock_timestamp(),'g');
INSERT INTO hosting_directory_scans VALUES('stride-primary',now(),clock_timestamp(),'[{"id":"g"}]','[{"id":"stride1","group_id":"g"},{"id":"stride2","group_id":"g"}]');
SELECT 'wecom-local-ok' AS result;
