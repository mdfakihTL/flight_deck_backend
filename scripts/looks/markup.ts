import ts from 'typescript';

/**
 * Reads a React file and keeps what a browser would show: the markup of its components, their class names and labels.
 * Logic, calls, handlers and remarks stay behind.
 */

export interface Markup {
  text: string;
  /** How often each component is used in the kept markup. */
  uses: Record<string, number>;
  /** Where each imported name comes from. */
  imports: Record<string, string>;
  /** The first level-one heading, if it is plain text. */
  heading: string;
}

const parse = (source: string, file: string): ts.SourceFile => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const isJsx = (n: ts.Node): n is ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n);
const isFunction = (n: ts.Node): n is ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression => ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const some = (n: ts.Node, test: (n: ts.Node) => boolean): boolean => test(n) || (ts.forEachChild(n, (c) => some(c, test)) ?? false);

const MAX_CONSTANT = 3_500;
/** Tailwind classes in a string: a variant list or a table of colours, which decides how something looks. */
const LOOKS = /['"`][^'"`]*\b(?:bg|text|border|rounded|px|py|flex)-[\w[/-]+[^'"`]*['"`]/;
const LABELS = /\b(?:label|title|name|heading|text)\s*:\s*['"`]/;
/** Demo accounts and the like: never part of how something looks. */
const PRIVATE = /[\w.+-]+@[\w-]+\.\w|passw(?:or)?d['"]?\s*[:=]\s*['"`]|\b(?:api[_-]?key|secret|token)['"]?\s*[:=]\s*['"`]/i;
/** What a person never sees, or what says how the code works. */
const DROP = /^(?:on[A-Z]\w*|key|ref|data-testid|src|href|to|end|style|queryKey|queryFn)$/;

const printer = ts.createPrinter({ removeComments: true });

/** Without handlers, keys, spreads and remarks. */
const shown = <T extends ts.Node>(node: T): T => {
  const { transformed } = ts.transform(node, [(context) => {
    const visit = (n: ts.Node): ts.Node | undefined => {
      if (ts.isJsxAttribute(n) && DROP.test(n.name.getText())) return undefined;
      if (ts.isJsxSpreadAttribute(n)) return undefined;
      if (ts.isJsxExpression(n) && !n.expression && !ts.isJsxAttribute(n.parent)) return undefined;
      return ts.visitEachChild(n, visit, context);
    };
    return (root) => ts.visitEachChild(root, visit, context);
  }]);
  return transformed[0] ?? node;
};
const EMAIL = /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g;
/** `Password: hunter22` in a text or `token=abc` in a string. */
const SECRET = /((?:passw(?:or)?d|api[ _-]?key|secret|token)['"]?\s{0,3}[:=]\s{0,3}['"`]?)[^\s'"`<>{}]+/gi;
const clean = (s: string): string => s.replace(EMAIL, 'name@example.com').replace(SECRET, '$1…');
/** Plain words, which name a variant or a state, and class names. Any other fixed text in a condition or a default goes. */
const plainOnly = (s: string): string => clean(s).replace(/(['"`])((?:(?!\1).)*)\1/g, (whole, q: string, inner: string) => (/^[A-Za-z _-]{0,60}$/.test(inner) || LOOKS.test(whole) ? whole : `${q}…${q}`));
const print = (n: ts.Node, file: ts.SourceFile): string =>
  clean(printer.printNode(ts.EmitHint.Unspecified, shown(n), file)).split('\n').map((l) => l.trim()).filter(Boolean).join('\n');

/** The function behind a component, also inside forwardRef() or memo(). */
function functionIn(n: ts.Expression | undefined): ts.ArrowFunction | ts.FunctionExpression | null {
  if (!n) return null;
  if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return n;
  return ts.isCallExpression(n) && n.arguments[0] ? functionIn(n.arguments[0]) : null;
}

interface Part {
  name: string;
  /** Props with a default: which one is usual. */
  props: string;
  shows: { when: string; node: ts.Expression }[];
}

/** Everything a component can return, with the condition for it. */
function showsOf(fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression, file: ts.SourceFile): Part['shows'] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return some(fn.body, isJsx) ? [{ when: '', node: fn.body }] : [];
  const found: Part['shows'] = [];
  const walk = (n: ts.Node, when: string): void => {
    if (isFunction(n)) return;
    if (ts.isIfStatement(n)) {
      walk(n.thenStatement, plainOnly(n.expression.getText(file)).slice(0, 80));
      if (n.elseStatement) walk(n.elseStatement, when);
      return;
    }
    if (ts.isReturnStatement(n) && n.expression && some(n.expression, isJsx)) found.push({ when, node: n.expression });
    else ts.forEachChild(n, (c) => walk(c, when));
  };
  ts.forEachChild(fn.body, (c) => walk(c, ''));
  return found;
}

const defaultsOf = (fn: ts.SignatureDeclarationBase, file: ts.SourceFile): string => {
  const first = fn.parameters[0]?.name;
  if (!first || !ts.isObjectBindingPattern(first)) return '';
  return first.elements.filter((e) => e.initializer).map((e) => `${e.name.getText(file)}=${plainOnly(e.initializer?.getText(file) ?? '')}`).join(', ');
};

export function readMarkup(source: string, fileName: string): Markup {
  const file = parse(source, fileName);
  const imports: Record<string, string> = {};
  const blocks: string[] = [];
  const kept: ts.Node[] = [];

  const component = (name: string, fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression): boolean => {
    const shows = /^[A-Z]/.test(name) ? showsOf(fn, file) : [];
    if (shows.length === 0) return false;
    const props = defaultsOf(fn, file);
    blocks.push(`component ${name}${props ? ` (${props})` : ''}\n${shows.map((s) => `${s.when ? `when ${s.when}:\n` : ''}${print(s.node, file)}`).join('\n')}`);
    kept.push(...shows.map((s) => s.node));
    return true;
  };
  const constant = (name: string, node: ts.Node): void => {
    const text = print(node, file);
    if (text.length <= MAX_CONSTANT && !PRIVATE.test(text) && (LOOKS.test(text) || LABELS.test(text))) blocks.push(`${name} = ${text}`);
  };
  /** Constants and components, at the top of a file or at the top of a component. */
  const statement = (s: ts.Node): void => {
    if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)) {
      const from = s.moduleSpecifier.text;
      const names = s.importClause?.namedBindings;
      if (s.importClause?.name) imports[s.importClause.name.text] = from;
      if (names && ts.isNamedImports(names)) names.elements.forEach((e) => { imports[e.name.text] = from; });
    } else if (ts.isFunctionDeclaration(s) && s.name) {
      if (component(s.name.text, s)) s.body?.statements.forEach(statement);
    } else if (ts.isExportAssignment(s)) {
      const fn = functionIn(s.expression);
      if (fn) component('Default', fn);
    } else if (ts.isVariableStatement(s)) {
      s.declarationList.declarations.forEach((d) => {
        const name = d.name.getText(file);
        const lazy = /import\(\s*['"]([^'"]+)['"]\s*\)/.exec(d.initializer?.getText(file) ?? '')?.[1];
        const fn = functionIn(d.initializer);
        if (lazy) imports[name] = lazy;
        else if (fn && component(name, fn)) {
          if (ts.isBlock(fn.body)) fn.body.statements.forEach(statement);
        } else if (d.initializer && !some(d.initializer, (n) => ts.isAwaitExpression(n)) && !/^\[/.test(name)) constant(name, d.initializer);
      });
    }
  };
  file.statements.forEach(statement);

  const uses: Record<string, number> = {};
  let heading = '';
  const count = (n: ts.Node): void => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(file);
      if (/^[A-Z]\w*$/.test(tag)) uses[tag] = (uses[tag] ?? 0) + 1;
    }
    if (!heading && ts.isJsxElement(n) && n.openingElement.tagName.getText(file) === 'h1') heading = n.children.filter(ts.isJsxText).map((t) => t.text).join(' ').replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    ts.forEachChild(n, count);
  };
  kept.forEach(count);
  // Icons in a menu's list are used too, though not as a tag.
  for (const name of Object.keys(imports)) if (!uses[name] && blocks.some((b) => new RegExp(`icon: ${name}\\b`).test(b))) uses[name] = 1;
  return { text: blocks.join('\n\n'), uses, imports, heading };
}

/** `<Route path="/x" element={<Guard><Page /></Guard>} />`: each path with the page inside its guards. */
export function routesOf(source: string): { path: string; component: string }[] {
  const file = parse(source, 'routes.tsx');
  const found: { path: string; component: string }[] = [];
  const innermost = (n: ts.Node): string => {
    if (ts.isJsxSelfClosingElement(n)) return n.tagName.getText(file);
    const inner = ts.isJsxElement(n) ? n.children.find((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) : undefined;
    return inner ? innermost(inner) : '';
  };
  const walk = (n: ts.Node): void => {
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText(file) === 'Route') {
      const value = (name: string): ts.JsxAttributeValue | undefined => n.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(file) === name)?.initializer;
      const path = value('path');
      const element = value('element');
      const component = element && ts.isJsxExpression(element) && element.expression ? innermost(element.expression) : '';
      if (path && ts.isStringLiteral(path) && path.text !== '*' && component && component !== 'Navigate') found.push({ path: path.text, component });
    }
    ts.forEachChild(n, walk);
  };
  walk(file);
  return found;
}
