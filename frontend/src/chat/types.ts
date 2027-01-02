// Shared strict TypeScript types for the chat WebKit frontend (`frontend/src/chat/`).
import type { Lang } from "./format";

export type Platform = "ios" | "mac";
export type Screen = "chat" | "artifact" | "file" | "none";

export interface MediaAttachment {
  name?: string;
  mime?: string;
  isImage?: boolean;
  url?: string;
  thumbUrl?: string;
  w?: number;
  h?: number;
}

export interface ToolStep {
  title: string;
  status: string;
}

export interface ToolArtifact {
  relPath: string;
  name: string;
  kind?: string;
  url?: string;
  sessionId?: string;
  requestFeedback?: boolean;
  approved?: boolean;
  updatedAt?: string | number;
  mtime?: string | number;
}

export interface RawBoardPost {
  agent?: string;
  title?: string;
  text?: string;
  seq?: number;
  done?: boolean;
}

export interface ToolInfo {
  name?: string;
  status?: string;
  icon?: string;
  act?: string[];
  verb?: string;
  doing?: string;
  done?: string;
  summary?: string;
  detail?: string;
  secs?: number;
  args?: string;
  output?: string;
  msg?: Record<string, unknown>;
  steps?: ToolStep[];
  artifact?: ToolArtifact;
  member?: Record<string, unknown> | string;
  title?: string;
  post?: string;
  posts?: RawBoardPost[];
  to?: string[];
  channel?: string;
  command?: string;
  running?: boolean;
}

export interface ChatItem {
  message_id?: string;
  messageId?: string;
  id: string;
  ord: number;
  kind: string;
  ts: number;
  text: string;
  waits?: boolean;
  icon?: string;
  title?: string;
  detail?: string;
  act?: string;
  cite?: string;
  sender?: string;
  source?: string;
  event?: string;
  meta?: Record<string, unknown> | null;
  live?: boolean;
  queued?: boolean;
  local?: string;
  conn?: boolean;
  turnStart?: boolean;
  subagent?: boolean;
  behind?: boolean;
  held?: boolean;
  starting?: string;
  startSecs?: number;
  startKind?: string;
  ttft?: number;
  pendingSecs?: number;
  prepSecs?: number;
  msgId?: string;
  media?: MediaAttachment[];
  attachments?: string[];
  tool?: ToolInfo;
}

export interface MemberLook {
  id?: string;
  name?: string;
  label?: string;
  conversation?: string;
  shape?: string;
  color?: string;
  hollow?: boolean;
  pending?: boolean;
  state?: string;
  pose?: string;
  unread?: boolean;
}

export interface AgentRef {
  id: string;
  conv: string;
  label: string;
  look: MemberLook;
  known: boolean;
}

export interface BoardPost {
  id: string;
  dir: string;
  agent?: string;
  to?: string[];
  text?: string;
  title?: string;
  seq?: number;
  ts?: number;
  done?: boolean;
  subagent?: boolean;
}

export interface ProgressStep {
  id: string;
  title: string;
  status: string;
  detail?: string;
  fraction?: number | null;
  done?: number;
  total?: number;
  count?: string;
}

export interface ProgressRow {
  kind: "progress";
  id: string;
  step: ProgressStep;
}

export interface ProgressGroup {
  title?: string;
  steps?: ProgressStep[];
}

export interface ProgressState {
  updated?: number;
  groups?: ProgressGroup[];
}

export interface LiveSummaryEntry {
  seq: number;
  text: string;
}

export interface LiveSummaryState {
  turnId?: string;
  turn_id?: string;
  entries?: LiveSummaryEntry[];
}

export interface QuestionOption {
  id?: string;
  value?: string;
  name?: string;
  label?: string;
  recommended?: boolean;
}

export interface QuestionItem {
  key: string;
  title?: string;
  options?: QuestionOption[];
  multi?: boolean;
  other?: string;
}

export interface QuestionState {
  id: string;
  title?: string;
  options?: QuestionOption[];
  questions?: QuestionItem[];
}

export interface CardReceipt {
  actionId: string;
  label: string;
  doneLabel?: string;
  style?: string;
  ts?: number;
}

export interface AttachedOutput {
  kind?: string;
  ref?: string;
  title?: string;
  w?: number;
  h?: number;
}

export interface WidgetPayload {
  type: "ui-card" | "visualize" | "draft";
  widget_code?: string;
  title?: string;
}

export interface SendPhases {
  session: string | null;
  local: string;
  key: string;
  busy: boolean;
  adopted?: boolean;
  before: Set<string>;
  t0: number;
  sent: number;
  taken: number;
  first: number;
  worked: boolean;
  done: boolean;
  behind?: boolean;
  starting?: string;
  startT0?: number;
  startMs?: number;
  startKind?: string;
  ttft?: number;
  pendingMs?: number;
  prepMs?: number;
  blind?: boolean;
  timedOut?: string;
  copies?: string[];
}

export interface StopState {
  session: string | null;
  at: number;
  opener?: string | null;
  phases: SendPhases | null;
  done: number;
  failed: boolean;
}

export interface PhaseEntry {
  kind: "phase";
  id: string;
  icon: string;
  running: boolean;
  act: string;
  secs: string;
  since?: number;
  error?: boolean;
  quiet?: boolean;
  text?: string;
}

export interface ThoughtLineEntry {
  kind: "thought-line";
  id: string;
  text: string;
  ts: number;
}

export interface SummaryTurnInfo {
  session: string | null;
  working: boolean;
  first?: string;
  last?: string;
  openerIds: string[];
  steps: ChatItem[];
  from?: string;
  start: number;
  reply: boolean;
}

export interface SilentTurnRef {
  from: string;
  sources: ChatItem[];
  ts: number;
}

export interface ChatBlock {
  type: string;
  id: string;
  item?: ChatItem;
  items?: ChatItem[];
  turn?: string;
  explicit?: boolean;
  headId?: string;
  bubbleIdx?: number;
  bubbleCount?: number;
  lastMessage?: boolean;
  refs?: string[];
  msgId?: string;
  card?: Record<string, unknown>;
  decisionIds?: string[];
  newestDecision?: boolean;
  newerMessages?: boolean;
  cardDesign?: Record<string, unknown> | null;
  widget?: WidgetPayload | null;
  widgetFallback?: string;
  receipt?: CardReceipt | null;
  outputs?: AttachedOutput[];
  key?: string;
  replies?: string[];
  posts?: BoardPost[];
  rows?: { post: BoardPost }[];
  artifact?: ToolArtifact;
  steps?: ToolStep[] | number;
  live?: boolean;
  joined?: boolean;
  event?: string;
  text?: string;
  meta?: Record<string, unknown> | null;
  from?: string;
  opener?: string;
  pending?: boolean;
  ts?: number;
  secs?: number;
  md?: string;
  start?: number;
  phases?: SendPhases | null;
  waiting?: boolean;
  rest?: boolean;
  after?: string;
  silent?: SilentTurnRef[];
  errors?: ChatItem[];
  stop?: "stopping" | "stopped" | "failed";
  stopAt?: number;
  stopSecs?: number | null;
  source?: ChatBlock;
  summaryTurn?: SummaryTurnInfo;
  checklist?: ProgressRow[];
  topRows?: ProgressRow[];
  progressRows?: ProgressRow[];
  lastSteps?: { items: ChatItem[]; from?: string };
}

export interface DisplaySettings {
  showEvents: boolean;
  hideRevive: boolean;
  showAgentMessages: boolean;
  textScale?: number;
}

export interface AppState {
  platform: Platform;
  lang: Lang;
  hardwareKeyboard: boolean;
  nativeAnnotator: boolean;
  theme: string;
  screen: Screen;
  sessionId: string | null;
  draftId?: string;
  title: string;
  working: boolean;
  linkDown: boolean;
  refreshing?: boolean;
  closedThrough: string | null;
  question: QuestionState | null;
  readOnly: boolean;
  fillReply?: boolean;
  quickRepliesDisabled?: boolean;
  model: string | null;
  models: unknown[];
  engine?: string;
  members: MemberLook[];
  agentLabels: Record<string, string>;
  agentLooks: Record<string, MemberLook>;
  agentLooksKey?: string;
  artifacts: ToolArtifact[];
  progress: ProgressState | null;
  liveSummary: LiveSummaryState | null;
  look: MemberLook | null;
  backgroundTasks: unknown[];
  artifactKey: string;
  artifact: ToolArtifact | null;
  insetTop: number;
  insetBottom: number;
  topFade: boolean;
  hasOlder: boolean;
  loading: boolean;
  error: string | null;
  itemsMap: Map<string, ChatItem>;
  itemsOrder: ChatItem[];
  display: DisplaySettings;
}

export interface BlockEntry {
  el: HTMLElement;
  sig: string;
  key: string | null;
  text?: string;
  textLength?: number;
  cardSig?: string;
  receiptSig?: string;
  itemIds?: string[];
  kept?: boolean;
  portalId?: string;
}

export interface RenderCtx {
  isLast: boolean;
  since: number | null;
  afterSource: boolean;
}

export interface DockState {
  covers: number;
  keyboard: number;
  panel: number[] | null;
  mask: number;
}

export interface AnsweredQuestionState {
  id: string;
  steps: Set<string>;
  rows: { title: string; answer: string }[];
  done?: boolean;
}
