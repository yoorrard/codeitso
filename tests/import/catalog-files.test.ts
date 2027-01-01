// 나눈 출처 파일 (scripts/lib/catalog-files.ts, D167): 이름, 나누는 수, 읽어 합치기.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PART_ITEMS, partCount, partOf, readSource, sourceEntries, sourceFileName } from '../../scripts/lib/catalog-files.ts';

const dir = mkdtempSync(join(tmpdir(), 'catalog-files-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const put = (name: string, body: unknown): void => writeFileSync(join(dir, name), JSON.stringify(body));

describe('나눈 출처 파일', () => {
  it('나눈 파일 이름은 출처 이름으로 모인다', () => {
    expect(sourceFileName('mcp-registry.12.json')).toBe('mcp-registry.json');
    expect(sourceFileName('mcp-registry.json')).toBe('mcp-registry.json');
    expect(sourceFileName('data/catalog/ai/mcp-registry.0.json')).toBe('data/catalog/ai/mcp-registry.json');
  });

  it('나누는 수는 두 배씩 늘고, 한 번 늘면 줄지 않는다', () => {
    expect(partCount(0)).toBe(1);
    expect(partCount(PART_ITEMS)).toBe(1);
    expect(partCount(PART_ITEMS + 1)).toBe(2);
    expect(partCount(110_581)).toBe(8);
    expect(partCount(300_000)).toBe(16);
    expect(partCount(10, 8)).toBe(8);
  });

  it('나눈 파일을 하나로 읽는다: 상품은 id 순, 개수는 합', () => {
    const ids = ['s:a', 's:b', 's:c', 's:d', 's:e'];
    const head = { source: { id: 's' }, available: 9 };
    for (const i of [0, 1]) {
      const items = ids.filter((id) => partOf(id, 2) === i).map((id) => ({ id }));
      put(`s.${i}.json`, { ...head, count: items.length, items });
    }
    put('one.json', { source: { id: 'one' }, count: 1, items: [{ id: 'one:x' }] });
    put('index.json', {});
    const entries = sourceEntries(dir);
    expect(entries).toEqual([
      { name: 'one.json', files: ['one.json'] },
      { name: 's.json', files: ['s.0.json', 's.1.json'] },
    ]);
    const s = entries[1];
    if (!s) throw new Error('없다');
    expect(readSource(dir, s)).toEqual({ ...head, count: 5, items: ids.map((id) => ({ id })) });
    expect(sourceEntries(join(dir, '없는 폴더'))).toEqual([]);
  });
});
