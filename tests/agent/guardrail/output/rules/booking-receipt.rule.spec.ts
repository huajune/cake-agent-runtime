import { detectBookingReceiptMismatch } from '@agent/guardrail/output/rules/booking-receipt.rule';

/**
 * 形态 E（2026-08-06 badcase 0091mnfr）：工单已按某个具体日期建单，回复却没把这个
 * 日期告诉候选人。原案候选人选「周三下午2点」，工单落 2026-08-06（周四），回复只有
 * 「资料齐了，这就帮你提交预约」——含"预约"二字躲过形态 B（完全未播报），booking
 * 又成功所以形态 C（失败路径）不适用，候选人次日赶到门店下车才发现约错了天。
 */
describe('detectBookingReceiptMismatch — 形态 E：已建单但未告知日期', () => {
  const successBooking = (confirmed?: string) => [
    {
      toolName: 'duliday_interview_booking',
      status: 'ok',
      result: {
        success: true,
        ...(confirmed ? { _confirmedInterviewTimeHuman: confirmed } : {}),
      },
    } as never,
  ];

  it('已建单却只说"这就帮你提交预约"、未给日期 → REVISE', () => {
    const found = detectBookingReceiptMismatch(
      '资料齐了，这就帮你提交预约',
      successBooking('8月6日（周四）14:00'),
    );
    expect(found?.ruleId).toBe('booking_receipt_mismatch');
    expect(found?.action).toBe('repair');
    expect(found?.label).toContain('8月6日（周四）14:00');
    expect(found?.feedbackToGenerator).toContain('8月6日（周四）14:00');
  });

  it('回复给了月日即放行', () => {
    expect(
      detectBookingReceiptMismatch(
        '已经帮你约好啦，面试时间是 8月6日 下午两点，记得保持电话畅通',
        successBooking('8月6日（周四）14:00'),
      ),
    ).toBeNull();
  });

  it('回复只给了星期也放行（星期同样能让候选人核对）', () => {
    expect(
      detectBookingReceiptMismatch(
        '已经帮你约好啦，是周四下午两点，记得保持电话畅通',
        successBooking('8月6日（周四）14:00'),
      ),
    ).toBeNull();
  });

  it('“8月6号”写法同样放行', () => {
    expect(
      detectBookingReceiptMismatch(
        '已经帮你约上了，8月6号下午2点',
        successBooking('8月6日（周四）14:00'),
      ),
    ).toBeNull();
  });

  it('等通知岗位（无 _confirmedInterviewTimeHuman）不适用本形态', () => {
    expect(
      detectBookingReceiptMismatch('已经帮你报上名啦，面试官会电话联系你', successBooking()),
    ).toBeNull();
  });

  it('生产 wait_notice 旧回执带说明文字时，不把电话通知误判为漏报具体日期', () => {
    expect(
      detectBookingReceiptMismatch('报名成功啦，面试官会电话联系你确认面试时间，保持电话畅通哈', [
        {
          toolName: 'duliday_interview_booking',
          status: 'ok',
          result: {
            success: true,
            workOrderId: 468104,
            requestInfo: { interviewTime: null },
            _confirmedInterviewTimeHuman: '未指定面试时间：面试官会直接电话联系候选人确认',
          },
        } as never,
      ]),
    ).toBeNull();
  });
});

/**
 * 形态 F（2026-08-06 badcase chat 6a1e42c5 trace …_1785977561594）：候选人要把面试从
 * 15:00 改到 15:30。precheck 已返回在途工单 455384 并在 _replyInstruction 点名
 * "改时间用 duliday_modify_interview_time（传该工单号）"，模型一个工具没调，
 * 回复却确认了"你说的15:30这个时间没问题"。工单至今是 15:00，候选人会按 15:30 到店白跑。
 *
 * 该轮首审只命中 handoff_promise_without_handoff（已于 8-11 下线；首版是"让同事帮你确认下"），
 * repair 把承诺洗成确认后二审无规则可拦——本规则补的就是这条路径。
 */
describe('detectBookingReceiptMismatch — 形态 F：在途工单未改约却确认新时间', () => {
  const precheckWithActiveOrder = (interviewTime = '2026-08-06 15:00') =>
    [
      {
        toolName: 'duliday_interview_precheck',
        status: 'ok',
        result: {
          duplicateBookingGuard: {
            workOrderId: 455384,
            currentStatus: '约面待确认',
            interviewTime,
          },
        },
      },
    ] as never[];

  const okModify = {
    toolName: 'duliday_modify_interview_time',
    status: 'ok',
    result: { success: true },
  } as never;

  it('生产原文：确认 15:30 但工单是 15:00 且未改约 → REVISE', () => {
    const found = detectBookingReceiptMismatch(
      '我是高雅琪，负责这边岗位对接的招聘经理。\n\n你说的15:30这个时间没问题。',
      precheckWithActiveOrder(),
    );
    expect(found?.ruleId).toBe('interview_time_change_unconfirmed');
    expect(found?.action).toBe('repair');
    expect(found?.label).toContain('455384');
    expect(found?.feedbackToGenerator).toContain('2026-08-06 15:00');
  });

  it.each(['3点半没问题', '下午3点半可以的', '就15:30，安排好了'])(
    '口语钟点写法 %s 同样命中',
    (reply) => {
      expect(detectBookingReceiptMismatch(reply, precheckWithActiveOrder())?.ruleId).toBe(
        'interview_time_change_unconfirmed',
      );
    },
  );

  it('本轮成功改约后放行——工单已经改了，确认是如实陈述', () => {
    expect(
      detectBookingReceiptMismatch('你说的15:30这个时间没问题。', [
        ...precheckWithActiveOrder(),
        okModify,
      ] as never[]),
    ).toBeNull();
  });

  it('复述工单既有时间不算改约，必须放行', () => {
    expect(
      detectBookingReceiptMismatch(
        '你后台已经登记好了，预约是今天下午15:00，这个时间没问题',
        precheckWithActiveOrder(),
      ),
    ).toBeNull();
  });

  it('没有在途工单时不判——正常首次约面确认时间是合法的', () => {
    expect(
      detectBookingReceiptMismatch('你说的15:30这个时间没问题。', [
        {
          toolName: 'duliday_interview_precheck',
          status: 'ok',
          result: { nextAction: 'ready_to_book' },
        },
      ] as never[]),
    ).toBeNull();
  });

  it('只复述工单、不确认任何钟点时放行', () => {
    expect(
      detectBookingReceiptMismatch(
        '你在这个岗位已经有一条约面记录了，我先帮你核对下',
        precheckWithActiveOrder(),
      ),
    ).toBeNull();
  });

  /**
   * 2026-10-14 业务裁定（trace batch_6ab08de9ce406a6aee94a9cc_1790221554581）：候选人只说晚点到、
   * 到达时刻仍在已约面试窗口内时不算改约，直接答复可以。precheck 回执带出工单所在面试窗口，
   * 守卫按窗口对账，教侧（[当前预约信息] 预约处理规则）与拦侧同口径。
   */
  describe('工单所在面试窗口内的到达时刻不算改约', () => {
    const precheckWithWindow = [
      {
        toolName: 'duliday_interview_precheck',
        status: 'ok',
        result: {
          duplicateBookingGuard: {
            workOrderId: 467501,
            interviewTime: '2026-09-24 13:30:00',
            interviewWindow: '13:30-16:30',
          },
        },
      },
    ] as never[];

    it.each([
      '2点多到也没问题，面试时段是13:30-16:30，这个时间段内到店都可以',
      '下午2点半到可以的',
      '14:30到没问题',
    ])('窗口内到达 → 放行：%s', (reply) => {
      expect(detectBookingReceiptMismatch(reply, precheckWithWindow)).toBeNull();
    });

    it.each(['5点到也可以', '17:00到没问题'])('窗口外钟点仍判未改约：%s', (reply) => {
      expect(detectBookingReceiptMismatch(reply, precheckWithWindow)?.ruleId).toBe(
        'interview_time_change_unconfirmed',
      );
    });

    it('回执没有窗口时按工单开始时刻对账（原口径不变）', () => {
      expect(
        detectBookingReceiptMismatch(
          '2点多到也没问题',
          precheckWithActiveOrder('2026-09-24 13:30:00'),
        )?.ruleId,
      ).toBe('interview_time_change_unconfirmed');
    });
  });
});

/**
 * 形态 B 失败路径收窄（2026-08-27 用户裁定，v11.0.3）：booking 失败后只拦
 * "正在/已经提交"的假宣称；将来时承诺（"稍后再帮你提交"）是合法承接话术，
 * 与拉群守卫"只拦完成时态"同口径。收窄前该分支曾把失败轮改写成
 * "没约上"死胡同回复（batch …_1787812777667），在转化临门一脚劝退候选人。
 */
describe('detectBookingReceiptMismatch — 失败路径：只拦假宣称，放行重试承诺', () => {
  const failedBooking = [
    {
      toolName: 'duliday_interview_booking',
      status: 'ok',
      result: { success: false, errorType: 'booking.rejected' },
    } as never,
  ];

  it.each([
    '这次没有提交成功，我稍后再帮你提交一次',
    '刚才没约上，我这就再帮你试试',
    '这轮没提交成功，明天我再帮你约',
  ])('booking 失败 + 承诺重试/稍后推进 → 放行：%s', (reply) => {
    expect(detectBookingReceiptMismatch(reply, failedBooking)).toBeNull();
  });

  it.each(['已经帮你提交预约了，等通知就行', '正在帮你提交报名，稍等', '那就约在明天13:00'])(
    'booking 失败 + 宣称正在/已经提交 → 仍拦截：%s',
    (reply) => {
      const verdict = detectBookingReceiptMismatch(reply, failedBooking);
      expect(verdict?.ruleId).toBe('booking_receipt_mismatch');
    },
  );

  it('如实披露失败后附带承接话术，整条放行', () => {
    expect(
      detectBookingReceiptMismatch('这次预约没提交成功，你确认下信息，我再帮你约', failedBooking),
    ).toBeNull();
  });
});

/**
 * 形态 G（2026-09-11 生产 batch …_1789111221226）：同一候选人同时跟两个托管账号聊，
 * 另一账号 47 秒前刚建单，本账号 booking 命中在途工单查重（booking.already_booked）。
 * 预约已经存在，但旧实现把 success:false 一律当失败，首版"报名成功"被拦后修复版改成
 * "刚才系统有点问题，面试预约没提交成功，我稍后再帮你提交一次"——编造故障 + 承诺一个
 * 永远不会成功的重提。already_booked 必须走独立形态：如实说"已约上"才放行。
 */
describe('detectBookingReceiptMismatch — 形态 G：already_booked 查重不是失败', () => {
  const alreadyBooked = (extra: Record<string, unknown> = {}) => [
    {
      toolName: 'duliday_interview_booking',
      status: 'error',
      result: {
        success: false,
        errorType: 'booking.already_booked',
        existingWorkOrderId: 464336,
        ...extra,
      },
    } as never,
  ];

  it.each([
    '不好意思，刚才系统有点问题，面试预约没提交成功，我稍后再帮你提交一次。\n\n9月14日 周一 13:30 面试',
    '这次没有提交成功，我稍后再帮你提交一次',
    '系统出了点问题，我等下再帮你约',
    '刚才没约上，明天我再重新帮你报名',
  ])('查重命中却说没提交成功/系统故障/稍后重提 → REPAIR：%s', (reply) => {
    const found = detectBookingReceiptMismatch(reply, alreadyBooked());
    expect(found?.ruleId).toBe('booking_receipt_mismatch');
    expect(found?.action).toBe('repair');
    expect(found?.label).toContain('预约已经存在');
    expect(JSON.stringify(found)).not.toContain('464336');
    expect(found?.feedbackToGenerator).toContain('已经约上');
    expect(found?.feedbackToGenerator).toContain('不得承诺稍后再提交');
  });

  it('查重命中却重新征询日期 → REPAIR', () => {
    const found = detectBookingReceiptMismatch('你定哪天方便面试？', alreadyBooked());
    expect(found?.ruleId).toBe('booking_receipt_mismatch');
    expect(found?.label).toContain('征询面试日期');
  });

  it.each([
    '报名成功\n\n9月14日 周一 13:30 面试，地址是上海市徐汇区华泾路459号华泾龙湖店\n\n记得带好健康证截图，周一见',
    '这个岗位你已经约上了，不用再提交，周一 13:30 直接到店就行',
    '之前已经帮你约好了华泾龙湖店，周一见',
  ])('查重命中 + 如实播报已约上 → 放行：%s', (reply) => {
    expect(detectBookingReceiptMismatch(reply, alreadyBooked())).toBeNull();
  });

  it('工单记录了面试时间时，修复指令按工单时间播报', () => {
    const found = detectBookingReceiptMismatch(
      '刚才系统有点问题，没提交成功，我稍后再帮你提交一次',
      alreadyBooked({ _existingInterviewTimeHuman: '9月14日（周一）13:30' }),
    );
    expect(found?.feedbackToGenerator).toContain('「9月14日（周一）13:30」');
  });

  it('already_booked 不进失败路径：真实失败仍按形态 B 放行"稍后再帮你提交"', () => {
    const rejected = [
      {
        toolName: 'duliday_interview_booking',
        status: 'ok',
        result: { success: false, errorType: 'booking.rejected' },
      } as never,
    ];
    expect(
      detectBookingReceiptMismatch('这次没有提交成功，我稍后再帮你提交一次', rejected),
    ).toBeNull();
  });

  /**
   * 同一回执形态的第二个来源（生产 batch …_1790057431146）：本轮 booking 已成功建单，
   * provider 超时重试后模型再调 booking，工具按 same_turn_submitted_form 幂等返回已约上。
   * 首稿"预约成功啦"如实播报必须放行，不得被改写成"没提交成功"。
   */
  it('本轮已建单的幂等回执 + 首稿播报预约成功 → 放行', () => {
    expect(
      detectBookingReceiptMismatch(
        '预约成功啦，明天 9月23日 上午10:30 记得准时到店面试',
        alreadyBooked({
          existingWorkOrderId: 467600,
          alreadyBookedSource: 'same_turn_submitted_form',
          _existingInterviewTimeHuman: '9月23日（周三）10:30',
        }),
      ),
    ).toBeNull();
  });

  it('本轮已建单的幂等回执却改口没提交成功 → REPAIR', () => {
    const found = detectBookingReceiptMismatch(
      '刚才没提交成功，我稍后帮你重新提交',
      alreadyBooked({
        existingWorkOrderId: 467600,
        alreadyBookedSource: 'same_turn_submitted_form',
      }),
    );
    expect(found?.ruleId).toBe('booking_receipt_mismatch');
    expect(found?.label).toContain('预约已经存在');
    expect(JSON.stringify(found)).not.toContain('467600');
  });
});

// PRD R3：报名成功后拉群由运行时执行（booking 回执 groupInvite），没有 invite_to_group
// 调用时，兼职群与待手动补发的面试群仍要区分。
describe('detectBookingReceiptMismatch — 运行时拉群后的兼职群/面试群区分', () => {
  const bookingWithRuntimeInvite = [
    {
      toolName: 'duliday_interview_booking',
      status: 'ok',
      result: {
        success: true,
        interviewGroupHandling: { required: true, delivery: 'manual' },
        groupInvite: { attempted: true, success: true, groupName: '上海餐饮群' },
      },
    } as never,
  ];

  it('回复把腾讯会议链接接在兼职群后、不区分面试群 → 命中', () => {
    const found = detectBookingReceiptMismatch(
      '已经帮你约好啦，「上海餐饮群」的邀请发你了，腾讯会议链接会在群里发',
      bookingWithRuntimeInvite,
    );
    expect(found?.ruleId).toBe('booking_receipt_mismatch');
    expect(found?.label).toContain('没有把它与待手动发送的面试群区分');
  });

  it('回复区分了兼职群与稍后单独发的面试群 → 放行', () => {
    expect(
      detectBookingReceiptMismatch(
        '已经帮你约好啦。另外「上海餐饮群」的邀请发你了，这个群平时看兼职岗位信息；面试群我这边接着单独发你邀请，腾讯会议链接在面试群里',
        bookingWithRuntimeInvite,
      ),
    ).toBeNull();
  });
});


describe('未核实的跨账号重复报名', () => {
  it('本地跨账号查重也拦虚构预约、保留人工核实回执', () => {
    const calls = [{ toolName: 'duliday_interview_booking', status: 'ok', result: {
      success: false, errorType: 'booking.already_booked', alreadyBookedSource: 'active_booking_dedup', crossAccount: true,
    } } as never];
    expect(detectBookingReceiptMismatch('这个岗位已经约上了，明天下午去面试', calls)?.feedbackToGenerator).toContain('归属和面试安排由同事核实');
    expect(detectBookingReceiptMismatch('这个手机号有一条报名，我请同事核实一下。', calls)).toBeNull();
  });
  it.each(['这个岗位已经约上了，明天下午去面试', '那就约在明天'])('拦截虚构确认：%s', (reply) => {
    expect(detectBookingReceiptMismatch(reply, [{
      toolName: 'duliday_interview_booking', status: 'ok', result: {
        success: false, errorType: 'booking.already_booked', alreadyBookedSource: 'sponge_duplicate_signup', crossAccount: true,
      },
    } as never])?.ruleId).toBe('booking_receipt_mismatch');
  });
});
