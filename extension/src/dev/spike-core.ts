// 本地模型摸底的核心逻辑：页面和 service worker 都会调用，所以不依赖 DOM。

export interface SpikeCase {
  title: string;
  url: string;
  expect: string; // 期望的文件夹 id
}

export const SPIKE_FOLDERS = [
  { id: '10', path: '书签栏/编程开发' },
  { id: '11', path: '书签栏/编程开发/前端' },
  { id: '12', path: '书签栏/人工智能' },
  { id: '13', path: '书签栏/影视娱乐' },
  { id: '14', path: '书签栏/购物' },
  { id: '15', path: '书签栏/美食菜谱' },
  { id: '16', path: '书签栏/旅行' },
  { id: '17', path: '书签栏/理财投资' },
  { id: '18', path: '书签栏/新闻资讯' },
  { id: '19', path: '书签栏/学习课程' },
];

export const SPIKE_CASES: SpikeCase[] = [
  { title: 'Vue.js - 渐进式 JavaScript 框架', url: 'https://cn.vuejs.org/', expect: '11' },
  { title: '红烧肉的做法_菜谱_下厨房', url: 'https://www.xiachufang.com/recipe/100352761/', expect: '15' },
  { title: '【4K】流浪地球2 幕后纪录片_哔哩哔哩_bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mD', expect: '13' },
  { title: '天天基金网 - 基金净值查询', url: 'https://fund.eastmoney.com/', expect: '17' },
  { title: '京东(JD.COM)-正品低价、品质保障', url: 'https://www.jd.com/', expect: '14' },
  { title: '日本关西七日游攻略 - 马蜂窝', url: 'https://www.mafengwo.cn/i/23456789.html', expect: '16' },
  { title: '大语言模型微调入门教程 - 知乎专栏', url: 'https://zhuanlan.zhihu.com/p/650000000', expect: '12' },
  { title: '澎湃新闻 - 专注时政与思想', url: 'https://www.thepaper.cn/', expect: '18' },
  { title: 'Rust 程序设计语言 简体中文版', url: 'https://kaisery.github.io/trpl-zh-cn/', expect: '10' },
  { title: '中国大学MOOC - 线性代数', url: 'https://www.icourse163.org/course/XJTU-1001', expect: '19' },
  { title: 'React – The library for web and native user interfaces', url: 'https://react.dev/', expect: '11' },
  { title: 'Hugging Face – The AI community building the future', url: 'https://huggingface.co/', expect: '12' },
  { title: 'Amazon.com: Online Shopping for Electronics, Apparel', url: 'https://www.amazon.com/', expect: '14' },
  { title: 'IMDb: Ratings, Reviews, and Where to Watch the Best Movies', url: 'https://www.imdb.com/', expect: '13' },
];

const SCHEMA = {
  type: 'object',
  properties: {
    folderId: { type: 'string' },
    newFolderName: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['folderId', 'newFolderName', 'reason'],
  additionalProperties: false,
};

function prompt(c: SpikeCase): string {
  return [
    "You are a bookmark organizer. Given a bookmark and the user's folder list,",
    'pick the best existing folder. Only if NO folder fits, suggest a new folder name.',
    'Reply with ONLY a JSON object:',
    '{"folderId": "<id, or empty string if suggesting a new folder>", "newFolderName": "<name, or empty string>", "reason": "<short reason in the same language as the bookmark title>"}',
    '',
    `Bookmark title: ${c.title}`,
    `Bookmark URL: ${c.url}`,
    '',
    'Folders (id: path):',
    SPIKE_FOLDERS.map((f) => `${f.id}: ${f.path}`).join('\n'),
  ].join('\n');
}

const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** 不触发下载的探测：API 是否存在、各语言选项下的可用性 */
export async function probe(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { hasLanguageModel: typeof LanguageModel !== 'undefined' };
  if (typeof LanguageModel === 'undefined') return out;
  const variants: Record<string, LanguageModelCreateOptions | undefined> = {
    default: undefined,
    en: { expectedInputs: [{ type: 'text', languages: ['en'] }], expectedOutputs: [{ type: 'text', languages: ['en'] }] },
    zhInput: { expectedInputs: [{ type: 'text', languages: ['zh'] }], expectedOutputs: [{ type: 'text', languages: ['en'] }] },
    zhBoth: { expectedInputs: [{ type: 'text', languages: ['zh'] }], expectedOutputs: [{ type: 'text', languages: ['zh'] }] },
  };
  for (const [name, opts] of Object.entries(variants)) {
    try {
      out[`availability.${name}`] = await LanguageModel.availability(opts);
    } catch (e) {
      out[`availability.${name}`] = `error ${errText(e)}`;
    }
  }
  return out;
}

/** 建会话并跑若干条分类；limit 用于 service worker 里只跑一两条 */
export async function runCases(
  limit: number,
  onProgress?: (text: string) => void,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  let session: LanguageModelSession;
  const t0 = performance.now();
  try {
    session = await LanguageModel.create({
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          onProgress?.(`模型下载中 ${Math.round(((e as ProgressEvent).loaded ?? 0) * 100)}%`);
        });
      },
    });
  } catch (e) {
    return { createError: errText(e) };
  }
  out.createMs = Math.round(performance.now() - t0);
  out.contextWindow = session.contextWindow ?? session.inputQuota ?? null;

  const results: unknown[] = [];
  let hit = 0;
  let parsedOk = 0;
  const cases = SPIKE_CASES.slice(0, limit);
  for (const [i, c] of cases.entries()) {
    onProgress?.(`分类 ${i + 1}/${cases.length}`);
    const t = performance.now();
    try {
      // 每条用干净的克隆会话，避免上下文累积
      const s = await session.clone();
      const raw = await s.prompt(prompt(c), { responseConstraint: SCHEMA });
      s.destroy();
      let got: { folderId?: string; newFolderName?: string; reason?: string } | null = null;
      try {
        got = JSON.parse(raw);
        parsedOk += 1;
      } catch {
        // 保留原文供排查
      }
      const ok = got?.folderId === c.expect;
      if (ok) hit += 1;
      results.push({ title: c.title, expect: c.expect, ok, ms: Math.round(performance.now() - t), got: got ?? raw.slice(0, 300) });
    } catch (e) {
      results.push({ title: c.title, expect: c.expect, ok: false, error: errText(e) });
    }
  }
  session.destroy();
  out.summary = { total: cases.length, hit, parsedOk };
  out.results = results;
  return out;
}
