-- 生产旧版只有小组和平台号。保留另一份含双标识的夹具，作为首次实时同步的模拟返回值。
SAVEPOINT before_legacy;
SELECT set_hosting_group_blacklisted('group-4',true);
CREATE TEMP TABLE live_directory AS SELECT groups,bots FROM hosting_directory_scans WHERE connection_id='stride-primary';
UPDATE hosting_directory_scans SET bots=(
 SELECT jsonb_agg(x-'corp_id'-'employee_user_id'||jsonb_build_object('name',x->>'id'))
 FROM jsonb_array_elements(bots) x
) WHERE connection_id='stride-primary';
INSERT INTO agent_action_records(corp_id,action_id,account_id,chat_id,logical_turn_id,kind,resource_hash,payload_hash,request_id,
 intent,input_occurred_at,recovery_deadline,mode,status,dispatch_attempt_id,attempts)
 VALUES('legacy-org','legacy-action','bot-group-61','legacy-chat','legacy-turn','wecom.reply_segment','r','p','legacy-req',
 '{"parameters":{"text":"fixture"}}',now(),now()+interval '1 day','execute','unknown','legacy-attempt',1);
-- v11.24.3 原动作创建时没有 wecom_route 列。
UPDATE agent_action_records SET wecom_route=NULL WHERE action_id='legacy-action';
