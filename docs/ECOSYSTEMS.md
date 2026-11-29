# Ecosystem adapters

The config's `components` key lets the plan read a repository's component graph from its own manifests in more languages than JavaScript. Each ecosystem has an adapter (`src/adapters/`). It finds the components, the dependencies between them and their conventional commands. A job then selects components by name, in its `workspaces` list, the way it selects package workspaces.

```json
{
  "components": ["node", { "adapter": "python", "include": ["tools/*"] }, "go", "rust", "jvm"],
  "jobs": {
    "test-api": { "workspaces": ["acme-api"] },
    "test-server": { "workspaces": ["example.com/acme/server"] },
    "test-rest": { "workspaces": ["*"] }
  }
}
```

An entry is an adapter id, or `{ "adapter": "<id>", "include": [patterns] }`. `include` adds directories the ecosystem's own manifests don't list, such as a Poetry project that isn't in a workspace. A pattern is a directory (`tools/report`), `*` segments (`tools/*`, `libs/py-*`) or a final `**` (`libs/**`, the directory and everything below it). Anything else is a config error. Each adapter may be listed once. Without the key, the plan reads as before: `workspaces` keeps its meaning, and a config may use both.

## How the plan uses the graph

- **Both graphs count.** On a pull request the plan reads every selected adapter's graph twice: at the comparison base, with git, and in the checkout. It uses the owners and dependents from both, so the pull request's own manifests can only add to a change's impact. This is the defence from [GHSA-22rh-jppg-7h4h](https://github.com/alipajand/ci-kit/security/advisories/GHSA-22rh-jppg-7h4h), applied to every ecosystem. If the clone doesn't hold the base commit, the plan fails, and every job runs.
- **Longest match, per graph.** A file belongs to the component with the longest directory that contains it, in each graph and each ecosystem. So a manifest that a pull request nests inside another component can't take files away from it. A component at the repository root owns no files. It takes part only through its dependencies.
- **A new component places no file.** A component that only the pull request declares adds impact: its name is affected, and so are its dependents. It doesn't place a file, though. A file that no base component owns is still outside every mapped path and plans `full`, unless a job path or `noImpact` glob covers it.
- **What an adapter can't read is unknown, never guessed.** Examples: a manifest that doesn't parse, a value the adapter can't read (`dependencies = """..."""`), a member pattern the tool would match differently (`{a,b}`, `?`, a `**` that isn't last), a member or path dependency with no manifest where it points, an unreadable file or a symbolic link. The plan is `full`, with the reason `components ci-kit can't read: <manifest> (<why>)`, when a changed file is in that directory (anywhere, when the root manifest is unknown). It is also `full` when a change affects any component of that ecosystem, because the unknown component's dependencies aren't known either. A pull request that breaks a manifest therefore runs every job, and so does one whose base already had a broken manifest.

The adapters run nothing: no package manager, no build tool and no repository code. They make no network request. They read through an injected reader: git at a commit, or the checkout, where they refuse symbolic links and files over 1 MiB.

## Compatibility matrix

An ecosystem is listed here only when its acceptance fixture passes. That fixture is a repository under `test/fixtures/ecosystems/` with golden components, edges and commands (`<id>.expected.json`), read both in the checkout and at a commit. `test/ecosystem-graph.test.mjs` plans hostile pull requests against it: a rename, a deleted manifest, a dropped edge while the dependency changes, a nested manifest claiming files, an unparseable base manifest. `test/adapters.test.mjs` checks that this table matches the adapters.

| Adapter | Tools | Components from | Dependencies from | Commands | Acceptance fixture |
| --- | --- | --- | --- | --- | --- |
| `go` | go | `go.work` `use`, or the root `go.mod` without one; local `replace` targets in `go.work` and in each `go.mod` | `require` of a module in the repository; local `replace` | `go -C <dir> build/vet/test ./...` | `test/fixtures/ecosystems/go/` |
| `jvm` | Maven, Gradle | the root `pom.xml`, its `<modules>` (also under `<profiles>`) and local `<parent>` poms, transitively; the root settings file's `include` projects (and their parents) at their default directory or a literal `project(":x").projectDir = file("dir")`; `includeBuild` and `buildSrc` | Maven: a `<dependency>`, `<plugin>`, `<extension>` or `<parent>` naming a component's `artifactId`. Gradle: a project path in a string (`project(":x")`, relative `project("x")`), a type-safe accessor (`projects.libs.core`), an `apply from` script in a component and what the script references (as the applying project's), what the root build file references (from every project), a `project(":x") { }` block (from `:x`), a `subprojects` or `allprojects` block above the project, and every included build | `mvn -pl <dir> -am verify/test` in the root reactor, `mvn -f <reactor>/pom.xml -pl <rel> -am` in another, `mvn -f <dir>/pom.xml` for a pom no reactor lists, with `-P <ids>` for the profiles that list a module on the way (a profile without an id is `default`; one whose id isn't a literal name is unknown); `gradle :<path>:build/check/test` (`./mvnw` and `./gradlew` when present) | `test/fixtures/ecosystems/jvm/` |
| `node` | npm, pnpm, Yarn, Bun | `pnpm-workspace.yaml` `packages`, the root `package.json` `workspaces` (a list or `{ "packages": [...] }`), each member's `package.json` `name` | `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies` naming a component; `workspace:` aliases; `file:`, `link:`, `portal:` and `workspace:` paths | the `build`, `lint`, `test` and `typecheck` scripts, through the package manager | `test/fixtures/ecosystems/node/` |
| `python` | uv, Poetry, pip | `pyproject.toml` `[tool.uv.workspace] members` and `exclude`; the root project; path dependencies, transitively | `[project] dependencies`, `optional-dependencies`, `[dependency-groups]`, `[build-system] requires` and `[tool.uv] dev-dependencies` naming a component (PEP 503 names); Poetry and `[tool.uv.sources]` path dependencies | build with `uv build --package <name>` (uv members), `poetry -C <dir> build` (Poetry) or `python -m build <dir>`; test with pytest the same way when it is a dependency; `ruff check <dir>` when ruff is a dependency or configured | `test/fixtures/ecosystems/python/` |
| `rust` | cargo | the root `Cargo.toml` package; `[workspace] members` (globbed members minus `exclude`); `path` dependencies, `[workspace.dependencies]` paths, `[patch]` and `[replace]` paths, transitively | `[dependencies]`, `[dev-dependencies]` and `[build-dependencies]`, also under `[target.<cfg>]`, naming a component by key or `package` rename (case, `-` and `_` ignored); `path`; `{ workspace = true }`; patches | `cargo build/clippy/test --manifest-path <dir>/Cargo.toml` | `test/fixtures/ecosystems/rust/` |

The package manager is the one `pnpm-workspace.yaml`, `packageManager` or the lockfile names, in that order, and npm otherwise. A component's name is its package name (`node`), its normalized project name (`python`, PEP 503), its module path (`go`), its `[package] name` (`rust`), or its `artifactId` or Gradle project path (`jvm`, `:libs:core`; an included build by its directory's name). A nested `[workspace]` inside a Cargo component is unknown: ci-kit doesn't read its members. The `jvm` adapter reads `pom.xml` with a strict XML reader (a DOCTYPE, an unknown entity or a property in an `artifactId`, `<module>` or `relativePath` is unknown) and Gradle files with a tokenizer, never Groovy or Kotlin: an `include`, `includeBuild` or `project(...)` that isn't a string literal, `includeFlat`, `buildFileName`, a settings script applied from another file, another `projectDir`, an `apply from` it can't resolve or a script that isn't there, a `configure` block or another project's `allprojects` or `subprojects` in a project's build, a string with an escape other than the simple ones and `\uXXXX`, both `build.gradle` and `build.gradle.kts`, a Maven module or parent with no `pom.xml` (even where Gradle builds that directory), or a directory that is both a Maven module and a Gradle project is unknown. A settings plugin that adds projects isn't seen: their files belong to no component, or to a project above them. The root project and the root settings and build files belong to no component, so changing them plans `full` unless `alwaysRunPaths` or a job path covers them. The commands are part of the adapter interface and the goldens. The plan doesn't run them.

Not yet supported, planned for v1.6.0: .NET, Ruby, PHP, Docker and Terraform/OpenTofu. `ci-kit discover` already reports several of these, but the plan can't select them by component yet: map them with job `paths`.

## The adapter interface (`adapter/v1`)

Each adapter is a frozen object with an `id`, `version: "adapter/v1"`, `capabilities` (what it reads) and four pure functions over a reader:

- `detect(reader)`: `{ detected, tools, evidence }`, whether the repository root declares the ecosystem.
- `components(reader, { include })`: `{ components: [{ name, dir, manifest }], unknown }`.
- `dependencies(reader, components)`: `{ edges: [{ from, to }], unknown }`, by directory.
- `commands(reader, components)`: component directory → task → command line.

A reader has `read(path)`, which returns the text, `null` when the file is absent, and throws when it can't read it. It also has `listDirs(dir)`, which returns the sorted subdirectory names, `[]` when absent, and throws on an error. An unknown is `{ dir, manifest, reason }`. A new adapter needs a fixture and a golden before it is listed above.
