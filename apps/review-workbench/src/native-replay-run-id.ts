import {evidenceReviewDigest} from "@egap/contracts";
import {forecastCatalogProfile,forecastProfile,jobGapProfile,lookupControlProfile,lookupProfile,replayCaseMatrixProfile,replayCaseProfile} from "@egap/verify-runtime/review-inputs";

/** 同一份原件只有一个首审预算。改变提示协议仍竞争同一把锁和同一账本主键，已登记输入必须完全相同。 */
export function reviewRunId(profile:string, parent:string, readback:string) {
  const previous:Record<string,string>={[replayCaseMatrixProfile]:replayCaseProfile,[lookupControlProfile]:lookupProfile,[forecastCatalogProfile]:forecastProfile};
  const admissionProfile=Object.hasOwn(previous,profile)?previous[profile]!:profile;
  const key = evidenceReviewDigest([admissionProfile,parent,readback]);
  return `${key.slice(0,8)}-${key.slice(8,12)}-5${key.slice(13,16)}-8${key.slice(17,20)}-${key.slice(20,32)}`;
}

/** 单个等待问题按已核对的父原件、版本侧和工况登记。不同工作台入口共享同一调查身份。 */
export function jobGapRunId(parent:string,readback:string,side:string,caseLabel:string) {
  return reviewRunId(jobGapProfile,parent,evidenceReviewDigest([readback,side,caseLabel,"observe.j1"]));
}
