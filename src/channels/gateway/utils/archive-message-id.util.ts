import { createHash } from 'node:crypto';

export function archiveMessageId(corpId: string, msgid: string): string {
  return (
    'wa_' +
    createHash('sha256')
      .update(JSON.stringify([corpId, msgid]))
      .digest('hex')
  );
}
