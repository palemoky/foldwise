import { CLASSIFY_SCHEMA, classifyPrompt, flattenFolders, ORGANIZE_SCHEMA, organizePrompt } from './prompts';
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

export async function runClassify(chat: ChatFn, input: ClassifyInput, signal?: AbortSignal): Promise<Suggestion> {
  const text = await chat(classifyPrompt(input), { maxTokens: 512, schema: CLASSIFY_SCHEMA, signal });
  const parsed = extractJson<{ folderId?: unknown; newFolderName?: unknown; reason?: unknown }>(text);
  if (!parsed) throw new Error(`unparseable classify response: ${text.slice(0, 300)}`);

  // 模型给出的文件夹 id 不在列表里就当作没给，避免把书签移到不存在或不可写的位置
  const known = new Set(flattenFolders(input.folderTree).map((f) => f.id));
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
  const knownFolders = new Set(flattenFolders(input.folderTree).map((f) => f.id));
  const parentOf = new Map(input.bookmarks.map((b) => [b.id, b.parentId]));
  const plan: OrganizePlan = { createFolders: [], moves: [] };
  const moved = new Set<string>();
  const total = Math.ceil(input.bookmarks.length / batchSize);

  for (let i = 0; i < total; i++) {
    options.signal?.throwIfAborted();
    const batch = input.bookmarks.slice(i * batchSize, (i + 1) * batchSize);
    const text = await chat(organizePrompt(batch, input.folderTree), {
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
      if (!f || typeof f.title !== 'string' || !f.title.trim() || !knownFolders.has(f.parentId)) continue;
      const scoped = `b${i}_${f.tempId}`;
      tempIdMap.set(f.tempId, scoped);
      plan.createFolders.push({ tempId: scoped, title: f.title.trim(), parentId: f.parentId });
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
