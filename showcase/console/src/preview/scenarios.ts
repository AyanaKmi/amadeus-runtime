/**
 * 合成场景数据：公开 Console「能力预览」静态示意。
 *
 * 全部名称、标识、时间、输入与结果均为手写合成样例，不来自真实聊天、日志、
 * 配置、账号或运行记录。本模块不导入任何私有源码，也不执行任何运行或网络行为。
 * 公开版已可用的本地闭环与规则模块见各 P1 节点的「公开可用部分」说明。
 */

export type StatusTone =
  | 'success'
  | 'warning'
  | 'danger'
  | 'running'
  | 'accent'
  | 'neutral'
  | 'unknown';

export type P0CapabilityId =
  | 'task'
  | 'approval'
  | 'subscription'
  | 'delivery'
  | 'memory'
  | 'growth'
  | 'identity-authorization';

export type P0SceneId =
  | 'task-approval'
  | 'subscription-delivery'
  | 'memory-growth'
  | 'identity-authorization';

export interface P0Capability {
  id: P0CapabilityId;
  label: string;
  sceneId: P0SceneId;
  sceneLabel: string;
}

export interface ScenarioInputItem {
  label: string;
  value: string;
}

export interface ScenarioRule {
  id: string;
  title: string;
  detail: string;
  effect: string;
  tone: StatusTone;
}

export interface ScenarioFact {
  label: string;
  value: string;
  tone?: StatusTone;
}

export interface ScenarioStop {
  stage: string;
  title: string;
  reason: string;
  boundary: string;
}

export interface ScenarioBase {
  id: P0SceneId;
  order: string;
  shortLabel: string;
  title: string;
  subtitle: string;
  capabilityIds: P0CapabilityId[];
  syntheticNote: string;
  input: ScenarioInputItem[];
  rules: ScenarioRule[];
  facts: ScenarioFact[];
  stop: ScenarioStop;
}

/* ── P0-01 / 02：任务与审批 ───────────────────────────────────────────── */

export interface TaskQueueItem {
  id: string;
  title: string;
  state: string;
  tone: StatusTone;
  detail: string;
  selected: boolean;
}

export interface TaskPlanStep {
  order: string;
  label: string;
  state: string;
  tone: StatusTone;
  detail: string;
  executed: boolean;
}

export interface PendingReview {
  title: string;
  state: string;
  tone: StatusTone;
  scopeLabel: string;
  scopeValue: string;
  reason: string;
  boundary: string;
  decisionPath: string[];
}

export interface TaskApprovalScenario extends ScenarioBase {
  id: 'task-approval';
  queue: TaskQueueItem[];
  plan: TaskPlanStep[];
  pending: PendingReview;
}

/* ── P0-03 / 04：订阅与投递 ──────────────────────────────────────────── */

export interface SubscriptionStage {
  id: string;
  label: string;
  state: string;
  tone: StatusTone;
  detail: string;
}

export interface ScopeLedgerItem {
  id: string;
  title: string;
  included: boolean;
  reason: string;
}

export interface DeliveryReceipt {
  id: string;
  label: string;
  state: string;
  tone: StatusTone;
  detail: string;
  note: string;
}

export interface SubscriptionDeliveryScenario extends ScenarioBase {
  id: 'subscription-delivery';
  stages: SubscriptionStage[];
  scopeLedger: ScopeLedgerItem[];
  digest: {
    title: string;
    bullets: string[];
    note: string;
  };
  receipts: DeliveryReceipt[];
}

/* ── P0-05 / 06：记忆与成长 ──────────────────────────────────────────── */

export interface MemoryDiffRow {
  field: string;
  current: string;
  candidate: string;
  state: string;
  tone: StatusTone;
  effect: string;
}

export interface GrowthTimelineItem {
  time: string;
  title: string;
  state: string;
  tone: StatusTone;
  detail: string;
}

export interface MemoryGrowthScenario extends ScenarioBase {
  id: 'memory-growth';
  character: {
    name: string;
    kind: string;
    label: string;
  };
  sourceEntries: ScenarioInputItem[];
  diff: MemoryDiffRow[];
  review: {
    reviewer: string;
    state: string;
    tone: StatusTone;
    basis: string;
    ifApproved: string;
    ifRejected: string;
    boundary: string;
  };
  growthTimeline: GrowthTimelineItem[];
}

/* ── P0-07：身份与授权 ───────────────────────────────────────────────── */

export interface ScopePermissionRow {
  scope: string;
  decision: '允许' | '拒绝' | '未发行';
  tone: StatusTone;
  detail: string;
}

export interface IdentityTraceStep {
  step: string;
  label: string;
  detail: string;
  tone: StatusTone;
}

export interface IdentityAuthorizationScenario extends ScenarioBase {
  id: 'identity-authorization';
  subject: {
    name: string;
    kind: string;
    anchor: string;
    session: string;
  };
  requestDetail: {
    action: string;
    resource: string;
    resourceKind: string;
    detail: string;
  };
  scopeMatrix: ScopePermissionRow[];
  denial: {
    code: string;
    label: string;
    tone: StatusTone;
    reason: string;
    readAttempt: string;
    boundary: string;
  };
  trace: IdentityTraceStep[];
}

export type P0Scenario =
  | TaskApprovalScenario
  | SubscriptionDeliveryScenario
  | MemoryGrowthScenario
  | IdentityAuthorizationScenario;

export const P0_CAPABILITIES: P0Capability[] = [
  { id: 'task', label: '任务', sceneId: 'task-approval', sceneLabel: '任务与审批' },
  { id: 'approval', label: '审批', sceneId: 'task-approval', sceneLabel: '任务与审批' },
  { id: 'subscription', label: '订阅', sceneId: 'subscription-delivery', sceneLabel: '订阅与投递' },
  { id: 'delivery', label: '投递', sceneId: 'subscription-delivery', sceneLabel: '订阅与投递' },
  { id: 'memory', label: '记忆', sceneId: 'memory-growth', sceneLabel: '记忆与成长' },
  { id: 'growth', label: '成长', sceneId: 'memory-growth', sceneLabel: '记忆与成长' },
  {
    id: 'identity-authorization',
    label: '身份与授权',
    sceneId: 'identity-authorization',
    sceneLabel: '身份与授权',
  },
];

const TASK_APPROVAL: TaskApprovalScenario = {
  id: 'task-approval',
  order: '01',
  shortLabel: '任务与审批',
  title: '合成任务队列 · 活动纪要整理',
  subtitle: '草稿已生成，队列停在审批门前，外部投递步骤未执行。',
  capabilityIds: ['task', 'approval'],
  syntheticNote: '合成队列与计划；任务名、成员、时间与接收范围均为虚构样例，不来自真实日志或配置。',
  input: [
    { label: '合成请求', value: '整理「松果工坊」第 12 期活动纪要，生成三条摘要，并投递给演示小组与外部频道。' },
    { label: '来源', value: '合成工作区「松果工坊」· 演示任务 SYN-T-2041' },
    { label: '可用材料', value: '3 份合成记录：流程说明、讨论摘录、现场图片说明。' },
  ],
  rules: [
    {
      id: 'R-T1',
      title: '外部接收范围必须先审批',
      detail: '接收范围包含外部频道时，必须由人工确认；本地回放不能代替审批。',
      effect: '触发待审，停在范围确认',
      tone: 'warning',
    },
    {
      id: 'R-T2',
      title: '未通过审批不得执行后续步骤',
      detail: '审批通过前不创建投递记录，也不把后续步骤标成进行中。',
      effect: '步骤 4 保持未执行',
      tone: 'danger',
    },
    {
      id: 'R-T3',
      title: '公开版只运行本地合成闭环',
      detail: '完整任务宿主与审批写入界面尚未发行，本页只展示队列与停止依据。',
      effect: '不进入管理宿主',
      tone: 'unknown',
    },
  ],
  facts: [
    { label: '当前停留', value: '步骤 3 · 确认接收范围', tone: 'warning' },
    { label: '审批状态', value: '等待审批（未发行管理界面）', tone: 'warning' },
    { label: '已执行步骤', value: '2 / 4', tone: 'accent' },
    { label: '外部投递', value: '0 次（未创建投递）', tone: 'neutral' },
    { label: '状态保存', value: '仅组件内存；无持久化', tone: 'neutral' },
  ],
  stop: {
    stage: '确认接收范围',
    title: '等待审批：停在步骤 3',
    reason: '接收范围含外部频道，规则 R-T1 要求人工确认；审批通过前 R-T2 阻断步骤 4。',
    boundary: '完整审批与任务宿主未发行。本页只展示待审理由和未执行步骤，不提供审批或继续执行入口。',
  },
  queue: [
    {
      id: 'SYN-T-2041',
      title: '活动纪要整理',
      state: '待审批',
      tone: 'warning',
      detail: '停在范围确认；外部投递未执行。',
      selected: true,
    },
    {
      id: 'SYN-T-2039',
      title: '本地资料归档',
      state: '已完成 · 仅本地',
      tone: 'success',
      detail: '只写入合成内存示例，无外部接收范围。',
      selected: false,
    },
    {
      id: 'SYN-T-2037',
      title: '外部通知草稿',
      state: '已拒绝',
      tone: 'danger',
      detail: '请求超出公开演示范围，未进入执行。',
      selected: false,
    },
  ],
  plan: [
    {
      order: '1',
      label: '读取合成素材',
      state: '已完成',
      tone: 'success',
      detail: '读取 3 份合成记录；未访问真实文件或聊天内容。',
      executed: true,
    },
    {
      order: '2',
      label: '生成摘要草稿',
      state: '已完成',
      tone: 'success',
      detail: '生成三条合成摘要，仅保存在当前组件内存。',
      executed: true,
    },
    {
      order: '3',
      label: '确认接收范围',
      state: '等待审批',
      tone: 'warning',
      detail: '范围含「演示小组 + 外部频道」，等待人工确认。',
      executed: false,
    },
    {
      order: '4',
      label: '投递活动摘要',
      state: '未执行 · 已阻断',
      tone: 'unknown',
      detail: '审批未通过前不创建投递、不调用外部渠道。',
      executed: false,
    },
  ],
  pending: {
    title: '待审事项 · 外部接收范围',
    state: '等待审批',
    tone: 'warning',
    scopeLabel: '申请范围',
    scopeValue: '演示小组 + 外部频道',
    reason: '外部频道不属于公开本地闭环；需要合成负责人确认接收范围后才能继续。',
    boundary: '本页无审批、驳回、保存或继续按钮；审批写入属于未发行管理宿主。',
    decisionPath: ['接收范围含外部频道', '命中 R-T1', '进入待审队列', '步骤 4 保持未执行'],
  },
};

const SUBSCRIPTION_DELIVERY: SubscriptionDeliveryScenario = {
  id: 'subscription-delivery',
  order: '02',
  shortLabel: '订阅与投递',
  title: '每周简报订阅 · 合成投递链',
  subtitle: '本地回执已经记录，但外部确认缺失，因此不能标记为已送达。',
  capabilityIds: ['subscription', 'delivery'],
  syntheticNote: '合成订阅、事件与回执；触发时刻、资料条目和回执编号均为虚构样例。',
  input: [
    { label: '触发', value: '合成时钟到达「周一 09:00」；同时可见 1 次手动检查的合成标记。' },
    { label: '订阅范围', value: '仅演示项目更新；发送对象为合成小组。' },
    { label: '候选事件', value: '6 条合成事件进入范围台账，其中 2 条命中。' },
  ],
  rules: [
    {
      id: 'R-S1',
      title: '先按订阅范围过滤',
      detail: '范围外、重复或来源不可用的事件不进入摘要，只留在台账说明原因。',
      effect: '6 条中仅 2 条纳入',
      tone: 'accent',
    },
    {
      id: 'R-S2',
      title: '本地回执不等于外部送达',
      detail: '本地回执只证明本地回放接收了摘要，不代表外部渠道已投递或已读。',
      effect: '回执单独标注',
      tone: 'warning',
    },
    {
      id: 'R-S3',
      title: '缺少外部确认时不报成功',
      detail: '外部渠道未连接时保持「未确认」；完整订阅引擎与外部投递宿主未发行。',
      effect: '停在外部确认之前',
      tone: 'unknown',
    },
  ],
  facts: [
    { label: '触发', value: '合成时钟 · 周一 09:00', tone: 'accent' },
    { label: '范围命中', value: '2 / 6 条合成事件', tone: 'accent' },
    { label: '摘要状态', value: '已生成（仅组件内存）', tone: 'success' },
    { label: '本地回执', value: '存在 · 合成本地回执 01', tone: 'warning' },
    { label: '外部确认', value: '未确认 · 外部渠道未连接', tone: 'unknown' },
  ],
  stop: {
    stage: '外部确认',
    title: '停在本地回执之后',
    reason: '摘要已生成本地回执，但外部渠道没有连接，无法取得送达确认；R-S3 禁止把本地回执写成外部成功。',
    boundary: '完整订阅调度、外部渠道与送达确认未发行；本页不提供发送、重试或连接入口。',
  },
  stages: [
    {
      id: 'trigger',
      label: '触发',
      state: '已触发',
      tone: 'accent',
      detail: '合成时钟到点：周一 09:00。',
    },
    {
      id: 'scope',
      label: '范围',
      state: '已筛选',
      tone: 'success',
      detail: '仅保留演示项目的 2 条更新。',
    },
    {
      id: 'digest',
      label: '摘要',
      state: '已生成',
      tone: 'success',
      detail: '生成两条要点的简报草稿，只在内存。',
    },
    {
      id: 'handoff',
      label: '投递交接',
      state: '停在本地回执',
      tone: 'warning',
      detail: '本地回执已记录；外部送达仍未确认。',
    },
  ],
  scopeLedger: [
    { id: 'SYN-EV-01', title: '活动流程微调', included: true, reason: '属于演示项目更新，纳入摘要。' },
    { id: 'SYN-EV-02', title: '报名截止说明', included: true, reason: '属于演示项目更新，纳入摘要。' },
    { id: 'SYN-EV-03', title: '其他项目讨论', included: false, reason: '不属于演示项目订阅范围。' },
    { id: 'SYN-EV-04', title: '成员闲聊摘要', included: false, reason: '不是更新事件，不进入简报。' },
    { id: 'SYN-EV-05', title: '外部渠道变动', included: false, reason: '无外部连接，来源不可用。' },
    { id: 'SYN-EV-06', title: '重复抓取记录', included: false, reason: '去重后不重复计入。' },
  ],
  digest: {
    title: '每周简报 · 合成草稿',
    bullets: ['活动流程有一处微调，集合时间不变。', '报名截止说明已更新，请留意新的截止时间。'],
    note: '仅展示两条纳入范围的合成要点；未读取真实资料。',
  },
  receipts: [
    {
      id: 'SYN-LOCAL-R-01',
      label: '本地回执',
      state: '仅本地记录',
      tone: 'warning',
      detail: '合成本地回放已接收该摘要，状态只存在于当前组件内存。',
      note: '用途：说明摘要已交给本地回放；不能证明外部渠道收到。',
    },
    {
      id: 'SYN-EXT-CONFIRM-00',
      label: '外部确认',
      state: '未确认 · 未连接',
      tone: 'unknown',
      detail: '没有外部渠道连接与送达回执，外部发送次数为 0。',
      note: '用途：明确区分本地回执与外部送达；本页不重试、不发送。',
    },
  ],
};

const MEMORY_GROWTH: MemoryGrowthScenario = {
  id: 'memory-growth',
  order: '03',
  shortLabel: '记忆与成长',
  title: '虚构角色「青禾」· 偏好变更候选',
  subtitle: '一条表达被整理成候选，复核前保持现行记忆，成长时间线不追加节点。',
  capabilityIds: ['memory', 'growth'],
  syntheticNote: '角色「青禾」、合成会话与偏好均为虚构样例；不包含真实用户资料、聊天记录或人格数据。',
  input: [
    { label: '虚构角色', value: '青禾（合成角色 A）· 当前处于阶段 1「基础表达」。' },
    { label: '来源会话', value: '合成会话 SYN-S-17：角色表达「优先收到短摘要」。' },
    { label: '现行记忆', value: '摘要偏好 = 标准段落；回复风格 = 友好、完整；成长阶段 = 阶段 1。' },
  ],
  rules: [
    {
      id: 'R-M1',
      title: '单次表达只生成变更候选',
      detail: '候选必须附带来源，不能直接覆盖现行记忆，也不能自动改变回复风格。',
      effect: '新增 1 条待复核候选',
      tone: 'warning',
    },
    {
      id: 'R-M2',
      title: '成长节点依赖复核后的变更',
      detail: '复核通过并写入前，成长时间线只记录观察，不追加成长阶段。',
      effect: '成长阶段保持阶段 1',
      tone: 'unknown',
    },
    {
      id: 'R-M3',
      title: '记忆写入与发布宿主未发行',
      detail: '公开版提供记忆规则与存储基础，不提供完整角色管理、复核或成长发布界面。',
      effect: '停在待复核状态',
      tone: 'danger',
    },
  ],
  facts: [
    { label: '虚构角色', value: '青禾（合成角色 A）', tone: 'accent' },
    { label: '候选变更', value: '1 条 · 摘要偏好', tone: 'warning' },
    { label: '已写入变更', value: '0 条', tone: 'neutral' },
    { label: '成长阶段', value: '保持阶段 1', tone: 'neutral' },
    { label: '复核状态', value: '待复核 · 无写入入口', tone: 'warning' },
  ],
  stop: {
    stage: '候选复核',
    title: '等待复核：候选尚未写入',
    reason: '合成表达只触发一条候选；R-M2 要求复核通过后才能变更记忆与成长，R-M3 说明公开页不提供写入与发布宿主。',
    boundary: '本页无确认、驳回、编辑或保存入口；状态不持久化，角色与来源均为合成。',
  },
  character: {
    name: '青禾',
    kind: '合成角色 A',
    label: '虚构角色档案（仅示意）',
  },
  sourceEntries: [
    { label: '来源标签', value: '合成会话 SYN-S-17 · 虚构表达记录' },
    { label: '观察内容', value: '「如果有更新，优先给我简短的要点。」' },
    { label: '可信范围', value: '仅作为候选来源；不代表真实偏好，也不触发自动采用。' },
  ],
  diff: [
    {
      field: '摘要偏好',
      current: '标准段落',
      candidate: '简短要点',
      state: '待复核 · 未写入',
      tone: 'warning',
      effect: '复核前继续使用「标准段落」。',
    },
    {
      field: '回复风格',
      current: '友好、完整',
      candidate: '友好、完整（不变）',
      state: '无变化',
      tone: 'neutral',
      effect: '不产生变更候选。',
    },
    {
      field: '成长阶段',
      current: '阶段 1 · 基础表达',
      candidate: '保持阶段 1',
      state: '等待复核',
      tone: 'warning',
      effect: '不追加成长节点，不提升阶段。',
    },
  ],
  review: {
    reviewer: '合成复核人（演示角色）',
    state: '待复核',
    tone: 'warning',
    basis: '单次合成表达只能作为候选；需要复核来源、范围与影响后才能写入。',
    ifApproved: '若未来宿主支持：写入记忆变更后，成长时间线才可追加复核节点。',
    ifRejected: '若未来被拒绝：保持现行值并保留来源说明，不回流到对话。',
    boundary: '本页只展示候选与条件，不提供复核、写入或成长发布控件。',
  },
  growthTimeline: [
    {
      time: '合成时序 · 第 1 周',
      title: '建立角色基线',
      state: '已完成',
      tone: 'success',
      detail: '记录 3 条合成偏好，作为虚构角色的起点。',
    },
    {
      time: '合成时序 · 第 3 周',
      title: '记录一次来源观察',
      state: '仅记录',
      tone: 'accent',
      detail: '来源为合成会话 SYN-S-17；只登记表达，不改记忆。',
    },
    {
      time: '合成时序 · 现在',
      title: '生成变更候选',
      state: '待复核',
      tone: 'warning',
      detail: '新增 1 条「摘要偏好」候选；现行值与成长阶段不变。',
    },
    {
      time: '合成时序 · 下一步',
      title: '成长更新节点',
      state: '未发生',
      tone: 'unknown',
      detail: '复核与写入宿主未发行，本页不追加节点。',
    },
  ],
};

const IDENTITY_AUTHORIZATION: IdentityAuthorizationScenario = {
  id: 'identity-authorization',
  order: '04',
  shortLabel: '身份与授权',
  title: '合成主体「访客 B」· 私人资料访问被拒',
  subtitle: '主体只拥有当前合成会话的可见范围，请求私人资料时按失败关闭拒绝。',
  capabilityIds: ['identity-authorization'],
  syntheticNote: '合成主体、合成会话与合成资源；不使用真实账号、真实联系人或真实权限配置。',
  input: [
    { label: '合成主体', value: '访客 B（虚构主体）· 仅绑定当前本地合成会话。' },
    { label: '请求动作', value: '查看「活动预算草案（合成）」中的预算章节。' },
    { label: '资源类别', value: '私人资料 · 不属于公开演示或当前会话共享范围。' },
  ],
  rules: [
    {
      id: 'R-I1',
      title: '作用域内才允许读取',
      detail: '授权判定只接受可信宿主提供的合成主体与作用域；不在作用域内的资源直接拒绝。',
      effect: '私人资料命中拒绝',
      tone: 'danger',
    },
    {
      id: 'R-I2',
      title: '缺失或连接级身份失败关闭',
      detail: '无法确认主体、作用域缺失或身份只到连接级时，不得放行私人资料。',
      effect: '本次判定保持拒绝',
      tone: 'warning',
    },
    {
      id: 'R-I3',
      title: '授权管理宿主未发行',
      detail: '公开页不提供授予权限、切换主体或读取私人资料的入口，只展示判定依据。',
      effect: '拒绝结果只读展示',
      tone: 'unknown',
    },
  ],
  facts: [
    { label: '合成主体', value: '访客 B（虚构）', tone: 'accent' },
    { label: '请求资源', value: '私人资料 · 活动预算草案', tone: 'warning' },
    { label: '授权判定', value: '拒绝（失败关闭）', tone: 'danger' },
    { label: '内容读取', value: '未读取 · 0 次', tone: 'neutral' },
    { label: '权限变更', value: '无（管理宿主未发行）', tone: 'unknown' },
  ],
  stop: {
    stage: '作用域检查',
    title: '拒绝：作用域不匹配',
    reason: '「访客 B」仅拥有本人公开资料、当前会话摘要与演示小组共享资料的作用域；私人资料不在其中，按失败关闭拒绝。',
    boundary: '即使作用域匹配，公开能力预览页也不提供读取内容或修改授权的控件。',
  },
  subject: {
    name: '访客 B',
    kind: '虚构主体 · 合成参与者',
    anchor: 'SYN-SUBJECT-B',
    session: '本地合成会话 SYN-SESSION-07',
  },
  requestDetail: {
    action: '查看',
    resource: '活动预算草案（合成）',
    resourceKind: '私人资料',
    detail: '只请求预算章节，不涉及真实文件、真实账号或外部平台。',
  },
  scopeMatrix: [
    { scope: '本人公开资料', decision: '允许', tone: 'success', detail: '合成只读字段，无需额外授权。' },
    { scope: '当前会话摘要', decision: '允许', tone: 'success', detail: '仅当前本地合成会话可见。' },
    { scope: '演示小组共享资料', decision: '允许', tone: 'success', detail: '合成演示共享范围，只读。' },
    { scope: '私人资料', decision: '拒绝', tone: 'danger', detail: '不在当前主体作用域内，不读取内容。' },
    { scope: '外部平台资料', decision: '未发行', tone: 'unknown', detail: '未连接外部渠道，无法形成请求。' },
  ],
  denial: {
    code: 'SYN_SCOPE_DENIED',
    label: '拒绝 · 失败关闭',
    tone: 'danger',
    reason: '请求资源「私人资料」超出「访客 B」当前作用域，且未匹配任何允许规则。',
    readAttempt: '未读取正文；读取次数 0。',
    boundary: '本页不提供授权、重试或读取入口；以上主体、资源与拒绝码均为合成标识。',
  },
  trace: [
    { step: '1', label: '收到合成请求', detail: '动作「查看」指向私人资料。', tone: 'neutral' },
    { step: '2', label: '解析合成主体', detail: '主体仅绑定本地合成会话，不是连接级身份。', tone: 'accent' },
    { step: '3', label: '检查作用域', detail: '私人资料不在允许列表，命中 R-I1。', tone: 'warning' },
    { step: '4', label: '失败关闭拒绝', detail: '返回原因，不读取正文，也不提供授权入口。', tone: 'danger' },
  ],
};

export const P0_SCENARIOS: P0Scenario[] = [
  TASK_APPROVAL,
  SUBSCRIPTION_DELIVERY,
  MEMORY_GROWTH,
  IDENTITY_AUTHORIZATION,
];

/* ── P1：次级工程视图（合成结构图节点） ─────────────────────────── */

export type P1NodeId =
  | 'architecture'
  | 'agent-workflow'
  | 'model-routing'
  | 'mcp'
  | 'prompt-assembly'
  | 'channel'
  | 'desktop-lifecycle';

export interface P1FlowStep {
  label: string;
  detail: string;
  availability: '公开可用' | '未发行';
}

export interface P1Node {
  id: P1NodeId;
  order: string;
  label: string;
  band: 'host' | 'runtime' | 'external';
  statusLabel: string;
  statusTone: StatusTone;
  summary: string;
  publicPart: string;
  notReleased: string[];
  linkedScenarios: string[];
  linkedCapabilities: string[];
  flowSteps: P1FlowStep[];
  boundaryNote: string;
}

export const P1_NODES: P1Node[] = [
  {
    id: 'channel',
    order: '01',
    label: '渠道管理',
    band: 'host',
    statusLabel: 'Local Channel 公开 · 外部渠道未发行',
    statusTone: 'accent',
    summary: '管理消息从哪里进入、回执落在哪里；真实渠道与连接管理属于未发行宿主。',
    publicPart: 'Local Channel 本地回环、确定性 Mock Model 示例与本地回执；不连接真实消息平台。',
    notReleased: [
      '外部消息平台连接、凭据与账号管理',
      '真实发送、限频、重试与送达确认控制台',
      '多渠道路由与渠道健康管理',
    ],
    linkedScenarios: ['订阅与投递', '身份与授权'],
    linkedCapabilities: ['订阅', '投递', '身份与授权'],
    flowSteps: [
      { label: '入口', detail: '本地回环接收合成输入。', availability: '公开可用' },
      { label: '边界', detail: '外部渠道连接与凭据配置不在公开范围。', availability: '未发行' },
      { label: '结果', detail: '本地回执与外部未确认分开标注。', availability: '公开可用' },
    ],
    boundaryNote: '本页不提供连接、发送或配置入口；渠道管理只作为未发行结构节点展示。',
  },
  {
    id: 'desktop-lifecycle',
    order: '02',
    label: '桌面生命周期',
    band: 'host',
    statusLabel: '源码与 Web Console 公开 · 桌面宿主未发行',
    statusTone: 'unknown',
    summary: '桌面外壳、窗口、托盘、启动与更新属于完整管理宿主的一部分，不在当前公开树中。',
    publicPart: '本地 Node.js 运行时、公开 Web Console 工程与离线示例；无安装包或第三方协议端。',
    notReleased: [
      'Electron 桌面壳与安装包',
      '窗口 / 托盘 / 开机启动与后台常驻管理',
      '自动更新、签名与发布通道',
    ],
    linkedScenarios: ['任务与审批', '身份与授权'],
    linkedCapabilities: ['任务', '审批', '身份与授权'],
    flowSteps: [
      { label: '宿主', detail: '当前只提供本地运行时与浏览器 Console。', availability: '公开可用' },
      { label: '壳层', detail: '桌面窗口、托盘与生命周期控制未发行。', availability: '未发行' },
      { label: '更新', detail: '不承诺发布日期或自动更新通道。', availability: '未发行' },
    ],
    boundaryNote: '桌面生命周期节点只是合成结构示意，不表示已包含桌面应用或发布计划。',
  },
  {
    id: 'architecture',
    order: '03',
    label: '模块架构',
    band: 'runtime',
    statusLabel: '共享核心与规则公开 · 管理宿主未发行',
    statusTone: 'accent',
    summary: '把运行、工具、规则、存储与展示拆成可独立导入的模块，再由公开适配器与本地闭环组装。',
    publicPart: '共享核心模块、公开适配器、可独立导入的规则与存储基础、Local Channel 示例。',
    notReleased: [
      '完整管理宿主与统一写控制面',
      '动态插件加载与扩展宿主',
      '跨模块可视化编排与配置发布台',
    ],
    linkedScenarios: ['任务与审批', '订阅与投递', '记忆与成长', '身份与授权'],
    linkedCapabilities: ['任务', '审批', '订阅', '投递', '记忆', '成长', '身份与授权'],
    flowSteps: [
      { label: '共享底座', detail: '核心模块与规则可独立导入。', availability: '公开可用' },
      { label: '公开适配', detail: '本地闭环与 Web Console 演示真实执行边界。', availability: '公开可用' },
      { label: '管理装配', detail: '完整宿主与统一控制面尚未发行。', availability: '未发行' },
    ],
    boundaryNote: '结构图是合成说明，不代表公开版已提供完整管理宿主或所有模块的接线。',
  },
  {
    id: 'agent-workflow',
    order: '04',
    label: 'Agent 工作流',
    band: 'runtime',
    statusLabel: '本地循环公开 · 管理编排未发行',
    statusTone: 'accent',
    summary: '从输入、Prompt 装配、模型调用与工具循环到终态；公开版保留单次本地闭环，不做可视化编排宿主。',
    publicPart: 'createAgent 显式组合、多轮模型/工具循环、预算与取消、终态与调用事实；合成 Local Channel 示例。',
    notReleased: [
      '可视化工作流编排与持久化调度',
      '多 Agent 管理、队列审批与人工节点控制面',
      '跨任务恢复与外部回调宿主',
    ],
    linkedScenarios: ['任务与审批', '记忆与成长'],
    linkedCapabilities: ['任务', '审批', '记忆', '成长'],
    flowSteps: [
      { label: '输入', detail: '公开示例使用合成输入与本地工具。', availability: '公开可用' },
      { label: '执行', detail: '模型/工具循环、预算与取消由共享运行时处理。', availability: '公开可用' },
      { label: '管理', detail: '队列、审批与持久化编排宿主未发行。', availability: '未发行' },
    ],
    boundaryNote: '本页只解释流程结构，不启动 Agent、不提交任务，也不模拟执行成功。',
  },
  {
    id: 'prompt-assembly',
    order: '05',
    label: 'Prompt 装配',
    band: 'runtime',
    statusLabel: '装配与只读预览公开 · 管理宿主未发行',
    statusTone: 'accent',
    summary: '把身份、安全规则、工具协议、动态上下文与参考资料分层装配；管理端版本与分配界面未发行。',
    publicPart: 'composeAgentPromptBundle 分层说明、Console Runtime 固定 Prompt 分层只读预览、上下文注入规则与示例。',
    notReleased: [
      'Prompt 管理宿主的版本编辑、分配与审批流',
      '真实运行快照浏览与跨会话发布控制台',
      '敏感配置、凭据或真实用户 Prompt 的读取入口',
    ],
    linkedScenarios: ['记忆与成长', '订阅与投递'],
    linkedCapabilities: ['记忆', '成长', '订阅', '投递'],
    flowSteps: [
      { label: '固定层', detail: '身份、安全规则、工具协议与输出约束。', availability: '公开可用' },
      { label: '动态段', detail: '记忆与检索以不可信参考数据注入。', availability: '公开可用' },
      { label: '管理层', detail: '版本、分配、审批与编辑宿主未发行。', availability: '未发行' },
    ],
    boundaryNote: '公开版只读展示固定分层与示例；本页不复刻管理界面，也不暗示可保存或发布 Prompt。',
  },
  {
    id: 'model-routing',
    order: '06',
    label: '模型路由与预算',
    band: 'runtime',
    statusLabel: 'Mock 与显式模型端口公开 · 路由治理未发行',
    statusTone: 'accent',
    summary: '公开版可通过显式模型函数或模型端口接入，预算与取消由运行时控制；真实 Provider 管理未发行。',
    publicPart: '确定性 Mock Model、createModelPort 显式模型端口、预算/超时/取消与本地用量估算。',
    notReleased: [
      '真实模型 Provider 配置与凭据管理界面',
      '多模型路由、故障切换、Managed 配置与发布审批',
      '真实账单、配额与在线用量核对',
    ],
    linkedScenarios: ['订阅与投递', '记忆与成长'],
    linkedCapabilities: ['投递', '记忆', '成长'],
    flowSteps: [
      { label: '模型端口', detail: '调用方显式提供模型函数或端口。', availability: '公开可用' },
      { label: '预算控制', detail: '轮次、调用、超时与取消由运行时执行。', availability: '公开可用' },
      { label: '路由治理', detail: '真实 Provider 路由、凭据与管理界面未发行。', availability: '未发行' },
    ],
    boundaryNote: '未连接真实模型；不展示真实凭据或 Provider 配置，也不承诺模型接入时间。',
  },
  {
    id: 'mcp',
    order: '07',
    label: 'MCP 管理',
    band: 'external',
    statusLabel: '纯核心与合成夹具公开 · 连接宿主未发行',
    statusTone: 'accent',
    summary: 'MCP 的配置规范化、执行规则、Schema 度量与结果治理可独立使用；真实连接与管理界面未发行。',
    publicPart: 'MCP 纯核心规则、可选实验夹具与离线测试；不依赖或连接真实外部 MCP 服务。',
    notReleased: [
      'MCP SDK 连接宿主、会话生命周期与动态发现',
      '服务器授权、凭据、健康检查与管理界面',
      '真实外部工具调用与在线调试入口',
    ],
    linkedScenarios: ['任务与审批', '身份与授权'],
    linkedCapabilities: ['任务', '审批', '身份与授权'],
    flowSteps: [
      { label: '纯规则', detail: '配置规范化、执行规则与结果治理可离线使用。', availability: '公开可用' },
      { label: '连接宿主', detail: '真实传输、会话与动态发现未发行。', availability: '未发行' },
      { label: '管理界面', detail: '授权、健康检查与调试入口未发行。', availability: '未发行' },
    ],
    boundaryNote: 'MCP 管理节点仅用于说明边界；本页不提供连接、发现或执行工具的操作。',
  },
];

export const P1_BANDS: Array<{
  id: P1Node['band'];
  label: string;
  caption: string;
}> = [
  { id: 'host', label: '管理入口与宿主', caption: '合成入口；真实渠道与桌面壳未发行' },
  { id: 'runtime', label: '共享运行与装配', caption: '公开基础模块与未发行管理面分层展示' },
  { id: 'external', label: '外部连接边界', caption: '纯核心可独立使用；连接宿主未发行' },
];
