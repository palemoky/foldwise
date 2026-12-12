import { describe, expect, it } from 'vitest';
import { BYOK_PRESETS, findPreset, switchProvider } from '../src/ai/presets';

describe('BYOK 预设', () => {
  it('地址都是有效网址、不带结尾斜杠、互不重复，且不是 Anthropic 格式', () => {
    const urls = BYOK_PRESETS.map((p) => p.baseUrl);
    expect(new Set(urls).size).toBe(urls.length);
    for (const url of urls) {
      expect(() => new URL(url)).not.toThrow();
      expect(url.endsWith('/')).toBe(false);
      expect(url).not.toContain('/anthropic');
      expect(url).not.toContain('/chat/completions');
    }
  });

  it('findPreset 忽略空白和结尾斜杠', () => {
    expect(findPreset(' https://api.deepseek.com/ ')?.name).toBe('DeepSeek');
    expect(findPreset('https://example.com/v1')).toBeUndefined();
    expect(findPreset('')).toBeUndefined();
  });

  it('切换服务商时 Key 跟着服务商走，不带给下一家', () => {
    const deepseek = findPreset('https://api.deepseek.com')!;
    const openai = findPreset('https://api.openai.com/v1')!;
    // DeepSeek → OpenAI：OpenAI 没填过，Key 为空
    const a = switchProvider({}, { baseUrl: 'https://api.deepseek.com/', apiKey: 'sk-deepseek', model: 'deepseek-flash' }, openai);
    expect(a.apiKey).toBe('');
    expect(a.model).toBe('');
    // 填了 OpenAI 的再切回 DeepSeek：各自的 Key 和模型名都还在
    const b = switchProvider(a.drafts, { baseUrl: openai.baseUrl, apiKey: 'sk-openai', model: 'gpt-x' }, deepseek);
    expect(b.apiKey).toBe('sk-deepseek');
    expect(b.model).toBe('deepseek-flash');
    expect(b.drafts[openai.baseUrl]).toEqual({ apiKey: 'sk-openai', model: 'gpt-x' });
  });

  it('没填过的服务商用预设的默认模型；接口地址为空时不记录', () => {
    const deepseek = findPreset('https://api.deepseek.com')!;
    const r = switchProvider({}, { baseUrl: '', apiKey: 'x', model: 'y' }, deepseek);
    expect(r).toEqual({ drafts: {}, apiKey: '', model: 'deepseek-flash' });
  });
});
