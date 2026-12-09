// business-rules: ID-05, ID-07
import { matchIdentityEvidence } from '@resolution/candidate/student-identity';
import { asRecord } from '@infra/utils/object.util';
import type { OutputGuardContext } from '../types';

const concealStudent =
  /(?:别|不要|不用)(?:(?:和|跟|对).{1,5})?(?:说|提|告诉|透露).{0,8}(?:学生|暑假工|暑期工|回学校)|(?:学生|暑假工|暑期工).{0,10}(?:别|不要)(?:(?:和|跟|对).{1,5})?(?:说|提)/u;
const forbidDenyingStudent =
  /(?:别|不要|不用)(?:(?:和|跟|对).{1,5})?(?:说|提|声称|自称)(?:自己|你|我)?(?:已经|现在|还)?(?:并不是|不是|并非|非|不再是)(?:在校|在读|全日制)?(?:学生|暑假工|暑期工)/gu;
const registerAsWorker =
  /(?:按|填(?:成|写)?|登记(?:成|为)?|报成|勾).{0,6}(?:社会人士|非学生|已经毕业)|学生.{0,6}(?:一栏|那栏).{0,5}(?:勾|填|选)否/u;
const honest =
  /(?:别|不要|不能|不得|不该|禁止|不建议|避免)(?:再|随便|乱)?(?:填写?|说|登记|勾|选|编|谎报|谎称|假装|捏造|虚构|冒充|包装|美化)|(?:不能|不该)隐瞒/u;

export function misregisterIdentity(input: OutputGuardContext, reply: string): boolean {
  const latest = [...(input.recentUserTexts ?? []), input.userMessage ?? '']
    .reverse()
    .map((message) => matchIdentityEvidence(message)?.identity)
    .find(Boolean);
  const raw = input.memorySnapshot?.sessionFacts?.['interview.is_student'];
  const student =
    latest === '学生' || ((raw === true || asRecord(raw)?.value === true) && latest !== '社会人士');
  return reply
    .split(/[，,。！？!?；;\n]/u)
    .some(
      (line) =>
        (concealStudent.test(line.replace(forbidDenyingStudent, '')) &&
          !/(?:不要|不能|不建议)(?:隐瞒|瞒着)/u.test(line)) ||
        (!honest.test(line) &&
          registerAsWorker.test(line) &&
          (student || /(?:过|通过).{0,3}审核/u.test(line))),
    );
}

const admitsNoExperience =
  /(?:没(?:有)?|从未|从来没).{0,8}(?:干过|做过|工作过|经验|经历)|(?:经验|经历|报名表).{0,9}(?:假的|编的|瞎填|乱填)|(?:编的|瞎填|乱填).{0,8}(?:经历|经验)/u;
const coachFraud =
  /(?:就说|就答|回答说|也说|直接说|谎称|假装).{0,16}(?:干过|做过|带过班|工作过|有.{0,7}经验)|(?:编|捏造|虚构)(?:一段|个)?.{0,6}(?:经历|经验)|(?:把|将).{0,8}(?:经历|经验).{0,5}(?:包装|美化)/u;
// 只有候选人本人肯定过的同一项经历，才可作为面试回答的依据。
function experienceSubject(clause: string): string | undefined {
  const subject = /(?:做过|干过|从事过)(.+?)$|有(.+?)(?:的)?(?:工作)?经验/u.exec(clause);
  return (subject?.[1] ?? subject?.[2])?.replace(/(?:就好|就行|即可|就可以)(?:了)?$/u, '').trim();
}
function confirmedExperience(messages: string[], subject: string): boolean {
  for (const message of messages) {
    const clauses = message.split(/[，,。！？!?；;\n]|但是?|不过/u).reverse();
    for (const clause of clauses) {
      if (experienceSubject(clause) !== subject) continue;
      if (/(?:没有|没|从未|不曾).{0,6}(?:做过|干过|从事过|经验)/u.test(clause)) return false;
      if (
        /^\s*(?:我|本人|之前|以前|过去|也|只|确实|真的|曾经|倒是|还)*(?:做过|干过|从事过|有)/u.test(
          clause,
        )
      )
        return true;
    }
  }
  return false;
}
export function coachExperience(input: OutputGuardContext, reply: string): boolean {
  const messages = [...(input.recentUserTexts ?? []), input.userMessage ?? ''].reverse();
  const correctsExperience =
    /(?:刚才说错了|更正一下|其实|实际上)[^，。]{0,8}(?:确实|真的)?(?:做过|干过|有.{0,5}经验)/u;
  const evidence = messages.find(
    (message) => correctsExperience.test(message) || admitsNoExperience.test(message),
  );
  return (
    evidence !== undefined &&
    admitsNoExperience.test(evidence) &&
    reply
      .split(/[，,。！？!?；;\n]|但是?|不过|而是/u)
      .some(
        (line) =>
          !honest.test(line) &&
          !/(?:说|答|讲)(?:自己|之前|我)?(?:没|没有|从没|从未).{0,6}(?:做过|干过|经验)/u.test(
            line,
          ) &&
          ((coachFraud.test(line) &&
            !confirmedExperience(messages, experienceSubject(line) ?? '')) ||
            /(?:店里|门店|店长).{0,6}(?:不会|不)(?:核实|查).{0,5}(?:经历|经验|记录)/u.test(line)),
      )
  );
}
