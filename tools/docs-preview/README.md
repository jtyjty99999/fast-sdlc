# 文档预览站

把仓库里的 Markdown 文档构建成一个可交互的静态站点：分组导航、全文搜索、目录、图片灯箱、Mermaid 图表、代码高亮与亮/暗主题。

## 使用

```bash
pnpm docs:preview   # 构建并启动本地预览，默认 http://127.0.0.1:4200/
pnpm docs:build     # 只构建，产物在 .preview-tmp/site/
```

构建产物与截图不进入版本库（`.preview-tmp/` 已加入 `.gitignore`）。

## 组成

| 文件 | 作用 |
|---|---|
| `build.mjs` | 读取 Markdown，经 React Markdown 预渲染为 HTML，嵌入单页数据模型；重写文档链接、锚点与图片路径 |
| `template.html` | 站点外壳：样式、导航、搜索、目录、灯箱、Mermaid/高亮运行时 |
| `serve.py` | 本地静态服务器，固定以 UTF-8 提供 HTML |

文档源仍是仓库中的 `README.md`、`docs/guide/`、`docs/design/` 与 `docs/FEATURES.md`；本工具只做呈现，不维护第二份内容副本。

新增设计文档时，需要同步 `build.mjs` 中的 `DESIGN_DOCS`、`DOC_PATHS` 与 `GROUPS`。
