# Security policy

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository. Do not open a public issue containing credentials, private project data, exploit details, or user-identifying logs.

## Security model

Grok Bridge delegates local file and command access to another coding agent. Its sandbox settings and command denials reduce risk, but they cannot guarantee that every delegated action is safe. Use a version-controlled project, keep backups, inspect diffs, and run independent tests before accepting changes.

The bridge deliberately refuses filesystem-root working directories and broad publishing actions. It does not ask Grok to commit, push, publish, deploy, or create pull requests.

## Sensitive files

Never commit OAuth files, API keys, `.env` files, private keys, Grok job logs, or exported session transcripts. Run `npm run audit:public` before publishing changes.
