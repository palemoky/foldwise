import { describe, expect, it } from 'vitest';
import { BYOK_PRESETS, findPreset, retargetBaseUrl, switchProvider } from '../src/ai/presets';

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

  it('需要 Key 的服务商都有 https 的申请页面', () => {
    for (const p of BYOK_PRESETS) {
      if (p.baseUrl.startsWith('http://localhost')) expect(p.keyUrl).toBeUndefined();
      else expect(new URL(p.keyUrl!).protocol, p.name).toBe('https:');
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

  describe('手动改接口地址', () => {
    const form = (baseUrl: string, apiKey = 'sk-openai', model = 'gpt-x') => ({ baseUrl, apiKey, model });

    it('换了 origin：Key 不跟过去，记回原地址名下', () => {
      const r = retargetBaseUrl({}, 'https://api.openai.com/v1', form('https://openrouter.ai/api/v1'));
      expect(r.apiKey).toBe('');
      expect(r.keyDropped).toBe(true);
      expect(r.model).toBe('gpt-x');
      expect(r.drafts['https://api.openai.com/v1']).toEqual({ apiKey: 'sk-openai', model: 'gpt-x' });
    });

    it('改成不是网址的内容同样清掉 Key', () => {
      const r = retargetBaseUrl({}, 'https://api.openai.com/v1', form('evil'));
      expect(r.apiKey).toBe('');
      expect(r.keyDropped).toBe(true);
    });

    it('新地址存过 Key：取出它自己的（同 origin 不同路径也算）', () => {
      const drafts = { 'https://openrouter.ai/api/v1': { apiKey: 'sk-or', model: 'm-or' } };
      const exact = retargetBaseUrl(drafts, 'https://api.openai.com/v1', form('https://openrouter.ai/api/v1/'));
      expect(exact).toMatchObject({ apiKey: 'sk-or', model: 'm-or', keyDropped: false });
      const sameOrigin = retargetBaseUrl(drafts, 'https://api.openai.com/v1', form('https://openrouter.ai/api/v2'));
      expect(sameOrigin.apiKey).toBe('sk-or');
    });

    it('同一个 origin 下改路径、或 Key 先填还没有地址：保留 Key', () => {
      const path = retargetBaseUrl({}, 'https://api.openai.com/v1', form('https://api.openai.com/v2'));
      expect(path).toEqual({ drafts: {}, apiKey: 'sk-openai', model: 'gpt-x', keyDropped: false });
      const keyFirst = retargetBaseUrl({}, '', form('https://api.openai.com/v1'));
      expect(keyFirst.apiKey).toBe('sk-openai');
    });

    it('改走再改回来，Key 还在', () => {
      const away = retargetBaseUrl({}, 'https://api.openai.com/v1', form('https://example.com/v1'));
      const back = retargetBaseUrl(away.drafts, 'https://example.com/v1', form('https://api.openai.com/v1', away.apiKey, away.model));
      expect(back.apiKey).toBe('sk-openai');
      expect(back.keyDropped).toBe(false);
    });

    it('http 和 https、不同端口算不同的地址', () => {
      expect(retargetBaseUrl({}, 'https://api.openai.com/v1', form('http://api.openai.com/v1')).apiKey).toBe('');
      expect(retargetBaseUrl({}, 'http://localhost:11434/v1', form('http://localhost:8080/v1')).apiKey).toBe('');
    });
  });
});
