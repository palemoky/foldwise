// B 站整理的流程编排：连接 → 列收藏夹 → 生成方案 → 应用 / 撤销。不碰 DOM。
// B 站客户端、撤销快照的存储、写锁都由调用方注入：正式整理页和调试页各自装配，单测用内存版。
// 界面、错误信息里不出现 mid、用户名、csrf；mid 只在内存里用来调接口。
import { organizeWith, planEngines, preferFree, type EngineSet, type Fallback } from '../ai/resolve';
import type { Engine, EngineId } from '../ai/types';
import {
  intersectScopes,
  isTestFolder,
  selectedScope,
  testScope,
  type BiliFolder,
  type BiliWriteScope,
  type createBiliClient,
} from './api';
import {
  applyBiliPlan,
  BiliApplyError,
  loadLibrary,
  ownedFolderIdsOf,
  toBiliPlan,
  toOrganizeInput,
  undoBiliPlan,
  type BiliLibrary,
  type BiliOrganizeClient,
  type BiliPlan,
  type BiliUndoSnapshot,
} from './organize';
import { BILI_UNDO_KEY } from './session';

// ---- 正式构建和调试构建的差异 ----

export interface BiliPolicy {
  /** 收藏夹列表里给用户勾选的；生成时也只读通过它的 */
  listable(f: BiliFolder): boolean;
  /** 写客户端的允许范围：folderIds 是这次涉及的收藏夹 */
  writeScope(folderIds: Iterable<number>): BiliWriteScope;
  /** 模型给的新收藏夹名 → 实际新建时用的名字 */
  newFolderTitle(name: string): string;
  /** 发给模型的收藏夹名；返回空的是「待整理的一堆」，不作为候选目标 */
  displayTitle(f: BiliFolder): string;
  /** 面板上要显示的一行提示 */
  note?: string;
}

export const productionPolicy: BiliPolicy = {
  listable: () => true,
  writeScope: (ids) => selectedScope(ids),
  newFolderTitle: (name) => name,
  displayTitle: (f) => (f.isDefault ? '' : f.title),
};

/** 调试构建登录的可能是真实账号：红线 7 要求只碰名字带 [test] 的收藏夹，所以范围和新名字都再收紧一层 */
export const devPolicy: BiliPolicy = {
  listable: (f) => isTestFolder(f.title),
  writeScope: (ids) => intersectScopes(selectedScope(ids), testScope),
  newFolderTitle: (name) => `[test] ${name}`,
  displayTitle: (f) => f.title.split('[test]').join('').trim(),
  note: '调试构建：只列出名字带 [test] 的收藏夹',
};

export function policyForMode(mode: string): BiliPolicy {
  return mode === 'development' ? devPolicy : productionPolicy;
}

// ---- 注入的依赖 ----

export type BiliFlowClient = BiliOrganizeClient & Pick<ReturnType<typeof createBiliClient>, 'nav'>;

export interface BiliClientOptions {
  dryRun: boolean;
  scope?: BiliWriteScope;
  ownedFolderIds?: number[];
}

/** 一次连接：能按需建客户端；close() 负责收尾（例如关掉后台开的标签页） */
export interface BiliConnection {
  client(options: BiliClientOptions): BiliFlowClient;
  close(): Promise<void>;
}

export interface BiliUndoStore {
  get(): Promise<BiliUndoSnapshot | undefined>;
  set(snapshot: BiliUndoSnapshot): Promise<void>;
  remove(): Promise<void>;
}

export type BiliLock = <T>(task: () => Promise<T>) => Promise<{ busy: true } | { busy: false; value: T }>;

export interface BiliFlowDeps {
  connect(): Promise<BiliConnection>;
  store: BiliUndoStore;
  lock: BiliLock;
}

export const chromeUndoStore: BiliUndoStore = {
  async get() {
    const { [BILI_UNDO_KEY]: s } = await chrome.storage.local.get(BILI_UNDO_KEY);
    return s as BiliUndoSnapshot | undefined;
  },
  set: (s) => chrome.storage.local.set({ [BILI_UNDO_KEY]: s }),
  remove: () => chrome.storage.local.remove(BILI_UNDO_KEY),
};

// ---- 错误 ----

export class BiliNotLoggedInError extends Error {
  constructor() {
    super('请先在浏览器里登录 bilibili.com 再试');
    this.name = 'BiliNotLoggedInError';
  }
}

export class NoFreeEngineError extends Error {
  constructor() {
    super('Bilibili 整理目前只支持 Chrome 本地模型或自己的 API Key');
    this.name = 'NoFreeEngineError';
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 撤销快照里记的账号标识：mid 的 SHA-256 十六进制。只用来比较是不是同一个账号，不在存储里留明文 mid */
export async function biliAccountTag(mid: number): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(mid)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function requireMid(client: BiliFlowClient): Promise<number> {
  const nav = await client.nav();
  if (!nav.isLogin || nav.mid === undefined) throw new BiliNotLoggedInError();
  return nav.mid;
}

/** 连上、确认登录、做完事、无论成败都 close */
async function withConnection<T>(
  connect: () => Promise<BiliConnection>,
  task: (conn: BiliConnection, reader: BiliFlowClient, mid: number) => Promise<T>,
): Promise<T> {
  const conn = await connect();
  try {
    const reader = conn.client({ dryRun: true });
    const mid = await requireMid(reader);
    return await task(conn, reader, mid);
  } finally {
    await conn.close();
  }
}

// ---- 引擎（红线 6）----

const NO_CREDITS = 'Bilibili 整理不使用账户积分';

/**
 * 把积分档换成一个永远不可用的引擎：这个入口没有扣费确认，不能有任何路径调到积分档。
 * 光靠 confirmed 过滤也能挡住，但换掉之后连积分档的可用性检测都不会发出
 */
export function withoutCloud(engines: EngineSet): EngineSet {
  const refuse = async (): Promise<never> => {
    throw new Error(NO_CREDITS);
  };
  const cloud: Engine = {
    id: 'cloud',
    availability: async () => ({ state: 'unavailable', reason: NO_CREDITS }),
    classify: refuse,
    organize: refuse,
  };
  return { ...engines, cloud };
}

/**
 * B 站整理在两档免费引擎之间先用自己的 Key，本地模型只作后备（红线 6 的例外，2026-12-12 用户决定）。
 * 实测 Chrome 本地模型按视频标题归类明显不准（标题看不出主题时按字面的某个词归类），
 * 在 prompt 里加规则也没有改善。用户在设置里锁定了某一档时仍然只用那一档
 */
export const BILI_ENGINE_PREFERENCE: EngineId[] = ['byok', 'local'];

/** B 站整理这次会按什么顺序尝试哪些免费引擎；空数组表示没有可用的免费引擎 */
export async function freeEngineOrder(engines: EngineSet): Promise<EngineId[]> {
  const { order } = await planEngines(withoutCloud(engines));
  return preferFree(order.filter((id) => id !== 'cloud'), BILI_ENGINE_PREFERENCE);
}

// ---- 步骤 ----

/** 连接并列出可勾选的收藏夹 */
export async function listSelectableFolders(
  deps: Pick<BiliFlowDeps, 'connect'>,
  policy: BiliPolicy,
): Promise<BiliFolder[]> {
  return withConnection(deps.connect, async (_conn, reader, mid) =>
    (await reader.listFolders(mid)).filter((f) => policy.listable(f)),
  );
}

/** 生成后、应用前的方案 */
export interface PreparedBiliPlan {
  jobId: string;
  /** 生成时登录的账号；应用时账号变了就拒绝。只在内存里，不显示 */
  mid: number;
  /** 这次实际读了的收藏夹，也是应用时写客户端的范围 */
  selectedIds: number[];
  plan: BiliPlan;
}

export interface BiliGenerateResult {
  prepared: PreparedBiliPlan;
  lib: BiliLibrary;
  dropped: string[];
  /** 没有可整理的视频时没调模型，为 undefined */
  engineId?: EngineId;
  fallbacks: Fallback[];
}

export interface BiliGenerateOptions {
  signal?: AbortSignal;
  onStage?: (stage: 'read' | 'model') => void;
  onProgress?: (done: number, total: number) => void;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('已取消', 'AbortError');
}

/**
 * 读勾选的收藏夹 → 免费引擎生成 → 转成 B 站的操作。读完就关连接，模型那一步不占着 B 站页面。
 * signal 只能中断模型那一步；读取期间取消，会在读完后停下
 */
export async function generateBiliPlan(
  deps: Pick<BiliFlowDeps, 'connect'>,
  policy: BiliPolicy,
  engines: EngineSet,
  selected: Iterable<number>,
  options: BiliGenerateOptions = {},
): Promise<BiliGenerateResult> {
  const { signal } = options;
  const free = await freeEngineOrder(engines);
  if (free.length === 0) throw new NoFreeEngineError();
  const ids = new Set(selected);
  if (ids.size === 0) throw new Error('请至少勾选一个收藏夹');

  options.onStage?.('read');
  const { lib, mid } = await withConnection(deps.connect, async (_conn, reader, mid) => ({
    mid,
    lib: await loadLibrary(reader, mid, (f) => ids.has(f.id) && policy.listable(f)),
  }));
  const prepared: PreparedBiliPlan = {
    jobId: `bili-${crypto.randomUUID()}`,
    mid,
    selectedIds: lib.folders.map((f) => f.id),
    plan: { createFolders: [], moves: [] },
  };
  if (lib.videos.length === 0) return { prepared, lib, dropped: [], fallbacks: [] };
  if (signal?.aborted) throw abortError(signal);

  options.onStage?.('model');
  const result = await organizeWith(
    withoutCloud(engines),
    toOrganizeInput(lib, policy.displayTitle),
    { signal, onProgress: options.onProgress },
    free,
    BILI_ENGINE_PREFERENCE,
  );
  const { plan, dropped } = toBiliPlan(result.value, lib, policy.newFolderTitle);

  // 待整理的那一堆不是候选目标，但模型仍可能直接给它的 id，或者新建一个和它同名的收藏夹被合并过去
  const piles = new Map(lib.folders.filter((f) => !policy.displayTitle(f).trim()).map((f) => [f.id, f]));
  const moves = plan.moves.filter((m) => {
    const pile = typeof m.toFolderId === 'number' ? piles.get(m.toFolderId) : undefined;
    if (pile) dropped.push(`视频「${m.video.title}」：目标是待整理的收藏夹「${pile.title}」，已忽略`);
    return !pile;
  });
  const used = new Set(moves.map((m) => m.toFolderId));
  prepared.plan = { createFolders: plan.createFolders.filter((c) => used.has(c.tempId)), moves };
  return { prepared, lib, dropped, engineId: result.engineId, fallbacks: result.fallbacks };
}

export type BiliApplyOutcome =
  | { kind: 'busy' }
  /** 上一次的撤销快照还在，没有写 */
  | { kind: 'pending-undo' }
  /** 登录的账号和生成方案时不同，没有写 */
  | { kind: 'account-changed' }
  | { kind: 'done'; created: number; moved: number; skipped: string[] }
  /**
   * undo：'available' 存下来的快照属于这一次，已发生的写入可以撤销；'untouched' 没有发生写入；
   * 'unknown' 读不到存下的快照，而失败前可能已经写过（新建或移动）
   */
  | { kind: 'failed'; error: string; undo: 'available' | 'untouched' | 'unknown' };

/** 失败那一刻的内存快照里有没有可能已经发生的写入（移动是先记后做，所以只是「可能」） */
function mayHaveWritten(s: BiliUndoSnapshot): boolean {
  return s.createdFolderIds.length > 0 || s.moves.length > 0 || (s.pendingCreateTitles?.length ?? 0) > 0;
}

/** 应用方案。调用方要在任何 await 之前就把方案从界面状态里清掉，保证一个方案只应用一次 */
export async function applyPreparedPlan(
  deps: BiliFlowDeps,
  policy: BiliPolicy,
  prepared: PreparedBiliPlan,
): Promise<BiliApplyOutcome> {
  const r = await deps.lock(async (): Promise<BiliApplyOutcome> => {
    // 覆盖旧快照会丢掉上次新建的收藏夹和移动记录，之后就撤不回去了
    if (await deps.store.get()) return { kind: 'pending-undo' };
    return withConnection(deps.connect, async (conn, _reader, mid) => {
      if (mid !== prepared.mid) return { kind: 'account-changed' };
      const writer = conn.client({ dryRun: false, scope: policy.writeScope(prepared.selectedIds) });
      // 每次持久化都带上账号标识，撤销时据此拒绝在另一个账号下写
      const account = await biliAccountTag(mid);
      try {
        const { snapshot, skipped } = await applyBiliPlan(writer, mid, prepared.jobId, prepared.plan, (s) =>
          deps.store.set({ ...s, account }),
        );
        return { kind: 'done', created: snapshot.createdFolderIds.length, moved: snapshot.moves.length, skipped };
      } catch (e) {
        if (!(e instanceof BiliApplyError)) throw e;
        const error = errMsg(e.cause ?? e);
        let saved: BiliUndoSnapshot | undefined;
        try {
          saved = await deps.store.get();
        } catch {
          // 读不到存储时不能断定「没开始」：按失败那一刻的内存快照判断
          return { kind: 'failed', error, undo: mayHaveWritten(e.snapshot) ? 'unknown' : 'untouched' };
        }
        return { kind: 'failed', error, undo: saved?.jobId === prepared.jobId ? 'available' : 'untouched' };
      }
    });
  });
  return r.busy ? { kind: 'busy' } : r.value;
}

export type BiliUndoOutcome =
  | { kind: 'busy' }
  | { kind: 'nothing' }
  /** 当前登录的账号不是应用时的那个；没有写，快照原样保留 */
  | { kind: 'account-changed' }
  /** leftover 为空时快照已删除；不为空时快照保留，用户手动处理后可以再撤销一次 */
  | { kind: 'done'; leftover: string[] };

export async function undoLastBiliPlan(deps: BiliFlowDeps, policy: BiliPolicy): Promise<BiliUndoOutcome> {
  const r = await deps.lock(async (): Promise<BiliUndoOutcome> => {
    const snapshot = await deps.store.get();
    if (!snapshot) return { kind: 'nothing' };
    return withConnection(deps.connect, async (conn, reader, mid) => {
      // 换了账号还照常撤销，会把另一个账号里同名的空收藏夹当成孤儿删掉，并在 leftover 为空时丢掉原账号的快照
      if (snapshot.account !== undefined && snapshot.account !== (await biliAccountTag(mid))) {
        return { kind: 'account-changed' };
      }
      // 旧快照不知道是哪个账号存的：照常移回，但不按标题找孤儿，只删记下了 id 的
      const owned =
        snapshot.account === undefined
          ? [...snapshot.createdFolderIds]
          : ownedFolderIdsOf(snapshot, await reader.listFolders(mid));
      const involved = new Set<number>();
      for (const m of snapshot.moves) involved.add(m.fromFolderId).add(m.toFolderId);
      const writer = conn.client({ dryRun: false, ownedFolderIds: owned, scope: policy.writeScope(involved) });
      const { leftover } = await undoBiliPlan(writer, mid, snapshot, owned);
      if (leftover.length === 0) await deps.store.remove();
      return { kind: 'done', leftover };
    });
  });
  return r.busy ? { kind: 'busy' } : r.value;
}
