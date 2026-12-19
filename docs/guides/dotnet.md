# .NET: jobs by project

How to select jobs by component in C# projects. Every sample here runs in CI (`test/docs.test.mjs`): the repository is written to disk and committed, and each explanation is printed by this checkout's `ci-kit explain`, which plans with the same planner and adapters as the plan action. The [polyglot guide](ecosystems.md) covers configs with several ecosystems, and [ECOSYSTEMS.md](../ECOSYSTEMS.md) is the reference for what the `dotnet` adapter reads and what makes its graph unknown.

## The repository

Three C# projects found through `include` directories: a library, a web API that references it, and the API's tests.

<!-- doctest: repo -->
```json
{
  "src/Shop.Core/Shop.Core.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n",
  "src/Shop.Core/Money.cs": "namespace Shop.Core;\npublic static class Money {}\n",
  "src/Shop.Api/Shop.Api.csproj": "<Project Sdk=\"Microsoft.NET.Sdk.Web\">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include=\"../Shop.Core/Shop.Core.csproj\" />\n  </ItemGroup>\n</Project>\n",
  "src/Shop.Api/Program.cs": "return;\n",
  "tests/Shop.Api.Tests/Shop.Api.Tests.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include=\"../../src/Shop.Api/Shop.Api.csproj\" />\n  </ItemGroup>\n</Project>\n",
  "tests/Shop.Api.Tests/ApiTests.cs": "namespace Shop.Api.Tests;\n"
}
```

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "components": [{ "adapter": "dotnet", "include": ["src/*", "tests/*"] }],
  "jobs": {
    "test-core": { "workspaces": ["Shop.Core"] },
    "test-api": { "workspaces": ["Shop.Api", "Shop.Api.Tests"] }
  }
}
```

- `dotnet` reads the projects a root `.sln` or `.slnx` lists, the project files at the root, the project and solution files in each `include` directory, and every project a `<ProjectReference>` reaches. It reads MSBuild as XML and never evaluates it.
- A project is named by its file name without the extension (`Shop.Core` for `Shop.Core.csproj`). A `<ProjectReference>`, or a `<PackageReference>` naming a component's project name, `PackageId` or `AssemblyName`, is an edge.
- `Condition` attributes are ignored, which can only add edges. `Directory.Build.props`, `Directory.Packages.props`, `global.json` and the root solution belong to no component.

## Why a path selects what it does

`ci-kit explain <path>` simulates a pull request that changes only that path. It reads the graph from git, so the first sample commits the repository; `tail` drops the first line, which names the commit.

A change to `Shop.Core` affects every component that depends on it, directly or through another:

<!-- doctest: run -->
```bash
git init -q && git add -A && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m init
ci-kit explain src/Shop.Core/Money.cs | tail -n +2
```

<!-- doctest: output -->
```text
owner Shop.Core: dotnet component at src/Shop.Core (src/Shop.Core/Shop.Core.csproj)
mode impact: affects Shop.Api, Shop.Api.Tests, Shop.Core
affected Shop.Api: depends on Shop.Core (build, manifest edge, src/Shop.Api/Shop.Api.csproj); chain Shop.Core → Shop.Api
affected Shop.Api.Tests: depends on Shop.Api (build, manifest edge, tests/Shop.Api.Tests/Shop.Api.Tests.csproj); chain Shop.Core → Shop.Api → Shop.Api.Tests
affected Shop.Core: owns src/Shop.Core/Money.cs
job test-core: runs (affected workspace(s) Shop.Core)
job test-api: runs (affected workspace(s) Shop.Api, Shop.Api.Tests)
```

A change to a component nothing depends on affects only that component:

<!-- doctest: run -->
```bash
ci-kit explain tests/Shop.Api.Tests/ApiTests.cs | tail -n +2
```

<!-- doctest: output -->
```text
owner Shop.Api.Tests: dotnet component at tests/Shop.Api.Tests (tests/Shop.Api.Tests/Shop.Api.Tests.csproj)
mode impact: affects Shop.Api.Tests
affected Shop.Api.Tests: owns tests/Shop.Api.Tests/ApiTests.cs
job test-core: skipped (nothing it selects changed)
job test-api: runs (affected workspace(s) Shop.Api.Tests)
```

A change to the API affects its tests, which reference it, and not the library it references: impact flows to dependents only.

<!-- doctest: run -->
```bash
ci-kit explain src/Shop.Api/Program.cs | tail -n +2
```

<!-- doctest: output -->
```text
owner Shop.Api: dotnet component at src/Shop.Api (src/Shop.Api/Shop.Api.csproj)
mode impact: affects Shop.Api, Shop.Api.Tests
affected Shop.Api: owns src/Shop.Api/Program.cs
affected Shop.Api.Tests: depends on Shop.Api (build, manifest edge, tests/Shop.Api.Tests/Shop.Api.Tests.csproj); chain Shop.Api → Shop.Api.Tests
job test-core: skipped (nothing it selects changed)
job test-api: runs (affected workspace(s) Shop.Api, Shop.Api.Tests)
```

## The protected verifier

The protected verifier doesn't reconstruct component graphs yet ([#26](https://github.com/alipajand/ci-kit/issues/26)). When the base's config sets `components`, it requires every job, so run every job on the branches it protects (`fullBranches` or a `fullLabels` label).
