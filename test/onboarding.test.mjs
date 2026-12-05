import test from 'node:test';

test('unconfigured onboarding workflow and review freshness example', async () => {
  await import('../examples/quickstart.mjs');
});

test('configured working-time and review example', async () => {
  await import('../examples/basic.mjs');
});

test('advanced valuation onboarding example', async () => {
  await import('../examples/valuation.mjs');
});

test('optional workforce extensions onboarding example', async () => {
  await import('../examples/workforce-extensions.mjs');
});

test('complete product workflow with leave, review errors and exact retry', async () => {
  await import('../examples/product-workflow.mjs');
});

test('caller-owned planning facts and staffing coverage example', async () => {
  await import('../examples/planning-checks.mjs');
});
