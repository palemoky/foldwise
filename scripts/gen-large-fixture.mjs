// 生成 fixtures/large.json：约 500 条书签、25 个文件夹。
// 固定种子的伪随机数，重复运行产出一致。用法：node scripts/gen-large-fixture.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'large.json');
const TOTAL = 500;

// mulberry32：小而稳定，不依赖 Math.random
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20240607);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// 类别 -> 站点（域名 + 路径前缀）+ 标题模板（{t} 为话题）+ 话题
const CATS = [
  { key: 'dev-fe', title: '前端', parent: 'dev', sites: [['juejin.cn', 'post'], ['developer.mozilla.org', 'docs'], ['css-tricks.com', 'guides']], tpl: ['{t} 完全指南 - {s}', '{t} 入门到精通 | {s}', 'A Practical Guide to {t} - {s}'], topics: ['Vue 3 响应式', 'React Hooks', 'CSS Grid', 'Flexbox', 'TypeScript 泛型', 'Vite 配置', 'Webpack 优化', 'Web Components', 'Service Worker', '浏览器渲染原理', 'Tailwind CSS', 'Next.js 路由'] },
  { key: 'dev-be', title: '后端', parent: 'dev', sites: [['blog.csdn.net', 'article'], ['www.cnblogs.com', 'p'], ['tech.meituan.com', 'post']], tpl: ['{t} 详解_{s}', '{t} 原理与实践 - {s}', '深入理解 {t} | {s}'], topics: ['MySQL 索引', 'Redis 持久化', 'Spring Boot 自动配置', 'Go 并发模型', 'Kafka 消息队列', 'Nginx 反向代理', 'gRPC', 'JVM 垃圾回收', 'PostgreSQL 事务', 'Docker 网络', 'Kubernetes 调度'] },
  { key: 'dev-algo', title: '算法', parent: 'dev', sites: [['leetcode.cn', 'problems'], ['oi-wiki.org', 'ds'], ['www.geeksforgeeks.org', 'dsa']], tpl: ['{t} - {s}', '{t} 题解 | {s}', '{t} Explained - {s}'], topics: ['二分查找', '动态规划', '并查集', '线段树', '单调栈', 'Dijkstra 最短路', 'KMP 字符串匹配', '回溯算法', 'Trie 前缀树', '滑动窗口'] },
  { key: 'ai', title: '人工智能', sites: [['huggingface.co', 'blog'], ['arxiv.org', 'abs'], ['zhuanlan.zhihu.com', 'p']], tpl: ['{t} 论文解读 - {s}', '{t}: A Survey - {s}', '一文读懂 {t} | {s}'], topics: ['Transformer', '扩散模型', 'RAG 检索增强', 'LoRA 微调', 'RLHF', 'Agent 架构', 'Prompt 工程', '向量数据库', '多模态大模型', '模型量化'] },
  { key: 'design', title: '设计', sites: [['www.zcool.com.cn', 'work'], ['dribbble.com', 'shots'], ['www.figma.com', 'community']], tpl: ['{t} 灵感合集 - {s}', '{t} Design Inspiration | {s}', '{t}设计规范 - {s}'], topics: ['移动端 UI', '品牌 VI', '落地页', '图标设计', '字体搭配', '配色方案', '动效设计', '后台管理界面', '插画风格', '设计系统'] },
  { key: 'tools', title: '效率工具', sites: [['sspai.com', 'post'], ['www.notion.so', 'templates'], ['obsidian.md', 'plugins']], tpl: ['{t} 使用心得 - {s}', '我的 {t} 工作流 | {s}', '{t} 进阶技巧 - {s}'], topics: ['Obsidian 双链笔记', 'Notion 数据库', 'Raycast 扩展', 'Alfred 工作流', '快捷指令', 'Arc 浏览器', '滴答清单', 'Mac 窗口管理', '自动化脚本', '键盘效率'] },
  { key: 'invest-stock', title: '股票', parent: 'invest', sites: [['xueqiu.com', 'S'], ['www.eastmoney.com', 'a'], ['finance.yahoo.com', 'quote']], tpl: ['{t}_股票行情_{s}', '{t} 财报解读 - {s}', '{t} Stock Analysis | {s}'], topics: ['贵州茅台', '宁德时代', '腾讯控股', '比亚迪', '招商银行', '中国平安', 'AAPL', 'NVDA', '长江电力', '美的集团'] },
  { key: 'invest-fund', title: '基金', parent: 'invest', sites: [['fund.eastmoney.com', 'fund'], ['www.morningstar.cn', 'funds'], ['www.jisilu.cn', 'data']], tpl: ['{t}基金净值_{s}', '{t} 定投指南 - {s}', '{t} 持仓分析 | {s}'], topics: ['沪深300指数', '中证500', '纳斯达克100', '红利低波', '债券基金', '黄金 ETF', '标普500', '养老目标 FOF', '货币基金', '科创50'] },
  { key: 'food', title: '美食菜谱', sites: [['www.xiachufang.com', 'recipe'], ['www.douguo.com', 'cookbook'], ['www.seriouseats.com', 'recipes']], tpl: ['【{t}】的做法_{t}怎么做_{s}', '{t}的家常做法 - {s}', 'The Best {t} Recipe | {s}'], topics: ['红烧肉', '糖醋里脊', '麻婆豆腐', '戚风蛋糕', '番茄牛腩', '手工水饺', '拿铁咖啡', '提拉米苏', '葱油拌面', '香煎三文鱼', '酸辣土豆丝', '可乐鸡翅'] },
  { key: 'travel', title: '旅行', sites: [['www.mafengwo.cn', 'gonglve'], ['www.lonelyplanet.com', 'destinations'], ['you.ctrip.com', 'travels']], tpl: ['{t}自由行攻略_{s}', '{t} 7 日游路线 - {s}', '{t} Travel Guide | {s}'], topics: ['京都', '大理', '成都', '冰岛', '新疆独库公路', '曼谷', '里斯本', '青岛', '清迈', '西安', '首尔', '厦门'] },
  { key: 'shop', title: '购物', sites: [['item.jd.com', 'item'], ['detail.tmall.com', 'item'], ['www.smzdm.com', 'p']], tpl: ['【{t}】价格_报价 - {s}', '{t} 值不值得买？- {s}', '{t} 评测 | {s}'], topics: ['机械键盘', '降噪耳机', '空气炸锅', '扫地机器人', '显示器', '电动牙刷', '行李箱', '电饭煲', '投影仪', '加湿器'] },
  { key: 'movie', title: '影视', parent: 'media', sites: [['movie.douban.com', 'subject'], ['www.bilibili.com', 'video'], ['www.imdb.com', 'title']], tpl: ['{t} (豆瓣) - {s}', '《{t}》影评_{s}', '{t} - IMDb | {s}'], topics: ['肖申克的救赎', '奥本海默', '三体', '漫长的季节', '沙丘2', '花样年华', '孤独的美食家', '瑞克和莫蒂', '繁花', '寄生虫'] },
  { key: 'music', title: '音乐', parent: 'media', sites: [['music.163.com', 'playlist'], ['y.qq.com', 'n'], ['open.spotify.com', 'playlist']], tpl: ['{t} 歌单 - {s}', '{t} 专辑推荐_{s}', '{t} Playlist | {s}'], topics: ['city pop', '后摇', '爵士入门', '周杰伦', '古典钢琴', 'lo-fi 学习', '民谣', '电子舞曲', '80 年代经典', '独立音乐'] },
  { key: 'read', title: '读书', sites: [['book.douban.com', 'subject'], ['weread.qq.com', 'book'], ['www.goodreads.com', 'book']], tpl: ['《{t}》读后感_{s}', '{t} (豆瓣) - {s}', '{t} by Reading List | {s}'], topics: ['置身事内', '人类简史', '黑天鹅', '百年孤独', '被讨厌的勇气', '原则', '穷查理宝典', '三体', '纳瓦尔宝典', '思考快与慢'] },
  { key: 'career', title: '职场', sites: [['www.zhipin.com', 'job_detail'], ['www.lagou.com', 'jobs'], ['www.linkedin.com', 'jobs']], tpl: ['{t}招聘 - {s}', '{t} 面试经验分享 | {s}', '{t} 薪资水平 - {s}'], topics: ['前端工程师', '产品经理', '数据分析师', '后端开发', '运营专员', 'UI 设计师', '算法工程师', '测试开发', '项目经理', '技术总监'] },
  { key: 'edu', title: '学习', sites: [['www.coursera.org', 'learn'], ['www.icourse163.org', 'course'], ['www.khanacademy.org', 'math']], tpl: ['{t} | {s}', '{t}课程 - {s}', '{t} Course | {s}'], topics: ['线性代数', '概率论', '英语写作', '经济学原理', '心理学导论', '微积分', '统计学习', '日语入门', '逻辑学', '编程导论'] },
  { key: 'news', title: '资讯', sites: [['36kr.com', 'p'], ['www.ifanr.com', 'p'], ['www.theverge.com', 'tech']], tpl: ['{t} - {s}', '{t}：行业观察 | {s}', '{t} Review - {s}'], topics: ['新能源车销量', '苹果发布会', '芯片出口管制', '大模型融资', '电动车价格战', '空间站', '国产手机', 'AR 眼镜', '机器人创业', '半导体周期'] },
  { key: 'gov', title: '政务生活', sites: [['www.gov.cn', 'zhengce'], ['www.chinatax.gov.cn', 'n810'], ['www.12306.cn', 'index']], tpl: ['{t}办理指南 - {s}', '{t} 流程与材料_{s}', '关于{t}的通知 | {s}'], topics: ['个人所得税汇算', '社保转移', '护照换发', '公积金提取', '居住证办理', '车辆年检', '户口迁移', '医保报销', '电子驾驶证', '不动产登记'] },
  { key: 'game', title: '游戏', sites: [['store.steampowered.com', 'app'], ['www.gamersky.com', 'handbook'], ['www.taptap.cn', 'app']], tpl: ['{t} on Steam - {s}', '{t} 攻略大全_{s}', '{t} 评测 | {s}'], topics: ['艾尔登法环', '塞尔达传说', '博德之门3', '星露谷物语', '黑神话悟空', '空洞骑士', '哈迪斯', '双人成行', '文明6', '极限竞速'] },
  { key: 'dev-tools', title: '开源工具', parent: 'dev', sites: [['github.com', 'repo'], ['gitee.com', 'repo'], ['www.npmjs.com', 'package']], tpl: ['GitHub - {t}: {s}', '{t} - npm', '{t} 开源项目推荐 | {s}'], topics: ['neovim', 'lazygit', 'ripgrep', 'zellij', 'fzf', 'bat', 'tldr', 'httpie', 'jq', 'tmux', 'eza', 'zoxide'] },
  { key: 'home', title: '家居装修', sites: [['www.xiaohongshu.com', 'explore'], ['www.ikea.cn', 'p'], ['www.zhihu.com', 'question']], tpl: ['{t}怎么选？- {s}', '{t} 装修避坑指南_{s}', '{t} 实拍分享 | {s}'], topics: ['小户型收纳', '全屋灯光', '地暖', '极简客厅', '厨房动线', '新风系统', '智能家居', '阳台改造', '书房布置', '防水施工'] },
];
// 没有对应文件夹的类别：用来测「建议新文件夹」
const NEW_CATS = [
  { name: '摄影', sites: [['500px.com.cn', 'photo'], ['www.fengniao.com', 'a'], ['photographylife.com', 'articles']], tpl: ['{t} - {s}', '{t} 教程 | {s}', '{t} Tips - {s}'], topics: ['人像布光', '构图法则', '街拍技巧', '星空摄影', 'Lightroom 调色', '微距摄影', '镜头选购', '胶片摄影', '风光后期', '曝光补偿'], count: 14 },
  { name: '健身', sites: [['www.gotokeep.com', 'course'], ['stronglifts.com', 'program'], ['www.thejoyrun.com', 'article']], tpl: ['{t} - {s}', '{t} 训练计划 | {s}', '{t} Workout - {s}'], topics: ['深蹲', '硬拉', '居家 HIIT', '5 公里跑步', '增肌饮食', '核心训练', '拉伸放松', '引体向上', '减脂计划', '瑜伽入门'], count: 14 },
  { name: '宠物', sites: [['www.boqii.com', 'article'], ['www.petmd.com', 'cats'], ['www.zhihu.com', 'pet']], tpl: ['{t} - {s}', '{t}养护指南 | {s}', '{t} Care Guide - {s}'], topics: ['猫咪换粮', '狗狗训练', '宠物疫苗', '猫砂选择', '仓鼠饲养', '新手养猫', '柯基护理', '宠物保险'], count: 12 },
];

// 文件夹树：顶层先于子级；media / invest / dev 是只有子级的纯容器
const containers = { dev: '编程开发', invest: '投资理财', media: '影音娱乐' };
const folders = [];
const byKey = new Map();
const addFolder = (key, title, parent) => {
  const node = { key, title };
  byKey.set(key, node);
  if (parent) {
    const p = byKey.get(parent);
    (p.children ??= []).push(node);
  } else folders.push(node);
};
for (const [k, t] of Object.entries(containers)) addFolder(k, t);
for (const c of CATS) addFolder(c.key, c.title, c.parent);

const bookmarks = [];
let seq = 1;
const siteName = (domain) => domain.replace(/^www\./, '');
const make = (cat, expect, expectNew) => {
  const [domain, path] = pick(cat.sites);
  const topic = pick(cat.topics);
  const title = pick(cat.tpl).replaceAll('{t}', topic).replaceAll('{s}', siteName(domain));
  // seq 保证 URL 唯一
  const url = `https://${domain}/${path}/${slug(topic) || 'item'}-${seq++}`;
  const b = { title, url, at: 'inbox', expect };
  if (expectNew) b.expectNew = expectNew;
  return b;
};

const newTotal = NEW_CATS.reduce((n, c) => n + c.count, 0);
const regular = TOTAL - newTotal;
// 平均分配，余数按类别顺序补
const base = Math.floor(regular / CATS.length);
const extra = regular - base * CATS.length;
CATS.forEach((c, i) => {
  const n = base + (i < extra ? 1 : 0);
  for (let j = 0; j < n; j++) bookmarks.push(make(c, c.key));
});
for (const c of NEW_CATS) for (let j = 0; j < c.count; j++) bookmarks.push(make(c, null, c.name));

// Fisher-Yates 打散，再分配 at：约 70% inbox、20% 在正确文件夹、10% 放错
for (let i = bookmarks.length - 1; i > 0; i--) {
  const j = Math.floor(rand() * (i + 1));
  [bookmarks[i], bookmarks[j]] = [bookmarks[j], bookmarks[i]];
}
const keys = CATS.map((c) => c.key);
for (const b of bookmarks) {
  if (b.expect === null) continue;
  const r = rand();
  if (r < 0.2) b.at = b.expect;
  else if (r < 0.3) {
    let w = pick(keys);
    while (w === b.expect) w = pick(keys);
    b.at = w;
  }
}

const out = {
  name: 'large',
  description: `压力测试：${bookmarks.length} 条书签、${CATS.length + Object.keys(containers).length} 个文件夹（脚本生成，固定种子）`,
  folders,
  bookmarks,
};
writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(`wrote ${OUT}: ${bookmarks.length} bookmarks, ${byKey.size} folders`);
