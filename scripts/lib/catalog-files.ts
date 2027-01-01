// 출처 파일 읽기 (D167). 출처 하나는 보통 <출처>.json 하나지만, 상품이 아주 많은 출처(공식 MCP 등록소)는 <출처>.0.json … <출처>.<n-1>.json으로 나눠 둔다.
// GitHub는 파일 하나가 100MB를 넘으면 푸시를 거절한다(50MB부터 경고). 나누지 않으면 매일 갱신이 그날 멈춘다.
// 나눈 파일도 저마다 온전한 출처 파일(머리 + items)이고, 상품은 id 해시로 자리를 정해 늘 같은 파일에 있다(바뀐 상품만 바뀐 줄로 보인다).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cmpText, fnv1a } from '../../src/lib/catalog/core.ts';

/** 파일 하나에 담는 상품 수의 기준: 한 줄 약 760바이트라 2만 개 ≈ 15MB */
export const PART_ITEMS = 20_000;

const PART = /^(.+)\.\d+\.json$/;

/** 나눈 파일 이름 → 출처 파일 이름 (mcp-registry.3.json → mcp-registry.json). 나누지 않은 이름은 그대로 */
export function sourceFileName(name: string): string {
  const m = PART.exec(name);
  return m ? `${m[1] ?? ''}.json` : name;
}

/** 파일을 몇 개로 나눌지: 1, 2, 4, 8… 한 번 늘린 수는 줄이지 않는다(문턱에서 날마다 다시 나뉘면 커밋이 커진다) */
export function partCount(items: number, before = 1): number {
  let n = Math.max(1, before);
  while (items > n * PART_ITEMS) n *= 2;
  return n;
}

/** 상품이 놓일 파일 번호 */
export function partOf(id: string, parts: number): number {
  return fnv1a(id) % parts;
}

export interface SourceEntry {
  /** 출처 파일 이름 (<출처>.json). 나눈 출처도 이 이름으로 부른다 */
  name: string;
  /** 실제 파일들 */
  files: string[];
}

/** 대분류 폴더의 출처들 (index.json은 뺀다, 이름 순) */
export function sourceEntries(dir: string): SourceEntry[] {
  if (!existsSync(dir)) return [];
  const byName = new Map<string, string[]>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'index.json').sort()) {
    const name = sourceFileName(f);
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  return [...byName].sort(([a], [b]) => cmpText(a, b)).map(([name, files]) => ({ name, files }));
}

const cmpId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 출처 하나를 읽는다. 나눈 파일이면 합쳐 가져오기(writeCatalog)와 같은 글자 순으로 늘어놓는다(나누기 전과 같은 차례) */
export function readSource<F extends { items?: unknown }>(dir: string, entry: SourceEntry): F {
  const parts = entry.files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as F);
  const first = parts[0];
  if (!first) throw new Error(`${entry.name}: 파일이 없다`);
  if (parts.length === 1) return first;
  const items = parts.flatMap((p) => (Array.isArray(p.items) ? (p.items as { id: string }[]) : [])).sort(cmpId);
  return { ...first, count: items.length, items };
}
