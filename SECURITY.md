# Security policy

OpenVScan reviews untrusted code, so security reports are taken seriously and handled first.

## Reporting a vulnerability

Please **don't** open a public issue. Report it privately through GitHub: on this repository, go to **Security → Report a vulnerability** ([direct link](https://github.com/Buddhsen-tripathi/openvscan/security/advisories/new)).

Please include:

- what an attacker can do, and what they need first (an account, a pull request on a connected repository, nothing at all),
- steps or a proof of concept,
- whether it affects the hosted version at openvscan.com, a self-hosted deployment, or both.

You'll get an acknowledgement within a few days. Once a fix is out, you'll be credited in the advisory unless you'd rather not be.

## In scope

- Escaping the review sandbox, or reaching hosts its egress policy doesn't allow
- Getting a credential, GitHub token or another user's data out of OpenVScan
- Making a review post something to GitHub that OpenVScan didn't intend, or pass a pull request it should have failed
- Authentication, session and access-control flaws in the web app, the webhook or the MCP server

## Out of scope

- Findings that the bundled scanners miss or get wrong. Those belong upstream, or in a regular issue if OpenVScan's handling is at fault.
- An AI review's verdict on a finding. That's a quality issue, not a vulnerability, unless it lets a pull request bypass the rules in the [security model](https://openvscan.com/docs/security-model).
- Denial of service through volume, and reports from automated scanners without a demonstrated impact

## Supported versions

Fixes go into `main`, and the hosted version runs the latest `main`. Self-hosters should redeploy from it.
