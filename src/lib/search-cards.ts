// 검색 문서 번호 → 카드 (D114·D167): 결과 카드 블록(/catalog/search/b-<대분류>-<k>.json)에서 필요한 것만 받는다.
// 전체 검색(SearchPage)과 소분류 목록(Listing, 결과가 흩어져 있을 때)이 같이 쓴다. 받은 블록은 기억해 두어 다시 받지 않는다.
import type { SearchMeta } from './catalog/search.ts';
import { blockOf } from './catalog/search.ts';
import type { Card } from './catalog/types.ts';
import { searchBlockPath } from './routes.ts';

const blocks = new Map<string, Promise<Card[]>>();

function block(cat: string, k: number): Promise<Card[]> {
  const url = searchBlockPath(cat, k);
  let p = blocks.get(url);
  if (!p) {
    p = fetch(url).then((r) => {
      if (!r.ok) throw new Error(String(r.status));
      return r.json() as Promise<Card[]>;
    });
    blocks.set(url, p);
    p.catch(() => blocks.delete(url));
  }
  return p;
}

/** 이 문서들이 든 블록 수 */
export function blockCount(docs: readonly number[], meta: SearchMeta): number {
  return new Set(docs.map((d) => blockOf(d, meta.cats, meta.block)).map((w) => (w ? `${w.cat}-${w.k}` : ''))).size;
}

/** 문서 번호 순서 그대로의 카드 */
export async function cardsByDoc(docs: readonly number[], meta: SearchMeta): Promise<Card[]> {
  const cards = await Promise.all(
    docs.map(async (d) => {
      const w = blockOf(d, meta.cats, meta.block);
      return w ? (await block(w.cat, w.k))[w.at] : undefined;
    }),
  );
  return cards.filter((c): c is Card => c !== undefined);
}
