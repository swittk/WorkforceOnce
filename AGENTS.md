# Development

Read SCOPE.md, DOMAIN.md and API.md before changing the contract. Keep one current prerelease contract. Fix in-scope defects without expanding the domain.

Use immutable typed plain data, explicit domain validation, straight loops, bounded indexed reads and a single calculation path. Avoid defensive copies and exotic-object machinery for nonconforming callers. Enforce domain correctness, concurrency and historical evidence.

Use synthetic fixtures and generic documentation. Never copy private consumer source or operational material. Keep development logs outside Git.

Target Node 18 and later. Preserve master as stable source; proposals target premaster. Licensing is undecided and package publication is disabled.
