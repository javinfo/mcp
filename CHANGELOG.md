

# [0.8.0](https://github.com/javinfo/mcp/compare/0.7.2...0.8.0) (2026-11-28)


### Bug Fixes

* **endpoints:** address tools via ?q= and keep big answers on disk ([f0e4a88](https://github.com/javinfo/mcp/commit/f0e4a88d71da51e330f43bfb427f485d0daff895))
* **endpoints:** confine artifact writes, map windowDays, and fix calendar spill ([517d750](https://github.com/javinfo/mcp/commit/517d750534ddae8f41dcd18101f30d68cb05e8fc))


### Features

* add discovery, analytics and resolve tools ([242ec96](https://github.com/javinfo/mcp/commit/242ec964fa8165678db7249b525502e144f95b53))

## [0.7.2](https://github.com/javinfo/mcp/compare/0.7.1...0.7.2) (2026-09-22)


### Bug Fixes

* **search:** allow total in javinfo-search output schema ([76a1e83](https://github.com/javinfo/mcp/commit/76a1e836af7925156c5902d0bd0a570630e815e6))

## [0.7.1](https://github.com/javinfo/mcp/compare/0.7.0...0.7.1) (2026-08-25)


### Bug Fixes

* **version:** read version from package.json instead of hardcoding ([adc5ceb](https://github.com/javinfo/mcp/commit/adc5ceb333e12a9aa5da3037d4d9e094447bb5e1))

# [0.7.0](https://github.com/javinfo/mcp/compare/0.6.2...0.7.0) (2026-08-25)


### Features

* **api:** send app attribution headers on javinfo calls ([38c76d4](https://github.com/javinfo/mcp/commit/38c76d483b21f024f598101812bc0c7857fee8eb))

## [0.6.2](https://github.com/javinfo/mcp/compare/0.6.1...0.6.2) (2026-08-07)

## [0.6.1](https://github.com/javinfo/mcp/compare/0.6.0...0.6.1) (2026-08-07)

# [0.6.0](https://github.com/javinfo/mcp/compare/0.4.0...0.6.0) (2026-08-07)


### Features

* add javinfo-open and shared CLI config auth ([e5dc6ed](https://github.com/javinfo/mcp/commit/e5dc6ed7496a40d89e317c43f0e0591d99ba7932))
* add javinfo-serve and improve open agent guidance ([877d7c5](https://github.com/javinfo/mcp/commit/877d7c5dca3b8ebfeafbd5d04949fab3a96dee8d))

# [0.4.0](https://github.com/javinfo/mcp/compare/0.3.2...0.4.0) (2026-07-16)


### Features

* update MCP for javinfo v2 API ([c084b76](https://github.com/javinfo/mcp/commit/c084b76737b011f90ea317af1cb38bc73d4a589f))

## [0.3.2](https://github.com/javinfo/mcp/compare/0.3.1...0.3.2) (2026-07-07)


### Bug Fixes

* always start server; drop entry guard that broke npx ([bfc9c93](https://github.com/javinfo/mcp/commit/bfc9c936f1ea89faaf1b28a12fe9afb962990444))

## [0.3.1](https://github.com/javinfo/mcp/compare/0.3.0...0.3.1) (2026-07-07)


### Bug Fixes

* run server when launched via bin symlink (npx/global) ([5724176](https://github.com/javinfo/mcp/commit/57241766c8979980fc8053e5b522132a6e67ab1d))

# 0.3.0 (2026-07-07)


### Bug Fixes

* add git identity step for CI runner ([442a13e](https://github.com/javinfo/mcp/commit/442a13eae7efc45ababe3da7ab63285cbacf53a1))
* scope providers enum per tool ([23a5cc4](https://github.com/javinfo/mcp/commit/23a5cc4b9b40e7747c75d1b51fd49ebc7bbbe7fb))


### Features

* harden javinfo MCP tools to best practices ([1661b7f](https://github.com/javinfo/mcp/commit/1661b7fb6529bada63e1d234eb0ad3c6fc258532))
* implement javinfo stdio MCP server ([61bb82d](https://github.com/javinfo/mcp/commit/61bb82dde1904a105487a85c272cacf941d12e3a))
