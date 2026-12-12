import { probe, runCases, SPIKE_CASES } from './spike-core';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => ($('spike-status').textContent = text);

$('spike-run').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('spike-run');
  btn.disabled = true;
  const report: Record<string, unknown> = {
    userAgent: navigator.userAgent,
    time: new Date().toISOString(),
  };
  const flush = () => ($<HTMLTextAreaElement>('spike-out').value = JSON.stringify(report, null, 2));
  try {
    status('探测页面环境…');
    report.page = await probe();
    flush();

    if ((report.page as { hasLanguageModel: boolean }).hasLanguageModel) {
      report.pageRun = await runCases(SPIKE_CASES.length, status);
      flush();
    }

    status('探测 service worker…');
    report.serviceWorker = await chrome.runtime
      .sendMessage({ type: 'dev:spike' })
      .catch((e: unknown) => ({ messageError: String(e) }));
    flush();
    status('完成。点「复制结果」，把内容贴给 Claude。');
  } catch (e) {
    report.fatal = String(e);
    flush();
    status('出错了，结果里有详情。');
  } finally {
    btn.disabled = false;
  }
});

$('spike-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($<HTMLTextAreaElement>('spike-out').value);
  status('已复制');
});
