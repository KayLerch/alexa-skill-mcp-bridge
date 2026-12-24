# Troubleshooting

## "I'm still starting up" every time I open the Alexa Skill

The launch hit a cold runtime: provisioning the microVM plus MCP `initialize` took longer than `turn.budgetMs`. The runtime keeps warming up after the Lambda gives up, so the second launch within `runtime.idleTimeoutMinutes` should greet you. If every launch is cold:

- Check the runtime logs (`/aws/bedrock-agentcore/...` in CloudWatch) for `warm-up failed`. The usual cause is an unreachable `mcp.url` from AWS (a tunnel that expired, a server on localhost). The line carries `causeCode` for a network error and `errorCode` for an answer from the server, such as the HTTP status; the server's own text is left out because it can repeat a token (D76).
- Run `npm run chat -- --remote` and send a few turns; the second one should be fast.

## "Still working on it" loops

After "Still working on it. Say "continue" in a moment." the next request of any kind fetches the
result the agent is still working on, and the user hears that result alone: the words they said
are not run as a new turn, because after "still working" they are most often "continue" or the
same answer again, which would otherwise reach the server twice (D72). Stop, cancel and "go home"
still cancel, and help answers without touching the result. If the result is still not ready
within the budget, the user hears the line again.

If that happens on every request, a turn runs past the budget every time. Look at the `run finished` log line for `elapsedMs`. Causes, in order of likelihood: a slow MCP tool, reasoning effort above `off`, a very long tool result (the model reads all of it), or a system prompt bloated by long server `instructions`. Use `npm run chat -- --debug` to see per-call timings.

## The question never gets an answer, or the tool call fails after a minute

Elicitation parks the `tools/call` stream between turns. Anything on the path can cut it:

- **The MCP SDK's default request timeout is 60 seconds** on the server side (`elicitInput`) and on the client side (`callTool`). The bridge's client waits up to 10 minutes; your server must pass a longer `timeout` to `elicitInput` too. The sample server uses 10 minutes.
- **Tunnels and proxies** (cloudflared quick tunnels, ALBs, API Gateway) drop idle streams. The example servers send an MCP `ping` every 15 seconds while it waits; do the same in yours. If it still drops, use a named cloudflared tunnel or a host with a longer idle timeout.
- **`elicitation.answerTimeoutSeconds`** (default 120) cancels the question on the bridge side; the server sees `action: cancel`.
- **`runtime.idleTimeoutMinutes`**: if the user walks away, the microVM and the parked promise are reclaimed together.

The runtime log says which one happened: `answer timeout`, `mcp transport closed`, or `elicitation aborted`.

## Free-text answers are not understood

Alexa only delivers free text through a carrier phrase. When the bridge asks a `text` question, answer with "the answer is …" or "it's …". Numbers and dates work bare. This is a limit of custom Alexa Skills, not of the bridge; Alexa+ add-ons receive the transcript directly.

## The generated interaction model fails validation

`npm run generate` enforces Alexa's rules it knows about (one `AMAZON.SearchQuery` slot per intent, carrier phrases, no digits). If the developer console still rejects the model, the usual culprits are an invocation name with punctuation or a single word, or an enum value that is not pronounceable. Fix the tool schema or add an override in `skill-package/overrides/<locale>.utterances.json`.

## "Model access failed" during deploy

Enable Amazon Nova 2 Lite in the Bedrock console for us-east-1 (Model access), then run `npm run check-model-access`. Cross-region inference profiles (`us.` prefix) also need the model enabled in the regions they route to.

## The deploy warns that the Lambda permission is open

Until `skill.id` is set, any Alexa Skill could invoke the Lambda (the ASK SDK also checks the application id once it is set). `npm run skill:deploy` writes your Alexa Skill id into `.env` as `BRIDGE_SKILL_ID`; run `npm run deploy` again to apply the lock.

## "runtimeSessionId" errors

The runtime session id must be at least 33 characters and contain no dots. The bridge uses a SHA-256 hex of the Alexa user id and the runtime version (64 characters). If you drive the runtime yourself, hash your ids with `hashId()` from `@alexa-mcp-bridge/core`.

## `npm install` fails with "Cannot read properties of null (reading 'edgesOut')"

An npm 10 resolver bug triggered by some peer-dependency sets. The repo pins versions that install cleanly; if you upgraded a dependency, try `npm install --legacy-peer-deps` to confirm, then pick a version that installs without it.

## An example server says its port is in use

Another program holds the port. `PORT=3940 npm run sample:start`, then set `BRIDGE_MCP_URL=http://localhost:3940/mcp` in `.env`.

## A commit was refused: "values that should not be in a public repo"

`npm run check:leaks` runs before every commit once you set `git config core.hooksPath .githooks`. It found your AWS account id, Alexa Skill id, MCP endpoint, a tunnel host, or credentials inside a URL in a staged file. Move the value to `.env` (see [config.md](config.md)), unstage the file, and commit again. `skill-package/skill.json` is the one file that legitimately holds your Lambda ARN locally (`npm run skill:deploy` writes it there, `npm run destroy` puts the placeholder back): keep that edit out of commits. If the hit really is a placeholder or an example, `git commit --no-verify` goes through.
