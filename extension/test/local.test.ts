import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLASSIFY_SCHEMA, ORGANIZE_SCHEMA, organizePrompt } from '@sb/shared';
import type { BookmarkMeta, FolderNode } from '@sb/shared';
import { EngineError } from '../src/ai/errors';
import { createLocalEngine } from '../src/ai/local';

// 假的 Prompt API：token 用量按字符数算，方便在测试里精确控制窗口
interface FakeConfig {
  availability: LanguageModelAvailability;
  contextWindow: number;
  /** prompt 超过这么多字符就抛 QuotaExceededError */
  maxChars: number;
  /** 是否提供 measureContextUsage；false 时引擎要走字符估算 */
  measure: boolean;
  reply: (prompt: string, options?: LanguageModelPromptOptions) => string | Promise<string>;
}

let cfg: FakeConfig;
let sessions: FakeSession[];
let prompts: { text: string; options?: LanguageModelPromptOptions }[];
const create = vi.fn();
const availability = vi.fn();

class FakeSession implements LanguageModelSession {
  destroyed = false;
  readonly contextWindow = cfg.contextWindow;
  readonly contextUsage = 0;
  measureContextUsage?: (input: string) => Promise<number>;

  constructor() {
    sessions.push(this);
    if (cfg.measure) this.measureContextUsage = async (input) => input.length;
  }

  async prompt(text: string, options?: LanguageModelPromptOptions): Promise<string> {
    if (this.destroyed) throw new DOMException('destroyed', 'InvalidStateError');
    options?.signal?.throwIfAborted();
    prompts.push({ text, options });
    if (text.length > cfg.maxChars) throw new DOMException('too large', 'QuotaExceededError');
    return cfg.reply(text, options);
  }

  async clone(): Promise<LanguageModelSession> {
    return new FakeSession();
  }

  destroy() {
    this.destroyed = true;
  }
}

beforeEach(() => {
  cfg = { availability: 'available', contextWindow: 100_000, maxChars: Infinity, measure: true, reply: () => '{}' };
  sessions = [];
  prompts = [];
  create.mockReset().mockImplementation(async () => new FakeSession());
  availability.mockReset().mockImplementation(async () => cfg.availability);
  vi.stubGlobal('LanguageModel', { availability, create });
});
afterEach(() => vi.unstubAllGlobals());

// 顶层是容器（书签栏），不是分类目标；候选文件夹在它下面
const folderTree: FolderNode[] = [
  {
    id: 'bar',
    title: 'Bar',
    children: [
      { id: '1', title: 'Work', children: [{ id: '2', title: 'Dev' }] },
      { id: '3', title: 'Life' },
    ],
  },
];

function bookmarks(n: number, title = 'Some bookmark title'): BookmarkMeta[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `bm${i}`,
    title: `${title} ${i}`,
    url: `https://site${i}.example.com/page`,
    parentId: '3',
  }));
}

/** 从 organize prompt 里取出这一批的书签 id */
function idsIn(prompt: string): string[] {
  const lines = prompt.split('\n');
  const start = lines.indexOf('Bookmarks (id | title | host | current folder):');
  return lines.slice(start + 1).map((l) => l.split(' | ')[0]).filter(Boolean);
}

/** 每批都建一个新文件夹并把第一条移进去，其余移到 Dev，用来检查跨批合并 */
function organizeReply(prompt: string): string {
  const ids = idsIn(prompt);
  return JSON.stringify({
    createFolders: [{ tempId: 't1', title: 'New', parentId: '1' }],
    moves: ids.map((id, i) => ({ bookmarkId: id, toFolderId: i === 0 ? 't1' : '2' })),
  });
}

describe('availability', () => {
  it.each([
    ['available', 'ready'],
    ['downloadable', 'needs-setup'],
    ['downloading', 'needs-setup'],
    ['unavailable', 'unavailable'],
  ] as const)('%s → %s', async (raw, state) => {
    cfg.availability = raw;
    const a = await createLocalEngine().availability();
    expect(a.state).toBe(state);
    if (a.state !== 'ready') expect(a.reason).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
  });

  it('全局不存在时 unavailable 并提示 Chrome 版本', async () => {
    vi.stubGlobal('LanguageModel', undefined);
    const a = await createLocalEngine().availability();
    expect(a).toEqual({ state: 'unavailable', reason: expect.stringContaining('Chrome 138') });
  });

  it('availability 抛异常时归为 unavailable，不向外抛', async () => {
    availability.mockRejectedValue(new Error('boom'));
    expect((await createLocalEngine().availability()).state).toBe('unavailable');
    expect(create).not.toHaveBeenCalled();
  });

  it('availability 和 create 用同一份语言选项', async () => {
    cfg.reply = () => '{"folderId":"2","newFolderName":"","reason":"r"}';
    await createLocalEngine().classify({ title: 't', url: 'https://a.com', folderTree });
    const createOpts = create.mock.calls[0][0];
    expect(availability.mock.calls[0][0]).toEqual({
      expectedInputs: createOpts.expectedInputs,
      expectedOutputs: createOpts.expectedOutputs,
    });
  });
});

describe('classify', () => {
  it('schema 作为 responseConstraint 传入，用 clone 出的会话并全部销毁', async () => {
    cfg.reply = () => '{"folderId":"2","newFolderName":"","reason":"dev"}';
    const s = await createLocalEngine().classify({ title: 't', url: 'https://a.com', folderTree });
    expect(s).toEqual({ folderId: '2', newFolderName: undefined, reason: 'dev' });
    expect(prompts[0].options?.responseConstraint).toBe(CLASSIFY_SCHEMA);
    expect(sessions.length).toBe(2); // 基础会话 + 一次 clone
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });

  it('prompt 失败时包成 EngineError，会话照样销毁', async () => {
    cfg.reply = () => {
      throw new Error('model crashed');
    };
    const err = await createLocalEngine()
      .classify({ title: 't', url: 'https://a.com', folderTree })
      .catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.engine).toBe('local');
    expect(sessions.length).toBe(2);
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });

  it('模型还没下载时不调 create，直接报需要设置', async () => {
    cfg.availability = 'downloadable';
    const err = await createLocalEngine()
      .classify({ title: 't', url: 'https://a.com', folderTree })
      .catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.message).toContain('下载模型');
    expect(create).not.toHaveBeenCalled();
  });
});

describe('organize（batch 策略）', () => {
  it('小窗口下自动用更小的批，结果合并正确', async () => {
    cfg.reply = organizeReply;
    cfg.contextWindow = 2500;
    const input = bookmarks(30);
    const progress: [number, number][] = [];
    const plan = await createLocalEngine({ organizeStrategy: 'batch' }).organize(
      { bookmarks: input, folderTree },
      { onProgress: (d, t) => progress.push([d, t]) },
    );

    const sizes = prompts.map((p) => idsIn(p.text).length);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThan(30);
    // 每次 prompt 都没超出窗口
    for (const p of prompts) expect(p.text.length).toBeLessThan(cfg.contextWindow);
    expect(prompts.every((p) => p.options?.responseConstraint === ORGANIZE_SCHEMA)).toBe(true);

    expect(plan.moves.map((m) => m.bookmarkId).sort()).toEqual(input.map((b) => b.id).sort());
    const tempIds = plan.createFolders.map((f) => f.tempId);
    // 每批都提出同名的新文件夹，合并后只剩一个
    expect(tempIds.length).toBe(1);
    // 每批第一条移进本批新建的文件夹，其余去 Dev
    for (const p of prompts) {
      const [first, ...rest] = idsIn(p.text);
      const target = plan.moves.find((m) => m.bookmarkId === first)!.toFolderId;
      expect(tempIds).toContain(target);
      for (const id of rest) expect(plan.moves.find((m) => m.bookmarkId === id)!.toFolderId).toBe('2');
    }
    expect(progress.at(-1)).toEqual([prompts.length, prompts.length]);
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });

  it('调用方传的 batchSize 更小时用它', async () => {
    cfg.reply = organizeReply;
    await createLocalEngine({ organizeStrategy: 'batch' }).organize({ bookmarks: bookmarks(10), folderTree }, { batchSize: 3 });
    expect(prompts.map((p) => idsIn(p.text).length)).toEqual([3, 3, 3, 1]);
  });

  it('没有 measureContextUsage 时按字符估算，也会缩小批', async () => {
    cfg.reply = organizeReply;
    cfg.measure = false;
    cfg.contextWindow = 1500;
    await createLocalEngine({ organizeStrategy: 'batch' }).organize({ bookmarks: bookmarks(30), folderTree });
    expect(prompts.length).toBeGreaterThan(1);
  });

  it('溢出时对半拆分重试，结果不丢不重', async () => {
    cfg.reply = organizeReply;
    const input = bookmarks(8);
    // 窗口很大，所以一开始整批发；但 prompt 只容得下 2 条书签
    cfg.maxChars = organizePrompt(input.slice(0, 2), folderTree).length + 5;

    const plan = await createLocalEngine({ organizeStrategy: 'batch' }).organize({ bookmarks: input, folderTree }, { batchSize: 8 });
    expect(prompts.map((p) => idsIn(p.text).length)).toEqual([8, 4, 2, 2, 4, 2, 2]);
    expect(plan.moves.map((m) => m.bookmarkId).sort()).toEqual(input.map((b) => b.id).sort());
    // 四块各提出一个同名的新文件夹，合并后只剩一个，而且所有指向新文件夹的 move 都指向它
    expect(plan.createFolders.length).toBe(1);
    const known = new Set([...plan.createFolders.map((f) => f.tempId), ...folderTree.flatMap((f) => [f.id, ...(f.children ?? []).map((c) => c.id)])]);
    for (const m of plan.moves) expect(known.has(m.toFolderId) || /^\d+$/.test(m.toFolderId)).toBe(true);
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });

  it('单条也溢出时抛 EngineError', async () => {
    cfg.reply = organizeReply;
    cfg.maxChars = 10;
    const err = await createLocalEngine({ organizeStrategy: 'batch' })
      .organize({ bookmarks: bookmarks(3), folderTree }, { batchSize: 3 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.engine).toBe('local');
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });

  it('文件夹列表本身就超窗口时抛 EngineError，不发 prompt', async () => {
    cfg.contextWindow = 200;
    const err = await createLocalEngine({ organizeStrategy: 'batch' })
      .organize({ bookmarks: bookmarks(3), folderTree })
      .catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.message).toContain('文件夹太多');
    expect(prompts).toHaveLength(0);
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });

  it('用户中止时原样抛出 abort 错误，会话都销毁', async () => {
    const controller = new AbortController();
    cfg.reply = (_text, options) =>
      new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal!.reason));
        controller.abort();
      });
    const err = await createLocalEngine({ organizeStrategy: 'batch' })
      .organize({ bookmarks: bookmarks(3), folderTree }, { signal: controller.signal })
      .catch((e) => e);
    expect(err).toBe(controller.signal.reason);
    expect(err).not.toBeInstanceOf(EngineError);
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });
});

describe('prepare', () => {
  it('把下载进度换算成 0–1 回调，完成后销毁会话', async () => {
    create.mockImplementation(async (opts: LanguageModelCreateOptions) => {
      const target = new EventTarget();
      opts.monitor?.(target);
      for (const loaded of [0, 0.5, 1]) {
        const e = new Event('downloadprogress') as Event & { loaded: number; total: number };
        Object.assign(e, { loaded, total: 1 });
        target.dispatchEvent(e);
      }
      return new FakeSession();
    });
    const seen: number[] = [];
    await createLocalEngine().prepare((f) => seen.push(f));
    expect(seen).toEqual([0, 0.5, 1]);
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });

  it('create 失败时包成 EngineError', async () => {
    create.mockRejectedValue(new DOMException('no gesture', 'NotAllowedError'));
    const err = await createLocalEngine().prepare().catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
  });
});

describe('organize（默认：逐条）', () => {
  it('每条书签单独发一次分类 prompt，结果汇总成方案', async () => {
    cfg.reply = () => '{"topic":"x","folderId":"2","newFolderName":"","reason":"r"}';
    const input = bookmarks(4);
    const progress: [number, number][] = [];
    const plan = await createLocalEngine().organize({ bookmarks: input, folderTree }, { onProgress: (d, t) => progress.push([d, t]) });
    expect(prompts).toHaveLength(4);
    expect(prompts.every((p) => p.text.includes('Bookmark title:'))).toBe(true);
    expect(plan.createFolders).toEqual([]);
    expect(plan.moves).toEqual(input.map((b) => ({ bookmarkId: b.id, toFolderId: '2' })));
    expect(progress.at(-1)).toEqual([4, 4]);
    expect(sessions.every((x) => x.destroyed)).toBe(true);
  });
});
