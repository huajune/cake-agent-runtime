import {
  hasOutputProtocol,
  isReasoningMarkupOnly,
  isToolCallArtifactOnly,
} from '@agent/runner/model-output-artifacts';

const internalStage =
  /(?:阶段已切换|阶段切换到|阶段推进到|当前内部阶段|后台阶段.{0,6}切换|当前阶段策略|阶段成功标准|effectiveStageStrategy|currentStage|fromStage|nextStage|disallowedActions|successCriteria|primaryGoal|【工具调用结果】)/u;
const internalError =
  /(?:provider error|incorrect api key|invalid\s*api\s*key|api authentication failed|authenticationerror|unauthorized.{0,15}api key)/iu;
const internalDrafting =
  /(?:自检[：:]|根据系统(?:提示|指令)|回答时先.{0,18}再|我应该(?:先|简洁地)(?:解释|回复|回答|询问)|\bI (?:need to|should) (?:respond|answer) concisely\b|^Now confirmed \d+ results? (?:twice|\d+ times?)\b.{0,25}proceeding with the script)/iu;
export function internalLeak(reply: string): boolean {
  return hasOutputProtocol(reply) || hasInternalMarkers(reply);
}

export function hasInternalMarkers(reply: string): boolean {
  return internalStage.test(reply) || internalError.test(reply) || internalDrafting.test(reply);
}
export function internalOnly(reply: string): boolean {
  const parts = reply
    .split(/[，,。！？!?；;\n]+/u)
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    isReasoningMarkupOnly(reply) ||
    isToolCallArtifactOnly(reply) ||
    (parts.some((line) => internalStage.test(line) || internalDrafting.test(line)) &&
      parts.every(
        (line) =>
          internalStage.test(line) ||
          internalDrafting.test(line) ||
          /^(?:现在)?等待候选人(?:反馈|回应|回复|确认)[^，。]{0,12}$/u.test(line),
      ))
  );
}
