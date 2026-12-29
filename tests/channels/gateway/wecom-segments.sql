-- 使用当前迁移的许可函数，独立回滚本段合成记录，保持后续网关夹具不变。
SAVEPOINT desktop_segments;
DO $$
DECLARE r jsonb; p jsonb; u uuid;
BEGIN
 SELECT m.user_id INTO STRICT u FROM hosting_accounts h JOIN tenant_members m ON m.id=h.member_id WHERE h.bot_im_id='bot1';
 INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,upstream_msgid,archive_seq,is_self)
 VALUES('anchor','segments','user','hi',clock_timestamp(),'bot1','archive1','input-segments','9007199254740997',false);
 INSERT INTO agent_reply_turns(corp_id,account_id,chat_id,logical_turn_id,input_ids,input_occurred_at,mode,status,owner,generation_until,recovery)
 VALUES('org1','bot1','segments','multi',ARRAY['anchor'],now(),'execute','planned','owner',now()+interval '1 minute',
   '{"tenantId":"henan","replySegments":["again","again","last"]}');
 FOR i IN 0..2 LOOP
   INSERT INTO agent_action_records(corp_id,account_id,chat_id,logical_turn_id,action_id,kind,resource_hash,payload_hash,request_id,intent,
      input_occurred_at,mode,status,recovery_deadline,next_check_at,dispatch_attempt_id)
   VALUES('org1','bot1','segments','multi','seg'||i,'wecom.reply_segment','rs'||i,'ps'||i,'req'||i,
      jsonb_build_object('parameters',jsonb_build_object('index',i,'text',CASE WHEN i<2 THEN 'again' ELSE 'last' END)),
      now(),'execute','executing',now()+interval '1 hour',now()+interval '5 minutes','attempt'||i) RETURNING wecom_route INTO r;
   p:=jsonb_build_object('route',r,'userId',u,'corpId','org1','turn','multi','action','seg'||i,'attempt','attempt'||i,
     'request','req'||i,'session','s'||i,'permit','p'||i,'owner','owner','fence',1,'until',clock_timestamp()+interval '30 seconds');
   IF i=1 THEN
     UPDATE agent_action_records SET wecom_receipt_id=NULL WHERE action_id='seg0';
     ASSERT NOT wecom_issue_permit(p);
     UPDATE agent_action_records SET wecom_receipt_id='desktop:p0' WHERE action_id='seg0';
   END IF;
   IF i=2 THEN
     INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,upstream_msgid,archive_seq,is_self,message_type)
       VALUES('first','segments','assistant','again',clock_timestamp(),'bot1','archive1', 'self1','9007199254740998',true,'TEXT'),
             ('second','segments','assistant','again',clock_timestamp(),'bot1','archive1','self2','9007199254740999',true,'TEXT');
     UPDATE chat_messages SET content='manual' WHERE message_id='second';
     ASSERT NOT wecom_issue_permit(p);
     UPDATE chat_messages SET content='again',is_self=false WHERE message_id='second';
     ASSERT NOT wecom_issue_permit(p);
     UPDATE chat_messages SET is_self=true WHERE message_id='second';
   END IF;
   ASSERT wecom_issue_permit(p);
   ASSERT NOT wecom_issue_permit(p);
   UPDATE agent_action_records SET status='succeeded',wecom_receipt_id='desktop:p'||i,
     wecom_desktop_evidence='{"outcome":"ui_observed"}' WHERE action_id='seg'||i;
 END LOOP;
END $$;
ROLLBACK TO desktop_segments;
