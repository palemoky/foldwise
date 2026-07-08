import { api, ApiError, getToken, setToken } from './api';
import {
  adoptSuggestion,
  applyPlan,
  collectAll,
  countBookmarks,
  undoPlan,
  type OrganizePlan,
  type Suggestion,
  type UndoSnapshot,
} from './bookmarks';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible: boolean) => $(id).classList.toggle('hidden', !visible);

function setMsg(id: string, text: string, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.className = isError ? 'msg err' : 'msg';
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

// ---- 账户与统计 ----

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

async function refreshStats() {
  const tree = await chrome.bookmarks.getTree();
  $('stats').textContent = `共 ${countBookmarks(tree)} 条书签`;
}

async function renderLastSuggestion() {
  const { lastSuggestion } = (await chrome.storage.session.get('lastSuggestion')) as {
    lastSuggestion?: { bookmarkId: string; bookmarkTitle: string; suggestion: Suggestion };
  };
  if (!lastSuggestion) return;
  const { bookmarkId, bookmarkTitle, suggestion } = lastSuggestion;
  const target = suggestion.newFolderName ? `新文件夹「${suggestion.newFolderName}」` : '建议的文件夹';
  const el = $('last-suggestion');
  el.innerHTML = '';
  el.append(`「${bookmarkTitle}」建议归入 ${target} `);
  const btn = document.createElement('button');
  btn.textContent = '采纳';
  btn.style.marginLeft = '6px';
  btn.addEventListener('click', async () => {
    await adoptSuggestion(bookmarkId, suggestion);
    await chrome.storage.session.remove('lastSuggestion');
    show('last-suggestion', false);
  });
  el.append(btn);
  show('last-suggestion', true);
}

// ---- 一键整理 ----

let currentPlan: { jobId: string; plan: OrganizePlan } | null = null;
let folderPathCache = new Map<string, string>();

$('organize-btn').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('organize-btn');
  btn.disabled = true;
  setMsg('organize-msg', 'AI 正在生成整理方案，书签多时需要一两分钟…');
  try {
    const { bookmarks, folderTree, folderPaths } = await collectAll();
    folderPathCache = folderPaths;
    if (bookmarks.length === 0) return setMsg('organize-msg', '没有可整理的书签', true);

    const res = await api<{ jobId: string; plan: OrganizePlan; cost: number; balance: number }>(
      '/organize/preview',
      { bookmarks, folderTree },
    );
    currentPlan = { jobId: res.jobId, plan: res.plan };
    renderPlan(res.plan, bookmarks);
    setMsg('organize-msg', `已扣 ${res.cost} 积分，余额 ${res.balance}`);
    await refreshAccount();
  } catch (err) {
    if (err instanceof ApiError && err.status === 402) setMsg('organize-msg', '积分不足，请先充值', true);
    else setMsg('organize-msg', err instanceof ApiError ? err.message : '生成失败，请稍后再试', true);
  } finally {
    btn.disabled = false;
  }
});

function renderPlan(plan: OrganizePlan, bookmarks: { id: string; title: string; parentId?: string }[]) {
  const titleById = new Map(bookmarks.map((b) => [b.id, b.title]));
  const tempTitles = new Map(plan.createFolders.map((f) => [f.tempId, `${f.title}（新建）`]));
  const list = $('plan-list');
  list.innerHTML = '';

  if (plan.moves.length === 0) {
    $('plan-summary').textContent = 'AI 认为你的收藏夹已经很整齐，没有需要移动的书签 🎉';
    show('preview', true);
    show('organize', false);
    $<HTMLButtonElement>('apply-btn').disabled = true;
    return;
  }

  $('plan-summary').textContent =
    `${plan.moves.length} 条书签待移动` + (plan.createFolders.length ? `，新建 ${plan.createFolders.length} 个文件夹` : '');
  for (const m of plan.moves) {
    const div = document.createElement('div');
    div.className = 'move';
    const from = bookmarks.find((b) => b.id === m.bookmarkId)?.parentId;
    const target = tempTitles.get(m.toFolderId) ?? folderPathCache.get(m.toFolderId) ?? m.toFolderId;
    div.innerHTML = `${escapeHtml(titleById.get(m.bookmarkId) ?? m.bookmarkId)}<br>　${escapeHtml(
      folderPathCache.get(from ?? '') ?? '未知',
    )} → <b>${escapeHtml(target)}</b>`;
    list.append(div);
  }
  $<HTMLButtonElement>('apply-btn').disabled = false;
  show('preview', true);
  show('organize', false);
}

$('apply-btn').addEventListener('click', async () => {
  if (!currentPlan) return;
  const btn = $<HTMLButtonElement>('apply-btn');
  btn.disabled = true;
  try {
    const snapshot = await applyPlan(currentPlan.jobId, currentPlan.plan);
    await chrome.storage.local.set({ undoSnapshot: snapshot });
    await api('/organize/apply', { jobId: currentPlan.jobId });
    currentPlan = null;
    show('preview', false);
    show('organize', true);
    show('undo-btn', true);
    setMsg('organize-msg', '整理完成 ✅ 不满意可撤销');
    await refreshStats();
  } catch (err) {
    setMsg('organize-msg', `应用失败：${err instanceof Error ? err.message : String(err)}`, true);
    btn.disabled = false;
  }
});

$('cancel-btn').addEventListener('click', () => {
  currentPlan = null;
  show('preview', false);
  show('organize', true);
  setMsg('organize-msg', '已放弃该方案（积分不退还，方案基于本次生成）');
});

$('undo-btn').addEventListener('click', async () => {
  const { undoSnapshot } = (await chrome.storage.local.get('undoSnapshot')) as { undoSnapshot?: UndoSnapshot };
  if (!undoSnapshot) return;
  const btn = $<HTMLButtonElement>('undo-btn');
  btn.disabled = true;
  try {
    await undoPlan(undoSnapshot);
    await api('/organize/revert', { jobId: undoSnapshot.jobId }).catch(() => {});
    await chrome.storage.local.remove('undoSnapshot');
    show('undo-btn', false);
    setMsg('organize-msg', '已恢复到整理前的状态');
  } finally {
    btn.disabled = false;
  }
});

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

// ---- 初始化 ----

async function init() {
  const token = await getToken();
  show('login', !token);
  show('main', !!token);
  show('credits', false);
  if (!token) return;

  await refreshStats();
  try {
    await refreshAccount();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return init(); // 会话过期 → 登录态
    setMsg('account', '无法连接服务器', true);
  }
  await renderLastSuggestion();
  await renderBilling();
  const { undoSnapshot } = await chrome.storage.local.get('undoSnapshot');
  show('undo-btn', !!undoSnapshot);
}

void init();
