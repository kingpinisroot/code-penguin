<!-- Security vulnerability? Do not open a public PR. See SECURITY.md. -->

## Summary and motivation

<!-- What changes, and why? -->

## Linked issues

<!-- For example: Closes #123 -->

## Type of change

- [ ] Bug fix
- [ ] Feature
- [ ] Refactoring or TypeScript migration
- [ ] Documentation
- [ ] Build, packaging or tooling

## Verification

<!-- Tick what you ran. List failed or skipped tests. -->

- [ ] `npm run typecheck`
- [ ] `npm run build`
- [ ] `npm test -- --test-reporter=dot`
- [ ] UI touched: affected browser tests with `PENGUIN_TEST_BROWSER`, one at a time
- [ ] Package contents touched: `npm pack --dry-run --ignore-scripts`

## Code checklist

- [ ] New application modules are `.ts` or `.tsx`, without `any`
- [ ] Modules stay focused (about 15–35 KB), and no feature was added to a file over 50 KB without extracting a module first
- [ ] Behavior changes have tests
- [ ] No unrelated edits, credentials, `dist/` or `.local/` files

## Screenshots

<!-- Required for visible desktop changes. Otherwise remove this section. -->
