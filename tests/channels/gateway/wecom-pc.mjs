// 使用真实配置组件、axios 和 Cake HTTP 路由。替换本机登录会话，页面不能访问外网。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createServer } from '../../../web/node_modules/vite/dist/node/index.js';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const base = process.argv[2];
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const root = resolve('web');
const vite = await createServer({
  root,
  configFile: false,
  envFile: false,
  css: {
    preprocessorOptions: {
      scss: {
        api: 'modern',
        additionalData: '@use "' + resolve(root, 'src/assets/styles/_variables.scss') + '" as *;',
      },
    },
  },
  cacheDir: resolve(process.env.TEST_WECOM_TLS_DIR, 'vite-cache'),
  logLevel: 'error',
  esbuild: { jsx: 'automatic' },
  resolve: { alias: { '@': resolve(root, 'src') } },
  server: { host: '127.0.0.1', port: 0, hmr: false, proxy: { '/config/wecom': base } },
  plugins: [
    {
      name: 'isolated-session',
      enforce: 'pre',
      resolveId(id) {
        if (id.endsWith('/hooks/useDashboardAccess')) return '\0admin-session';
        if (id === './dashboard-session') return '\0isolated-actor';
        if (id === '/fixture.jsx') return resolve(root, 'fixture.jsx');
      },
      load(id) {
        if (id === '\0admin-session')
          return 'export const useDashboardAccess=()=>({isAdministrator:location.search!=="?denied",userId:"admin"})';
        if (id === '\0isolated-actor')
          return 'export async function dashboardHeaders(){return {Authorization:"Bearer admin"}}';
        if (id === resolve(root, 'fixture.jsx'))
          return "import {createRoot} from 'react-dom/client';import Accounts from '@/view/accounts/list/index.tsx';import {QueryClient,QueryClientProvider} from '@tanstack/react-query';createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient()}><Accounts/></QueryClientProvider>);";
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url?.split('?')[0] !== '/fixture') return next();
          res.setHeader('content-type', 'text/html;charset=utf-8');
          res.end(
            '<!doctype html><meta charset=utf-8><div id=root></div><script type=module src="/fixture.jsx"></script>',
          );
        });
      },
    },
  ],
});
await vite.listen();
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => process.stderr.write(error.message.slice(0, 150) + '\n'));
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  page.setDefaultTimeout(8500);
  await accountsPC(page, origin);
  process.stdout.write('PC 1440x900 + 1920x1080 PASS\n');
} finally {
  await browser.close();
  await vite.close();
}

// 账号管理使用真实页面与请求序列化。本例替身仅返回虚构成员，写事务另由完整 GoTrue 夹具验证。
async function accountsPC(page, origin) {
  const tenant = { id: 'demo', name: '总部', accountCount: 51, hasMembers: true };
  const group = {
    id: 'g',
    tenantId: 'demo',
    name: '招聘一组',
    bots: ['A', 'C'].map((id) => ({ id, name: '企微 ' + id })),
    ownerId: 'm1',
    ownerName: '李四',
  };
  const groups = [
    group,
    { ...group, id: 'empty', name: '空组', bots: [], ownerId: null, ownerName: null },
  ];
  const details = ['A', 'B', 'C'].map((id, i) => ({
    imBotId: id,
    name: '企微 ' + id,
    corpName: '示例企业',
    employeeUserId: 'demo_0' + i,
    channel: i === 1 ? 'wecom-peashot' : 'wecom-stride',
    hostingEnabled: i !== 1,
    ...(i !== 1 && { strideStatus: i === 0 ? 2 : 1 }),
  }));
  const pea = { peaShotBotId: 'B', peaShotCorpId: 'ww_demo', peaShotEmployeeId: 'demo_01' };
  const accounts = [
    { name: 'cakeAdmin', loginName: 'cakeadmin', userId: 'admin' },
    { name: '李四', hostingGroupId: 'g', wecomDetails: details, ...pea },
    { name: '王五', ...pea, wecomDetails: [details[1]] },
    { name: '赵六', hostingGroupId: 'empty', wecomDetails: [] },
    { name: '孙七' },
    { name: '已停用户', disabled: true },
    {
      name: '张三',
      tenantRole: 'tenant_admin',
      hostingGroupId: 'g',
      wecomDetails: [details[0], details[2]],
    },
  ].map((a, i) => ({
    organization: tenant.id,
    tenant,
    tenantRole: i ? 'group_leader' : null,
    phone: '1380000000' + i,
    userId: 'u' + i,
    memberId: 'm' + i,
    ...a,
  }));
  const calls = [];
  const directory = { tenants: [tenant], groups, checkedAt: '2026-12-01T00:00:00Z' };
  await page.route(origin + '/dashboard/**', async (route) => {
    const req = route.request(),
      { pathname, searchParams } = new URL(req.url());
    if (req.method() !== 'GET') calls.push({ pathname, body: req.postDataJSON() });
    const data = pathname.includes('hosting-bindings')
      ? directory
      : pathname.endsWith('organizations')
        ? { tenants: [tenant], total: 1 }
        : {
            accounts:
              searchParams.get('page') === '2' ? [{ ...accounts[4], name: '末页' }] : accounts,
            total: 51,
          };
    await route.fulfill({ json: { success: true, data } });
  });
  const dialog = page.getByRole('dialog');
  const field = (name) => dialog.locator('[name="' + name + '"]');
  const button = (name, root = page) => root.getByRole('button', { name, exact: true });
  const member = (name) =>
    page
      .getByRole('row')
      .filter({ has: page.getByRole('cell', { name, exact: true }) })
      .first();
  const remind = '保存后由本人授权连接，连接成功后自动托管。清空两个 ID 可解除个人绑定。';
  const submit = async (name) => {
    await button(name, dialog).click();
    await dialog.waitFor({ state: 'hidden' });
    return calls.at(-1);
  };
  for (const [width, height] of [
    [1440, 900],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(origin + '/fixture?accounts');
    await member('李四').waitFor();
    assert.equal(await button('企微渠道').count(), 0);
    assert.deepEqual(await page.locator('thead th').allTextContents(), [
      '姓名',
      '登录账号',
      '已绑定渠道',
      '角色',
      '状态',
      '企微明细',
      '操作',
    ]);
    assert.equal(await button('停用', member('cakeAdmin')).count(), 0);
    assert.equal(await button('托管绑定', member('张三')).count(), 0);
    assert.equal(await button('查看 ▾', member('孙七')).count(), 0);
    assert.match(await member('李四').innerText(), /Stride\s*PeaShot/);
    for (const [name, n] of [
      ['李四', 3],
      ['王五', 1],
      ['张三', 2],
      ['赵六', 0],
    ]) {
      const row = member(name);
      await button('查看 ▾', row).click();
      const next = row.locator('xpath=following-sibling::tr[1]');
      assert.equal(await next.locator('td[colspan="7"]').count(), 1);
      assert.equal(await next.locator('button').count(), 0);
      if (!n) assert.match(await next.innerText(), /空组暂无企微号/);
      else {
        assert.deepEqual(await next.locator('thead th').allTextContents(), [
          '企微账号',
          '所属企业',
          '企微 ID',
          '托管方式',
          '连接状态',
          '托管状态',
        ]);
        assert.equal(await next.locator('tbody tr').count(), n);
        if (n === 3)
          assert.match(
            await next.innerText(),
            /企微 A.*Stride.*已登录.*托管中.*企微 B.*PeaShot.*未建联.*已暂停.*企微 C.*Stride.*未登录/s,
          );
      }
      await button('收起 ▴', row).click();
    }
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    await page.getByRole('button', { name: /总部/ }).click();
    assert.equal(await page.getByRole('table').count(), 0);
    await page.getByRole('button', { name: /总部/ }).click();
    await button('下一页').click();
    await member('末页').waitFor();
    await button('上一页').click();
    await page.getByRole('link', { name: /SOP/ }).waitFor();
    await button('同步 Stride').click();
    await page.getByText('Stride 目录已同步').waitFor();
    for (const [op, name] of [
      ['登记组织'],
      ['重置密码', '李四'],
      ['停用', '李四'],
      ['恢复账号', '已停用户'],
      ['删除账号', '已停用户'],
    ]) {
      await button(op, name ? member(name) : page).click();
      await button('取消', dialog).click();
    }
    for (const flags of [0, 1, 2, 3]) {
      await button('开通账号').click();
      await dialog.getByText(remind).waitFor();
      await field('name').fill('样例');
      await field('phone').fill('13800000000');
      await field('organization').selectOption('demo');
      await field('tenantRole').selectOption('tenant_admin');
      assert.equal(await field('corpId').count(), 0);
      await field('tenantRole').selectOption('group_leader');
      await field('password').fill('short');
      assert.equal(await field('password').evaluate((el) => el.checkValidity()), false);
      await field('password').fill('fixture-only');
      if (flags & 1) {
        await field('groupId').selectOption('g');
        await dialog.getByText('企微 A、企微 C').waitFor();
        await dialog.getByRole('checkbox').check();
      }
      if (flags & 2) {
        await field('corpId').fill('ww_demo');
        await field('employeeUserId').fill('demo_01');
      }
      assert.equal(await button('新增企微主体', dialog).count(), 0);
      assert.equal(await field('corpId').evaluate((el) => el.tagName), 'INPUT');
      assert.equal(await field('corpId').evaluate((el) => el.list), null);
      const { body } = await submit('开通账号');
      assert.equal(!!body.hostingBinding, !!(flags & 1));
      assert.equal(!!body.peaShotBinding, !!(flags & 2));
    }
    const edit = async () => {
      await button('托管绑定', member('李四')).click();
      await dialog.getByText(remind).waitFor();
      assert.equal(await field('corpId').inputValue(), 'ww_demo');
    };
    await edit();
    const freshId = 'ww_inline_' + width;
    const before = calls.length;
    await field('corpId').fill(freshId);
    await field('employeeUserId').fill('fixture_user');
    assert.equal(await field('groupId').inputValue(), 'g');
    assert.equal(calls.length, before);
    assert.equal(await button('新增企微主体', dialog).count(), 0);
    const saved = await submit('确认绑定');
    assert.deepEqual(saved.body, {
      organization: 'demo',
      corpId: freshId,
      employeeUserId: 'fixture_user',
      previousBotId: 'B',
    });
    await edit();
    await field('corpId').fill('');
    await button('确认绑定', dialog).click();
    await dialog.getByRole('alert').waitFor();
    await button('取消', dialog).click();
    await edit();
    await field('employeeUserId').fill('demo_05');
    const personal = await submit('确认绑定');
    assert.ok(personal.pathname.endsWith('/peashot'));
    assert.equal(personal.body.groupId, undefined);
    await edit();
    await field('groupId').selectOption('');
    const single = await submit('确认绑定');
    assert.equal(single.body.groupId, null);
    assert.equal(single.body.peaShotBinding, undefined);
    await edit();
    await field('groupId').selectOption('empty');
    await dialog.getByRole('checkbox').check();
    await field('employeeUserId').fill('demo_06');
    const dual = await submit('确认绑定');
    assert.equal(dual.body.groupId, 'empty');
    assert.equal(dual.body.peaShotBinding.previousBotId, 'B');
    await page.reload();
    await edit();
    assert.equal(await field('employeeUserId').inputValue(), 'demo_01');
    await button('取消', dialog).click();
  }
  await page.goto(origin + '/fixture?denied');
  await page.locator('h1').waitFor();
  assert.equal(await button('开通账号').count(), 0);
  assert.equal(await button('企微渠道').count(), 0);
}
