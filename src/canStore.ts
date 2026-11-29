// 캔미팅 영속화 — Supabase(can_sessions/can_opinions) 있으면 DB, 없으면 localStorage.
//
// save 는 syncRows 로 "바뀐 행만 upsert" 한다. 목록에서 빠진 행은 지우지 않으므로(deletes 기본 끔)
// 세션 삭제는 다른 스토어처럼 전용 함수(deleteCanSessionRecord)가 DB 행을 직접 지운다.
// 예전에는 save 만 불러서 화면에서만 사라지고 새로고침하면 되살아났다.
import type { CanStepConfig } from './canConfig';
import { initialCanOpinions, initialCanSessions } from './data/mockData';
import { rememberRemote, syncRows } from './remoteTable';
import { supabase } from './supabaseClient';
import { withTenant } from './tenantContext';
import type { CanFollowUp, CanMethod, CanOpinion, CanResultGroup, CanSession, CanStage, Identity, TeamPart } from './types';

const SESSIONS_KEY = 'skgrove:cansessions';
const OPINIONS_KEY = 'skgrove:canopinions';
const SESSIONS_TABLE = 'can_sessions';
const SESSION_WRITE_KEYS = ['id','topic','team_name','held_at','method','parts','stage','result_summary','result_groups','steps','follow_up'];
const OPINION_WRITE_KEYS = ['id','session_id','part','step','content','author','author_name','selected'];
const OPINIONS_TABLE = 'can_opinions';

type CanSessionRow = {
  id: string;
  topic?: string | null;
  team_name?: string | null;
  held_at?: string | null;
  method?: string | null;
  parts?: unknown;
  stage?: string | null;
  result_summary?: string | null;
  result_groups?: unknown;
  steps?: unknown;
  follow_up?: unknown;
};

type CanOpinionRow = {
  id: string;
  session_id: string;
  part: string;
  step: string;
  content?: string | null;
  author: string;
  author_name?: string | null;
  selected?: boolean | null;
};

export async function loadCanSessions(): Promise<CanSession[]> {
  if (supabase) {
    const { data, error } = await withTenant(supabase.from(SESSIONS_TABLE).select('*')).order('held_at', { ascending: false });
    if (!error && data) {
      const sessions = (data as CanSessionRow[]).map(sessionFromRow);
      rememberRemote(SESSIONS_TABLE, data as unknown as Record<string, unknown>[], SESSION_WRITE_KEYS);
      writeLocal(SESSIONS_KEY, sessions);
      return sessions;   // 비어 있으면 비어 있는 것이다
    }
  }
  return readLocal(SESSIONS_KEY, supabase ? [] : initialCanSessions);
}

export async function saveCanSessions(sessions: CanSession[]) {
  writeLocal(SESSIONS_KEY, sessions);

  await syncRows(SESSIONS_TABLE, sessions.map(sessionToRow));
}

export async function loadCanOpinions(): Promise<CanOpinion[]> {
  if (supabase) {
    // order 가 없으면 selected 를 토글한 행이 다음 로드에서 맨 뒤로 튀어 순서가 매번 달랐다.
    // id 는 시각(base36) + 순번이라 사전순 = 제출순.
    const { data, error } = await withTenant(supabase.from(OPINIONS_TABLE).select('*')).order('id', { ascending: true });
    if (!error && data) {
      const opinions = (data as CanOpinionRow[]).map(opinionFromRow);
      rememberRemote(OPINIONS_TABLE, data as unknown as Record<string, unknown>[], OPINION_WRITE_KEYS);
      writeLocal(OPINIONS_KEY, opinions);
      return opinions;
    }
  }
  return readLocal(OPINIONS_KEY, supabase ? [] : initialCanOpinions);
}

export async function saveCanOpinions(opinions: CanOpinion[]) {
  writeLocal(OPINIONS_KEY, opinions);

  await syncRows(OPINIONS_TABLE, opinions.map(opinionToRow));
}

/** 의견 한 건 삭제(본인 삭제). save 는 목록에서 빠진 행을 지우지 않으므로 여기서 직접 지운다. */
export async function deleteCanOpinionRecord(id: string) {
  if (!supabase) return;
  const { error } = await supabase.from(OPINIONS_TABLE).delete().eq('id', id);
  if (error) console.warn('Supabase can opinion delete failed.', error);
}

/** 세션 삭제. 그 세션에 제출된 의견(can_opinions)도 함께 지운다 — agendaStore.deleteAgenda 와 같은 순서. */
export async function deleteCanSessionRecord(id: string) {
  if (!supabase) return;
  const { error: opinionError } = await supabase.from(OPINIONS_TABLE).delete().eq('session_id', id);
  if (opinionError) console.warn('Supabase can opinion delete failed.', opinionError);
  const { error } = await supabase.from(SESSIONS_TABLE).delete().eq('id', id);
  if (error) console.warn('Supabase can session delete failed.', error);
}

// 공용 DB에서는 여러 사람이 동시에 만들 수 있어 목록 길이 기반 id(CAN-S-3)는 충돌한다.
// 다른 스토어와 같은 방식(시각 + 세션 내 순번)으로 고유 id를 만든다.
let sessionSequence = 0;
export function makeCanSessionId() {
  sessionSequence += 1;
  return `CAN-S-${Date.now().toString(36).toUpperCase()}-${sessionSequence.toString(36).toUpperCase()}`;
}

let opinionSequence = 0;
export function makeCanOpinionId() {
  opinionSequence += 1;
  return `CAN-O-${Date.now().toString(36).toUpperCase()}-${opinionSequence.toString(36).toUpperCase()}`;
}

/*
  세션 id 중복 교정.
  옛 "목록 길이 기반" id(CAN-S-3 등)는 삭제·재생성으로 같은 번호가 재사용돼 충돌했다.
  상세는 sessions.find(id) 로 세션을 찾는데 목록이 held_at 내림차순이라, id 가 겹치면
  어떤 세션을 눌러도 '그 id 의 최신 세션'만 열렸다 — "모든 세션 상세가 마지막 것과 똑같이
  보이는" 버그의 정체. 현재 makeCanSessionId 는 고유 id 라 새 데이터는 안 겹치지만,
  그 전에 쌓인 데이터는 겹친 id 가 남아 있어 로드 시 한 번 갈라 준다.

  규칙: 같은 id 를 가진 세션 중 '최신(held_at 큰 것)' 하나가 원 id 를 유지하고(진행 중인
  현재 세션일 가능성이 커 의견 연결을 보존), 나머지 옛 세션은 접미사로 분리한다. 완료 세션은
  결과(resultGroups)가 세션 행에 저장돼 있어 분리해도 결과가 그대로 보인다.
  결정적(determanistic)으로 재배정해 어느 기기에서 돌려도 같은 결과로 수렴하게 한다.
*/
export function dedupeSessionIds(sessions: CanSession[]): { sessions: CanSession[]; changed: boolean } {
  const groups = new Map<string, CanSession[]>();
  for (const session of sessions) {
    const group = groups.get(session.id);
    if (group) group.push(session);
    else groups.set(session.id, [session]);
  }
  const used = new Set(sessions.map((session) => session.id));
  const rename = new Map<CanSession, string>();
  for (const [id, group] of groups) {
    if (group.length < 2) continue;
    const ordered = [...group].sort(
      (a, b) =>
        b.heldAt.localeCompare(a.heldAt) ||
        a.topic.localeCompare(b.topic) ||
        a.resultSummary.localeCompare(b.resultSummary),
    );
    ordered.forEach((session, index) => {
      if (index === 0) return; // 최신 하나는 원 id 유지
      let candidate = `${id}-${index + 1}`;
      while (used.has(candidate)) candidate = `${candidate}-x`;
      used.add(candidate);
      rename.set(session, candidate);
    });
  }
  if (rename.size === 0) return { sessions, changed: false };
  return {
    sessions: sessions.map((session) => {
      const nextId = rename.get(session);
      return nextId ? { ...session, id: nextId } : session;
    }),
    changed: true,
  };
}

function readLocal<T>(key: string, fallback: T[]): T[] {
  try {
    const saved = window.localStorage.getItem(key);
    if (!saved) return fallback;
    const parsed = JSON.parse(saved) as T[];
    // 저장된 빈 배열은 "다 지웠다"는 뜻이다. 시드로 되돌리면 지운 세션이 새로고침에 되살아난다.
    // (DB 분기는 이미 그렇게 읽는다 — loadCanSessions 의 "비어 있으면 비어 있는 것이다")
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeLocal<T>(key: string, value: T[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 저장 실패는 무시 (메모리 상태는 유지)
  }
}

function sessionFromRow(row: CanSessionRow): CanSession {
  return {
    id: row.id,
    topic: row.topic ?? '',
    teamName: row.team_name ?? '',
    heldAt: row.held_at ?? '',
    method: (row.method as CanMethod) ?? '오프라인',
    parts: Array.isArray(row.parts) ? (row.parts as TeamPart[]) : [],
    stage: (row.stage as CanStage) ?? 'setup',
    resultSummary: row.result_summary ?? '',
    resultGroups: Array.isArray(row.result_groups) ? (row.result_groups as CanResultGroup[]) : undefined,
    steps: Array.isArray(row.steps) ? (row.steps as CanStepConfig[]) : undefined,
    followUp: (row.follow_up as CanFollowUp | null) ?? null,
  };
}

function sessionToRow(session: CanSession): CanSessionRow {
  return {
    id: session.id,
    topic: session.topic,
    team_name: session.teamName,
    held_at: session.heldAt,
    method: session.method,
    parts: session.parts,
    stage: session.stage,
    result_summary: session.resultSummary,
    result_groups: session.resultGroups ?? null,
    steps: session.steps ?? null,
    follow_up: session.followUp,
  };
}

function opinionFromRow(row: CanOpinionRow): CanOpinion {
  return {
    id: row.id,
    sessionId: row.session_id,
    part: row.part as TeamPart,
    step: row.step,
    content: row.content ?? '',
    author: row.author as Identity,
    authorName: row.author_name ?? '',
    selected: row.selected ?? false,
  };
}

function opinionToRow(opinion: CanOpinion): CanOpinionRow {
  return {
    id: opinion.id,
    session_id: opinion.sessionId,
    part: opinion.part,
    step: opinion.step,
    content: opinion.content,
    author: opinion.author,
    author_name: opinion.authorName,
    selected: opinion.selected,
  };
}
