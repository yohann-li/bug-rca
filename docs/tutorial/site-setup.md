# 在线文档站与 PDF 导出部署指南（VitePress / GitHub Pages）

按照 Datawhale [《开源项目行为准则》](https://github.com/datawhalechina/DOPMC/blob/main/CODE_OF_CONDUCT.md)，教程类项目需要提供可在线浏览的网站，并在毕业时发布 PDF 版本。

为了**不改动根目录 `package.json` 与 `package-lock.json`**、确保主仓库的 `npm ci --offline && npm run verify` 完全不受文档站依赖影响，本方案采用**独立子目录隔离部署**（参考 [`datawhalechina/repo-template`](https://github.com/datawhalechina/repo-template)）。

## 方案概览

- 教程正文直接保留在 `docs/tutorial/`（GitHub 仓库内可直接浏览）。
- 文档站工具链独立放在仓库根下的 `website/` 目录（**不加入**根 `workspaces`）。
- VitePress 通过 `srcDir: '../docs/tutorial'` 直接读取教程 Markdown 文件。
- 支持同时适配 **GitHub Pages**（子路径 `/bug-rca/`）与 **EdgeOne**（根路径 `/`，通过环境变量 `EDGEONE=1` 切换）。

## 1. 创建 `website/package.json`

```json
{
  "name": "bug-rca-docs",
  "private": true,
  "type": "module",
  "scripts": {
    "docs:dev": "vitepress dev",
    "docs:build": "vitepress build",
    "docs:preview": "vitepress preview"
  },
  "devDependencies": {
    "markdown-it-mathjax3": "^4.3.2",
    "vitepress": "^2.0.0-alpha.15"
  }
}
```

## 2. 创建 `website/.vitepress/config.mts`

```ts
import { defineConfig } from 'vitepress'

const isEdgeOne = process.env.EDGEONE === '1'
const baseConfig = isEdgeOne ? '/' : '/bug-rca/'

export default defineConfig({
  lang: 'zh-CN',
  title: 'Bug RCA 实战教程',
  description: '证据门控型 AI Bug 根因分析引擎与 Agent 工程化实战',
  srcDir: '../docs/tutorial',
  base: baseConfig,
  markdown: {
    math: true,
  },
  themeConfig: {
    nav: [
      { text: '首页', link: '/' },
      { text: '部署指南', link: '/site-setup' },
      { text: '主仓库', link: 'https://github.com/datawhalechina/bug-rca' },
      // 毕业发布后可替换为 GitHub Releases PDF 下载链接
      // { text: 'PDF版本下载', link: 'https://github.com/datawhalechina/bug-rca/releases' },
    ],
    search: {
      provider: 'local',
      options: {
        translations: {
          button: {
            buttonText: '搜索文档',
            buttonAriaLabel: '搜索文档',
          },
          modal: {
            noResultsText: '无法找到相关结果',
            resetButtonTitle: '清除查询条件',
            footer: {
              selectText: '选择',
              navigateText: '切换',
            },
          },
        },
      },
    },
    sidebar: [
      {
        text: 'Bug RCA 实战教程',
        items: [
          { text: '课程总览与学习路线', link: '/' },
          { text: '第 1 章：证据门控与架构全景', link: '/chapter1/' },
          { text: '第 2 章：多会话角色与提示词契约', link: '/chapter2/' },
          { text: '第 3 章：SHA-256 证据门控与三轴复现', link: '/chapter3/' },
          { text: '第 4 章：安全沙箱与双阶段发布', link: '/chapter4/' },
          { text: '第 5 章：ACP 回放与盲测评估', link: '/chapter5/' },
          { text: '第 6 章：真实仓库接入与综合实战', link: '/chapter6/' },
          { text: '在线文档站部署指南', link: '/site-setup' },
        ],
      },
    ],
    socialLinks: [
      { icon: 'github', link: 'https://github.com/datawhalechina/bug-rca' },
    ],
    editLink: {
      pattern: 'https://github.com/datawhalechina/bug-rca/blob/main/docs/tutorial/:path',
    },
    footer: {
      message: '代码与文档基于 Apache License 2.0 开源（迁移至 Datawhale 后按需补充备案信息）',
      copyright: 'Copyright © Bug RCA Contributors',
    },
  },
})
```

> 提示：正式启用 VitePress 构建前，请检查 `docs/tutorial/` 内指向仓库源码的相对链接（如 `../../../README.zh-CN.md`），可统一改写为 GitHub blob URL 或通过 VitePress 插件转换为外链，避免站内死链报错。也可以设置 `ignoreDeadLinks: 'localhostLinks'` 或使用自定义 `markdown` link transform。

## 3. 创建 `.github/workflows/deploy-docs.yml`

```yaml
name: Deploy VitePress docs to Pages

on:
  push:
    branches: [main]
    paths:
      - 'docs/tutorial/**'
      - 'website/**'
      - '.github/workflows/deploy-docs.yml'
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: false

jobs:
  build:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: website
    steps:
      - name: Checkout
        uses: actions/checkout@v5
        with:
          fetch-depth: 0
      - name: Setup Node
        uses: actions/setup-node@v6
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: website/package-lock.json
      - name: Setup Pages
        uses: actions/configure-pages@v4
      - name: Install docs dependencies
        run: npm ci
      - name: Build with VitePress
        run: npm run docs:build
      - name: Upload artifact
        uses: actions/upload-pages-artifact@v3
        with:
          path: website/.vitepress/dist

  deploy:
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    needs: build
    runs-on: ubuntu-latest
    name: Deploy
    steps:
      - name: Deploy to GitHub Pages
        id: deployment
        uses: actions/deploy-pages@v4
```

## 4. 本地预览与毕业 PDF 导出

### 本地预览

```sh
cd website
npm install
npm run docs:dev
```

### 毕业时导出 PDF

项目进入毕业阶段后，可通过以下任一方式生成离线 PDF 并挂载到 GitHub Releases：

1. **浏览器 / Playwright 打印方案**：在构建完成后启动 `npm run docs:preview`，用无头 Chromium 合并导出各章节为单份 PDF。
2. **`vitepress-export-pdf` 方案**：在 `website/` 的独立依赖中安装 `vitepress-export-pdf`，配置章节顺序后运行导出命令，不污染主工程依赖。
3. 发布到 GitHub Releases，并在 `website/.vitepress/config.mts` 的 `nav` 中取消注释 **PDF版本下载** 链接。
