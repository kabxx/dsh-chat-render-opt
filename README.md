# @kabxx/dsh-chat-render-opt

DeepSeek Harness（DSH）Web 的轻量渲染优化与兼容增强插件，用于降低长对话与高密度 LaTeX 公式会话的滚动/缩放卡顿，并修复右侧 Markdown 文档预览中多行 `$$` 块级公式粘连导致的后半段渲染中断问题：

- **视口外渲染隔离（`mode`）**：基于原生 CSS `content-visibility: auto` 与 `contain-intrinsic-size`，在支持的浏览器（Chromium / Electron）中跳过视口外已完成或已中断的回复、已展开的思考块、压缩摘要与 Markdown 块的样式、布局和绘制开销，同时保留完整 DOM 与原生 `Ctrl+F` 页内搜索
- **自适应绘制边距与交互保护**：通过 `@supports` 特性检测在缺少 `overflow-clip-margin` 支持的浏览器（如 Safari / Firefox）自动降级跳过，避免裁切焦点环与公式边缘；自动避开流式输出中的回复、宽表格、吸顶代码块、引用块、底部操作栏及自定义代码围栏
- **可选 KaTeX MathML 布局裁剪（`hideKatexMathml`）**：默认关闭；按需开启后隐藏聊天正文内的 `.katex-mathml` 布局盒以进一步减轻密集公式会话的重排开销，单条消息内的 TeX 源码复制仍正常保留
- **右侧 Markdown 预览多行 `$$` 公式修复（`fixMarkdownDisplayMath`）**：默认开启；仅在预览渲染前自动将首尾与公式内容同行的多行 `$$`（如 `$$\begin{aligned}...\end{aligned}$$`）规范化为独立成行的 `$$`，避免后半段文档渲染中断，同时跳过代码块、HTML 块与 YAML frontmatter
- **配置热同步**：在 `cordis.patch.yml` 修改配置或断线重连后，已打开的标签页无需刷新即可即时应用新样式与文档预览修复开关

## 安装

需要 DeepSeek Harness `>=0.2.2-rc.5 <0.3.0-0` 与 Node.js `>=24.9.0`：

```bash
dsh plugin --profile web add @kabxx/dsh-chat-render-opt
```

也可在 DSH 插件管理器中输入 `@kabxx/dsh-chat-render-opt` 安装；本地源码调试时先执行 `npm run build` 生成前端产物，再通过本地路径安装：

```bash
npm run build
dsh plugin --profile web add /path/to/dsh-chat-render-opt
```

关闭或卸载插件后，所有注入样式、预览包装层与路由都会立即移除并恢复宿主原生渲染。

## 配置

均可在 **「设置 → 打开配置文件」**（当前 profile 的 `cordis.patch.yml`）中按需覆写：

```yaml
- id: chat-render-opt
  name: '@kabxx/dsh-chat-render-opt'
  config:
    enabled: true
    mode: block-only # block-only（默认，仅块级隔离） | balanced（叠加整条回复级隔离）
    blockIntrinsicHeightPx: 56
    responseIntrinsicHeightPx: 800
    hideKatexMathml: false # 默认关闭
    fixMarkdownDisplayMath: true # 默认开启，修复右侧 Markdown 预览多行 $$ 粘连公式
```

使用说明：

- **首次滚过高度修正**：尚未滚到过的长段落或历史轮次会按 `blockIntrinsicHeightPx` / `responseIntrinsicHeightPx` 预估高度，首次滚过或通过右侧导航跳转时可能出现轻微高度修正，滚过一次后浏览器会自动记住真实高度；默认 `block-only` 的偏差显著小于 `balanced`。
- **开启 `hideKatexMathml: true` 的权衡**：开启后单条消息内的公式复制仍正常还原 TeX，但会导致浏览器 `Ctrl+F` 无法搜索公式内文本、跨多条消息选中复制时丢失公式文本，以及屏幕阅读器无法读取公式无障碍树；如需保留这些能力请维持默认 `false`。

## 开发

无外部运行依赖，直接基于 Node.js 原生 ESM 构建与测试：

```bash
npm run build
npm run check
npm test
npm run pack:local
```

若本机 DSH 安装位置不在默认路径，可通过 `DSH_INSTALL_DIR` 指定宿主目录运行集成测试。

## 项目结构

| 路径 | 说明 |
| --- | --- |
| `src/index.js` | Host 插件入口与配置 Schema，注入首屏配置并提供无缓存配置接口 |
| `src/config.js` | 共享常量、默认配置与边界归一化逻辑 |
| `src/styles.js` | 纯函数 CSS 规则生成器与特性检测、布局/交互保护守卫 |
| `src/markdown-math.js` | 纯函数多行 `$$` 块级公式规范化器与右侧 Markdown 预览插槽包装逻辑 |
| `src/client-entry.js` | Web 端客户端逻辑，挂载可逆样式、文档预览包装层并处理 HMR 与配置热同步 |
| `scripts/build-client.mjs` | 零依赖前端打包脚本，输出 `dist/client.js` |
| `scripts/check.mjs` | 全量 JS 语法校验与 `dist/client.js` 同步性校验脚本 |
| `cordis.patch.yml` | 插件挂载配置 |
| `locale/` | 插件管理页中英文元信息 |
| `test/render-opt.test.js` | 配置、CSS 守卫、多行 `$$` 规范化、文档预览插槽、Host 路由与前端打包单元测试 |
