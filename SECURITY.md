# Security

This repository holds two programs: the MCP server of Agent Referee, and the gate (`gate/`), which stands between AI agents and the steps you don't want them to take on their own.

## Reporting a problem

Please report a weakness privately, not in a public issue: by e-mail to **hello@agentreferee.ai**. Say which version you used, what you did and what happened. A short script that shows it helps. Leave out real keys and tokens.

One person runs Agent Referee, and there is no bounty. You get an answer from that person, and the changelog names the fix, and you if you wish.

## Which versions get fixes

The newest release on npm. A fix comes as a new version; older ones aren't patched.

## What counts as a weakness of the gate

Any way for an agent that has to go through the gate to
- take a step on the owner-only list without a signed approval that fits it, or use one approval twice
- read the key of a step that the gate runs
- change or remove a line of the decision log without the chain, or an end point kept elsewhere, showing it
- mark work as done without the receipts that the policy asks for

What the gate can't do by itself is listed in [its guide](gate/README.md#what-the-gate-cant-do-alone). A better way to say or to close one of those limits is welcome too.

## If the key that signs receipts is ever exposed

The client's [security page](https://github.com/ccheez34/agent-referee-client/blob/main/SECURITY.md) says what happens then. The key that signs your approvals is your own: the gate's guide says how to replace it.
