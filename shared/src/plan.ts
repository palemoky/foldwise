import {
  candidateFolders,
  CLASSIFY_SCHEMA,
  classifyPrompt,
  ORGANIZE_SCHEMA,
  organizePrompt,
  topLevelFolders,
} from './prompts';
import type { ChatFn, ClassifyInput, OrganizeInput, OrganizeOptions, OrganizePlan, Suggestion } from './types';

export const DEFAULT_ORGANIZE_BATCH_SIZE = 50;

/** 从模型输出里抠出第一个 JSON 对象（模型常在前后加解释或 ```json 围栏） */
export function extractJson<T>(text: string): T | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as T;
  } catch {
    return null;
  }
}

/** 模型的输出解析不出 JSON。和引擎本身出错（网络、额度、模型崩溃）区分开：前者可以跳过这一条，后者要中断 */
export class UnparseableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnparseableError';
  }
}

export async function runClassify(chat: ChatFn, input: ClassifyInput, signal?: AbortSignal): Promise<Suggestion> {
  const text = await chat(classifyPrompt(input), { maxTokens: 512, schema: CLASSIFY_SCHEMA, signal });
  const parsed = extractJson<{ folderId?: unknown; newFolderName?: unknown; reason?: unknown }>(text);
  if (!parsed) throw new UnparseableError(`unparseable classify response: ${text.slice(0, 300)}`);

  // 模型给出的文件夹 id 不在候选列表里就当作没给：
  // 既挡住不存在、不可写的位置，也挡住「归入书签栏」这种等于没整理的建议
  const known = new Set(candidateFolders(input.folderTree).map((f) => f.id));
  const folderId = typeof parsed.folderId === 'string' && known.has(parsed.folderId) ? parsed.folderId : undefined;
  const newFolderName =
    !folderId && typeof parsed.newFolderName === 'string' && parsed.newFolderName.trim()
      ? parsed.newFolderName.trim()
      : undefined;
  return {
    folderId,
    newFolderName,
    reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
  };
}

export async function runOrganize(
  chat: ChatFn,
  input: OrganizeInput,
  options: OrganizeOptions = {},
): Promise<OrganizePlan> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_ORGANIZE_BATCH_SIZE);
  const knownFolders = new Set(candidateFolders(input.folderTree).map((f) => f.id));
  // 新文件夹统一建在第一个顶层容器（书签栏）下；模型自己给了合法的上级就用它的
  const topLevel = topLevelFolders(input.folderTree).map((f) => f.id);
  const validParents = new Set([...knownFolders, ...topLevel]);
  const existingByTitle = titleIndex(input.folderTree);
  const parentOf = new Map(input.bookmarks.map((b) => [b.id, b.parentId]));
  const plan: OrganizePlan = { createFolders: [], moves: [] };
  const moved = new Set<string>();
  const total = Math.ceil(input.bookmarks.length / batchSize);

  for (let i = 0; i < total; i++) {
    options.signal?.throwIfAborted();
    const batch = input.bookmarks.slice(i * batchSize, (i + 1) * batchSize);
    const text = await chat(organizePrompt(batch, input.folderTree, input.vagueTitles), {
      maxTokens: 3000,
      schema: ORGANIZE_SCHEMA,
      signal: options.signal,
    });
    const parsed = extractJson<Partial<OrganizePlan>>(text);
    if (!parsed) throw new Error(`unparseable organize response (batch ${i}): ${text.slice(0, 300)}`);

    // tempId 加批次前缀防跨批冲突；过滤模型幻觉出来的 id
    const batchIds = new Set(batch.map((b) => b.id));
    const tempIdMap = new Map<string, string>();
    const folders = Array.isArray(parsed.createFolders) ? parsed.createFolders : [];
    for (const f of folders) {
      if (!f || typeof f.title !== 'string' || !f.title.trim()) continue;
      // 实测弱模型会「新建」一个和现有文件夹同名的文件夹：直接当作选了现有的那个
      const existing = existingByTitle.get(f.title.trim().toLowerCase());
      if (existing) {
        tempIdMap.set(f.tempId, existing);
        continue;
      }
      const parentId = validParents.has(f.parentId) ? f.parentId : topLevel[0];
      if (!parentId) continue;
      const scoped = `b${i}_${f.tempId}`;
      tempIdMap.set(f.tempId, scoped);
      plan.createFolders.push({ tempId: scoped, title: f.title.trim(), parentId });
    }
    const moves = Array.isArray(parsed.moves) ? parsed.moves : [];
    for (const m of moves) {
      if (!m || !batchIds.has(m.bookmarkId) || moved.has(m.bookmarkId)) continue;
      const target = tempIdMap.get(m.toFolderId) ?? (knownFolders.has(m.toFolderId) ? m.toFolderId : undefined);
      if (!target) continue;
      if (target === parentOf.get(m.bookmarkId)) continue; // 已经在目标文件夹里
      moved.add(m.bookmarkId);
      plan.moves.push({ bookmarkId: m.bookmarkId, toFolderId: target });
    }
    options.onProgress?.(i + 1, total);
  }

  // 没有任何书签要移进去的新文件夹不建
  const used = new Set(plan.moves.map((m) => m.toFolderId));
  plan.createFolders = plan.createFolders.filter((f) => used.has(f.tempId));
  return dedupeNewFolders(plan);
}

/** 现有候选文件夹：小写标题 → id。同名的取第一个 */
function titleIndex(tree: OrganizeInput['folderTree']): Map<string, string> {
  const index = new Map<string, string>();
  for (const f of candidateFolders(tree)) {
    const title = f.path.slice(f.path.lastIndexOf('/') + 1).trim().toLowerCase();
    if (!index.has(title)) index.set(title, f.id);
  }
  return index;
}

/**
 * 逐条整理：对每条书签单独问一次「它该去哪个文件夹」，再把结果汇总成方案。
 *
 * 给上下文小、能力弱的模型（Chrome 本地模型）用。实测（2026-12-12，zh fixture 80 条）：
 * 一次给一批书签让它出整体方案，正确率只有 21–38%，还会把放对的移错；
 * 同一个模型逐条分类的正确率是 89%。代价是慢（每条约 2 秒）。
 *
 * 模型提出的新文件夹会立刻加进候选列表，后面的书签可以直接选它，
 * 这样同一类书签会聚到同一个新文件夹里，而不是各起各的名字。
 * 最后只有不到 2 条书签的新文件夹不建，那些书签留在原位。
 */
export async function runOrganizeOneByOne(
  chat: ChatFn,
  input: OrganizeInput,
  options: OrganizeOptions = {},
): Promise<OrganizePlan> {
  const top = topLevelFolders(input.folderTree)[0];
  const existingByTitle = titleIndex(input.folderTree);
  const created: { tempId: string; title: string }[] = [];
  const moves: OrganizePlan['moves'] = [];
  const total = input.bookmarks.length;

  for (const [i, b] of input.bookmarks.entries()) {
    options.signal?.throwIfAborted();
    // 把目前提出过的新文件夹挂到第一个顶层容器下，作为这一条的候选
    const folderTree = top
      ? input.folderTree.map(function withNew(node): (typeof input.folderTree)[number] {
          if (node === top) {
            return { ...node, children: [...(node.children ?? []), ...created.map((c) => ({ id: c.tempId, title: c.title }))] };
          }
          return node.title ? node : { ...node, children: node.children?.map(withNew) };
        })
      : input.folderTree;

    let suggestion: Suggestion | undefined;
    try {
      suggestion = await runClassify(chat, { title: b.title, url: b.url, folderTree }, options.signal);
    } catch (err) {
      // 只有「这一条的输出解析不了」才跳过；引擎本身出错或用户取消都要向上抛
      if (!(err instanceof UnparseableError)) throw err;
    }

    let target = suggestion?.folderId;
    if (!target && suggestion?.newFolderName && top) {
      const key = suggestion.newFolderName.toLowerCase();
      target = existingByTitle.get(key) ?? created.find((c) => c.title.toLowerCase() === key)?.tempId;
      if (!target) {
        target = `n${created.length}`;
        created.push({ tempId: target, title: suggestion.newFolderName });
      }
    }
    if (target && target !== b.parentId) moves.push({ bookmarkId: b.id, toFolderId: target });
    options.onProgress?.(i + 1, total);
  }

  // 只装得下一条书签的新文件夹不值得建：那条书签留在原位
  const count = new Map<string, number>();
  for (const m of moves) count.set(m.toFolderId, (count.get(m.toFolderId) ?? 0) + 1);
  const keep = new Set(created.filter((c) => (count.get(c.tempId) ?? 0) >= 2).map((c) => c.tempId));
  const tempIds = new Set(created.map((c) => c.tempId));
  return {
    createFolders: created.filter((c) => keep.has(c.tempId)).map((c) => ({ ...c, parentId: top!.id })),
    moves: moves.filter((m) => !tempIds.has(m.toFolderId) || keep.has(m.toFolderId)),
  };
}

/**
 * 合并同一上级下同名的新文件夹。
 * 分批整理时每一批互相看不到对方的结果，常常各自提出一个「摄影」；不合并的话会建出好几个同名文件夹。
 */
export function dedupeNewFolders(plan: OrganizePlan): OrganizePlan {
  const firstByKey = new Map<string, string>();
  const alias = new Map<string, string>();
  const createFolders = plan.createFolders.filter((f) => {
    const key = `${f.parentId}\u0000${f.title.trim().toLowerCase()}`;
    const first = firstByKey.get(key);
    if (first === undefined) {
      firstByKey.set(key, f.tempId);
      return true;
    }
    alias.set(f.tempId, first);
    return false;
  });
  const moves = plan.moves.map((m) => ({ ...m, toFolderId: alias.get(m.toFolderId) ?? m.toFolderId }));
  return { createFolders, moves };
}
