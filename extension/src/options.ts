import { listByokModels, testByokConfig } from './ai/byok';
import { BYOK_PRESETS, findPreset, retargetBaseUrl, switchProvider } from './ai/presets';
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
/** 表单里这把 Key 所属的接口地址。接口地址换了 origin 时 Key 不能跟过去，见 retarget */
let keyOwner = '';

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
  renderGuide();
}

/** 申请 Key 的步骤，跟着所选服务商变 */
function renderGuide() {
  const chosen = findPreset(baseUrl.value);
  const steps: (string | Node)[][] = [];
  let intro: string;
  if (!chosen) {
    intro = baseUrl.value.trim()
      ? '自定义地址：填服务商提供的 OpenAI 兼容接口地址、Key 和模型名。'
      : '还没有 API Key？API Key 是 AI 服务商发给你的一串密码，插件用它调用模型。先在上面选一家服务商，这里会显示申请步骤。不知道选哪家可以用 DeepSeek，我们测试过它的整理效果。';
  } else if (chosen.keyUrl) {
    intro = `怎么拿到 ${chosen.name} 的 Key：`;
    const link = document.createElement('a');
    link.href = chosen.keyUrl;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = `${chosen.name} 的 API Key 页面`;
    steps.push(
      ['打开 ', link, '，注册或登录。'],
      ['新建一个 API Key 并马上复制：多数服务商只完整显示这一次。'],
      ['粘贴到下面的「API Key」。', chosen.defaultModel ? '模型名已经填好。' : '再点「获取模型列表」选一个模型。'],
      ['点「测试连接」，浏览器询问是否允许访问该网站时选允许。显示连接成功后点「保存」。如果提示余额不足，要先到服务商那里充值。'],
    );
  } else {
    intro = chosen.name;
  }
  $('guide-intro').textContent = intro;
  $('guide-note').textContent = chosen?.keyNote ?? '';
  $('guide-steps').replaceChildren(
    ...steps.map((parts) => {
      const li = document.createElement('li');
      li.append(...parts);
      return li;
    }),
  );
}

/**
 * 接口地址被手动改到另一家时换掉表单里的 Key，避免把上一家的 Key 发给新地址。
 * 返回 false 表示刚清掉了一把 Key，调用方应停下来让用户看到。
 */
function retarget(): boolean {
  const next = retargetBaseUrl(drafts, keyOwner, { baseUrl: baseUrl.value, apiKey: apiKey.value, model: model.value });
  drafts = next.drafts;
  apiKey.value = next.apiKey;
  model.value = next.model;
  keyOwner = baseUrl.value;
  if (!next.keyDropped) return true;
  $<HTMLDataListElement>('model-list').replaceChildren();
  say('接口地址换成了另一家，原来的 Key 不会发给它。请填这一家的 Key', 'err');
  return false;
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
  // 正常情况下输入框的 change 事件已经处理过；这里再查一次，保证发出去的 Key 一定属于这个地址
  if (!retarget()) return;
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
  drafts = { ...settings.byokSaved };
  if (settings.byok) {
    baseUrl.value = settings.byok.baseUrl;
    apiKey.value = settings.byok.apiKey;
    model.value = settings.byok.model;
  }
  keyOwner = baseUrl.value;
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
  keyOwner = chosen.baseUrl;
  renderGuide();
  say('');
  // 上一家的模型列表对这一家没有意义
  $<HTMLDataListElement>('model-list').replaceChildren();
});
baseUrl.addEventListener('input', syncPreset);
// 用 change 而不是 input：逐字输入时中间状态的地址不算换服务商。点按钮前输入框先失焦，change 先于 click
baseUrl.addEventListener('change', retarget);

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
  keyOwner = '';
  syncPreset();
  say('已清除所有服务商的 Key', 'ok');
});

void getSettings().then(fill);
