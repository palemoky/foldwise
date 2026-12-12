import type { PendingSuggestion } from './background';
import { api, ApiError, getToken, setToken } from './api';
import { createEngines } from './ai/engines';
import { planEngines } from './ai/resolve';
import { ENGINE_LABELS } from './ai/types';
import { ADOPT_UNDO_KEY, adoptSuggestion, countBookmarks, undoPlan, type UndoSnapshot } from './bookmarks';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible: boolean) => $(id).classList.toggle('hidden', !visible);

function setMsg(id: string, text: string, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.className = isError ? 'msg err' : 'msg';
}

// ---- 主功能：不需要登录 ----

$('open-app').addEventListener('click', () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('app.html') });
});

$('open-options').addEventListener('click', (e) => {
  e.preventDefault();
  void chrome.runtime.openOptionsPage();
});

async function refreshStats() {
  const tree = await chrome.bookmarks.getTree();
  $('stats').textContent = `共 ${countBookmarks(tree)} 条书签`;
}

async function refreshEngineLine() {
  const { order } = await planEngines(createEngines());
  if (order.length === 0) setMsg('engine-line', '还没有可用的 AI 引擎，请先到「设置」里选一种', true);
  else setMsg('engine-line', `当前引擎：${ENGINE_LABELS[order[0]]}${order[0] === 'cloud' ? '（整理时会扣积分）' : ''}`);
}

async function renderLastSuggestion() {
  const { lastSuggestion } = (await chrome.storage.session.get('lastSuggestion')) as {
    lastSuggestion?: PendingSuggestion;
  };
  const el = $('last-suggestion');
  el.textContent = '';
  if (!lastSuggestion) return show('last-suggestion', false);

  const { bookmarkId, bookmarkTitle, suggestion, engineId, target } = lastSuggestion;
  el.append(`「${bookmarkTitle}」建议归入 ${target}（${ENGINE_LABELS[engineId]}）`);
  const btn = document.createElement('button');
  btn.textContent = '采纳';
  btn.style.marginLeft = '6px';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    // 同一条建议在系统通知上还有一个「采纳」按钮。这里处理过之后要让它失效，
    // 否则再点一次会重复新建文件夹，并覆盖这一次的撤销快照
    const retire = async () => {
      await chrome.storage.session.remove(['lastSuggestion', `pending:${bookmarkId}`]);
      chrome.notifications.clear(`suggest:${bookmarkId}`);
    };
    try {
      await retire();
      const snapshot = await adoptSuggestion(bookmarkId, suggestion);
      await renderAdoptUndo(`已把「${bookmarkTitle}」移到 ${target}`, snapshot.jobId);
    } catch (err) {
      el.textContent = `没能移动：${err instanceof Error ? err.message : String(err)}`;
    }
  });
  el.append(btn);
  show('last-suggestion', true);
}

/** 采纳之后给一次撤销机会 */
async function renderAdoptUndo(text: string, jobId: string) {
  const el = $('last-suggestion');
  el.textContent = `${text} `;
  const undo = document.createElement('a');
  undo.href = '#';
  undo.textContent = '撤销';
  undo.addEventListener('click', async (e) => {
    e.preventDefault();
    const { [ADOPT_UNDO_KEY]: snapshot } = (await chrome.storage.local.get(ADOPT_UNDO_KEY)) as {
      [key: string]: UndoSnapshot | undefined;
    };
    // 只撤销刚才这一条：期间后台可能又采纳了别的建议，快照已经换成那一条的了
    if (snapshot?.jobId !== jobId) {
      el.textContent = '这条已经不能撤销了';
      return;
    }
    await undoPlan(snapshot);
    await chrome.storage.local.remove(ADOPT_UNDO_KEY);
    el.textContent = '已撤销';
  });
  el.append(undo);
  show('last-suggestion', true);
}

// ---- 登录 ----

$('send-code').addEventListener('click', async () => {
  const email = $<HTMLInputElement>('email').value.trim();
  if (!email) return setMsg('login-msg', '请输入邮箱', true);
  const btn = $<HTMLButtonElement>('send-code');
  btn.disabled = true;
  try {
    const res = await api<{ sent: boolean; devCode?: string }>('/auth/email/code', { email });
    setMsg('login-msg', '验证码已发送，10 分钟内有效');
    if (res.devCode) $<HTMLInputElement>('code').value = res.devCode; // 本地开发免查邮箱
  } catch (err) {
    setMsg('login-msg', err instanceof ApiError ? err.message : '发送失败，请稍后再试', true);
  } finally {
    btn.disabled = false;
  }
});

$('verify').addEventListener('click', async () => {
  const email = $<HTMLInputElement>('email').value.trim();
  const code = $<HTMLInputElement>('code').value.trim();
  if (!email || !code) return setMsg('login-msg', '请输入邮箱和验证码', true);
  try {
    const { token } = await api<{ token: string }>('/auth/email/verify', { email, code });
    await setToken(token);
    await init();
  } catch (err) {
    setMsg('login-msg', err instanceof ApiError ? err.message : '登录失败', true);
  }
});

$('logout').addEventListener('click', async (e) => {
  e.preventDefault();
  await setToken(null);
  await init();
});

// ---- 账户 ----

let userRegion: 'cn' | 'intl' = 'cn';

async function refreshAccount() {
  const me = await api<{ user: { email: string | null; region: 'cn' | 'intl' }; balance: number; paid: boolean }>('/me');
  userRegion = me.user.region;
  $('credits').textContent = `${me.balance} 积分`;
  show('credits', true);
  setMsg('account', `${me.user.email ?? '已登录'}${me.paid ? '' : '（试用）'}`);
}

// ---- 充值 / 兑换 ----

interface Sku {
  id: string;
  credits: number;
  label: string;
  region: 'cn' | 'intl';
}

async function renderBilling() {
  const box = $('recharge-btns');
  box.innerHTML = '';
  try {
    const { skus, checkoutAvailable, buyCodesUrl } = await api<{
      skus: Sku[];
      checkoutAvailable: boolean;
      buyCodesUrl: string | null;
    }>('/skus');

    if (userRegion === 'cn' && buyCodesUrl) {
      const a = document.createElement('a');
      a.href = buyCodesUrl;
      a.target = '_blank';
      a.textContent = '购买兑换码 →';
      a.className = 'muted';
      box.append(a);
    }
    if (checkoutAvailable) {
      for (const sku of skus.filter((s) => s.region === userRegion)) {
        const btn = document.createElement('button');
        btn.className = 'secondary';
        btn.textContent = sku.label;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const { payUrl } = await api<{ payUrl: string }>('/pay/checkout', { skuId: sku.id });
            await chrome.tabs.create({ url: payUrl });
          } catch (err) {
            setMsg('billing-msg', err instanceof ApiError ? err.message : '创建订单失败', true);
          } finally {
            btn.disabled = false;
          }
        });
        box.append(btn);
      }
    }
  } catch {
    // /skus 拉不到不影响其他功能
  }
}

$('redeem-btn').addEventListener('click', async () => {
  const code = $<HTMLInputElement>('redeem-code').value.trim();
  if (!code) return setMsg('billing-msg', '请输入兑换码', true);
  const btn = $<HTMLButtonElement>('redeem-btn');
  btn.disabled = true;
  try {
    const res = await api<{ credits: number; balance: number }>('/redeem', { code });
    $<HTMLInputElement>('redeem-code').value = '';
    setMsg('billing-msg', `兑换成功 +${res.credits} 积分，余额 ${res.balance}`);
    await refreshAccount();
  } catch (err) {
    setMsg('billing-msg', err instanceof ApiError ? err.message : '兑换失败', true);
  } finally {
    btn.disabled = false;
  }
});

// ---- 初始化 ----

/** 账户区：只有用「账户积分」引擎才需要，登录与否不影响上面的主功能 */
async function initAccount() {
  const token = await getToken();
  show('login', !token);
  show('main', !!token);
  show('credits', false);
  if (!token) return;
  try {
    await refreshAccount();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return initAccount(); // 会话过期 → 登录态
    setMsg('account', '无法连接服务器', true);
  }
  await renderBilling();
}

// 登录、退出之后重新渲染账户区和引擎状态
async function init() {
  await initAccount();
  await refreshEngineLine();
}

// 仅 dev 构建：调试页入口
if (import.meta.env.MODE === 'development') {
  const a = document.createElement('a');
  a.href = chrome.runtime.getURL('dev.html');
  a.target = '_blank';
  a.textContent = '🛠 调试页';
  a.className = 'muted';
  a.style.cssText = 'display:block;margin-top:12px';
  document.body.append(a);
}

void refreshStats();
void renderLastSuggestion();
void init();
