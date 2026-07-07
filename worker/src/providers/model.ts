import type { BookmarkMeta, FolderNode, OrganizePlan, Suggestion } from '../types';

export interface ClassifyInput {
  title: string;
  url: string;
  folderTree: FolderNode[];
}

export interface OrganizeInput {
  bookmarks: BookmarkMeta[];
  folderTree: FolderNode[];
}

export interface ModelProvider {
  classify(input: ClassifyInput): Promise<Suggestion>;
  organize(input: OrganizeInput): Promise<OrganizePlan>;
}

const ORGANIZE_BATCH_SIZE = 50;

// ---- prompt 构造 ----

/** 把文件夹树拍平成 "id: 路径" 列表，便于模型引用且省 token */
function flattenFolders(tree: FolderNode[], prefix = ''): { id: string; path: string }[] {
  return tree.flatMap((node) => {
    const path = prefix ? `${prefix}/${node.title}` : node.title;
    return [{ id: node.id, path }, ...flattenFolders(node.children ?? [], path)];
  });
}

function folderList(tree: FolderNode[]): string {
  return flattenFolders(tree)
    .map((f) => `${f.id}: ${f.path}`)
    .join('\n');
}

function classifyPrompt(input: ClassifyInput): string {
  return [
    "You are a bookmark organizer. Given a bookmark and the user's folder list,",
    'pick the best existing folder. Only if NO folder fits, suggest a new folder name.',
    'Reply with ONLY a JSON object:',
    '{"folderId": "<id, or empty string if suggesting a new folder>", "newFolderName": "<name, or empty string>", "reason": "<short reason in the same language as the bookmark title>"}',
    '',
    `Bookmark title: ${input.title}`,
    `Bookmark URL: ${input.url}`,
    '',
    'Folders (id: path):',
    folderList(input.folderTree),
  ].join('\n');
}

function organizePrompt(bookmarks: BookmarkMeta[], folderTree: FolderNode[]): string {
  const items = bookmarks.map((b) => `${b.id} | ${b.title} | ${safeHost(b.url)}`).join('\n');
  return [
    "You are a bookmark organizer. Reorganize the user's bookmarks into their folders.",
    'Rules:',
    '- Only include bookmarks that clearly belong in a different folder; leave ambiguous ones alone.',
    '- Prefer existing folders. Create at most 5 new folders, only for clear clusters of 3+ bookmarks.',
    '- New folder titles must be in the dominant language of the bookmarks.',
    'Reply with ONLY a JSON object:',
    '{"createFolders": [{"tempId": "t1", "title": "...", "parentId": "<existing folder id>"}],',
    ' "moves": [{"bookmarkId": "...", "toFolderId": "<existing folder id or tempId>"}]}',
    '',
    'Folders (id: path):',
    folderList(folderTree),
    '',
    'Bookmarks (id | title | host):',
    items,
  ].join('\n');
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function extractJson<T>(text: string): T | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as T;
  } catch {
    return null;
  }
}

// ---- 共享实现：classify / organize 只依赖一个 chat() ----

abstract class BaseProvider implements ModelProvider {
  protected abstract chat(prompt: string, maxTokens: number): Promise<string>;

  async classify(input: ClassifyInput): Promise<Suggestion> {
    const text = await this.chat(classifyPrompt(input), 512);
    const parsed = extractJson<Suggestion>(text);
    if (!parsed) throw new Error(`unparseable classify response: ${text.slice(0, 300)}`);
    return {
      folderId: parsed.folderId || undefined,
      newFolderName: parsed.newFolderName || undefined,
      reason: parsed.reason,
    };
  }

  async organize(input: OrganizeInput): Promise<OrganizePlan> {
    const knownFolders = new Set(flattenFolders(input.folderTree).map((f) => f.id));
    const plan: OrganizePlan = { createFolders: [], moves: [] };

    for (let i = 0; i * ORGANIZE_BATCH_SIZE < input.bookmarks.length; i++) {
      const batch = input.bookmarks.slice(i * ORGANIZE_BATCH_SIZE, (i + 1) * ORGANIZE_BATCH_SIZE);
      const text = await this.chat(organizePrompt(batch, input.folderTree), 3000);
      const parsed = extractJson<OrganizePlan>(text);
      if (!parsed) throw new Error(`unparseable organize response (batch ${i}): ${text.slice(0, 300)}`);

      // tempId 加批次前缀防跨批冲突；过滤模型幻觉出来的 id
      const batchIds = new Set(batch.map((b) => b.id));
      const tempIdMap = new Map<string, string>();
      for (const f of parsed.createFolders ?? []) {
        if (!knownFolders.has(f.parentId)) continue;
        const scoped = `b${i}_${f.tempId}`;
        tempIdMap.set(f.tempId, scoped);
        plan.createFolders.push({ tempId: scoped, title: f.title, parentId: f.parentId });
      }
      for (const m of parsed.moves ?? []) {
        if (!batchIds.has(m.bookmarkId)) continue;
        const target = tempIdMap.get(m.toFolderId) ?? m.toFolderId;
        if (!tempIdMap.has(m.toFolderId) && !knownFolders.has(m.toFolderId)) continue;
        plan.moves.push({ bookmarkId: m.bookmarkId, toFolderId: target });
      }
    }
    return plan;
  }
}

// ---- 试用层：Workers AI ----

export class WorkersAiProvider extends BaseProvider {
  constructor(private ai: Ai) {
    super();
  }

  protected async chat(prompt: string, maxTokens: number): Promise<string> {
    // 选型考虑：多语言（中文标题多）、快、便宜、非推理模型（分类任务不值得为思维链付 token）。
    // 实测记录（2026-07）：glm-4.7-flash 常 60s+ 超时；gemma-4-26b 是推理模型，token 全被思维链吃掉
    const result = (await this.ai.run('@cf/meta/llama-3.1-8b-instruct-fp8', {
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxTokens,
    })) as { response?: string; choices?: { message?: { content?: string } }[] };
    // 兼容两种返回结构：经典 { response } 与 OpenAI 风格 { choices }
    return result.response ?? result.choices?.[0]?.message?.content ?? '';
  }
}

// ---- 付费层：AI Gateway（OpenAI 兼容端点，BYOK 存在 CF 控制台）----

export class GatewayProvider extends BaseProvider {
  /**
   * @param baseUrl  形如 https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/compat
   * @param models   按优先级排列，如 ["deepseek/deepseek-chat", "google-ai-studio/gemini-2.5-flash"]，前一个失败自动降级
   */
  constructor(
    private baseUrl: string,
    private token: string,
    private models: string[],
  ) {
    super();
  }

  protected async chat(prompt: string, maxTokens: number): Promise<string> {
    let lastError: unknown;
    for (const model of this.models) {
      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'cf-aig-authorization': `Bearer ${this.token}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: maxTokens,
          }),
        });
        if (!res.ok) throw new Error(`gateway ${model}: ${res.status} ${(await res.text()).slice(0, 200)}`);
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        const text = data.choices?.[0]?.message?.content;
        if (!text) throw new Error(`gateway ${model}: empty response`);
        return text;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('all gateway models failed');
  }
}

/** 付费且配置了 Gateway → 商业模型；否则 Workers AI 免费层 */
export function getModelProvider(env: Env, paid: boolean): ModelProvider {
  if (paid && env.AI_GATEWAY_URL && env.AI_GATEWAY_TOKEN && env.GATEWAY_MODELS) {
    return new GatewayProvider(env.AI_GATEWAY_URL, env.AI_GATEWAY_TOKEN, env.GATEWAY_MODELS.split(','));
  }
  return new WorkersAiProvider(env.AI);
}
