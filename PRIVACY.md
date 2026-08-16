# Privacy

Grok Bridge is a local MCP server. It contains no analytics, advertising, telemetry, or hosted backend operated by this project.

## Data flow

- The MCP client sends a delegated task and an absolute project directory to the local bridge process.
- The bridge starts the locally installed Grok Build executable.
- Grok Build may send prompts, selected project context, and tool results to xAI according to the Grok product, account, and privacy settings used on that machine.
- The bridge stores job requests, status, output, and bounded logs under `~/.grok/bridge` by default. Set `GROK_BRIDGE_HOME` to choose another local directory.

## Credentials

Credentials are not included in this repository. The bridge checks whether Grok's local OAuth file exists or whether `XAI_API_KEY` is present, but it does not copy either value into the repository or job metadata. Authentication is handled by the locally installed Grok CLI.

## User responsibility

Do not delegate secrets or data that you are not authorized to share with the configured Grok service. Review xAI's current privacy terms and your organization policies before using the bridge with sensitive projects.
