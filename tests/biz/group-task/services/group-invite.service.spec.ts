import { ActionPermitService } from '@biz/action-permit/services/action-permit.service';
import { ActionExecutorService } from '@biz/action-execution/action-executor.service';
import { ActionRecoveryRegistry } from '@biz/action-execution/action-recovery.registry';
import type { ActionRecord } from '@biz/action-execution/action-execution.types';
import {
  BusinessTenantResolver,
  businessTenant,
  runForTenant,
} from '@infra/supabase/business-tenant';
import { createActionExecutorFixture } from '../../../helpers/action-executor.fixture';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { GroupInviteService } from '@biz/group-task/services/group-invite.service';
import {
  observeToolExecution,
  type ToolExecutionObservation,
} from '@observability/context/tool-observation';
import { GroupResolverService } from '@biz/group-task/services/group-resolver.service';
import { GroupMembershipService } from '@biz/group-task/services/group-membership.service';
import { GroupContext } from '@biz/group-task/group-task.types';
import { GroupInvitationChannel } from '@biz/group-task/providers/group-channel.provider';
import { MemoryService } from '@memory/memory.service';
import { OpsEventsRecorderService } from '@biz/ops-events/services/ops-events-recorder.service';
import { OpsNotifierService } from '@notification/services/ops-notifier.service';

describe('GroupInviteService', () => {
  const memberLimit = 200;
  const groupResolver = { resolveGroups: jest.fn(), readGroupDirectory: jest.fn() };
  const groupMembership = { listUserRooms: jest.fn() };
  const roomService = {
    addMemberEnterprise: jest.fn(),
    getEnterpriseGroupChatList: jest.fn(),
    syncRoom: jest.fn(),
  };
  const memoryService = { saveInvitedGroup: jest.fn() };
  const opsEventsRecorder = { recordEvent: jest.fn() };
  const opsNotifier = {
    sendGroupFullAlert: jest.fn(),
    sendInviteRejectedAlert: jest.fn(),
  };

  let service: GroupInviteService;
  let registry: ActionRecoveryRegistry;
  const tenants = { resolve: jest.fn() };
  const permits = { evaluate: jest.fn() };
  let actions: ReturnType<typeof createActionExecutorFixture>;

  const input = {
    corpId: 'corp-1',
    userId: 'user-1',
    sessionId: 'session-1',
    botImId: 'chat-bot-im',
    botUserId: 'chat-bot-user',
    contactWxid: 'user-1',
    city: '上海',
    industry: '餐饮',
    turnKey: 'turn-1',
  };

  const makeGroup = (overrides: Partial<GroupContext> = {}): GroupContext => ({
    imRoomId: 'room-1',
    groupName: '上海餐饮兼职群',
    city: '上海',
    industry: '餐饮',
    tag: '兼职群',
    imBotId: 'chat-bot-im',
    botUserId: 'chat-bot-user',
    token: 'group-token',
    memberCount: 30,
    ...overrides,
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    groupResolver.readGroupDirectory.mockImplementation(async (...args: unknown[]) => ({
      groups: await groupResolver.resolveGroups(...args),
    }));
    permits.evaluate.mockResolvedValue({ allowed: true });
    actions = createActionExecutorFixture();
    groupMembership.listUserRooms.mockResolvedValue([]);
    roomService.getEnterpriseGroupChatList.mockResolvedValue({ data: [] });
    roomService.syncRoom.mockResolvedValue({ errcode: 0 });
    memoryService.saveInvitedGroup.mockResolvedValue(undefined);
    opsEventsRecorder.recordEvent.mockResolvedValue(true);
    opsNotifier.sendGroupFullAlert.mockResolvedValue(true);
    opsNotifier.sendInviteRejectedAlert.mockResolvedValue(true);

    const moduleRef = await Test.createTestingModule({
      providers: [
        GroupInviteService,
        {
          provide: ActionPermitService,
          useValue: permits,
        },
        { provide: ActionExecutorService, useValue: actions },
        ActionRecoveryRegistry,
        { provide: BusinessTenantResolver, useValue: tenants },
        { provide: GroupResolverService, useValue: groupResolver },
        { provide: GroupMembershipService, useValue: groupMembership },
        { provide: GroupInvitationChannel, useValue: roomService },
        { provide: MemoryService, useValue: memoryService },
        { provide: OpsEventsRecorderService, useValue: opsEventsRecorder },
        { provide: OpsNotifierService, useValue: opsNotifier },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string, fallback?: string) => {
              if (key === 'GROUP_MEMBER_LIMIT') return String(memberLimit);
              if (key === 'STRIDE_ENTERPRISE_TOKEN') return 'enterprise-token';
              return fallback;
            },
          },
        },
      ],
    }).compile();
    service = moduleRef.get(GroupInviteService);
    registry = moduleRef.get(ActionRecoveryRegistry);
    service.onModuleInit();
  });

  it('invites the candidate to the lowest-count available group', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imRoomId: 'room-2', groupName: '上海餐饮群2', memberCount: 80 }),
      makeGroup({ imRoomId: 'room-1', groupName: '上海餐饮群1', memberCount: 20 }),
    ]);
    roomService.addMemberEnterprise.mockResolvedValue({ errcode: 0 });

    const result = await service.invite(input);

    expect(result).toMatchObject({
      success: true,
      groupName: '上海餐饮群1',
      inviteDelivery: 'direct_add',
      selectionReason: 'lowest_member_count',
    });
    expect(roomService.addMemberEnterprise).toHaveBeenCalledWith(
      expect.objectContaining({ roomWxid: 'room-1', contactWxid: 'user-1' }),
    );
  });

  it('keeps proactive invitation independent of the inbound action store and cutover', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup()]);
    actions.execute.mockRejectedValue(new Error('inbound runtime unavailable'));
    roomService.addMemberEnterprise.mockResolvedValue({ errcode: 0 });
    const result = await service.invite({ ...input, action: 'proactive' });
    expect(result).toMatchObject({ success: true, inviteDelivery: 'direct_add' });
    expect(actions.execute).not.toHaveBeenCalled();
    expect(memoryService.saveInvitedGroup).toHaveBeenCalledTimes(1);
    expect(permits.evaluate).toHaveBeenCalledWith(expect.objectContaining({ action: 'proactive' }));
  });

  it('有房间 ID 且未满员才向企微发邀群请求', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imRoomId: '', memberCount: 0 }),
      makeGroup({ imRoomId: 'full', groupName: '上海已满群', memberCount: memberLimit }),
    ]);
    const result = await service.invite(input);
    expect(result).toMatchObject({
      success: false,
      reason: 'group_full',
      citySnapshot: {
        totalGroups: 2,
        byIndustry: [{ industry: '餐饮', groupCount: 2, availableCount: 0 }],
      },
    });
    expect(opsNotifier.sendGroupFullAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        groups: [{ name: '上海已满群', memberCount: memberLimit }],
      }),
    );
    expect(roomService.addMemberEnterprise).not.toHaveBeenCalled();
  });

  it('只有缺房间 ID 的群时，报告无可用群', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup({ imRoomId: '' })]);
    expect(await service.invite(input)).toMatchObject({
      success: false,
      reason: 'no_group_available',
      citySnapshot: { byIndustry: [{ industry: '餐饮', groupCount: 1, availableCount: 0 }] },
    });
    expect(roomService.addMemberEnterprise).not.toHaveBeenCalled();
    expect(opsNotifier.sendGroupFullAlert).not.toHaveBeenCalled();
  });

  it('部分目录缺失时仍能邀进已找到的群，成功回执不宣称全城库存', async () => {
    groupResolver.readGroupDirectory.mockResolvedValue({
      groups: [makeGroup()],
      error: new Error('第二个小组未读到'),
    });
    roomService.addMemberEnterprise.mockResolvedValue({ errcode: 0 });
    const result = await service.invite(input);
    expect(result).toMatchObject({ success: true, groupName: '上海餐饮兼职群' });
    expect(result.citySnapshot).toBeUndefined();
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(1);
  });

  it.each([
    { groups: [] },
    { groups: [makeGroup({ city: '苏州' })] },
    { groups: [makeGroup({ memberCount: memberLimit })] },
  ])('目录不完整时，未找到可用群不能断言无群或全城满员（%j）', async ({ groups }) => {
    groupResolver.readGroupDirectory.mockResolvedValue({
      groups,
      error: new Error('没有完整目录'),
    });
    const result = await service.invite(input);
    expect(result).toMatchObject({ success: false, reason: 'api_failed' });
    expect(roomService.addMemberEnterprise).not.toHaveBeenCalled();
    expect(opsNotifier.sendGroupFullAlert).not.toHaveBeenCalled();
  });

  it('does not try another group after an unknown proactive invitation', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup(), makeGroup({ imRoomId: 'room-2' })]);
    roomService.addMemberEnterprise.mockRejectedValue(new Error('timeout'));
    expect(await service.invite({ ...input, action: 'proactive' })).toMatchObject({
      success: false,
      reason: 'result_unknown',
    });
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(1);
    expect(actions.execute).not.toHaveBeenCalled();
    expect(memoryService.saveInvitedGroup).not.toHaveBeenCalled();
  });

  it('refuses proactive invitations when the proactive permission closes', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup()]);
    permits.evaluate.mockResolvedValue({ allowed: false });
    expect(await service.invite({ ...input, action: 'proactive' })).toMatchObject({
      success: false,
    });
    expect(roomService.addMemberEnterprise).not.toHaveBeenCalled();
    expect(actions.execute).not.toHaveBeenCalled();
  });

  it('treats errcode -10 as full and sends the group-full alert', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ memberCount: 199 }),
      makeGroup({ imRoomId: '', memberCount: 0 }),
      makeGroup({ imRoomId: 'retail', industry: '零售', memberCount: 1 }),
    ]);
    roomService.addMemberEnterprise.mockResolvedValue({ errcode: -10, errmsg: '群人数达到上限' });

    const result = await service.invite(input);

    expect(result).toMatchObject({
      success: false,
      reason: 'group_full',
      groupName: '上海餐饮兼职群',
      citySnapshot: {
        totalGroups: 3,
        byIndustry: [
          { industry: '餐饮', groupCount: 2, availableCount: 0 },
          { industry: '零售', groupCount: 1, availableCount: 1 },
        ],
      },
    });
    expect(opsNotifier.sendGroupFullAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        city: '上海',
        groups: [{ name: '上海餐饮兼职群', memberCount: memberLimit }],
      }),
    );
  });

  it('treats errcode -9 as already in group and backfills memory', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup()]);
    roomService.addMemberEnterprise.mockResolvedValue({
      errcode: -9,
      errmsg: 'user already in room',
    });

    const result = await service.invite(input);

    expect(result).toMatchObject({
      success: true,
      alreadyInGroup: true,
      groupName: '上海餐饮兼职群',
    });
    expect(memoryService.saveInvitedGroup).toHaveBeenCalled();
  });

  it('retains the refused room when the next one sends an invitation card, outside the model result', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ groupName: '群 A', memberCount: 20 }),
      makeGroup({ groupName: '群 B', imRoomId: 'room-2', memberCount: 60 }),
    ]);
    roomService.addMemberEnterprise
      .mockResolvedValueOnce({ errcode: 400400, errmsg: 'room not found' })
      .mockResolvedValueOnce({ errcode: -12 });
    const observed: ToolExecutionObservation = { toolName: 'invite_to_group', status: 'unknown' };
    const result = await observeToolExecution('one', observed, () => service.invite(input));
    expect(observed.decisions).toEqual([
      { label: '群 A', detail: '企微未找到群（400400），改试下一候选群' },
    ]);
    expect(result).toMatchObject({
      success: true,
      groupName: '群 B',
      inviteDelivery: 'invite_card',
      inviteCardPendingConsent: true,
    });
    expect(result).not.toHaveProperty('decisions');
  });

  it('treats errcode -12 as one delivered invite card instead of retrying other groups', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imRoomId: 'room-1' }),
      makeGroup({ imRoomId: 'room-2', groupName: '上海餐饮群2' }),
    ]);
    roomService.addMemberEnterprise.mockResolvedValue({
      errcode: -12,
      errmsg: '已发送入群邀请给候选人',
    });

    const result = await service.invite(input);

    expect(result).toMatchObject({
      success: true,
      inviteDelivery: 'invite_card',
      inviteCardPendingConsent: true,
    });
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(1);
  });

  it('adds the chat bot to an owner-bot group and retries the candidate invite', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imBotId: 'owner-bot-im', botUserId: 'owner-bot-user' }),
    ]);
    roomService.addMemberEnterprise
      .mockResolvedValueOnce({ code: 400400, message: 'room not found' })
      .mockResolvedValueOnce({ errcode: 0 })
      .mockResolvedValueOnce({ errcode: 0 });

    const result = await service.invite(input);

    expect(result.success).toBe(true);
    expect(roomService.addMemberEnterprise).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        imBotId: 'owner-bot-im',
        botUserId: 'owner-bot-user',
        contactWxid: 'chat-bot-im',
      }),
    );
    expect(roomService.syncRoom).toHaveBeenCalledWith('enterprise-token', 'chat-bot-im');
  });

  it('returns no-group when no candidate group exists in the requested city', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup({ city: '北京' })]);

    const result = await service.invite(input);

    expect(result).toEqual({ success: false, reason: 'no_group_in_city' });
    expect(roomService.addMemberEnterprise).not.toHaveBeenCalled();
  });

  it('persists invitedGroups and records group.invited with the turn-scoped key', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup()]);
    roomService.addMemberEnterprise.mockResolvedValue({ errcode: 0 });

    await service.invite(input);

    expect(memoryService.saveInvitedGroup).toHaveBeenCalledWith(
      'corp-1',
      'user-1',
      'session-1',
      expect.objectContaining({ groupName: '上海餐饮兼职群', city: '上海' }),
    );
    expect(opsEventsRecorder.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'group.invited',
        idempotencyKey: 'session-1:group:上海餐饮兼职群:turn-1',
      }),
    );
  });
  it('external success plus local memory failure remains succeeded with pending sync', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup()]);
    roomService.addMemberEnterprise.mockResolvedValue({ errcode: 0 });
    memoryService.saveInvitedGroup.mockRejectedValue(new Error('Redis unavailable'));
    expect(await service.invite(input)).toMatchObject({
      success: true,
      actionStatus: 'succeeded',
      localSync: 'pending',
    });
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(1);
  });

  it('repairs an accepted invitation in the original organization without another invitation', async () => {
    const inputOccurredAt = new Date().toISOString();
    groupResolver.resolveGroups.mockResolvedValue([makeGroup()]);
    roomService.addMemberEnterprise.mockResolvedValue({ errcode: 0 });
    memoryService.saveInvitedGroup.mockRejectedValueOnce(new Error('Redis unavailable'));
    await service.invite({ ...input, logicalTurnId: input.turnKey, inputOccurredAt });
    const [intent] = actions.execute.mock.calls[0];
    const record = { intent, result: { accepted: true, code: 0 } } as ActionRecord;
    const sync = registry.get(intent.kind)!.sync!;
    const lease = { assertOwned: jest.fn().mockResolvedValue(undefined) };
    memoryService.saveInvitedGroup.mockClear();
    const owners: Array<ReturnType<typeof businessTenant>> = [];
    memoryService.saveInvitedGroup.mockImplementation(async () => owners.push(businessTenant()));

    tenants.resolve.mockResolvedValueOnce([null]);
    await expect(sync(record, lease)).rejects.toThrow('邀请发生时的组织待核实');
    expect(memoryService.saveInvitedGroup).not.toHaveBeenCalled();
    tenants.resolve.mockResolvedValueOnce(['original-organization']);
    await runForTenant('other-organization', () => sync(record, lease));

    expect(tenants.resolve).toHaveBeenCalledWith([
      { botId: input.botImId, at: Date.parse(inputOccurredAt) },
    ]);
    expect(owners).toEqual(['original-organization']);
    expect(lease.assertOwned).toHaveBeenCalledTimes(1);
    expect(memoryService.saveInvitedGroup).toHaveBeenCalledWith(
      input.corpId,
      input.userId,
      input.sessionId,
      expect.objectContaining({ invitedAt: inputOccurredAt }),
      { requireExisting: true },
    );
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(1);
  });

  it.each([{ errcode: 500 }, {}])(
    'unknown response %p never tries another group',
    async (response) => {
      groupResolver.resolveGroups.mockResolvedValue([
        makeGroup(),
        makeGroup({ imRoomId: 'room-2' }),
      ]);
      roomService.addMemberEnterprise.mockResolvedValue(response);
      expect(await service.invite(input)).toMatchObject({
        reason: 'result_unknown',
        actionStatus: 'unknown',
      });
      expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(1);
      expect(memoryService.saveInvitedGroup).not.toHaveBeenCalled();
      expect(opsEventsRecorder.recordEvent).not.toHaveBeenCalled();
    },
  );

  it('transport timeout never invokes the compatibility or next-group path', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imBotId: 'owner-bot', botUserId: 'owner-user' }),
      makeGroup({ imRoomId: 'room-2' }),
    ]);
    roomService.addMemberEnterprise.mockRejectedValue(new Error('timeout'));
    expect(await service.invite(input)).toMatchObject({
      reason: 'result_unknown',
      actionStatus: 'unknown',
    });
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(1);
  });

  it('unknown compatibility bot-add stops before candidate retry', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imBotId: 'owner-bot', botUserId: 'owner-user' }),
    ]);
    roomService.addMemberEnterprise
      .mockReset()
      .mockResolvedValueOnce({ code: 400400 })
      .mockRejectedValueOnce(new Error('timeout'));
    expect(await service.invite(input)).toMatchObject({
      reason: 'result_unknown',
      actionStatus: 'unknown',
    });
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(2);
    expect(roomService.syncRoom).not.toHaveBeenCalledWith('enterprise-token', 'chat-bot-im');
  });

  it('unknown compatibility candidate result stops further attempts', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imBotId: 'owner-bot', botUserId: 'owner-user' }),
    ]);
    roomService.addMemberEnterprise
      .mockReset()
      .mockResolvedValueOnce({ code: 400400 })
      .mockResolvedValueOnce({ errcode: 0 })
      .mockRejectedValueOnce(new Error('timeout'));
    expect(await service.invite(input)).toMatchObject({
      reason: 'result_unknown',
      actionStatus: 'unknown',
    });
    expect(roomService.addMemberEnterprise).toHaveBeenCalledTimes(3);
  });

  it('observed membership does not count as a newly executed invitation', async () => {
    groupResolver.resolveGroups.mockResolvedValue([makeGroup({ memberCount: memberLimit })]);
    groupMembership.listUserRooms.mockResolvedValue(['room-1']);
    expect(await service.invite(input)).toMatchObject({ success: true, alreadyInGroup: true });
    expect(roomService.addMemberEnterprise).not.toHaveBeenCalled();
    expect(opsEventsRecorder.recordEvent).not.toHaveBeenCalled();
  });
  it('checks the actual executing owner bot before compatibility mutation', async () => {
    groupResolver.resolveGroups.mockResolvedValue([
      makeGroup({ imBotId: 'owner-bot-im', botUserId: 'owner-bot-user' }),
    ]);
    roomService.addMemberEnterprise
      .mockResolvedValueOnce({ code: 400400, message: 'room not found' })
      .mockResolvedValue({ errcode: 0 });
    await service.invite(input);
    const ownerCall = actions.execute.mock.calls.find(
      ([intent]) => intent.accountId === 'owner-bot-im',
    );
    expect(ownerCall).toBeDefined();
    permits.evaluate.mockResolvedValue({ allowed: false });
    expect(await ownerCall![1].authorize!()).toBe(false);
    expect(permits.evaluate).toHaveBeenLastCalledWith(
      expect.objectContaining({ botImId: 'owner-bot-im' }),
    );
  });
});
