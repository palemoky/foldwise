// 命中率评估的核心逻辑：不依赖 DOM 和 chrome，不读写真实书签树，便于用假引擎在 vitest 里测。
// 输入直接由 fixture 构造：文件夹 id 用 fixture 的 key，顶层放在 id 为 bar 的「书签栏」下，
// 书签 id 用序号，at 为 inbox 的书签 parentId 为 bar。
import type { BookmarkMeta, FolderNode, ModelProvider, OrganizePlan, Suggestion } from '@sb/shared';
import { INBOX, type FolderSpec, type Fixture } from './fixtures';

export interface EvalOptions {
  /** 只评估前 N 条（本地模型慢，先小样本试）。默认全部 */
  limit?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export const BAR_ID = 'bar';
const BAR_TITLE = '书签栏';

/** 单条结果的归类。定义见 ClassifyReport */
export type ClassifyOutcome = 'hit' | 'correctNew' | 'misplaced' | 'unnecessaryNew' | 'failed';

export interface ClassifyItem {
  title: string;
  /** 期望：文件夹标题，或「新建」 */
  expected: string;
  /** 实际：文件夹标题、「新建：名字」或「失败」 */
  actual: string;
  outcome: ClassifyOutcome;
  /** expect 为 null 却被硬塞进现有文件夹 */
  forced: boolean;
  ms: number;
  error?: string;
  /** 建议新建时模型给的名字 */
  newFolderName?: string;
}

/**
 * 指标定义（只评估 at !== expect 的书签，已放对的不评）：
 * - hit：expect 非 null 且返回的 folderId === expect
 * - correctNew：expect 为 null 且返回了 newFolderName（不比较名字，只记下来）
 * - misplaced：返回了错误的现有文件夹，含 expect 为 null 时硬塞进现有文件夹（forced 单独计数，是弱模型通病）
 * - unnecessaryNew：expect 非 null 却建议新建
 * - failed：抛错，或既无 folderId 也无 newFolderName
 */
export interface ClassifyReport {
  kind: 'classify';
  fixture: string;
  total: number;
  counts: Record<ClassifyOutcome, number> & { forced: number };
  avgMs: number;
  p90Ms: number;
  aborted: boolean;
  items: ClassifyItem[];
}

export interface NewFolderStat {
  title: string;
  /** 进了这个新文件夹的书签数 */
  count: number;
  /** 其中 expectNew 相同（取最多的那个名字）的书签数，越接近 count 说明聚类越纯 */
  sameExpectNew: number;
  expectNew: string;
}

/**
 * 指标定义：
 * - 最终位置：没出现在 moves 里的留在原位；move 到 tempId 的视为进了那个新文件夹；同一书签多次 move 以最后一次为准
 * - 正确：最终位置等于 expect；expect 为 null 的，进了任意新文件夹算对
 * - 整理前正确率是基线（at === expect；expect 为 null 的原本都不算对）
 * - fixed 改对（原来错、现在对）；broken 改错（原来对、现在错，最重要的负面指标）；
 *   stillWrong 错改错（原来错、现在还错，含没动的）；untouchedWrong 未动但本该动（stillWrong 的子集）
 */
export interface OrganizeReport {
  kind: 'organize';
  fixture: string;
  total: number;
  beforeCorrect: number;
  afterCorrect: number;
  fixed: number;
  broken: number;
  stillWrong: number;
  untouchedWrong: number;
  newFolders: NewFolderStat[];
  totalMs: number;
}

const pct = (n: number, d: number) => (d === 0 ? '0.0%' : `${((n / d) * 100).toFixed(1)}%`);

function toNode(f: FolderSpec): FolderNode {
  return { id: f.key, title: f.title, ...(f.children?.length ? { children: f.children.map(toNode) } : {}) };
}

function folderTitles(folders: FolderSpec[], map = new Map<string, string>()): Map<string, string> {
  for (const f of folders) {
    map.set(f.key, f.title);
    folderTitles(f.children ?? [], map);
  }
  return map;
}

function buildTree(fx: Fixture): FolderNode[] {
  return [{ id: BAR_ID, title: BAR_TITLE, children: fx.folders.map(toNode) }];
}

function p90(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(s.length * 0.9) - 1)];
}

export async function evalClassify(provider: ModelProvider, fixture: Fixture, options: EvalOptions = {}): Promise<ClassifyReport> {
  const titles = folderTitles(fixture.folders);
  titles.set(BAR_ID, BAR_TITLE);
  const folderTree = buildTree(fixture);
  const name = (key: string) => titles.get(key) ?? key;

  // 当前位置已经正确的不评；limit 作用在待评列表上
  let targets = fixture.bookmarks.filter((b) => b.at !== b.expect);
  if (options.limit !== undefined) targets = targets.slice(0, options.limit);

  const items: ClassifyItem[] = [];
  let aborted = false;
  for (const b of targets) {
    if (options.signal?.aborted) {
      aborted = true;
      break;
    }
    const expected = b.expect === null ? '新建' : name(b.expect);
    const t0 = performance.now();
    let s: Suggestion | undefined;
    let error: string | undefined;
    try {
      s = await provider.classify({ title: b.title, url: b.url, folderTree });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const ms = performance.now() - t0;

    let outcome: ClassifyOutcome;
    let actual: string;
    let forced = false;
    if (s?.folderId) {
      actual = name(s.folderId);
      if (b.expect !== null && s.folderId === b.expect) outcome = 'hit';
      else {
        outcome = 'misplaced';
        forced = b.expect === null;
      }
    } else if (s?.newFolderName) {
      actual = `新建：${s.newFolderName}`;
      outcome = b.expect === null ? 'correctNew' : 'unnecessaryNew';
    } else {
      actual = '失败';
      outcome = 'failed';
      error ??= '既无 folderId 也无 newFolderName';
    }
    items.push({
      title: b.title,
      expected,
      actual,
      outcome,
      forced,
      ms,
      ...(error ? { error } : {}),
      ...(s?.newFolderName && !s.folderId ? { newFolderName: s.newFolderName } : {}),
    });
    options.onProgress?.(items.length, targets.length);
  }

  const counts = { hit: 0, correctNew: 0, misplaced: 0, unnecessaryNew: 0, failed: 0, forced: 0 };
  for (const it of items) {
    counts[it.outcome]++;
    if (it.forced) counts.forced++;
  }
  const times = items.map((i) => i.ms);
  return {
    kind: 'classify',
    fixture: fixture.name,
    total: items.length,
    counts,
    avgMs: times.length ? times.reduce((a, b) => a + b, 0) / times.length : 0,
    p90Ms: p90(times),
    aborted,
    items,
  };
}

export async function evalOrganize(
  provider: ModelProvider,
  fixture: Fixture,
  options: EvalOptions & { batchSize?: number } = {},
): Promise<OrganizeReport> {
  const specs = options.limit !== undefined ? fixture.bookmarks.slice(0, options.limit) : fixture.bookmarks;
  const bookmarks: BookmarkMeta[] = specs.map((b, i) => ({
    id: String(i),
    title: b.title,
    url: b.url,
    parentId: b.at === INBOX ? BAR_ID : b.at,
  }));

  const t0 = performance.now();
  const plan: OrganizePlan = await provider.organize(
    { bookmarks, folderTree: buildTree(fixture) },
    { batchSize: options.batchSize, signal: options.signal, onProgress: options.onProgress },
  );
  const totalMs = performance.now() - t0;

  // 新建文件夹用 new: 前缀区分，避免和 fixture 的 key 撞
  const newKey = (tempId: string) => `new:${tempId}`;
  const isNew = (loc: string) => loc.startsWith('new:');
  const finalLoc = new Map<string, string>();
  for (const b of bookmarks) finalLoc.set(b.id, b.parentId as string);
  const tempIds = new Set(plan.createFolders.map((f) => f.tempId));
  for (const m of plan.moves) {
    if (!finalLoc.has(m.bookmarkId)) continue;
    finalLoc.set(m.bookmarkId, tempIds.has(m.toFolderId) ? newKey(m.toFolderId) : m.toFolderId);
  }

  let beforeCorrect = 0;
  let afterCorrect = 0;
  let fixed = 0;
  let broken = 0;
  let stillWrong = 0;
  let untouchedWrong = 0;
  const members = new Map<string, string[]>();
  specs.forEach((b, i) => {
    const id = String(i);
    const loc = finalLoc.get(id) as string;
    const before = b.at === b.expect;
    const after = b.expect === null ? isNew(loc) : loc === b.expect;
    if (before) beforeCorrect++;
    if (after) afterCorrect++;
    if (!before && after) fixed++;
    if (before && !after) broken++;
    if (!before && !after) {
      stillWrong++;
      if (loc === (b.at === INBOX ? BAR_ID : b.at)) untouchedWrong++;
    }
    if (isNew(loc)) {
      const list = members.get(loc) ?? [];
      list.push(b.expectNew ?? '');
      members.set(loc, list);
    }
  });

  const newFolders: NewFolderStat[] = plan.createFolders.map((f) => {
    const exp = members.get(newKey(f.tempId)) ?? [];
    const tally = new Map<string, number>();
    for (const e of exp) tally.set(e, (tally.get(e) ?? 0) + 1);
    let best = '';
    let bestN = 0;
    for (const [k, n] of tally) if (n > bestN) [best, bestN] = [k, n];
    return { title: f.title, count: exp.length, sameExpectNew: bestN, expectNew: best };
  });

  return {
    kind: 'organize',
    fixture: fixture.name,
    total: specs.length,
    beforeCorrect,
    afterCorrect,
    fixed,
    broken,
    stillWrong,
    untouchedWrong,
    newFolders,
    totalMs,
  };
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function formatReport(report: ClassifyReport | OrganizeReport): string {
  const L: string[] = [];
  if (report.kind === 'classify') {
    const { counts: c, total } = report;
    L.push(`# 单条分类评估：${report.fixture}`, '');
    if (report.aborted) L.push('> 已取消，以下只统计已完成的条目。', '');
    L.push(
      `评估对象：当前位置不正确（at !== expect）的书签，共 ${total} 条。`,
      '',
      '| 指标 | 条数 | 占比 | 含义 |',
      '|---|---|---|---|',
      `| 命中 | ${c.hit} | ${pct(c.hit, total)} | expect 非 null 且 folderId === expect |`,
      `| 正确建议新建 | ${c.correctNew} | ${pct(c.correctNew, total)} | expect 为 null 且给了 newFolderName（不比较名字） |`,
      `| 错放 | ${c.misplaced} | ${pct(c.misplaced, total)} | 返回了错误的现有文件夹 |`,
      `| 其中硬塞 | ${c.forced} | ${pct(c.forced, total)} | expect 为 null 却塞进现有文件夹（错放的子集） |`,
      `| 不必要的新建 | ${c.unnecessaryNew} | ${pct(c.unnecessaryNew, total)} | expect 非 null 却建议新建 |`,
      `| 失败 | ${c.failed} | ${pct(c.failed, total)} | 抛错，或既无 folderId 也无 newFolderName |`,
      '',
      `耗时：平均 ${report.avgMs.toFixed(0)} ms，P90 ${report.p90Ms.toFixed(0)} ms`,
      '',
      '## 明细',
      '',
      '| 书签 | 期望 | 实际 | 结果 | 耗时 ms | 错误 |',
      '|---|---|---|---|---|---|',
    );
    for (const it of report.items) {
      const tag = it.outcome + (it.forced ? '（硬塞）' : '');
      L.push(`| ${cell(it.title)} | ${cell(it.expected)} | ${cell(it.actual)} | ${tag} | ${it.ms.toFixed(0)} | ${cell(it.error ?? '')} |`);
    }
    return L.join('\n');
  }

  const r = report;
  L.push(
    `# 整库整理评估：${r.fixture}`,
    '',
    `书签 ${r.total} 条，总耗时 ${(r.totalMs / 1000).toFixed(1)} s。`,
    '',
    `- 整理前正确率（基线）：${pct(r.beforeCorrect, r.total)}（${r.beforeCorrect}/${r.total}）`,
    `- 整理后正确率：${pct(r.afterCorrect, r.total)}（${r.afterCorrect}/${r.total}）`,
    '  - 正确 = 最终位置等于 expect；expect 为 null 的，进了任意新文件夹算对',
    `- 改对（原来错、现在对）：${r.fixed}`,
    `- **改错（原来对、现在错）：${r.broken}**${r.broken > 0 ? '  <-- 注意：整理把原本放对的搞坏了' : ''}`,
    `- 错改错（原来错、现在还错）：${r.stillWrong}`,
    `- 未动但本该动（错改错的子集）：${r.untouchedWrong}`,
    '',
    '## 新建文件夹',
    '',
  );
  if (r.newFolders.length === 0) L.push('（无）');
  else {
    L.push('| 名字 | 进去几条 | 其中 expectNew 相同 | 该 expectNew |', '|---|---|---|---|');
    for (const f of r.newFolders) L.push(`| ${cell(f.title)} | ${f.count} | ${f.sameExpectNew} | ${cell(f.expectNew)} |`);
  }
  return L.join('\n');
}
