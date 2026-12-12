import { DEFAULT_ORGANIZE_BATCH_SIZE, ORGANIZE_SCHEMA, organizePrompt, runClassify, dedupeNewFolders, runOrganize, runOrganizeOneByOne } from '@sb/shared';
import type { BookmarkMeta, ChatFn, FolderNode, OrganizeOptions, OrganizePlan } from '@sb/shared';
import { EngineError } from './errors';
import type { Availability, Engine } from './types';

export interface LocalEngine extends Engine {
  readonly id: 'local';
  /** 触发模型下载并等待就绪。必须在用户手势里调用。onProgress 收到 0–1 */
  prepare(onProgress?: (fraction: number) => void): Promise<void>;
}

/**
 * 声明给模型的输入、输出语言。availability() 和 create() 必须传同一份，否则查到的可用性不准。
 *
 * 实测（2026-12-12，Chrome 158，macOS）：
 * - 声明 zh（输入或输出）→ availability 直接返回 unavailable；
 * - 什么都不声明 → 可用，中文标题 10/10 分类正确，reason 也是中文。
 * 所以这里故意留空，和实测通过的配置保持一致。声明 en 没有实测过，可能把理由和新文件夹名带成英文；
 * 要改先用调试页的「命中率评估」在 zh fixture 上对比。
 */
const LANGUAGE_OPTIONS: Pick<LanguageModelCreateOptions, 'expectedInputs' | 'expectedOutputs'> = {};

/**
 * 整理时给模型输出留的 token：固定部分覆盖 JSON 外壳和最多 5 个新文件夹，
 * 每条书签按最坏情况（每条都要移动）留一条 move 的长度。Prompt API 没有 max_tokens，
 * 输出和输入共用上下文窗口，留少了输出会被截断成解析不了的 JSON。
 */
const OUTPUT_RESERVE_FIXED = 300;
const OUTPUT_RESERVE_PER_BOOKMARK = 30;
/** 只拿前几条书签测单条成本，其余书签更长时靠溢出拆分兜底 */
const SAMPLE_SIZE = 20;
/** 单条成本按样本均值再放大，抵消标题长短不一 */
const PER_BOOKMARK_SAFETY = 1.25;
/** 窗口只用到这个比例，给 tokenizer 和估算误差留余地 */
const WINDOW_SAFETY = 0.9;

export type LocalModelStatus = LanguageModelAvailability | 'unsupported';

/** 原始状态，设置页要区分「可下载」和「下载中」，所以单独导出。不会触发下载 */
export async function localModelStatus(): Promise<LocalModelStatus> {
  if (typeof LanguageModel === 'undefined') return 'unsupported';
  try {
    return await LanguageModel.availability(LANGUAGE_OPTIONS);
  } catch {
    return 'unavailable';
  }
}

function toAvailability(status: LocalModelStatus): Availability {
  switch (status) {
    case 'unsupported':
      return { state: 'unavailable', reason: '这个浏览器不支持内置模型，需要 Chrome 138 以上' };
    case 'unavailable':
      return { state: 'unavailable', reason: '这台设备不满足运行本地模型的要求' };
    case 'downloadable':
    case 'downloading':
      return { state: 'needs-setup', reason: '需要先在设置页下载模型' };
    case 'available':
      return { state: 'ready' };
  }
}

const errName = (e: unknown) => (e && typeof e === 'object' && 'name' in e ? String(e.name) : '');
const isQuotaExceeded = (e: unknown) => errName(e) === 'QuotaExceededError';

/** 包成给用户看的 EngineError；用户主动中止时原样抛出，调用方靠它区分「取消」和「失败」 */
function wrapError(e: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted || e instanceof EngineError) return e;
  const name = errName(e);
  if (name === 'QuotaExceededError') {
    return new EngineError('文件夹太多或书签标题太长，超出了本地模型一次能处理的长度，请换用其他引擎', 'local');
  }
  if (name === 'NotSupportedError') return new EngineError('本地模型不支持这次请求的语言或格式', 'local');
  if (name === 'NotAllowedError') return new EngineError('浏览器拒绝了使用本地模型，请到设置页点击「下载模型」', 'local');
  const message = e instanceof Error ? e.message : String(e);
  if (message.startsWith('unparseable')) return new EngineError('本地模型返回的内容无法解析，可以重试或换用其他引擎', 'local');
  return new EngineError(`本地模型调用失败：${message.slice(0, 200)}`, 'local');
}

/**
 * 每个任务建一个基础会话，每次 prompt 从它 clone 一个干净会话：
 * clone 比重新 create 省加载开销，又不会让上一批的对话占着上下文窗口。
 * 任务结束就销毁基础会话，不在 service worker 里长期占着显存。
 */
async function withBaseSession<T>(signal: AbortSignal | undefined, fn: (base: LanguageModelSession) => Promise<T>): Promise<T> {
  let base: LanguageModelSession | undefined;
  try {
    const status = await localModelStatus();
    const availability = toAvailability(status);
    if (availability.state !== 'ready') throw new EngineError(availability.reason, 'local');
    signal?.throwIfAborted();
    base = await LanguageModel.create({ ...LANGUAGE_OPTIONS, signal });
    return await fn(base);
  } catch (e) {
    throw wrapError(e, signal);
  } finally {
    base?.destroy();
  }
}

function makeChat(base: LanguageModelSession): ChatFn {
  // maxTokens 没有对应选项：Prompt API 不能限制输出长度，输出空间靠挑批大小时预留
  return async (prompt, { schema, signal }) => {
    signal?.throwIfAborted();
    const session = await base.clone({ signal });
    try {
      return await session.prompt(prompt, { responseConstraint: schema, signal });
    } finally {
      session.destroy();
    }
  };
}

/** 没有 measure 方法时的保守估算：非 ASCII（中日文）按一字一 token，ASCII 按三字符一 token */
function estimateTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(text.length - ascii + ascii / 3);
}

async function measure(session: LanguageModelSession, prompt: string, schema: object): Promise<number> {
  const options = { responseConstraint: schema };
  if (session.measureContextUsage) return session.measureContextUsage(prompt, options);
  if (session.measureInputUsage) return session.measureInputUsage(prompt, options);
  return estimateTokens(prompt) + estimateTokens(JSON.stringify(schema));
}

/** 按上下文窗口和实测 token 用量算一个不会溢出的批大小 */
async function pickBatchSize(
  session: LanguageModelSession,
  bookmarks: BookmarkMeta[],
  folderTree: FolderNode[],
  requested?: number,
): Promise<number> {
  const window = session.contextWindow ?? session.inputQuota;
  const used = session.contextUsage ?? session.inputUsage ?? 0;
  const cap = Math.max(1, Math.min(requested ?? DEFAULT_ORGANIZE_BATCH_SIZE, bookmarks.length || 1));
  // 拿不到窗口大小时没法算，只能交给溢出拆分兜底
  if (!window) return cap;

  const fixed = await measure(session, organizePrompt([], folderTree), ORGANIZE_SCHEMA);
  const budget = (window - used) * WINDOW_SAFETY - fixed - OUTPUT_RESERVE_FIXED;
  if (budget <= 0) {
    throw new EngineError('文件夹太多，超出了本地模型一次能处理的长度，请换用其他引擎', 'local');
  }
  const sample = bookmarks.slice(0, SAMPLE_SIZE);
  if (!sample.length) return cap;
  const sampled = await measure(session, organizePrompt(sample, folderTree), ORGANIZE_SCHEMA);
  const perInput = (Math.max(1, sampled - fixed) / sample.length) * PER_BOOKMARK_SAFETY;
  const fit = Math.floor(budget / (perInput + OUTPUT_RESERVE_PER_BOOKMARK));
  return Math.max(1, Math.min(cap, fit));
}

/** runOrganize 每次都从 b0_ 开始编 tempId，分块调用后要重新加前缀，避免块之间撞名 */
function mergePlan(into: OrganizePlan, part: OrganizePlan, prefix: string) {
  const renamed = new Map<string, string>();
  for (const f of part.createFolders) {
    const tempId = `${prefix}${f.tempId}`;
    renamed.set(f.tempId, tempId);
    into.createFolders.push({ ...f, tempId });
  }
  for (const m of part.moves) {
    into.moves.push({ bookmarkId: m.bookmarkId, toFolderId: renamed.get(m.toFolderId) ?? m.toFolderId });
  }
}

async function organizeLocally(
  base: LanguageModelSession,
  bookmarks: BookmarkMeta[],
  folderTree: FolderNode[],
  options: OrganizeOptions,
): Promise<OrganizePlan> {
  const { signal } = options;
  if (!bookmarks.length) return { createFolders: [], moves: [] };
  const chat = makeChat(base);
  const size = await pickBatchSize(base, bookmarks, folderTree, options.batchSize);
  const plan: OrganizePlan = { createFolders: [], moves: [] };
  let seq = 0;

  // 估算不可能完全准：某一批还是溢出就对半拆开重试，直到单条
  const runChunk = async (items: BookmarkMeta[]): Promise<void> => {
    try {
      const part = await runOrganize(chat, { bookmarks: items, folderTree }, { batchSize: items.length, signal });
      mergePlan(plan, part, `c${seq++}_`);
    } catch (e) {
      if (signal?.aborted || !isQuotaExceeded(e)) throw e;
      if (items.length === 1) {
        throw new EngineError('有书签的标题太长，或文件夹太多，超出了本地模型一次能处理的长度，请换用其他引擎', 'local');
      }
      const mid = Math.ceil(items.length / 2);
      await runChunk(items.slice(0, mid));
      await runChunk(items.slice(mid));
    }
  };

  const total = Math.ceil(bookmarks.length / size);
  for (let i = 0; i < total; i++) {
    signal?.throwIfAborted();
    await runChunk(bookmarks.slice(i * size, (i + 1) * size));
    options.onProgress?.(i + 1, total);
  }
  // 各块互相看不到对方新建的文件夹，合并掉同名的
  return dedupeNewFolders(plan);
}

export interface LocalEngineOptions {
  /**
   * one-by-one（默认）：逐条分类再汇总。本地模型实测逐条正确率 89%，成批整理只有 21–38% 且会移错。
   * batch：一次给一批书签出整体方案，快，留着是为了以后模型变强时用「命中率评估」重新对比。
   */
  organizeStrategy?: 'one-by-one' | 'batch';
}

export function createLocalEngine({ organizeStrategy = 'one-by-one' }: LocalEngineOptions = {}): LocalEngine {
  return {
    id: 'local',
    async availability() {
      return toAvailability(await localModelStatus());
    },
    async prepare(onProgress) {
      if (typeof LanguageModel === 'undefined') {
        throw new EngineError('这个浏览器不支持内置模型，需要 Chrome 138 以上', 'local');
      }
      let session: LanguageModelSession | undefined;
      try {
        // 不能先 await 别的：下载要求用户手势，拖久了手势会失效
        session = await LanguageModel.create({
          ...LANGUAGE_OPTIONS,
          monitor(m) {
            m.addEventListener('downloadprogress', (e) => {
              const { loaded, total } = e as ProgressEvent;
              // 新版 loaded 就是 0–1；旧版是字节数，配合 total 换算
              const fraction = total > 1 ? loaded / total : loaded;
              onProgress?.(Math.min(1, Math.max(0, fraction)));
            });
          },
        });
      } catch (e) {
        if (errName(e) === 'NotAllowedError') {
          throw new EngineError('需要点击「下载模型」按钮来开始下载', 'local');
        }
        const message = e instanceof Error ? e.message : String(e);
        throw new EngineError(`模型下载失败：${message.slice(0, 200)}`, 'local');
      } finally {
        session?.destroy();
      }
    },
    async classify(input) {
      return withBaseSession(undefined, (base) => runClassify(makeChat(base), input));
    },
    async organize(input, options = {}) {
      return withBaseSession(options.signal, (base) =>
        organizeStrategy === 'one-by-one'
          ? runOrganizeOneByOne(makeChat(base), input, options)
          : organizeLocally(base, input.bookmarks, input.folderTree, options),
      );
    },
  };
}
