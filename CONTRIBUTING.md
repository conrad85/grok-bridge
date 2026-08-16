# Contributing

Contributions are welcome. Keep changes focused, preserve the bridge's safety boundaries, and never include credentials, local paths, personal data, job logs, or Grok transcripts.

Before opening a pull request, run:

```bash
npm ci
npm run check
npm test
npm run audit:public
npm audit --audit-level=high
```

Tests that call a real Grok installation must use a disposable fixture project and must not contain private data.
