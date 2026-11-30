import { describe, expect, it } from 'vitest';
import type { MarketBid, MarketItem } from '../../types';
import { auditBids, type BidFlag } from './bidAudit';

function item(partial: Partial<MarketItem> & Pick<MarketItem, 'id'>): MarketItem {
  return {
    kind: 'auction',
    title: '',
    desc: '',
    startPrice: 10000,
    minStep: 1000,
    closeAt: '2026-11-30T12:50',
    place: '',
    seller: '판매자',
    createdAt: '2026-11-30',
    canceled: false,
    sellerDone: false,
    buyerDone: false,
    ...partial,
  };
}

// created_at(클라)·inserted_at(서버)을 UTC ISO 로. 테스트 가독성 위해 KST(+09:00) 를 UTC 로 환산해 받는다.
const kst = (hhmm: string) => `2026-11-30T${hhmm}:00+09:00`;

function bid(partial: Partial<MarketBid> & Pick<MarketBid, 'id' | 'amount'>): MarketBid {
  return {
    itemId: 'A',
    name: '입찰자',
    createdAt: kst('12:30'),
    insertedAt: kst('12:30'),
    ...partial,
  };
}

const flagsOf = (audited: ReturnType<typeof auditBids>, id: string): BidFlag[] =>
  audited.find((a) => a.bid.id === id)?.flags ?? [];

describe('auditBids — 입찰 감사', () => {
  it('정상 입찰은 플래그가 없다', () => {
    const items = [item({ id: 'A' })];
    const bids = [
      bid({ id: 'b1', amount: 10000, createdAt: kst('12:30'), insertedAt: kst('12:30') }),
      bid({ id: 'b2', amount: 11000, createdAt: kst('12:40'), insertedAt: kst('12:40') }),
    ];
    expect(flagsOf(auditBids(items, bids), 'b1')).toEqual([]);
    expect(flagsOf(auditBids(items, bids), 'b2')).toEqual([]);
  });

  it('마감(12:50) 후 서버 수신이면 afterClose', () => {
    const items = [item({ id: 'A', closeAt: '2026-11-30T12:50' })];
    const bids = [bid({ id: 'late', amount: 20000, createdAt: kst('12:49'), insertedAt: kst('13:05') })];
    expect(flagsOf(auditBids(items, bids), 'late')).toContain('afterClose');
  });

  // 소프트클로즈를 없앴으므로 마감은 closeAt 하나로 끝난다 — extendedTo 가 남아 있어도
  // 그 뒤 서버 수신 입찰은 마감 후로 잡힌다.
  it('옛 extendedTo 가 있어도 closeAt 뒤 수신이면 afterClose', () => {
    const items = [item({ id: 'A', closeAt: '2026-11-30T12:50', extendedTo: '2026-11-30T12:55' })];
    const bids = [bid({ id: 'late', amount: 20000, createdAt: kst('12:53'), insertedAt: kst('12:53') })];
    expect(flagsOf(auditBids(items, bids), 'late')).toContain('afterClose');
  });

  it('클라 시각과 서버 시각 차이가 크면 timeForgery', () => {
    const items = [item({ id: 'A' })];
    // 클라는 12:49라 적었는데 서버는 13:10에 받음 → 21분 차이
    const bids = [bid({ id: 'forge', amount: 20000, createdAt: kst('12:49'), insertedAt: kst('13:10') })];
    expect(flagsOf(auditBids(items, bids), 'forge')).toContain('timeForgery');
  });

  it('작은 시계 오차(수십 초)는 timeForgery 로 보지 않는다', () => {
    const items = [item({ id: 'A' })];
    const bids = [bid({ id: 'skew', amount: 20000, createdAt: '2026-11-30T03:40:05Z', insertedAt: '2026-11-30T03:40:40Z' })];
    expect(flagsOf(auditBids(items, bids), 'skew')).not.toContain('timeForgery');
  });

  it('짧은 시간에 같은 사람이 몰아 넣으면 burst', () => {
    const items = [item({ id: 'A' })];
    const base = Date.parse(kst('12:30'));
    const bids = Array.from({ length: 12 }, (_, i) =>
      bid({
        id: `burst-${i}`,
        amount: 10000 + i * 1000,
        name: '봇',
        createdAt: new Date(base + i * 200).toISOString(),
        insertedAt: new Date(base + i * 200).toISOString(),
      }),
    );
    // 2.4초 안에 12건 → 전부 연사로 표시
    const audited = auditBids(items, bids);
    expect(flagsOf(audited, 'burst-0')).toContain('burst');
    expect(flagsOf(audited, 'burst-11')).toContain('burst');
  });

  it('최소 인상폭보다 낮게 부르면 minStep', () => {
    const items = [item({ id: 'A', startPrice: 10000, minStep: 1000 })];
    const bids = [
      bid({ id: 'b1', amount: 10000, createdAt: kst('12:31'), insertedAt: kst('12:31') }), // 시작가 OK
      bid({ id: 'b2', amount: 10500, createdAt: kst('12:32'), insertedAt: kst('12:32') }), // 10000+1000=11000 필요 → 위반
    ];
    const audited = auditBids(items, bids);
    expect(flagsOf(audited, 'b1')).not.toContain('minStep');
    expect(flagsOf(audited, 'b2')).toContain('minStep');
  });

  it('서버 시각(inserted_at)이 없으면 afterClose·timeForgery 는 건너뛴다(오탐 방지)', () => {
    const items = [item({ id: 'A', closeAt: '2026-11-30T12:50' })];
    // 서버 시각 없음 + 클라는 마감 한참 뒤·시각도 수상하지만 서버 근거가 없어 판정 보류
    const bids = [bid({ id: 'nolog', amount: 20000, createdAt: kst('13:30'), insertedAt: undefined })];
    const flags = flagsOf(auditBids(items, bids), 'nolog');
    expect(flags).not.toContain('afterClose');
    expect(flags).not.toContain('timeForgery');
  });

  it('나눔(giveaway)은 최소가 위반을 보지 않는다', () => {
    const items = [item({ id: 'G', kind: 'giveaway', startPrice: 0, minStep: 0 })];
    const bids = [bid({ id: 'g1', itemId: 'G', amount: 0, createdAt: kst('12:31'), insertedAt: kst('12:31') })];
    expect(flagsOf(auditBids(items, bids), 'g1')).not.toContain('minStep');
  });
});
