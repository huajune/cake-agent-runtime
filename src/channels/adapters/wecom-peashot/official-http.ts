import { z } from 'zod';

export const tokenSchema = z.object({
  errcode: z.literal(0),
  access_token: z.string().min(1),
  expires_in: z.int().positive(),
});
export const employees = z.object({ errcode: z.literal(0), ids: z.array(z.string()) });

// 同时限制响应头与实际解压后的字节数，不信任重定向、Content-Length 或服务端错误说明。
export async function read(
  request: typeof fetch,
  url: URL,
  maxBytes: number,
  payload?: object,
): Promise<Buffer> {
  const response = await request(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    ...(payload && {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  });
  const reader = response.body?.getReader();
  if (!reader) throw new Error('wecom_empty_body');
  try {
    if (
      response.status !== 200 ||
      response.redirected ||
      Number(response.headers.get('content-length')) > maxBytes
    )
      throw new Error('wecom_response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) throw new Error('wecom_response_size');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

export async function readApi(
  request: typeof fetch,
  path: string,
  params: Record<string, string>,
  payload?: object,
): Promise<unknown> {
  const url = new URL('https://qyapi.weixin.qq.com/cgi-bin/' + path);
  url.search = new URLSearchParams(params).toString();
  const bytes = await read(request, url, 4 * 1024 * 1024, payload);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
