import { StrideAddressService } from '@channels/adapters/wecom-stride/stride-addresses.service';
import { fetchWithTimeout } from '@infra/utils/fetch-timeout.util';
import { StrideSenders } from '@biz/hosting-config/services/stride-senders.service';
import { runForTenant } from '@infra/supabase/business-tenant';
jest.mock('@infra/utils/fetch-timeout.util', () => ({ fetchWithTimeout: jest.fn() }));
const sender = {
  imBotId: 'B',
  platformId: 'platform-B',
  employeeUserId: 'hr',
  groupId: 'G',
  tenantId: 'T',
  corpId: 'ww_test',
  revision: 3,
};
const lookup = jest.mocked(fetchWithTimeout);
const response = (data: object) => new Response(JSON.stringify({ errcode: 0, ...data }));
function service() {
  const verifyOwnership = jest.fn().mockResolvedValue(true);
  const history = { chatId: 'wc_002', imContactId: 'wx_002' };
  const select = {
    select: () => select,
    eq: () => select,
    order: () => select,
    limit: () => select,
    abortSignal: () => select,
    maybeSingle: jest.fn().mockResolvedValue({ data: null }),
  };
  const rpc = jest.fn(() => ({ abortSignal: async () => ({ data: history }) }));
  const db = { rpc, from: () => select };
  const addresses = new StrideAddressService(
    { buildApiUrl: (path: string) => 'https://fixture.invalid' + path } as never,
    { getOrThrow: () => 'unused' } as never,
    { getSupabaseClient: () => db } as never,
    { verifyOwnership } as never,
  );
  const target = (api: 'enterprise' | 'group' = 'enterprise') =>
    addresses.target(sender, history.chatId, 'wx_002', 'WM002', api);
  return { verifyOwnership, history, target, select, rpc };
}
beforeEach(() => lookup.mockReset());
it('只有 PeaShot 历史时正反查企业级客户，另查小组会话', async () => {
  const { target, rpc } = service();
  lookup
    .mockResolvedValueOnce(response({ wxid: 'SU666' }))
    .mockResolvedValueOnce(response({ externalUserId: 'WM002' }))
    .mockResolvedValueOnce(response({ chatId: 'SC888' }));
  expect(await target()).toEqual({ imBotId: 'platform-B', imContactId: 'SU666' });
  expect(await target('group')).toEqual({ imBotId: 'platform-B', chatId: 'SC888' });
  expect(rpc).toHaveBeenCalledWith('wecom_conversation', {
    p_tenant: 'T',
    p_bot: 'B',
    p_external: 'WM002',
    p_chat: 'wc_002',
    p_contact: 'wx_002',
    p_is_stride: true,
  });
  const urls = lookup.mock.calls.map(([input]) => new URL(String(input)));
  expect(urls.map((u) => u.pathname)).toEqual([
    '/customer/externalUserId_to_wxid',
    '/customer/wxid_to_externalUserId',
    '/getChatId',
  ]);
  expect(urls[0].searchParams.get('imBotId')).toBe('platform-B');
  expect(urls[2].searchParams.get('botUserId')).toBe('hr');
});
it('地址查不到、反查不一致、业务身份或发件归属不符均拒绝', async () => {
  const { target, verifyOwnership, history } = service();
  lookup
    .mockResolvedValueOnce(response({}))
    .mockResolvedValueOnce(response({ wxid: 'SU666' }))
    .mockResolvedValueOnce(response({ externalUserId: 'another' }));
  expect(await target()).toBeUndefined();
  expect(await target()).toBeUndefined();
  verifyOwnership.mockResolvedValueOnce(false);
  expect(await target('group')).toBeUndefined();
  history.imContactId = 'conflict';
  expect(await target()).toBeUndefined();
  expect(lookup).toHaveBeenCalledTimes(3);
});
it('同一经理下只取有效号，跨租户、平台别名冲突或旧版本不能发送', async () => {
  const data = [
    sender,
    { ...sender, imBotId: 'A', platformId: 'A' },
    { ...sender, imBotId: 'C', platformId: 'C' },
    { ...sender, imBotId: 'wrong', platformId: 'platform-B' },
  ];
  const service = new StrideSenders(
    {
      getSupabaseClient: () => ({ rpc: () => ({ abortSignal: async () => ({ data }) }) }),
    } as never,
    {} as never,
  );
  const current = await service.current(['A', 'platform-B', 'C']);
  expect(['A', 'platform-B', 'C'].filter((id) => service.match(current, id))).toEqual(['A', 'C']);
  expect(service.match(current, 'B', { ...sender, revision: 2 })).toBeUndefined();
  expect(runForTenant('other', () => service.match(current, 'A'))).toBeUndefined();
});
