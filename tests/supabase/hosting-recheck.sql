DO $$
DECLARE evidence jsonb;
BEGIN
 ASSERT (SELECT count(*)=2 FROM hosting_bindings);
 ASSERT (SELECT stride_group_id='G' FROM hosting_bindings WHERE peashot_bot_im_id='B');
 ASSERT EXISTS(SELECT FROM hosting_bindings WHERE stride_group_id='empty-legacy');
 ASSERT (SELECT stride_chat_id='SC001' AND stride_im_contact_id='SU001' FROM chat_messages WHERE message_id='M1');
 ASSERT (SELECT stride_chat_id IS NULL AND stride_im_contact_id IS NULL FROM chat_messages WHERE message_id='M2');
 SELECT wecom_conversation('henan','A','WM001','wc_new','wx_new') INTO evidence;
 ASSERT evidence->>'chatId'='SC001' AND evidence->>'imContactId'='SU001' AND evidence->>'memoryCorpId'='stride-org';
 ASSERT (SELECT recovery->>'tenantId'='henan' AND status='acked' FROM agent_reply_turns WHERE logical_turn_id='t1');
 ASSERT EXISTS(SELECT FROM agent_long_term_memories WHERE user_id=evidence->>'imContactId' AND tenant_id='henan'
   AND corp_id=evidence->>'memoryCorpId' AND bot_user_id IS NULL AND active_booking->>'work_order_id'='17');
 ASSERT (SELECT count(*)=2 FROM agent_long_term_memories WHERE tenant_id='henan' AND user_id='SU001');
 ASSERT wecom_conversation('henan','A','other','SC002','SU001') IS NULL;
 INSERT INTO agent_long_term_memories(corp_id,user_id,bot_user_id) VALUES('stride-org','SU001',NULL);
 ASSERT wecom_conversation('henan','A','WM001','SC001','SU001') IS NULL;
 ASSERT EXISTS(SELECT FROM user_hosting_status WHERE user_id=evidence->>'chatId' AND is_paused);
 ASSERT EXISTS(SELECT FROM candidate_blacklist WHERE target_id=evidence->>'imContactId');
 ASSERT EXISTS(SELECT FROM agent_action_records WHERE dispatch_attempt_id='attempt' AND status='unknown' AND attempts=1);
 DELETE FROM agent_long_term_memories WHERE tenant_id IS NULL AND corp_id='stride-org' AND user_id='SU001';
 -- 旧会话冲突不取最新一条。旧身份缺失不可作证。
 INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self)
  VALUES('M3','conflict','other','WM001','user','demo',now(),'A','stride-primary',false);
 ASSERT wecom_conversation('henan','A','WM001','SC001','SU001') IS NULL;
 ASSERT wecom_conversation('henan','A',NULL,'new',NULL) IS NULL;
END $$;
UPDATE hosting_bindings SET peashot_bot_im_id=NULL WHERE stride_group_id='G';
