import { describe, expect, it } from 'vitest';
import { dedupeSessionIds } from './canStore';
import type { CanSession } from './types';

// 세션 공통 골격. 테스트에서 바꿀 값만 덮어쓴다.
function makeSession(partial: Partial<CanSession> & Pick<CanSession, 'id'>): CanSession {
  return {
    topic: '',
    teamName: '',
    heldAt: '2026-01-01',
    method: '온라인',
    parts: [],
    stage: 'summary',
    resultSummary: '',
    followUp: null,
    ...partial,
  };
}

describe('dedupeSessionIds — 겹친 세션 id 교정', () => {
  it('id 가 모두 고유하면 그대로 두고 changed=false', () => {
    const sessions = [makeSession({ id: 'A' }), makeSession({ id: 'B' }), makeSession({ id: 'C' })];
    const result = dedupeSessionIds(sessions);
    expect(result.changed).toBe(false);
    expect(result.sessions.map((s) => s.id)).toEqual(['A', 'B', 'C']);
  });

  it('겹친 id 는 최신(held_at 큰 것)이 원 id 를 유지하고 옛 것이 접미사를 받는다', () => {
    const sessions = [
      makeSession({ id: 'DUP', heldAt: '2026-12-01', topic: '최신' }),
      makeSession({ id: 'DUP', heldAt: '2026-01-15', topic: '옛것' }),
      makeSession({ id: 'UNIQ', heldAt: '2026-06-01' }),
    ];
    const result = dedupeSessionIds(sessions);
    expect(result.changed).toBe(true);
    const ids = result.sessions.map((s) => s.id);
    // 모두 고유해졌다
    expect(new Set(ids).size).toBe(ids.length);
    // 최신(2026-12)은 원 id 유지, 옛것(2026-01)은 분리, 고유 세션은 불변
    const byTopic = Object.fromEntries(result.sessions.map((s) => [s.topic, s.id]));
    expect(byTopic['최신']).toBe('DUP');
    expect(byTopic['옛것']).not.toBe('DUP');
    expect(byTopic['옛것']).toMatch(/^DUP-/);
    expect(ids).toContain('UNIQ');
  });

  it('배열 순서와 무관하게 결정적이다(최신이 원 id)', () => {
    const older = makeSession({ id: 'X', heldAt: '2026-01-01', topic: 'old' });
    const newer = makeSession({ id: 'X', heldAt: '2026-09-01', topic: 'new' });
    // 옛것이 먼저 오든 뒤에 오든 같은 배정
    const a = dedupeSessionIds([older, newer]);
    const b = dedupeSessionIds([newer, older]);
    const idOf = (r: typeof a, topic: string) => r.sessions.find((s) => s.topic === topic)!.id;
    expect(idOf(a, 'new')).toBe('X');
    expect(idOf(b, 'new')).toBe('X');
    expect(idOf(a, 'old')).toBe(idOf(b, 'old'));
    expect(idOf(a, 'old')).not.toBe('X');
  });

  it('셋 이상 겹쳐도 모두 고유해진다', () => {
    const sessions = [
      makeSession({ id: 'T', heldAt: '2026-03-01' }),
      makeSession({ id: 'T', heldAt: '2026-02-01' }),
      makeSession({ id: 'T', heldAt: '2026-01-01' }),
    ];
    const result = dedupeSessionIds(sessions);
    const ids = result.sessions.map((s) => s.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).toContain('T');
  });

  it('생성한 접미사 id 가 기존 id 와 또 겹치면 더 비켜난다', () => {
    const sessions = [
      makeSession({ id: 'D', heldAt: '2026-12-01', topic: '최신' }),
      makeSession({ id: 'D', heldAt: '2026-01-01', topic: '옛것' }),
      makeSession({ id: 'D-2', heldAt: '2026-06-01', topic: '이미있던-D-2' }),
    ];
    const result = dedupeSessionIds(sessions);
    const ids = result.sessions.map((s) => s.id);
    expect(new Set(ids).size).toBe(3); // 충돌 없이 모두 고유
  });
});
