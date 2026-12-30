-- 两次重放共用同一批记忆，消息夹具在每轮结束后回滚。
SAVEPOINT verify_continuity;
DO $$
DECLARE
  rpc regprocedure := 'public.wecom_conversation(text,text,text,text,text,boolean)';
  pair jsonb;
BEGIN
  ASSERT to_regprocedure('public.wecom_conversation(text,text,text,text,text)') IS NULL;
  ASSERT has_function_privilege('service_role',rpc,'EXECUTE');
  ASSERT NOT has_function_privilege('anon',rpc,'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated',rpc,'EXECUTE');
  ASSERT (SELECT count(*)=2 AND count(tenant_id)=2 AND bool_and(tenant_id='henan')
    FROM agent_long_term_memories WHERE corp_id='mem' AND user_id='customer');
  ASSERT (SELECT count(*)=4 AND count(tenant_id)=2 FROM agent_long_term_memories
    WHERE corp_id='mem' AND user_id='kept');
  ASSERT (SELECT count(*)=2 FROM agent_long_term_memories WHERE corp_id='mem'
    AND user_id='ambiguous' AND tenant_id IS NULL);

  ASSERT (SELECT archive_verified AND stride_verified FROM wecom_bound_accounts WHERE bot_im_id='A');
  pair := wecom_conversation('henan','A',NULL,'first','new',true);
  ASSERT pair='{"chatId":"first","imContactId":"new"}'::jsonb;
  ASSERT wecom_conversation('henan','A',NULL,'first','new')=pair;
  ASSERT wecom_conversation('henan','A',NULL,'first','new',false) IS NULL;
  ASSERT wecom_conversation('henan','A',NULL,'first',NULL,true) IS NULL;
  ASSERT wecom_conversation('henan','unbound',NULL,'first','new',true) IS NULL;
  ASSERT wecom_conversation('headquarters','A',NULL,'first','new',true) IS NULL;

  INSERT INTO chat_messages(message_id,chat_id,im_contact_id,role,content,"timestamp",im_bot_id,
    hosting_connection_id,is_self,stride_chat_id,stride_im_contact_id,ingress_hash)
  VALUES ('first-in','first','new','user','fixture',clock_timestamp(),'A',
    'stride-primary',false,'first','new','first-hash');
  ASSERT wecom_conversation('henan','A',NULL,'first',NULL,true)=pair;
  ASSERT wecom_conversation('henan','A',NULL,'first',NULL,false) IS NULL;
  ASSERT wecom_conversation('henan','A','other','first','other',true) IS NULL;

  -- 已有同人两条 Stride 会话，最新一条仍沿用旧记忆键，历史空号不否决同人。
  INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
    im_bot_id,hosting_connection_id,is_self,stride_chat_id,stride_im_contact_id,ingress_hash,payload)
  VALUES
    ('blank','older','kept','','user','fixture',clock_timestamp(),'A','stride-primary',false,'older','kept',NULL,'{}'),
    ('old','old-chat','kept','ext','user','fixture',clock_timestamp(),'A','stride-primary',false,'alias','kept','old','{}'),
    ('new','new-chat','kept','ext','user','fixture',clock_timestamp()+interval '1 second','A','stride-primary',
      false,'new-chat','kept','new','{"wecomMemoryCorpId":"mem"}');
  ASSERT wecom_conversation('henan','A','ext','alias','kept',true)->>'chatId'='old-chat';
  ASSERT wecom_conversation('henan','A','ext','old-chat','kept',true)->>'chatId'='old-chat';
  ASSERT wecom_conversation('henan','A','ext','rotated','kept',true)->>'chatId'='new-chat';
  ASSERT wecom_conversation('henan','A',NULL,'new-chat','kept',false) IS NULL;
  ASSERT wecom_conversation('henan','A',NULL,'new-chat',NULL,true)->>'externalUserId'='ext';
  ASSERT wecom_conversation('henan','A','different','new-chat','kept',true) IS NULL;
  pair := wecom_conversation('henan','A','ext','new-chat','kept',true);
  ASSERT pair='{"chatId":"new-chat","imContactId":"kept","externalUserId":"ext","memoryCorpId":"mem"}'::jsonb;
  ASSERT wecom_conversation('henan','A','ext','wc_ext','wx_ext',false)=pair;
  INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
    im_bot_id,hosting_connection_id,is_self,stride_chat_id,stride_im_contact_id,ingress_hash)
  VALUES ('archive',pair->>'chatId',pair->>'imContactId','ext','user','fixture',clock_timestamp(),
    'A','official',false,'ignored','ignored','archive');
  ASSERT (SELECT channel_type='wecom-peashot' AND stride_chat_id IS NULL AND stride_im_contact_id IS NULL
    FROM chat_messages WHERE message_id='archive');
  ASSERT wecom_conversation('henan','A','ext','old-chat','kept',true)=pair;
  INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
    im_bot_id,hosting_connection_id,is_self,ingress_hash)
  VALUES ('back',pair->>'chatId',pair->>'imContactId','ext','user','fixture',clock_timestamp(),
    'A','stride-primary',false,'back');
  BEGIN
    INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
      im_bot_id,hosting_connection_id,is_self,ingress_hash)
    VALUES ('split','old-chat','kept','ext','user','fixture',clock_timestamp(),'A','stride-primary',false,'split');
    RAISE EXCEPTION 'must reject a split after archive';
  EXCEPTION WHEN raise_exception THEN ASSERT SQLERRM='wecom_identity_changed'; END;

  -- 缺号的原生首条尚未关联，官方先确立会话，回到 Stride 后仍沿用它。
  ASSERT wecom_conversation('henan','A','wm','wc_new','wx_new',false)->>'chatId'='wc_new';
  INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
    im_bot_id,hosting_connection_id,is_self,ingress_hash)
  VALUES ('official-first','wc_new','wx_new','wm','user','fixture',clock_timestamp(),'A','official',false,'official-first');
  ASSERT wecom_conversation('henan','A','wm','first','new',true)->>'chatId'='wc_new';

  -- 旧数据中的不同联系人、两个官方会话、跨账号串号和记忆键分裂。
  INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
    im_bot_id,hosting_connection_id,is_self,stride_chat_id,stride_im_contact_id) VALUES
    ('x1','c1','u1','split','user','fixture',clock_timestamp(),'A','stride-primary',false,'native','recipient'),
    ('x2','c2','u2','split','user','fixture',clock_timestamp(),'A','stride-primary',false,'c2','u2'),
    ('y1','wc_1','same','fork','user','fixture',clock_timestamp(),'A','official',false,NULL,NULL),
    ('y2','wc_2','same','fork','user','fixture',clock_timestamp(),'A','official',false,NULL,NULL),
    ('z','taken','u3','another','user','fixture',clock_timestamp(),'B','stride-primary',false,NULL,NULL),
    ('missing','empty',NULL,NULL,'user','fixture',clock_timestamp(),'A','stride-primary',false,NULL,NULL);
  ASSERT wecom_conversation('henan','A','split','c1','u1',false) IS NULL;
  ASSERT wecom_conversation('henan','A','split','native','recipient',true)->>'chatId'='c1';
  ASSERT wecom_conversation('henan','A','split','c2','u2',true)->>'chatId'='c2';
  ASSERT wecom_conversation('henan','A','split','c3','u3',true)->>'chatId'='c3';
  ASSERT wecom_conversation('henan','A','split','c3',NULL,true) IS NULL;
  ASSERT wecom_conversation('henan','A','fork','wc_1','same',false) IS NULL;
  ASSERT wecom_conversation('henan','A','free','taken','visitor',true) IS NULL;
  ASSERT wecom_conversation('henan','A','free','empty','visitor',true) IS NULL;
  BEGIN
    INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
      im_bot_id,hosting_connection_id,is_self,ingress_hash)
    VALUES ('conflict','c2','u2','split','user','fixture',clock_timestamp(),'A','stride-primary',false,'conflict');
    RAISE EXCEPTION 'must reject another contact';
  EXCEPTION WHEN raise_exception THEN ASSERT SQLERRM='wecom_identity_changed'; END;
  INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,"timestamp",
    im_bot_id,hosting_connection_id,is_self,ingress_hash,payload)
  VALUES ('org','new-chat','kept','ext','user','fixture',clock_timestamp(),'A','stride-primary',false,
    'org','{"wecomMemoryCorpId":"other"}');
  ASSERT wecom_conversation('henan','A','ext','new-chat','kept',true) IS NULL;
END $$;
ROLLBACK TO verify_continuity;
