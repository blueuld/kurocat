/**
 * 上游合并回归守卫（2026-11-27 新增）
 *
 * 检查两类「TS 编译通过、但功能静默失效」的问题：
 *   1. 模块顶层的 const/let/function/class 被函数或块内的同名声明遮蔽。
 *      典型事故：v5.2.6 里 bootstrap() 内的 const opacitySliderEl = #hover-fade-opacity
 *      遮蔽了顶层 const opacitySliderEl = #opacity-slider，导致不透明度滑块没绑事件。
 *   2. 构建产物 dist/assets/menu-*.js 里，preview_opacity 必须绑到 opacity-slider，
 *      hoverFadeOpacity 必须绑到 hover-fade-opacity，不能串绑。
 *   3. 主窗口必须 import ./style.css（它 @import ./pet.css 并含本地 HUD/淡出补丁）；
 *      上游 v5.1.8 把 main.ts 改成直接 import ./pet.css，导致打字统计变成无样式裸文本。
 *
 * 用法：npm run check:shadow
 * 退出码：0 = 通过；1 = 发现问题（CI 会据此让构建失败）
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const DIST_ASSETS = path.join(ROOT, 'dist', 'assets');
const problems = [];

/* ---------- 1. 用 TS 编译器 API 做按作用域的遮蔽检测 ---------- */

function collectTs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTs(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function identOf(node) {
  return node && ts.isIdentifier(node) ? node.text : null;
}

function isScopeBoundary(node) {
  return (
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCaseClause(node) ||
    ts.isCatchClause(node)
  );
}

const files = collectTs(SRC);
if (!files.length) {
  problems.push(`找不到源码目录 ${SRC}`);
}

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const source = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  // 只收集模块顶层的声明；函数内部的同名声明才是危险的信号。
  const topLevel = new Map();
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const name = identOf(decl.name);
        if (name) topLevel.set(name, lineOf(sf, decl.name));
      }
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      topLevel.set(stmt.name.text, lineOf(sf, stmt.name));
    }
  }
  if (!topLevel.size) continue;

  function walk(node, nested) {
    let name = null;
    if (
      ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node)
    ) {
      name = identOf(node.name);
    }
    if (name && nested && topLevel.has(name)) {
      const outerLine = topLevel.get(name);
      const innerLine = lineOf(sf, node);
      if (outerLine !== innerLine) {
        problems.push(
          `${rel}:${innerLine} 声明 ${name} 遮蔽了同文件模块顶层第 ${outerLine} 行的 ${name}` +
          `（TS 不会报错，但顶层 ${name} 在函数内不可访问）`
        );
      }
    }
    ts.forEachChild(node, (child) => walk(child, nested || isScopeBoundary(node)));
  }

  walk(sf, false);
}

/* ---------- 2. 构建产物事件绑定核对（v5.2.6 具体回归的硬断言） ---------- */

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function declaredVarsOf(source, id) {
  const re = new RegExp('([A-Za-z_$][\\w$]*)\\s*=\\s*document\\.getElementById\\("' + escapeRe(id) + '"\\)', 'g');
  const names = new Set();
  let m;
  while ((m = re.exec(source)) !== null) names.add(m[1]);
  return names;
}

function anyInWindow(window, names) {
  for (const name of names) {
    if (new RegExp('\\b' + escapeRe(name) + '\\b').test(window)) return true;
  }
  return false;
}

if (fs.existsSync(DIST_ASSETS)) {
  const menuFiles = fs.readdirSync(DIST_ASSETS).filter((f) => /^menu-.*\.js$/.test(f));
  if (!menuFiles.length) {
    problems.push(`${DIST_ASSETS} 下没有 menu-*.js，无法核对滑块事件绑定（先运行 npm run build）`);
  }
  for (const file of menuFiles) {
    const rel = path.relative(ROOT, path.join(DIST_ASSETS, file)).replace(/\\/g, '/');
    const source = fs.readFileSync(path.join(DIST_ASSETS, file), 'utf8');
    // 同一个 id 可能在 syncUI 和 bootstrap 里各取一次，压缩后会是两个不同短变量名，
    // 因此按集合比对，而不是只取第一个匹配。
    const opaqueVars = declaredVarsOf(source, 'opacity-slider');
    const fadeVars = declaredVarsOf(source, 'hover-fade-opacity');
    if (!opaqueVars.size || !fadeVars.size) {
      problems.push(`${rel} 找不到 opacity-slider / hover-fade-opacity 对应的变量，无法核对绑定`);
      continue;
    }

    const checks = [
      { token: 'preview_opacity', expected: opaqueVars, forbidden: fadeVars, label: '全局不透明度预览' },
      { token: 'hoverFadeOpacity:', expected: fadeVars, forbidden: opaqueVars, label: '悬停淡出不透明度' },
    ];
    for (const check of checks) {
      let from = 0;
      let verified = 0;
      while (true) {
        const at = source.indexOf(check.token, from);
        if (at === -1) break;
        const window = source.slice(Math.max(0, at - 260), at + check.token.length + 80);
        const hasExpected = anyInWindow(window, check.expected);
        const hasForbidden = anyInWindow(window, check.forbidden);
        // 既没有滑块变量，说明是默认值字面量或常量调用（如 opacity-value 点击重置为 1），不算绑定。
        if (hasExpected || hasForbidden) {
          if (hasExpected && !hasForbidden) {
            verified++;
          } else {
            problems.push(
              `${rel} ${check.label}绑定异常：` +
              `${hasExpected ? '' : '窗口内找不到正确的滑块变量；'}` +
              `${hasForbidden ? '窗口内出现了另一个滑块的变量（串绑）' : ''}`
            );
          }
        }
        from = at + check.token.length;
      }
      if (!verified) {
        problems.push(`${rel} 找不到 ${check.token} 与滑块的绑定，无法确认${check.label}`);
      }
    }
  }
} else {
  console.log('[check-shadow] 未找到 dist/assets，跳过构建产物绑定核对（本地单独运行脚本时正常）');
}

/* ---------- 3. 主窗口样式入口守卫 ---------- */

const mainTsPath = path.join(SRC, 'main.ts');
if (fs.existsSync(mainTsPath)) {
  const mainTs = fs.readFileSync(mainTsPath, 'utf8');
  if (/import\s+['"]\.\/pet\.css['"]/.test(mainTs) || !/import\s+['"]\.\/style\.css['"]/.test(mainTs)) {
    problems.push('src/main.ts 必须 import ./style.css（它 @import ./pet.css），否则打字统计 HUD 与悬停淡出样式失效');
  }
}
const indexHtmlPath = path.join(ROOT, 'dist', 'index.html');
if (fs.existsSync(indexHtmlPath)) {
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const linkTags = html.match(/<link\b[^>]*>/g) || [];
  const stylesheetHrefs = linkTags
    .filter((tag) => /rel=["']stylesheet["']/.test(tag))
    .map((tag) => (tag.match(/href=["']([^"']+)["']/) || [])[1])
    .filter(Boolean);
  if (!stylesheetHrefs.length) {
    problems.push('dist/index.html 未引用任何样式表');
  }
  for (const href of stylesheetHrefs) {
    const cssPath = path.join(ROOT, 'dist', href.replace(/^\//, ''));
    if (!fs.existsSync(cssPath)) {
      problems.push(`主窗口引用的样式表不存在：${href}`);
      continue;
    }
    if (!fs.readFileSync(cssPath, 'utf8').includes('typing-stats')) {
      problems.push(`${href} 缺少 typing-stats 样式，主窗口加载的样式表不含本地补丁`);
    }
  }
}

/* ---------- 4. 遮挡透视四档守卫 ---------- */

// v5.3.2 起改用上游 v5.1.9 的 hover_fade_mode 单一枚举：
// off / hover（本地补丁：悬停即淡出）/ ctrl / locked。
// 旧的 data-mode 三选一已移除，不能再要求它存在。
const menuHtmlPath = path.join(ROOT, 'menu.html');
if (fs.existsSync(menuHtmlPath)) {
  const html = fs.readFileSync(menuHtmlPath, 'utf8');
  for (const mode of ['off', 'hover', 'ctrl', 'locked']) {
    if (!html.includes(`data-hoverfade="${mode}"`)) {
      problems.push(`menu.html 缺少 data-hoverfade="${mode}" 档位`);
    }
  }
  if (!html.includes('id="hover-fade-params"')) problems.push('menu.html 缺少 #hover-fade-params 参数区');
  // 只匹配旧 hover-fade 三档控件；上游 v5.2.6 的访客门禁按钮 CSS 也用 data-mode='match-scope'，不能一刀切
  if (/data-mode=["'](?:off|ctrl|locked)["']/.test(html)) problems.push('menu.html 仍残留旧 data-mode 三选一开关，会与四档枚举冲突');
}
const menuMainPath = path.join(SRC, 'menuMain.ts');
if (fs.existsSync(menuMainPath)) {
  const menuMain = fs.readFileSync(menuMainPath, 'utf8');
  if (!menuMain.includes('dataset.hoverfade')) {
    problems.push('menuMain.ts 未读取 dataset.hoverfade，四档切换不会生效');
  }
  if (!/hoverFadeMode !== 'hover'/.test(menuMain)) {
    problems.push('menuMain.ts 未把参数区显隐绑定到 hover_fade_mode，选其他档位时参数区不会隐藏');
  }
  if (!/hoverFadeAttr === 'hover'/.test(menuMain)) {
    problems.push('menuMain.ts 不接受第四档 hover，本地悬停淡出会从菜单消失');
  }
  if (/showModeConflictToast/.test(menuMain)) problems.push('menuMain.ts 仍保留旧互斥 toast，四档模式下不应再出现');
}

/* ---------- 5. 字数统计独立卡片守卫 ---------- */

if (fs.existsSync(menuHtmlPath)) {
  const html = fs.readFileSync(menuHtmlPath, 'utf8');
  if (!html.includes('id="typing-stats-card"')) {
    problems.push('menu.html 缺少 #typing-stats-card 独立卡片');
  }
  // 统计位置行必须在独立卡内，不能被上游合并塞回 style-card
  const cardMatch = html.match(/id="typing-stats-card"[\s\S]*?<\/section>/);
  if (!cardMatch || !cardMatch[0].includes('id="stats-pos-row"')) {
    problems.push('menu.html #stats-pos-row 不在 #typing-stats-card 内，字数统计又与装扮与画面混在一起');
  }
  const styleMatch = html.match(/id="style-card"[\s\S]*?<\/section>/);
  if (styleMatch && /id="stats-pos-row"/.test(styleMatch[0])) {
    problems.push('menu.html #stats-pos-row 仍在 #style-card 内，字数统计未拆出');
  }
  // 四档位置选项必须齐全
  for (const pos of ['bottom', 'tl', 'tr', 'hidden']) {
    if (!html.includes(`data-statspos="${pos}"`)) problems.push(`menu.html 缺少 data-statspos="${pos}" 选项`);
  }
}

/* ---------- 输出 ---------- */

if (problems.length) {
  console.error(`[check-shadow] 发现 ${problems.length} 处问题：`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}

console.log(`[check-shadow] 通过：${files.length} 个 TS 文件无顶层/局部同名遮蔽，菜单滑块绑定正确，主窗口样式入口正确，遮挡透视四档与字数统计独立卡片守卫通过。`);
