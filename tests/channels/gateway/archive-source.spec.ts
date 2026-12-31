import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ArchiveSource } from '@channels/adapters/wecom-peashot/archive-source';

import { OfficialApi, NOT_EXTERNAL_CONTACT } from '@channels/adapters/wecom-peashot/official-api';
import { FinanceClient } from '@channels/adapters/wecom-peashot/finance-client';

it('常驻 IPC逐主体传递游标。凭据变更、错误主体、非法输出和文件权限均可检出', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wecom-archive-'));
  const source = new ArchiveSource({
    get: (k: string) => (k === 'WECOM_ARCHIVE_ENABLED' ? 'true' : root),
  } as never);
  const owners = new Map<FinanceClient, string>();
  const closed = jest.spyOn(FinanceClient.prototype, 'close');
  const pull = jest.spyOn(FinanceClient.prototype, 'page').mockImplementation(async function (
    this: FinanceClient,
    config,
    seq,
  ) {
    const { corpId, archiveSecret } = config;
    if (
      archiveSecret !== 'demo-' + corpId ||
      (owners.has(this) && owners.get(this) !== corpId) ||
      BigInt(seq) === 18446744073709551615n
    )
      throw new Error('finance_failed');
    owners.set(this, corpId);
    const rows =
      seq === '0' ? [] : [{ seq: String(BigInt(seq) + 1n), msgid: corpId, action: 'send' }];
    return { rows };
  });
  try {
    const binary = join(root, 'library');
    await writeFile(binary, 'fixture', { mode: 0o600 });
    await writeFile(join(root, 'example'), 'fixture', { mode: 0o600 });
    const config = (id: string) => ({
      name: 'sample',
      corpId: id,
      archiveConnectionId: 'conn' + id,
      credentialRef: id,
      revision: 1,
    });
    const write = (corpId: string, archiveSecret = 'demo-' + corpId) =>
      writeFile(
        join(root, corpId + '.json'),
        JSON.stringify({
          corpId,
          archiveSecret,
          customerSecret: 'demo',
          financeLibrary: binary,
          privateKeys: { 1: join(root, 'example') },
        }),
        { mode: 0o600 },
      );
    await write('one');
    await write('two');
    await expect(source.page(config('one'), '0')).resolves.toMatchObject({
      rows: [],
      excludedEmployees: [],
      revision: expect.any(String),
    });
    await expect(source.page(config('two'), '9007199254740999')).resolves.toMatchObject({
      rows: [{ seq: '9007199254741000', msgid: 'two' }],
    });
    await expect(source.page({ ...config('one'), credentialRef: 'two' }, '0')).rejects.toThrow(
      'credentials_invalid',
    );
    const issued: string[] = [];
    const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      const token = url.searchParams.get('access_token');
      if (url.pathname.endsWith('/gettoken')) {
        const id = url.searchParams.get('corpid');
        issued.push(id);
        return Response.json({
          errcode: 0,
          access_token: id + '-' + issued.length,
          expires_in: 7200,
        });
      }
      if (url.pathname.endsWith('/get_permit_user_list')) {
        if (token === 'one-3') return Response.json({ errcode: 45009 });
        return Response.json({ errcode: 0, ids: ['hr01'] });
      }
      if (url.pathname.endsWith('/check_single_agree')) {
        return Response.json({
          errcode: 0,
          agreeinfo: [
            {
              userid: 'hr01',
              exteranalopenid: 'client',
              agree_status: 'Agree',
              status_change_time: 1,
            },
          ],
        });
      }
      throw new Error('unhandled_fixture_request');
    });
    const read = async (corpId: string) => {
      const c = config(corpId);
      const owner = await source.api(c, {
        corpId,
        connectionId: c.archiveConnectionId,
        employeeUserId: 'hr01',
        externalUserId: 'client',
        imBotId: 'b',
        deviceId: 'fixture',
        imContactId: 'id',
        chatId: 'chat',
        tenantId: 'tenant',
      });
      return owner.archiveConsentTime();
    };
    try {
      await expect(read('one')).resolves.toBe(1000);
      await expect(read('two')).resolves.toBe(1000);
      await Promise.all([read('one'), read('two')]);
      expect(issued).toEqual(['one', 'two']);
      await write('one', 'rotation');
      await expect(read('one')).rejects.toThrow('permission_unverified');
      await expect(read('two')).resolves.toBe(1000);
      await expect(read('one')).resolves.toBe(1000);
      expect(issued).toEqual(['one', 'two', 'one', 'one']);
    } finally {
      mock.mockRestore();
    }
    const corp = config('two');
    const { revision } = await source.page(corp, '0');
    const query = {
      corpId: corp.corpId,
      connectionId: corp.archiveConnectionId,
      employeeUserId: 'hr01',
      externalUserId: 'client',
      imBotId: 'b',
      deviceId: 'fixture',
      imContactId: 'id',
      chatId: 'chat',
      tenantId: 'tenant',
    };
    const detail = {
      external_contact: {
        type: 1 as const,
        external_userid: query.externalUserId,
        name: 'fixture',
        avatar: 'https://p.qlogo.cn/test',
      },
      follow_user: [{ userid: query.employeeUserId }],
    };
    const profiles = jest
      .spyOn(OfficialApi.prototype, 'profile')
      .mockResolvedValue({ detail, avatarUrl: detail.external_contact.avatar });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const readProfile = (expected = revision) =>
      source.archiveProfile(corp, query, expected, { before: async () => {} });
    try {
      profiles
        .mockResolvedValueOnce({ detail: NOT_EXTERNAL_CONTACT })
        .mockRejectedValueOnce(new Error('profile_failed'));
      expect(await readProfile()).toBe(NOT_EXTERNAL_CONTACT);
      await expect(readProfile()).rejects.toThrow('profile_failed');
      await readProfile();
      clock.mockReturnValue(30999);
      await readProfile();
      expect(profiles).toHaveBeenCalledTimes(3);
      clock.mockReturnValue(31000);
      await readProfile();
      expect(profiles).toHaveBeenCalledTimes(4);
      corp.revision++;
      await readProfile();
      expect(profiles).toHaveBeenCalledTimes(5);
      await writeFile(join(root, 'example'), 'credential-update');
      await expect(readProfile()).rejects.toThrow('archive_credentials_changed');
      const rotated = await source.page(corp, '0');
      await readProfile(rotated.revision);
      expect(profiles).toHaveBeenCalledTimes(6);
    } finally {
      profiles.mockRestore();
      clock.mockRestore();
    }
    await write('one', 'revoked');
    await expect(source.page(config('one'), '0')).rejects.toThrow('finance_failed');
    await expect(source.page(config('two'), '0')).resolves.toMatchObject({
      rows: [],
      excludedEmployees: [],
      revision: expect.any(String),
    });
    await expect(source.page(config('two'), '18446744073709551615')).rejects.toThrow();
    const count = closed.mock.calls.length;
    await writeFile(join(root, 'example'), 'replacement');
    await source.page(config('two'), '0');
    expect(closed).toHaveBeenCalledTimes(count + 1);
    await source.retain([config('one')]);
    expect(closed).toHaveBeenCalledTimes(count + 2);
    await chmod(join(root, 'example'), 0o644);
    await expect(source.verifyConfiguration(config('two'))).rejects.toThrow('credentials_invalid');
    await chmod(join(root, 'example'), 0o600);
    await chmod(join(root, 'two.json'), 0o644);
    await expect(source.page(config('two'), '0')).rejects.toThrow('credentials_invalid');
  } finally {
    await source.onModuleDestroy();
    pull.mockRestore();
    closed.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('OfficialApi.profile 保留匹配员工的客户备注名且不串用其他跟进人备注', async () => {
  const api = new OfficialApi(
    {
      corpId: 'corp1',
      connectionId: 'conn1',
      employeeUserId: 'hr01',
      externalUserId: 'ext01',
      imBotId: 'b1',
      deviceId: 'd1',
      imContactId: 'c1',
      chatId: 'chat1',
      tenantId: 't1',
    },
    { archiveSecret: 's1', customerSecret: 's2' },
    (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/gettoken'))
        return Response.json({ errcode: 0, access_token: 'tok', expires_in: 7200 });
      if (url.pathname.endsWith('/externalcontact/get'))
        return Response.json({
          errcode: 0,
          external_contact: {
            external_userid: 'ext01',
            name: '原始昵称',
            type: 1,
            avatar: 'https://p.qlogo.cn/avatar',
          },
          follow_user: [
            { userid: 'hr02', remark: '别人备注' },
            { userid: 'hr01', remark: '员工备注A' },
          ],
        });
      throw new Error('unexpected_url');
    }) as typeof fetch,
  );
  const res = await api.profile();
  expect(res.detail).toEqual({
    external_contact: {
      external_userid: 'ext01',
      name: '原始昵称',
      type: 1,
      avatar: 'https://p.qlogo.cn/avatar',
    },
    follow_user: [{ userid: 'hr01', remark: '员工备注A' }],
  });
});
