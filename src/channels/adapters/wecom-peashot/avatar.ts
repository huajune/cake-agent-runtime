import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';

export interface Avatar {
  algorithm: 'gradient-v1';
  bits: string;
  rgb: [number, number, number];
  contrast: number;
}

// gradient-v1 只使用头像中央的 75%，避开圆角和边框。与另一端用同一组参考图校验。
export function avatarFeatures(
  image: Image,
  region: { x: number; y: number; width: number; height: number },
): Avatar {
  const { x, y, width, height } = region;
  const canvas = createCanvas(72, 72);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, 72, 72);
  ctx.drawImage(image, x + width / 8, y + height / 8, width * 0.75, height * 0.75, 0, 0, 72, 72);
  const { data } = ctx.getImageData(0, 0, 72, 72);
  const luminance = new Float64Array(81);
  let red = 0,
    green = 0,
    blue = 0;
  for (let j = 0; j < 72; j++)
    for (let i = 0; i < 72; i++) {
      const pixel = (j * 72 + i) * 4;
      const r = data[pixel],
        g = data[pixel + 1],
        b = data[pixel + 2];
      red += r;
      green += g;
      blue += b;
      const cell = Math.floor(j / 8) * 9 + Math.floor(i / 8);
      luminance[cell] = luminance[cell] + (r * 0.299 + g * 0.587 + b * 0.114) / 64;
    }
  const mean = luminance.reduce((a, b) => a + b, 0) / 81;
  const contrast = Math.round(
    Math.sqrt(luminance.reduce((sum, n) => sum + (n - mean) ** 2, 0) / 81),
  );
  let bits = '';
  for (let j = 0; j < 8; j++)
    for (let i = 0; i < 8; i++) {
      const k = j * 9 + i;
      bits += luminance[k] - luminance[k + 1] > 4 ? '1' : '0';
      bits += luminance[k] - luminance[k + 9] > 4 ? '1' : '0';
    }
  const avg = (n: number) => Math.round(n / (72 * 72));
  return {
    algorithm: 'gradient-v1',
    rgb: [avg(red), avg(green), avg(blue)],
    bits: BigInt('0b' + bits)
      .toString(16)
      .padStart(32, '0'),
    contrast,
  };
}

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

// 仅接受受信资料读取器提供的 PNG / JPEG 字节，不把外部 URL 交给图像解码器。
function size(bytes: Buffer): [number, number] | undefined {
  if (bytes.length < 24 || bytes.length > MAX_AVATAR_BYTES) return;
  if (
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }
  if (bytes.readUInt16BE(0) !== 0xffd8) return;
  for (let pos = 2; pos + 8 < bytes.length; ) {
    if (bytes[pos] !== 0xff) return;
    const marker = bytes[pos + 1];
    const length = bytes.readUInt16BE(pos + 2);
    if (length < 2 || marker === 0xda || marker === 0xd9) return;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8)
      return [bytes.readUInt16BE(pos + 7), bytes.readUInt16BE(pos + 5)];
    pos += 2 + length;
  }
}
export async function customerAvatar(bytes: Buffer): Promise<Avatar> {
  const dims = Buffer.isBuffer(bytes) && size(bytes);
  if (!dims || dims[0] < 24 || dims[0] > 2048 || Math.abs(dims[0] - dims[1]) > 2)
    throw new Error('avatar_unavailable');
  const image = await loadImage(bytes);
  if (image.width !== dims[0] || image.height !== dims[1]) throw new Error('avatar_unavailable');
  const avatar = avatarFeatures(image, { x: 0, y: 0, width: image.width, height: image.height });
  if (avatar.contrast < 10) throw new Error('avatar_unavailable');
  return avatar;
}
