# Changelog

## [0.39.0](https://github.com/xabierlameiro/next-leak/compare/v0.38.7...v0.39.0) (2026-12-31)


### Features

* **scan:** report DOMPurify on jsdom 27 and 28, and Sentry local variables ([#318](https://github.com/xabierlameiro/next-leak/issues/318)) ([643f420](https://github.com/xabierlameiro/next-leak/commit/643f420cd780d740cd88c327cffdcd2f3b963ffe))


### Bug Fixes

* say when RSS grows by itself on an inconclusive route ([#320](https://github.com/xabierlameiro/next-leak/issues/320)) ([671873e](https://github.com/xabierlameiro/next-leak/commit/671873e21b328ff2c31c3deb07fbc0a719778c81))

## [0.38.7](https://github.com/xabierlameiro/next-leak/compare/v0.38.6...v0.38.7) (2026-12-30)


### Bug Fixes

* judge rss pressure on peaks read without a heap snapshot ([#316](https://github.com/xabierlameiro/next-leak/issues/316)) ([c90f59a](https://github.com/xabierlameiro/next-leak/commit/c90f59a76950ddd04973720aa94fa10b659c0ddb))

## [0.38.6](https://github.com/xabierlameiro/next-leak/compare/v0.38.5...v0.38.6) (2026-12-28)


### Bug Fixes

* **bisect:** judge only the named route, and take v-prefixed versions ([#313](https://github.com/xabierlameiro/next-leak/issues/313)) ([4ccf0fb](https://github.com/xabierlameiro/next-leak/commit/4ccf0fba48d90e1a6d72653344071c271ca54099))
* **build:** keep attribution across volumes and see workers in narrow terminals ([#312](https://github.com/xabierlameiro/next-leak/issues/312)) ([cb432e7](https://github.com/xabierlameiro/next-leak/commit/cb432e720fe73c21e42a8fd82f8f0d785f6d53d9))
* copy the app into a bisect workspace that sits inside it ([#301](https://github.com/xabierlameiro/next-leak/issues/301)) ([cf46198](https://github.com/xabierlameiro/next-leak/commit/cf46198de551852e3effd276da099f830ac5745d))
* count external memory as retained in the rss pressure rule ([#305](https://github.com/xabierlameiro/next-leak/issues/305)) ([5f2a19d](https://github.com/xabierlameiro/next-leak/commit/5f2a19d95b3f80a53bf17aa5d2ce8caf805e1c41))
* give later passes the heap the first one needed ([#304](https://github.com/xabierlameiro/next-leak/issues/304)) ([a9e0d70](https://github.com/xabierlameiro/next-leak/commit/a9e0d70c750dad5f1de9a716c01c9595a6e5ca1a))
* keep a measured verdict when a later pass takes no measurement ([#303](https://github.com/xabierlameiro/next-leak/issues/303)) ([5e8110b](https://github.com/xabierlameiro/next-leak/commit/5e8110b63d44de4de00c2b262d3e1cccdd039926))
* keep two stores with alike entries as separate findings ([#309](https://github.com/xabierlameiro/next-leak/issues/309)) ([650b018](https://github.com/xabierlameiro/next-leak/commit/650b018bd2e7d0cb4e73a206d08d205faa30bf5a))
* look for paths when the app only answers with a redirect ([#306](https://github.com/xabierlameiro/next-leak/issues/306)) ([1790210](https://github.com/xabierlameiro/next-leak/commit/17902102c28274d91ba675c6d09900b38528f60f))
* report how a route was loaded, and clean up what a run leaves behind ([#314](https://github.com/xabierlameiro/next-leak/issues/314)) ([699c1c6](https://github.com/xabierlameiro/next-leak/commit/699c1c6668c002863b300aa349677ef4fa2282bb))
* request dev routes under the base path and attribute merged modules ([#315](https://github.com/xabierlameiro/next-leak/issues/315)) ([21f7abc](https://github.com/xabierlameiro/next-leak/commit/21f7abcf8ba99648d7f46b781f1278e65b5736f1))
* request the right paths under a base path, i18n and encoded slugs ([#311](https://github.com/xabierlameiro/next-leak/issues/311)) ([ad96730](https://github.com/xabierlameiro/next-leak/commit/ad96730cb36b0f2cfb267c22b1405e3727ee4133))
* say a build ran out of heap when it did so before any worker ([#308](https://github.com/xabierlameiro/next-leak/issues/308)) ([2e99965](https://github.com/xabierlameiro/next-leak/commit/2e999652b58ddad7a26bfbd68b442b62e4dd0d70))
* **scan:** cite a real case for module-collection-only-added ([#298](https://github.com/xabierlameiro/next-leak/issues/298)) ([9ddebe3](https://github.com/xabierlameiro/next-leak/commit/9ddebe3e0a465fba7c6a88baf695fd5a4b3bffc4))
* **scan:** fix missed files, wrong routes and matches that never reach the server ([#310](https://github.com/xabierlameiro/next-leak/issues/310)) ([59fd1f5](https://github.com/xabierlameiro/next-leak/commit/59fd1f55de43b5c6ed73dd5756902155b2c196c8))
* **scan:** read dist, build and out folders that hold app code ([#307](https://github.com/xabierlameiro/next-leak/issues/307)) ([5a77c1c](https://github.com/xabierlameiro/next-leak/commit/5a77c1c164e8c62dcd29e4f5ba3903b6376ee60a))
* vary the path of abandoned requests ([#300](https://github.com/xabierlameiro/next-leak/issues/300)) ([e71ea10](https://github.com/xabierlameiro/next-leak/commit/e71ea1021b8bdcad52f0292a60b016559c947560))

## [0.38.5](https://github.com/xabierlameiro/next-leak/compare/v0.38.4...v0.38.5) (2026-12-22)


### Bug Fixes

* confirm re-measured leaks and call a filled store stable ([#289](https://github.com/xabierlameiro/next-leak/issues/289)) ([b1e9292](https://github.com/xabierlameiro/next-leak/commit/b1e92923c29d3277f614997f9833b63dce2e0586))
* explain growth held by pending timers and drop side-effect causes ([#293](https://github.com/xabierlameiro/next-leak/issues/293)) ([6c59e5a](https://github.com/xabierlameiro/next-leak/commit/6c59e5a8c215556cacc1f5caee9ba2f1a5c645b2))

## [0.38.4](https://github.com/xabierlameiro/next-leak/compare/v0.38.3...v0.38.4) (2026-12-18)


### Bug Fixes

* show the RSS note on saturating routes too ([#278](https://github.com/xabierlameiro/next-leak/issues/278)) ([250a9d7](https://github.com/xabierlameiro/next-leak/commit/250a9d795b9017600425d70f681e54621f3c486d))

## [0.38.3](https://github.com/xabierlameiro/next-leak/compare/v0.38.2...v0.38.3) (2026-12-14)


### Bug Fixes

* name the dynamic route a URL selector belongs to ([#274](https://github.com/xabierlameiro/next-leak/issues/274)) ([c57e4ac](https://github.com/xabierlameiro/next-leak/commit/c57e4ac354345b6b1d27c7871c7c7293f75895c1))

## [0.38.2](https://github.com/xabierlameiro/next-leak/compare/v0.38.1...v0.38.2) (2026-12-14)


### Bug Fixes

* do not read a client-side rendering bailout as a failed render ([#272](https://github.com/xabierlameiro/next-leak/issues/272)) ([186923c](https://github.com/xabierlameiro/next-leak/commit/186923c213ecf3363ab72683297577cb65f57e39))

## [0.38.1](https://github.com/xabierlameiro/next-leak/compare/v0.38.0...v0.38.1) (2026-12-14)


### Bug Fixes

* **scan:** skip client code and removed listeners in listener-per-request ([#270](https://github.com/xabierlameiro/next-leak/issues/270)) ([2b20639](https://github.com/xabierlameiro/next-leak/commit/2b20639ef8fef7826ff445e99b233f61300993fb))

## [0.38.0](https://github.com/xabierlameiro/next-leak/compare/v0.37.0...v0.38.0) (2026-12-14)


### Features

* run next-leak scan on pull requests from the Action ([#268](https://github.com/xabierlameiro/next-leak/issues/268)) ([232c8cc](https://github.com/xabierlameiro/next-leak/commit/232c8ccbc041df016ba3eb29fa4cbe269ba77c3c))

## [0.37.0](https://github.com/xabierlameiro/next-leak/compare/v0.36.0...v0.37.0) (2026-12-14)


### Features

* add next-leak scan, a static check for retention patterns with a measured case ([#260](https://github.com/xabierlameiro/next-leak/issues/260)) ([08ec752](https://github.com/xabierlameiro/next-leak/commit/08ec75246b7759155e8f596d24177460dea260b4))

## [0.36.0](https://github.com/xabierlameiro/next-leak/compare/v0.35.0...v0.36.0) (2026-12-14)


### Features

* list the known causes whose Next version range includes the app ([#258](https://github.com/xabierlameiro/next-leak/issues/258)) ([76ffe3e](https://github.com/xabierlameiro/next-leak/commit/76ffe3e70baa1b6dc36b8a7f71758193b0a25dd1))

## [0.35.0](https://github.com/xabierlameiro/next-leak/compare/v0.34.0...v0.35.0) (2026-12-10)


### Features

* measure routes whose code did not change since the base run last ([#253](https://github.com/xabierlameiro/next-leak/issues/253)) ([8361693](https://github.com/xabierlameiro/next-leak/commit/8361693864bd86fdeb94a5bebb778ed08702149e))

## [0.34.0](https://github.com/xabierlameiro/next-leak/compare/v0.33.2...v0.34.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* give --quick and --ci runs a 30 minute budget and measure routes in order of value ([#237](https://github.com/xabierlameiro/next-leak/issues/237))

### Features

* classify how each route renders and order routes by where a leak is likeliest ([#234](https://github.com/xabierlameiro/next-leak/issues/234)) ([3d6e6bd](https://github.com/xabierlameiro/next-leak/commit/3d6e6bd3cdb77d8c9573dbe680de0e40640e647b))
* find paths for a dynamic route from other routes, links, the sitemap and redirects ([#236](https://github.com/xabierlameiro/next-leak/issues/236)) ([2d01ab6](https://github.com/xabierlameiro/next-leak/commit/2d01ab644312d3de2f0ba9dbe7f9ded044bd3e66))
* give --quick and --ci runs a 30 minute budget and measure routes in order of value ([#237](https://github.com/xabierlameiro/next-leak/issues/237)) ([8ede346](https://github.com/xabierlameiro/next-leak/commit/8ede346b9a84d45ca7c005ca29a89101c8abdf09))
* measure dynamic routes at paths the running app shows when no config names them ([#241](https://github.com/xabierlameiro/next-leak/issues/241)) ([83dc6f4](https://github.com/xabierlameiro/next-leak/commit/83dc6f495a20a87f15fe766b2a3694091b61ece4))
* probe every route once before measuring and stop with one cause when none answers ([#235](https://github.com/xabierlameiro/next-leak/issues/235)) ([a31a3b1](https://github.com/xabierlameiro/next-leak/commit/a31a3b1fe299f870ed5c213c618dae327d0a7087))
* **report:** report routes a run did not select and keep them out of comparisons ([#233](https://github.com/xabierlameiro/next-leak/issues/233)) ([fe39264](https://github.com/xabierlameiro/next-leak/commit/fe392644e76b4c6b4a4b6e6d6b4f48e121b86139))
* under a time budget give every route its first pass before any repetition ([#238](https://github.com/xabierlameiro/next-leak/issues/238)) ([7cd1798](https://github.com/xabierlameiro/next-leak/commit/7cd1798f8f1b948b547d9494a536b62fcac73b54))


### Bug Fixes

* hold the larger-heap pass of a route to the time budget like any first pass ([#247](https://github.com/xabierlameiro/next-leak/issues/247)) ([3e817de](https://github.com/xabierlameiro/next-leak/commit/3e817defb7b0406fc35ba8f9d1f7c12eb3fb8097))
* **load:** say the status and body a failing route answered instead of blaming the route ([#231](https://github.com/xabierlameiro/next-leak/issues/231)) ([43c15bc](https://github.com/xabierlameiro/next-leak/commit/43c15bce992d8506457dd3720e550310f9b118d6))
* **load:** start a slow revalidation-driven route at 10 connections and say why its load timed out ([#242](https://github.com/xabierlameiro/next-leak/issues/242)) ([1907d2e](https://github.com/xabierlameiro/next-leak/commit/1907d2e5f2c2de42e2c84149b38ffb276afc8d65))
* measure one static page per router first and keep first passes ahead of repetitions ([#246](https://github.com/xabierlameiro/next-leak/issues/246)) ([399124d](https://github.com/xabierlameiro/next-leak/commit/399124ddb3b10d8e52135e0a06cbab8986c1e37c))
* **preflight:** group redirects by destination and keep the report short when no route answers ([#240](https://github.com/xabierlameiro/next-leak/issues/240)) ([31813fd](https://github.com/xabierlameiro/next-leak/commit/31813fd7d4299258d643f9a9c75a5832da8e136d))
* quote the server error behind a failed render instead of only its digest ([#252](https://github.com/xabierlameiro/next-leak/issues/252)) ([276fe06](https://github.com/xabierlameiro/next-leak/commit/276fe0668262a2e326d84c4dfcc498f95713e94c))
* under a time budget measure a slow route after the others, not instead of them ([#245](https://github.com/xabierlameiro/next-leak/issues/245)) ([91a67dc](https://github.com/xabierlameiro/next-leak/commit/91a67dc8e24be01de47a597fe3a71f1f8fe08fba))
* word below-threshold growth, bare catch-alls, interrupts and heap-capped baselines ([#243](https://github.com/xabierlameiro/next-leak/issues/243)) ([d425c96](https://github.com/xabierlameiro/next-leak/commit/d425c96219134650028f7fff43e6e83df6733c6c))

## [0.33.2](https://github.com/xabierlameiro/next-leak/compare/v0.33.1...v0.33.2) (2026-12-09)


### Bug Fixes

* **analyze:** name no owner without --app instead of calling every finding framework ([#228](https://github.com/xabierlameiro/next-leak/issues/228)) ([1693bd8](https://github.com/xabierlameiro/next-leak/commit/1693bd8fb3e1ca4933d9f1a5efe713f8c405e01f))
* **trend:** do not read a noise dip as a stop that growth resumes after ([#229](https://github.com/xabierlameiro/next-leak/issues/229)) ([d9cc41f](https://github.com/xabierlameiro/next-leak/commit/d9cc41f1d34d5b5388928637e8816f702c8285c6))

## [0.33.1](https://github.com/xabierlameiro/next-leak/compare/v0.33.0...v0.33.1) (2026-12-08)


### Bug Fixes

* refuse a JSON body whose {n} stands where only a number parses ([#220](https://github.com/xabierlameiro/next-leak/issues/220)) ([b21d937](https://github.com/xabierlameiro/next-leak/commit/b21d937b0931608306f5f1696dd9104bc1299941))

## [0.33.0](https://github.com/xabierlameiro/next-leak/compare/v0.32.0...v0.33.0) (2026-12-08)


### Features

* measure a route with the method and body set in next-leak.config.json ([#218](https://github.com/xabierlameiro/next-leak/issues/218)) ([7832270](https://github.com/xabierlameiro/next-leak/commit/783227095a34aee7678dce5ccbd136680d25232c))

## [0.32.0](https://github.com/xabierlameiro/next-leak/compare/v0.31.1...v0.32.0) (2026-12-08)


### Features

* show a first run and the common options first in --help ([#209](https://github.com/xabierlameiro/next-leak/issues/209)) ([31c14f8](https://github.com/xabierlameiro/next-leak/commit/31c14f8aeb49016d172516ee77954b565c937b10))

## [0.31.1](https://github.com/xabierlameiro/next-leak/compare/v0.31.0...v0.31.1) (2026-12-08)


### Bug Fixes

* keep wide flags apart from their description in --help ([#203](https://github.com/xabierlameiro/next-leak/issues/203)) ([6a061e6](https://github.com/xabierlameiro/next-leak/commit/6a061e6681674422a6fffbb984c44a1eb2105c46))

## [0.31.0](https://github.com/xabierlameiro/next-leak/compare/v0.30.0...v0.31.0) (2026-12-08)


### Features

* report many small new objects of one kind as a single finding ([#197](https://github.com/xabierlameiro/next-leak/issues/197)) ([50e71aa](https://github.com/xabierlameiro/next-leak/commit/50e71aa94e7bdd3f7ffcef8162e162efa14b0666))


### Bug Fixes

* advise a lower --warmup when the baseline snapshot is the one too large to diff ([#198](https://github.com/xabierlameiro/next-leak/issues/198)) ([d727cc9](https://github.com/xabierlameiro/next-leak/commit/d727cc908650dcc79a40629e438cbd29b3c05e81))
* list findings by size across grown and new objects ([#199](https://github.com/xabierlameiro/next-leak/issues/199)) ([5b546ed](https://github.com/xabierlameiro/next-leak/commit/5b546ed8a6fb631b198d7dd0a956d1b038c1c274))

## [0.30.0](https://github.com/xabierlameiro/next-leak/compare/v0.29.2...v0.30.0) (2026-12-07)


### Features

* list rewrites to another origin and measure them when named ([#194](https://github.com/xabierlameiro/next-leak/issues/194)) ([099aa84](https://github.com/xabierlameiro/next-leak/commit/099aa84564b8b76868b78a94f7c3ef47f04d1fa4))


### Bug Fixes

* name the after() awaiter as a known cause, not the listeners it keeps alive ([#196](https://github.com/xabierlameiro/next-leak/issues/196)) ([33e70e3](https://github.com/xabierlameiro/next-leak/commit/33e70e3a1ba6eb69d286ffd713c361a9fe0f830e))

## [0.29.2](https://github.com/xabierlameiro/next-leak/compare/v0.29.1...v0.29.2) (2026-12-07)


### Bug Fixes

* report a route as not measured when its larger-heap pass fails ([#192](https://github.com/xabierlameiro/next-leak/issues/192)) ([07e8261](https://github.com/xabierlameiro/next-leak/commit/07e82613857c5f98d219fa8b6bbf557f5f761545))

## [0.29.1](https://github.com/xabierlameiro/next-leak/compare/v0.29.0...v0.29.1) (2026-12-07)


### Bug Fixes

* give the larger heap to a route that ran out of it on its slower pass ([#190](https://github.com/xabierlameiro/next-leak/issues/190)) ([32d2aab](https://github.com/xabierlameiro/next-leak/commit/32d2aab712e0cd72d76e0b7c123ae0b28526a94a))

## [0.29.0](https://github.com/xabierlameiro/next-leak/compare/v0.28.2...v0.29.0) (2026-12-06)


### Features

* measure a route again with a larger heap when its baseline left no room ([#187](https://github.com/xabierlameiro/next-leak/issues/187)) ([510f8e6](https://github.com/xabierlameiro/next-leak/commit/510f8e6e1e2008db163e5e8a9e739690f0e5bb88))


### Bug Fixes

* read peak pressure against the heap limit the route was measured under ([#189](https://github.com/xabierlameiro/next-leak/issues/189)) ([f5f8310](https://github.com/xabierlameiro/next-leak/commit/f5f8310cac99773bd018f13b529958f63ce8c4b9))

## [0.28.2](https://github.com/xabierlameiro/next-leak/compare/v0.28.1...v0.28.2) (2026-12-05)


### Bug Fixes

* skip routes that redirect while rendering, and name uncleared performance entries ([#184](https://github.com/xabierlameiro/next-leak/issues/184)) ([4cd8ce9](https://github.com/xabierlameiro/next-leak/commit/4cd8ce9e4132cb82cfdce3969bde55ea8f06411e))

## [0.28.1](https://github.com/xabierlameiro/next-leak/compare/v0.28.0...v0.28.1) (2026-12-04)


### Bug Fixes

* drop unused snapshots after each route and stop before the disk fills ([#182](https://github.com/xabierlameiro/next-leak/issues/182)) ([587807e](https://github.com/xabierlameiro/next-leak/commit/587807e5cd9b254c295ded54afaec8b91fd7df3d))

## [0.28.0](https://github.com/xabierlameiro/next-leak/compare/v0.27.0...v0.28.0) (2026-12-04)


### Features

* let one query entry cover every route under a prefix ([#180](https://github.com/xabierlameiro/next-leak/issues/180)) ([310e98b](https://github.com/xabierlameiro/next-leak/commit/310e98b1e9644846948432698450bbc0ce52f499))

## [0.27.0](https://github.com/xabierlameiro/next-leak/compare/v0.26.0...v0.27.0) (2026-12-04)


### Features

* measure a dynamic route on the paths the build prerendered ([#175](https://github.com/xabierlameiro/next-leak/issues/175)) ([8c57757](https://github.com/xabierlameiro/next-leak/commit/8c5775786f70504f94a8b708fb37be02470d7263))


### Bug Fixes

* request routes under basePath, and explain 400s and routes too slow for the load ([#179](https://github.com/xabierlameiro/next-leak/issues/179)) ([3138ae1](https://github.com/xabierlameiro/next-leak/commit/3138ae16d9cc60c1b60ca1edc9ec02feb08b0219))
* request trailingSlash apps with the slash, and skip paths prerendered as error pages ([#177](https://github.com/xabierlameiro/next-leak/issues/177)) ([afc4459](https://github.com/xabierlameiro/next-leak/commit/afc4459b3c22f04779ca8b1a1aff847c11054e7b))
* skip routes that want credentials or lack a GET handler, with the reason ([#178](https://github.com/xabierlameiro/next-leak/issues/178)) ([10aab7a](https://github.com/xabierlameiro/next-leak/commit/10aab7a65d3020a6a619ca9a31280f4de8e59a17))

## [0.26.0](https://github.com/xabierlameiro/next-leak/compare/v0.25.0...v0.26.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* runSchema is no longer exported; use parseRun.

### Features

* no runtime dependencies, and drop the runSchema export ([#174](https://github.com/xabierlameiro/next-leak/issues/174)) ([bc346a4](https://github.com/xabierlameiro/next-leak/commit/bc346a40d7e0eca6ddd65df5a863dac06fc42dfa))
* **signatures:** name the causes of [#84884](https://github.com/xabierlameiro/next-leak/issues/84884) and [#99335](https://github.com/xabierlameiro/next-leak/issues/99335) ([#172](https://github.com/xabierlameiro/next-leak/issues/172)) ([c7f2d83](https://github.com/xabierlameiro/next-leak/commit/c7f2d838dc2f7195678d8b0896eea8be824bc99c))

## [0.25.0](https://github.com/xabierlameiro/next-leak/compare/v0.24.0...v0.25.0) (2026-12-04)


### Features

* --ci preset and a versioned run.json contract ([#166](https://github.com/xabierlameiro/next-leak/issues/166)) ([ec85085](https://github.com/xabierlameiro/next-leak/commit/ec8508572311a78373868c4129fd8d1d9875d160))
* **signatures:** name the middleware timeout ids of [#95094](https://github.com/xabierlameiro/next-leak/issues/95094) ([#170](https://github.com/xabierlameiro/next-leak/issues/170)) ([86ea6fe](https://github.com/xabierlameiro/next-leak/commit/86ea6fe3b229ab86bfab70419f8d9c7ad270edac))


### Bug Fixes

* **compare:** a stable/saturating flip on the same growth is not a change ([#168](https://github.com/xabierlameiro/next-leak/issues/168)) ([3715ae5](https://github.com/xabierlameiro/next-leak/commit/3715ae54d2c8d59f8fab50449a7b627dc0ed211c))
* say why a heap snapshot could not be written ([#169](https://github.com/xabierlameiro/next-leak/issues/169)) ([91821bc](https://github.com/xabierlameiro/next-leak/commit/91821bc1aaf3975b41d97579c23f785f97746ec6))

## [0.24.0](https://github.com/xabierlameiro/next-leak/compare/v0.23.0...v0.24.0) (2026-12-03)


### Features

* **action:** self-check the runner on default branch runs ([#165](https://github.com/xabierlameiro/next-leak/issues/165)) ([927b480](https://github.com/xabierlameiro/next-leak/commit/927b480d50bbf5bcf5a2c57f985f37eb824ad8a5))


### Bug Fixes

* a long series is not acquitted by a noisy last third ([#161](https://github.com/xabierlameiro/next-leak/issues/161)) ([1910f8f](https://github.com/xabierlameiro/next-leak/commit/1910f8f024b0f26a9fd0d64c1f97a8f4ed12867e))
* discover a page prerendered per locale under its own path ([#163](https://github.com/xabierlameiro/next-leak/issues/163)) ([840239c](https://github.com/xabierlameiro/next-leak/commit/840239c9cfd1503b59e6377071579b3f15fb2bea))
* self-check noise came from its own server, and it ignored --quick ([#164](https://github.com/xabierlameiro/next-leak/issues/164)) ([5500455](https://github.com/xabierlameiro/next-leak/commit/5500455d08341bb3ec95a67fbcb7f4d40287da5d))

## [0.23.0](https://github.com/xabierlameiro/next-leak/compare/v0.22.0...v0.23.0) (2026-12-03)


### Features

* **compare:** refuse unlike base runs and fail only on regressions ([#158](https://github.com/xabierlameiro/next-leak/issues/158)) ([ff64a8f](https://github.com/xabierlameiro/next-leak/commit/ff64a8f398967ba97537692a56dcf51eaec0e364))

## [0.22.0](https://github.com/xabierlameiro/next-leak/compare/v0.21.0...v0.22.0) (2026-12-02)


### Features

* **action:** compare against the base branch and brand the comment ([#155](https://github.com/xabierlameiro/next-leak/issues/155)) ([6abf26f](https://github.com/xabierlameiro/next-leak/commit/6abf26f0be75648452a91fe8ccd3915fa3e2abee))

## [0.21.0](https://github.com/xabierlameiro/next-leak/compare/v0.20.0...v0.21.0) (2026-12-02)


### Features

* add a GitHub Action and a Markdown summary of the run ([#154](https://github.com/xabierlameiro/next-leak/issues/154)) ([7a4548c](https://github.com/xabierlameiro/next-leak/commit/7a4548ce19d666bcb606e0c1dd8898c1b75e8f86))
* attribute leaks in proxy.ts and flag culprits shared across routes ([#151](https://github.com/xabierlameiro/next-leak/issues/151)) ([ed40021](https://github.com/xabierlameiro/next-leak/commit/ed400218f6b1d24aab636f75a26f69a5c5785bc6))
* name the known causes of [#97938](https://github.com/xabierlameiro/next-leak/issues/97938) and [#99983](https://github.com/xabierlameiro/next-leak/issues/99983) ([#153](https://github.com/xabierlameiro/next-leak/issues/153)) ([2a4ca56](https://github.com/xabierlameiro/next-leak/commit/2a4ca5680ed7d36509b53bd64588595384fe1a23))

## [0.20.0](https://github.com/xabierlameiro/next-leak/compare/v0.19.0...v0.20.0) (2026-12-02)


### Features

* --fail-on exits 2 on chosen verdicts, --json prints run.json to stdout ([#145](https://github.com/xabierlameiro/next-leak/issues/145)) ([4da57fe](https://github.com/xabierlameiro/next-leak/commit/4da57fe0cc2325a150874bf225b8cee679df9819))
* --server measures an app with its own server file ([#148](https://github.com/xabierlameiro/next-leak/issues/148)) ([a7a5d49](https://github.com/xabierlameiro/next-leak/commit/a7a5d49058c6e4d38eb55d278fb170098da8253f))
* fail routes that answer 200 with a failed render ([#143](https://github.com/xabierlameiro/next-leak/issues/143)) ([51f8bf0](https://github.com/xabierlameiro/next-leak/commit/51f8bf041695970175ac775c210c942e4ad15267))
* known-cause signature for the use cache slab ([#100492](https://github.com/xabierlameiro/next-leak/issues/100492)) ([#147](https://github.com/xabierlameiro/next-leak/issues/147)) ([77dad72](https://github.com/xabierlameiro/next-leak/commit/77dad72888f6019cf7c5d0a21933ea0cacf09d73))
* name owners on webpack builds and on next dev ([#150](https://github.com/xabierlameiro/next-leak/issues/150)) ([c2ad2ec](https://github.com/xabierlameiro/next-leak/commit/c2ad2ec53498fa488948068016bbfa2d27ca6bdc))
* next-leak analyze diffs two snapshots taken elsewhere ([#146](https://github.com/xabierlameiro/next-leak/issues/146)) ([681af08](https://github.com/xabierlameiro/next-leak/commit/681af08b0408276210b129c229f37f3a243c28f7))
* next-leak dev --compile and --edits measure one dev server that stays up ([#149](https://github.com/xabierlameiro/next-leak/issues/149)) ([d189804](https://github.com/xabierlameiro/next-leak/commit/d1898042d0db070b48566b3b03bcda23ab37f0fb))

## [0.19.0](https://github.com/xabierlameiro/next-leak/compare/v0.18.0...v0.19.0) (2026-12-01)


### Features

* say what next-leak touches: hosts, capabilities, snapshots ([#140](https://github.com/xabierlameiro/next-leak/issues/140)) ([ae5727a](https://github.com/xabierlameiro/next-leak/commit/ae5727a53ce45e25fe6b19f71895e5dc2cdbffb7))


### Bug Fixes

* **security:** run zod jitless so no validator is compiled with new Function ([#142](https://github.com/xabierlameiro/next-leak/issues/142)) ([2c68451](https://github.com/xabierlameiro/next-leak/commit/2c6845105769e57a456a2ea9fc559ca16cfe1a6f))

## [0.18.0](https://github.com/xabierlameiro/next-leak/compare/v0.17.0...v0.18.0) (2026-12-01)


### Features

* **bisect:** narrow to canaries, bisect next dev and Node.js releases ([#138](https://github.com/xabierlameiro/next-leak/issues/138)) ([ce99db5](https://github.com/xabierlameiro/next-leak/commit/ce99db5d700c7fee1bf5de30fee5952005d565b4))

## [0.17.0](https://github.com/xabierlameiro/next-leak/compare/v0.16.0...v0.17.0) (2026-12-01)


### Features

* **bisect:** list the candidate pull requests in the range ([#136](https://github.com/xabierlameiro/next-leak/issues/136)) ([873adf0](https://github.com/xabierlameiro/next-leak/commit/873adf0df2ee305331a8f4cc77b893f001243c71))
* next-leak bisect, a plateau veto for long series, harness noise ([#134](https://github.com/xabierlameiro/next-leak/issues/134)) ([a62a470](https://github.com/xabierlameiro/next-leak/commit/a62a4706ce0aa90b1b3aa2759c7a661d7149a534))

## [0.16.0](https://github.com/xabierlameiro/next-leak/compare/v0.15.0...v0.16.0) (2026-11-28)


### Features

* settle acquitted stables and judge long series with Mann-Kendall ([#131](https://github.com/xabierlameiro/next-leak/issues/131)) ([a310f5f](https://github.com/xabierlameiro/next-leak/commit/a310f5f2ed6cadd16e4348b3f0c5d9fe8c905373))

## [0.15.0](https://github.com/xabierlameiro/next-leak/compare/v0.14.0...v0.15.0) (2026-11-26)


### Features

* calibration corpus, confirmation passes, run pacing, ISR cache cleanup ([#129](https://github.com/xabierlameiro/next-leak/issues/129)) ([2605a2c](https://github.com/xabierlameiro/next-leak/commit/2605a2c68748bad1cc6a449f87a0fda72815dc07))

## [0.14.0](https://github.com/xabierlameiro/next-leak/compare/v0.13.5...v0.14.0) (2026-11-25)


### Features

* build tree and cache warnings, borderline confirmation, specific findings, Node comparison ([53a6f63](https://github.com/xabierlameiro/next-leak/commit/53a6f639a98b673008259d020daa69ad9a58420f))
* **build:** report the whole process tree and Next's security stop ([c2e0658](https://github.com/xabierlameiro/next-leak/commit/c2e065810f21133e1864f5bbcd38a1dcf2b07db9))
* **build:** warn when a compiler cache may serve compilation ([aeb6c4b](https://github.com/xabierlameiro/next-leak/commit/aeb6c4b0508c3b3dd7973510bad50eeb52da3c97))
* **dev:** measure routes on next dev ([b661010](https://github.com/xabierlameiro/next-leak/commit/b6610109484e34d483669d9e84b9841974b43be3))
* **dev:** measure routes on next dev ([cf0962c](https://github.com/xabierlameiro/next-leak/commit/cf0962c415eb312d0d2ee2aebaea807f017e6c3b))
* **report:** lead with the most specific finding ([f9870a0](https://github.com/xabierlameiro/next-leak/commit/f9870a018fe158bfff6437301c66f1fc74a452e7))
* **runner:** confirm a borderline leak from a fresh server ([b0b2fc5](https://github.com/xabierlameiro/next-leak/commit/b0b2fc563bacc94d925fe509c0daf4b0daba6093))
* **runner:** run the measured server on chosen Node binaries ([d990da7](https://github.com/xabierlameiro/next-leak/commit/d990da754f36aa8b6f9211c481ff3d4987c4b217))

## [0.13.5](https://github.com/xabierlameiro/next-leak/compare/v0.13.4...v0.13.5) (2026-11-24)


### Bug Fixes

* autocannon 9, saturation at a budget, pressure wording, first-cycle step ([b0727bf](https://github.com/xabierlameiro/next-leak/commit/b0727bfecc346ca262e96541be71d10c2b128d17))
* **confidence:** flag a first-cycle step under any verdict ([9adf39b](https://github.com/xabierlameiro/next-leak/commit/9adf39bcce7b3c3799f7e6d66fa52722140923b8))
* **confidence:** warn when the first cycle retains what the verdict skips ([379ffce](https://github.com/xabierlameiro/next-leak/commit/379ffce95ba8410a7d251487b87f45cd17a38399))
* **deps:** bump autocannon to 9 and drop the uuid override ([16ababa](https://github.com/xabierlameiro/next-leak/commit/16ababaffe3bd1ac530a54028750879e7f7515b2))
* **report:** word a pressure verdict promoted from saturating ([0e43c6d](https://github.com/xabierlameiro/next-leak/commit/0e43c6d308282ede2f82ab2925534dd2ea35742b))
* **trend:** call a store that stops at its budget saturating ([22e1f49](https://github.com/xabierlameiro/next-leak/commit/22e1f49695cc44565bfbd3427c6e119faf799a2d))

## [0.13.4](https://github.com/xabierlameiro/next-leak/compare/v0.13.3...v0.13.4) (2026-10-25)


### Bug Fixes

* **security:** close the open code scanning and dependency alerts ([#120](https://github.com/xabierlameiro/next-leak/issues/120)) ([50dd198](https://github.com/xabierlameiro/next-leak/commit/50dd198e4b28970eda53bef476fd67454005cde9))

## [0.13.3](https://github.com/xabierlameiro/next-leak/compare/v0.13.2...v0.13.3) (2026-10-17)


### Bug Fixes

* **attribution:** name the default use cache handler's store ([bb23f0a](https://github.com/xabierlameiro/next-leak/commit/bb23f0adcbe59b6094da8162d2ec2e0d92dc9254))
* **attribution:** name the default use cache handler's store ([4f86e11](https://github.com/xabierlameiro/next-leak/commit/4f86e1129b9b4b545fe2d5a664a01b5073419406))

## [0.13.2](https://github.com/xabierlameiro/next-leak/compare/v0.13.1...v0.13.2) (2026-10-05)


### Bug Fixes

* **attribution:** count each byte once and name the shared cache controls ([dd52214](https://github.com/xabierlameiro/next-leak/commit/dd5221462edc0c8bbedb19104960f2f63a55a728))

## [0.13.1](https://github.com/xabierlameiro/next-leak/compare/v0.13.0...v0.13.1) (2026-10-01)


### Bug Fixes

* **config:** make the REPLACE-ME placeholder vary per request ([16dd678](https://github.com/xabierlameiro/next-leak/commit/16dd6788bd6ebea7f6352ef695ebf61e233183cc))
* **config:** make the REPLACE-ME placeholder vary per request ([7ede0cb](https://github.com/xabierlameiro/next-leak/commit/7ede0cbd847052145e37354d7891c7db5ba88863))
* **isr:** treat a template with nothing prerendered as served from the cache ([f4186ce](https://github.com/xabierlameiro/next-leak/commit/f4186ce6f0c66d84b045ab668acb9f3628a7ba83))
* **isr:** treat a template with nothing prerendered as served from the cache ([218b96f](https://github.com/xabierlameiro/next-leak/commit/218b96f6c718814386115a84e3e16e422edda8cc))
* **trend:** keep a leak that settles above the gate out of saturating ([0001e92](https://github.com/xabierlameiro/next-leak/commit/0001e929316294fad3a007a375e931f772c89f9a))
* **trend:** keep a leak that settles above the gate out of saturating ([60be189](https://github.com/xabierlameiro/next-leak/commit/60be1891ebbd147395aeb54d35736d501fdd5132))

## [0.13.0](https://github.com/xabierlameiro/next-leak/compare/v0.12.2...v0.13.0) (2026-09-27)


### ⚠ BREAKING CHANGES

* **control:** the control channel answers 403 without the `x-next-leak-token` header. Library callers pass `{ port, token }` where they passed a port: `RitualDeps.readMemory` takes a `ControlChannel`, and `LaunchedApp` carries `controlToken` next to `controlPort`.
* **cli:** `--attribute` on a run used to be ignored and now ends the command with an error. The option belongs to `next-leak build`; drop it from run commands.

### Bug Fixes

* **cli:** reject --attribute outside the build command ([#99](https://github.com/xabierlameiro/next-leak/issues/99)) ([a1cc1cf](https://github.com/xabierlameiro/next-leak/commit/a1cc1cfdafec28510e9fe44c5bbc13366148779e))
* **control:** require a per-run token on the control channel ([#102](https://github.com/xabierlameiro/next-leak/issues/102)) ([3f6aa5a](https://github.com/xabierlameiro/next-leak/commit/3f6aa5a46d0671948e36cd67d3cb5829b1522bc5))
* **issue-report:** keep package names and failure paths safe to publish ([#98](https://github.com/xabierlameiro/next-leak/issues/98)) ([7e669f1](https://github.com/xabierlameiro/next-leak/commit/7e669f1f304236ef07ecfb2c78098f9b46b5aa87))
* **pressure:** judge the regime per class, not by the highest reading ([#103](https://github.com/xabierlameiro/next-leak/issues/103)) ([554a81d](https://github.com/xabierlameiro/next-leak/commit/554a81de0f297dc184c1762af4378933abc1645c))
* **report:** keep the measured app's control characters off the terminal ([#101](https://github.com/xabierlameiro/next-leak/issues/101)) ([fd2611c](https://github.com/xabierlameiro/next-leak/commit/fd2611c3ab05e07ad02f75c61131dfbec72f8319))

## [0.12.2](https://github.com/xabierlameiro/next-leak/compare/v0.12.1...v0.12.2) (2026-09-27)


### Bug Fixes

* **attribution:** skip a sourcemap that does not decode instead of failing the run ([#96](https://github.com/xabierlameiro/next-leak/issues/96)) ([dc26a50](https://github.com/xabierlameiro/next-leak/commit/dc26a50390eeb9293bde205b490736b94204de28))
* **build:** report a lost attribution instead of omitting the section ([9572dd0](https://github.com/xabierlameiro/next-leak/commit/9572dd0da12424837ce766fda734147c7b8a0935))
* **report:** escape measured strings in the issue draft and drop the absolute path ([#97](https://github.com/xabierlameiro/next-leak/issues/97)) ([76376e8](https://github.com/xabierlameiro/next-leak/commit/76376e84e4d1262eb55db778a2673906b879fa04))
* **report:** say what the self-check seal proves, not that the run is right ([90a9b5b](https://github.com/xabierlameiro/next-leak/commit/90a9b5bac803cc9f39f5c98e3b975168304fcd2a))
* **report:** say when attribution is missing, not that nothing grew ([69c5cd9](https://github.com/xabierlameiro/next-leak/commit/69c5cd98b0df43f612cda055501064347b9879bc))
* **report:** say when evidence is missing instead of reporting no findings ([3da38ec](https://github.com/xabierlameiro/next-leak/commit/3da38ec52d3c06e30bea71dc556a52be87ab8b23))
* **trend:** stop calling a curve that decelerates into its own noise a leak ([8464642](https://github.com/xabierlameiro/next-leak/commit/84646424873c9d93ebb5c94cf5e26330e1395961))
* **trend:** stop calling a curve that decelerates into its own noise a leak ([d732276](https://github.com/xabierlameiro/next-leak/commit/d732276e83762febdb6b25e981179bd7c1c1bf4f))

## [0.12.1](https://github.com/xabierlameiro/next-leak/compare/v0.12.0...v0.12.1) (2026-09-24)


### Bug Fixes

* **report:** name the reason a verdict was withdrawn instead of blaming the run ([7bee8de](https://github.com/xabierlameiro/next-leak/commit/7bee8de523e51a8c946302cd212695c5b2df0d76))
* **report:** name the reason a verdict was withdrawn instead of blaming the run ([a75ffd0](https://github.com/xabierlameiro/next-leak/commit/a75ffd0ded4655f1590fe1ca71b1ce5ac9226bb4))

## [0.12.0](https://github.com/xabierlameiro/next-leak/compare/v0.11.3...v0.12.0) (2026-09-24)


### Features

* **control:** carry process identity and served requests on every sample ([2584bda](https://github.com/xabierlameiro/next-leak/commit/2584bda5b807977d9f8197544c9294692fd9dfd5))
* **verdict:** name the pressure a forced GC hides, so stable stops meaning safe ([#88](https://github.com/xabierlameiro/next-leak/issues/88)) ([7cc046b](https://github.com/xabierlameiro/next-leak/commit/7cc046b4decc6ada2714a58db5fda43e2b8566b3))


### Bug Fixes

* **confidence:** withhold the draft when an ISR route's growth may be its cache ([dcc1d95](https://github.com/xabierlameiro/next-leak/commit/dcc1d959254c1e4d0c0fe5c2c24c715db011db58))
* **isr:** stop driving revalidation when every key is new ([4f771af](https://github.com/xabierlameiro/next-leak/commit/4f771af2382af7e036ac93830b319bcddae30fc4))
* **ritual:** resolve load markers before the readiness probe asks ([fa3229e](https://github.com/xabierlameiro/next-leak/commit/fa3229eb8b80dc8f24d90fd96687dc08b5db3208))
* **runner:** measure the path users take, and withhold drafts the cache explains ([c554bea](https://github.com/xabierlameiro/next-leak/commit/c554beaa10e259239dbff7952a7d94cc579c525e))
* **runner:** refuse a route that mixes {n} and {n%N} across its params ([b8ad76a](https://github.com/xabierlameiro/next-leak/commit/b8ad76ac5a4bf93da077e80b53f74fb64e48adfe))
* **trend:** headline the faster memory when both carry the same verdict ([7dd83cb](https://github.com/xabierlameiro/next-leak/commit/7dd83cb54afcc507a3de746b1c7d2fd6a1571a88))

## [0.11.3](https://github.com/xabierlameiro/next-leak/compare/v0.11.2...v0.11.3) (2026-09-19)


### Bug Fixes

* **cli:** resolve a relative --output so the measured server finds it ([#83](https://github.com/xabierlameiro/next-leak/issues/83)) ([5bf3b94](https://github.com/xabierlameiro/next-leak/commit/5bf3b94a9210f49f242798b849583069dcb6aecc))
* **deps:** override @puppeteer/browsers to 3.x to drop vulnerable extract-zip ([#82](https://github.com/xabierlameiro/next-leak/issues/82)) ([a858dee](https://github.com/xabierlameiro/next-leak/commit/a858dee28fb455c6cca39c8fe32db7732b7b620d))

## [0.11.2](https://github.com/xabierlameiro/next-leak/compare/v0.11.1...v0.11.2) (2026-09-08)


### Bug Fixes

* stop calling a listening app dead, and wait on the measured route (thanks [@ucarno](https://github.com/ucarno)) ([#75](https://github.com/xabierlameiro/next-leak/issues/75)) ([352c88a](https://github.com/xabierlameiro/next-leak/commit/352c88a29b1c2eff1c8d753676cd22365612591e))

## [0.11.1](https://github.com/xabierlameiro/next-leak/compare/v0.11.0...v0.11.1) (2026-09-08)


### Bug Fixes

* measure a monorepo build where it is, and say why it never listened (thanks [@ucarno](https://github.com/ucarno)) ([#72](https://github.com/xabierlameiro/next-leak/issues/72)) ([fe61cf3](https://github.com/xabierlameiro/next-leak/commit/fe61cf37788443e07628ba25f976014996732e2f))

## [0.11.0](https://github.com/xabierlameiro/next-leak/compare/v0.10.1...v0.11.0) (2026-09-03)


### Features

* **cli:** add --repeat to judge a route across repeated runs ([aea8c42](https://github.com/xabierlameiro/next-leak/commit/aea8c42e698678150ab4c89fbc1604c2d6c3f549))
* **trend:** stop calling a saturated curve a leak, and repeat before judging ([c72b7c5](https://github.com/xabierlameiro/next-leak/commit/c72b7c577b26fc85dc600eb800c40c51af85517d))


### Bug Fixes

* **trend:** reach saturation when deceleration drops the tail below the gate ([e12fa48](https://github.com/xabierlameiro/next-leak/commit/e12fa48a4caf15f810aaeab3588578e5ce80b613))

## [0.10.1](https://github.com/xabierlameiro/next-leak/compare/v0.10.0...v0.10.1) (2026-09-01)


### Bug Fixes

* **control-client:** judge a snapshot wait by bytes on disk, not the clock ([5758aa6](https://github.com/xabierlameiro/next-leak/commit/5758aa6d0746c2da69c10886d55775ec7954c1d3))
* judge a snapshot wait by bytes on disk, not the clock ([b652944](https://github.com/xabierlameiro/next-leak/commit/b652944ef2d33b1ea0e896470292e247e11ac9d7))

## [0.10.0](https://github.com/xabierlameiro/next-leak/compare/v0.9.0...v0.10.0) (2026-08-28)


### Features

* **self-check:** prove the harness works before trusting a stable verdict ([91f4068](https://github.com/xabierlameiro/next-leak/commit/91f4068562cb6fc5f8b148ec6071fa7a667694e9))
* tell a filling cache from a leak, and prove the harness works ([147678e](https://github.com/xabierlameiro/next-leak/commit/147678e5bcc64f894f45a42de74745c7372b6531))
* **trend:** tell a filling cache from a leak ([284d539](https://github.com/xabierlameiro/next-leak/commit/284d539bef22fa7cb0d2635f60b17b56ce587348))


### Bug Fixes

* **build:** point the stripped-cap warning at NODE_OPTIONS ([133d9ba](https://github.com/xabierlameiro/next-leak/commit/133d9ba75297362cd06abc4eaf3bf9a6779d1d3d))
* **heap-diff:** judge a snapshot by what actually gets parsed ([825641b](https://github.com/xabierlameiro/next-leak/commit/825641ba8fc25c04beb2ff7c0d599bf41933f8ba))
* **heap-diff:** keep scanning past the first chunk to find edges ([319afda](https://github.com/xabierlameiro/next-leak/commit/319afdafa16d5b29afad895f4620ab9c9e2d03a3))

## [0.9.0](https://github.com/xabierlameiro/next-leak/compare/v0.8.0...v0.9.0) (2026-08-27)


### Features

* report what the build's own process reached ([9408302](https://github.com/xabierlameiro/next-leak/commit/94083021b00c780454d3587b734d3a172833397d))


### Bug Fixes

* never propose a sample value the build already prerendered ([18605bd](https://github.com/xabierlameiro/next-leak/commit/18605bde3ccac2b9971421021f36bc5dc02f0a1b))
* report a route that ran out of heap as a leak, not as a failed run ([15101b3](https://github.com/xabierlameiro/next-leak/commit/15101b39f0289f60f8266aa8509fcc3e9f896511))
* tell a closed param set apart from a broken route ([6c5c6c6](https://github.com/xabierlameiro/next-leak/commit/6c5c6c650240096bf21df1e99d309d4eb894f166))

## [0.8.0](https://github.com/xabierlameiro/next-leak/compare/v0.7.0...v0.8.0) (2026-08-19)


### Features

* say what a build's worker retains, not only that it retains ([7e6cd0a](https://github.com/xabierlameiro/next-leak/commit/7e6cd0a6e486cdef03a9137991df56cbe32b2c6a))

## [0.7.0](https://github.com/xabierlameiro/next-leak/compare/v0.6.0...v0.7.0) (2026-08-19)


### Features

* let a route cut its clients before the response starts ([#52](https://github.com/xabierlameiro/next-leak/issues/52)) ([76f6c97](https://github.com/xabierlameiro/next-leak/commit/76f6c97fd0842b01d8a2854c98cbabfc48df0b77))

## [0.6.0](https://github.com/xabierlameiro/next-leak/compare/v0.5.1...v0.6.0) (2026-08-18)


### Features

* a skipped route now prints the config that would measure it ([5e380b6](https://github.com/xabierlameiro/next-leak/commit/5e380b6235f7066d4ab465610513c0920c4a40b2))
* bounded key cardinality, so a run can revisit a fixed key set ([ea16c66](https://github.com/xabierlameiro/next-leak/commit/ea16c6650881e8103dd0659b91bc026b9e17fc44))
* drive ISR routes so the load reaches the render ([07402c7](https://github.com/xabierlameiro/next-leak/commit/07402c755d6d5dc8c6bad953ad57860058e4099a))
* measure the memory of a build, not just of a built server ([4a6942c](https://github.com/xabierlameiro/next-leak/commit/4a6942c5c55d2925437cdeedda6e35917de4e9b8))
* read what a process holds before collection, not only after it ([7358b83](https://github.com/xabierlameiro/next-leak/commit/7358b83adb87272ce9f1eb46aa37a5bcddd9513c))
* say how much of the app the run actually covered ([6505d0d](https://github.com/xabierlameiro/next-leak/commit/6505d0da75534dcc12c56e4c7106a082a68347bd))
* say when the baseline is carrying warm-up's memory ([2549101](https://github.com/xabierlameiro/next-leak/commit/2549101841e2e01e7279d3935e7f742e5c719d81))
* tell saturation apart from a route that is actually broken ([38d93b7](https://github.com/xabierlameiro/next-leak/commit/38d93b7acdc92692895cb86ab45990909fcc71ce))


### Bug Fixes

* key the unreclaimed note on the gap, not on a slope ([796e6ad](https://github.com/xabierlameiro/next-leak/commit/796e6ada18cb10d91a2d614cfbd5094f51a49c36))
* never lose a finished measurement to a snapshot that cannot be parsed ([9beb7bf](https://github.com/xabierlameiro/next-leak/commit/9beb7bfdd4206973be00038cce19e61da1488952))
* stop acquitting a route that oscillates while it climbs ([9ed18d2](https://github.com/xabierlameiro/next-leak/commit/9ed18d299979704bebe2a3b4c14547ff89577032))

## [0.5.1](https://github.com/xabierlameiro/next-leak/compare/v0.5.0...v0.5.1) (2026-07-26)


### Bug Fixes

* keep both ends of the measured process's stderr, not just the tail ([#44](https://github.com/xabierlameiro/next-leak/issues/44)) ([254384b](https://github.com/xabierlameiro/next-leak/commit/254384b7db242455a682870572f6d336d39b32ed))

## [0.5.0](https://github.com/xabierlameiro/next-leak/compare/v0.4.3...v0.5.0) (2026-07-26)


### ⚠ BREAKING CHANGES

* LoadPhaseOptions (exported from the package root) no longer accepts abandonAfterMs; callers get a type error instead of whole-second, pre-first-byte behaviour. The CLI and the next-leak.config.json knob are unchanged.

### Code Refactoring

* remove the legacy autocannon-timeout abandon path from the load phase ([#41](https://github.com/xabierlameiro/next-leak/issues/41)) ([77a129c](https://github.com/xabierlameiro/next-leak/commit/77a129c17808a9829da838a1211a1e0226f634c7))

## [0.4.3](https://github.com/xabierlameiro/next-leak/compare/v0.4.2...v0.4.3) (2026-07-26)


### Bug Fixes

* own the control channel's deadlines instead of inheriting undici's ([#35](https://github.com/xabierlameiro/next-leak/issues/35)) ([44e2332](https://github.com/xabierlameiro/next-leak/commit/44e2332f748b6f2f15be3d0d5cab67904734e185))

## [0.4.2](https://github.com/xabierlameiro/next-leak/compare/v0.4.1...v0.4.2) (2026-07-26)


### Bug Fixes

* keep the first pass when a re-measurement dies, and honour Ctrl+C between passes ([#33](https://github.com/xabierlameiro/next-leak/issues/33)) ([567e0d1](https://github.com/xabierlameiro/next-leak/commit/567e0d1f786847959c7655596114515015c09de4))

## [0.4.1](https://github.com/xabierlameiro/next-leak/compare/v0.4.0...v0.4.1) (2026-07-26)


### Bug Fixes

* stop calling healthy routes leaks, and answer the ones it cannot call ([#31](https://github.com/xabierlameiro/next-leak/issues/31)) ([b90f474](https://github.com/xabierlameiro/next-leak/commit/b90f474cc20c2738bfe7965bc7d897ac886de580))

## [0.4.0](https://github.com/xabierlameiro/next-leak/compare/v0.3.0...v0.4.0) (2026-07-26)


### ⚠ BREAKING CHANGES

* the same `abandonAfterMs` value produces different traffic, so runs recorded before this change are not comparable with runs after it.

### Bug Fixes

* start the abandon deadline at the first byte, not at the request ([#29](https://github.com/xabierlameiro/next-leak/issues/29)) ([bcc8c8d](https://github.com/xabierlameiro/next-leak/commit/bcc8c8d23947a9928c11adb93549237219677b8c))

## [0.3.0](https://github.com/xabierlameiro/next-leak/compare/v0.2.0...v0.3.0) (2026-07-25)


### Features

* report peak memory under load and let the run set the heap limit ([#26](https://github.com/xabierlameiro/next-leak/issues/26)) ([cc1e59f](https://github.com/xabierlameiro/next-leak/commit/cc1e59f8f65c1ca1ca72d65affc001effd71a307))

## [0.2.0](https://github.com/xabierlameiro/next-leak/compare/v0.1.3...v0.2.0) (2026-07-25)


### ⚠ BREAKING CHANGES

* verdicts are not comparable across versions. Runs measured before this change used a fixed 256 KiB per-cycle gate and a 3-cycle default; a route reported `stable` by an earlier version may report `leak` here, and the reverse. Re-measure rather than comparing old reports to new ones.

### Features

* scale the leak threshold with load and make the measurement regime explicit ([#21](https://github.com/xabierlameiro/next-leak/issues/21)) ([ecb8182](https://github.com/xabierlameiro/next-leak/commit/ecb818286b897c9e373a8dddf019f0778c3eafd2))


### Bug Fixes

* keep release tags on the v0.1.3 convention the repo already published ([#25](https://github.com/xabierlameiro/next-leak/issues/25)) ([3ab70c7](https://github.com/xabierlameiro/next-leak/commit/3ab70c770ec8fbfb573bb8ae722ab3e93c988273))

## [0.1.3](https://github.com/xabierlameiro/next-leak/compare/v0.1.2...v0.1.3) (2026-07-22)


### Bug Fixes

* announce a duration range and stop measuring static asset routes ([#11](https://github.com/xabierlameiro/next-leak/issues/11)) ([133b8ca](https://github.com/xabierlameiro/next-leak/commit/133b8ca92c18158d2650a927590f79c5c6dc784a))
* clear remaining sonar findings and dev dependency advisories ([d87c834](https://github.com/xabierlameiro/next-leak/commit/d87c834251993f647ccd9a9ff28774ae51dba86d))

## [0.1.2](https://github.com/xabierlameiro/next-leak/compare/v0.1.1...v0.1.2) (2026-07-21)


### Bug Fixes

* remove race in abandonment test that flaked under CI load ([5dae0f8](https://github.com/xabierlameiro/next-leak/commit/5dae0f8c6995dc9274e4b87f8b0a19c0338957e8))
* use setup-node v6 and npm 11.5+ for trusted publishing ([dcccaf8](https://github.com/xabierlameiro/next-leak/commit/dcccaf801d78665bc5b2d15f8538793f1f08fad4))

## [0.1.1](https://github.com/xabierlameiro/next-leak/compare/v0.1.0...v0.1.1) (2026-07-21)


### Bug Fixes

* bundle autocannon so consumers get the patched dependency tree ([c378e55](https://github.com/xabierlameiro/next-leak/commit/c378e5502a7cc0f71ce927800bdf0cebf50b1cce))
* sync lockfile with autocannon moved to devDependencies ([bfdd4f7](https://github.com/xabierlameiro/next-leak/commit/bfdd4f7b9090d487a5174d4cd021f6acdc334d99))
