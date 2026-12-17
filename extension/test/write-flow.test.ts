import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adoptPending,
  applyOrganize,
  BusyError,
  loadAdoptUndo,
  loadLastSuggestion,
  loadOrganizeUndo,
  readForOrganize,
  savePending,
  StalePlanError,
  undoAdopt,
  undoOrganize,
} from '../src/write-flow';
import { installFakeChrome } from './fake-chrome';

let h: ReturnType<typeof installFakeChrome>;
let ids: Record<string, string>;
const clear = vi.fn();

beforeEach(() => {
  h = installFakeChrome();
  ids = h.seed(['a', 'b', 'c', { folder: 'F', children: ['x'] }]);
  clear.mockReset();
  (chrome as unknown as Record<string, unknown>).notifications = { clear };
  const held = new Set<string>();
  vi.stubGlobal('navigator', {
    locks: {
      async request(name: string, _o: unknown, cb: (lock: object | null) => Promise<unknown>) {
        if (held.has(name)) return cb(null);
        held.add(name);
        try {
          return await cb({});
        } finally {
          held.delete(name);
        }
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const toF = (...titles: string[]) => ({
  createFolders: [],
  moves: titles.map((t) => ({ bookmarkId: ids[t], toFolderId: ids.F })),
});
const pend = (title: string, suggestion: { folderId?: string; newFolderName?: string }) =>
  savePending({ bookmarkId: ids[title], bookmarkTitle: title, suggestion, engineId: 'byok', target: '「F」' });
const parentOf = async (title: string) => (await chrome.bookmarks.get(ids[title]))[0].parentId;

describe('整理', () => {
  it('应用后撤销，书签树和之前完全一样', async () => {
    const before = h.dump();
    await applyOrganize('j1', toF('a', 'c'), undefined);
    expect(h.dump()).not.toEqual(before);
    expect(await undoOrganize()).toBe(true);
    expect(h.dump()).toEqual(before);
    expect(await undoOrganize()).toBe(false);
  });

  it('两个页面同时应用：后来的被拒绝，先来的仍可完整撤销', async () => {
    const before = h.dump();
    const first = applyOrganize('j1', toF('a', 'b'), undefined);
    await expect(applyOrganize('j2', toF('c'), undefined)).rejects.toBeInstanceOf(BusyError);
    await expect(undoOrganize()).rejects.toBeInstanceOf(BusyError);
    await first;
    expect((await loadOrganizeUndo())?.jobId).toBe('j1');
    await undoOrganize();
    expect(h.dump()).toEqual(before);
  });

  it('生成方案之后别处应用或撤销过：拒绝，不写书签也不动撤销记录', async () => {
    await applyOrganize('j1', toF('a'), undefined);
    const after = h.dump();
    await expect(applyOrganize('j2', toF('b'), undefined)).rejects.toBeInstanceOf(StalePlanError);
    expect(h.dump()).toEqual(after);
    expect((await loadOrganizeUndo())?.jobId).toBe('j1');
    await undoOrganize();
    await expect(applyOrganize('j3', toF('b'), 'j1')).rejects.toBeInstanceOf(StalePlanError);
  });
});

describe('采纳建议', () => {
  it('采纳后能读到撤销入口，撤销后书签树和之前完全一样', async () => {
    const before = h.dump();
    await pend('b', { newFolderName: '新类别' });
    expect(await adoptPending(ids.b)).toEqual({ bookmarkTitle: 'b', target: '「F」', moved: true });
    expect(await loadAdoptUndo()).toMatchObject({ bookmarkTitle: 'b', target: '「F」' });
    await undoAdopt(ids.b);
    expect(h.dump()).toEqual(before);
    expect(await loadAdoptUndo()).toBeUndefined();
  });

  it('同一条建议同时点两次、再点一次，都只生效一次', async () => {
    await pend('a', { newFolderName: '新类别' });
    const results = await Promise.allSettled([adoptPending(ids.a), adoptPending(ids.a)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    await expect(adoptPending(ids.a)).rejects.toThrow('已经处理过');
    expect(h.bookmarkWrites().filter((w) => w.method === 'create')).toHaveLength(1);
    expect(clear).toHaveBeenCalledWith(`suggest:${ids.a}`);
  });

  it('采纳较早的建议，不清掉最近一条', async () => {
    await pend('a', { folderId: ids.F });
    await pend('b', { folderId: ids.F });
    await adoptPending(ids.a);
    expect((await loadLastSuggestion())?.bookmarkId).toBe(ids.b);
    await adoptPending(ids.b);
    expect(await loadLastSuggestion()).toBeUndefined();
  });

  it('整理进行中采纳：报忙，建议还在，之后可以再采纳', async () => {
    await pend('c', { folderId: ids.F });
    const organizing = applyOrganize('j1', toF('a'), undefined);
    await expect(adoptPending(ids.c)).rejects.toBeInstanceOf(BusyError);
    await organizing;
    expect((await adoptPending(ids.c)).moved).toBe(true);
    expect(await parentOf('c')).toBe(ids.F);
  });

  it('已在目标文件夹：moved 为 false，上一次采纳仍能撤销', async () => {
    await pend('a', { folderId: ids.F });
    await adoptPending(ids.a);
    await pend('x', { folderId: ids.F });
    expect((await adoptPending(ids.x)).moved).toBe(false);
    expect((await loadAdoptUndo())?.bookmarkTitle).toBe('a');
  });

  it('只有最近一次采纳能撤销', async () => {
    await pend('a', { folderId: ids.F });
    await adoptPending(ids.a);
    await pend('b', { folderId: ids.F });
    await adoptPending(ids.b);
    await expect(undoAdopt(ids.a)).rejects.toThrow('不能撤销');
    expect(await parentOf('a')).toBe(ids.F);
    await undoAdopt(ids.b);
    expect(await parentOf('b')).toBe('1');
  });

  it('采纳后又整理：采纳不能再单独撤销，撤销整理后回到整理前', async () => {
    await pend('b', { folderId: ids.F });
    await adoptPending(ids.b);
    const beforeOrganize = h.dump();
    await applyOrganize('j1', { createFolders: [], moves: [{ bookmarkId: ids.b, toFolderId: '2' }] }, undefined);
    expect(await loadAdoptUndo()).toBeUndefined();
    await expect(undoAdopt(ids.b)).rejects.toThrow('不能撤销');
    await undoOrganize();
    expect(h.dump()).toEqual(beforeOrganize);
  });

  it('整理后采纳：按相反顺序撤销，完全复原', async () => {
    const before = h.dump();
    await applyOrganize('j1', toF('a'), undefined);
    await pend('b', { folderId: ids.F });
    await adoptPending(ids.b);
    await undoAdopt(ids.b);
    await undoOrganize();
    expect(h.dump()).toEqual(before);
  });

  it('整理后采纳同一条到新文件夹，直接撤销整理：完全复原，不留空文件夹，采纳不能再撤销', async () => {
    const before = h.dump();
    await applyOrganize('j1', toF('a', 'b'), undefined);
    await pend('b', { newFolderName: '新类别' });
    await adoptPending(ids.b);
    await undoOrganize();
    expect(h.dump()).toEqual(before);
    await expect(undoAdopt(ids.b)).rejects.toThrow('不能撤销');
    expect(h.dump()).toEqual(before);
  });

  it('采纳后用户手动挪到别处：不能撤销，书签留在用户放的地方', async () => {
    await pend('b', { folderId: ids.F });
    await adoptPending(ids.b);
    await chrome.bookmarks.move(ids.b, { parentId: '2' });
    expect(await loadAdoptUndo()).toBeUndefined();
    await expect(undoAdopt(ids.b)).rejects.toThrow('不能撤销');
    expect(await parentOf('b')).toBe('2');
  });

  it('整理进行中不能读书签树去生成方案', async () => {
    const organizing = applyOrganize('j1', toF('a'), undefined);
    await expect(readForOrganize()).rejects.toBeInstanceOf(BusyError);
    await organizing;
    expect((await readForOrganize()).baseJobId).toBe('j1');
  });

  it('书签被删或已被移回原处：不再显示撤销入口', async () => {
    await pend('a', { folderId: ids.F });
    await adoptPending(ids.a);
    await chrome.bookmarks.move(ids.a, { parentId: '1' });
    expect(await loadAdoptUndo()).toBeUndefined();
    await chrome.bookmarks.move(ids.a, { parentId: ids.F });
    expect(await loadAdoptUndo()).toBeDefined();
    await chrome.bookmarks.remove(ids.a);
    expect(await loadAdoptUndo()).toBeUndefined();
  });
});
