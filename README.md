# @bitsentry/connector-posthog

BitSentry code connector for PostHog projects and event queries.

## Install

In BitSentry Desktop, open **Installed connectors** in the settings and press
**Install connector**. You can also use the command line:

```sh
bitsentry connector install posthog
```

Both download `posthog.connector.js` from the
[releases of this repository](https://github.com/bitsentry-ai/bitsentry-connector-posthog/releases)
and check it against the checksum in the BitSentry connector index.

## Local development

```sh
pnpm install --ignore-workspace
pnpm run format
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
```

## License

Apache-2.0
