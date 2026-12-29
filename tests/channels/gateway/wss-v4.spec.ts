import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { desktopDeviceFrame } from '@channels/adapters/wecom-peashot/desktop-connection';

it('v4 只接收端侧方向的正式帧，拒绝混版、旧挑战、未核验和缺失身份', () => {
  const { device, server, reject } = JSON.parse(
    readFileSync(join(__dirname, 'wss-v4.json'), 'utf8'),
  );
  for (const frame of device) expect(desktopDeviceFrame.safeParse(frame).success).toBe(true);
  for (const frame of [...server, ...reject])
    expect(desktopDeviceFrame.safeParse(frame).success).toBe(false);
});
