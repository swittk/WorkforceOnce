# Development

Read SCOPE.md, DOMAIN.md and API.md before changing the contract. Use SKILL.md for integration guidance and ARCHITECTURE.md to locate implementation ownership. Keep one current prerelease contract. Fix in-scope defects without expanding the domain.

Use immutable typed plain data, explicit domain validation, straight loops, bounded indexed reads and a single calculation path. Avoid defensive copies and exotic-object machinery for nonconforming callers. Enforce domain correctness, concurrency and historical evidence. Prefer explicit single-pass loops and indexed membership checks. The development-only array-walk test rejects repeated traversal chains and avoidable intermediate collections; do not split a chain into separate statements just to bypass it.

Use synthetic fixtures and generic documentation. Never copy private consumer source or operational material. Keep development logs outside Git.

Use runtime-neutral ES2022 and Intl APIs; verify Node 18 compatibility and browser execution. Node-only APIs belong in development tooling. Preserve master as stable source; proposals target premaster. Licensing is undecided and package publication is disabled.

Keep optimistic persistence the default: ordinary indexed reads, record/key-local writes and resumable commands. Optional atomic command publication uses the same ordered plan and invariants. Do not require scope generations, coherent database snapshots, or multi-record transactions for ordinary consumers.
