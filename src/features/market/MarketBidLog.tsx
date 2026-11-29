import { ChevronLeft } from 'lucide-react';
import { useMemo, useState } from 'react';
import { formatPrice, publicTitle } from '../../marketRules';
import type { MarketBid, MarketItem } from '../../types';
import { auditBids, flagLabel, type AuditedBid } from './bidAudit';

// 커넥셔너(운영진) 전용 입찰 감사 로그. 읽기 전용 — 입찰을 바꾸지 않는다.
// 의심 입찰(마감 후·시각 위조·연사·최소가 위반)을 자동 표시해, 사람이 보고 판단하게 돕는다.
// 최종 무효 처리 등은 사람이 한다. 서버 수신 시각(inserted_at)이 판정의 믿을 근거다.

function fmtTime(iso?: string): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  return new Date(t).toLocaleTimeString('ko-KR', { hour12: false });
}

export function MarketBidLog({
  items,
  bids,
  title,
  onBack,
}: {
  items: MarketItem[];
  bids: MarketBid[];
  title: string;
  onBack: () => void;
}) {
  const [flaggedOnly, setFlaggedOnly] = useState(false);

  const audited = useMemo(() => {
    // 현재 탭(items)에 속한 입찰만. 최신 수신 시각 먼저.
    const rows = auditBids(items, bids).filter((row) => row.item !== null);
    const stamp = (r: AuditedBid) => Date.parse(r.bid.insertedAt ?? r.bid.createdAt ?? '') || 0;
    return rows.sort((a, b) => stamp(b) - stamp(a));
  }, [items, bids]);

  const flaggedCount = audited.filter((row) => row.flags.length > 0).length;
  const shown = flaggedOnly ? audited.filter((row) => row.flags.length > 0) : audited;

  const cell: React.CSSProperties = {
    padding: 'var(--space-2) var(--space-3)',
    fontSize: 'var(--text-meta)',
    whiteSpace: 'nowrap',
  };
  const head: React.CSSProperties = { ...cell, color: 'var(--color-muted)', fontWeight: 500, textAlign: 'left' };

  return (
    <section className="panel">
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', marginBottom: 'var(--space-3)' }}>
        <button className="can-back" onClick={onBack} type="button">
          <ChevronLeft size={16} />
          목록으로
        </button>
        <strong style={{ fontSize: 'var(--text-body)' }}>입찰 로그 · {title}</strong>
        <span style={{ marginLeft: 'auto', fontSize: 'var(--text-micro)', color: 'var(--color-muted)' }}>
          운영진만 보임 · 읽기 전용
        </span>
      </div>

      <div style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center', marginBottom: 'var(--space-3)' }}>
        <span style={{ fontSize: 'var(--text-micro)', color: 'var(--color-muted)' }}>전체 {audited.length}건</span>
        <span style={{ fontSize: 'var(--text-micro)', color: flaggedCount ? 'var(--color-danger)' : 'var(--color-muted)' }}>
          ⚠ 의심 {flaggedCount}건
        </span>
        <label style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-micro)' }}>
          <input checked={flaggedOnly} onChange={(e) => setFlaggedOnly(e.target.checked)} type="checkbox" />
          의심만 보기
        </label>
      </div>

      {shown.length === 0 ? (
        <p style={{ color: 'var(--color-muted)', fontSize: 'var(--text-meta)', padding: 'var(--space-4)', textAlign: 'center' }}>
          {audited.length === 0 ? '아직 입찰 기록이 없어요.' : '의심 입찰이 없어요.'}
        </p>
      ) : (
        <div style={{ overflowX: 'auto', border: '0.5px solid var(--color-border)', borderRadius: '12px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ background: 'var(--color-sunken)' }}>
                <th style={head}>물건</th>
                <th style={head}>입찰자</th>
                <th style={{ ...head, textAlign: 'right' }}>금액</th>
                <th style={head}>입력시각(클라)</th>
                <th style={head}>수신시각(서버)</th>
                <th style={head}>상태</th>
              </tr>
            </thead>
            <tbody style={{ fontVariantNumeric: 'tabular-nums' }}>
              {shown.map(({ bid, item, flags }) => {
                const bad = flags.length > 0;
                return (
                  <tr
                    key={bid.id}
                    style={{
                      borderTop: '0.5px solid var(--color-border)',
                      borderLeft: bad ? '3px solid var(--color-danger)' : '3px solid transparent',
                    }}
                  >
                    <td style={cell}>{item ? publicTitle(item) : '—'}</td>
                    <td style={cell}>{bid.name}</td>
                    <td style={{ ...cell, textAlign: 'right' }}>
                      {item?.kind === 'giveaway' ? '나눔' : formatPrice(bid.amount)}
                    </td>
                    <td style={{ ...cell, color: flags.includes('timeForgery') ? 'var(--color-danger)' : 'var(--color-muted)' }}>
                      {fmtTime(bid.createdAt)}
                    </td>
                    <td style={{ ...cell, color: flags.includes('timeForgery') || flags.includes('afterClose') ? 'var(--color-danger)' : 'var(--color-muted)' }}>
                      {fmtTime(bid.insertedAt)}
                    </td>
                    <td style={cell}>
                      {bad ? (
                        <span style={{ color: 'var(--color-danger)', fontWeight: 500 }}>
                          ⚠ {flags.map(flagLabel).join(' · ')}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--color-muted)' }}>정상</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p style={{ fontSize: 'var(--text-micro)', color: 'var(--color-muted)', marginTop: 'var(--space-3)', lineHeight: 1.6 }}>
        의심 표시는 자동 판정이라 단말 시계 오차 등으로 오탐이 있을 수 있어요. 최종 판단(무효 처리·낙찰 재조정)은 운영진이 확인 후 하세요.
      </p>
    </section>
  );
}
