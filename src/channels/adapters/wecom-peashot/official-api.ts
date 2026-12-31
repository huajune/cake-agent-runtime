import { z } from 'zod';
import { MAX_AVATAR_BYTES } from './avatar';
import {
  contactQuerySchema,
  customerSchema,
  type ContactEvidenceReader,
  type ContactQuery,
} from './desktop-contact';
import { employees, read, readApi, tokenSchema } from './official-http';

const pageSchema = customerSchema.extend({
  errcode: z.literal(0),
  next_cursor: z.string().max(2048).optional(),
});
const notExternalContact = z.object({
  errcode: z.literal(84061),
  external_contact: z.never().optional(),
  // 企微在 84061 响应中也会显式返回空跟进人数组。
  follow_user: z.tuple([]).optional(),
  next_cursor: z.never().optional(),
});
export const NOT_EXTERNAL_CONTACT = Symbol('wecom_not_external_contact');
// exteranalopenid 是企微 check_single_agree 的线协议拼写。
const consent = z.object({
  errcode: z.literal(0),
  agreeinfo: z
    .array(
      z
        .object({
          userid: z.string(),
          exteranalopenid: z.string(),
          agree_status: z.enum(['Agree', 'Disagree']),
          // 官方对尚未同意的联系人可能返回 Disagree 和 0，不能因此丢弃同批已同意的记录。
          status_change_time: z.int().nonnegative(),
        })
        .refine((item) => item.agree_status === 'Disagree' || item.status_change_time > 0),
    )
    .max(100),
});
const avatarHosts = new Set(['p.qlogo.cn', 'wx.qlogo.cn', 'thirdwx.qlogo.cn', 'wework.qpic.cn']);

function avatarEndpoint(original: string): URL {
  const url = new URL(original);
  if (
    !avatarHosts.has(url.hostname) ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    url.pathname === '/' ||
    original.length > 4096
  )
    throw new Error('avatar_origin');
  // 文档中的历史头像地址可能为 HTTP。仅向同一白名单主机发 HTTPS 请求。
  url.protocol = 'https:';
  return url;
}

type Secret = 'customerSecret' | 'archiveSecret';
type Credentials = Record<Secret, string>;
type Customer = Awaited<ReturnType<ContactEvidenceReader['customer']>>;

export const apiIntervals = {
  permit: 75,
  consent: 35,
  profile: 30,
  token: 30,
  avatar: 0,
} as const;
export type ApiStage = keyof typeof apiIntervals;
export type ApiControl = {
  before: (stage: ApiStage) => Promise<void>;
};
export class OfficialApi {
  constructor(
    private readonly target: Pick<ContactQuery, 'corpId' | 'connectionId'> & Partial<ContactQuery>,
    private readonly credentials: Credentials,
    private readonly request: typeof fetch,
    private readonly tokens = new Map<Secret, { value: string; until: number }>(),
    private readonly control?: ApiControl,
  ) {}

  private async api(
    path: string,
    params: Record<string, string>,
    payload?: object,
  ): Promise<unknown> {
    return readApi(this.request, path, params, payload);
  }

  private async token(kind: Secret): Promise<string> {
    const cached = this.tokens.get(kind);
    if (cached && cached.until > Date.now()) return cached.value;
    await this.control?.before('token');
    const { access_token, expires_in } = tokenSchema.parse(
      await this.api('gettoken', {
        corpid: this.target.corpId,
        corpsecret: this.credentials[kind],
      }),
    );
    this.tokens.set(kind, { value: access_token, until: Date.now() + (expires_in - 60) * 1000 });
    return access_token;
  }

  async profile(): Promise<
    | { detail: z.infer<typeof customerSchema>; avatarUrl: string }
    | { detail: typeof NOT_EXTERNAL_CONTACT }
  > {
    try {
      const access_token = await this.token('customerSecret');
      const { employeeUserId, externalUserId } = this.target;
      const seen = new Set<string>();
      let cursor = '';
      let customer: z.infer<typeof customerSchema>['external_contact'] | undefined;
      let matchedUser: z.infer<typeof customerSchema>['follow_user'][number] | undefined;
      let matches = 0;
      do {
        if (seen.has(cursor) || seen.size >= 10) throw new Error('customer_cursor');
        seen.add(cursor);
        await this.control?.before('profile');
        const result = await this.api('externalcontact/get', {
          access_token,
          external_userid: externalUserId,
          ...(cursor && { cursor }),
        });
        // 只认详情首页的明确错误码。翻页中途丢失关系时无法核实本次资料的一致性。
        if (!cursor && notExternalContact.safeParse(result).success)
          return { detail: NOT_EXTERNAL_CONTACT };
        const page = pageSchema.parse(result);
        const info = page.external_contact;
        if (
          info.external_userid !== externalUserId ||
          (customer &&
            (info.name !== customer.name ||
              info.avatar !== customer.avatar ||
              info.type !== customer.type))
        )
          throw new Error('customer_mismatch');
        customer = info;
        const hits = page.follow_user.filter((user) => user.userid === employeeUserId);
        matches += hits.length;
        if (hits[0]) matchedUser = hits[0];
        cursor = page.next_cursor ?? '';
      } while (cursor);
      if (matches !== 1 || !matchedUser) throw new Error('customer_invisible');
      avatarEndpoint(customer.avatar);
      return {
        detail: {
          external_contact: customer,
          follow_user: [
            {
              userid: employeeUserId,
              ...(matchedUser.remark !== undefined ? { remark: matchedUser.remark } : {}),
            },
          ],
        },
        avatarUrl: customer.avatar,
      };
    } catch {
      this.tokens.delete('customerSecret');
      throw new Error('wecom_customer_unverified');
    }
  }

  async customer(): Promise<Customer> {
    const profile = await this.profile();
    if (!('avatarUrl' in profile)) throw new Error('wecom_customer_unverified');
    try {
      await this.control?.before('avatar');
      const avatarBytes = await read(
        this.request,
        avatarEndpoint(profile.avatarUrl),
        MAX_AVATAR_BYTES,
      );
      return { ...profile, avatarBytes };
    } catch {
      throw new Error('wecom_customer_unverified');
    }
  }

  async employees(): Promise<Set<string>> {
    const access_token = await this.token('archiveSecret');
    await this.control?.before('permit');
    const users = employees.parse(
      await this.api('msgaudit/get_permit_user_list', { access_token }, {}),
    );
    return new Set(users.ids);
  }

  // 每个请求至多 100 对。按完整双方身份匹配响应，不依赖返回顺序或把缺项解释为拒绝。
  async archiveGrants(
    queries: ContactQuery[],
    staff?: ReadonlySet<string>,
  ): Promise<Map<string, number | null>> {
    try {
      if (
        !queries.length ||
        queries.length > 100 ||
        queries.some(
          (q) => q.corpId !== this.target.corpId || q.connectionId !== this.target.connectionId,
        )
      )
        throw new Error();
      const access_token = await this.token('archiveSecret');
      const enabled = staff ?? (await this.employees());
      const info = queries.map((q) => {
        if (!enabled.has(q.employeeUserId) || enabled.has(q.externalUserId)) throw new Error();
        return { userid: q.employeeUserId, exteranalopenid: q.externalUserId };
      });
      await this.control?.before('consent');
      const { agreeinfo } = consent.parse(
        await this.api('msgaudit/check_single_agree', { access_token }, { info }),
      );
      if (agreeinfo.length !== info.length) throw new Error();
      const result = new Map<string, number | null>();
      for (const item of agreeinfo) {
        const target = queries.find(
          (q) => q.employeeUserId === item.userid && q.externalUserId === item.exteranalopenid,
        );
        if (!target || result.has(target.chatId)) throw new Error();
        result.set(
          target.chatId,
          item.agree_status === 'Agree' ? item.status_change_time * 1000 : null,
        );
      }
      return result;
    } catch {
      this.tokens.delete('archiveSecret');
      throw new Error('wecom_archive_permission_unverified');
    }
  }

  async archiveConsentTime(): Promise<number> {
    const query = contactQuerySchema.parse(this.target);
    const since = (await this.archiveGrants([query])).get(query.chatId);
    if (!since) throw new Error('wecom_archive_permission_unverified');
    return since;
  }
}
