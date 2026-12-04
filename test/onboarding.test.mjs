import test from 'node:test';

test('unconfigured onboarding workflow and review freshness example', async () => {
  await import('../examples/quickstart.mjs');
});

test('configured working-time and review example', async () => {
  await import('../examples/basic.mjs');
});
