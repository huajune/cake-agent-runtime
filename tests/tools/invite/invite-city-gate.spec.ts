import {
  buildCityGateInput,
  collectCityGateContextInputs,
  evaluateInviteCityGate,
} from '@tools/invite/invite-city-gate';
import type { InviteCityGateInput } from '@tools/invite/invite-city-gate';
import { inferCitiesFromGeoSignals } from '@resolution/geo/city-adjudicator';
import { createToolContext } from '../../helpers/tool-context.fixture';

function evaluateGate(input: Omit<InviteCityGateInput, 'geoSignalCities'>) {
  const userTexts = input.userTexts.filter((text): text is string => typeof text === 'string');
  return evaluateInviteCityGate({
    ...input,
    geoSignalCities: inferCitiesFromGeoSignals(userTexts),
  });
}

describe('evaluateInviteCityGate', () => {
  it('rejects city_unverified when the requested city normalizes to null (P2-1 NPE guard)', () => {
    // normalizeCityName 对空/纯后缀输入返回 null；不判空会 NPE 并被外层 catch
    // 误分类成 INVITE_API_FAILED。
    for (const requestedCity of ['', '  ', '市']) {
      expect(
        evaluateGate({ requestedCity, sessionCity: '上海', userTexts: ['我在上海'] }).decision,
      ).toBe('reject');
    }
    expect(evaluateGate({ requestedCity: '', sessionCity: null, userTexts: [] })).toEqual({
      decision: 'reject',
      reason: 'city_unverified',
    });
  });

  it('本人报名门店能提供城市出处，同行人的门店不能', () => {
    const ctx = createToolContext();
    ctx.ledger.recordConfirmedBooking({ jobId: 100, storeCity: '杭州', ownedByCandidate: true });
    ctx.ledger.recordConfirmedBooking({ jobId: 200, storeCity: '上海', ownedByCandidate: false });
    const inputs = collectCityGateContextInputs(ctx);
    expect(inputs.bookingStoreCities).toEqual(['杭州']);
    expect(
      evaluateGate({ ...inputs, requestedCity: '杭州', sessionCity: null, userTexts: [] }),
    ).toEqual({ decision: 'allow', matchedBy: 'booking_store' });
    expect(
      evaluateGate({ ...inputs, requestedCity: '上海', sessionCity: null, userTexts: [] }).decision,
    ).toBe('reject');
    expect(ctx.ledger.geo.cityAttestation).toBeUndefined();
  });

  it('面后工单的岗位和门店标签不构成邀群城市', () => {
    const ctx = createToolContext({
      archive: {
        recentPostInterviewEntries: [{ workOrderId: 701, jobId: 71, projectName: '佛山门店' }],
      },
    });
    expect(
      evaluateInviteCityGate(buildCityGateInput(ctx, { requestedCity: '佛山', sessionCity: null })),
    ).toEqual({
      decision: 'reject',
      reason: 'city_unverified',
    });
  });

  it('allows when requested city matches session fact (normalized)', () => {
    const verdict = evaluateGate({
      requestedCity: '上海市',
      sessionCity: '上海',
      userTexts: [],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'session_fact' });
  });

  it('allows when candidate mentioned the city in user text', () => {
    const verdict = evaluateGate({
      requestedCity: '杭州',
      sessionCity: null,
      userTexts: ['你好', '我现在在杭州西湖区找兼职'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'user_text' });
  });

  it('城市字样只出现在村名/路名里不算提到该城市（周度 case：佛山南海「上海村」）', () => {
    expect(
      evaluateGate({ requestedCity: '上海', sessionCity: null, userTexts: ['南海桂城上海村'] }),
    ).toEqual({ decision: 'reject', reason: 'city_unverified' });
    expect(
      evaluateGate({ requestedCity: '上海', sessionCity: null, userTexts: ['我在上海路附近'] }),
    ).toEqual({ decision: 'reject', reason: 'city_unverified' });
    // 同一句里另有独立提及时照常放行
    expect(
      evaluateGate({
        requestedCity: '上海',
        sessionCity: null,
        userTexts: ['不是上海村，我人在上海'],
      }),
    ).toEqual({ decision: 'allow', matchedBy: 'user_text' });
  });

  it('user text mention wins over conflicting session fact (candidate moved city this turn)', () => {
    const verdict = evaluateGate({
      requestedCity: '杭州',
      sessionCity: '上海',
      userTexts: ['我下周搬到杭州了，帮我看看杭州的岗位'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'user_text' });
  });

  it('rejects with city_conflict and expectedCity when session fact disagrees', () => {
    const verdict = evaluateGate({
      requestedCity: '杭州',
      sessionCity: '上海市',
      userTexts: ['我想找兼职'],
    });
    expect(verdict).toEqual({
      decision: 'reject',
      reason: 'city_conflict',
      expectedCity: '上海',
    });
  });

  it('rejects with city_unverified when no source supports the city (badcase recvk28F1xrsKj)', () => {
    const verdict = evaluateGate({
      requestedCity: '杭州',
      sessionCity: null,
      userTexts: ['你好', '[图片消息] 一张门店照片'],
    });
    expect(verdict).toEqual({ decision: 'reject', reason: 'city_unverified' });
  });

  it('allows via district inference when candidate reported an unambiguous district (badcase 6a5d8f92: 顺义区马坡镇)', () => {
    const verdict = evaluateGate({
      requestedCity: '北京',
      sessionCity: null,
      userTexts: ['咱们还招人吗', '我在北辰墅院', '顺义区马坡镇'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('allows 深圳 via district inference for 宝安区 (badcase 6k74okcw: 宝安区桥头新区仍被反问城市)', () => {
    const verdict = evaluateGate({
      requestedCity: '深圳',
      sessionCity: null,
      userTexts: ['我在宝安区桥头新区', '桥头地铁站A出口附近'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('allows 广州 via district inference for 黄埔区 (badcase bubv5rh9: 黄埔区被当上海黄浦区)', () => {
    const verdict = evaluateGate({
      requestedCity: '广州',
      sessionCity: null,
      userTexts: ['黄埔区'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('does not infer 广州 from Shanghai 黄浦 (different character, stays unverified)', () => {
    const verdict = evaluateGate({
      requestedCity: '广州',
      sessionCity: null,
      userTexts: ['我在黄浦区'],
    });
    expect(verdict).toEqual({ decision: 'reject', reason: 'city_unverified' });
  });

  it('allows via district inference for town-level mention inside location-share render text (badcase 6a5d96de: 房山定位)', () => {
    const verdict = evaluateGate({
      requestedCity: '北京',
      sessionCity: null,
      userTexts: ['[位置分享] 房山区大董村（房山区大窦路支路） [经纬度:39.717,116.059]'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('allows via district inference for 浦东/川沙 → 上海 (badcase 沫慕晏)', () => {
    const verdict = evaluateGate({
      requestedCity: '上海市',
      sessionCity: null,
      userTexts: ['浦东', '川沙', '日结的'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('district inference wins over conflicting session fact (district reported this session is current location)', () => {
    const verdict = evaluateGate({
      requestedCity: '北京',
      sessionCity: '上海',
      userTexts: ['我现在搬到顺义了'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('allows via district inference for 青岛崂山 (badcase recvqhLOPwv0m9: 崂山区松岭路)', () => {
    const verdict = evaluateGate({
      requestedCity: '青岛',
      sessionCity: null,
      userTexts: ['招收兼职吗？', '崂山区松岭路', '在北宅'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('市南/市北 only count with the 区 suffix (substring safety)', () => {
    expect(
      evaluateGate({
        requestedCity: '青岛',
        sessionCity: null,
        userTexts: ['我在超市南边等你'],
      }),
    ).toEqual({ decision: 'reject', reason: 'city_unverified' });
    expect(
      evaluateGate({
        requestedCity: '青岛',
        sessionCity: null,
        userTexts: ['我住市北区'],
      }),
    ).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('accepts business-biased district names (朝阳/通州) after unifying on @resolution/geo whitelist', () => {
    // 2026-07-28 裁定翻转：原私表按"全国无重名"拒收朝阳（长春）/通州（南通），
    // 但提取层对同一句话本就按业务偏置写 city=北京 高置信事实，gate 下一轮凭
    // session_fact 放行——原"更严"仅同轮内生效，属幻觉严格性。统一对齐提取层口径。
    const verdict = evaluateGate({
      requestedCity: '北京',
      sessionCity: null,
      userTexts: ['我在朝阳这边', '通州也行'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('allows via district inference for 黄埔→广州 / 宝安→深圳 (unified geo whitelist)', () => {
    expect(
      evaluateGate({
        requestedCity: '广州',
        sessionCity: null,
        userTexts: ['我在黄埔区这边找工作'],
      }),
    ).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
    expect(
      evaluateGate({
        requestedCity: '深圳',
        sessionCity: null,
        userTexts: ['宝安这边有吗'],
      }),
    ).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('allows via landmark inference (陆家嘴→上海, high-confidence place alias via geo scan)', () => {
    const verdict = evaluateGate({
      requestedCity: '上海',
      sessionCity: null,
      userTexts: ['我在陆家嘴上班，想找附近兼职'],
    });
    expect(verdict).toEqual({ decision: 'allow', matchedBy: 'district_inference' });
  });

  it('district inference for a different city is not evidence for the requested city', () => {
    const verdict = evaluateGate({
      requestedCity: '杭州',
      sessionCity: null,
      userTexts: ['我之前在浦东做过'],
    });
    expect(verdict).toEqual({ decision: 'reject', reason: 'city_unverified' });
  });

  it('does not run substring matching for single-character city input', () => {
    const verdict = evaluateGate({
      requestedCity: '沪',
      sessionCity: null,
      userTexts: ['我在沪上找活'],
    });
    expect(verdict).toEqual({ decision: 'reject', reason: 'city_unverified' });
  });

  describe('turn_geocode 档（同轮 geocode 确权，v10.31.0 残留同轮空档修复）', () => {
    it('allows when this turn geocode uniquely resolved the requested city (badcase 6a680c63: 高明万悦天地→佛山)', () => {
      const verdict = evaluateGate({
        requestedCity: '佛山市',
        sessionCity: null,
        userTexts: ['高明万悦天地这边有招人吗'],
        attestedCity: '佛山市',
      });
      expect(verdict).toEqual({ decision: 'allow', matchedBy: 'turn_geocode' });
    });

    it('normalizes 市 suffix between requested and resolved city (badcase 6a66d0f8: 莘庄→上海)', () => {
      // 原 badcase 文本"莘庄附近…"在统一 geo 白名单后会先被 district_inference
      // 命中（莘庄是高置信地标）；此处改用不撞白名单的文本，保持本用例
      // 专测 turn_geocode 档的"市"后缀归一化路径。
      const verdict = evaluateGate({
        requestedCity: '上海市',
        sessionCity: null,
        userTexts: ['这附近有日结工作吗？'],
        attestedCity: '上海',
      });
      expect(verdict).toEqual({ decision: 'allow', matchedBy: 'turn_geocode' });
    });

    it('turn geocode wins over conflicting session fact (fresh location clue this turn)', () => {
      const verdict = evaluateGate({
        requestedCity: '佛山',
        sessionCity: '上海',
        userTexts: ['高明万悦天地这边有招人吗'],
        attestedCity: '佛山市',
      });
      expect(verdict).toEqual({ decision: 'allow', matchedBy: 'turn_geocode' });
    });

    it('a resolved city different from the requested one is not evidence', () => {
      const verdict = evaluateGate({
        requestedCity: '广州',
        sessionCity: null,
        userTexts: ['高明万悦天地这边有招人吗'],
        attestedCity: '佛山市',
      });
      expect(verdict).toEqual({ decision: 'reject', reason: 'city_unverified' });
    });

    it.each([null, undefined, ''])('缺少本轮确权城市 %s 时拒绝', (attestedCity) => {
      const verdict = evaluateGate({
        requestedCity: '杭州',
        sessionCity: null,
        userTexts: [],
        attestedCity,
      });
      expect(verdict).toEqual({ decision: 'reject', reason: 'city_unverified' });
    });
  });
  describe('⑥–⑧ 已在群 / 在途预约门店 / 问答确认三档出处（2026-10-19，BadCase 复核 [17]）', () => {
    it('候选人已在该城市兼职群 → allow realtime_group，且优先于 session 冲突判定', () => {
      expect(
        evaluateGate({
          requestedCity: '佛山',
          sessionCity: null,
          userTexts: ['王府井附近有兼职吗'],
          realtimeGroupCities: ['佛山'],
        }),
      ).toEqual({ decision: 'allow', matchedBy: 'realtime_group' });
      // [17] 第二轮：pref.city 已被污染为北京，模型再传佛山不应再被 city_conflict 丢弃。
      expect(
        evaluateGate({
          requestedCity: '佛山市',
          sessionCity: '北京',
          userTexts: [],
          realtimeGroupCities: ['佛山'],
        }),
      ).toEqual({ decision: 'allow', matchedBy: 'realtime_group' });
    });

    it('在途预约门店在该城市 → allow booking_store', () => {
      expect(
        evaluateGate({
          requestedCity: '佛山',
          sessionCity: null,
          userTexts: [],
          bookingStoreCities: ['佛山市'],
        }),
      ).toEqual({ decision: 'allow', matchedBy: 'booking_store' });
    });

    it('招募经理问「你是在 X 对吧」且候选人下一条肯定 → allow confirmed_question', () => {
      const dialogueMessages = [
        { role: 'user', content: '王府井附近有兼职吗' },
        { role: 'assistant', content: '好的～你是在佛山这边对吧？' },
        { role: 'user', content: '对的' },
      ];
      expect(
        evaluateGate({
          requestedCity: '佛山',
          sessionCity: null,
          userTexts: ['王府井附近有兼职吗', '对的'],
          dialogueMessages,
        }),
      ).toEqual({ decision: 'allow', matchedBy: 'confirmed_question' });
    });

    it.each([
      [{ role: 'user', content: '我现在在北京' }],
      [
        { role: 'assistant', content: '你现在在北京对吧？' },
        { role: 'user', content: '对的' },
      ],
      [
        { role: 'assistant', content: '你是在上海对吧？' },
        { role: 'user', content: '不是' },
      ],
    ])('旧城市确认不能覆盖后来的城市证据：%j', (...laterTurns) => {
      expect(
        evaluateGate({
          requestedCity: '上海',
          sessionCity: '北京',
          userTexts: [],
          dialogueMessages: [
            { role: 'assistant', content: '你是在上海对吧？' },
            { role: 'user', content: '对的' },
            ...laterTurns,
          ],
        }),
      ).toEqual({ decision: 'reject', reason: 'city_conflict', expectedCity: '北京' });
    });

    it('最近再次确认的城市可以覆盖旧 session 城市和旧否定', () => {
      expect(
        evaluateGate({
          requestedCity: '上海',
          sessionCity: '北京',
          userTexts: [],
          dialogueMessages: [
            { role: 'assistant', content: '你是在上海对吧？' },
            { role: 'user', content: '不是' },
            { role: 'assistant', content: '你是在上海对吧？' },
            { role: 'user', content: '对的' },
          ],
        }),
      ).toEqual({ decision: 'allow', matchedBy: 'confirmed_question' });
    });
    it.each([
      [['是的', '帮我看下岗位'], 'allow'],
      [['是的', '不对，等我确认'], 'reject'],
      [['没问题？'], 'reject'],
      [['我先看看', '对'], 'reject'],
      [['是的，帮我看下岗位'], 'reject'],
    ] as const)('城市确认严格核验第一条答复，随后若有保留则拒绝 %j', (answers, decision) => {
      const result = evaluateGate({
        requestedCity: '佛山',
        sessionCity: null,
        userTexts: [],
        dialogueMessages: [
          { role: 'assistant', content: '你是在佛山这边对吧？' },
          ...answers.map((content) => ({ role: 'user', content })),
        ],
      });
      expect(result.decision).toBe(decision);
    });

    it('问答确认档只认求证句 + 相邻肯定短答：否定/答非所问/非求证句都不放行', () => {
      const base = { requestedCity: '佛山', sessionCity: null, userTexts: [] as string[] };
      // 否定应答
      expect(
        evaluateGate({
          ...base,
          dialogueMessages: [
            { role: 'assistant', content: '你是在佛山对吧？' },
            { role: 'user', content: '不是，我在广州' },
          ],
        }),
      ).toEqual({ decision: 'reject', reason: 'city_unverified' });
      // 答非所问（长句不是肯定短答）
      expect(
        evaluateGate({
          ...base,
          dialogueMessages: [
            { role: 'assistant', content: '你是在佛山对吧？' },
            { role: 'user', content: '有没有晚班的' },
          ],
        }),
      ).toEqual({ decision: 'reject', reason: 'city_unverified' });
      // 含城市但不是求证句（经理只是陈述），候选人回「好的」不算确认城市
      expect(
        evaluateGate({
          ...base,
          dialogueMessages: [
            { role: 'assistant', content: '佛山这边岗位挺多的，我帮你看看。' },
            { role: 'user', content: '好的' },
          ],
        }),
      ).toEqual({ decision: 'reject', reason: 'city_unverified' });
      // 同一条消息里别句的「？」不能借给含城市的陈述句
      expect(
        evaluateGate({
          ...base,
          dialogueMessages: [
            { role: 'assistant', content: '佛山这边岗位挺多的。你想找什么岗位？' },
            { role: 'user', content: '好的' },
          ],
        }),
      ).toEqual({ decision: 'reject', reason: 'city_unverified' });
    });

    it('三档都没有时维持原判（city_unverified / city_conflict）', () => {
      expect(
        evaluateGate({
          requestedCity: '佛山',
          sessionCity: null,
          userTexts: ['王府井附近有兼职吗'],
          realtimeGroupCities: ['广州'],
          bookingStoreCities: [],
          dialogueMessages: [{ role: 'user', content: '王府井附近有兼职吗' }],
        }),
      ).toEqual({ decision: 'reject', reason: 'city_unverified' });
      expect(
        evaluateGate({
          requestedCity: '佛山',
          sessionCity: '北京',
          userTexts: [],
          realtimeGroupCities: ['广州'],
        }),
      ).toEqual({ decision: 'reject', reason: 'city_conflict', expectedCity: '北京' });
    });

    it.each(['你想找佛山的岗位对吧？', '你在佛山工作过对吧？', '佛山的店招满了对吧？'])(
      '对其他含城市问题的肯定应答不构成当前位置确认：%s',
      (question) => {
        expect(
          evaluateGate({
            requestedCity: '佛山',
            sessionCity: null,
            userTexts: ['对的'],
            dialogueMessages: [
              { role: 'assistant', content: question },
              { role: 'user', content: '对的' },
            ],
          }),
        ).toEqual({ decision: 'reject', reason: 'city_unverified' });
      },
    );
  });

  describe('collectCityGateContextInputs', () => {
    it.each([true, false, undefined])(
      '预约归属为 %s 时，只有本人或隐式归属的工单能证明城市',
      (ownedByCandidate) => {
        const ctx = createToolContext({
          archive: {
            bookingWorkOrders: [
              {
                workOrderId: 1,
                jobId: 2,
                source: 'active_booking',
                storeCity: '佛山市',
                ownedByCandidate,
              },
            ],
          },
        });

        expect(
          evaluateGate({
            requestedCity: '佛山',
            sessionCity: null,
            userTexts: [],
            ...collectCityGateContextInputs(ctx),
          }),
        ).toEqual(
          ownedByCandidate === false
            ? { decision: 'reject', reason: 'city_unverified' }
            : { decision: 'allow', matchedBy: 'booking_store' },
        );
      },
    );

    it('从工具上下文汇集群城市、在途预约门店城市与对话消息；缺省为空', () => {
      const messages = [{ role: 'user', content: '你好' }];
      const ctx = createToolContext({
        archive: {
          realtimeGroupCities: ['佛山', '全国', '  '],
          bookingWorkOrders: [
            { workOrderId: 1, jobId: 2, source: 'active_booking', storeCity: '佛山市' },
            { workOrderId: 3, jobId: 4, source: 'out_of_band', storeCity: null },
            { workOrderId: 5, jobId: 6, source: 'active_booking' },
          ],
        },
        turnInput: { messages },
      });
      const options = { requestedCity: '佛山', sessionCity: null };
      expect(buildCityGateInput(ctx, options)).toMatchObject({
        userTexts: ['你好'],
        realtimeGroupCities: ['佛山'],
        bookingStoreCities: ['佛山市'],
        dialogueMessages: messages,
      });
      expect(buildCityGateInput(createToolContext(), options)).toMatchObject({
        userTexts: [],
        realtimeGroupCities: [],
        bookingStoreCities: [],
        dialogueMessages: [],
      });
    });

    it('优先按证据分域读取手打原话和问答，同条图片描述与引用不进原话', () => {
      const ctx = createToolContext({
        turnInput: {
          messages: [{ role: 'user', content: '我在北京' }],
          corpusBlocks: [
            { id: 'rule', domain: 'teaching', role: 'user', content: '我在北京' },
            { id: 'result', domain: 'tool_result', role: 'user', content: '我在北京' },
            { id: 'question', domain: 'evidence', role: 'assistant', content: '你是在南京对吧？' },
            {
              id: 'reply',
              domain: 'evidence',
              role: 'user',
              content: [
                { type: 'text', text: '[引用 经理：北京]' },
                { type: 'text', text: '[图片消息] 上海招聘海报，地址在北京' },
                { type: 'text', text: '我在苏州' },
              ],
            },
          ],
        },
      });
      const input = buildCityGateInput(ctx, { requestedCity: '北京', sessionCity: null });
      expect(input.userTexts).toEqual(['我在苏州']);
      expect(input.dialogueMessages).toHaveLength(2);
      expect(evaluateInviteCityGate(input).decision).toBe('reject');
      expect(evaluateInviteCityGate({ ...input, requestedCity: '苏州' })).toEqual({
        decision: 'allow',
        matchedBy: 'user_text',
      });
      ctx.turnInput.corpusBlocks = [];
      expect(
        buildCityGateInput(ctx, { requestedCity: '北京', sessionCity: null }).userTexts,
      ).toEqual([]);
    });
  });
});
