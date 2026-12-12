import {
  runClassify,
  runOrganize,
  type ChatFn,
  type ClassifyInput,
  type ModelProvider,
  type OrganizeInput,
  type OrganizeOptions,
  type OrganizePlan,
  type Suggestion,
} from '@sb/shared';

export type { ClassifyInput, ModelProvider, OrganizeInput };

// prompt 构造、分批合并、幻觉 id 过滤都在 shared/，这里的引擎只负责「把 prompt 发出去」

abstract class BaseProvider implements ModelProvider {
  protected abstract chat(prompt: string, maxTokens: number): Promise<string>;

  private chatFn: ChatFn = (prompt, options) => this.chat(prompt, options.maxTokens);

  classify(input: ClassifyInput): Promise<Suggestion> {
    return runClassify(this.chatFn, input);
  }

  organize(input: OrganizeInput, options?: OrganizeOptions): Promise<OrganizePlan> {
    return runOrganize(this.chatFn, input, options);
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
