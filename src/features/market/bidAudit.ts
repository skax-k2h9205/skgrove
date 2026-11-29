// 입찰 감사 — 운영진(커넥셔너) 입찰 로그에서 '의심 입찰'을 자동 표시하기 위한 순수 로직.
//
// 예방이 아니라 '사후 적발'이다. 입찰 동작은 바꾸지 않고, 이미 쌓인 기록에서 수상한 패턴만
// 가려낸다. 최종 판단(무효 처리 등)은 사람이 한다 — 여기서는 '의심' 신호만 단다.
//
// 신뢰의 근거는 서버가 찍은 inserted_at(위조 불가)이다. created_at(클라이언트가 보냄)과
// 비교해 시각 조작을, inserted_at 자체로 마감 후 입찰을 잡는다. inserted_at 이 없으면
// (옛 데이터·로컬 모드) 그 두 신호는 건너뛴다 — 없는 걸로 의심을 만들지 않는다.
import { bidsFor, effectiveCloseAt } from '../../marketRules';
import type { MarketBid, MarketItem } from '../../types';

export type BidFlag = 'afterClose' | 'timeForgery' | 'burst' | 'minStep';

const FLAG_LABEL: Record<BidFlag, string> = {
  afterClose: '마감 후',
  timeForgery: '시각 위조',
  burst: '연사',
  minStep: '최소가 위반',
};

export function flagLabel(flag: BidFlag): string {
  return FLAG_LABEL[flag];
}

export type AuditedBid = {
  bid: MarketBid;
  item: MarketItem | null;
  flags: BidFlag[];
};

export type AuditOptions = {
  /** 클라 시각과 서버 시각 차이가 이 값을 넘으면 '시각 위조' 의심. 단말 시계 오차 오탐을 줄이려 넉넉히. 기본 5분. */
  timeSkewMs?: number;
  /** '연사' 판정 시간 창. 기본 10초. */
  burstWindowMs?: number;
  /** 위 창 안에 같은 사람 입찰이 이 수 이상이면 '연사' 의심. 기본 10. */
  burstCount?: number;
};

const parse = (value?: string): number => (value ? Date.parse(value) : NaN);

/** 가장 믿을 수 있는 시각: 서버 수신(inserted_at) 우선, 없으면 클라(created_at). */
function stampOf(bid: MarketBid): number {
  const server = parse(bid.insertedAt);
  return Number.isNaN(server) ? parse(bid.createdAt) : server;
}

/**
 * 입찰들을 훑어 각 입찰에 의심 플래그를 단다. items 는 마감·최소가 판정에 쓴다.
 * 순수 함수 — 입력을 바꾸지 않고, 모든 입찰에 대해 {bid, item, flags} 를 돌려준다.
 */
export function auditBids(items: MarketItem[], bids: MarketBid[], opts: AuditOptions = {}): AuditedBid[] {
  const timeSkewMs = opts.timeSkewMs ?? 5 * 60_000;
  const burstWindowMs = opts.burstWindowMs ?? 10_000;
  const burstCount = opts.burstCount ?? 10;
  const itemById = new Map(items.map((item) => [item.id, item]));

  // 연사: 사람별 시각 목록을 모아, 어떤 입찰 주변(±창) 같은 사람 입찰 수가 기준 이상이면 그 입찰을 연사로 본다.
  const stampsByName = new Map<string, number[]>();
  for (const bid of bids) {
    const t = stampOf(bid);
    if (Number.isNaN(t)) continue;
    const list = stampsByName.get(bid.name);
    if (list) list.push(t);
    else stampsByName.set(bid.name, [t]);
  }
  const isBurst = (name: string, t: number): boolean => {
    const list = stampsByName.get(name);
    if (!list) return false;
    const near = list.filter((x) => x >= t - burstWindowMs && x <= t + burstWindowMs).length;
    return near >= burstCount;
  };

  // 최소가 위반: 경매 물건별로 제출 순서대로 훑으며, 각 입찰이 그 시점 최소 다음가를 지켰는지 본다.
  // (첫 입찰은 시작가 이상, 이후는 '현재 최고가 + 최소 인상폭' 이상 — minNextBid 와 같은 규칙)
  const minStepViolators = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'auction') continue;
    let highest: number | null = null;
    for (const bid of bidsFor(item.id, bids)) {
      const required = highest === null ? item.startPrice : highest + item.minStep;
      if (bid.amount < required) minStepViolators.add(bid.id);
      highest = highest === null ? bid.amount : Math.max(highest, bid.amount);
    }
  }

  return bids.map((bid) => {
    const item = itemById.get(bid.itemId) ?? null;
    const flags: BidFlag[] = [];
    const server = parse(bid.insertedAt);
    const client = parse(bid.createdAt);

    // 마감 후 — 서버 수신 시각이 실효 마감(연장 반영)보다 뒤. 서버 시각이 있을 때만 판정한다.
    if (item && !Number.isNaN(server)) {
      const close = parse(effectiveCloseAt(item));
      if (!Number.isNaN(close) && server > close) flags.push('afterClose');
    }
    // 시각 위조 — 클라가 적은 시각과 서버가 받은 시각 차이가 큼. 둘 다 있을 때만.
    if (!Number.isNaN(server) && !Number.isNaN(client) && Math.abs(server - client) > timeSkewMs) {
      flags.push('timeForgery');
    }
    // 연사 — 짧은 시간에 같은 사람 입찰이 몰림.
    const t = Number.isNaN(server) ? client : server;
    if (!Number.isNaN(t) && isBurst(bid.name, t)) flags.push('burst');
    // 최소 인상폭 위반.
    if (minStepViolators.has(bid.id)) flags.push('minStep');

    return { bid, item, flags };
  });
}
