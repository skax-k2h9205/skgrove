// 이음장터 영속화 — Supabase 있으면 DB, 없으면 localStorage.
// gatheringStore 와 같은 규약(load*/save*)을 따르고, 입찰은 신청과 같은 이유로 다르게 다룬다.
//
// 입찰은 통째로 upsert 하지 않고 한 건씩 insert 한다. 배열을 덮어쓰면 두 사람이 같은
// 순간에 입찰할 때 나중 쓰기가 앞 쓰기를 지워 한 건이 조용히 사라진다.
// 경매에서 그 버그는 "분명 넣었는데 없다"가 되어 신뢰를 가장 크게 깬다.
import { rememberRemote, syncRows } from './remoteTable';
import { supabase } from './supabaseClient';
import type { GatheringPoster, MarketBid, MarketComment, MarketFavorite, MarketItem, MarketKind } from './types';
import { getCurrentTenantId, tenantPath, withTenant } from './tenantContext';

const ITEMS_KEY = 'skgrove:marketItems';
const BIDS_KEY = 'skgrove:marketBids';
const COMMENTS_KEY = 'skgrove:marketComments';
const FAVORITES_KEY = 'skgrove:marketFavorites';
const ITEMS_TABLE = 'market_items';
const COMMENTS_TABLE = 'market_comments';
const FAVORITES_TABLE = 'market_favorites';
const COMMENT_WRITE_KEYS = ['id', 'item_id', 'author', 'body', 'created_at', 'liked_by', 'parent_id'];
const ITEM_WRITE_KEYS = ['id', 'kind', 'title', 'description', 'start_price', 'min_step', 'close_at',
  'extended_to', 'place', 'image_url', 'poster', 'seller', 'created_at', 'canceled',
  'seller_done', 'buyer_done', 'event_tag', 'mystery', 'revealed_at'];
const BIDS_TABLE = 'market_bids';
const IMAGE_BUCKET = 'market-images';

type ItemRow = {
  id: string;
  kind?: string | null;
  title?: string | null;
  description?: string | null;
  start_price?: number | null;
  min_step?: number | null;
  close_at?: string | null;
  extended_to?: string | null;
  place?: string | null;
  image_url?: string | null;
  poster?: unknown;
  seller?: string | null;
  created_at?: string | null;
  canceled?: boolean | null;
  seller_done?: boolean | null;
  buyer_done?: boolean | null;
  event_tag?: string | null;
  mystery?: boolean | null;
  revealed_at?: string | null;
};

type BidRow = {
  id: string;
  item_id: string;
  name: string;
  amount?: number | null;
  created_at?: string | null;
  inserted_at?: string | null;
};

type FavoriteRow = {
  item_id: string;
  name: string;
  created_at?: string | null;
};

type CommentRow = {
  id: string;
  item_id: string;
  author?: string | null;
  body?: string | null;
  created_at?: string | null;
  liked_by?: unknown;
  parent_id?: string | null;
};

function readLocal<T>(key: string, fallback: T[]): T[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocal<T>(key: string, value: T[]) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 용량 초과 등. 저장이 안 돼도 화면은 계속 돌아야 한다.
  }
}

function itemFromRow(row: ItemRow): MarketItem {
  return {
    id: row.id,
    kind: (row.kind === 'giveaway' ? 'giveaway' : 'auction') as MarketKind,
    title: row.title ?? '',
    desc: row.description ?? '',
    // 음수 가격은 뜻이 없다. 값이 깨져도 화면이 이상해지지 않도록 여기서 접는다.
    startPrice: typeof row.start_price === 'number' && row.start_price > 0 ? row.start_price : 0,
    minStep: typeof row.min_step === 'number' && row.min_step > 0 ? row.min_step : 0,
    closeAt: row.close_at ?? '',
    extendedTo: row.extended_to ?? undefined,
    eventTag: row.event_tag ?? undefined,
    mystery: Boolean(row.mystery),
    revealedAt: row.revealed_at ?? undefined,
    place: row.place ?? '',
    imageUrl: row.image_url ?? undefined,
    poster: (row.poster as GatheringPoster | null) ?? undefined,
    seller: row.seller ?? '',
    createdAt: row.created_at?.slice(0, 10) ?? '',
    canceled: Boolean(row.canceled),
    sellerDone: Boolean(row.seller_done),
    buyerDone: Boolean(row.buyer_done),
  };
}

function itemToRow(item: MarketItem): ItemRow {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    description: item.desc,
    start_price: item.startPrice,
    min_step: item.minStep,
    close_at: item.closeAt,
    extended_to: item.extendedTo ?? null,
    event_tag: item.eventTag ?? null,
    mystery: Boolean(item.mystery),
    revealed_at: item.revealedAt ?? null,
    place: item.place,
    image_url: item.imageUrl ?? null,
    poster: item.poster ?? null,
    seller: item.seller,
    created_at: item.createdAt,
    canceled: item.canceled,
    seller_done: item.sellerDone,
    buyer_done: item.buyerDone,
  };
}

export async function loadMarketItems(): Promise<MarketItem[]> {
  if (supabase) {
    const { data, error } = await withTenant(supabase.from(ITEMS_TABLE).select('*')).order('close_at', { ascending: false });
    if (!error && data) {
      const rows = (data as ItemRow[]).map(itemFromRow);
      rememberRemote(ITEMS_TABLE, data as unknown as Record<string, unknown>[], ITEM_WRITE_KEYS);
      writeLocal(ITEMS_KEY, rows);
      return rows;
    }
  }
  return readLocal<MarketItem>(ITEMS_KEY, []);
}

export async function saveMarketItems(items: MarketItem[]) {
  writeLocal(ITEMS_KEY, items);
  await syncRows(ITEMS_TABLE, items.map(itemToRow));
}

export async function deleteMarketItemRecord(id: string) {
  if (!supabase) return;
  const { error } = await supabase.from(ITEMS_TABLE).delete().eq('id', id);
  if (error) {
    console.warn('Supabase market item delete failed. Local fallback is still updated.', error);
  }
}

/**
 * 물건에 딸린 입찰을 통째로 지운다. market_bids 는 item 에 FK 가 없어(스키마상 item_id 는 text)
 * 물건을 지워도 입찰이 남는다. 물건 완전 삭제 때 호출해 함께 정리한다.
 */
export async function deleteMarketBidsForItem(itemId: string) {
  if (!supabase) return;
  const { error } = await supabase.from(BIDS_TABLE).delete().eq('item_id', itemId);
  if (error) {
    console.warn('Supabase market bids delete failed. Local fallback is still updated.', error);
  }
}

export async function loadMarketBids(): Promise<MarketBid[]> {
  if (supabase) {
    const { data, error } = await withTenant(supabase.from(BIDS_TABLE).select('*')).order('created_at', { ascending: true });
    if (!error && data) {
      const rows = (data as BidRow[]).map((row) => ({
        id: row.id,
        itemId: row.item_id,
        name: row.name,
        amount: typeof row.amount === 'number' ? row.amount : 0,
        createdAt: row.created_at ?? '',
        insertedAt: row.inserted_at ?? undefined,
      }));
      writeLocal(BIDS_KEY, rows);
      return rows;
    }
  }
  return readLocal<MarketBid>(BIDS_KEY, []);
}

/** 로컬 미러. DB 를 단일 소스로 두되 오프라인에서도 목록이 보이게 한다. */
export function cacheMarketBids(bids: MarketBid[]) {
  writeLocal(BIDS_KEY, bids);
}

/*
  입찰 한 건만 넣는다. 배열 통째로 저장하지 않는 이유는 파일 머리말에 적었다.
  insert 가 실패하면 화면에도 반영하지 않아야 "입찰됐다고 나오는데 목록에 없는"
  상태를 만들지 않는다 — 그래서 성공 여부를 돌려준다.
*/
export async function insertMarketBid(bid: MarketBid): Promise<boolean> {
  if (!supabase) return true;
  const { error } = await supabase.from(BIDS_TABLE).insert({
    id: bid.id,
    item_id: bid.itemId,
    name: bid.name,
    amount: bid.amount,
    created_at: bid.createdAt,
    tenant_id: getCurrentTenantId(),
  });
  if (error) {
    console.warn('Supabase market bid insert failed.', error);
    return false;
  }
  return true;
}

/*
  입찰(신청) 한 건만 지운다. 추첨 나눔에서 마감 전 '신청 취소'에 쓴다 — 경매 입찰은
  취소할 수 없고, 선착순 나눔은 받는 즉시 끝나 취소 개념이 없다. insert 와 같은 규약으로
  DB 삭제가 실패하면 화면에서도 지우지 않는다("취소됐다는데 목록엔 남은" 상태 방지).
*/
export async function deleteMarketBid(id: string): Promise<boolean> {
  if (!supabase) return true;
  const { error } = await supabase.from(BIDS_TABLE).delete().eq('id', id);
  if (error) {
    console.warn('Supabase market bid delete failed.', error);
    return false;
  }
  return true;
}

// ── 관심(찜) — 당근마켓식 공개 수요 신호 ──
// "N명이 관심" 을 보여주려면 모두가 함께 보는 공유 데이터여야 한다. 입찰과 같은 이유로
// 물건 안에 배열로 넣지 않고 (물건, 사람) 당 한 줄로 따로 둔다 — 두 사람이 같은 순간에
// 눌러도 서로의 하트를 지우지 않는다. 기본키가 (item_id, name) 이라 중복 삽입은 멱등하다.
export async function loadMarketFavorites(): Promise<MarketFavorite[]> {
  if (supabase) {
    const { data, error } = await withTenant(supabase.from(FAVORITES_TABLE).select('*'));
    if (!error && data) {
      const rows = (data as FavoriteRow[]).map((row) => ({
        itemId: row.item_id,
        name: row.name,
        createdAt: row.created_at ?? '',
      }));
      writeLocal(FAVORITES_KEY, rows);
      return rows;
    }
  }
  return readLocal<MarketFavorite>(FAVORITES_KEY, []);
}

/** 로컬 미러. DB 를 단일 소스로 두되 오프라인에서도 관심 수가 보이게 한다. */
export function cacheMarketFavorites(favorites: MarketFavorite[]) {
  writeLocal(FAVORITES_KEY, favorites);
}

/*
  관심 한 줄만 넣는다(멱등 upsert — 더블탭해도 (item_id,name) 기본키라 한 줄).
  화면은 낙관적으로 먼저 켜고(하트는 가볍다), 실패 여부는 boolean 으로 돌려준다 —
  다음 새로고침(refreshMarket)에서 DB 기준으로 수가 다시 맞춰진다.
*/
export async function insertMarketFavorite(favorite: MarketFavorite): Promise<boolean> {
  if (!supabase) return true;
  const { error } = await supabase.from(FAVORITES_TABLE).upsert(
    {
      item_id: favorite.itemId,
      name: favorite.name,
      created_at: favorite.createdAt,
      tenant_id: getCurrentTenantId(),
    },
    { onConflict: 'item_id,name' },
  );
  if (error) {
    console.warn('Supabase market favorite insert failed.', error);
    return false;
  }
  return true;
}

/** 내 관심 한 줄만 지운다(이 물건, 나). insert 와 같은 규약 — 낙관적 갱신, 실패 시 false. */
export async function deleteMarketFavorite(itemId: string, name: string): Promise<boolean> {
  if (!supabase) return true;
  const { error } = await supabase.from(FAVORITES_TABLE).delete().eq('item_id', itemId).eq('name', name);
  if (error) {
    console.warn('Supabase market favorite delete failed.', error);
    return false;
  }
  return true;
}

/**
 * 물건에 딸린 관심(찜)을 통째로 지운다. market_favorites 도 입찰과 같이 item 에 FK 가 없어
 * 물건을 지워도 남는다. 물건 완전 삭제 때 호출해 함께 정리한다(고아 관심 행 방지).
 */
export async function deleteMarketFavoritesForItem(itemId: string) {
  if (!supabase) return;
  const { error } = await supabase.from(FAVORITES_TABLE).delete().eq('item_id', itemId);
  if (error) {
    console.warn('Supabase market favorites delete failed. Local fallback is still updated.', error);
  }
}

// ── 게시글 댓글 (유머 댓글과 동일 규약) ──
function commentFromRow(row: CommentRow): MarketComment {
  return {
    id: row.id,
    itemId: row.item_id,
    author: row.author ?? '',
    body: row.body ?? '',
    createdAt: row.created_at ?? '',
    likedBy: Array.isArray(row.liked_by) ? (row.liked_by as string[]) : [],
    parentId: row.parent_id ?? undefined,
  };
}
function commentToRow(comment: MarketComment): CommentRow {
  return {
    id: comment.id,
    item_id: comment.itemId,
    author: comment.author,
    body: comment.body,
    created_at: comment.createdAt,
    liked_by: comment.likedBy ?? [],
    parent_id: comment.parentId ?? null,
  };
}

export async function loadMarketComments(): Promise<MarketComment[]> {
  if (supabase) {
    const { data, error } = await withTenant(supabase.from(COMMENTS_TABLE).select('*')).order('created_at', { ascending: true });
    if (!error && data) {
      const rows = (data as CommentRow[]).map(commentFromRow);
      rememberRemote(COMMENTS_TABLE, data as unknown as Record<string, unknown>[], COMMENT_WRITE_KEYS);
      writeLocal(COMMENTS_KEY, rows);
      return rows;
    }
  }
  return readLocal<MarketComment>(COMMENTS_KEY, []);
}

export async function saveMarketComments(comments: MarketComment[]) {
  writeLocal(COMMENTS_KEY, comments);
  await syncRows(COMMENTS_TABLE, comments.map(commentToRow));
}

let commentSequence = 0;
export function makeMarketCommentId() {
  commentSequence += 1;
  return `MKC-${Date.now().toString(36).toUpperCase()}-${commentSequence.toString(36).toUpperCase()}`;
}

/**
 * 사진 업로드. Supabase 가 없으면 브라우저 안에서만 보이는 objectURL 로 폴백한다.
 * 로컬 개발에서도 첨부 흐름을 끝까지 확인할 수 있어야 한다.
 */
export async function uploadMarketImage(itemId: string, file: File) {
  if (!supabase) return { imageUrl: URL.createObjectURL(file) };

  const safeName = file.name.replace(/[^\w.\-]+/g, '_');
  const storagePath = tenantPath(`${itemId}/${safeName}`);
  const { error } = await supabase.storage.from(IMAGE_BUCKET).upload(storagePath, file, {
    cacheControl: '3600',
    upsert: true,
  });

  if (error) {
    console.warn('Supabase market image upload failed. The item is saved without a photo.', error);
    // 업로드가 실패했는데 objectURL 을 돌려주면 그 값이 그대로 DB 에 저장된다.
    // blob: 은 만든 탭에서만 열리는 주소라, 다른 사람에게는 영영 깨진 이미지가 된다.
    // 저장할 값이 없을 때는 없다고 말한다 — 화면은 이미지 없이도 성립한다.
    return { imageUrl: '' };
  }

  const { data } = supabase.storage.from(IMAGE_BUCKET).getPublicUrl(storagePath);
  return { imageUrl: data.publicUrl };
}
