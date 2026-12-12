import { listByokModels, testByokConfig } from './ai/byok';
import { getSettings, saveSettings } from './ai/settings';
import type { ByokConfig, Settings } from './ai/settings';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const preset = $<HTMLSelectElement>('preset');
const baseUrl = $<HTMLInputElement>('base-url');
const apiKey = $<HTMLInputElement>('api-key');
const model = $<HTMLInputElement>('model');
const msg = $('byok-msg');

function say(text: string, kind: 'ok' | 'err' | '' = '') {
  msg.textContent = text;
  msg.className = `msg ${kind}`;
}

function readConfig(): ByokConfig {
  return { baseUrl: baseUrl.value.trim().replace(/\/+$/, ''), apiKey: apiKey.value.trim(), model: model.value.trim() };
}

function syncPreset() {
  const known = Array.from(preset.options).some((o) => o.value && o.value === baseUrl.value.trim());
  preset.value = known ? baseUrl.value.trim() : '';
}

/**
 * 申请该域名的访问权限。必须在点击处理函数里同步调用（不能先 await 别的），
 * 否则会丢失用户手势，Chrome 会直接拒绝弹窗。
 */
function requestHost(config: ByokConfig): Promise<boolean> | null {
  let origin: string;
  try {
    origin = new URL(config.baseUrl).origin;
  } catch {
    say('接口地址不是有效的网址', 'err');
    return null;
  }
  return chrome.permissions.request({ origins: [`${origin}/*`] });
}

async function withPermission(action: (config: ByokConfig) => Promise<void>) {
  const config = readConfig();
  const pending = requestHost(config);
  if (!pending) return;
  if (!(await pending)) {
    say('没有授权访问这个地址，无法继续', 'err');
    return;
  }
  await action(config);
}

function fill(settings: Settings) {
  for (const r of Array.from(document.querySelectorAll<HTMLInputElement>('input[name="engine"]'))) {
    r.checked = r.value === settings.engine;
  }
  (document.getElementById('auto-classify-credits') as HTMLInputElement).checked = !!settings.autoClassifyWithCredits;
  if (settings.byok) {
    baseUrl.value = settings.byok.baseUrl;
    apiKey.value = settings.byok.apiKey;
    model.value = settings.byok.model;
  }
  syncPreset();
}

for (const r of Array.from(document.querySelectorAll<HTMLInputElement>('input[name="engine"]'))) {
  r.addEventListener('change', () => {
    if (r.checked) void saveSettings({ engine: r.value as Settings['engine'] });
  });
}

preset.addEventListener('change', () => {
  if (preset.value) baseUrl.value = preset.value;
});
baseUrl.addEventListener('input', syncPreset);

$('toggle-key').addEventListener('click', (e) => {
  const show = apiKey.type === 'password';
  apiKey.type = show ? 'text' : 'password';
  (e.target as HTMLButtonElement).textContent = show ? '隐藏' : '显示';
});

$('save').addEventListener('click', () =>
  withPermission(async (config) => {
    if (!config.baseUrl || !config.model) {
      say('接口地址和模型名都要填', 'err');
      return;
    }
    await saveSettings({ byok: config });
    say('已保存', 'ok');
  }),
);

$('test').addEventListener('click', () =>
  withPermission(async (config) => {
    say('测试中…');
    const result = await testByokConfig(config);
    if (result.ok) say('连接成功', 'ok');
    else say(result.error, 'err');
  }),
);

$('list-models').addEventListener('click', () =>
  withPermission(async (config) => {
    say('获取中…');
    const ids = await listByokModels(config);
    const list = $<HTMLDataListElement>('model-list');
    list.replaceChildren(
      ...ids.map((id) => {
        const o = document.createElement('option');
        o.value = id;
        return o;
      }),
    );
    if (ids.length) say(`获取到 ${ids.length} 个模型，可在模型名里选择`, 'ok');
    else say('没有获取到模型列表，请手动填写模型名', 'err');
  }),
);

$('clear').addEventListener('click', async () => {
  await saveSettings({ byok: undefined });
  baseUrl.value = apiKey.value = model.value = '';
  syncPreset();
  say('已清除', 'ok');
});

void getSettings().then(fill);

document.getElementById('auto-classify-credits')!.addEventListener('change', (e) => {
  void saveSettings({ autoClassifyWithCredits: (e.target as HTMLInputElement).checked });
});
