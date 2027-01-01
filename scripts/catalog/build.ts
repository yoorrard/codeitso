// 진열대 빌드 (D103): data/catalog/**(약 13만 개)를 읽어 화면이 받아 그릴 작은 JSON을 public/catalog/에 쓴다.
// npm run build·dev가 Astro보다 먼저 돌린다. 네트워크를 쓰지 않는다.
//   public/catalog/list/<대분류>/<소분류>/<정렬>-<묶음>.json  카드 480장(8쪽)씩, 정렬(인기·이름·최근)마다
//   public/catalog/item/<n>.json                              상세 조각 4096개 (id 해시 → 조각, 관련 상품 포함)
//   public/catalog/search/meta.json · t-<n>.json · b-<대분류>-<k>.json   전체 검색 (D114: 낱말 조각 512개 + 나눈 조각 D167 + 결과 카드 블록)
//   public/catalog/search/s-<대분류>-<소분류>.json                         소분류 안 검색 (N1 D137: 인기순 자리 → 문서 번호)
//   public/catalog/facet/<대분류>/<소분류>.json · -name-<k>.json · -recent-<k>.json  거르기 (D115: 값마다 자리 목록 + 정렬 순서 묶음 D167)
//   public/catalog/models/p/<제공자>.json · direct.json · hosts.json      AI 모델·요금 (D141: 상세 표·담기 창 / 비교 쪽 /models)
//   public/catalog/agent.json · agent-kits.json               AI 에이전트용 요약 (D154·D156: MCP 서버가 읽는 대분류·소분류·모델 제공자 / 키트)
//   .cache/catalog/site.json                                  Astro 페이지 머리말이 읽는 요약 (메뉴·홈 기획전·스타터 키트·목록 1쪽·출처)
// Cloudflare 정적 파일은 한 판 2만 개까지라(brief 5절) 쪽마다 HTML을 만들지 않고, 파일 수를 1만 8천 개 아래로 지킨다(D167).
//   --if-stale  자료·빌드 코드가 지난번과 같고 결과가 있으면 건너뛴다
//   --out <dir> 결과 폴더를 바꾼다 (시험용, 요약도 그 안에 쓴다)
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { chunkCount, pageCount } from '../../src/lib/catalog/core.ts';
import type { FacetMeta, OrderFile } from '../../src/lib/catalog/facets.ts';
import { ORDER_CHUNK, buildFacets, encodeOrder } from '../../src/lib/catalog/facets.ts';
import type { BundleRow, ModelProvider, ModelsBundle, ModelsSummary, ProviderModels } from '../../src/lib/catalog/models.ts';
import { MODEL_ITEM_PREFIX, isDeprecated, packBundle, rowOf, slimRow, sortNewest } from '../../src/lib/catalog/models.ts';
import { SITE_FILE } from '../../src/lib/catalog/site.ts';
import { buildAgentKits, buildAgentSummary } from '../../src/lib/mcp/summary.ts';
import type { ListChunk, SiteData } from '../../src/lib/catalog/types.ts';
import { CHUNK_PAGES, MAX_CATALOG_FILES, PAGE_SIZE, SORTS } from '../../src/lib/catalog/types.ts';
import type { KitMissing } from './load.ts';
import { CATALOG_DIR, KITS_FILE, KO_DIR, MEDIA_DIR, MODELS_DIR, card, cards, catalog, categories, homeRows, kits, kitsFile, listOf, readModels, shards, topOf } from './load.ts';
import { WORDS_FILE, buildSearch, readWords } from './search-index.ts';

const ROOT = join(import.meta.dirname, '..', '..');

const args = process.argv.slice(2);
const outArg = args.indexOf('--out');
const OUT = outArg >= 0 && args[outArg + 1] ? join(process.cwd(), args[outArg + 1] ?? '') : join(ROOT, 'public', 'catalog');
const SITE = outArg >= 0 ? join(OUT, 'site.json') : SITE_FILE;
const STAMP = join(dirname(SITE), 'stamp.txt');

/** 입력 지문: 자료 파일과 빌드 코드의 경로·크기·고친 시각 */
function signature(): string {
  const h = createHash('sha256');
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else h.update(`${relative(ROOT, p)}:${st.size}:${st.mtimeMs}\n`);
    }
  };
  for (const d of [CATALOG_DIR, join(ROOT, 'scripts', 'catalog'), join(ROOT, 'src', 'lib', 'catalog')]) walk(d);
  if (existsSync(KO_DIR)) walk(KO_DIR);
  if (existsSync(MEDIA_DIR)) walk(MEDIA_DIR);
  if (existsSync(MODELS_DIR)) walk(MODELS_DIR);
  // 한국어 한 줄은 빌드 때 만든다 (D143): 그 규칙 파일이 바뀌어도 다시 만든다
  for (const f of [KITS_FILE, WORDS_FILE, join(ROOT, 'scripts', 'lib', 'ko-rule.ts'), join(ROOT, 'scripts', 'lib', 'ko-template.ts'), join(ROOT, 'scripts', 'lib', 'text-repair.ts'), join(ROOT, 'src', 'lib', 'mcp', 'summary.ts')]) {
    const st = statSync(f);
    h.update(`${relative(ROOT, f)}:${st.size}:${st.mtimeMs}\n`);
  }
  h.update(OUT);
  return h.digest('hex');
}

const sig = signature();
if (args.includes('--if-stale') && existsSync(STAMP) && existsSync(SITE) && existsSync(join(OUT, 'search', 'meta.json')) && readFileSync(STAMP, 'utf8') === sig) {
  console.log('진열대 자료가 그대로라 다시 만들지 않는다 (public/catalog).');
  process.exit(0);
}

const started = performance.now();
let files = 0;
let bytes = 0;
function write(path: string, data: unknown): void {
  const text = JSON.stringify(data);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  files += 1;
  bytes += Buffer.byteLength(text);
}

rmSync(OUT, { recursive: true, force: true });
const cats = categories();
const { sources, duplicates } = catalog();
const total = cats.reduce((n, c) => n + c.total, 0);

// 1. 목록 자료: 소분류 × 정렬 × 묶음(8쪽)
let listFiles = 0;
for (const c of cats) {
  for (const s of c.subcategories) {
    for (const sort of SORTS) {
      const list = listOf(c.id, s.id, sort);
      const pages = pageCount(list.length);
      const n = chunkCount(list.length);
      for (let k = 0; k < n; k += 1) {
        const from = k * CHUNK_PAGES * PAGE_SIZE;
        const body: ListChunk = { v: 1, total: list.length, pages, chunk: k, cards: cards(list.slice(from, from + CHUNK_PAGES * PAGE_SIZE)) };
        write(join(OUT, 'list', c.id, s.id, `${sort}-${k}.json`), body);
        listFiles += 1;
      }
    }
  }
}

// 2. 상세 조각
const all = shards();
all.forEach((shard, i) => write(join(OUT, 'item', `${i}.json`), shard));

// 3. 전체 검색 (D114): 메타 + 낱말 조각 + 결과 카드 블록
const { lists, byId } = catalog();
const search = buildSearch(cats, lists, byId, (r) => card(r.item), readWords());
write(join(OUT, 'search', 'meta.json'), search.meta);
search.shards.forEach((t, i) => write(join(OUT, 'search', `t-${i}.json`), t));
for (const [key, b] of search.blocks) write(join(OUT, 'search', `b-${key}.json`), b);
for (const [key, f] of search.subDocs) write(join(OUT, 'search', `s-${key}.json`), f);
const searchFiles = 1 + search.shards.length + search.blocks.size + search.subDocs.size;

// 4. 거르기 (D115): 소분류마다 값별 자리 목록 + 이름순·최근 갱신순 순서
const facets: Record<string, FacetMeta[]> = {};
let facetFiles = 0;
for (const c of cats) {
  for (const s of c.subcategories) {
    const popular = listOf(c.id, s.id, 'popular');
    const file = buildFacets(popular.map((r) => r.item));
    facets[`${c.id}/${s.id}`] = file.facets;
    // 정렬 순서 파일은 거르기 칸이 없어도 쓴다: 소분류 안 검색 결과를 이름순·최근 갱신순으로 볼 때도 쓴다 (N1)
    const at = new Map(popular.map((r, i) => [r, i]));
    for (const sort of ['name', 'recent'] as const) {
      const order = listOf(c.id, s.id, sort).map((r) => at.get(r) ?? 0);
      for (let k = 0; k * ORDER_CHUNK < order.length; k += 1) {
        const body: OrderFile = { v: 1, order: encodeOrder(order.slice(k * ORDER_CHUNK, (k + 1) * ORDER_CHUNK)) };
        write(join(OUT, 'facet', c.id, `${s.id}-${sort}-${k}.json`), body);
        facetFiles += 1;
      }
    }
    if (file.facets.length === 0) continue;
    write(join(OUT, 'facet', c.id, `${s.id}.json`), file);
    facetFiles += 1;
  }
}

// 5. AI 모델·요금 (D141): 제공자마다 모델 파일(상세 표·담기 창), 비교 쪽 묶음 둘(자기 모델 회사 · 호스팅·라우터)
const modelsData = readModels();
const modelProviders: ModelProvider[] = [];
let modelFiles = 0;
if (modelsData) {
  const bundles: Record<'direct' | 'hosts', BundleRow[]> = { direct: [], hosts: [] };
  for (const [pid, list] of Object.entries(modelsData.models)) {
    const item = byId.get(`${MODEL_ITEM_PREFIX}${pid}`)?.item;
    if (!item) continue;
    const rows = sortNewest(list.map(rowOf));
    const body: ProviderModels = { v: 1, fetched: modelsData.fetchedAt, provider: pid, rows };
    write(join(OUT, 'models', 'p', `${pid}.json`), body);
    modelFiles += 1;
    const direct = item.kind === 'ai-llm';
    bundles[direct ? 'direct' : 'hosts'].push(...rows.map((r) => slimRow(r, pid)));
    modelProviders.push({ id: pid, item: item.id, name: item.name, sub: item.kind, direct, n: rows.length, live: rows.filter((r) => !isDeprecated(r)).length });
  }
  for (const k of ['direct', 'hosts'] as const) {
    const body: ModelsBundle = { v: 1, fetched: modelsData.fetchedAt, rows: bundles[k] };
    write(join(OUT, 'models', `${k}.json`), k === 'hosts' ? packBundle(body) : body);
    modelFiles += 1;
  }
}
const modelsSummary: ModelsSummary | undefined = modelsData ? { fetched: modelsData.fetchedAt, providers: modelProviders } : undefined;

// 6. AI 에이전트용 요약 (D154·D156): MCP 서버가 거의 모든 도구에서 읽는 작은 요약과, 키트 도구만 읽는 키트 파일
const kitMissing: KitMissing[] = [];
const kitList = kits(KITS_FILE, kitMissing);
// 출처가 뺀 키트 재료는 빼고 계속 빌드한다 (D163). 실행 기록에 남기고, PR 검사가 data/kits.json을 고치게 한다
for (const m of kitMissing) {
  const msg = `스타터 키트 ${m.kit}의 재료 ${m.id}가 진열대에 없어 빼고 빌드한다. data/kits.json에서 바꾼다.`;
  console.warn(process.env['GITHUB_ACTIONS'] === 'true' ? `::warning title=스타터 키트::${msg}` : msg);
}
write(join(OUT, 'agent.json'), buildAgentSummary({ total, categories: cats, kits: kitList.length, ...(modelsSummary ? { models: modelsSummary } : {}) }));
write(join(OUT, 'agent-kits.json'), buildAgentKits(kitList));

if (files > MAX_CATALOG_FILES) {
  console.error(`진열대 자료 파일이 ${files}개라 한도 ${MAX_CATALOG_FILES}개를 넘는다. CHUNK_PAGES나 SHARDS(src/lib/catalog/types.ts)를 고친다.`);
  process.exit(1);
}

// 7. Astro 쪽 요약
const site: SiteData = {
  v: 1,
  total,
  fetched: cats.reduce((d, c) => (c.fetchedAt > d ? c.fetchedAt : d), ''),
  categories: cats,
  rows: homeRows(),
  kits: kitList,
  kitHome: kitsFile().home,
  tops: Object.fromEntries(cats.map((c) => [c.id, c.subcategories.flatMap((s) => topOf(c.id, s.id, 1)).slice(0, 10)])),
  first: Object.fromEntries(cats.flatMap((c) => c.subcategories.map((s) => [`${c.id}/${s.id}`, listOf(c.id, s.id, 'popular').slice(0, PAGE_SIZE).map((r) => card(r.item))]))),
  facets,
  sources,
  duplicates,
  files: { list: listFiles, item: all.length, search: searchFiles, facet: facetFiles, models: modelFiles },
  ...(modelsSummary ? { models: modelsSummary } : {}),
};
mkdirSync(dirname(SITE), { recursive: true });
writeFileSync(SITE, JSON.stringify(site));
writeFileSync(STAMP, sig);

const secs = ((performance.now() - started) / 1000).toFixed(1);
console.log(
  `진열대 빌드: 상품 ${total.toLocaleString('en-US')}개 (대분류 ${cats.length}, 소분류 ${cats.reduce((n, c) => n + c.subcategories.length, 0)}) → ` +
     `파일 ${files}개 (목록 ${listFiles} · 상세 ${all.length} · 검색 ${searchFiles} · 거르기 ${facetFiles} · 모델 ${modelFiles}), ${(bytes / 1e6).toFixed(1)}MB, ${secs}초. 같은 id ${duplicates}건은 처음 것만 상세에.`,
);
