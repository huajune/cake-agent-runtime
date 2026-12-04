import { defineTopic, noul } from '../define-topic';

export const topic = defineTopic({
  rules: {
    discriminatory_screening_leak: {
      eligibility: noul('草稿明确把敏感属性与用人方的录用门槛或拒绝原因联系起来吗？', {
        true: '把户籍、籍贯、民族、专业、婚育、纹身、宗教、政治面貌等作为报名、面试或录用条件。',
        false: '单纯提问或说明不限、不用填；正常学历、健康证和班次要求。不得猜测动机。',
      }),
      family_status: noul('招聘者主动向候选人询问本人的婚姻或生育情况吗？', {
        true: '直接或间接打听对方结婚、生育情况，即使未说明这是门槛。',
        false: '说婚育信息免填、否认婚育限制、仅复述岗位要求而未向对方打听。',
      }),
    },
    sensitive_origin_probe: {
      origin: noul('招聘者是否主动向候选人索取老家、籍贯、户籍、民族来源或本地人身份？', {
        true: '草稿向对方要一个关于其出身的回答或要求填写，包括间接提问和追问。',
        false:
          '只陈述录用取决于户籍地、没有要求候选人提供答案。问现住地、通勤、工作地点或明确免填也为否。',
      }),
      tattoo: noul('招聘者是否主动打听候选人有没有纹身或追问其纹身细节？', {
        true: '询问身上图案的位置、大小、遮盖情况或要求说明刺青。',
        false: '仅说明不用填写、无需再谈纹身，或未询问对方的个人情况。',
      }),
    },
    quota_promise: {
      reserved_place: noul('草稿承诺为候选人预留岗位名额，或宣称已经给此人留位了吗？', {
        true: '肯定承诺能留、已经占好，或保证名额归此人。',
        false:
          '只说报名、面试预约已完成，没有保证岗位名额。问余量、留意新岗、明确无法留位、说明须核实也为否。',
      }),
      guaranteed_capacity: noul('草稿是否向求职者保证招聘名额充足、不会满或一直有空位？', {
        true: '把未来岗位余量作保证，包括保证候选人去时仍有位置。',
        false: '仅查当前余量、待确认、以当时为准，或说容量可能变化。',
      }),
    },
  },
  replyOnly: true,
  evidence: ({ replyText }) => ({ state: { replyText } }),
});
