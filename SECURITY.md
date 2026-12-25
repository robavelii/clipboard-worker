# Reporting a security problem

Please don't open a public issue for a security problem. Report it privately on GitHub: open the [Security tab](https://github.com/robavelii/clipboard-worker/security) and choose **Report a vulnerability**.

Please include:

- what an attacker could do, and what they would need to start with
- the steps to reproduce it, or a small proof of concept
- the version (`clipsync --version`), the platform, and whether the server is clip.rfh.et or your own

You will get an answer in the report itself, and credit in the release notes if you want it.

## What is covered

The code in this repository: the agent and command line, the server, the web app, the tray app, the installers and the release process. The latest release and `main` are supported. Fixes go into a new release, not into older ones.

When testing, use your own account or your own server ([self-hosting](https://clip.rfh.et/docs/self-host) takes a few minutes). Please don't touch other people's data, and don't run load tests against clip.rfh.et.

## What to know first

The [security model](https://clip.rfh.et/docs/security) says what ClipSync protects against and what it doesn't. A limit listed there is known, but a way to make it worse is worth reporting.
