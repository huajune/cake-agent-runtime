-- 与 v11.24.3 相同的目录字段。先写旧会话，再运行整组生产迁移。
\set legacy_stride true
UPDATE system_config SET updated_at=now()-interval '1 hour' WHERE key IN ('group_blacklist','ai_reply_enabled');
INSERT INTO hosting_directory_scans
 SELECT 'stride-primary',now()-interval '1 minute',now()-interval '1 minute','[{"id":"g_hn","name":"测试组"}]',
 jsonb_agg(jsonb_build_object('id','8100'||i,'group_id','g_hn','name','fixture-'||i))
 FROM generate_series(1,5) i;
INSERT INTO chat_messages(message_id,chat_id,im_contact_id,external_user_id,role,content,timestamp,im_bot_id,hosting_connection_id,is_self)
 SELECT 'old-'||i,'stride-chat-81003','stride-contact',CASE WHEN i=1 THEN 'ext_demo' END,
   'user','fixture',now()-interval '10 minutes','81003','stride-primary',false
 FROM generate_series(1,2) i;
