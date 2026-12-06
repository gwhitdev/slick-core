# Contributing to Slick

Thanks for helping! Bug reports, ideas and pull requests are all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Security problems: please use [private vulnerability reporting](https://github.com/gwhitdev/slick-core/security/advisories/new), not a public issue.

## Contributor License Agreement

Before we can merge your first pull request, you need to sign the
[Contributor License Agreement](CLA.md). It's a one-time step: a bot comments on
your pull request, and you sign by replying with:

> I have read the CLA Document and I hereby sign the CLA

You keep the copyright in your work. The CLA lets the project be distributed under
other licences in future, including commercial ones, which helps keep Slick
sustainable while the core stays open source under Apache-2.0.

## Making a change

```sh
npm install
npm run lint        # `npm run format` fixes what it can
npm run typecheck
npm test
```

- Add or update tests with your change. The Worker is developed test-first.
- Keep pull requests focused: one change per pull request.
- Describe what changed and why in the pull request.
