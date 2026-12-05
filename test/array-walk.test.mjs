import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

// Development-only guard: prefer a single explicit pass, not transient arrays.
const walks = new Set(['filter', 'map', 'flatMap', 'reduce', 'forEach', 'includes', 'sort']);

function method(call) {
  if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression))
    return call.expression.name.text;
}

function violations(source, name) {
  const tree = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const findings = [];
  function visit(node) {
    const called = method(node);
    if (called && walks.has(called)) {
      const receiver = node.expression.expression;
      const previous = method(receiver);
      if (
        (previous && walks.has(previous)) ||
        (called === 'includes' && ts.isArrayLiteralExpression(receiver))
      ) {
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        findings.push(name + ':' + (line + 1) + ' ' + (previous ?? 'array') + '.' + called);
      }
    }
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'Map' || node.expression.text === 'Set') &&
      node.arguments?.length
    ) {
      const previous = method(node.arguments[0]);
      if (previous && walks.has(previous)) {
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        findings.push(name + ':' + (line + 1) + ' ' + previous + ' -> ' + node.expression.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return findings;
}

test('array-walk guard identifies repeated traversals, not ordinary sorting or indexed reads', () => {
  assert.equal(
    violations('rows.filter(ok).map(to).sort(cmp); [1, 2].includes(x);', 'sample.ts').length,
    3,
  );
  assert.equal(
    violations('new Set(rows.map(to)); new Map(rows.map(pair));', 'sample.ts').length,
    2,
  );
  assert.deepEqual(
    violations(
      'for (const row of rows) out.push(row.id); out.sort(cmp); ids.has(id);',
      'sample.ts',
    ),
    [],
  );
});

test('runtime source avoids chained array walks and temporary array membership checks', () => {
  const sourceRoot = new URL('../src/', import.meta.url);
  const findings = [];
  function scan(directory, prefix) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = join(prefix, entry.name);
      if (entry.isDirectory()) scan(new URL(entry.name + '/', directory), name);
      else if (entry.isFile() && entry.name.endsWith('.ts')) {
        for (const finding of violations(
          readFileSync(new URL(entry.name, directory), 'utf8'),
          name,
        ))
          findings.push(finding);
      }
    }
  }
  scan(sourceRoot, 'src');
  assert.deepEqual(findings, []);
});
