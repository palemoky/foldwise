/**
 * 所有会写书签的入口都从这里走：整理的应用和撤销、单条建议的采纳和撤销。
 * 它们共用一把跨页面的锁，避免两个整理页、popup 和后台同时写，互相覆盖撤销快照。
 */
import type { OrganizePlan, Suggestion } from '@sb/shared';
import type { EngineId } from './ai/types';
import { ADOPT_UNDO_KEY, adoptSuggestion, applyPlan, collectAll, undoPlan, type AdoptUndo, type ApplyResult, type UndoSnapshot } from './bookmarks';
import { tryLock } from './lock';

const LOCK_NAME = 'smart-bookmarks-write';
export const ORGANIZE_UNDO_KEY = 'undoSnapshot';

/** 另一个页面正在写书签。这次什么都没做，可以稍后重试 */
export class BusyError extends Error {
  constructor() {
    super('另一个页面正在改动书签，请等它完成后再试');
  }
}

async function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = await tryLock(LOCK_NAME, task);
  if (result.busy) throw new BusyError();
  return result.value;
}

// ---- 一键整理 ----

export async function loadOrganizeUndo(): Promise<UndoSnapshot | undefined> {
  return (await chrome.storage.local.get(ORGANIZE_UNDO_KEY))[ORGANIZE_UNDO_KEY] as UndoSnapshot | undefined;
}

/**
 * 读出生成方案要用的书签树，和它对应的 baseJobId（见 applyOrganize）。
 * 在锁里读，避免读到另一个页面移动到一半的树。
 */
export function readForOrganize() {
  return exclusive(async () => ({ baseJobId: (await loadOrganizeUndo())?.jobId, ...(await collectAll()) }));
}

/** 生成方案之后，书签又被另一次整理或撤销改动过：方案已经过时，没有写入任何东西 */
export class StalePlanError extends Error {
  constructor() {
    super('生成方案之后，书签又被整理或撤销过一次，这个方案已经过时，请重新生成');
  }
}

/**
 * 应用整理方案。baseJobId 是开始生成方案时的撤销快照 jobId（没有快照时为 undefined），
 * 和现在的不一致说明期间有别的整理或撤销，拒绝应用。
 */
export function applyOrganize(jobId: string, plan: OrganizePlan, baseJobId: string | undefined): Promise<ApplyResult> {
  return exclusive(async () => {
    if ((await loadOrganizeUndo())?.jobId !== baseJobId) throw new StalePlanError();
    // 撤销只有按相反的顺序做才能精确还原（快照里记的是位置序号）。整理一旦开始，之前那次采纳就不能再单独撤销
    await chrome.storage.local.remove(ADOPT_UNDO_KEY);
    return applyPlan(jobId, plan, (s) => chrome.storage.local.set({ [ORGANIZE_UNDO_KEY]: s }));
  });
}

/** 撤销最近一次整理。返回 false 表示没有可撤销的（比如已经在另一个页面撤销过） */
export function undoOrganize(): Promise<boolean> {
  return exclusive(async () => {
    const snapshot = await loadOrganizeUndo();
    if (!snapshot) return false;
    await undoPlan(snapshot);
    await chrome.storage.local.remove(ORGANIZE_UNDO_KEY);
    // 整理之后采纳过的那条：同样不能再单独撤销。它新建的文件夹如果因为这次撤销空了，一起删掉
    const adopted = await loadStoredAdopt();
    if (adopted) {
      await undoPlan({ ...adopted, moves: [] });
      await chrome.storage.local.remove(ADOPT_UNDO_KEY);
    }
    return true;
  });
}

// ---- 收藏时的单条建议 ----

export interface PendingSuggestion {
  bookmarkId: string;
  bookmarkTitle: string;
  suggestion: Suggestion;
  /** 这条建议是哪个引擎给的，界面上要标明 */
  engineId: EngineId;
  /** 目标的可读描述，界面直接显示 */
  target: string;
}

const LAST_KEY = 'lastSuggestion';
const pendingKey = (bookmarkId: string) => `pending:${bookmarkId}`;
/** 系统通知的 id 前缀：建议（带「采纳」按钮）和采纳之后（带「撤销」按钮） */
export const SUGGEST_NOTICE = 'suggest:';
export const ADOPTED_NOTICE = 'adopted:';

export async function savePending(pending: PendingSuggestion): Promise<void> {
  await chrome.storage.session.set({ [pendingKey(pending.bookmarkId)]: pending, [LAST_KEY]: pending });
}

export async function loadLastSuggestion(): Promise<PendingSuggestion | undefined> {
  return (await chrome.storage.session.get(LAST_KEY))[LAST_KEY] as PendingSuggestion | undefined;
}

/** 让一条建议在 popup 和系统通知上都失效 */
async function retire(bookmarkId: string): Promise<void> {
  await chrome.storage.session.remove(pendingKey(bookmarkId));
  // 最近一条建议可能已经是别的书签的了，不能一起清掉
  if ((await loadLastSuggestion())?.bookmarkId === bookmarkId) await chrome.storage.session.remove(LAST_KEY);
  chrome.notifications.clear(`${SUGGEST_NOTICE}${bookmarkId}`);
}

export interface Adopted {
  bookmarkTitle: string;
  target: string;
  /** false：书签本来就在目标文件夹里，没有写入，也就没有可撤销的 */
  moved: boolean;
}

/**
 * 采纳一条建议。同一条建议在 popup 和系统通知上各有一个按钮，只有第一次有效。
 * 抛 BusyError 时建议还在，可以重试；其他错误（比如目标文件夹已删除）建议随之作废。
 */
export function adoptPending(bookmarkId: string): Promise<Adopted> {
  return exclusive(async () => {
    const key = pendingKey(bookmarkId);
    const pending = (await chrome.storage.session.get(key))[key] as PendingSuggestion | undefined;
    if (!pending) throw new Error('这条建议已经处理过了');
    await retire(bookmarkId);
    const { bookmarkTitle, target, suggestion } = pending;
    const snapshot = await adoptSuggestion(bookmarkId, suggestion, { bookmarkTitle, target });
    return { bookmarkTitle, target, moved: snapshot.moves.length > 0 };
  });
}

async function loadStoredAdopt(): Promise<AdoptUndo | undefined> {
  return (await chrome.storage.local.get(ADOPT_UNDO_KEY))[ADOPT_UNDO_KEY] as AdoptUndo | undefined;
}

/** 最近一次采纳，且现在还能撤销：书签还在采纳时移进的文件夹里 */
export async function loadAdoptUndo(): Promise<AdoptUndo | undefined> {
  const undo = await loadStoredAdopt();
  const move = undo?.moves[0];
  if (!undo || !move) return undefined;
  const [node] = await chrome.bookmarks.get(move.bookmarkId).catch(() => []);
  return node && node.parentId === undo.toFolderId ? undo : undefined;
}

/** 撤销对某条书签的采纳。只有最近一次采纳能撤销；期间又采纳了别的、整理过或手动挪过就抛错 */
export function undoAdopt(bookmarkId: string): Promise<void> {
  return exclusive(async () => {
    const undo = await loadAdoptUndo();
    if (undo?.moves[0]?.bookmarkId !== bookmarkId) throw new Error('书签之后又被移动或整理过，这条已经不能撤销了');
    await undoPlan(undo);
    await chrome.storage.local.remove(ADOPT_UNDO_KEY);
    chrome.notifications.clear(`${ADOPTED_NOTICE}${bookmarkId}`);
  });
}
