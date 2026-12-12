import { listByokModels, testByokConfig } from './ai/byok';
import { BYOK_PRESETS, findPreset, switchProvider } from './ai/presets';
import { getSettings, saveSettings } from './ai/settings';
import type { ByokConfig, ProviderDraft, Settings } from './ai/settings';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const preset = $<HTMLSelectElement>('preset');
const baseUrl = $<HTMLInputElement>('base-url');
const apiKey = $<HTMLInputElement>('api-key');
const model = $<HTMLInputElement>('model');
const msg = $('byok-msg');

/** 每个接口地址名下的 Key 和模型名：已保存的，加上这次打开页面后填了还没保存的 */
let drafts: Record<string, ProviderDraft> = {};

function say(text: string, kind: 'ok' | 'err' | '' = '') {
  msg.textContent = text;
  msg.className = `msg ${kind}`;
}

function readConfig(): ByokConfig {
  return { baseUrl: baseUrl.value.trim().replace(/\/+$/, ''), apiKey: apiKey.value.trim(), model: model.value.trim() };
}

for (const p of BYOK_PRESETS) {
  const o = document.createElement('option');
  o.value = p.baseUrl;
  o.textContent = p.name;
  preset.append(o);
}

/** 接口地址被手动改过后，下拉框跟着显示对应的服务商或「自定义」 */
function syncPreset() {
  preset.value = findPreset(baseUrl.value)?.baseUrl ?? '';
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
  drafts = { ...settings.byokSaved };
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
  const chosen = findPreset(preset.value);
  if (!chosen) return;
  const next = switchProvider(drafts, { baseUrl: baseUrl.value, apiKey: apiKey.value, model: model.value }, chosen);
  drafts = next.drafts;
  baseUrl.value = chosen.baseUrl;
  apiKey.value = next.apiKey;
  model.value = next.model;
  say('');
  // 上一家的模型列表对这一家没有意义
  $<HTMLDataListElement>('model-list').replaceChildren();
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
    const { byokSaved } = await getSettings();
    await saveSettings({
      byok: config,
      byokSaved: { ...byokSaved, [config.baseUrl]: { apiKey: config.apiKey, model: config.model } },
    });
    say('已保存，整理时用这一家', 'ok');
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
  // 清掉当前使用的配置，以及所有服务商名下保存过的 Key
  await saveSettings({ byok: undefined, byokSaved: undefined });
  drafts = {};
  baseUrl.value = apiKey.value = model.value = '';
  syncPreset();
  say('已清除所有服务商的 Key', 'ok');
});

void getSettings().then(fill);

document.getElementById('auto-classify-credits')!.addEventListener('change', (e) => {
  void saveSettings({ autoClassifyWithCredits: (e.target as HTMLInputElement).checked });
});
