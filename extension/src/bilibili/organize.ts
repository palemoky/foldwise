// Bilibili 收藏夹整理：读出 [test] 收藏夹 → 交给现有模型引擎 → 转成 B 站的操作 → 应用 / 撤销。
// 纯逻辑，不直接碰 chrome API：B 站请求经由传入的客户端，快照经由传入的 persist，便于用内存假客户端单测。
import type { BookmarkMeta, OrganizeInput, OrganizePlan } from '@sb/shared';
import type { BiliFolder, BiliItem, createBiliClient } from './api';

/** 只用到客户端的这几个方法；测试里用内存版实现 */
export type BiliOrganizeClient = Pick<
  ReturnType<typeof createBiliClient>,
  'listFolders' | 'listItems' | 'createFolder' | 'moveItems' | 'deleteFolder'
>;

export interface BiliVideo {
  id: number;
  type: number;
  title: string;
  bvid?: string;
  folderId: number;
}
/** 只含参与整理的收藏夹 */
export interface BiliLibrary {
  folders: BiliFolder[];
  videos: BiliVideo[];
}

export const BILI_ROOT_ID = 'bili-root';
const DEFAULT_MAX_PAGES = 50;
/** moveItems 一次最多 20 条，和 api.ts 的限制一致 */
const MOVE_BATCH = 20;

const videoKey = (v: { id: number; type: number }) => `${v.id}:${v.type}`;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 翻页读出一个收藏夹的全部条目；超过 maxPages 页还没读完就抛错，防止接口异常时无限翻页 */
async function listAllItems(client: BiliOrganizeClient, folderId: number, maxPages: number): Promise<BiliItem[]> {
  const all: BiliItem[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const { items, hasMore } = await client.listItems(folderId, page);
    all.push(...items);
    if (!hasMore) return all;
  }
  throw new Error(`收藏夹 ${folderId} 超过 ${maxPages} 页还没读完，已停止`);
}

/**
 * 读出所有名字通过 include 的收藏夹及其全部视频。失效视频不收进来。
 * 同一个视频出现在多个参与整理的收藏夹里时整个不收：它在 B 站上同时属于两处，
 * 移来移去之后撤销无法保证每个收藏夹的内容和之前一样。
 */
export async function loadLibrary(
  client: BiliOrganizeClient,
  mid: number,
  include: (title: string) => boolean,
  maxPages = DEFAULT_MAX_PAGES,
): Promise<BiliLibrary> {
  const folders = (await client.listFolders(mid)).filter((f) => include(f.title));
  const videos: BiliVideo[] = [];
  const seen = new Map<string, number>();
  for (const f of folders) {
    for (const it of await listAllItems(client, f.id, maxPages)) {
      if (it.invalid) continue;
      const key = videoKey(it);
      seen.set(key, (seen.get(key) ?? 0) + 1);
      videos.push({ id: it.id, type: it.type, title: it.title, bvid: it.bvid, folderId: f.id });
    }
  }
  return { folders, videos: videos.filter((v) => seen.get(videoKey(v)) === 1) };
}

/** 转成引擎的输入。红线 1：只带标题、URL 和收藏夹名，不带 UP 主、简介、mid */
export function toOrganizeInput(lib: BiliLibrary, displayTitle: (title: string) => string): OrganizeInput {
  const bookmarks: BookmarkMeta[] = lib.videos.map((v) => ({
    id: videoKey(v),
    title: v.title,
    url: v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : 'https://www.bilibili.com/',
    parentId: String(v.folderId),
  }));
  // candidateFolders 把最顶层当容器排除，所以包一层虚拟根，收藏夹才能成为候选目标
  // 名字去掉标记后为空的收藏夹（只叫「[test]」）不是一个分类，是待整理的那一堆：不列为候选目标，
  // 里面的视频在 prompt 里显示为 (unsorted)。否则模型会把它当成一个已有的分类来对待
  const children = lib.folders
    .map((f) => ({ id: String(f.id), title: displayTitle(f.title).trim() }))
    .filter((f) => f.title);
  return { bookmarks, folderTree: [{ id: BILI_ROOT_ID, title: '收藏夹', children }] };
}

export interface BiliPlan {
  createFolders: { tempId: string; title: string }[];
  /** toFolderId 为 string 时是 createFolders 里的 tempId */
  moves: { video: BiliVideo; toFolderId: number | string }[];
}

/** 把模型给的 OrganizePlan 转成 BiliPlan，丢掉不合法的项；每个丢掉的项在 dropped 里写一句原因 */
export function toBiliPlan(
  plan: OrganizePlan,
  lib: BiliLibrary,
  newFolderTitle: (name: string) => string,
): { plan: BiliPlan; dropped: string[] } {
  const dropped: string[] = [];
  const videos = new Map(lib.videos.map((v) => [videoKey(v), v]));
  const folderById = new Map(lib.folders.map((f) => [String(f.id), f]));
  const folderByTitle = new Map<string, number>();
  for (const f of lib.folders) if (!folderByTitle.has(f.title)) folderByTitle.set(f.title, f.id);

  // tempId → 已有收藏夹 id（同名合并）或保留下来的新建项的 tempId
  const tempTarget = new Map<string, number | string>();
  const creates = new Map<string, { tempId: string; title: string }>();
  const createByTitle = new Map<string, string>();
  for (const cf of plan.createFolders) {
    if (cf.tempId === BILI_ROOT_ID || folderById.has(cf.tempId) || tempTarget.has(cf.tempId)) {
      dropped.push(`新建收藏夹「${cf.title}」的临时 id 和已有的 id 冲突，已忽略`);
      continue;
    }
    const title = newFolderTitle(cf.title);
    const existing = folderByTitle.get(title);
    if (existing !== undefined) {
      tempTarget.set(cf.tempId, existing);
      continue;
    }
    // 模型在不同批次里可能各自提议同名的新收藏夹，合并成一个
    const sameTitle = createByTitle.get(title);
    if (sameTitle !== undefined) {
      tempTarget.set(cf.tempId, sameTitle);
      continue;
    }
    creates.set(cf.tempId, { tempId: cf.tempId, title });
    createByTitle.set(title, cf.tempId);
    tempTarget.set(cf.tempId, cf.tempId);
  }

  const moves: BiliPlan['moves'] = [];
  const decided = new Set<string>();
  for (const m of plan.moves) {
    const video = videos.get(m.bookmarkId);
    if (!video) {
      dropped.push(`移动「${m.bookmarkId}」：不是这次读到的视频，已忽略`);
      continue;
    }
    if (decided.has(m.bookmarkId)) {
      dropped.push(`视频「${video.title}」：方案里出现了多次，只保留第一次`);
      continue;
    }
    if (m.toFolderId === BILI_ROOT_ID) {
      dropped.push(`视频「${video.title}」：目标是收藏夹列表的根，不是具体收藏夹，已忽略`);
      continue;
    }
    let target: number | string | undefined;
    const folder = folderById.get(m.toFolderId);
    if (folder) target = folder.id;
    else target = tempTarget.get(m.toFolderId);
    if (target === undefined) {
      dropped.push(`视频「${video.title}」：目标收藏夹「${m.toFolderId}」不存在，已忽略`);
      continue;
    }
    decided.add(m.bookmarkId);
    if (target === video.folderId) continue; // 已经在目标里
    moves.push({ video, toFolderId: target });
  }

  const used = new Set(moves.map((m) => m.toFolderId).filter((t): t is string => typeof t === 'string'));
  const createFolders = [...creates.values()].filter((c) => used.has(c.tempId));
  return { plan: { createFolders, moves }, dropped };
}

export interface BiliUndoSnapshot {
  jobId: string;
  createdFolderIds: number[];
  /** 已经发出（或即将发出）的移动。先记后做，所以可能包含实际没发生的 */
  moves: { id: number; type: number; fromFolderId: number; toFolderId: number }[];
}

/** applyBiliPlan 中途失败时抛出；snapshot 是失败那一刻的快照，调用方可以拿它撤销 */
export class BiliApplyError extends Error {
  constructor(
    message: string,
    readonly snapshot: BiliUndoSnapshot,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'BiliApplyError';
  }
}

function copySnapshot(s: BiliUndoSnapshot): BiliUndoSnapshot {
  return { jobId: s.jobId, createdFolderIds: [...s.createdFolderIds], moves: s.moves.map((m) => ({ ...m })) };
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** 按 key 分组，保留每组第一次出现的先后顺序 */
function groupBy<T>(list: T[], key: (x: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const x of list) {
    const k = key(x);
    const g = groups.get(k);
    if (g) g.push(x);
    else groups.set(k, [x]);
  }
  return [...groups.values()];
}

/**
 * 应用方案：先建收藏夹，再按（源，目标）分组、每批 20 条移动。
 * 红线 2：第一次写之前先持久化空快照；每批移动之前先把这批记进快照并持久化（先记后做），
 * 新建收藏夹则在拿到 id 后立刻记下。任何时刻中断，存下的快照都覆盖已发生的写入。
 * 某一批失败（或 persist 失败）时抛 BiliApplyError，不再继续写。
 */
export async function applyBiliPlan(
  client: BiliOrganizeClient,
  mid: number,
  jobId: string,
  plan: BiliPlan,
  persist: (s: BiliUndoSnapshot) => Promise<void>,
): Promise<{ snapshot: BiliUndoSnapshot; skipped: string[] }> {
  const snapshot: BiliUndoSnapshot = { jobId, createdFolderIds: [], moves: [] };
  const skipped: string[] = [];
  // 传副本：每次持久化的都是当时的状态，不会被后续修改影响
  const save = () => persist(copySnapshot(snapshot));

  try {
    await save();

    const created = new Map<string, number>();
    for (const cf of plan.createFolders) {
      let id: number | undefined;
      let failure: string;
      try {
        id = (await client.createFolder(cf.title)).id;
        failure = '没有拿到新收藏夹的 id（可能已经建出来了，请到 B 站检查并手动删除）';
      } catch (e) {
        failure = `失败：${errMsg(e)}（请求可能已经生效，请到 B 站检查）`;
      }
      if (id === undefined) {
        skipped.push(`新建收藏夹「${cf.title}」${failure}；要移进去的视频都没有移动`);
        continue;
      }
      created.set(cf.tempId, id);
      snapshot.createdFolderIds.push(id);
      await save();
    }

    const resolved: { video: BiliVideo; to: number }[] = [];
    for (const m of plan.moves) {
      if (typeof m.toFolderId === 'number') {
        resolved.push({ video: m.video, to: m.toFolderId });
        continue;
      }
      const to = created.get(m.toFolderId);
      if (to === undefined) skipped.push(`视频「${m.video.title}」：目标新收藏夹没有建成，未移动`);
      else resolved.push({ video: m.video, to });
    }

    for (const group of groupBy(resolved, (r) => `${r.video.folderId}->${r.to}`)) {
      const from = group[0].video.folderId;
      const to = group[0].to;
      for (const batch of chunk(group, MOVE_BATCH)) {
        for (const r of batch) {
          snapshot.moves.push({ id: r.video.id, type: r.video.type, fromFolderId: from, toFolderId: to });
        }
        await save();
        await client.moveItems(
          mid,
          from,
          to,
          batch.map((r) => ({ id: r.video.id, type: r.video.type })),
        );
      }
    }
  } catch (e) {
    throw new BiliApplyError(errMsg(e), copySnapshot(snapshot), e);
  }

  return { snapshot: copySnapshot(snapshot), skipped };
}

/**
 * 撤销：把快照里的移动逆序移回原收藏夹，再删掉已经空了的新建收藏夹。
 * 不恢复收藏夹内的顺序（B 站把移回的视频排到最前，没有接口能指定位置）。
 * 单步失败不中断；没做成的写进 leftover，写成用户能照着手动处理的话。
 */
export async function undoBiliPlan(
  client: BiliOrganizeClient,
  mid: number,
  snapshot: BiliUndoSnapshot,
): Promise<{ leftover: string[] }> {
  const leftover: string[] = [];

  // 只为让 leftover 里写的是收藏夹名而不是数字；拿不到就退回用 id
  const titles = new Map<number, string>();
  try {
    for (const f of await client.listFolders(mid)) titles.set(f.id, f.title);
  } catch {
    // 下面用 id 代替
  }
  const name = (id: number) => (titles.has(id) ? `「${titles.get(id)}」` : `（id ${id}）`);

  const moves = [...snapshot.moves].reverse();
  for (const group of groupBy(moves, (m) => `${m.toFolderId}->${m.fromFolderId}`)) {
    const at = group[0].toFolderId;
    const back = group[0].fromFolderId;
    // 先确认视频确实在目标收藏夹里：快照是先记后做的，记下的移动可能没发生，用户也可能自己动过
    let present: Map<string, BiliItem>;
    try {
      present = new Map((await listAllItems(client, at, DEFAULT_MAX_PAGES)).map((it) => [videoKey(it), it]));
    } catch (e) {
      leftover.push(
        `读取收藏夹${name(at)}失败（${errMsg(e)}），其中 ${group.length} 个视频没有移回${name(back)}，请手动检查`,
      );
      continue;
    }
    const toMove = group.filter((m) => present.has(videoKey(m)));
    for (const batch of chunk(toMove, MOVE_BATCH)) {
      try {
        await client.moveItems(
          mid,
          at,
          back,
          batch.map((m) => ({ id: m.id, type: m.type })),
        );
      } catch (e) {
        const list = batch.map((m) => `「${present.get(videoKey(m))?.title ?? videoKey(m)}」`).join('、');
        leftover.push(`没能把 ${list} 从收藏夹${name(at)}移回${name(back)}（${errMsg(e)}），请手动移回`);
      }
    }
  }

  if (snapshot.createdFolderIds.length === 0) return { leftover };
  let folders: BiliFolder[];
  try {
    folders = await client.listFolders(mid);
  } catch (e) {
    for (const id of snapshot.createdFolderIds) {
      leftover.push(`没能确认新建的收藏夹${name(id)}是否已空（${errMsg(e)}），请检查后手动删除`);
    }
    return { leftover };
  }
  for (const id of [...snapshot.createdFolderIds].reverse()) {
    const f = folders.find((x) => x.id === id);
    if (!f) continue; // 已经不在了（用户删了，或上次撤销已删）
    if (f.mediaCount !== 0) {
      leftover.push(`新建的收藏夹「${f.title}」里还有 ${f.mediaCount} 条内容，没有删除；请把内容移走后手动删除`);
      continue;
    }
    try {
      await client.deleteFolder(mid, id);
    } catch (e) {
      leftover.push(`没能删除新建的收藏夹「${f.title}」（${errMsg(e)}），请手动删除`);
    }
  }
  return { leftover };
}
