import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  Clock,
  Coffee,
  Download,
  FileText,
  Heart,
  Layers,
  ListChecks,
  Pencil,
  Plus,
  Printer,
  RotateCcw,
  Radio,
  Send,
  Trash2,
  Share2,
  Sparkles,
  UsersRound,
} from 'lucide-react';
import { isLeader } from '../../auth';
import { canDeleteOwnOpinion, canWriteCanSession } from '../../canRules';
import { forgetMyOpinion, myOpinionIds, rememberMyOpinion } from '../../myOpinionStore';
import { useTenantParts } from '../../tenantParts';
import { readCalendarEvents } from '../../calendarStore';
import { CalendarLink } from './CalendarLink';
import type { CanStepConfig } from '../../canConfig';
import { makeStepId } from '../../canStepsStore';
import { PanelHeader } from '../../components/PanelHeader';
import type { ToastTone } from '../../components/Toast';
import type { AnnounceRef, AnnounceResult } from '../../notificationDelivery';
import { makeActionItemId } from '../../actionItemStore';
import { summarizeCanMeeting } from '../../aiSummarize';
import type {
  ActionItem,
  CalendarMetricEvent,
  CanFollowRoute,
  CanMethod,
  CanOpinion,
  CanResultGroup,
  CanSession,
  CanStage,
  CanStep,
  CurrentUser,
  Identity,
  TeaGroup,
  TeaSession,
  TeaSessionStatus,
  TeamPart,
} from '../../types';

type FollowRoute = CanFollowRoute;

// 취합 프롬프트. 각 Step 안에서만 유사·중복 의견을 병합해 "그 Step의 결론"을 도출하도록 지시한다.
const AI_AGGREGATE_PROMPT =
  '다음은 캔미팅에서 Step(단계)별로 선정된 팀원 의견입니다. ' +
  '각 Step 안에서만(다른 Step과 절대 섞지 말고) 유사·중복 의견을 병합해 그 Step의 결론을 도출해 주세요. ' +
  'Step별로 핵심 결론 1~3개로 간결하게 정리하고, 원문 뉘앙스는 유지하되 없는 내용을 새로 지어내지 마세요.';

// 팀 취합 결과(휘발). aiGroups=AI가 파트 전체를 공통 주제로 종합, perPart=파트(세션)별 원본.
type MergePart = { session: CanSession; groups: CanResultGroup[] };
type MergeResult = { title: string; loading: boolean; aiGroups: CanResultGroup[]; perPart: MergePart[] };

// 취합 표시용 정규화 키(공백 정리·끝 문장부호 제거·소문자화)로 동일/근접 중복을 제거.
const normalizeOpinion = (text: string) =>
  text.trim().replace(/\s+/g, ' ').replace(/[.。!?~\s]+$/u, '').toLowerCase();

// 의견 한 건의 글자 수 상한. 3,000자 한 건이 목록 한 화면을 다 먹고 localStorage 쿼터까지 위협했다.
const OPINION_MAX = 1000;
const IDENTITIES: readonly Identity[] = ['익명', '실명'];

// 긴 의견은 6줄에서 접는다. 줄바꿈은 살린다(예전엔 공백으로 뭉개졌다).
function OpinionText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 240 || text.split('\n').length > 6;
  return (
    <>
      <p className={long && !open ? 'can-opinion-text clamped' : 'can-opinion-text'}>{text}</p>
      {long && (
        <button type="button" className="can-opinion-more" onClick={() => setOpen((v) => !v)}>
          {open ? '접기' : '더 보기'}
        </button>
      )}
    </>
  );
}

// WAI-ARIA radiogroup — 방향키로 옮기고, Tab 은 그룹을 한 칸으로 센다(roving tabindex).
function moveRadio<T extends string>(
  event: KeyboardEvent<HTMLButtonElement>,
  ids: readonly T[],
  current: T,
  pick: (id: T) => void,
) {
  const dir =
    event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
  if (!dir || ids.length === 0) return;
  event.preventDefault();
  const next = (Math.max(0, ids.indexOf(current)) + dir + ids.length) % ids.length;
  pick(ids[next]);
  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
}

const canMethods: CanMethod[] = ['온라인', '오프라인'];

const stageFlow: { id: CanStage; label: string }[] = [
  { id: 'setup', label: '세션 준비' },
  { id: 'collect', label: '의견 수집' },
  { id: 'share', label: '의견 공유' },
  { id: 'select', label: '선정' },
  { id: 'summary', label: '결과' },
];

// 티미팅 공지의 일정 줄 — '2026-10-16(금) 16:00'. 비어 있는 부분은 '미정'으로 채운다.
export const formatTeaSchedule = (date: string, start: string) => {
  const weekday = date ? '일월화수목금토'[new Date(`${date}T00:00:00`).getDay()] : '';
  const day = date ? `${date}(${weekday})` : '날짜 미정';
  return `${day} ${start || '시간 미정'}`;
};

// 슬랙 mrkdwn 의 *굵게* 를 굵게 그린 줄들.
function SlackLines({ text }: { text: string }) {
  return (
    <>
      {text.split('\n').map((line, lineIndex) => (
        <div key={lineIndex}>
          {line
            ? line.split(/(\*[^*\n]+\*)/g).map((part, partIndex) =>
                /^\*[^*]+\*$/.test(part) ? <strong key={partIndex}>{part.slice(1, -1)}</strong> : part,
              )
            : '\u00a0'}
        </div>
      ))}
    </>
  );
}

// 슬랙에 올라갈 공지 카드 미리보기 — api/notify.ts 의 announceCard 와 같은 규칙으로 나눈다:
// 첫 줄은 큰 제목, 첫 빈 줄까지는 세션 정보, 그 뒤는 구분선 아래 그룹 목록.
function SlackAnnouncePreview({ text }: { text: string }) {
  const [head, ...rest] = text.split('\n\n');
  const headLines = head.split('\n');
  const title = (headLines[0] || '이번 티미팅 안내').replace(/\*/g, '');
  const sessionInfo = headLines.slice(1).join('\n');
  const groups = rest.join('\n\n');
  return (
    <div className="tea-confirm-preview">
      <div className="tea-confirm-preview-title">{title}</div>
      {sessionInfo && <SlackLines text={sessionInfo} />}
      {groups && (
        <>
          <hr />
          <SlackLines text={groups} />
        </>
      )}
    </div>
  );
}

const formatSentAt = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// 시작 시간 선택지 — 09:00~18:00, 30분 단위. type="time" 은 빈 값일 때 비활성처럼 보여 select 로 고르게 한다.
const TEA_START_TIMES = Array.from({ length: 19 }, (_, i) => {
  const minutes = 9 * 60 + i * 30;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${minutes % 60 ? '30' : '00'}`;
});

// 티미팅 시작 시간 기억 — 브라우저 저장소가 막혀 있으면 빈 값으로 시작한다.
const readTeaTime = () => {
  try {
    return localStorage.getItem('skgrove:teaTime.start') ?? '';
  } catch {
    return '';
  }
};
const writeTeaTime = (value: string) => {
  try {
    localStorage.setItem('skgrove:teaTime.start', value);
  } catch {
    // 저장 실패는 무시 — 다음에 다시 입력하면 된다.
  }
};

const stageLabelOf = (session: CanSession) => {
  if (session.stage === 'summary' && session.resultSummary.trim().length > 0) return '완료';
  return stageFlow.find((item) => item.id === session.stage)?.label ?? '진행 중';
};

type MeetingsProps = {
  sessions: CanSession[];
  opinions: CanOpinion[];
  selectedId: string | null;
  currentUser: CurrentUser;
  canSteps: CanStepConfig[];
  // 티미팅 그룹 편성에 쓸 현재 팀(테넌트)의 활성 멤버. 예전엔 SK mock(teamRoster)을 썼다.
  members: { name: string; part: string }[];
  onSelectSession: (id: string | null) => void;
  onStartSession: () => void;
  onUpdateSession: (session: CanSession) => void;
  onDeleteSession: (id: string) => void;
  onAddOpinion: (opinion: Omit<CanOpinion, 'id' | 'selected'>) => string;
  onDeleteOpinion: (id: string) => void;
  onToggleOpinion: (id: string) => void;
  onConfirmResult: (sessionId: string, summary: string, groups: CanResultGroup[]) => void;
  onReopenResult: (sessionId: string) => void;
  onApplyFollowUp: (
    sessionId: string,
    data: {
      sessionTopic: string;
      agendaTitles: string[];
      actions: ActionItem[];
      routes: Record<string, FollowRoute>;
      actionMeta: Record<string, { owner: string; due: string }>;
    },
  ) => void;
  onCanStepsChange: (steps: CanStepConfig[]) => void;
  // ===== 티미팅 =====
  teaSessions: TeaSession[];
  teaSessionTypes: string[];
  onAddTeaSession: (session: Omit<TeaSession, 'id' | 'status' | 'memo'>) => void;
  onUpdateTeaStatus: (id: string, status: TeaSessionStatus) => void;
  onToggleTeaLike: (id: string) => void;
  onEditTeaSession: (id: string, patch: { title: string; type: string; desc: string }) => void;
  onDeleteTeaSession: (id: string) => void;
  onSetTeaMemo: (id: string, memo: string) => void;
  onSetTeaHeldAt: (id: string, heldAt: string) => void;
  onTeaTypesChange: (types: string[]) => void;
  onAnnounceToSlack: (text: string) => Promise<AnnounceResult>;
  // 이미 보낸 티미팅 공지 고치기·지우기. 위치를 모르면(이 기능 전 공지) 채널 기록에서 찾는다.
  onUpdateTeaAnnounce: (text: string) => Promise<AnnounceResult>;
  onDeleteTeaAnnounce: () => Promise<AnnounceResult>;
  teaLastAnnounce: AnnounceRef | null;
  // 공지가 실제로 나갈 곳 — 전송 확인창에 보여준다. channelId 가 비면 서버 기본 채널로 간다.
  teaAnnounceTarget: { enabled: boolean; channelId: string };
  onNotifyStatus: (text: string, tone?: ToastTone) => void;
};

type Draft = {
  step: CanStep;
  author: Identity;
  content: string;
};

export function Meetings({
  sessions,
  opinions,
  selectedId,
  currentUser,
  canSteps,
  members,
  onSelectSession,
  onStartSession,
  onUpdateSession,
  onDeleteSession,
  onAddOpinion,
  onDeleteOpinion,
  onToggleOpinion,
  onConfirmResult,
  onReopenResult,
  onApplyFollowUp,
  onCanStepsChange,
  teaSessions,
  teaSessionTypes,
  onAddTeaSession,
  onUpdateTeaStatus,
  onToggleTeaLike,
  onEditTeaSession,
  onDeleteTeaSession,
  onSetTeaMemo,
  onSetTeaHeldAt,
  onTeaTypesChange,
  onAnnounceToSlack,
  onUpdateTeaAnnounce,
  onDeleteTeaAnnounce,
  teaLastAnnounce,
  teaAnnounceTarget,
  onNotifyStatus,
}: MeetingsProps) {
  const teamParts = useTenantParts();
  // '#meetings-tea' 딥링크로 들어오면 티미팅 탭으로 시작.
  const [tab, setTab] = useState<'can' | 'tea'>(
    typeof window !== 'undefined' && window.location.hash.includes('tea') ? 'tea' : 'can',
  );
  useEffect(() => {
    setMyIds(selectedId ? myOpinionIds(currentUser.email, selectedId) : []);
  }, [selectedId, currentUser.email]);

  const [draft, setDraft] = useState<Draft>({
    step: '',
    author: '익명',
    content: '',
  });
  const [listFilter, setListFilter] = useState<string>('all'); // 내 파트 의견 목록의 Step 필터
  const [submitNotice, setSubmitNotice] = useState(''); // 제출 직후 안내(스크린리더에도 읽힌다)
  const contentRef = useRef<HTMLTextAreaElement>(null);
  // 이 브라우저가 기억하는 "내가 낸 의견" id. 익명 보호 때문에 DB 에는 작성자를 남기지 않는다.
  const [myIds, setMyIds] = useState<string[]>([]);
  const [aiGroups, setAiGroups] = useState<{ label: string; points: string[] }[] | null>(null); // Step별 AI 결론(선택)
  const [aiLoading, setAiLoading] = useState(false);
  const [resultMode, setResultMode] = useState<'original' | 'ai'>('original'); // 확정할 결과물 선택
  // 요약을 무엇이 만들었나. 'ai' = LLM 이 돌았다, 'local' = 프록시 미설정·실패로 중복 제거만 했다.
  // 둘은 결과 품질이 크게 다른데 예전에는 화면에 똑같이 'AI요약'으로 보여 구분할 수 없었다.
  const [aiSource, setAiSource] = useState<'ai' | 'local' | null>(null);
  const [view, setView] = useState<{ id: string; stage: CanStage } | null>(null);
  const [followRouting, setFollowRouting] = useState<Record<string, FollowRoute>>({});
  const [followDrafts, setFollowDrafts] = useState<Record<string, { owner: string; due: string }>>({});
  // 티미팅 로컬 상태 (세션 제안은 실명 고정: 누가 제안했는지 알아야 준비를 시킬 수 있으므로)
  const [teaDraft, setTeaDraft] = useState<{ title: string; type: string; desc: string }>({
    title: '',
    type: '',
    desc: '',
  });
  // 파트지수에서 연동해둔 일정을 읽기만 한다. 이 화면은 구글을 부르지 않는다.
  // 마운트 시 한 번 읽는다 — 화면을 보는 동안 localStorage 가 바뀔 일은 없다.
  const [calendarEvents] = useState<CalendarMetricEvent[]>(() => readCalendarEvents());
  const [teaFilter, setTeaFilter] = useState<string>('전체');
  // 제안자 본인이 자기 세션을 인라인 편집 중일 때의 초안. null이면 편집 아님.
  const [teaEdit, setTeaEdit] = useState<{ id: string; title: string; type: string; desc: string } | null>(null);
  const [teaGroups, setTeaGroups] = useState<TeaGroup[] | null>(null);
  const [teaMemoDrafts, setTeaMemoDrafts] = useState<Record<string, string>>({});
  const [teaRoundDate, setTeaRoundDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [teaRoundSessionId, setTeaRoundSessionId] = useState<string>('');
  const [teaGroupCount, setTeaGroupCount] = useState<number>(5);
  // 회차 시작 시간 'HH:MM'. 매번 같은 시간대인 경우가 많아 마지막 선택값을 이 브라우저에 기억한다.
  const [teaStartTime, setTeaStartTime] = useState<string>(() => readTeaTime());
  const [teaCopyNotice, setTeaCopyNotice] = useState<string>('');
  // 슬랙 공지 확인창 — 새로 보내기 / 보낸 공지 고치기 / 보낸 공지 지우기. null 이면 닫힘.
  const [teaAnnounceMode, setTeaAnnounceMode] = useState<'send' | 'update' | 'delete' | null>(null);
  // 슬랙 공지문을 손으로 고친 초안. null이면 날짜·세션·그룹으로 자동 생성한 문구를 쓴다.
  const [teaAnnounceEdit, setTeaAnnounceEdit] = useState<string | null>(null);

  // 회차 구성(날짜·세션·그룹)이 바뀌면 손으로 고친 공지문은 내용이 어긋나므로 자동 생성으로 되돌린다.
  useEffect(() => {
    setTeaAnnounceEdit(null);
  }, [teaRoundDate, teaStartTime, teaRoundSessionId, teaGroups]);

  // ── 캔미팅 팀 취합(완료 세션 결과 병합) — 휘발 상태. 저장하지 않고 화면·인쇄로만. ──
  const [mergeMode, setMergeMode] = useState(false); // 취합 만들기(세션 선택) 화면 여부
  const [mergeSel, setMergeSel] = useState<string[]>([]); // 선택한 완료 세션 id
  const [mergeTitle, setMergeTitle] = useState('');
  const [mergeResult, setMergeResult] = useState<MergeResult | null>(null);

  // 세션 목록에서 세션명(주제·팀명) 인라인 수정. null이면 편집 아님.
  const [editSession, setEditSession] = useState<{ id: string; topic: string; teamName: string } | null>(null);

  // 세션 전환 시 AI 취합 결과·조회 단계·후속 조치 입력값을 초기화 (세션 간 상태 누수 방지)
  useEffect(() => {
    setAiGroups(null);
    setAiLoading(false);
    setResultMode('original');
    setView(null);
    setFollowRouting({});
    setFollowDrafts({});
    // 제출 단계(draft.step)도 비운다. 세션마다 단계 구성이 다를 수 있어, 이전 세션에서 고른
    // 단계 id 가 남으면 현재 세션에 없는 단계로 의견이 제출돼 그룹에서 빠진다. 비우면
    // activeStep 이 이 세션의 첫 단계로 돌아간다(sessionSteps[0]).
    setDraft((prev) => ({ ...prev, step: '' }));
  }, [selectedId]);

  // 티미팅 운영(세션 유형 관리·상태 변경)은 리더 + 커넥셔너.
  // 세션 제안 알림이 '커넥셔너 대행 리더'에게 가는 구조라 커넥셔너가 처리 주체다.
  const isHost = isLeader(currentUser);
  // 캔미팅 진행자 = 리더 그룹(팀리더·파트리더·커넥셔너). 이들은 세션을 생성·진행할 수 있다.
  // (진행자 화면이 열리면 본인 의견 제출 폼은 안 보이는 점은 감수 — 운영 편의를 위해 확장.)
  const isCanHost = isLeader(currentUser);
  // 세션 참여 파트가 아닌 사람은 그 세션을 읽기만 한다(canRules). 의견 제출도, 진행·수정·삭제도 못 한다.
  const isSessionParticipant = (s: CanSession) => canWriteCanSession(currentUser, s);
  const session = sessions.find((item) => item.id === selectedId) ?? null;

  // 이 세션의 단계 구성. setup 을 벗어날 때 얼린 스냅샷(session.steps)을 쓰고, 없으면(옛 데이터)
  // 전역 기본 단계로 폴백한다. 이렇게 해야 전역 단계설정을 나중에 바꿔도 지난 세션은 그때 단계를
  // 그대로 보여준다. 의견 그룹핑도 이 값으로 해야 step id 가 어긋나지 않는다.
  const sessionSteps = session?.steps ?? canSteps;
  // 단계설정 '표시용'. 옛 완료 세션은 스냅샷이 없으니 확정된 결과(resultGroups)의 라벨에서
  // 그때 단계 이름을 복원해 보여준다(그 외 로직은 id 가 맞는 sessionSteps 를 쓴다).
  const configSteps: CanStepConfig[] =
    session?.steps ??
    (session?.resultGroups?.length
      ? session.resultGroups.map((group, index) => ({ id: `result-step-${index}`, label: group.label, hint: '' }))
      : canSteps);

  const stepLabelOf = (id: string) => sessionSteps.find((step) => step.id === id)?.label ?? id;
  const activeStep = draft.step || sessionSteps[0]?.id || '';

  // ── 팀 취합 ──
  // 취합 대상 = 완료된 세션(결과 확정). 같은 주제를 파트별로 진행한 세션들을 여기서 고른다.
  const completedSessions = sessions.filter(
    (s) => s.stage === 'summary' && s.resultSummary.trim().length > 0,
  );
  const selectedOf = (sessionId: string, stepId: string) =>
    opinions.filter((o) => o.sessionId === sessionId && o.selected && o.step === stepId);

  // 취합 결과의 헤더(팀명·시행일시·방법·주제).
  // 팀명은 취합 제목이 아니라 실제 세션들의 팀명을 유지한다.
  const mergeHeaderOf = (m: MergeResult) => {
    // 팀명은 각 세션에 적힌 teamName 그대로(중복 제거). 파트명이 아니라 세션의 팀명을 쓴다.
    const teams = [...new Set(m.perPart.map((p) => p.session.teamName).filter(Boolean))];
    const dates = m.perPart.map((p) => p.session.heldAt).filter(Boolean).sort();
    const heldRange = dates.length
      ? dates[0] === dates[dates.length - 1]
        ? dates[0]
        : `${dates[0]} ~ ${dates[dates.length - 1]}`
      : '';
    const methods = [...new Set(m.perPart.map((p) => p.session.method).filter(Boolean))].join(', ');
    return { teams: teams.join(', '), heldRange, methods, topic: m.perPart[0]?.session.topic || '' };
  };

  const closeMerge = () => {
    setMergeMode(false);
    setMergeResult(null);
    setMergeSel([]);
    setMergeTitle('');
  };

  const runMerge = async () => {
    const chosen = sessions.filter((s) => mergeSel.includes(s.id));
    if (chosen.length < 2) return;
    // Step별로 선택 세션들의 '선정 의견'을 모은다(파트 경계 넘어 종합).
    const rawGroups = canSteps
      .map((step) => ({
        label: step.label,
        points: chosen.flatMap((s) => selectedOf(s.id, step.id).map((o) => o.content)),
      }))
      .filter((g) => g.points.length > 0);
    // 파트(세션)별 원본 — 출처 보존.
    const perPart: MergePart[] = chosen.map((s) => ({
      session: s,
      groups: canSteps
        .map((step) => ({
          label: step.label,
          items: selectedOf(s.id, step.id).map((o) => ({ id: o.id, content: o.content })),
        }))
        .filter((g) => g.items.length > 0),
    }));

    const title = mergeTitle.trim() || '팀 취합';
    setMergeResult({ title, loading: true, aiGroups: [], perPart });
    // 기존 캔미팅 AI 취합을 그대로 재사용. 실패/미설정 시 단순 중복 제거로 폴백.
    const res = await summarizeCanMeeting(AI_AGGREGATE_PROMPT, rawGroups);
    const source =
      res.ok && res.groups
        ? res.groups
        : rawGroups.map((g) => ({ label: g.label, points: [...new Set(g.points.map((p) => p.trim()))] }));
    const aiGroups: CanResultGroup[] = source.map((g) => ({
      label: g.label,
      items: g.points.map((p, i) => ({ id: `${g.label}#${i}`, content: p })),
    }));
    setMergeResult((prev) => (prev ? { ...prev, loading: false, aiGroups } : prev));
  };

  const mergeToText = () => {
    if (!mergeResult) return '';
    const lines = [`[팀 취합] ${mergeResult.title}`, ''];
    lines.push('■ AI 팀 종합');
    mergeResult.aiGroups.forEach((g) => {
      lines.push(`· ${g.label}`);
      g.items.forEach((i) => lines.push(`   - ${i.content}`));
    });
    lines.push('', '■ 파트별 원본');
    mergeResult.perPart.forEach((p) => {
      lines.push(`[${p.session.teamName || p.session.topic || '세션'}]`);
      p.groups.forEach((g) => {
        lines.push(`· ${g.label}`);
        g.items.forEach((i) => lines.push(`   - ${i.content}`));
      });
    });
    return lines.join('\n');
  };
  const copyMerge = async () => {
    try {
      await navigator.clipboard.writeText(mergeToText());
      onNotifyStatus('취합 결과를 복사했어요.', 'ok');
    } catch {
      onNotifyStatus('복사에 실패했어요.', 'error');
    }
  };

  // 세션별 의견/선정 수를 1회 스캔으로 집계 (목록 카드에서 재사용)
  const opinionCountBySession = opinions.reduce((acc, opinion) => {
    const entry = acc.get(opinion.sessionId) ?? { total: 0, picked: 0 };
    entry.total += 1;
    if (opinion.selected) entry.picked += 1;
    acc.set(opinion.sessionId, entry);
    return acc;
  }, new Map<string, { total: number; picked: number }>());

  const authorLabel = (opinion: CanOpinion) =>
    opinion.author === '실명' && opinion.authorName ? opinion.authorName : '익명';

  // 단계 편집은 '이 세션'에 저장한다(지난 세션엔 영향 없음). 동시에 전역 기본 단계도 갱신해
  // 다음 새 세션이 이 구성을 기본값으로 시작하게 한다. setup 중에만 열리는 편집이다.
  const setSessionSteps = (next: CanStepConfig[]) => {
    if (session) onUpdateSession({ ...session, steps: next });
    onCanStepsChange(next);
  };
  const patchStep = (id: string, patch: Partial<CanStepConfig>) =>
    setSessionSteps(sessionSteps.map((step) => (step.id === id ? { ...step, ...patch } : step)));
  const addStep = () =>
    setSessionSteps([...sessionSteps, { id: makeStepId(), label: `Step ${sessionSteps.length + 1} · 새 단계`, hint: '' }]);
  const removeStep = (id: string) => setSessionSteps(sessionSteps.filter((step) => step.id !== id));
  const moveStep = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= sessionSteps.length) return;
    const next = [...sessionSteps];
    [next[index], next[target]] = [next[target], next[index]];
    setSessionSteps(next);
  };

  // ===== 티미팅 헬퍼 =====
  const patchTeaType = (index: number, value: string) =>
    onTeaTypesChange(teaSessionTypes.map((type, i) => (i === index ? value : type)));
  const addTeaType = () => onTeaTypesChange([...teaSessionTypes, `새 유형 ${teaSessionTypes.length + 1}`]);
  const removeTeaType = (index: number) => onTeaTypesChange(teaSessionTypes.filter((_, i) => i !== index));
  // 파트를 섞어 그룹 편성 (SKSOOP-70): 실제 파트별로 셔플 후 라운드로빈 배정 → 각 조에 파트가 고루 섞임
  const formTeaGroups = () => {
    setTeaCopyNotice(''); // 그룹이 바뀌면 이전 복사 안내는 무효
    const count = Math.min(Math.max(2, teaGroupCount), members.length);
    const groups: TeaGroup[] = Array.from({ length: count }, (_, index) => ({
      name: `${index + 1}조`,
      members: [],
    }));
    const parts = Array.from(new Set(members.map((member) => member.part)));
    let cursor = 0;
    parts.forEach((part) => {
      members
        .filter((member) => member.part === part)
        .sort(() => Math.random() - 0.5)
        .forEach((member) => {
          groups[cursor % count].members.push(member);
          cursor += 1;
        });
    });
    setTeaGroups(groups);
  };

  return (
    <section className="screen can-screen">
      <div className="can-tabs">
        <button className={tab === 'can' ? 'selected' : ''} onClick={() => setTab('can')}>
          <UsersRound size={16} />
          캔미팅
        </button>
        <button className={tab === 'tea' ? 'selected' : ''} onClick={() => setTab('tea')}>
          <Coffee size={16} />
          티미팅
        </button>
      </div>

      {tab === 'can' && (
        <div className="can-flow">
          {/* ===== 세션 목록 ===== */}
          {/* 팀 취합 결과(휘발) */}
          {!session && mergeResult && (
            <section className="panel can-merge">
              <div className="can-session-head">
                <div>
                  <h2>{mergeResult.title}</h2>
                  <p className="can-hint">팀 취합 · 완료 세션 {mergeResult.perPart.length}개를 팀 단위로 합쳤어요.</p>
                </div>
                <button className="secondary-button" onClick={closeMerge}>
                  닫기
                </button>
              </div>
              {mergeResult.loading ? (
                <p className="can-hint">AI가 파트별 결과를 종합하는 중…</p>
              ) : (
                <>
                  <div className="can-template">
                    <div className="can-template-title">Can Meeting 결과 정리 · 팀 취합</div>
                    <table className="can-template-head">
                      <tbody>
                        <tr>
                          <th>팀명</th>
                          <td>{mergeHeaderOf(mergeResult).teams || '—'}</td>
                          <th>참석자</th>
                          <td>각 파트 전원</td>
                        </tr>
                        <tr>
                          <th>시행일시</th>
                          <td>{mergeHeaderOf(mergeResult).heldRange || '—'}</td>
                          <th>방법</th>
                          <td>{mergeHeaderOf(mergeResult).methods || '—'}</td>
                        </tr>
                        <tr>
                          <th>주제</th>
                          <td colSpan={3}>{mergeHeaderOf(mergeResult).topic || '—'}</td>
                        </tr>
                      </tbody>
                    </table>
                    <table className="can-template-steps">
                      <tbody>
                        {mergeResult.aiGroups.map((group, gi) => (
                          <tr key={`${group.label}-${gi}`}>
                            <th>{group.label}</th>
                            <td>
                              <ul>
                                {group.items.map((item) => (
                                  <li key={item.id}>{item.content}</li>
                                ))}
                              </ul>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <details className="can-merge-parts">
                    <summary>파트별 원본 ({mergeResult.perPart.length})</summary>
                    {mergeResult.perPart.map((p) => (
                      <div className="can-merge-part" key={p.session.id}>
                        <h4>{p.session.parts?.length ? p.session.parts.join(', ') : p.session.teamName || '세션'}</h4>
                        {p.groups.map((g) => (
                          <div className="can-merge-group" key={g.label}>
                            <strong>{g.label}</strong>
                            <ul>
                              {g.items.map((i) => (
                                <li key={i.id}>{i.content}</li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                    ))}
                  </details>
                  <div className="can-result-actions">
                    <button className="secondary-button" onClick={copyMerge}>
                      복사
                    </button>
                    <button className="secondary-button" onClick={() => window.print()}>
                      <Printer size={16} />
                      인쇄 · PDF 저장
                    </button>
                  </div>
                </>
              )}
            </section>
          )}

          {/* 팀 취합 만들기 — 완료 세션 다중 선택 */}
          {!session && !mergeResult && mergeMode && (
            <section className="panel can-merge">
              <div className="can-session-head">
                <div>
                  <h2>팀 취합 만들기</h2>
                  <p className="can-hint">같은 주제를 파트별로 진행한 완료 세션들을 골라 팀 단위로 합칩니다.</p>
                </div>
                <button className="secondary-button" onClick={closeMerge}>
                  취소
                </button>
              </div>
              <label>
                취합 제목
                <input
                  value={mergeTitle}
                  placeholder="예) 회의문화 개선 — 팀 종합"
                  onChange={(e) => setMergeTitle(e.target.value)}
                />
              </label>
              <div className="can-merge-list">
                {completedSessions.length === 0 && <p className="can-empty">취합할 완료된 세션이 없어요.</p>}
                {completedSessions.map((s) => {
                  const on = mergeSel.includes(s.id);
                  const picked = opinions.filter((o) => o.sessionId === s.id && o.selected).length;
                  return (
                    <label className={`can-merge-pick${on ? ' on' : ''}`} key={s.id}>
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() =>
                          setMergeSel((prev) => (on ? prev.filter((x) => x !== s.id) : [...prev, s.id]))
                        }
                      />
                      <span>
                        <strong>{s.topic || '(제목 미정)'}</strong>
                        <em>
                          {s.teamName || '팀 미정'} · 선정 {picked}건
                        </em>
                      </span>
                    </label>
                  );
                })}
              </div>
              <button className="primary-button wide" disabled={mergeSel.length < 2} onClick={runMerge}>
                {mergeSel.length < 2 ? '2개 이상 선택하세요' : `${mergeSel.length}개 세션 취합하기`}
              </button>
            </section>
          )}

          {!session && !mergeResult && !mergeMode && (
            /* 다른 화면과 같은 흰 카드 박스(.panel) 안에 둔다. 없으면 목록이 흰
               배경에 그대로 얹혀 경계가 사라진다. */
            <section className="panel can-list-panel">
              <div className="can-session-head">
                <div>
                  <h2>캔미팅 세션</h2>
                  <p className="can-hint">분기마다 진행되는 캔미팅을 모아봅니다.</p>
                </div>
                {isCanHost && (
                  <div className="can-head-actions">
                    <button
                      className="secondary-button"
                      onClick={() => {
                        setMergeSel([]);
                        setMergeTitle('');
                        setMergeMode(true);
                      }}
                    >
                      <Layers size={16} />
                      팀 취합
                    </button>
                    <button className="primary-button" onClick={onStartSession}>
                      <Plus size={18} />
                      신규 캔미팅 시작
                    </button>
                  </div>
                )}
              </div>
              {/*
                인스타 '예정된 라이브' 문법. 캔미팅은 시각이 정해져 있고 그 자리에
                모여야 하는 일이라 라이브와 성질이 같다. 아직 안 끝난 것은 링을
                칠하고, 끝난 것은 회색으로 둔다 — 스토리에서 본 것과 안 본 것을
                가르는 방식과 같다.
              */}
              <div className="ig-lives">
                {sessions.length === 0 && <p className="can-empty">아직 진행된 캔미팅이 없습니다.</p>}
                {sessions.map((item) => {
                  const { total: count, picked } = opinionCountBySession.get(item.id) ?? { total: 0, picked: 0 };
                  const done = item.stage === 'summary' && item.resultSummary.trim().length > 0;
                  // 세션명 인라인 편집 중
                  if (editSession?.id === item.id) {
                    const saveEdit = () => {
                      onUpdateSession({ ...item, topic: editSession.topic.trim(), teamName: editSession.teamName.trim() });
                      setEditSession(null);
                      onNotifyStatus('세션명을 수정했어요.', 'ok');
                    };
                    return (
                      <div className="ig-live editing" key={item.id}>
                        <div className="ig-live-edit">
                          <input
                            className="ig-live-edit-input"
                            value={editSession.topic}
                            placeholder="세션명(주제)"
                            autoFocus
                            onChange={(e) => setEditSession({ ...editSession, topic: e.target.value })}
                            onKeyDown={(e) => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditSession(null); }}
                          />
                          <input
                            className="ig-live-edit-input"
                            value={editSession.teamName}
                            placeholder="팀명"
                            onChange={(e) => setEditSession({ ...editSession, teamName: e.target.value })}
                            onKeyDown={(e) => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditSession(null); }}
                          />
                          <div className="ig-live-edit-actions">
                            <button className="primary-button" type="button" onClick={saveEdit}>저장</button>
                            <button className="secondary-button" type="button" onClick={() => setEditSession(null)}>취소</button>
                          </div>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div className="ig-live" key={item.id}>
                      <button className="ig-live-main" onClick={() => onSelectSession(item.id)} type="button">
                        <span className={done ? 'ig-ring seen' : 'ig-ring'}>
                          <span className="ig-thumb">
                            <Radio size={22} strokeWidth={1.6} />
                          </span>
                        </span>
                        <span className="ig-live-body">
                          <b>{item.topic || '(제목 미정)'}</b>
                          <span>
                            {item.teamName || '팀 미정'} · {item.heldAt ? item.heldAt.replace('T', ' ') : '일시 미정'}
                          </span>
                          <em>
                            의견 {count} · 선정 {picked}
                          </em>
                          {/* dev 에서 들어온 '캘린더에서 확인됨' 줄. 라이브 행으로 바꾸면서
                              빠뜨리면 캘린더 대조 결과를 볼 자리가 사라진다. */}
                          <CalendarLink
                            session={{ heldAt: item.heldAt, title: item.topic, type: '캔미팅' }}
                            events={calendarEvents}
                          />
                        </span>
                        <span className={done ? 'ig-live-badge done' : 'ig-live-badge'}>{stageLabelOf(item)}</span>
                      </button>
                      {/* 수정·삭제는 리더 그룹(팀리더·파트리더·커넥셔너)만 — 세션 생성 권한과 동일.
                          단, 다른 파트의 세션은 손대지 못한다(준비 단계는 예외). */}
                      {isCanHost && isSessionParticipant(item) && (
                        <div className="ig-live-actions">
                          <button
                            className="ig-live-act"
                            type="button"
                            title="세션명 수정"
                            onClick={() => setEditSession({ id: item.id, topic: item.topic, teamName: item.teamName })}
                          >
                            <Pencil size={15} />
                          </button>
                          <button
                            className="ig-live-act danger"
                            type="button"
                            title="세션 삭제"
                            onClick={() => {
                              if (window.confirm('이 캔미팅 세션을 삭제할까요? 제출된 의견도 함께 삭제됩니다.')) onDeleteSession(item.id);
                            }}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* ===== 세션 상세 ===== */}
          {session &&
            (() => {
              const liveStage = session.stage;
              const currentIndex = stageFlow.findIndex((item) => item.id === liveStage);
              // 조회 중 단계: 지나간 단계를 눌러 열람(읽기전용). 없으면 실제 진행 단계.
              const stage = view && view.id === session.id ? view.stage : liveStage;
              const stageIndex = stageFlow.findIndex((item) => item.id === stage);
              const isParticipant = isSessionParticipant(session);
              const isLive = stage === liveStage && isParticipant;
              const sessionOpinions = opinions.filter((opinion) => opinion.sessionId === session.id);
              const selectedOpinions = sessionOpinions.filter((opinion) => opinion.selected);
              const myOpinions = sessionOpinions.filter((opinion) => opinion.part === currentUser.part);
              // 최신이 위. 제출 직후 "어디 붙었지"를 없앤다(로드 순서는 canStore 가 id 로 고정).
              const shownOpinions = (listFilter === 'all' ? myOpinions : myOpinions.filter((o) => o.step === listFilter))
                .slice()
                .reverse();
              const confirmed = session.resultSummary.trim().length > 0;

              const setStage = (next: CanStage) => {
                onUpdateSession({ ...session, stage: next });
                setView(null);
              };
              const viewStage = (target: CanStage) => setView({ id: session.id, stage: target });

              const togglePart = (part: TeamPart) => {
                const has = session.parts.includes(part);
                const nextParts = has
                  ? session.parts.filter((item) => item !== part)
                  : [...session.parts, part];
                onUpdateSession({ ...session, parts: nextParts });
              };

              const submitOpinion = () => {
                const content = draft.content.trim();
                if (!content) return;
                // 같은 Step 에 같은 문장이 이미 있으면 막는다 — 익명 제출은 두 카드를 구분할 방법이 없다.
                const key = normalizeOpinion(content);
                if (myOpinions.some((o) => o.step === activeStep && normalizeOpinion(o.content) === key)) {
                  onNotifyStatus('같은 내용이 이미 제출되어 있어요.', 'error');
                  return;
                }
                const onAddOpinionResult = onAddOpinion({
                  sessionId: session.id,
                  part: currentUser.part,
                  step: activeStep,
                  content,
                  author: draft.author,
                  authorName: draft.author === '실명' ? currentUser.name : '',
                });
                const newId = onAddOpinionResult;
                if (newId) {
                  rememberMyOpinion(currentUser.email, session.id, newId);
                  setMyIds((prev) => [...prev, newId]);
                }
                setDraft({ ...draft, content: '' });
                setSubmitNotice(`${stepLabelOf(activeStep)}에 제출했어요. 목록 맨 위에 추가됐어요.`);
                // 제출 버튼은 내용이 비면 disabled 가 되어 포커스가 body 로 떨어진다. 입력창으로 되돌린다.
                contentRef.current?.focus();
              };

              const reopenResult = () => {
                const warning = session.followUp
                  ? '확정을 풀고 다시 정리할까요?\n이미 안건·액션아이템으로 내보낸 항목은 그대로 남고, 다시 확정해도 또 만들어지지 않아요.'
                  : '확정을 풀고 다시 정리할까요? AI 요약을 다시 돌릴 수 있어요.';
                if (!window.confirm(warning)) return;
                onReopenResult(session.id);
                setAiGroups(null);
                setAiSource(null);
                setResultMode('original');
                onNotifyStatus('확정을 풀었어요. 다시 정리할 수 있어요.', 'ok');
              };

              const confirmResult = () => {
                onConfirmResult(session.id, buildResultText() || session.resultSummary, liveGroups);
              };

              // 후속 조치: 선정 의견을 항목별로 안건/액션/생략 라우팅
              const routeOf = (id: string): FollowRoute => followRouting[id] ?? 'skip';
              const setRoute = (id: string, route: FollowRoute) =>
                setFollowRouting((prev) => ({ ...prev, [id]: route }));
              const followDraftOf = (id: string) => followDrafts[id] ?? { owner: '', due: '' };
              const setFollowDraft = (id: string, patch: Partial<{ owner: string; due: string }>) =>
                setFollowDrafts((prev) => ({ ...prev, [id]: { ...followDraftOf(id), ...patch } }));
              const applyFollowUp = () => {
                const routes: Record<string, FollowRoute> = {};
                const actionMeta: Record<string, { owner: string; due: string }> = {};
                resultItems.forEach((item) => {
                  const route = routeOf(item.id);
                  routes[item.id] = route;
                  if (route === 'action') {
                    const d = followDraftOf(item.id);
                    actionMeta[item.id] = { owner: d.owner.trim(), due: d.due.trim() };
                  }
                });
                const agendaTitles = resultItems.filter((item) => routes[item.id] === 'agenda').map((item) => item.content);
                const actions: ActionItem[] = resultItems
                  .filter((item) => routes[item.id] === 'action')
                  .map((item) => {
                    const m = actionMeta[item.id];
                    return {
                      id: makeActionItemId(),
                      title: item.content,
                      owner: m.owner || '미정',
                      // 기한 입력은 type="date"라 그대로 'YYYY-MM-DD'. 비면 미정으로 둔다.
                      due: m.due || '',
                      status: '대기',
                      sourceKind: '캔미팅',
                      sourceId: session.id,
                      sourceLabel: `캔미팅 · ${session.topic}`,
                      createdAt: new Date().toISOString().slice(0, 10),
                      outcome: '',
                      reviewReason: '',
                    };
                  });
                if (agendaTitles.length === 0 && actions.length === 0) return;
                onApplyFollowUp(session.id, { sessionTopic: session.topic, agendaTitles, actions, routes, actionMeta });
              };
              const followUp = session.followUp;

              // 후속 라우팅 결과 조회 (참여자·확정 후 공통, 확정 결과물 item id 기준)
              const followRouteOf = (id: string): FollowRoute | null =>
                followUp ? followUp.routes[id] ?? 'skip' : null;
              const followActionMeta = (id: string) => followUp?.actionMeta[id] ?? null;
              const followCount = (route: FollowRoute) =>
                followUp ? Object.values(followUp.routes).filter((r) => r === route).length : 0;
              const routeLabel: Record<FollowRoute, string> = { agenda: '안건', action: '액션', skip: '생략' };

              // 선정 의견을 단계별로 묶은 구조 (결과 템플릿 소스)
              const stepGroups = sessionSteps
                .map((step) => ({
                  step,
                  items: selectedOpinions.filter((opinion) => opinion.step === step.id),
                }))
                .filter((group) => group.items.length > 0);
              // 참석자: 팀 전원으로 적는다. 캔미팅 의견은 익명 제출이 가능해서
              // 참여자 이름을 낱낱이 적으면 익명으로 낸 사람이 드러난다(실명 제출자만
              // 뽑으면 김승현 한 명처럼 반쪽만 나오기도 한다). 팀 단위로만 기재한다.
              const participants = session.teamName ? `${session.teamName} 전원` : '팀 전원';

              // AI 취합 입력용(선정 의견을 Step별 문자열로).
              const rawGroups = stepGroups.map((group) => ({
                label: group.step.label,
                points: group.items.map((opinion) => opinion.content.trim()),
              }));
              // Step별 AI 결론(선택). label 매칭 → 없으면 같은 순서로 폴백.
              const conclusionFor = (index: number, label: string): string[] =>
                aiGroups ? (aiGroups.find((group) => group.label === label) ?? aiGroups[index])?.points ?? [] : [];

              // 결과물 두 버전을 동일한 {label, items:[{id, content}]} 형태로. Step 골격은 항상 동일, 항목만 다름.
              const originalGroups: CanResultGroup[] = stepGroups.map((group) => ({
                label: group.step.label,
                items: group.items.map((opinion) => ({ id: opinion.id, content: opinion.content })),
              }));
              const aiConclusionGroups: CanResultGroup[] | null = aiGroups
                ? stepGroups.map((group, index) => ({
                    label: group.step.label,
                    items: conclusionFor(index, group.step.label).map((point, i) => ({
                      id: `${group.step.id}#${i}`,
                      content: point,
                    })),
                  }))
                : null;
              const liveGroups: CanResultGroup[] =
                resultMode === 'ai' && aiConclusionGroups ? aiConclusionGroups : originalGroups;
              // 확정 후엔 세션에 얼린 resultGroups를, 확정 전엔 토글 선택본(liveGroups)을 단일 소스로 쓴다.
              const resultGroups: CanResultGroup[] = session.resultGroups ?? liveGroups;
              const resultItems = resultGroups.flatMap((group) =>
                group.items.map((item) => ({ ...item, stepLabel: group.label })),
              );

              // 액션으로 라우팅된 항목은 담당·기한 필수, 최소 1건 라우팅 필요 (확정 결과물 항목 기준)
              const routedCount = resultItems.filter((item) => routeOf(item.id) !== 'skip').length;
              const actionItemsIncomplete = resultItems.some((item) => {
                if (routeOf(item.id) !== 'action') return false;
                const d = followDraftOf(item.id);
                return !d.owner.trim() || !d.due.trim();
              });
              const applyDisabled = routedCount === 0 || actionItemsIncomplete;

              // 확정 저장용 요약 텍스트(확정 결과물 기준). 'done' 센티넬 대신 이 내용을 저장.
              const buildResultText = () =>
                liveGroups
                  .map((group) => [`[${group.label}]`, ...group.items.map((item) => `· ${item.content}`)].join('\n'))
                  .join('\n\n');

              // 정규화 키로 동일/근접 중복 제거 (로컬 폴백용).
              const dedupPoints = (points: string[]): string[] => {
                const seen = new Set<string>();
                return points.filter((point) => {
                  const key = normalizeOpinion(point);
                  if (!key || seen.has(key)) return false;
                  seen.add(key);
                  return true;
                });
              };

              // AI 취합: 오픈라우터(LLM)로 유사·중복 의견을 병합. 미연동/실패 시 로컬 중복 제거로 폴백.
              const runAiAggregate = async () => {
                const localGroups = rawGroups.map((group) => ({
                  label: group.label,
                  points: dedupPoints(group.points),
                }));
                setAiLoading(true);
                try {
                  const result = await summarizeCanMeeting(AI_AGGREGATE_PROMPT, rawGroups);
                  const usedAi = result.ok && !!result.groups?.length;
                  setAiGroups(usedAi ? result.groups! : localGroups);
                  setAiSource(usedAi ? 'ai' : 'local');
                  if (!usedAi) {
                    onNotifyStatus('AI 요약을 받지 못해 중복만 정리했어요. 원문을 확인해주세요.', 'error');
                  }
                } finally {
                  setAiLoading(false);
                  setResultMode('ai'); // 요약 실행 후 AI 결과를 확정 후보로 전환(토글로 원문 복귀 가능)
                }
              };

              const resultTemplate = () => (
                <div className="can-template">
                  <div className="can-template-title">Can Meeting 결과 정리</div>
                  <table className="can-template-head">
                    <tbody>
                      <tr>
                        <th>팀명</th>
                        <td>{session.teamName || '—'}</td>
                        <th>참석자</th>
                        <td>{participants}</td>
                      </tr>
                      <tr>
                        <th>시행일시</th>
                        <td>{session.heldAt || '—'}</td>
                        <th>방법</th>
                        <td>{session.method}</td>
                      </tr>
                      <tr>
                        <th>주제</th>
                        <td colSpan={3}>{session.topic || '—'}</td>
                      </tr>
                    </tbody>
                  </table>
                  <table className="can-template-steps">
                    <tbody>
                      {resultGroups.map((group, groupIndex) => (
                        <tr key={`${group.label}-${groupIndex}`}>
                          <th>{group.label}</th>
                          <td>
                            <ul>
                              {group.items.map((item) => (
                                <li key={item.id}>{item.content}</li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );

              const waitingCard = (title: string, desc: string) => (
                <div className="panel can-waiting">
                  <Clock size={26} />
                  <strong>{title}</strong>
                  <p>{desc}</p>
                  <div className="can-topic-preview">
                    <span className="can-badge">안건</span>
                    {session.topic || '(안건 미정)'}
                  </div>
                </div>
              );

              const removeMyOpinion = (opinion: CanOpinion) => {
                if (!window.confirm('이 의견을 삭제할까요? 되돌릴 수 없어요.')) return;
                onDeleteOpinion(opinion.id);
                forgetMyOpinion(currentUser.email, session.id, opinion.id);
                setMyIds((prev) => prev.filter((id) => id !== opinion.id));
                onNotifyStatus('의견을 삭제했어요.', 'ok');
              };

              const opinionCard = (opinion: CanOpinion) => (
                <article className="can-opinion" key={opinion.id}>
                  <div className="can-opinion-top">
                    <span className="can-badge">{stepLabelOf(opinion.step)}</span>
                    <small>{authorLabel(opinion)}</small>
                    {canDeleteOwnOpinion(currentUser, opinion, session, myIds) && (
                      <button
                        type="button"
                        className="can-opinion-del"
                        title="내 의견 삭제"
                        aria-label="내 의견 삭제"
                        onClick={() => removeMyOpinion(opinion)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                  <OpinionText text={opinion.content} />
                </article>
              );

              // 파트 컬럼 안에서 다시 Step별로 묶어 보여준다(뒤섞임 방지). Step 순서는 canSteps 기준.
              // 참여 파트 + '실제로 의견이 들어온 파트'. session.parts 만 돌면 참여 파트 밖에서 들어온
              // 의견이 총계에는 잡히는데 화면에는 안 나와, 카운트와 목록이 어긋나 혼란스러웠다.
              const columnParts = [...new Set([...session.parts, ...sessionOpinions.map((o) => o.part)])];
              const partColumns = () => (
                <div className="can-part-columns">
                  {columnParts.map((part) => {
                    const partOpinions = sessionOpinions.filter((opinion) => opinion.part === part);
                    const known = new Set(sessionSteps.map((step) => step.id));
                    const groups = [
                      ...sessionSteps.map((step) => ({
                        key: step.id,
                        label: step.label,
                        items: partOpinions.filter((opinion) => opinion.step === step.id),
                      })),
                      // 단계를 지우면 그 의견이 어느 그룹에도 못 들어가 통째로 사라졌다. 따로 모아 보여준다.
                      { key: '__orphan', label: '기타 (삭제된 단계)', items: partOpinions.filter((o) => !known.has(o.step)) },
                    ].filter((group) => group.items.length > 0);
                    return (
                      <div className="can-part-column" key={part}>
                        <h3>
                          {part}
                          {!session.parts.includes(part) && <span className="can-badge subtle">참여 파트 아님</span>}{' '}
                          <span>{partOpinions.length}</span>
                        </h3>
                        {partOpinions.length === 0 && <p className="can-empty">해당 의견 없음</p>}
                        {groups.map((group) => (
                          <div className="can-step-group" key={group.key}>
                            <h4 className="can-step-group-title">{group.label}</h4>
                            {group.items.map((opinion) => (
                              <article className="can-opinion" key={opinion.id}>
                                <div className="can-opinion-top">
                                  <small>{authorLabel(opinion)}</small>
                                </div>
                                <OpinionText text={opinion.content} />
                              </article>
                            ))}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              );

              return (
                <>
                  <div className="can-detail-bar">
                    <button className="can-back" onClick={() => onSelectSession(null)}>
                      <ChevronLeft size={16} />
                      세션 목록
                    </button>
                    <span className="can-badge">{session.teamName || '팀 미정'}</span>
                    <strong className="can-detail-topic">{session.topic || '새 캔미팅'}</strong>
                  </div>

                  <ol className="can-stepper">
                    {stageFlow.map((item, index) => {
                      const viewable = index <= currentIndex;
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            disabled={!viewable}
                            onClick={() => viewStage(item.id)}
                            className={`can-step ${index === stageIndex ? 'active' : ''} ${
                              index < currentIndex ? 'done' : ''
                            } ${viewable ? 'clickable' : ''}`}
                          >
                            <span>{index + 1}</span>
                            <strong>{item.label}</strong>
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                  {!isParticipant && (
                    <div className="can-readonly-bar">
                      {session.parts.join(', ')} 파트의 세션이에요. 다른 파트는 읽기만 할 수 있어요.
                    </div>
                  )}
                  {isParticipant && !isLive && (
                    <div className="can-readonly-bar">
                      지나간 단계를 조회 중입니다 (읽기 전용).
                      <button className="can-back" onClick={() => setView(null)}>
                        현재 단계로
                      </button>
                    </div>
                  )}

                  {/* 진행자 뷰 */}
                  {isCanHost && stage === 'setup' && (
                    <div className="panel form-panel">
                      <PanelHeader icon={FileText} title="① 세션 준비 (진행자)" />
                      <p className="can-hint">
                        캔미팅 결과 정리용 템플릿 헤더를 입력합니다. (팀장 Talk로 조직 목표·현황 공유 후 진행)
                      </p>
                      <div className="can-header-grid">
                        <label>
                          팀명
                          <input
                            value={session.teamName}
                            placeholder="예: AI ITS혁신팀"
                            disabled={!isLive}
                            onChange={(event) => onUpdateSession({ ...session, teamName: event.target.value })}
                          />
                        </label>
                        <label>
                          시행일시
                          <input
                            type="date"
                            value={session.heldAt}
                            disabled={!isLive}
                            onChange={(event) => onUpdateSession({ ...session, heldAt: event.target.value })}
                          />
                        </label>
                        <label>
                          방법
                          <div className="segmented">
                            {canMethods.map((method) => (
                              <button
                                key={method}
                                className={session.method === method ? 'selected' : ''}
                                disabled={!isLive}
                                onClick={() => onUpdateSession({ ...session, method })}
                              >
                                {method}
                              </button>
                            ))}
                          </div>
                        </label>
                      </div>
                      <label>
                        주제 (Being AX 장애요인 · 실천방안)
                        <textarea
                          value={session.topic}
                          placeholder="예) 팀 목표-개인 목표 간 Alignment 저해 요인 도출"
                          disabled={!isLive}
                          onChange={(event) => onUpdateSession({ ...session, topic: event.target.value })}
                        />
                      </label>
                      <label>
                        참여 파트
                        <div className="can-part-picker">
                          {teamParts.map((part) => (
                            <button
                              key={part}
                              className={session.parts.includes(part) ? 'selected' : ''}
                              disabled={!isLive}
                              onClick={() => togglePart(part)}
                            >
                              {part}
                            </button>
                          ))}
                        </div>
                      </label>

                      <label>
                        캔미팅 단계 설정
                        <div className="can-step-editor">
                          <p className="can-hint can-step-editor-hint">
                            단계 이름·설명을 바꾸거나 추가/삭제/순서를 변경합니다. 바꾼 내용은 이 캔미팅에 저장되고(지난
                            캔미팅엔 영향 없음) 다음 새 캔미팅의 기본값으로 쓰입니다. 이미 제출된 의견은 유지됩니다.
                          </p>
                          {configSteps.map((step, index) => (
                            <div className="can-step-row" key={step.id}>
                              <input
                                value={step.label}
                                placeholder="단계 이름"
                                disabled={!isLive}
                                onChange={(event) => patchStep(step.id, { label: event.target.value })}
                              />
                              <input
                                value={step.hint}
                                placeholder="설명 (선택)"
                                disabled={!isLive}
                                onChange={(event) => patchStep(step.id, { hint: event.target.value })}
                              />
                              <div className="can-step-row-actions">
                                <button
                                  className="icon-button"
                                  disabled={!isLive || index === 0}
                                  onClick={() => moveStep(index, -1)}
                                >
                                  ↑
                                </button>
                                <button
                                  className="icon-button"
                                  disabled={!isLive || index === configSteps.length - 1}
                                  onClick={() => moveStep(index, 1)}
                                >
                                  ↓
                                </button>
                                <button
                                  className="secondary-button"
                                  disabled={!isLive || configSteps.length <= 1}
                                  onClick={() => removeStep(step.id)}
                                >
                                  삭제
                                </button>
                              </div>
                            </div>
                          ))}
                          {isLive && (
                            <button className="secondary-button" onClick={addStep}>
                              <Plus size={16} />
                              단계 추가
                            </button>
                          )}
                        </div>
                      </label>
                      <div className="can-meta">진행 · {configSteps.map((s) => s.label.replace(/^Step \d+ · /, '')).join(' → ')}</div>
                      {isLive && (
                        <button
                          className="primary-button wide"
                          disabled={!session.topic.trim() || session.parts.length === 0}
                          onClick={() => setStage('collect')}
                        >
                          의견 수집 시작
                          <ArrowRight size={18} />
                        </button>
                      )}
                    </div>
                  )}

                  {isCanHost && stage === 'collect' && (
                    <div className="panel">
                      <PanelHeader icon={UsersRound} title={`② 수집 현황 (진행자) · 총 ${sessionOpinions.length}건`} />
                      <div className="can-count-row can-count-inline">
                        {session.parts.map((part) => (
                          <div className="can-count-chip" key={part}>
                            <strong>{part}</strong>
                            <span>{sessionOpinions.filter((opinion) => opinion.part === part).length}건</span>
                          </div>
                        ))}
                      </div>
                      {/* 수집 중에 진행자가 볼 건 파트별 건수다. 의견 전량을 펼쳐 두면 그 아래 제출 폼까지
                          수천 px 을 내려가야 했다. 기본은 접고, 펼치면 컬럼마다 스크롤한다. */}
                      <details className="can-collapse">
                        <summary>제출된 의견 전체 보기 · {sessionOpinions.length}건</summary>
                        <div className="can-part-columns-capped">{partColumns()}</div>
                      </details>
                      {isLive && (
                        <button className="primary-button wide" onClick={() => setStage('share')}>
                          수집 마감하고 공유
                          <ArrowRight size={18} />
                        </button>
                      )}
                    </div>
                  )}

                  {isCanHost && stage === 'share' && (
                    <div className="panel">
                      <PanelHeader icon={Share2} title="③ 파트별 의견 공유 (진행자)" />
                      {partColumns()}
                      {isLive && (
                        <button className="primary-button wide" onClick={() => setStage('select')}>
                          선정 시작
                          <ArrowRight size={18} />
                        </button>
                      )}
                    </div>
                  )}

                  {isCanHost && stage === 'select' && (
                    <div className="panel">
                      <PanelHeader icon={ListChecks} title={`④ 진행자 선정 · ${selectedOpinions.length}건 선택됨`} />
                      <p className="can-hint">
                        {isLive
                          ? '종합 의견에 포함할 핵심 의견을 진행자가 선정합니다.'
                          : '지나간 선정 결과입니다 (읽기 전용).'}
                      </p>
                      <div className="can-select-list">
                        {sessionOpinions.map((opinion) => (
                          <button
                            key={opinion.id}
                            className={`can-select-item ${opinion.selected ? 'picked' : ''}`}
                            disabled={!isLive}
                            onClick={() => onToggleOpinion(opinion.id)}
                          >
                            <span className="can-check">{opinion.selected ? <Check size={14} aria-hidden /> : null}</span>
                            <span className="can-select-body">
                              <span className="can-opinion-top">
                                <span className="can-badge">{stepLabelOf(opinion.step)}</span>
                                <span className="can-badge subtle">{opinion.part}</span>
                                <small>{authorLabel(opinion)}</small>
                              </span>
                              <span>{opinion.content}</span>
                            </span>
                          </button>
                        ))}
                      </div>
                      {isLive && (
                        <button
                          className="primary-button wide"
                          disabled={selectedOpinions.length === 0}
                          onClick={() => setStage('summary')}
                        >
                          결과 정리
                          <ArrowRight size={18} />
                        </button>
                      )}
                    </div>
                  )}

                  {isCanHost && stage === 'summary' && (
                    <div className="panel">
                      <PanelHeader icon={Sparkles} title="⑤ 캔미팅 결과 (진행자)" />
                      <div className="can-summary-head">
                        <strong>{session.topic}</strong>
                        <small>선정 {selectedOpinions.length}건</small>
                        {confirmed && (
                          <span className="can-confirmed-tag">
                            <CheckCircle2 size={14} />
                            결과 확정됨
                          </span>
                        )}
                      </div>

                      {selectedOpinions.length === 0 ? (
                        <p className="can-empty">선정된 의견이 없습니다. 선정 단계에서 핵심 의견을 골라주세요.</p>
                      ) : (
                        <>
                          {!confirmed && isLive && (
                            <div className="can-ai-head">
                              <button className="secondary-button" onClick={runAiAggregate} disabled={aiLoading}>
                                <Sparkles size={16} />
                                {aiLoading ? '요약 중…' : 'AI로 결과 요약하기 (선택)'}
                              </button>
                              <span className="can-ai-note">
                                * 선택 사항 — 누르면 Step별로 유사·중복 의견을 병합한 ‘AI 요약’ 결과물을 만듭니다. 아래에서 확정본을 고르세요.
                              </span>
                            </div>
                          )}
                          {!confirmed && isLive && aiConclusionGroups && (
                            <div className="can-result-toggle">
                              <div className="segmented">
                                <button
                                  className={resultMode === 'original' ? 'selected' : ''}
                                  onClick={() => setResultMode('original')}
                                >
                                  원문
                                </button>
                                <button
                                  className={resultMode === 'ai' ? 'selected' : ''}
                                  onClick={() => setResultMode('ai')}
                                >
                                  AI요약
                                </button>
                              </div>
                              {/* 무엇이 만든 요약인지 밝힌다. 예전에는 둘 다 'AI요약' 으로 보였다. */}
                              {aiSource && (
                                <span className={aiSource === 'ai' ? 'can-ai-source' : 'can-ai-source local'}>
                                  {aiSource === 'ai' ? 'AI가 요약했어요' : '중복만 정리했어요 (AI 연결 실패)'}
                                </span>
                              )}
                            </div>
                          )}
                          {resultTemplate()}
                          <div className="can-result-actions">
                            {confirmed && (
                              <>
                                <button className="secondary-button" onClick={() => window.print()}>
                                  <Printer size={16} />
                                  인쇄 · PDF 저장
                                </button>
                                {isLive && (
                                  <button className="secondary-button" onClick={reopenResult}>
                                    <RotateCcw size={16} />
                                    결과 다시 정리
                                  </button>
                                )}
                              </>
                            )}
                            {!confirmed && isLive && (
                              <>
                                <button className="primary-button" onClick={confirmResult}>
                                  결과 확정
                                  <ArrowRight size={18} />
                                </button>
                                <span className="can-ai-note">
                                  * 확정하면 이 결과물이 고정되고, 인쇄·후속조치가 확정본 기준으로 진행됩니다.
                                </span>
                              </>
                            )}
                          </div>

                          {confirmed && (
                            <div className="can-followup">
                              <h4 className="can-result-title">
                                <Share2 size={16} />
                                후속 조치
                              </h4>
                              {followUp ? (
                                <>
                                  <p className="can-followup-done">
                                    <Check size={14} aria-hidden /> 안건 {followCount('agenda')}건 · 액션아이템 {followCount('action')}건 반영됨
                                    (안건함 / 대시보드에서 확인)
                                  </p>
                                  <div className="can-followup-result">
                                    {resultItems.map((item) => {
                                      const r = followRouteOf(item.id);
                                      const meta = followActionMeta(item.id);
                                      return (
                                        <div className="can-followup-resultrow" key={item.id}>
                                          <span className={`can-route-badge ${r}`}>{r ? routeLabel[r] : '-'}</span>
                                          <span className="can-followup-rc">{item.content}</span>
                                          {r === 'action' && meta && (
                                            <small>
                                              {meta.owner} · {meta.due}
                                            </small>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </>
                              ) : (
                                <>
                                  <p className="can-hint">
                                    선정 의견을 팀 안건(투표)으로 올리거나 액션아이템으로 연결하세요. (액션은 담당·기한
                                    필수)
                                  </p>
                                  <div className="can-followup-list">
                                    {resultItems.map((item) => {
                                      const route = routeOf(item.id);
                                      const fd = followDraftOf(item.id);
                                      return (
                                        <div className="can-followup-row" key={item.id}>
                                          <div className="can-followup-main">
                                            <span className="can-badge">{item.stepLabel}</span>
                                            <span>{item.content}</span>
                                          </div>
                                          <div className="segmented can-followup-seg">
                                            {(
                                              [
                                                ['agenda', '안건'],
                                                ['action', '액션'],
                                                ['skip', '생략'],
                                              ] as const
                                            ).map(([val, label]) => (
                                              <button
                                                key={val}
                                                className={route === val ? 'selected' : ''}
                                                onClick={() => setRoute(item.id, val)}
                                              >
                                                {label}
                                              </button>
                                            ))}
                                          </div>
                                          {route === 'action' && (
                                            <div className="can-followup-fields">
                                              <input
                                                placeholder="담당"
                                                value={fd.owner}
                                                onChange={(event) =>
                                                  setFollowDraft(item.id, { owner: event.target.value })
                                                }
                                              />
                                              <input
                                                type="date"
                                                aria-label="기한"
                                                value={fd.due}
                                                onChange={(event) =>
                                                  setFollowDraft(item.id, { due: event.target.value })
                                                }
                                              />
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                  <button
                                    className="primary-button"
                                    disabled={applyDisabled}
                                    onClick={applyFollowUp}
                                  >
                                    적용
                                  </button>
                                  {actionItemsIncomplete && (
                                    <p className="can-followup-warn">액션 항목은 담당·기한을 모두 입력해야 적용됩니다.</p>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {/* 참여자 뷰 */}
                  {!isCanHost && stage === 'setup' &&
                    waitingCard('진행자가 세션을 준비하고 있어요', '곧 의견 수집이 시작됩니다.')}

                  {/* 의견 제출 폼은 모두에게 — 진행자(리더)도 본인 의견을 낼 수 있게.
                      진행자는 위의 '수집 현황' 패널과 함께 이 제출 폼을 같이 본다. */}
                  {/* 참여 파트가 아니면 제출 폼 대신 수집 현황만 읽는다. */}
                  {stage === 'collect' && !isParticipant && !isCanHost && (
                    <div className="panel">
                      <PanelHeader icon={UsersRound} title="② 의견 수집 중 (읽기 전용)" />
                      {partColumns()}
                    </div>
                  )}
                  {stage === 'collect' && isParticipant && (
                    <>
                    <div className="can-two">
                      <div className="panel form-panel">
                        <PanelHeader icon={Send} title="② 의견 제출" />
                        {!isLive && (
                          <p className="can-form-locked" id="can-form-locked" role="status">
                            지나간 단계를 조회 중이라 의견을 제출할 수 없어요.
                          </p>
                        )}
                        {/* <label> 안에 버튼을 넣으면 첫 버튼이 라벨의 컨트롤로 잡힌다 — 'Step' 글자를 눌러도
                            1번이 선택되고, 스크린리더는 첫 버튼 이름에 버튼 텍스트 전체를 붙여 읽었다. */}
                        <div
                          className="field-block"
                          role="radiogroup"
                          aria-labelledby="can-step-legend"
                          aria-describedby="can-step-hint"
                        >
                          <span className="field-legend" id="can-step-legend">
                            Step
                          </span>
                          <div className="can-step-picker">
                            {sessionSteps.map((item) => {
                              const on = activeStep === item.id;
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={on}
                                  tabIndex={on ? 0 : -1}
                                  className={on ? 'selected' : ''}
                                  title={item.label}
                                  disabled={!isLive}
                                  onClick={() => setDraft({ ...draft, step: item.id })}
                                  onKeyDown={(event) =>
                                    moveRadio(event, sessionSteps.map((s) => s.id), activeStep, (id) =>
                                      setDraft({ ...draft, step: id }),
                                    )
                                  }
                                >
                                  {item.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <p className="can-step-hint" id="can-step-hint">
                          {sessionSteps.find((s) => s.id === activeStep)?.hint}
                        </p>
                        <div className="field-block" role="radiogroup" aria-labelledby="can-author-legend">
                          <span className="field-legend" id="can-author-legend">
                            제출 방식
                          </span>
                          <div className="segmented">
                            {IDENTITIES.map((item) => {
                              const on = draft.author === item;
                              return (
                                <button
                                  key={item}
                                  type="button"
                                  role="radio"
                                  aria-checked={on}
                                  tabIndex={on ? 0 : -1}
                                  className={on ? 'selected' : ''}
                                  disabled={!isLive}
                                  onClick={() => setDraft({ ...draft, author: item })}
                                  onKeyDown={(event) =>
                                    moveRadio(event, IDENTITIES, draft.author, (author) => setDraft({ ...draft, author }))
                                  }
                                >
                                  {item}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        {draft.author === '실명' && (
                          <label>
                            이름
                            {/* disabled 는 탭 순서에서 빠져 어떤 이름으로 나가는지 확인할 수 없었다. */}
                            <input value={currentUser.name} readOnly />
                          </label>
                        )}
                        <label>
                          내용
                          <textarea
                            ref={contentRef}
                            value={draft.content}
                            maxLength={OPINION_MAX}
                            placeholder="안건에 대한 의견을 자유롭게 남겨주세요"
                            disabled={!isLive}
                            aria-describedby={isLive ? undefined : 'can-form-locked'}
                            onChange={(event) => {
                              setDraft({ ...draft, content: event.target.value });
                              if (submitNotice) setSubmitNotice('');
                            }}
                          />
                          <span className="can-char-count">
                            {draft.content.length} / {OPINION_MAX}
                          </span>
                        </label>
                        <button
                          type="button"
                          className="primary-button wide"
                          disabled={!draft.content.trim() || !isLive}
                          onClick={submitOpinion}
                        >
                          의견 제출
                        </button>
                        {/* 항상 DOM 에 있어야 보조기술이 변경을 읽는다. 내용만 갈아끼운다. */}
                        <p className="can-submit-status" role="status" aria-live="polite">
                          {submitNotice}
                        </p>
                      </div>

                      <div className="panel">
                        <PanelHeader icon={UsersRound} title={`${currentUser.part} 의견`} note={`${myOpinions.length}건`} />
                        {myOpinions.length > 0 && sessionSteps.length > 1 && (
                          <div className="can-step-picker compact" role="group" aria-label="Step 으로 거르기">
                            <button
                              type="button"
                              className={listFilter === 'all' ? 'selected' : ''}
                              aria-pressed={listFilter === 'all'}
                              onClick={() => setListFilter('all')}
                            >
                              전체 {myOpinions.length}
                            </button>
                            {sessionSteps.map((step) => (
                              <button
                                key={step.id}
                                type="button"
                                className={listFilter === step.id ? 'selected' : ''}
                                aria-pressed={listFilter === step.id}
                                onClick={() => setListFilter(step.id)}
                              >
                                {step.label.replace(/^Step \d+ · /, '')} {myOpinions.filter((o) => o.step === step.id).length}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="can-part-column bare can-list-scroll">
                          {myOpinions.length === 0 && (
                            <p className="can-empty">
                              아직 {currentUser.part}에서 제출된 의견이 없어요. 첫 의견을 남겨보세요.
                              <br />
                              익명으로 내면 목록에 이름이 표시되지 않아요.
                            </p>
                          )}
                          {myOpinions.length > 0 && shownOpinions.length === 0 && (
                            <p className="can-empty">이 Step에는 아직 의견이 없어요.</p>
                          )}
                          {shownOpinions.map(opinionCard)}
                        </div>
                      </div>
                    </div>
                    <p className="can-flow-note">
                      {isLive
                        ? '진행자가 수집을 마감하면 의견 공유로 넘어갑니다.'
                        : '이 단계는 마감됐어요. 위 단계 표시에서 현재 단계로 돌아갈 수 있어요.'}
                    </p>
                    </>
                  )}

                  {!isCanHost && stage === 'share' && (
                    <div className="panel">
                      <PanelHeader icon={Share2} title="③ 파트별 의견 공유" />
                      {partColumns()}
                      <p className="can-hint">진행자가 핵심 의견을 선정하면 결과로 이어집니다.</p>
                    </div>
                  )}

                  {!isCanHost && stage === 'select' &&
                    waitingCard('진행자가 핵심 의견을 선정하고 있어요', '잠시 후 종합 결과가 공유됩니다.')}

                  {!isCanHost && stage === 'summary' && (
                    <div className="panel">
                      <PanelHeader icon={Sparkles} title="⑤ 캔미팅 결과" />
                      {confirmed ? (
                        <>
                          <div className="can-summary-head">
                            <strong>{session.topic}</strong>
                            <small>선정 {selectedOpinions.length}건</small>
                            <span className="can-confirmed-tag">
                              <CheckCircle2 size={14} />
                              확정됨
                            </span>
                          </div>
                          {resultTemplate()}
                          <div className="can-result-actions">
                            <button className="secondary-button" onClick={() => window.print()}>
                              <Printer size={16} />
                              인쇄 · PDF 저장
                            </button>
                          </div>
                          {followUp && (
                            <div className="can-followup">
                              <h4 className="can-result-title">
                                <Share2 size={16} />
                                후속 조치 결과
                              </h4>
                              <div className="can-followup-result">
                                {resultItems.map((item) => {
                                  const r = followRouteOf(item.id);
                                  const meta = followActionMeta(item.id);
                                  return (
                                    <div className="can-followup-resultrow" key={item.id}>
                                      <span className={`can-route-badge ${r}`}>{r ? routeLabel[r] : '-'}</span>
                                      <span className="can-followup-rc">{item.content}</span>
                                      {r === 'action' && meta && (
                                        <small>
                                          {meta.owner} · {meta.due}
                                        </small>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </>
                      ) : (
                        waitingCard('진행자가 결과를 정리하고 있어요', '종합 의견이 곧 공유됩니다.')
                      )}
                    </div>
                  )}
                </>
              );
            })()}
        </div>
      )}

      {tab === 'tea' &&
        (() => {
          const statusFlow: TeaSessionStatus[] = ['제안', '채택', '완료', '보류'];
          // 관심(좋아요) 많은 순 → 같은 수는 안정 정렬로 기존(최신) 순서 유지. 수요 신호를 위로.
          const filteredBase = teaFilter === '전체' ? teaSessions : teaSessions.filter((s) => s.type === teaFilter);
          const filtered = [...filteredBase].sort((a, b) => (b.likedBy?.length ?? 0) - (a.likedBy?.length ?? 0));
          const roundCandidates = teaSessions.filter((s) => s.status === '제안' || s.status === '채택');
          const roundSession = teaSessions.find((s) => s.id === teaRoundSessionId) ?? null;
          const partShort = (part: string) => part.replace('혁신파트', '').replace('혁신', '').replace('파트', '');

          const submitTeaSession = () => {
            if (!teaDraft.title.trim()) return;
            onAddTeaSession({
              title: teaDraft.title.trim(),
              type: teaDraft.type || teaSessionTypes[0] || '기타',
              presenter: currentUser.name,
              part: currentUser.part,
              desc: teaDraft.desc.trim(),
              // 제안 시점에는 날짜가 없다. 리더가 '이번 티미팅 구성'에서 회차를 정할 때 채워진다.
              heldAt: '',
            });
            setTeaDraft({ title: '', type: '', desc: '' });
          };

          // 이번 회차(날짜+세션+그룹)로 슬랙 공지문 생성
          const announceText = () => {
            const lines: string[] = [];
            lines.push('📢 *이번 티미팅 안내*');
            lines.push(`📅 *일정:* ${formatTeaSchedule(teaRoundDate, teaStartTime)}`);
            if (roundSession) {
              lines.push(`☕ *세션:* [${roundSession.type}] ${roundSession.title}`);
              lines.push(`🙋 *발표자:* ${roundSession.presenter} (${roundSession.part})`);
              lines.push('📍 *회의실:* 2309 회의실');
            } else {
              lines.push('☕ *세션:* (미선정)');
            }
            lines.push('');
            lines.push('👥 *티미팅 그룹 (파트 믹스)*');
            if (teaGroups && teaGroups.length > 0) {
              teaGroups.forEach((group) => {
                lines.push(
                  `- ${group.name}: ${group.members.map((m) => `${m.name}(${partShort(m.part)})`).join(', ')}`,
                );
              });
            } else {
              lines.push('- (그룹 미편성)');
            }
            return lines.join('\n');
          };

          // 실제로 복사·전송할 문구 — 손으로 고친 게 있으면 그것을 쓴다.
          const announceBody = () => teaAnnounceEdit ?? announceText();

          const copyAnnounce = async () => {
            try {
              await navigator.clipboard.writeText(announceBody());
              setTeaCopyNotice('공지문을 복사했어요. 슬랙 채널에 붙여넣으세요.');
            } catch {
              setTeaCopyNotice('복사에 실패했어요. 아래 내용을 직접 선택해 복사해주세요.');
            }
          };

          const runAnnounce = async (mode: 'send' | 'update' | 'delete') => {
            const doing = { send: '보내는', update: '고치는', delete: '지우는' }[mode];
            setTeaCopyNotice(`#팀전체 채널 공지를 ${doing} 중…`);
            const result =
              mode === 'send'
                ? await onAnnounceToSlack(announceBody())
                : mode === 'update'
                  ? await onUpdateTeaAnnounce(announceBody())
                  : await onDeleteTeaAnnounce();
            const done = { send: '#팀전체 채널로 공지를 보냈어요.', update: '보낸 공지를 고쳤어요.', delete: '보낸 공지를 지웠어요.' }[mode];
            setTeaCopyNotice(
              result === 'sent'
                ? done
                : result === 'disabled'
                  ? '슬랙 전송이 설정되어 있지 않아요 (지금은 복사만 가능).'
                  : result === 'noscope'
                    ? '지난 공지를 찾으려면 슬랙 봇에 채널 기록 조회 권한(channels:history)이 필요해요.'
                    : result === 'notfound'
                      ? '채널에서 고치거나 지울 티미팅 공지를 찾지 못했어요.'
                      : '슬랙 요청에 실패했어요. 잠시 후 다시 시도해 주세요.',
            );
          };

          return (
            <div className="can-flow tea-board">
              {/* ① 세션 제안 · 자발 채널 (전원) */}
              <section className="panel form-panel">
                <PanelHeader icon={Send} title="세션 제안 · 자발 채널" />
                <p className="can-hint">
                  티미팅에서 발표하고 싶은 세션을 상시 제안할 수 있어요. 발표자를 준비시켜야 하므로 제안자로 제안됩니다.
                </p>
                <label>
                  세션 제목
                  <input
                    value={teaDraft.title}
                    placeholder="예) LLM 사내 활용 사례 공유"
                    onChange={(event) => setTeaDraft({ ...teaDraft, title: event.target.value })}
                  />
                </label>
                <div className="tea-form-row">
                  <label>
                    세션 유형
                    <select
                      value={teaDraft.type || teaSessionTypes[0] || ''}
                      onChange={(event) => setTeaDraft({ ...teaDraft, type: event.target.value })}
                    >
                      {teaSessionTypes.map((type) => (
                        <option key={type} value={type}>
                          {type}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    제안자
                    <input value={currentUser.name} disabled />
                  </label>
                </div>
                <label>
                  간단 설명 (선택)
                  <textarea
                    value={teaDraft.desc}
                    placeholder="세션에서 다룰 내용을 한두 줄로 적어주세요"
                    onChange={(event) => setTeaDraft({ ...teaDraft, desc: event.target.value })}
                  />
                </label>
                <button className="primary-button wide" disabled={!teaDraft.title.trim()} onClick={submitTeaSession}>
                  <Plus size={18} />
                  세션 제안
                </button>
              </section>

              {/* ② 세션 유형 관리 (리더) */}
              {isHost && (
                <section className="panel">
                  <PanelHeader icon={ListChecks} title="세션 유형 관리" />
                  <div className="can-step-editor">
                    <p className="can-hint can-step-editor-hint">세션 유형(기술세미나·여행기 등)을 추가·수정·삭제합니다.</p>
                    {teaSessionTypes.map((type, index) => (
                      <div className="can-step-row tea-cat-row" key={index}>
                        <input value={type} onChange={(event) => patchTeaType(index, event.target.value)} />
                        <div className="can-step-row-actions">
                          <button
                            className="secondary-button"
                            disabled={teaSessionTypes.length <= 1}
                            onClick={() => removeTeaType(index)}
                          >
                            삭제
                          </button>
                        </div>
                      </div>
                    ))}
                    <button className="secondary-button" onClick={addTeaType}>
                      <Plus size={16} />
                      유형 추가
                    </button>
                  </div>
                </section>
              )}

              {/* ③ 제안된 세션 목록 */}
              <section className="panel">
                <div className="tea-list-head">
                  <PanelHeader icon={FileText} title={`제안된 세션 · ${teaSessions.length}건`} />
                  <select className="tea-filter" value={teaFilter} onChange={(event) => setTeaFilter(event.target.value)}>
                    <option value="전체">전체</option>
                    {teaSessionTypes.map((type) => (
                      <option key={type} value={type}>
                        {type}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="tea-topic-list">
                  {filtered.length === 0 && <p className="can-empty">해당 유형의 세션이 없습니다.</p>}
                  {filtered.map((session) => {
                    const memo = teaMemoDrafts[session.id] ?? session.memo;
                    const showMemo = session.status === '완료' && (isHost || session.memo.trim().length > 0);
                    const likes = session.likedBy ?? [];
                    const iLiked = likes.includes(currentUser.name);
                    // 제안자 본인은 아직 '제안' 상태인 자기 세션을 수정·삭제할 수 있다.
                    const isMine = session.presenter === currentUser.name && session.status === '제안';
                    return (
                      <div className="tea-topic-item" key={session.id}>
                        <div className="tea-topic-row">
                          {teaEdit?.id === session.id ? (
                            <div className="tea-topic-main tea-edit">
                              <input
                                className="tea-edit-title"
                                value={teaEdit.title}
                                placeholder="세션 제목"
                                onChange={(e) => setTeaEdit({ ...teaEdit, title: e.target.value })}
                              />
                              <select value={teaEdit.type} onChange={(e) => setTeaEdit({ ...teaEdit, type: e.target.value })}>
                                {teaSessionTypes.map((t) => (
                                  <option key={t} value={t}>
                                    {t}
                                  </option>
                                ))}
                              </select>
                              <textarea
                                value={teaEdit.desc}
                                placeholder="간단 설명 (선택)"
                                onChange={(e) => setTeaEdit({ ...teaEdit, desc: e.target.value })}
                              />
                              <div className="tea-edit-actions">
                                <button
                                  className="primary-button"
                                  disabled={!teaEdit.title.trim()}
                                  onClick={() => {
                                    onEditTeaSession(session.id, {
                                      title: teaEdit.title.trim(),
                                      type: teaEdit.type,
                                      desc: teaEdit.desc.trim(),
                                    });
                                    setTeaEdit(null);
                                  }}
                                >
                                  저장
                                </button>
                                <button className="secondary-button" onClick={() => setTeaEdit(null)}>
                                  취소
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="tea-topic-main">
                              <div className="tea-topic-tags">
                                <span className="can-badge">{session.type}</span>
                                <span className="can-badge subtle">{session.part}</span>
                                <small>발표 {session.presenter}</small>
                              </div>
                              <strong>{session.title}</strong>
                              {session.desc.trim() && <p className="tea-topic-desc">{session.desc}</p>}
                              <CalendarLink
                                session={{ heldAt: session.heldAt, title: session.title, type: '티미팅' }}
                                events={calendarEvents}
                              />
                              <div className="tea-like-row">
                                <button
                                  type="button"
                                  className={`tea-like${iLiked ? ' liked' : ''}`}
                                  onClick={() => onToggleTeaLike(session.id)}
                                  aria-pressed={iLiked}
                                  title={likes.length > 0 ? likes.join(', ') : '관심 있어요'}
                                >
                                  <Heart size={15} />
                                  {likes.length > 0 && <span>{likes.length}</span>}
                                </button>
                              </div>
                            </div>
                          )}
                          <div className="tea-topic-side">
                            {isHost ? (
                              <div className="segmented tea-status-seg">
                                {statusFlow.map((st) => (
                                  <button
                                    key={st}
                                    className={session.status === st ? 'selected' : ''}
                                    onClick={() => onUpdateTeaStatus(session.id, st)}
                                  >
                                    {st}
                                  </button>
                                ))}
                              </div>
                            ) : (
                              <span className={`tea-status-badge ${session.status}`}>{session.status}</span>
                            )}
                            {isMine && teaEdit?.id !== session.id && (
                              <span className="tea-own-actions">
                                <button
                                  type="button"
                                  title="수정"
                                  onClick={() =>
                                    setTeaEdit({ id: session.id, title: session.title, type: session.type, desc: session.desc })
                                  }
                                >
                                  <Pencil size={14} />
                                  수정
                                </button>
                                <button
                                  type="button"
                                  className="danger"
                                  title="삭제"
                                  onClick={() => {
                                    if (window.confirm('이 제안 세션을 삭제할까요?')) onDeleteTeaSession(session.id);
                                  }}
                                >
                                  <Trash2 size={14} />
                                  삭제
                                </button>
                              </span>
                            )}
                          </div>
                        </div>
                        {showMemo && (
                          <label className="tea-memo-label">
                            세션 후기 메모
                            <textarea
                              value={memo}
                              placeholder="세션 후기를 기록하세요"
                              disabled={!isHost}
                              onChange={(event) =>
                                setTeaMemoDrafts((prev) => ({ ...prev, [session.id]: event.target.value }))
                              }
                              onBlur={() => {
                                if (isHost && memo !== session.memo) onSetTeaMemo(session.id, memo);
                              }}
                            />
                          </label>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* ④ 이번 티미팅 구성 — 세션 선정 + 그룹 편성 + 슬랙 공지 (리더) */}
              {isHost && (
                <section className="panel tea-round">
                  <PanelHeader icon={Sparkles} title="이번 티미팅 구성" />
                  <p className="can-hint">
                    이번 회차 세션을 정하고 파트를 섞어 그룹을 편성한 뒤, 슬랙에 붙일 공지문을 생성합니다.
                  </p>
                  <div className="tea-form-row">
                    <label>
                      회차 날짜
                      <input
                        type="date"
                        value={teaRoundDate}
                        onChange={(event) => {
                          setTeaRoundDate(event.target.value);
                          // 세션이 이미 정해져 있으면 그 세션의 개최일로 함께 남긴다.
                          if (teaRoundSessionId) onSetTeaHeldAt(teaRoundSessionId, event.target.value);
                          setTeaCopyNotice('');
                        }}
                      />
                    </label>
                    <label>
                      이번 세션
                      <select
                        value={teaRoundSessionId}
                        onChange={(event) => {
                          setTeaRoundSessionId(event.target.value);
                          // 날짜를 먼저 고르고 세션을 나중에 고르는 순서도 있다. 양쪽에서 적는다.
                          if (event.target.value && teaRoundDate) onSetTeaHeldAt(event.target.value, teaRoundDate);
                          setTeaCopyNotice('');
                        }}
                      >
                        <option value="">세션 선택</option>
                        {roundCandidates.map((session) => (
                          <option key={session.id} value={session.id}>
                            [{session.type}] {session.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="tea-form-row">
                    <label>
                      시작 시간
                      <select
                        value={teaStartTime}
                        onChange={(event) => {
                          setTeaStartTime(event.target.value);
                          writeTeaTime(event.target.value);
                          setTeaCopyNotice('');
                        }}
                      >
                        <option value="">시간 선택</option>
                        {TEA_START_TIMES.map((time) => (
                          <option key={time} value={time}>
                            {time}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="tea-group-controls">
                    <label>
                      조 개수
                      <input
                        type="number"
                        min={2}
                        max={members.length}
                        value={teaGroupCount}
                        onChange={(event) => {
                          setTeaGroupCount(Number(event.target.value));
                          setTeaCopyNotice('');
                        }}
                        onBlur={(event) => {
                          const n = Number(event.target.value);
                          setTeaGroupCount(Math.min(Math.max(2, Number.isFinite(n) ? n : 2), members.length));
                        }}
                      />
                    </label>
                    <button className="secondary-button" onClick={formTeaGroups}>
                      <UsersRound size={16} />
                      파트 섞어 그룹 편성 ({members.length}명)
                    </button>
                  </div>
                  {teaGroups && (
                    <div className="tea-group-grid">
                      {teaGroups.map((group) => (
                        <div className="tea-group-card" key={group.name}>
                          <h4>
                            {group.name} <span>{group.members.length}명</span>
                          </h4>
                          {group.members.map((member) => (
                            <div className="tea-group-member" key={member.name}>
                              <span>{member.name}</span>
                              <span className="can-badge subtle">{partShort(member.part)}</span>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="tea-announce-head">
                    <h4 className="can-result-title">
                      <Share2 size={16} />
                      슬랙 공지 미리보기
                    </h4>
                    <div className="tea-announce-actions">
                      <button className="secondary-button" onClick={copyAnnounce}>
                        <Download size={16} />
                        공지문 복사
                      </button>
                      <button className="primary-button" onClick={() => setTeaAnnounceMode('send')}>
                        <Send size={16} />
                        슬랙으로 공지 (#팀전체)
                      </button>
                    </div>
                  </div>
                  <textarea
                    className="tea-announce"
                    aria-label="슬랙 공지문"
                    rows={announceBody().split('\n').length + 1}
                    value={announceBody()}
                    onChange={(event) => {
                      setTeaAnnounceEdit(event.target.value);
                      setTeaCopyNotice('');
                    }}
                  />
                  <p className="tea-announce-hint">
                    전송 전에 자유롭게 고칠 수 있어요. *별표*로 감싼 글자는 슬랙에서 굵게 보여요.
                    {teaAnnounceEdit !== null && (
                      <button className="link-button" onClick={() => setTeaAnnounceEdit(null)}>
                        자동 생성 문구로 되돌리기
                      </button>
                    )}
                  </p>
                  <div className="tea-sent-manage">
                    <span>
                      {teaLastAnnounce?.sentAt
                        ? `마지막 공지: ${formatSentAt(teaLastAnnounce.sentAt)} 보냄`
                        : '이미 보낸 공지도 고치거나 지울 수 있어요.'}
                    </span>
                    <button className="secondary-button" onClick={() => setTeaAnnounceMode('update')}>
                      <Pencil size={14} />
                      보낸 공지를 이 내용으로 수정
                    </button>
                    <button className="secondary-button" onClick={() => setTeaAnnounceMode('delete')}>
                      <Trash2 size={14} />
                      보낸 공지 삭제
                    </button>
                  </div>
                  {teaCopyNotice && <p className="tea-copy-notice">{teaCopyNotice}</p>}
                  {teaAnnounceMode && (
                    <div
                      className="modal-backdrop"
                      role="dialog"
                      aria-modal="true"
                      aria-labelledby="tea-announce-confirm-title"
                      onClick={(event) => {
                        if (event.target === event.currentTarget) setTeaAnnounceMode(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') setTeaAnnounceMode(null);
                      }}
                    >
                      <div className="modal-card tea-confirm-card">
                        <h3 id="tea-announce-confirm-title">
                          {
                            {
                              send: '슬랙으로 공지할까요?',
                              update: '보낸 공지를 이 내용으로 고칠까요?',
                              delete: '보낸 공지를 지울까요?',
                            }[teaAnnounceMode]
                          }
                        </h3>
                        <dl className="tea-confirm-meta">
                          <dt>채널</dt>
                          <dd>
                            #팀전체{' '}
                            <span className="tea-confirm-sub">
                              {teaAnnounceTarget.channelId
                                ? `(채널 ID ${teaAnnounceTarget.channelId})`
                                : '(시스템 설정에 채널 ID가 없어 서버 기본 채널로 보내요)'}
                            </span>
                          </dd>
                          <dt>{teaAnnounceMode === 'send' ? '보내는 방식' : '대상'}</dt>
                          <dd>
                            {teaAnnounceMode === 'send'
                              ? '슬랙 봇이 채널에 새 메시지로 올려요. 보낸 뒤에도 여기서 고치거나 지울 수 있어요.'
                              : teaLastAnnounce?.sentAt
                                ? `${formatSentAt(teaLastAnnounce.sentAt)}에 보낸 티미팅 공지`
                                : '채널에서 봇이 마지막으로 보낸 티미팅 공지를 찾아서 바꿔요.'}
                            {teaAnnounceMode === 'update' && ' 메시지에 "(편집됨)" 표시가 붙어요.'}
                            {teaAnnounceMode === 'delete' && ' 지우면 되돌릴 수 없어요.'}
                          </dd>
                        </dl>
                        {teaAnnounceMode !== 'delete' ? (
                          <>
                            <p className="tea-confirm-label">슬랙에 이렇게 보여요</p>
                            <SlackAnnouncePreview text={announceBody()} />
                          </>
                        ) : (
                          teaLastAnnounce?.text && (
                            <>
                              <p className="tea-confirm-label">지울 공지</p>
                              <SlackAnnouncePreview text={teaLastAnnounce.text} />
                            </>
                          )
                        )}
                        {!teaAnnounceTarget.enabled && (
                          <p className="tea-confirm-warn">
                            지금은 슬랙 전송이 꺼져 있어요. 시스템 관리에서 켜거나, '공지문 복사'로 직접 붙여넣어 주세요.
                          </p>
                        )}
                        <div className="tea-confirm-actions">
                          <button className="secondary-button" autoFocus onClick={() => setTeaAnnounceMode(null)}>
                            취소
                          </button>
                          <button
                            className={teaAnnounceMode === 'delete' ? 'primary-button tea-danger' : 'primary-button'}
                            disabled={!teaAnnounceTarget.enabled}
                            onClick={() => {
                              const mode = teaAnnounceMode;
                              setTeaAnnounceMode(null);
                              void runAnnounce(mode);
                            }}
                          >
                            {teaAnnounceMode === 'delete' ? <Trash2 size={16} /> : <Send size={16} />}
                            {{ send: '보내기', update: '수정하기', delete: '삭제하기' }[teaAnnounceMode]}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </section>
              )}
            </div>
          );
        })()}
    </section>
  );
}
