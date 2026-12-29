DO $$ BEGIN
 ASSERT NOT EXISTS (SELECT FROM hosting_accounts WHERE channel='wecom-stride');
 BEGIN
   PERFORM sync_stride_upgrade_directory('stride-primary',clock_timestamp(),'[]',bots) FROM live_directory;
   RAISE EXCEPTION 'incomplete groups must roll back';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 ASSERT NOT EXISTS (SELECT FROM hosting_accounts WHERE channel='wecom-stride');
 ASSERT NOT EXISTS (SELECT FROM hosting_directory_scans,jsonb_array_elements(bots) b WHERE b ? 'corp_id');
 PERFORM sync_stride_upgrade_directory('stride-primary',clock_timestamp(),groups,bots) FROM live_directory;
 ASSERT (SELECT count(*)=12 AND count(*) FILTER (WHERE hosting_enabled)=6 AND bool_and(stride_verified)
   FROM wecom_bound_accounts WHERE channel='wecom-stride');
 ASSERT NOT EXISTS (SELECT FROM wecom_bound_accounts a JOIN sample_groups g ON a.group_id=g.id
   JOIN tenant_members m ON m.name=g.id WHERE a.member_id IS DISTINCT FROM m.id OR a.tenant_id<>g.org
     OR a.hosting_enabled=(g.paused OR g.id='group-4'));
 ASSERT jsonb_array_length(wecom_stride_senders(ARRAY(SELECT bot_im_id FROM hosting_accounts)))=12;
 ASSERT (SELECT count(wecom_delivery_route(bot_im_id))=6 FROM hosting_accounts);
 ASSERT EXISTS (SELECT FROM agent_action_records WHERE action_id='legacy-action' AND request_id='legacy-req'
   AND dispatch_attempt_id='legacy-attempt' AND attempts=1 AND status='unknown' AND wecom_route IS NULL);
 ASSERT NOT EXISTS (SELECT FROM agent_action_evidence WHERE action_id='legacy-action');
 ASSERT NOT append_agent_reply_callback('{"corpId":"legacy-org","accountId":"bot-group-61","chatId":"legacy-chat","requestId":"other","messageId":"receipt","messageType":7,"text":"fixture"}');
 ASSERT append_agent_reply_callback('{"corpId":"legacy-org","accountId":"bot-group-61","chatId":"legacy-chat","requestId":"legacy-req","messageId":"receipt","messageType":7,"text":"fixture"}');
 ASSERT (SELECT count(*)=1 FROM agent_action_evidence WHERE action_id='legacy-action' AND attempt_id='legacy-attempt');
END $$;

-- 纯 Stride 首条来信保留原生地址，不能据此关联其他会话、其他租户或官方记录。
DO $$
DECLARE bot text:='bot-group-61'; result jsonb;
BEGIN
 SELECT wecom_conversation('henan',bot,NULL,'chat','contact') INTO result;
 ASSERT result=jsonb_build_object('chatId','chat','imContactId','contact');
 ASSERT wecom_conversation('henan',bot,NULL,'chat',NULL) IS NULL;
 ASSERT wecom_conversation('henan',bot,NULL,NULL,'contact') IS NULL;
 ASSERT wecom_conversation('henan','unregistered',NULL,'chat','contact') IS NULL;
 INSERT INTO system_config(key,value) VALUES ('wecom_corp:ww_test',
   '{"archiveConnectionId":"official","credentialRef":"fixture","revision":1}');
 ASSERT wecom_conversation('henan',bot,NULL,'chat','contact') IS NULL;
 DELETE FROM system_config WHERE key='wecom_corp:ww_test';
 INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self)
 VALUES ('old-null','chat','contact',NULL,'user','fixture',clock_timestamp(),bot,'stride-primary',false);
 ASSERT wecom_conversation('henan',bot,NULL,'chat','contact')=result;
 ASSERT wecom_conversation('henan',bot,NULL,'other','contact') IS NULL;
 ASSERT wecom_conversation('henan',bot,NULL,'chat','other') IS NULL;
 ASSERT wecom_conversation('henan',bot,'ext','other','contact') IS NULL;
 ASSERT wecom_conversation('henan',bot,'ext','chat','other') IS NULL;
 ASSERT wecom_conversation('henan',bot,'ext','chat','contact')->>'chatId'='chat';
 INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self,
   stride_chat_id,stride_im_contact_id)
 VALUES ('old-full','chat','contact','ext','user','fixture',clock_timestamp(),bot,'stride-primary',false,'chat','contact');
 SELECT wecom_conversation('henan',bot,'ext','chat','contact') INTO result;
 ASSERT result->>'imContactId'='contact';
 ASSERT wecom_conversation('henan',bot,NULL,'chat','contact')->>'externalUserId'='ext';
 ASSERT wecom_conversation('henan',bot,NULL,'chat',NULL)->>'externalUserId'='ext';
 ASSERT wecom_conversation('henan',bot,NULL,'chat','other') IS NULL;
 ASSERT wecom_conversation('henan',bot,'another','chat','contact') IS NULL;
 ASSERT wecom_conversation('henan',bot,NULL,'other','contact') IS NULL;
 ASSERT wecom_conversation('headquarters',bot,NULL,'chat','contact') IS NULL;
 INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self,
   stride_chat_id,stride_im_contact_id)
 VALUES ('old-conflict','chat','contact','other','user','fixture',clock_timestamp(),bot,'stride-primary',false,'chat','contact');
 ASSERT wecom_conversation('henan',bot,NULL,'chat','contact') IS NULL;
 ASSERT wecom_conversation('henan',bot,'ext','chat','contact') IS NULL;
END $$;
ROLLBACK TO before_legacy;
