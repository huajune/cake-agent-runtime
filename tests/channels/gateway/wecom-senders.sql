SAVEPOINT dashboard_senders;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  t timestamptz:=clock_timestamp();
  live jsonb:='{"archiveCorpId":"org1","archiveWecomUserId":"hr01","archiveHistoryOnly":false,"archiveHostingChannel":"wecom-peashot"}';
  ids text[]:=ARRAY['inbound','reply1','reply2','reply3','reply4','manual','history','unrelated'];
  expected jsonb:='{"reply1":"ai","reply2":"ai","reply3":"ai","reply4":"ai","manual":"human"}';
BEGIN
  ASSERT NOT has_function_privilege('authenticated','dashboard_peashot_reply_senders(text,text,text[])','EXECUTE');
  INSERT INTO chat_messages(message_id,chat_id,role,content,timestamp,im_bot_id,hosting_connection_id,
    upstream_msgid,archive_seq,is_self,source,payload)
  SELECT id,'senders',CASE WHEN self THEN 'assistant' ELSE 'user' END,body,at_time,'bot1','archive1',
    'archive-'||id,seq::text,self,'UNKNOWN',payload FROM (VALUES
    ('inbound',false,'first',t,100,live),
    ('reply1',true,'first',t,101,live-'archiveHostingChannel'),
    ('reply2',true,'second',t+interval '1 second',102,live),
    ('reply3',true,'third',t+interval '2 seconds',103,live),
    ('reply4',true,'last',t+interval '3 seconds',104,live),
    ('manual',true,'first',t+interval '2 minutes',105,live),
    ('history',true,'old',t+interval '3 minutes',106,live||'{"archiveHistoryOnly":true}'),
    ('unrelated',true,'other',t+interval '4 minutes',107,live||'{"archiveWecomUserId":"other"}'),
    ('old-stride',true,'auto',t+interval '5 minutes',108,live||'{"archiveHostingChannel":"wecom-stride"}'),
    ('no-snapshot',true,'old',t+interval '6 minutes',109,live-'archiveHostingChannel')
  ) m(id,self,body,at_time,seq,payload);

  INSERT INTO agent_action_records(corp_id,account_id,chat_id,logical_turn_id,action_id,kind,resource_hash,
    payload_hash,request_id,intent,input_occurred_at,mode,status,recovery_deadline,dispatch_attempt_id,
    wecom_permit,wecom_receipt_id,wecom_desktop_evidence)
  SELECT 'org1','bot1','senders','turn','send'||i,'wecom.reply_segment','resource'||i,'payload'||i,'request'||i,
    jsonb_build_object('parameters',jsonb_build_object('text',body)),t,'execute','succeeded',t+interval '1 hour','attempt'||i,
    jsonb_build_object('issuedAt',t,'until',t+interval '30 seconds','session','s','attempt','attempt'||i,'permit','permit'||i),
    'desktop:permit'||i,'{"session":"s","outcome":"ui_observed"}'::jsonb
  FROM (VALUES (1,'first'),(2,'second'),(3,'third'),(4,'last')) s(i,body);

  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ids)=expected, 'headquarters';
  ASSERT dashboard_peashot_reply_senders('henan','senders',ids)=expected, 'tenant';
  ASSERT dashboard_peashot_reply_senders('elsewhere','senders',ids)='{}', 'other tenant';
  ASSERT dashboard_peashot_reply_senders(NULL,'other',ids)='{}', 'other chat';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ARRAY['manual'])='{"manual":"human"}';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',array_fill('manual'::text,ARRAY[2001]))='{}';
  -- 同一账号的当前渠道不能改变历史归属。旧消息缺少渠道证据，仍可凭许可和回执核实 AI。
  ASSERT dashboard_peashot_reply_senders('henan','senders',ARRAY['old-stride','no-snapshot'])='{}';
  UPDATE hosting_accounts SET channel='wecom-stride',group_id='g',hosting_enabled=false,execution_expires_at=NULL
    WHERE bot_im_id='bot1';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ids)=expected, 'channel changed';
  UPDATE hosting_accounts SET channel='wecom-peashot',group_id=NULL WHERE bot_im_id='bot1';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ARRAY['old-stride','no-snapshot'])='{}';

  -- 第二条同文存档没有在请求中。仍然必须排除歧义，直到回执明确指定存档编号。
  UPDATE chat_messages SET content='first' WHERE message_id='reply2';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ARRAY['reply1'])='{}';
  UPDATE agent_action_records SET wecom_receipt_id='reply1' WHERE action_id='send1';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ARRAY['reply1','reply2'])='{"reply1":"ai"}';
  UPDATE agent_action_records SET wecom_receipt_id=NULL,status='executing' WHERE action_id='send3';
  UPDATE agent_action_records SET wecom_desktop_evidence='{"session":"wrong","outcome":"ui_observed"}' WHERE action_id='send4';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ARRAY['reply3','reply4'])='{}', 'unverified';
  UPDATE agent_action_records SET intent='{"parameters":{"text":"last"}}' WHERE action_id='send3';
  UPDATE agent_action_records SET wecom_desktop_evidence='{"session":"s","outcome":"ui_observed"}' WHERE action_id='send4';
  ASSERT dashboard_peashot_reply_senders(NULL,'senders',ARRAY['reply4'])='{}', 'two permits';
  ASSERT NOT EXISTS (SELECT FROM chat_messages WHERE chat_id='senders' AND source<>'UNKNOWN');
END $$;
ROLLBACK TO dashboard_senders;
