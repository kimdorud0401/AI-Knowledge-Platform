import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const source = readdirSync(new URL('.', import.meta.url), { recursive: true }).map(String)
  .filter((file) => file.endsWith('.tsx'))
  .map((file) => readFileSync(new URL(file.replaceAll('\\', '/'), import.meta.url), 'utf8')).join('\n');
const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const sourceFile = ts.createSourceFile('main.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function tagName(node: ts.JsxOpeningLikeElement | ts.JsxOpeningElement): string {
  return node.tagName.getText(sourceFile);
}

function hasAttribute(node: ts.JsxOpeningLikeElement | ts.JsxOpeningElement, name: string): boolean {
  return node.attributes.properties.some((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === name);
}

function hasAccessibleText(node: ts.JsxElement): boolean {
  return node.children.some((child) => {
    if (ts.isJsxText(child)) return child.text.trim().length > 0;
    if (ts.isJsxExpression(child)) return Boolean(child.expression);
    if (ts.isJsxElement(child)) return hasAccessibleText(child);
    return false;
  });
}

function collectElements(tag: string): Array<ts.JsxElement | ts.JsxSelfClosingElement> {
  const matches: Array<ts.JsxElement | ts.JsxSelfClosingElement> = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && tagName(node.openingElement) === tag) matches.push(node);
    if (ts.isJsxSelfClosingElement(node) && tagName(node) === tag) matches.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return matches;
}

function openingElement(node: ts.JsxElement | ts.JsxSelfClosingElement): ts.JsxOpeningLikeElement {
  return ts.isJsxElement(node) ? node.openingElement : node;
}

describe('portal accessibility source contract', () => {
  it('EXP-011 NFR-018 gives every button and input an accessible name', () => {
    const unnamedButtons = collectElements('button').filter((node) => {
      const opening = openingElement(node);
      const namedByAria = hasAttribute(opening, 'aria-label') || hasAttribute(opening, 'aria-labelledby');
      return !namedByAria && (!ts.isJsxElement(node) || !hasAccessibleText(node));
    });
    const unnamedInputs = collectElements('input').filter((node) => {
      const opening = openingElement(node);
      const hidden = opening.attributes.properties.some((attribute) => ts.isJsxAttribute(attribute)
        && attribute.name.getText(sourceFile) === 'type' && attribute.initializer
        && ts.isStringLiteral(attribute.initializer) && attribute.initializer.text === 'hidden');
      if (hidden) return false;
      let parent: ts.Node | undefined = node.parent;
      while (parent) {
        if (ts.isJsxElement(parent) && tagName(parent.openingElement) === 'label' && hasAccessibleText(parent)) return false;
        parent = parent.parent;
      }
      return !hasAttribute(opening, 'aria-label') && !hasAttribute(opening, 'aria-labelledby');
    });

    expect(collectElements('button').length).toBeGreaterThan(0);
    expect(unnamedButtons.map((node) => node.getText(sourceFile))).toEqual([]);
    expect(unnamedInputs.map((node) => node.getText(sourceFile))).toEqual([]);
  });

  it('EXP-011 NFR-018 provides skip navigation, semantic tabs and list roles', () => {
    expect(source).toContain('className="skip-link" href="#main-content"');
    expect(source).toContain('<main id="main-content" tabIndex={-1}>');
    expect(source.match(/role="tablist"/g)?.length).toBeGreaterThanOrEqual(4);
    expect(source.match(/role="tabpanel"/g)?.length).toBe(source.match(/role="tablist"/g)?.length);
    expect(source.match(/role="tab"/g)?.length).toBeGreaterThanOrEqual(3);
    expect(source.match(/aria-selected=/g)?.length).toBeGreaterThanOrEqual(3);
    expect(source).not.toMatch(/<div[^>]+role="tab"/);
    expect(source).toContain('role="list"');
    expect(source).toContain('role="listitem"');
  });

  it('EXP-011 NFR-018 hides decorative icons and keeps keyboard focus visible', () => {
    expect(source).toContain('<Icon aria-hidden="true" focusable="false"');
    expect(source).toContain('role="group" aria-label="대화형 지식 그래프"');
    expect(source).toContain("event.key === 'Enter' || event.key === ' '");
    expect(styles).toContain('.skip-link:focus');
    expect(styles).toMatch(/:focus-visible[^{}]*\{[^{}]*outline:\s*3px solid #3558f0/);
    expect(styles).not.toMatch(/outline:\s*(?:0|none)\b/);
  });
});
