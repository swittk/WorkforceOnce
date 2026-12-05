import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../dist/index.js';
import { runWorkforceStoreConformance } from '../dist/conformance.js';
for (const guarantee of ['optimistic', 'atomic']) {
  test('canonical adapter conformance: ' + guarantee, async () => {
    let disposed = false;
    const result = await runWorkforceStoreConformance({
      createStore: () => createMemoryStore({ guarantee }),
      disposeStore: () => {
        disposed = true;
      },
    });
    assert.equal(result.guarantee, guarantee);
    assert.equal(result.passed.length, 8);
    assert.equal(disposed, true);
  });
}
test('canonical conformance detects an adapter ignoring a real selector and cleans up', async () => {
  const base = createMemoryStore();
  let disposed = false;
  await assert.rejects(
    runWorkforceStoreConformance({
      createStore: () => ({
        ...base,
        async read(scopeId, queries) {
          const changed = {};
          for (const [name, query] of Object.entries(queries))
            changed[name] = { ...query, personIds: undefined };
          return base.read(scopeId, changed);
        },
      }),
      disposeStore: () => {
        disposed = true;
      },
    }),
    /scope, selectors and keyset pages/,
  );
  assert.equal(disposed, true);
});
