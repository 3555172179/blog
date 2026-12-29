import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';
import { SITE } from './src/consts';

// 从 markdown frontmatter 读 pubDate / updatedDate，用于 sitemap 的 lastmod。
// 只是浅解析几行文本，不引入额外依赖。
function collectLastmod() {
  const map = {};
  const roots = [
    { dir: 'src/content/zh/blog', prefix: '/blog/' },
    { dir: 'src/content/en/blog', prefix: '/en/blog/' },
  ];
  for (const { dir, prefix } of roots) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.md') && !file.endsWith('.mdx')) continue;
      const raw = fs.readFileSync(path.join(dir, file), 'utf8');
      const fm = raw.split(/^---\s*$/m)[1] ?? '';
      const updated = fm.match(/^updatedDate:\s*(\d{4}-\d{2}-\d{2})\s*$/m);
      const pub = fm.match(/^pubDate:\s*(\d{4}-\d{2}-\d{2})\s*$/m);
      const date = updated?.[1] ?? pub?.[1];
      if (date) map[`${prefix}${file.replace(/\.mdx?$/, '')}/`] = date;
    }
  }
  return map;
}

const lastmod = collectLastmod();

// https://astro.build/config
export default defineConfig({
  site: SITE.url,
  // WorkBuddy 云服务沙箱要求监听 0.0.0.0，并使用注入的 PORT。
  // 本地未设置 PORT 时仍使用 Astro 默认端口。
  server: {
    host: '0.0.0.0',
    port: Number(process.env.PORT) || 4321,
    allowedHosts: true,
  },
  i18n: {
    defaultLocale: 'zh',
    locales: ['zh', 'en'],
    routing: {
      prefixDefaultLocale: false,
    },
  },
  integrations: [
    mdx(),
    sitemap({
      // 标签页、分页页和空的 notes 区没有独立检索价值，排除以免稀释抓取预算
      filter: (page) => {
        const p = new URL(page).pathname;
        if (p.includes('/tags/') || p === '/tags' || p === '/en/tags') return false;
        if (/^\/(en\/)?notes\/?/.test(p)) return false;
        if (/^\/blog\/\d+\//.test(p) || /^\/en\/blog\/\d+\//.test(p)) return false;
        return true;
      },
      serialize(item) {
        const p = new URL(item.url).pathname;
        const date = lastmod[p];
        if (date) item.lastmod = date;
        return item;
      },
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
    // 避免 dev 启动时强制重新 optimize deps 触发文件批量删除守卫
    // （在沙箱环境下 dev → build → dev 反复切换时尤其明显）
    optimizeDeps: {
      force: false,
    },
  },
  markdown: {
    shikiConfig: {
      theme: 'github-dark',
      wrap: true,
    },
  },
});
