import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync, rmSync, symlinkSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';

const ROOT = process.cwd();
const TMP = join(ROOT, '.preview-tmp');
const SITE = join(TMP, 'site');
const TEMPLATE = join(ROOT, 'tools/docs-preview/template.html');
const REPO = 'https://github.com/jtyjty99999/fast-sdlc';
const IMAGE_DIR = 'docs/guide/images';

const requireFromWeb = createRequire(join(ROOT, 'apps/web/package.json'));
const React = requireFromWeb('react');
const { renderToStaticMarkup } = requireFromWeb('react-dom/server');
const ReactMarkdown = (await import(pathToFileURL(requireFromWeb.resolve('react-markdown')).href)).default;
const remarkGfm = (await import(pathToFileURL(requireFromWeb.resolve('remark-gfm')).href)).default;

const DESIGN_DOCS = [
  { num: '01', slug: 'product', title: '产品定位与目标', navTitle: '产品定位', status: 'done', statusLabel: '已实现' },
  { num: '02', slug: 'architecture', title: '总体架构与技术栈', navTitle: '总体架构', status: 'done', statusLabel: '已实现' },
  { num: '03', slug: 'domain-model', title: '领域模型与状态机', navTitle: '领域模型', status: 'done', statusLabel: '已实现' },
  { num: '04', slug: 'execution', title: '执行引擎', navTitle: '执行引擎', status: 'done', statusLabel: '已实现' },
  { num: '05', slug: 'api', title: 'API 与事件协议', navTitle: 'API 与事件', status: 'done', statusLabel: '已实现' },
  { num: '06', slug: 'frontend', title: '前端设计', navTitle: '前端设计', status: 'done', statusLabel: '已实现' },
  { num: '07', slug: 'security', title: '安全与边界', navTitle: '安全边界', status: 'done', statusLabel: '已实现' },
  { num: '08', slug: 'testing', title: '测试策略与验证', navTitle: '测试策略', status: 'done', statusLabel: '已实现' },
  { num: '09', slug: 'roadmap', title: '已知限制与后续路线', navTitle: '后续路线', status: 'planned', statusLabel: '计划中' },
  { num: '10', slug: 'context', title: '工作流上下文管理设计', navTitle: '上下文管理', status: 'done', statusLabel: '已实现' },
  { num: '11', slug: 'sandbox', title: '远程沙箱执行设计', navTitle: '远程沙箱', status: 'done', statusLabel: 'Phase 1 已实现' }
];

const DESIGN_PATHS = DESIGN_DOCS.map((doc) => `docs/design/${doc.num}-${doc.slug}.md`);

const DOC_PATHS = [
  'README.md',
  'docs/README.md',
  'docs/guide/README.md',
  'docs/guide/sandbox.md',
  'docs/design/README.md',
  ...DESIGN_PATHS,
  'docs/FEATURES.md'
];

const META = {
  'README.md': { group: 'start', groupLabel: '开始', navTitle: '项目主页', eyebrow: '项目主页', status: 'plain', statusLabel: '文档' },
  'docs/README.md': { group: 'start', groupLabel: '开始', navTitle: '文档总览', eyebrow: '文档总览', status: 'plain', statusLabel: '索引' },
  'docs/guide/README.md': { group: 'start', groupLabel: '开始', navTitle: '使用指南', eyebrow: '使用指南', status: 'plain', statusLabel: '指南' },
  'docs/guide/sandbox.md': { group: 'start', groupLabel: '开始', navTitle: '远程沙箱使用', eyebrow: '使用指南 · 沙箱', status: 'plain', statusLabel: '指南' },
  'docs/design/README.md': { group: 'design', groupLabel: '设计文档', navTitle: '设计索引', eyebrow: '设计文档', status: 'plain', statusLabel: '索引' },
  'docs/FEATURES.md': { group: 'features', groupLabel: '功能', navTitle: '功能清单', eyebrow: '功能清单', status: 'plain', statusLabel: '清单' }
};

for (const doc of DESIGN_DOCS) {
  const path = `docs/design/${doc.num}-${doc.slug}.md`;
  META[path] = {
    group: 'design', groupLabel: '设计文档', navTitle: doc.navTitle, eyebrow: `设计文档 · ${doc.num}`,
    status: doc.status, statusLabel: doc.statusLabel, number: doc.num, expectedTitle: doc.title
  };
}

const GROUPS = [
  { label: '开始', keys: ['README.md', 'docs/README.md', 'docs/guide/README.md', 'docs/guide/sandbox.md'] },
  { label: '设计文档', keys: ['docs/design/README.md', ...DESIGN_PATHS] },
  { label: '功能', keys: ['docs/FEATURES.md'] }
];

function decodeEntities(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function textOf(html) {
  return decodeEntities(String(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function slugify(text) {
  return text.toLowerCase().trim()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, '')
    .replace(/\s/g, '-');
}

function uniqueSlug(base, used) {
  let slug = base || 'section';
  let n = 1;
  while (used.has(slug)) {
    slug = `${base}-${n}`;
    n += 1;
  }
  used.add(slug);
  return slug;
}

function gitHubUrl(repoPath) {
  let kind = 'blob';
  try {
    if (statSync(join(ROOT, repoPath)).isDirectory()) kind = 'tree';
  } catch (err) { /* keep blob */ }
  return `${REPO}/${kind}/main/${repoPath}`;
}

function splitHref(href) {
  const idx = href.indexOf('#');
  if (idx < 0) return [href, ''];
  return [href.slice(0, idx), href.slice(idx + 1)];
}

function rewriteLinks(html, docPath) {
  const dir = posix.dirname(docPath);
  return html.replace(/href="([^"]*)"/g, (match, href) => {
    if (!href) return match;
    if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:')) return match;
    if (href.startsWith('#')) return `href="#/${docPath}${href}"`;

    const [pathPart, anchor] = splitHref(href);
    if (!pathPart) return `href="#/${docPath}${anchor ? `#${anchor}` : ''}"`;

    let resolved = pathPart.startsWith('/')
      ? pathPart.slice(1)
      : posix.normalize(posix.join(dir, pathPart));
    if (resolved.startsWith('..')) return match;

    if (pathPart.endsWith('.md') && DOC_PATHS.includes(resolved)) {
      return `href="#/${resolved}${anchor ? `#${anchor}` : ''}"`;
    }

    if (existsSync(join(ROOT, resolved))) {
      return `href="${gitHubUrl(resolved)}${anchor ? `#${anchor}` : ''}" target="_blank" rel="noreferrer"`;
    }
    return match;
  });
}

function rewriteImages(html, docPath) {
  const dir = posix.dirname(docPath);
  return html.replace(/<img\s+src="([^"]*)"([^>]*?)\/?>/g, (match, src, rest) => {
    let out = src;
    if (!/^(https?:|data:)/.test(src)) out = posix.normalize(posix.join(dir, src));
    let attrs = rest.trim();
    if (!/\bloading=/.test(attrs)) attrs += ' loading="lazy"';
    if (!/\bdecoding=/.test(attrs)) attrs += ' decoding="async"';
    return `<img src="${out}"${attrs ? ` ${attrs}` : ''}>`;
  });
}

function replaceMermaid(html) {
  return html.replace(/<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/g, (match, code) => {
    const plain = decodeEntities(code).trim();
    const label = plain.startsWith('erDiagram') ? 'ER 图' : /stateDiagram/.test(plain) ? '状态机' : 'Mermaid';
    return `<figure class="diagram"><div class="diagram-head"><span class="diagram-label">${label}</span><span class="diagram-note">Mermaid · 关系与状态</span></div><div class="diagram-body"><pre class="diagram-source">${code}</pre><div class="diagram-render"></div></div></figure>`;
  });
}

function renderDoc(docPath) {
  const markdown = readFileSync(join(ROOT, docPath), 'utf8');
  let html = renderToStaticMarkup(
    React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, markdown)
  );

  html = html.replace(/<link rel="preload" as="image"[^>]*\/>/g, '');
  html = html.replace(/<link rel="preload" as="image"[^>]*>/g, '');

  const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
  const title = titleMatch ? textOf(titleMatch[1]) : (META[docPath]?.expectedTitle || posix.basename(docPath, '.md'));
  if (titleMatch) html = html.replace(/<h1[^>]*>[\s\S]*?<\/h1>/, '');

  const usedSlugs = new Set();
  const toc = [];
  html = html.replace(/<h([234])>([\s\S]*?)<\/h\1>/g, (match, level, inner) => {
    const text = textOf(inner);
    const id = uniqueSlug(slugify(text), usedSlugs);
    if (Number(level) <= 3 && text) toc.push({ level: Number(level), id, text });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });

  html = replaceMermaid(html);
  html = rewriteImages(html, docPath);
  html = rewriteLinks(html, docPath);

  const text = textOf(html);
  const chars = text.replace(/\s/g, '').length;
  const minutes = Math.max(1, Math.round(chars / 500));
  const meta = META[docPath];
  const designMatch = docPath.match(/^docs\/design\/(\d{2})-/);
  const number = designMatch ? designMatch[1] : (meta.number || null);

  return {
    path: docPath,
    title,
    navTitle: meta.navTitle || title,
    group: meta.group,
    groupLabel: meta.groupLabel,
    eyebrow: meta.eyebrow,
    status: meta.status,
    statusLabel: meta.statusLabel,
    number,
    minutes,
    toc,
    html,
    text
  };
}

const docs = {};
for (const docPath of DOC_PATHS) {
  docs[docPath] = renderDoc(docPath);
}

const data = { docs, order: DOC_PATHS, groups: GROUPS };
const json = JSON.stringify(data)
  .replace(/</g, '\\u003c')
  .replace(new RegExp(String.fromCharCode(0x2028), 'g'), '\\u2028')
  .replace(new RegExp(String.fromCharCode(0x2029), 'g'), '\\u2029');

const template = readFileSync(TEMPLATE, 'utf8');
if (!template.includes('__DOC_DATA__')) throw new Error('template is missing __DOC_DATA__');
const page = template.replace('__DOC_DATA__', () => json);

rmSync(SITE, { recursive: true, force: true });
mkdirSync(SITE, { recursive: true });
writeFileSync(join(SITE, 'index.html'), page);
symlinkSync(join(ROOT, 'docs'), join(SITE, 'docs'), 'dir');

const images = readdirSync(join(ROOT, IMAGE_DIR)).filter((name) => name.endsWith('.png')).sort();
const totalChars = Object.values(docs).reduce((sum, doc) => sum + doc.html.length, 0);
console.log(`docs: ${Object.keys(docs).length}`);
console.log(`images: ${images.length}`);
console.log(`page: ${(page.length / 1024).toFixed(1)} KB`);
console.log(`rendered doc html: ${(totalChars / 1024).toFixed(1)} KB`);
for (const name of images) console.log(name);
