// Translate only the UI projection of legacy generated copy. Saved trace and
// case-study artifacts remain byte-for-byte intact so their evidence hashes stay valid.
const legacyAatDisplayCopy: ReadonlyMap<string, string> = new Map([
  [
    '按实抓首帧先后展示，纵向间距不代表耗时；跨帧消息可能交错，同时间戳不证明因果先后。Ericsson 节点操作仅按原案步骤位置保留，没有本地执行时间。连接释放已核验 Command → RRCRelease → Complete，并关联同次运行的 RRC/GTP 清理完成记录；这不表示 UE 回复了释放确认。其他模拟器时序差异见消息详情。',
    'Messages are ordered by the first observed PCAP frame. Vertical spacing does not represent elapsed time; messages may interleave across frames, and equal timestamps do not establish causal order. Ericsson node operations retain their source-case positions and have no local execution time. Connection release was verified as Command → RRCRelease → Complete and linked to RRC/GTP cleanup completion from the same run; this does not mean the UE replied with release confirmation. See message details for other simulator timing differences.',
  ],
  [
    '按实抓首帧先后展示，纵向间距不代表耗时；跨帧消息可能交错，同时间戳不证明因果先后。Ericsson 节点操作仅按原案步骤位置保留，没有本地执行时间。模拟器会提前回复部分 N2 响应，尤其 Context Release Complete 早于 RRCRelease；详情已标注，不能作为真实 RAN 完成时机的范例。',
    'Messages are ordered by the first observed PCAP frame. Vertical spacing does not represent elapsed time; messages may interleave across frames, and equal timestamps do not establish causal order. Ericsson node operations retain their source-case positions and have no local execution time. The simulator returns some N2 responses early, especially Context Release Complete before RRCRelease. This is noted in the details and should not be used as an example of real RAN completion timing.',
  ],
  [
    '原案 25 个控制面消息步骤及 2 个用户面步骤已在同次本地运行核对。Ericsson 原节点命令保留；PLMN、DNN、S-NSSAI 等本地参数差异另列，不代表 Ericsson 产品行为等价。',
    'All 25 source control-plane message steps and both user-plane steps were checked against the same local run. The original Ericsson node commands are retained; local PLMN, DNN, S-NSSAI, and other parameter differences are listed separately and do not establish Ericsson product behavior equivalence.',
  ],
  [
    '本地 PLMN 999/70、TAC 1、DNN internet、SST1/SD absent 与原案配置不同；用户面和信令流程已复现，未声称参数逐值等价。',
    'Local PLMN 999/70, TAC 1, DNN internet, and S-NSSAI SST 1 with no SD differ from the source configuration. The user-plane and signaling flows were reproduced; parameter-by-parameter equivalence is not claimed.',
  ],
  [
    '本地采用 NIA2/NEA0，并保留本地 UE 安全能力及设备标识；原案的 UE 安全能力位图和设备标识未逐值复现。',
    'Local NIA2/NEA0 and the local UE security capabilities and device identity were retained. The source UE security-capability bitmap and device identity were not reproduced value for value.',
  ],
  [
    '按原案显式步骤 10–11 Condition=true 执行确认分支；资源中的 Send CUC=No 原值保留供现场核对。',
    'Steps 10–11 followed the source explicit Condition=true confirmation branch. The original Send CUC=No value in the resource is retained for onsite verification.',
  ],
  [
    '原案描述提及 mobility/TAC 更新，但显式 30 步没有该触发；本次按显式步骤复现，不添加隐藏流程。',
    'The source description mentions a mobility/TAC update, but the 30 explicit steps contain no such trigger. This run followed the explicit steps without adding an implicit flow.',
  ],
  [
    'Ericsson 节点命令仅保留学习，未在本地执行。',
    'Ericsson node commands are retained for reference and were not executed locally.',
  ],
]);

export function translateLegacyAatDisplayText(text: string): string {
  return legacyAatDisplayCopy.get(text) ?? text;
}
