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

/**
 * 模型抽象层。两个实现：
 * - WorkersAiProvider：试用用户，走 Workers AI 免费额度（10K neurons/天）
 * - GatewayProvider（M1）：付费用户，走 AI Gateway 的 OpenAI 兼容端点，
 *   切换供应商 = 换 model 字符串（如 "deepseek/deepseek-chat"），BYOK + fallback 在 Gateway 配置
 */
export interface ModelProvider {
  classify(input: ClassifyInput): Promise<Suggestion>;
  organize(input: OrganizeInput): Promise<OrganizePlan>;
}

/** 把文件夹树拍平成 "id: 路径" 列表，便于模型引用且省 token */
function flattenFolders(tree: FolderNode[], prefix = ''): string[] {
  return tree.flatMap((node) => {
    const path = prefix ? `${prefix}/${node.title}` : node.title;
    return [`${node.id}: ${path}`, ...flattenFolders(node.children ?? [], path)];
  });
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

export class WorkersAiProvider implements ModelProvider {
  constructor(private ai: Ai) {}

  async classify(input: ClassifyInput): Promise<Suggestion> {
    const folders = flattenFolders(input.folderTree).join('\n');
    const prompt = [
      'You are a bookmark organizer. Given a bookmark and the user\'s folder list,',
      'pick the best existing folder, or suggest a new folder name if none fits.',
      'Reply with ONLY a JSON object: {"folderId": "<id or empty>", "newFolderName": "<name or empty>", "reason": "<short reason in the same language as the bookmark title>"}',
      '',
      `Bookmark title: ${input.title}`,
      `Bookmark URL: ${input.url}`,
      '',
      'Folders (id: path):',
      folders,
    ].join('\n');

    // 选型考虑：多语言（中文标题多）、快、便宜、非推理模型（分类任务不值得为思维链付 token）。
    // 实测记录（2026-07）：glm-4.7-flash 常 60s+ 超时；gemma-4-26b 是推理模型，token 全被思维链吃掉
    const result = (await this.ai.run('@cf/meta/llama-3.1-8b-instruct-fp8', {
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 512,
    })) as { response?: string; choices?: { message?: { content?: string } }[] };

    // 兼容两种返回结构：经典 { response } 与 OpenAI 风格 { choices }
    const text = result.response ?? result.choices?.[0]?.message?.content ?? '';
    const parsed = extractJson<Suggestion>(text);
    if (!parsed) throw new Error(`model returned unparseable suggestion: ${JSON.stringify(result).slice(0, 500)}`);
    return {
      folderId: parsed.folderId || undefined,
      newFolderName: parsed.newFolderName || undefined,
      reason: parsed.reason,
    };
  }

  async organize(_input: OrganizeInput): Promise<OrganizePlan> {
    // M1：分批喂给模型生成整理方案
    throw new Error('not implemented until M1');
  }
}

/** M1：AI Gateway 实现（付费用户）。构造参数：gateway compat 端点 + cf-aig-authorization token + model 串 */
export class GatewayProvider implements ModelProvider {
  async classify(_input: ClassifyInput): Promise<Suggestion> {
    throw new Error('not implemented until M1');
  }
  async organize(_input: OrganizeInput): Promise<OrganizePlan> {
    throw new Error('not implemented until M1');
  }
}
