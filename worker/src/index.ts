import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { WorkersAiProvider } from './providers/model';
import type { FolderNode } from './types';

const app = new Hono<{ Bindings: Env }>();

// TODO(M1): 收紧为插件的 chrome-extension:// origin
app.use('*', cors());

app.get('/health', (c) => c.json({ ok: true, environment: c.env.ENVIRONMENT }));

// TODO(M1): 认证 + 免费额度/积分扣减中间件。在此之前生产环境一律拒绝，防止裸奔的 AI 端点被刷
app.use('/classify', async (c, next) => {
  if (c.env.ENVIRONMENT !== 'development') {
    return c.json({ error: 'auth not implemented yet' }, 401);
  }
  await next();
});

app.post('/classify', async (c) => {
  const body = await c.req.json<{ title?: string; url?: string; folderTree?: FolderNode[] }>();
  if (!body.title || !body.url || !Array.isArray(body.folderTree)) {
    return c.json({ error: 'title, url, folderTree are required' }, 400);
  }
  const provider = new WorkersAiProvider(c.env.AI);
  const suggestion = await provider.classify({
    title: body.title,
    url: body.url,
    folderTree: body.folderTree,
  });
  return c.json(suggestion);
});

// M1/M2 端点占位，防止路由设计跑偏
for (const path of [
  '/auth/google',
  '/auth/email/code',
  '/auth/email/verify',
  '/organize/preview',
  '/organize/apply',
  '/organize/revert',
  '/pay/checkout',
  '/pay/webhook/:provider',
  '/redeem',
]) {
  app.post(path, (c) => c.json({ error: 'not implemented' }, 501));
}
app.get('/me', (c) => c.json({ error: 'not implemented' }, 501));
app.get('/me/credits', (c) => c.json({ error: 'not implemented' }, 501));

export default app;
