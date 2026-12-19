# JVM: jobs by Maven module or Gradle project

How to select jobs by component in a Gradle build. Every sample here runs in CI (`test/docs.test.mjs`): the repository is written to disk and committed, and each explanation is printed by this checkout's `ci-kit explain`, which plans with the same planner and adapters as the plan action. The [polyglot guide](ecosystems.md) covers configs with several ecosystems, and [ECOSYSTEMS.md](../ECOSYSTEMS.md) is the reference for what the `jvm` adapter reads and what makes its graph unknown.

## The repository

A Gradle build with three projects: a library, an application that depends on it, and an unrelated library.

<!-- doctest: repo -->
```json
{
  "settings.gradle.kts": "rootProject.name = \"shop\"\n\ninclude(\":app\", \":libs:core\", \":libs:report\")\n",
  "build.gradle.kts": "plugins {\n    base\n}\n",
  "libs/core/build.gradle.kts": "plugins {\n    `java-library`\n}\n",
  "libs/core/src/main/java/shop/Core.java": "package shop;\npublic class Core {}\n",
  "libs/report/build.gradle.kts": "plugins {\n    `java-library`\n}\n",
  "libs/report/src/main/java/shop/Report.java": "package shop;\npublic class Report {}\n",
  "app/build.gradle.kts": "plugins {\n    application\n}\n\ndependencies {\n    implementation(project(\":libs:core\"))\n}\n",
  "app/src/main/java/shop/Main.java": "package shop;\npublic class Main {}\n"
}
```

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "components": ["jvm"],
  "jobs": {
    "test-core": { "workspaces": [":libs:core"] },
    "test-report": { "workspaces": [":libs:report"] },
    "test-app": { "workspaces": [":app"] }
  }
}
```

- `jvm` reads the root settings file's `include` projects (Gradle) or the root `pom.xml` and its `<modules>` (Maven). It tokenizes Gradle files and never runs Groovy or Kotlin.
- A Gradle project is named by its project path (`:libs:core`), a Maven module by its `artifactId`. `project(":x")`, a type-safe accessor (`projects.libs.core`) or a Maven `<dependency>` naming a component is an edge.
- The root project and the root settings and build files belong to no component, so a change to them plans `full`, as below, unless `alwaysRunPaths` or a job path covers them.

## Why a path selects what it does

`ci-kit explain <path>` simulates a pull request that changes only that path. It reads the graph from git, so the first sample commits the repository; `tail` drops the first line, which names the commit.

A change to `:libs:core` affects every component that depends on it, directly or through another:

<!-- doctest: run -->
```bash
git init -q && git add -A && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m init
ci-kit explain libs/core/src/main/java/shop/Core.java | tail -n +2
```

<!-- doctest: output -->
```text
owner :libs:core: jvm component at libs/core (libs/core/build.gradle.kts)
mode impact: affects :app, :libs:core
affected :app: depends on :libs:core (build, manifest edge, app/build.gradle.kts); chain :libs:core → :app
affected :libs:core: owns libs/core/src/main/java/shop/Core.java
job test-core: runs (affected workspace(s) :libs:core)
job test-report: skipped (nothing it selects changed)
job test-app: runs (affected workspace(s) :app)
```

A change to a component nothing depends on affects only that component:

<!-- doctest: run -->
```bash
ci-kit explain libs/report/src/main/java/shop/Report.java | tail -n +2
```

<!-- doctest: output -->
```text
owner :libs:report: jvm component at libs/report (libs/report/build.gradle.kts)
mode impact: affects :libs:report
affected :libs:report: owns libs/report/src/main/java/shop/Report.java
job test-core: skipped (nothing it selects changed)
job test-report: runs (affected workspace(s) :libs:report)
job test-app: skipped (nothing it selects changed)
```

A change to the root settings plans `full`: every job runs.

<!-- doctest: run -->
```bash
ci-kit explain settings.gradle.kts | tail -n +2
```

<!-- doctest: output -->
```text
owner: none (no workspace or component owns it)
mode full: outside any mapped path: settings.gradle.kts
unplaced settings.gradle.kts: no workspace, input or job path, so the plan runs every job
job test-core: runs (the plan is full: outside any mapped path: settings.gradle.kts)
job test-report: runs (the plan is full: outside any mapped path: settings.gradle.kts)
job test-app: runs (the plan is full: outside any mapped path: settings.gradle.kts)
```

## The protected verifier

The protected verifier doesn't reconstruct component graphs yet ([#26](https://github.com/alipajand/ci-kit/issues/26)). When the base's config sets `components`, it requires every job, so run every job on the branches it protects (`fullBranches` or a `fullLabels` label).
