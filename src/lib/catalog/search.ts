// 전체 검색 (S3, D114): 상품 13만 개를 한 번에 받지 않고, 진열대 빌드가 만든 작은 파일만 그때그때 받는다.
//   /catalog/search/meta.json        대분류별 문서 범위·블록 수·소분류 이름·같은 뜻 묶음 (작다)
//   /catalog/search/t-<n>.json       낱말 조각 SEARCH_SHARDS개: 낱말 → [이름에 든 문서, 그 밖(태그·설명·출처·소분류)에 든 문서]
//   /catalog/search/b-<대분류>-<k>.json  결과 카드 블록: 대분류 안 인기순으로 SEARCH_BLOCK장씩
//   /catalog/search/s-<대분류>-<소분류>.json  소분류 안 검색(N1): 소분류 인기순 자리 → 문서 번호 (SubDocsFile)
// 문서 번호는 대분류 순서 → 대분류 안 인기순이라, 대분류 묶기는 번호 범위로 하고 인기 많은 결과는 앞 블록에 모인다.
// 낱말 조각은 낱말의 앞 글자로 고르므로 앞부분만 쳐도(접두 일치) 한 조각만 받으면 된다.
// 한 앞부분에 낱말이 너무 몰리면(pro…·com…) 그 묶음만 네 번째 글자로 다시 나눈다 (SearchMeta.split, D167).
// 순수 함수 (DOM·Node API 없음). 빌드(scripts/catalog/build.ts)와 검색 섬(SearchPage)이 같이 쓴다. 시험: tests/lib/search.test.ts
import { tokenize } from '../search-tokenize.ts';
import { fnv1a } from './core.ts';

/** 낱말 조각 수 */
export const SEARCH_SHARDS = 512;
/** 낱말 조각 하나의 글자 수 기준 (약 gzip 45KB). 넘으면 가장 큰 앞부분 묶음을 나눈다 (splitHeavy, D167) */
export const SHARD_CHARS = 90_000;
/** 결과 카드 블록 하나의 문서 수. 결과는 블록 여기저기에 흩어지므로 작을수록 적게 받는다 (200 → 100, D167) */
export const SEARCH_BLOCK = 100;
/** 검색 결과 한 쪽의 카드 수 (2·3·4·5·6열이 모두 꽉 찬다) */
export const SEARCH_PAGE = 60;
/** 색인에 넣는 설명 글자 수 (색인 크기를 묶는다) */
export const INDEX_TEXT_MAX = 240;
/** 이름 밖(태그·설명)에서 이보다 많은 문서에 든 낱말은 흔한 말로 보고 그 목록을 싣지 않는다 (remote·api·정보 같은 말, 조각이 너무 커진다) */
export const COMMON_DF = 8000;

/** 영어 허사: 색인·질의에서 뺀다 */
const STOP = new Set(
  'a an and are as at be by can for from has have in into is it its of on or our that the this to use using via was we will with you your'.split(' '),
);

/** 색인 낱말: 검색 낱말 나누기(search-tokenize)에서 영어 허사와 한 글자 영문·숫자를 뺀다 */
export function indexTokens(text: string): string[] {
  return tokenize(text).filter((t) => !STOP.has(t) && !(t.length === 1 && /^[a-z0-9]$/.test(t)));
}

const ASCII = /^[a-z0-9]+$/;

/** 앞부분으로 찾을 수 있는 꼴: 영문·숫자는 세 글자부터, 한글은 두 글자부터 (더 짧으면 낱말 그대로만 찾는다) */
export function prefixable(token: string): boolean {
  return ASCII.test(token) ? token.length >= 3 : [...token].length >= 2;
}

/** 나눈 앞부분 묶음: 영문·숫자 앞 세 글자 → [첫 조각 번호, 조각 수]. 네 글자 넘는 낱말만 네 번째 글자로 나뉘어 있다 */
export type ShardSplit = Record<string, [number, number]>;

/** 낱말 → 조각 번호를 정하는 것 (SearchMeta가 이 모양이다) */
export interface ShardMap {
  /** 기본 조각 수 (나눈 조각은 이 번호 뒤에 붙는다) */
  shards: number;
  split?: ShardSplit;
}
const PLAIN: ShardMap = { shards: SEARCH_SHARDS };

/**
 * 낱말 조각 번호: 영문·숫자는 앞 세 글자, 한글은 앞 두 글자(더 짧으면 낱말 그대로)의 해시.
 * 앞부분이 같은 낱말은 늘 한 조각에 있어서, 앞부분으로 찾을 때도 조각 하나만 받는다. 나눈 묶음(split)은 네 번째 글자까지 본다.
 */
export function tokenShard(token: string, map: ShardMap = PLAIN): number {
  const ascii = ASCII.test(token);
  const head = [...token].slice(0, ascii ? 3 : 2).join('');
  const s = ascii && token.length > 3 ? map.split?.[head] : undefined;
  return s ? s[0] + (fnv1a(token.charAt(3)) % s[1]) : fnv1a(head) % map.shards;
}

/** 꼴 하나를 앞부분으로도 찾을 때 볼 조각들. 나눈 묶음의 앞 세 글자만 쳤으면(pro) 나눈 조각을 모두 본다 */
export function formShards(form: string, map: ShardMap = PLAIN): number[] {
  const own = tokenShard(form, map);
  const s = form.length === 3 ? map.split?.[form] : undefined;
  return s ? [own, ...Array.from({ length: s[1] }, (_, i) => s[0] + i)] : [own];
}

/** 조각 하나가 JSON에서 차지하는 글자 수 어림 */
const entryChars = (t: string, [n, o]: [string, string]): number => t.length + n.length + o.length + 11;

/**
 * 너무 큰 조각에서 가장 무거운 영문 앞부분 묶음부터 떼어 네 번째 글자로 나눈다 (빌드). shards 뒤에 새 조각을 붙이고 나눈 표를 돌려준다.
 * 상품이 늘면 'pro…'(project·product·prompt) 같은 묶음만 끝없이 커지는데, 조각 수를 늘려서는 한 묶음이 나뉘지 않는다.
 */
export function splitHeavy(shards: TokenShard[], limit: number = SHARD_CHARS): ShardSplit {
  const split: ShardSplit = {};
  const base = shards.length;
  for (let i = 0; i < base; i += 1) {
    const shard = shards[i] ?? {};
    const heads = new Map<string, number>();
    let size = 0;
    for (const [t, lists] of Object.entries(shard)) {
      const n = entryChars(t, lists);
      size += n;
      if (ASCII.test(t) && t.length > 3) heads.set(t.slice(0, 3), (heads.get(t.slice(0, 3)) ?? 0) + n);
    }
    for (const [head, n] of [...heads].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
      // 떼어도 별로 줄지 않는 작은 묶음은 그대로 둔다
      if (size <= limit || n < limit / 8) break;
      const parts = Math.min(16, Math.max(2, Math.ceil(n / (limit / 2))));
      split[head] = [shards.length, parts];
      for (let k = 0; k < parts; k += 1) shards.push({});
      for (const t of Object.keys(shard)) {
        if (!t.startsWith(head) || t.length <= 3 || !ASCII.test(t)) continue;
        const to = shards[tokenShard(t, { shards: base, split })];
        const lists = shard[t];
        if (to && lists) to[t] = lists;
        delete shard[t];
      }
      size -= n;
    }
  }
  return split;
}

/**
 * 오름차순 번호 목록 → 글자: 앞 번호와의 차이를 36진수로 '.' 이음, 차이 1이 3번 넘게 이어지면 '~길이'로 줄인다.
 * 예: [0, 5, 6, 7, 8, 9, 20] → "0.5.~4.b"
 */
export function encodePostings(ids: readonly number[]): string {
  const out: string[] = [];
  let prev = 0;
  let run = 0;
  const flush = (): void => {
    if (run >= 3) out.push(`~${run.toString(36)}`);
    else for (let r = 0; r < run; r += 1) out.push('1');
    run = 0;
  };
  for (let i = 0; i < ids.length; i += 1) {
    const v = ids[i] ?? 0;
    const d = i === 0 ? v : v - prev;
    prev = v;
    if (i > 0 && d === 1) {
      run += 1;
      continue;
    }
    flush();
    out.push(d.toString(36));
  }
  flush();
  return out.join('.');
}

export function decodePostings(s: string): number[] {
  const out: number[] = [];
  let prev = 0;
  let n = 0;
  let run = false;
  // split·parseInt로 조각 글을 만들지 않고 36진수를 바로 읽는다: 흔한 말은 목록이 10만 개를 넘는다 (MCP의 CPU 10ms, D167)
  for (let i = 0; i <= s.length; i += 1) {
    const c = i < s.length ? s.charCodeAt(i) : 46;
    if (c === 46) {
      if (i === 0) break;
      if (run) for (let r = 0; r < n; r += 1) out.push((prev += 1));
      else out.push((prev += n));
      n = 0;
      run = false;
    } else if (c === 126) run = true;
    else n = n * 36 + (c < 58 ? c - 48 : c - 87);
  }
  return out;
}

/** 대분류 하나의 문서 범위 */
export interface SearchCat {
  id: string;
  start: number;
  count: number;
}

export interface SearchMeta {
  v: 1;
  docs: number;
  /** 기본 낱말 조각 수와 나눈 묶음 (ShardMap) */
  shards: number;
  split?: ShardSplit;
  block: number;
  cats: SearchCat[];
  /** [대분류, 소분류, 이름, 상품 수] */
  subs: [string, string, string, number][];
  /** 같은 뜻 묶음 (data/search-words.json): 한 낱말이 들면 묶음의 다른 낱말도 찾는다 */
  syn: string[][];
  /** 흔한 말 (COMMON_DF): 이름 밖 목록이 없다. 질의에서는 꼭 들어야 하는 낱말로 보지 않는다 */
  common: string[];
}

/** 낱말 조각 파일: 낱말 → [이름 문서, 그 밖 문서] (encodePostings) */
export type TokenShard = Record<string, [string, string]>;

/** 질의 낱말 하나 = 고를 꼴 여럿. 문서는 꼴 하나에만 맞으면 이 낱말에 맞는다 */
export interface QueryTerm {
  text: string;
  /** 친 낱말과 조사 뗀 꼴: 앞부분으로도 찾는다 */
  forms: string[];
  /** 같은 뜻 낱말: 그대로만 찾는다 (weather → weathered, bot → bottle을 찾지 않게) */
  alts: string[];
  /** 흔한 말이라 없어도 되는 낱말 (있으면 점수만 더한다) */
  optional?: boolean;
}

const HANGUL = /^[가-힣]+$/;
const JOSA = ['에서', '으로', '은', '는', '이', '가', '을', '를', '에', '로', '와', '과', '의', '도', '만'];

function josaBase(w: string): string | null {
  for (const j of JOSA) if (w.length > j.length + 1 && w.endsWith(j)) return w.slice(0, -j.length);
  return null;
}

/** 같은 뜻 묶음을 낱말 → 다른 낱말들로 */
export function synonymMap(groups: readonly (readonly string[])[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const g of groups) {
    const words = g.map((w) => w.normalize('NFKC').toLowerCase().trim()).filter((w) => w !== '');
    for (const w of words) map.set(w, [...new Set([...(map.get(w) ?? []), ...words.filter((x) => x !== w)])]);
  }
  return map;
}

/** 검색어 → 질의 낱말 (영문·숫자 덩어리와 한글 덩어리, 허사는 뺀다, 8개까지). common = 흔한 말 (SearchMeta.common) */
export function queryTerms(q: string, syn: Map<string, string[]> = new Map(), common: ReadonlySet<string> = new Set()): QueryTerm[] {
  const words = q.normalize('NFKC').toLowerCase().match(/[a-z0-9]+|[가-힣]+/g) ?? [];
  const out: QueryTerm[] = [];
  const seen = new Set<string>();
  for (const w of words) {
    if (STOP.has(w) || seen.has(w)) continue;
    seen.add(w);
    const forms = new Set<string>([w]);
    const base = HANGUL.test(w) ? josaBase(w) : null;
    if (base) forms.add(base);
    const alts = new Set<string>();
    for (const f of forms) for (const x of syn.get(f) ?? []) for (const t of x.match(/[a-z0-9]+|[가-힣]+/g) ?? []) if (!forms.has(t)) alts.add(t);
    const term: QueryTerm = { text: w, forms: [...forms], alts: [...alts] };
    if (common.has(w)) term.optional = true;
    out.push(term);
    if (out.length === 8) break;
  }
  return out;
}

/** 이 질의가 받아야 할 낱말 조각 번호들 */
export function shardsFor(terms: readonly QueryTerm[], map: ShardMap = PLAIN): number[] {
  const set = new Set<number>();
  for (const t of terms) {
    for (const a of t.alts) set.add(tokenShard(a, map));
    for (const f of t.forms) {
      for (const n of formShards(f, map)) set.add(n);
      if (HANGUL.test(f) && f.length > 2) for (const b of bigramsOf(f)) set.add(tokenShard(b, map));
    }
  }
  return [...set].sort((a, b) => a - b);
}

function bigramsOf(w: string): string[] {
  const c = [...w];
  const out: string[] = [];
  for (let i = 0; i + 1 < c.length; i += 1) out.push(`${c[i] ?? ''}${c[i + 1] ?? ''}`);
  return out;
}

/** 이름 그대로 6 · 이름 앞부분 4 · 그 밖 그대로 2 · 그 밖 앞부분 1 */
const W = { nameExact: 6, namePrefix: 4, otherExact: 2, otherPrefix: 1 } as const;

/** 낱말 맞추기 선택. slack: 영문·숫자 꼴의 앞부분 맞추기를 꼴보다 이만큼 긴 낱말까지만 (MCP는 3: open → opens·opened·opening, openai는 뺀다). 없으면 끝까지 (사이트) */
export interface MatchOptions {
  slack?: number;
  /** 목록 풀기 (같은 목록을 여러 꼴·같은 뜻 낱말이 다시 풀 때 한 번만 풀도록 MCP가 기억하는 함수를 넘긴다) */
  decode?: (s: string) => number[];
  /** 이 문서들만 점수를 적는다 (MCP: 가장 드문 낱말의 문서로 좁혀 '그리고' 계산을 줄인다) */
  only?: (doc: number) => boolean;
  /** 조각의 낱말을 UTF-16 글자 순으로 늘어놓은 목록. 주면 앞부분 찾기를 이분 탐색으로 한다 (MCP가 조각마다 한 번 만들어 기억한다) */
  tokens?: (shard: TokenShard) => readonly string[];
  /** 이만큼 맞으면 그만 센다 (몇 개 넘는지만 알고 싶을 때) */
  enough?: number;
}

/** 조각에서 앞부분이 form인 낱말(form 자신 빼고, slack 길이 안)의 목록마다 fn을 부른다 */
function eachPrefixed(form: string, shard: TokenShard, opts: MatchOptions, fn: (lists: [string, string]) => void): void {
  const maxLen = opts.slack !== undefined && ASCII.test(form) ? form.length + opts.slack : Number.POSITIVE_INFINITY;
  const sorted = opts.tokens?.(shard);
  if (!sorted) {
    for (const [tok, lists] of Object.entries(shard)) if (tok !== form && tok.length <= maxLen && tok.startsWith(form)) fn(lists);
    return;
  }
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] ?? '') < form) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < sorted.length; i++) {
    const tok = sorted[i];
    if (tok === undefined || !tok.startsWith(form)) break;
    const lists = tok !== form && tok.length <= maxLen ? shard[tok] : undefined;
    if (lists) fn(lists);
  }
}

/** 꼴 하나가 어느 문서에 몇 점으로 맞는지. exactOnly면 낱말 그대로만 */
function formScores(form: string, shard: TokenShard | undefined, out: Map<number, number>, exactOnly = false, opts: MatchOptions = {}): void {
  if (!shard) return;
  // 영문·숫자 두 글자 이하·한글 한 글자는 그대로만 (ai → air를 찾지 않는다), 그 밖은 앞부분도
  const prefixOk = !exactOnly && prefixable(form);
  const decode = opts.decode ?? decodePostings;
  const only = opts.only;
  const enough = opts.enough ?? Number.POSITIVE_INFINITY;
  const put = (ids: string, score: number): void => {
    for (const d of decode(ids)) {
      if (out.size >= enough) return;
      if ((only === undefined || only(d)) && (out.get(d) ?? 0) < score) out.set(d, score);
    }
  };
  const exact = shard[form];
  if (exact) {
    put(exact[0], W.nameExact);
    put(exact[1], W.otherExact);
  }
  if (!prefixOk) return;
  eachPrefixed(form, shard, opts, (lists) => {
    put(lists[0], W.namePrefix);
    put(lists[1], W.otherPrefix);
  });
}

/** 세 글자 넘는 한글 꼴: 두 글자 조각이 모두 든 문서 (색인에 낱말 그대로는 없어도 '변수설정' → 변수·수설·설정) */
function bigramScores(form: string, get: (shard: number) => TokenShard | undefined, map: ShardMap, out: Map<number, number>, opts: MatchOptions = {}): void {
  const grams = bigramsOf(form);
  let acc: Map<number, number> | null = null;
  for (const g of grams) {
    const lists = get(tokenShard(g, map))?.[g];
    const here = new Map<number, number>();
    if (lists) {
      for (const d of decodePostings(lists[1])) here.set(d, W.otherPrefix);
      for (const d of decodePostings(lists[0])) here.set(d, W.namePrefix);
    }
    if (acc === null) acc = here;
    else {
      const next = new Map<number, number>();
      for (const [d, s] of acc) {
        const t = here.get(d);
        if (t !== undefined) next.set(d, Math.min(s, t));
      }
      acc = next;
    }
    if (acc.size === 0) return;
  }
  for (const [d, s] of acc ?? []) if ((opts.only === undefined || opts.only(d)) && (out.get(d) ?? 0) < s) out.set(d, s);
}

/**
 * 질의 낱말 하나가 맞을 문서 수의 어림 (목록 글자 길이의 합, 풀지 않는다). MCP가 가장 드문 낱말을 먼저 고를 때 쓴다.
 * 꼴 그대로·앞부분(slack 안)·같은 뜻 낱말 그대로의 목록을 센다. 두 글자 조각은 세지 않는다(어림이라 차례만 맞으면 된다)
 */
export function termWeight(term: QueryTerm, get: (shard: number) => TokenShard | undefined, map: ShardMap = PLAIN, opts: MatchOptions = {}): number {
  let n = 0;
  const add = (lists: [string, string] | undefined): void => {
    if (lists) n += lists[0].length + lists[1].length;
  };
  for (const f of term.forms) {
    for (const n of formShards(f, map)) {
      const shard = get(n);
      if (!shard) continue;
      add(shard[f]);
      if (prefixable(f)) eachPrefixed(f, shard, opts, add);
    }
  }
  for (const a of term.alts) add(get(tokenShard(a, map))?.[a]);
  return n;
}

/** 질의 낱말 하나에 맞는 문서 → 점수 (꼴 가운데 가장 높은 점수) */
export function termMatches(term: QueryTerm, get: (shard: number) => TokenShard | undefined, map: ShardMap = PLAIN, opts: MatchOptions = {}): Map<number, number> {
  const out = new Map<number, number>();
  for (const f of term.forms) {
    for (const n of formShards(f, map)) formScores(f, get(n), out, false, opts);
    if (HANGUL.test(f) && f.length > 2) bigramScores(f, get, map, out, opts);
  }
  for (const a of term.alts) formScores(a, get(tokenShard(a, map)), out, true, opts);
  return out;
}

export interface Hit {
  doc: number;
  score: number;
}

export interface SearchResult {
  /** 점수 높은 순 → 문서 번호(인기) 순 */
  hits: Hit[];
  /** 모든 낱말이 든 문서가 없어 하나라도 든 문서를 보인다 */
  loose: boolean;
}

/**
 * 질의 실행: 꼭 들어야 하는 낱말(흔한 말이 아닌 것)이 모두 든 문서(그리고)만, 점수 = 낱말마다 가장 높은 점수의 합(흔한 말은 들었을 때만 더한다).
 * 낱말이 모두 흔한 말이면 하나라도 든 문서. 그리고로 찾은 문서가 없고 꼭 들어야 하는 낱말이 둘 이상이면 하나라도 든 문서로 넓힌다 (loose).
 * 같은 점수는 문서 번호 순 = 대분류 안 인기순.
 */
export function runQuery(
  terms: readonly QueryTerm[],
  get: (shard: number) => TokenShard | undefined,
  map: ShardMap = PLAIN,
  keep?: (doc: number) => boolean,
): SearchResult {
  if (terms.length === 0) return { hits: [], loose: false };
  // keep: 소분류 안에서 찾을 때 그 소분류 문서만 남긴다. 낱말마다 먼저 거르므로 '그리고'·넓히기(loose)도 그 안에서 정한다
  return combineTerms(terms.map((t) => ({ m: keepOnly(termMatches(t, get, map), keep), optional: t.optional === true })));
}

/** 낱말 하나의 맞은 문서에서 keep에 드는 것만 남긴다 (keep이 없으면 그대로) */
export function keepOnly(m: Map<number, number>, keep?: (doc: number) => boolean): Map<number, number> {
  if (!keep) return m;
  for (const d of [...m.keys()]) if (!keep(d)) m.delete(d);
  return m;
}

/**
 * 낱말마다 맞은 문서(문서 → 점수)를 합친다: runQuery의 '그리고'·흔한 말·넓히기(loose) 규칙.
 * MCP(src/lib/mcp/tools.ts)는 친 낱말 그대로의 점수와 같은 뜻 낱말 점수를 따로 구한 뒤 이 함수로 두 번 합친다 (D154).
 */
export function combineTerms(per: readonly { m: Map<number, number>; optional: boolean }[], sorted = true, widen = true): SearchResult {
  if (per.length === 0) return { hits: [], loose: false };
  const required = per.filter((p) => !p.optional).map((p) => p.m);
  const optional = per.filter((p) => p.optional).map((p) => p.m);
  const orAll = (lists: Map<number, number>[]): Hit[] => {
    const sum = new Map<number, number>();
    for (const m of lists) for (const [d, sc] of m) sum.set(d, (sum.get(d) ?? 0) + sc);
    return [...sum].map(([doc, score]) => ({ doc, score }));
  };
  let loose = false;
  let hits: Hit[] = [];
  if (required.length === 0) hits = orAll(optional);
  else {
    const smallest = required.reduce((a, b) => (b.size < a.size ? b : a));
    for (const [doc] of smallest) {
      let score = 0;
      let ok = true;
      for (const m of required) {
        const sc = m.get(doc);
        if (sc === undefined) {
          ok = false;
          break;
        }
        score += sc;
      }
      if (!ok) continue;
      for (const m of optional) score += m.get(doc) ?? 0;
      hits.push({ doc, score });
    }
    // widen=false: 넓히지 않고 빈 결과를 돌려준다 (MCP는 흔한 낱말부터 하나씩 빼며 다시 찾는다)
    if (hits.length === 0 && required.length > 1 && widen) {
      loose = true;
      hits = orAll(per.map((p) => p.m));
    }
  }
  // sorted=false: 부르는 쪽이 자기 순서로 다시 줄 세운다 (같은 일을 두 번 하지 않게)
  if (sorted) hits.sort((a, b) => b.score - a.score || a.doc - b.doc);
  return { hits, loose };
}

/** 결과를 대분류별로 나눈다 (문서 번호 범위). 대분류 순서는 진열대 순서 그대로 */
export function groupByCategory(hits: readonly Hit[], cats: readonly SearchCat[]): Map<string, Hit[]> {
  const out = new Map<string, Hit[]>(cats.map((c) => [c.id, []]));
  for (const h of hits) {
    const c = cats.find((x) => h.doc >= x.start && h.doc < x.start + x.count);
    if (c) out.get(c.id)?.push(h);
  }
  return out;
}

/** 문서 → 결과 카드 블록 (대분류, 블록 번호, 블록 안 자리) */
export function blockOf(doc: number, cats: readonly SearchCat[], block: number = SEARCH_BLOCK): { cat: string; k: number; at: number } | null {
  const c = cats.find((x) => doc >= x.start && doc < x.start + x.count);
  if (!c) return null;
  const local = doc - c.start;
  return { cat: c.id, k: Math.floor(local / block), at: local % block };
}

/**
 * 소분류 안 검색 파일 (/catalog/search/s-<대분류>-<소분류>.json, N1): 소분류 인기순 자리마다 그 재료의 검색 문서 번호.
 * 대분류 문서 번호도 같은 인기 비교로 매겼으므로 소분류 자리 순서대로 문서 번호가 커진다(asc, encodePostings로 짧게).
 * 다른 소분류에 먼저 놓인 같은 재료처럼 순서를 어기는 자리만 따로 [자리, 문서 번호]로 싣는다(extra).
 */
export interface SubDocsFile {
  v: 1;
  total: number;
  asc: string;
  extra: [number, number][];
}

/** 소분류 인기순 자리 → 문서 번호 목록을 파일 모양으로 */
export function encodeSubDocs(docs: readonly number[]): SubDocsFile {
  const asc: number[] = [];
  const extra: [number, number][] = [];
  let last = -1;
  docs.forEach((d, pos) => {
    if (d > last) {
      asc.push(d);
      last = d;
    } else extra.push([pos, d]);
  });
  return { v: 1, total: docs.length, asc: encodePostings(asc), extra };
}

/** 파일 → 문서 번호 → 소분류 인기순 자리 */
export function decodeSubDocs(file: SubDocsFile): Map<number, number> {
  const out = new Map<number, number>();
  const skip = new Set<number>();
  for (const [pos, d] of file.extra) {
    out.set(d, pos);
    skip.add(pos);
  }
  const asc = decodePostings(file.asc);
  let i = 0;
  for (let pos = 0; pos < file.total && i < asc.length; pos += 1) {
    if (skip.has(pos)) continue;
    out.set(asc[i] ?? -1, pos);
    i += 1;
  }
  return out;
}

/** 소분류 안 결과 한 줄: 소분류 인기순 자리와 점수 */
export interface PosHit {
  pos: number;
  score: number;
}

/** 검색 결과(문서 번호)를 소분류 인기순 자리로: 점수 높은 순 → 인기순 */
export function hitsInSub(hits: readonly Hit[], posOf: ReadonlyMap<number, number>): PosHit[] {
  const out: PosHit[] = [];
  for (const h of hits) {
    const pos = posOf.get(h.doc);
    if (pos !== undefined) out.push({ pos, score: h.score });
  }
  return out.sort((a, b) => b.score - a.score || a.pos - b.pos);
}

/** 소분류 이름·id로 맞는 소분류 (질의 낱말 하나라도) */
export function matchSubs(terms: readonly QueryTerm[], subs: SearchMeta['subs']): SearchMeta['subs'] {
  if (terms.length === 0) return [];
  const norm = (s: string): string => s.normalize('NFKC').toLowerCase();
  return subs.filter(([, sub, name]) => {
    const hay = `${norm(name)} ${norm(sub)}`;
    return terms.every((t) => t.forms.some((f) => hay.includes(f)) || t.alts.some((f) => f.length > 2 && hay.includes(f)));
  });
}
