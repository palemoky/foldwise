import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createByokEngine, listByokModels, resetByokQuirks, testByokConfig } from '../src/ai/byok';
import { EngineError } from '../src/ai/errors';
import type { ByokConfig } from '../src/ai/settings';

const KEY = 'sk-secret-123';
const config: ByokConfig = { baseUrl: 'https://api.example.com/v1', apiKey: KEY, model: 'm1' };

let store: Record<string, unknown>;
let granted: boolean;
const fetchMock = vi.fn();

function reply(body: unknown, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}
const okBody = (content: string) => ({ choices: [{ message: { content } }] });

beforeEach(() => {
  store = { settings: { engine: 'auto', byok: config } };
  granted = true;
  resetByokQuirks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
        set: async (o: Record<string, unknown>) => void Object.assign(store, o),
      },
    },
    permissions: { contains: async () => granted },
  });
});
afterEach(() => vi.unstubAllGlobals());

const input = { title: 't', url: 'https://a.com', folderTree: [{ id: 'bar', title: 'Bar', children: [{ id: '1', title: 'Work' }] }] };

describe('chat 请求', () => {
  it('URL、header、body 正确，尾斜杠容错', async () => {
    store.settings = { engine: 'auto', byok: { ...config, baseUrl: 'https://api.example.com/v1//' } };
    fetchMock.mockResolvedValue(reply(okBody('{"folderId":"1"}')));
    await createByokEngine().classify(input);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ model: 'm1', temperature: 0, response_format: { type: 'json_object' }, thinking: { type: 'disabled' } });
    expect(body.messages[0].role).toBe('user');
  });

  it('key 为空时不带 Authorization', async () => {
    store.settings = { engine: 'auto', byok: { baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'q' } };
    fetchMock.mockResolvedValue(reply(okBody('{"folderId":"1"}')));
    await createByokEngine().classify(input);
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it('400 后先去掉 thinking 重试，并记住', async () => {
    fetchMock.mockResolvedValueOnce(reply('bad', 400)).mockImplementation(async () => reply(okBody('{"folderId":"1"}')));
    const s = await createByokEngine().classify(input);
    expect(s.folderId).toBe('1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.thinking).toBeUndefined();
    expect(second.response_format).toEqual({ type: 'json_object' });
    // 下一次调用不再带 thinking，也就不会再撞 400
    await createByokEngine().classify(input);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).thinking).toBeUndefined();
  });

  const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);
  /** 模拟一个不认识某些参数的服务 */
  const rejects = (params: string[], text: string) =>
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) =>
      params.some((p) => p in JSON.parse(init.body)) ? reply(text, 400) : reply(okBody('{"folderId":"1"}')),
    );

  it('只不支持 response_format：不误记成不认识 thinking', async () => {
    rejects(['response_format'], 'bad');
    await createByokEngine().classify(input);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await createByokEngine().classify(input);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(bodyOf(3).thinking).toEqual({ type: 'disabled' });
    expect(bodyOf(3).response_format).toBeUndefined();
  });

  it('报错点名了参数时先去掉它', async () => {
    rejects(['response_format'], "unsupported parameter: 'response_format'");
    await createByokEngine().classify(input);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodyOf(1).thinking).toEqual({ type: 'disabled' });
  });

  it('两个参数都不支持：最后一起去掉，并记住', async () => {
    rejects(['thinking', 'response_format'], 'bad');
    await createByokEngine().classify(input);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await createByokEngine().classify(input);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(bodyOf(4).thinking).toBeUndefined();
    expect(bodyOf(4).response_format).toBeUndefined();
  });

  it('一直 400 时报错，不记住任何参数', async () => {
    fetchMock.mockImplementation(async () => reply('bad', 400));
    await expect(createByokEngine().classify(input)).rejects.toThrow('请求失败（400）：bad');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await expect(createByokEngine().classify(input)).rejects.toBeInstanceOf(EngineError);
    expect(bodyOf(4).thinking).toEqual({ type: 'disabled' });
  });

  it('空 content 抛错', async () => {
    fetchMock.mockResolvedValue(reply(okBody('')));
    await expect(createByokEngine().classify(input)).rejects.toBeInstanceOf(EngineError);
  });

  it('关了思考仍然只有思考内容时，提示换模型，不重试', async () => {
    const blank = { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '想了很久' } }] };
    fetchMock.mockImplementation(async () => reply(blank));
    await expect(createByokEngine().classify(input)).rejects.toThrow('思考');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('全空白的 content 重试一次', async () => {
    fetchMock.mockResolvedValueOnce(reply(okBody('   '))).mockResolvedValueOnce(reply(okBody('{"folderId":"1"}')));
    expect((await createByokEngine().classify(input)).folderId).toBe('1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('传递 signal', async () => {
    fetchMock.mockResolvedValue(reply(okBody('{"folderId":"1"}')));
    const ac = new AbortController();
    await createByokEngine().organize(
      { bookmarks: [{ id: 'b1', title: 't', url: 'https://a.test/' }], folderTree: input.folderTree },
      { signal: ac.signal },
    );
    expect(fetchMock.mock.calls[0][1].signal).toBe(ac.signal);
  });
});

describe('错误文案', () => {
  const cases: [number, string][] = [
    [401, 'API Key 无效或没有权限'],
    [403, 'API Key 无效或没有权限'],
    [402, '账户余额不足，请到服务商那里充值'],
    [404, '接口地址或模型名不对'],
    [429, '请求太频繁或额度用完'],
  ];
  for (const [status, text] of cases) {
    it(`${status}`, async () => {
      fetchMock.mockResolvedValue(reply('x', status));
      const err = await createByokEngine().classify(input).catch((e) => e);
      expect(err).toBeInstanceOf(EngineError);
      expect(err.message).toBe(text);
      expect(err.status).toBe(status);
      expect(err.message).not.toContain(KEY);
    });
  }

  it('其他状态带状态码和响应体前 200 字', async () => {
    fetchMock.mockResolvedValue(reply('e'.repeat(500), 500));
    const err = await createByokEngine().classify(input).catch((e) => e);
    expect(err.message).toContain('500');
    expect(err.message.length).toBeLessThan(260);
  });

  it('响应体回显 key 时被抹掉', async () => {
    fetchMock.mockResolvedValue(reply(`Incorrect API key: ${KEY}`, 500));
    const err = await createByokEngine().classify(input).catch((e) => e);
    expect(err.message).not.toContain(KEY);
    expect(err.message).toContain('***');
  });

  it('网络错误', async () => {
    fetchMock.mockRejectedValue(new TypeError(`failed ${KEY}`));
    const err = await createByokEngine().classify(input).catch((e) => e);
    expect(err.message).toBe('连不上 api.example.com');
    expect(err.message).not.toContain(KEY);
  });
});

describe('availability', () => {
  it('没配置', async () => {
    store.settings = { engine: 'auto' };
    expect(await createByokEngine().availability()).toEqual({ state: 'needs-setup', reason: '还没有填 API Key' });
  });
  it('没授权域名', async () => {
    granted = false;
    expect((await createByokEngine().availability()).state).toBe('needs-setup');
  });
  it('ready', async () => {
    expect(await createByokEngine().availability()).toEqual({ state: 'ready' });
  });
  it('localhost 允许空 key', async () => {
    store.settings = { engine: 'auto', byok: { baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'q' } };
    expect(await createByokEngine().availability()).toEqual({ state: 'ready' });
  });
});

describe('listByokModels / testByokConfig', () => {
  it('成功时排序', async () => {
    fetchMock.mockResolvedValue(reply({ data: [{ id: 'b' }, { id: 'a' }] }));
    expect(await listByokModels({ baseUrl: 'https://api.example.com/v1/', apiKey: KEY })).toEqual(['a', 'b']);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/models');
  });
  it('失败返回空数组', async () => {
    fetchMock.mockResolvedValue(reply('no', 500));
    expect(await listByokModels(config)).toEqual([]);
    fetchMock.mockRejectedValue(new Error('net'));
    expect(await listByokModels(config)).toEqual([]);
  });
  it('testByokConfig', async () => {
    fetchMock.mockResolvedValue(reply(okBody('{"ok":true}')));
    expect(await testByokConfig(config)).toEqual({ ok: true });
    fetchMock.mockResolvedValue(reply('x', 401));
    expect(await testByokConfig(config)).toEqual({ ok: false, error: 'API Key 无效或没有权限' });
  });
});
