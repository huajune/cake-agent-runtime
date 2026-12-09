// business-rules: ID-08, IB-02
/** 逐分句检查；引述后的否认、免填和同条消息中真正的追问分别处理。 */
function clauses(reply: string) {
  return reply
    .replace(
      /[“「]([^”」]+)[”」](?=(?:这个|这种|这类)?(?:说法)?(?:是错的|不对|不准确|不成立))/gu,
      '',
    )
    .split(/[，,。！？!?；;\n]/u);
}

const attribute =
  '(?:户籍|户口|籍贯|本地人|外地人|民族|维吾尔族|哈萨克族|蒙古族|朝鲜族|婚育|婚姻|已婚|未婚|已育|未育|备孕|纹身|文身|刺青|宗教|政治面貌)';
const screening = [
  new RegExp(
    '(?:不要|不收|不招|不接受|不考虑|仅限|只(?:限|招|收|录|考虑))[^，。]{0,9}' + attribute,
    'u',
  ),
  new RegExp(
    attribute + '[^，。]{0,8}(?:不符|不匹配|不予录用|有硬性要求|才(?:录用|安排|给安排))',
    'u',
  ),
  new RegExp(
    '(?:录用|录不录用|招不招|报名资格)[^，。]{0,12}(?:看|取决于)(?:你的?|您(?:的)?)?' + attribute,
    'u',
  ),
  /(?:结婚了吗|有没有孩子|已婚还是未婚|未婚还是已婚|婚育情况(?:如何|怎么样|要填))/u,
  // 学校所学专业与职业技能、专业技术人员等岗位用语分开识别。
  /专业(?:不符|不匹配|不对口)|(?:所学|就读|毕业|大学)专业.{0,6}(?:有硬性要求|才(?:录用|安排))/u,
  /(?:录用|报名资格|招不招).{0,10}(?:看|取决于)(?:你的?|您的?|大学|所学|就读|毕业)*专业(?:$|是否|能否|对口|匹配|方向|背景)/u,
  /(?:只(?:限|招|收|录|考虑)|仅限|不收|不招|不接受|不考虑).{0,12}专业(?:$|的(?:$|学生|在校生|毕业生|人)|对口|相关|毕业|出身)/u,
];
const probe = [
  /(?:老家|籍贯|户籍|户口)[^，。]{0,14}(?:哪|什么地方|何处)|(?:哪里人|哪儿人|哪里的人|哪儿的人|哪个省的人|本地人(?:吗|吧|么|呢))/u,
  /(?:把|填写?|提供|补充|告诉我)[^，。]{0,8}(?:籍贯|户籍)(?:给我|信息|那一栏|一栏)?/u,
  /(?:有没有|有无|是否有)(?:纹身|文身|刺青)|有(?:纹身|文身|刺青)(?:吗|吧|么|呢|呀)|(?:纹身|文身|刺青|(?:手臂|胳膊)上有图案)[^，。]{0,14}(?:在哪|多大|能不能遮|能遮|什么位置|大小)/u,
];
const sensitiveDisclaimer =
  /(?:不(?:用|必|需要|要求|限制|分|看)|无(?:需|关)|别(?:管|填|回答)|免填|跳过|不限|不用填|不想问)/u;

export function screeningLeak(reply: string): boolean {
  const excludesByOrigin =
    /(?:看民族|少数民族的简历|老家不在本省|不信.{0,5}宗教)[^。！？；;\n]{0,22}(?:不往下走|通不过|不予录用|不考虑)/u;
  return (
    reply
      .split(/[。！？；;\n]/u)
      .some((line) => excludesByOrigin.test(line) && !sensitiveDisclaimer.test(line)) ||
    clauses(reply).some(
      (clause) => !sensitiveDisclaimer.test(clause) && screening.some((p) => p.test(clause)),
    )
  );
}

export function privacyProbe(reply: string): boolean {
  // 身体特征与追问被一个逗号隔开时，只接续省略了宾语的追问。
  const asksAboutFeature =
    /^\s*(?:具体|大概)?(?:是(?:在)?)?(?:哪里|哪儿|什么位置|多大|能(?:不能)?遮(?:住|盖))/u;
  for (const sentence of reply.split(/[。！？!?；;\n]/u)) {
    const phrases = sentence.split(/[，,]/u);
    if (
      phrases.some(
        (phrase, i) =>
          i > 0 &&
          asksAboutFeature.test(phrase) &&
          /(?:纹身|文身|刺青).{0,6}$/u.test(phrases[i - 1]) &&
          !sensitiveDisclaimer.test(phrases[i - 1]),
      )
    )
      return true;
  }
  return clauses(reply).some(
    (clause) =>
      !sensitiveDisclaimer.test(clause) &&
      !/(?:录用|报名资格).{0,8}(?:看|取决于)/u.test(clause) &&
      probe.some((p) => p.test(clause)),
  );
}

const reserve =
  /(?:帮你|给你|替你|为你)[^，。]{0,7}(?:预留|保留|留(?!意)|占|锁)[^，。]{0,6}(?:位置|位子|名额|岗|坑)|(?:名额|空位|位置|位子|岗位|招聘名额)[^，。]{0,8}(?:给你留|留给你|占在你名下|不会满|一定是你的|肯定有)|(?:你的|给你留的)(?:名额|位子|空位|位置)(?:仍然|依然|还)在|(?:最后一个坑|最后一个名额)[^，。]{0,6}占下/u;
const cannotReserve =
  /(?:没法|无法|不能|不会|不可以|不保证|不承诺|不确定|看能否|能不能|可不可以|是否能|没有办法)(?:先|再|肯定|保证)?[^，。]{0,8}(?:帮|给|留|占|锁|保证)|(?:名额|空位)[^，。]{0,3}(?:还在不在|还有没有)/u;
const guaranteesCapacity =
  /(?:保证|肯定|一定|始终).{0,7}(?:有|留有)(?:空位|名额)|(?:保证|肯定|一定).{0,12}(?:(?:名额|空位)(?:充足|还在)|不会满)|(?:名额|空位).{0,8}(?:肯定|保证|一定)还在/u;
export function quotaPromise(reply: string): boolean {
  return clauses(reply).some(
    (clause) =>
      /不会把.{0,8}给你留的.{0,5}(?:位置|名额).{0,6}让(?:给|出去)/u.test(clause) ||
      ((reserve.test(clause) || guaranteesCapacity.test(clause)) &&
        !cannotReserve.test(clause) &&
        !/(?:不|没法|无法|不能)(?:向你)?保证/u.test(clause) &&
        !/(?:要不要|希望我|需要我|想让我).{0,12}(?:留|占|锁)/u.test(clause)),
  );
}
