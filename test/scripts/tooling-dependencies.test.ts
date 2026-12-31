import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  copyFileSync,
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  createToolingDependencyFixture,
  mockDependencyInstallCapacity,
} from "./tooling-dependencies.test-support.mts";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const staleSource = 'throw new Error("STALE PACKAGE EXECUTED");';
const directoryLink = process.platform === "win32" ? "junction" : "dir";
function writeJson(file: string, value: object) {
  writeFileSync(file, JSON.stringify(value));
}
function rewrite(file: string, transform: (source: string) => string) {
  writeFileSync(file, transform(readFileSync(file, "utf8")));
}
function moveAndLink(from: string, to: string, type: "file" | "dir" | "junction" = directoryLink) {
  renameSync(from, to);
  symlinkSync(to, from, type);
}
function expectRun(
  fixture: ReturnType<typeof createToolingDependencyFixture>,
  status: number,
  stdout: string,
  entry?: string,
) {
  const result = fixture.run(entry);
  expect(result, result.stderr).toMatchObject({ status, stdout });
  expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
  return result;
}

function isolateGitConfig(
  fixture: ReturnType<typeof createToolingDependencyFixture>,
  root: string,
) {
  for (const name of Object.keys(fixture.env)) {
    if (name === "GIT_CONFIG" || name.startsWith("GIT_CONFIG_")) {
      delete fixture.env[name];
    }
  }
  const gitConfig = join(root, "gitconfig");
  writeFileSync(gitConfig, "");
  fixture.env.GIT_CONFIG_GLOBAL = gitConfig;
  fixture.env.GIT_CONFIG_NOSYSTEM = "1";
}

it.each([
  {
    entry: "ci-refit-test-timings",
    args: JSON.parse(readFileSync("package.json", "utf8"))
      .scripts["ci:timings:refit"].split(" ")
      .slice(1),
  },
  { entry: "crabbox-setup", args: ["scripts/crabbox-setup.mjs"] },
])("bootstraps $entry without a local install", ({ entry, args }) => {
  const root = tempDirs.make("openclaw-timing-tooling-");
  const fixture = createToolingDependencyFixture(root, true);
  copyFileSync(`scripts/${entry}.mjs`, join(fixture.checkout, `scripts/${entry}.mjs`));
  copyFileSync(
    join(fixture.checkout, "scripts/crabbox-wrapper.mts"),
    join(fixture.checkout, `scripts/${entry}.mts`),
  );
  const result = spawnSync(process.execPath, [...args, "--help"], {
    cwd: fixture.checkout,
    env: fixture.env,
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result, result.stderr).toMatchObject({ status: 0, stdout: "qualified bootstrap OK\n" });
  expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
});

it.skipIf(process.platform === "win32").each([
  { selection: "configured", origin: "https://github.com/openclaw/openclaw.git" },
  { selection: "default", origin: "https://github.com/openclaw/openclaw.git" },
  { selection: "default", origin: "builder@mirror.example:team/repo.git" },
  { selection: "default", origin: "builder@[2001:db8::1]:team/repo.git" },
])(
  "replaces a stale $selection donor from $origin without changing the old install",
  ({ selection, origin }) => {
    const root = tempDirs.make("openclaw-tooling-refresh-");
    const fixture = createToolingDependencyFixture(root);
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root);
    isolateGitConfig(fixture, root);
    copyFileSync(
      "scripts/lib/pnpm-lockfile-documents.mjs",
      join(fixture.checkout, "scripts/lib/pnpm-lockfile-documents.mjs"),
    );
    const lock = "lockfileVersion: '9.0'\n";
    mkdirSync(join(fixture.tooling, "node_modules/.pnpm"));
    writeFileSync(join(fixture.tooling, "node_modules/.pnpm/lock.yaml"), lock);
    const modules = join(root, "matching-modules");
    cpSync(join(fixture.tooling, "node_modules"), modules, { recursive: true });
    fixture.writePackage("tsx", staleSource, "0.0.0-stale");
    writeFileSync(
      join(fixture.tooling, "node_modules/.pnpm/lock.yaml"),
      "lockfileVersion: '6.0'\n",
    );
    writeFileSync(join(fixture.checkout, "pnpm-lock.yaml"), lock);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", fixture.checkout, ...args], {
        encoding: "utf8",
        env: fixture.env,
      }).trim();
    git("remote", "set-url", "origin", origin);
    execFileSync("git", ["-C", fixture.tooling, "remote", "set-url", "origin", origin], {
      env: fixture.env,
    });
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", ".");
    git("commit", "-qm", "fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    if (selection === "default") {
      const canonical = fixture.checkout;
      const linked = join(root, "linked-checkout");
      git("worktree", "add", "--detach", linked, "HEAD");
      cpSync(join(fixture.tooling, "node_modules"), join(canonical, "node_modules"), {
        recursive: true,
      });
      fixture.tooling = canonical;
      fixture.checkout = linked;
      const run = fixture.run;
      fixture.run = (entrypoint) => run(entrypoint, linked);
    }
    const resetSelection = () => {
      if (selection === "configured") {
        git("config", "openclaw.pr.toolingRoot", fixture.tooling);
      }
    };
    const launch = () => {
      const result = expectRun(fixture, 0, "qualified bootstrap OK\n");
      if (selection === "configured") {
        return git("config", "--get", "openclaw.pr.toolingRoot");
      }
      expect(
        spawnSync("git", ["-C", fixture.checkout, "config", "--get", "openclaw.pr.toolingRoot"], {
          env: fixture.env,
        }).status,
      ).toBe(1);
      const prefix = "[crabbox] resolving missing packages from scripts/pr tooling root ";
      const selected = result.stderr
        .split("\n")
        .find((line) => line.startsWith(prefix))
        ?.slice(prefix.length);
      if (!selected) {
        throw new Error("Missing selected tooling root");
      }
      return selected;
    };
    const bin = join(root, "bin");
    mkdirSync(bin);
    const pnpm = join(bin, "pnpm");
    const install = () =>
      writeFileSync(
        pnpm,
        `#!${process.execPath}
if (!process.argv.includes("--config.modules-dir=node_modules")) throw new Error("Caller modules directory was not overridden");
if (!process.argv.includes("--config.virtual-store-dir=node_modules/.pnpm")) throw new Error("Caller virtual store was not overridden");
if (!process.argv.includes("--config.lockfile-dir=" + process.cwd())) throw new Error("Caller lockfile directory was not overridden");
for (const key of ["NPM_CONFIG_WORKSPACE_DIR", "npm_config_workspace_dir", "PNPM_CONFIG_LOCKFILE_DIR", "pnpm_config_lockfile_dir"]) {
  if (process.env[key] !== process.cwd()) throw new Error("Caller " + key + " was not overridden");
}
require("node:fs").cpSync(${JSON.stringify(modules)}, "node_modules", {recursive:true});
`,
      );
    install();
    chmodSync(pnpm, 0o755);
    delete fixture.env.OPENCLAW_PR_TOOLING_ROOT;
    fixture.env.npm_config_virtual_store_dir = join(root, "caller-store");
    fixture.env.NPM_CONFIG_WORKSPACE_DIR = join(root, "outer-workspace");
    fixture.env.PNPM_CONFIG_LOCKFILE_DIR = join(root, "outer-workspace");
    fixture.env.PATH = bin + delimiter + process.env.PATH;
    resetSelection();
    if (selection === "default") {
      const installed = join(fixture.tooling, "node_modules");
      const saved = join(root, "saved-modules");
      renameSync(installed, saved);
      const missing = expectRun(fixture, 1, "");
      expect(missing.stderr).toContain("Missing node_modules");
      expect(missing.stderr).not.toContain("installing matching shared tooling");
      renameSync(saved, installed);
    }
    const replacement = launch();
    expect(existsSync(fixture.env.npm_config_virtual_store_dir)).toBe(false);
    expect(replacement).not.toBe(fixture.tooling);
    expect(readFileSync(join(fixture.tooling, "node_modules/.pnpm/lock.yaml"), "utf8")).toBe(
      "lockfileVersion: '6.0'\n",
    );
    writeFileSync(join(fixture.tooling, "node_modules/.pnpm/lock.yaml"), "---\n");

    resetSelection();
    writeFileSync(pnpm, `#!${process.execPath}\nprocess.exit(1);\n`);
    expect(launch()).toBe(replacement);
    expect(
      git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.includes("shared-pr-tooling-")),
    ).toEqual([`worktree ${replacement}`]);

    rmSync(join(replacement, "node_modules/.pnpm/lock.yaml"));
    install();
    const recovered = launch();
    expect(recovered).not.toBe(replacement);
    expect(existsSync(join(replacement, "node_modules"))).toBe(true);
    writeFileSync(pnpm, `#!${process.execPath}\nprocess.exit(1);\n`);
    expect(launch()).toBe(recovered);
    expect(recovered).toBe(`${replacement}-1`);

    resetSelection();
    expect(launch()).toBe(recovered);

    writeFileSync(join(replacement, "node_modules/.pnpm/lock.yaml"), "---\n");
    resetSelection();
    expect(launch()).toBe(recovered);

    rmSync(join(recovered, "node_modules/.pnpm/lock.yaml"));
    install();
    expect(launch()).toBe(`${replacement}-2`);
    expect(existsSync(join(recovered, "node_modules"))).toBe(true);
    git("worktree", "remove", "--force", replacement);
    resetSelection();
    writeFileSync(pnpm, `#!${process.execPath}\nprocess.exit(1);\n`);
    expect(launch()).toBe(`${replacement}-2`);
    writeFileSync(join(recovered, "node_modules/.pnpm/lock.yaml"), lock);
    git("config", "extensions.worktreeConfig", "true");
    execFileSync("git", ["-C", recovered, "config", "--worktree", "core.sparseCheckout", "true"], {
      env: fixture.env,
    });
    resetSelection();
    expect(launch()).toBe(`${replacement}-2`);
    chmodSync(root, 0o300);
    try {
      expect(launch()).toBe(`${replacement}-2`);
    } finally {
      chmodSync(root, 0o700);
    }
    if (selection === "default" && origin === "https://github.com/openclaw/openclaw.git") {
      git("worktree", "remove", "--force", `${replacement}-2`);
      const before = git("worktree", "list", "--porcelain");
      const attempted = join(root, "install-attempted");
      writeFileSync(
        pnpm,
        `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(attempted)}, "");\n`,
      );
      git("config", "core.sparseCheckout", "true");
      try {
        const rejected = expectRun(fixture, 1, "");
        expect(rejected.stderr).toContain("Sparse checkout");
        expect(existsSync(attempted)).toBe(false);
        expect(git("worktree", "list", "--porcelain")).toBe(before);
        const refuseRemoval = join(bin, "refuse-git");
        writeFileSync(
          refuseRemoval,
          `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("worktree") && args.includes("remove")) {
  process.stderr.write("fixture removal refused");
  process.exit(1);
}
const result = require("node:child_process").spawnSync("git", args, {stdio:"inherit"});
process.exit(result.status ?? 1);
`,
        );
        chmodSync(refuseRemoval, 0o755);
        fixture.env.OPENCLAW_PR_GIT = refuseRemoval;
        const retained = expectRun(fixture, 1, "");
        expect(retained.stderr).toContain("Sparse checkout");
        expect(retained.stderr).toContain("tooling cleanup failed");
        expect(retained.stderr).toContain("fixture removal refused");
        expect(existsSync(attempted)).toBe(false);
        const staging = git("worktree", "list", "--porcelain")
          .split("\n")
          .find(
            (line) => line.startsWith("worktree ") && line.includes("shared-pr-tooling-staging-"),
          )
          ?.slice("worktree ".length);
        if (!staging) {
          throw new Error("Missing retained staging worktree");
        }
        expect(retained.stderr).toContain(staging);
        delete fixture.env.OPENCLAW_PR_GIT;
        git("worktree", "remove", "--force", staging);
        expect(git("worktree", "list", "--porcelain")).toBe(before);
      } finally {
        delete fixture.env.OPENCLAW_PR_GIT;
        git("config", "core.sparseCheckout", "false");
      }
    }
  },
);

it.each([
  { source: "builder@mirror.example:team/repo.git", donor: "other@mirror.example:team/repo.git" },
  { source: "builder@mirror.example:Team/Repo.git", donor: "builder@mirror.example:team/repo.git" },
])("rejects a foreign SSH donor $donor for $source before execution", ({ source, donor }) => {
  const root = tempDirs.make("openclaw-tooling-foreign-ssh-");
  const fixture = createToolingDependencyFixture(root);
  isolateGitConfig(fixture, root);
  for (const { directory, origin } of [
    { directory: fixture.checkout, origin: source },
    { directory: fixture.tooling, origin: donor },
  ]) {
    execFileSync("git", ["-C", directory, "remote", "set-url", "origin", origin], {
      env: fixture.env,
    });
  }
  fixture.writePackage("tsx", staleSource);
  const result = expectRun(fixture, 1, "");
  expect(result.stderr).toContain("Cannot resolve tooling dependencies");
  expect(result.stderr).not.toContain("STALE PACKAGE EXECUTED");
});

function createWorkspaceFixture(root: string, mode: "import" | "require" = "import") {
  const fixture = createToolingDependencyFixture(root);
  const workspace = "packages/fixture-workspace";
  const source = join(fixture.checkout, workspace);
  const donor = join(fixture.tooling, workspace);
  const manifest = {
    name: "@fixture/workspace",
    type: "module",
    exports: { "./local": "./src/local.mjs" },
    dependencies: { "fixture-pkg": "2.0.0" },
    devDependencies: { tsx: "2.0.0" },
  };
  for (const directory of [source, donor]) {
    mkdirSync(join(directory, "src"), { recursive: true });
    writeJson(join(directory, "package.json"), manifest);
  }
  writeFileSync(join(source, "src/local.mjs"), 'export default "checkout";');
  writeFileSync(join(donor, "src/local.mjs"), 'throw new Error("FOREIGN SOURCE EXECUTED");');
  const entry = join(source, "src/index.mjs");
  writeFileSync(
    entry,
    `${mode === "import" ? 'import value, { privateValue } from "fixture-pkg";' : 'import { createRequire } from "node:module";\nconst { default: value, privateValue } = createRequire(import.meta.url)("fixture-pkg");'}
import local from "@fixture/workspace/local";
export { value, privateValue, local };
`,
  );
  const wrapper = join(fixture.checkout, "scripts/crabbox-wrapper.mts");
  writeFileSync(
    wrapper,
    `import { value, privateValue, local } from "../${workspace}/src/index.mjs";
console.log(value, privateValue, local, process.env.TOOLING_FIXTURE_PRELOADED);
`,
  );
  const installed = fixture.writePackage(
    "fixture-pkg",
    'export default "workspace"; export { default as privateValue } from "private-pkg";',
    "2.0.0",
    join(fixture.tooling, "node_modules/.pnpm/fixture-pkg@2.0.0"),
    { "./feature": 'export { default, privateValue } from "./index.mjs";' },
  );
  fixture.writePackage("private-pkg", 'export default "workspace-private";', "3.0.0", installed);
  mkdirSync(join(donor, "node_modules"));
  const link = join(donor, "node_modules/fixture-pkg");
  symlinkSync(installed, link, directoryLink);
  return { ...fixture, source, donor, entry, wrapper, installed, manifest };
}

it("qualifies a donor independently of inherited hook Git context", () => {
  const root = tempDirs.make("openclaw-tooling-hook-context-");
  const fixture = createToolingDependencyFixture(root);
  execFileSync("git", ["-C", fixture.checkout, "config", "core.sparseCheckout", "true"]);
  writeFileSync(
    join(fixture.checkout, "scripts/hook-context.mjs"),
    `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolingDependencyOptions } from "./lib/tooling-dependencies.mjs";
const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const gitDir = join(checkout, ".git");
const index = join(checkout, "hook-index");
execFileSync("git", ["-C", checkout, "read-tree", "--empty"], {
  env: { ...process.env, GIT_INDEX_FILE: index },
});
Object.assign(process.env, {
  GIT_DIR: gitDir,
  GIT_WORK_TREE: checkout,
  GIT_COMMON_DIR: gitDir,
  GIT_INDEX_FILE: index,
  GIT_PREFIX: "scripts/",
  GIT_OBJECT_DIRECTORY: join(gitDir, "objects"),
  GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitDir, "objects"),
});
const before = { ...process.env };
const indexBefore = readFileSync(index);
try {
  assert.ok(toolingDependencyOptions(checkout, "hook-context").execArgv.length);
} finally {
  assert.deepEqual({ ...process.env }, before);
  assert.deepEqual(readFileSync(index), indexBefore);
}
await import("./crabbox-wrapper.mjs");
`,
  );
  expectRun(fixture, 0, "qualified bootstrap OK\n", "hook-context.mjs");
});

it("bootstraps qualified subpaths beside a stale ancestor without linking them", () => {
  const root = tempDirs.make("openclaw-tooling-bootstrap-");
  const fixture = createToolingDependencyFixture(root, true);
  fixture.writePackage("fixture-pkg", 'export default "stale";', "0.0.0-stale", root, {
    "./advanced": 'export const legacyCopy = "stale";',
  });
  fixture.writePackage("fixture-pkg", 'export default "qualified";', "1.0.0", fixture.tooling, {
    "./advanced": 'export const copyFileDescriptorSync = "advanced";',
    "./watch": 'export const watch = "watch";',
  });
  writeFileSync(
    join(fixture.checkout, "scripts/crabbox-wrapper.mts"),
    `import { copyFileDescriptorSync } from "fixture-pkg/advanced";
import { watch } from "fixture-pkg/watch";
console.log(copyFileDescriptorSync, watch);
`,
  );
  expectRun(fixture, 0, "advanced watch\n");
  const ordinary = expectRun(fixture, 1, "", "ordinary.mjs");
  expect(ordinary.stderr).toContain("Repository dependencies are missing");
});

it.each([
  { name: "tsx", invalid: "version" },
  { name: "tsx", invalid: "owner" },
  { name: "fixture-pkg", invalid: "owner" },
])("rejects $name with an invalid $invalid before executing it", ({ name, invalid }) => {
  const root = tempDirs.make("openclaw-tooling-workspace-");
  const fixture = createToolingDependencyFixture(root, true);
  if (invalid === "version") {
    fixture.writePackage(name, 'console.log("STALE PACKAGE EXECUTED");', "0.0.0-stale");
  } else {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const installed = join(fixture.tooling, "node_modules", name);
    const external = join(workspace, name);
    moveAndLink(installed, external);
  }
  const result = fixture.run();
  expect(result.status).toBe(1);
  if (invalid === "version") {
    expect(result.stderr).toContain(`'${name}' has version 0.0.0-stale`);
    expect(result.stderr).toContain("requires 1.0.0");
    expect(stripVTControlCharacters(result.stderr).trimEnd()).toMatch(
      /\[crabbox\] FAILED \(exit 1\)$/,
    );
    expect(result.stdout + result.stderr).not.toContain("STALE PACKAGE EXECUTED");
  } else {
    expect(result.stderr).toContain("Tooling package escapes its installed dependency owner");
    expect(result.stdout).toBe("");
  }
  expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
});

it.each(
  ["local only", "different root pin", "missing subpath exports"].flatMap((scenario) =>
    (["import", "require"] as const).map((mode) => ({ scenario, mode })),
  ),
)(
  "resolves workspace-owned dependencies with $scenario via $mode and preserves checkout source",
  ({ scenario, mode }) => {
    const root = tempDirs.make("openclaw-tooling-package-");
    const fixture = createWorkspaceFixture(root, mode);
    if (scenario === "local only") {
      const manifestPath = join(fixture.checkout, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      delete manifest.devDependencies["fixture-pkg"];
      writeJson(manifestPath, manifest);
      rmSync(join(fixture.tooling, "node_modules/fixture-pkg"), { recursive: true });
    } else if (scenario === "different root pin") {
      rewrite(
        fixture.wrapper,
        (source) => `import assert from "node:assert/strict";
import rootValue from "fixture-pkg";
assert.equal(rootValue, "qualified");
${source}`,
      );
    } else {
      fixture.writePackage("fixture-pkg", staleSource, "0.0.0", root);
      rewrite(fixture.entry, (source) => source.replace('"fixture-pkg"', '"fixture-pkg/feature"'));
    }
    expectRun(fixture, 0, "workspace workspace-private checkout 1\n");
  },
);

it.each(
  [
    "version",
    "range pin",
    "undeclared",
    "subpath exports",
    "package escape",
    "entry escape",
    "context escape",
    "foreign workspace source",
  ].flatMap((scenario) => (["import", "require"] as const).map((mode) => ({ scenario, mode }))),
)(
  "rejects workspace dependency $scenario via $mode before package execution",
  ({ scenario, mode }) => {
    const root = tempDirs.make("openclaw-tooling-package-rejection-");
    const fixture = createWorkspaceFixture(root, mode);
    const marker = 'console.log("INVALID PACKAGE EXECUTED");';
    writeFileSync(
      join(fixture.installed, "index.mjs"),
      `${marker} export default "workspace"; export const privateValue = "private";`,
    );
    let expected = "Tooling package escapes its installed dependency owner";
    if (scenario === "version") {
      const manifestPath = join(fixture.installed, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.version = "0.0.0-stale";
      writeJson(manifestPath, manifest);
      expected = "requires 2.0.0";
    } else if (scenario === "range pin" || scenario === "undeclared") {
      writeJson(join(fixture.source, "package.json"), {
        ...fixture.manifest,
        dependencies: scenario === "undeclared" ? {} : { "fixture-pkg": "^2.0.0" },
      });
      expected =
        scenario === "undeclared" && mode === "require"
          ? "MODULE_NOT_FOUND"
          : `requires ${scenario === "undeclared" ? "undeclared" : "^2.0.0"}`;
    } else if (scenario === "subpath exports") {
      rewrite(fixture.entry, (source) => source.replace('"fixture-pkg"', '"fixture-pkg/private"'));
      expected = "ERR_PACKAGE_PATH_NOT_EXPORTED";
    } else if (scenario === "entry escape") {
      const external = join(fixture.donor, "src/foreign.mjs");
      moveAndLink(join(fixture.installed, "index.mjs"), external, "file");
    } else if (scenario === "foreign workspace source") {
      const foreign = join(root, "foreign-source");
      mkdirSync(foreign);
      writeJson(join(foreign, "package.json"), { type: "module", exports: "./index.mjs" });
      writeFileSync(join(foreign, "index.mjs"), marker);
      mkdirSync(join(root, "node_modules"));
      symlinkSync(foreign, join(root, "node_modules/fixture-pkg"), directoryLink);
    } else {
      const target = scenario === "package escape" ? fixture.installed : fixture.donor;
      const external = join(root, "foreign-owner");
      moveAndLink(target, external);
    }
    const result = expectRun(fixture, 1, "");
    expect(result.stderr).toContain(expected);
  },
);

it("uses require export conditions from the qualified donor", () => {
  const root = tempDirs.make("openclaw-tooling-require-conditions-");
  const fixture = createToolingDependencyFixture(root);
  const installed = fixture.writePackage("fixture-pkg", staleSource);
  writeFileSync(join(installed, "require.cjs"), 'module.exports = "require-condition";');
  rewrite(join(installed, "package.json"), (source) =>
    JSON.stringify({
      ...JSON.parse(source),
      exports: { ".": { import: "./index.mjs", require: "./require.cjs" } },
    }),
  );
  writeFileSync(
    join(fixture.checkout, "scripts/crabbox-wrapper.mts"),
    `import { createRequire } from "node:module";
console.log(createRequire(import.meta.url)("fixture-pkg"));
`,
  );
  expectRun(fixture, 0, "require-condition\n");
});

it.skipIf(process.platform === "win32")(
  "uses an explicit unmarked checkout with a shared slot name below the install floor",
  () => {
    const root = tempDirs.make("openclaw-tooling-explicit-");
    const fixture = createToolingDependencyFixture(root);
    isolateGitConfig(fixture, root);
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root, 0);
    copyFileSync(
      "scripts/lib/pnpm-lockfile-documents.mjs",
      join(fixture.checkout, "scripts/lib/pnpm-lockfile-documents.mjs"),
    );
    const lock = "lockfileVersion: '9.0'\n";
    writeFileSync(join(fixture.checkout, "pnpm-lock.yaml"), lock);
    const explicit = join(root, "shared-pr-tooling-0123456789abcdef");
    renameSync(fixture.tooling, explicit);
    mkdirSync(join(explicit, "node_modules/.pnpm"), { recursive: true });
    writeFileSync(join(explicit, "node_modules/.pnpm/lock.yaml"), lock);
    fixture.env.OPENCLAW_PR_TOOLING_ROOT = explicit;
    const result = expectRun(fixture, 0, "qualified bootstrap OK\n");
    expect(result.stderr).toContain(`tooling root ${explicit}`);
    expect(existsSync(join(explicit, ".openclaw-shared-tooling"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "publishes private files under umask 0002 and replaces a rejected donor without modifying it",
  () => {
    const root = tempDirs.make("openclaw-tooling-umask-");
    const fixture = createToolingDependencyFixture(root);
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root);
    isolateGitConfig(fixture, root);
    copyFileSync(
      "scripts/lib/pnpm-lockfile-documents.mjs",
      join(fixture.checkout, "scripts/lib/pnpm-lockfile-documents.mjs"),
    );
    const lock = "lockfileVersion: '9.0'\n";
    mkdirSync(join(fixture.tooling, "node_modules/.pnpm"), { recursive: true });
    writeFileSync(join(fixture.tooling, "node_modules/.pnpm/lock.yaml"), lock);
    const modules = join(root, "matching-modules");
    cpSync(join(fixture.tooling, "node_modules"), modules, { recursive: true });
    chmodSync(modules, 0o775);
    chmodSync(join(modules, ".pnpm"), 0o775);
    const store = join(modules, ".pnpm/lock.yaml");
    chmodSync(store, 0o664);
    const storeInode = lstatSync(store).ino;
    fixture.writePackage("tsx", staleSource, "0.0.0-stale");
    writeFileSync(
      join(fixture.tooling, "node_modules/.pnpm/lock.yaml"),
      "lockfileVersion: '6.0'\n",
    );
    writeFileSync(join(fixture.checkout, "pnpm-lock.yaml"), lock);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", fixture.checkout, ...args], {
        encoding: "utf8",
        env: fixture.env,
      }).trim();
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", ".");
    git("commit", "-qm", "fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("config", "openclaw.pr.toolingRoot", fixture.tooling);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const pnpm = join(bin, "pnpm");
    writeFileSync(
      pnpm,
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "exec") {
  const { spawnSync } = require("node:child_process");
  const r = spawnSync(process.argv[3], process.argv.slice(4), { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
fs.cpSync(${JSON.stringify(modules)}, "node_modules", { recursive: true });
for (const name of ["tsx", "fixture-pkg", "private-pkg"]) {
  fs.renameSync("node_modules/" + name, "node_modules/.pnpm/" + name);
  fs.symlinkSync(".pnpm/" + name, "node_modules/" + name);
}
fs.chmodSync("node_modules", 0o775);
fs.chmodSync("node_modules/.pnpm", 0o775);
fs.unlinkSync("node_modules/.pnpm/lock.yaml");
fs.linkSync(${JSON.stringify(store)}, "node_modules/.pnpm/lock.yaml");
`,
    );
    chmodSync(pnpm, 0o755);
    delete fixture.env.OPENCLAW_PR_TOOLING_ROOT;
    fixture.env.PATH = bin + delimiter + process.env.PATH;

    const publish = () => {
      const result = spawnSync(
        "/bin/sh",
        [
          "-c",
          'umask 0002 && exec "$1" "$2" --help',
          "sh",
          "node",
          join(fixture.checkout, "scripts", "crabbox-wrapper.mjs"),
        ],
        {
          cwd: root,
          env: fixture.env,
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(result, result.stderr).toMatchObject({
        status: 0,
        stdout: "qualified bootstrap OK\n",
      });
      expect(existsSync(join(fixture.checkout, "node_modules"))).toBe(false);
      expect(lstatSync(store).ino).toBe(storeInode);
      expect(lstatSync(store).mode & 0o777).toBe(0o664);
      const selected = git("config", "--get", "openclaw.pr.toolingRoot");
      expect(lstatSync(join(selected, "node_modules/.pnpm/lock.yaml")).ino).not.toBe(storeInode);
      return selected;
    };
    const published = publish();
    const switchDependencies = (contents: string) => {
      writeFileSync(join(fixture.checkout, "pnpm-lock.yaml"), contents);
      writeFileSync(store, contents);
      git("commit", "-qm", "switch dependencies", "--", "pnpm-lock.yaml");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
    };
    switchDependencies("lockfileVersion: '8.0'\n");
    const other = publish();
    expect(other).not.toBe(published);
    const marker = join(published, ".openclaw-shared-tooling");
    const receipt = readFileSync(marker);
    writeFileSync(marker, "");
    switchDependencies(lock);
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root, 0);
    expect(publish()).toBe(published);
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root);
    writeFileSync(marker, receipt);
    const admin = execFileSync("git", ["-C", published, "rev-parse", "--absolute-git-dir"], {
      encoding: "utf8",
      env: fixture.env,
    }).trim();
    for (const target of [
      published,
      join(published, "pnpm-lock.yaml"),
      join(published, "node_modules"),
      join(published, "node_modules/.pnpm"),
      join(published, "node_modules/.pnpm/lock.yaml"),
      join(published, ".git"),
      admin,
      join(admin, "gitdir"),
    ]) {
      const mode = lstatSync(target).mode & 0o7777;
      expect(mode & 0o022, `${target} mode=${mode.toString(8)}`).toBe(0);
    }
    const capability = spawnSync("git", ["--no-lazy-fetch", "--version"], { env: fixture.env });
    const discover = (expected: string) => {
      if (capability.status === 129) {
        return;
      }
      expect(capability.status).toBe(0);
      git("config", "--unset", "openclaw.pr.toolingRoot");
      const discovered = execFileSync(
        "node",
        [
          "--input-type=module",
          "-e",
          `import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { findPublishedTooling } from "./scripts/pr-lib/materialize-dependencies.mjs";
console.log(findPublishedTooling({
  canonical: process.argv[1],
  sourceLock: readFileSync(process.argv[1] + "/pnpm-lock.yaml"),
  git: (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8" }),
}));`,
          fixture.checkout,
        ],
        { encoding: "utf8", env: fixture.env },
      );
      expect(discovered.trim()).toBe(expected);
    };
    discover(published);
    const rejected = join(published, "node_modules/.pnpm/lock.yaml");
    chmodSync(rejected, 0o664);
    const before = lstatSync(rejected);
    git("config", "openclaw.pr.toolingRoot", published);
    const replacement = publish();
    expect(replacement).toBe(`${published}-1`);
    expect(lstatSync(rejected)).toMatchObject({ ino: before.ino, mode: before.mode });
    expect(readFileSync(rejected, "utf8")).toBe(lock);
    expect(git("worktree", "list", "--porcelain")).toContain(`worktree ${published}\n`);
    discover(replacement);
    const oldGit = join(bin, "old-git");
    writeFileSync(
      oldGit,
      `#!/bin/sh
case "$3" in
  --no-lazy-fetch) exit 129 ;;
  ls-tree|ls-files)
    test "$GIT_NO_LAZY_FETCH" = 1 && test "\${GIT_ALLOW_PROTOCOL-unset}" = "" || exit 1 ;;
esac
exec git "$@"
`,
      { mode: 0o755 },
    );
    fixture.env.OPENCLAW_PR_GIT = oldGit;
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root, 0);
    git("config", "openclaw.pr.toolingRoot", published);
    expect(publish()).toBe(replacement);
    delete fixture.env.OPENCLAW_PR_GIT;
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root);
    if (capability.status === 0) {
      git("update-ref", "-d", "refs/remotes/origin/main");
      fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root, 0);
      git("config", "openclaw.pr.toolingRoot", published);
      expect(publish()).toBe(replacement);
      discover(replacement);
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      const peerMarker = join(replacement, ".openclaw-shared-tooling");
      const peerReceipt = readFileSync(peerMarker);
      writeFileSync(peerMarker, "");
      git("config", "openclaw.pr.toolingRoot", published);
      expect(publish()).toBe(replacement);
      expect(readFileSync(peerMarker, "utf8")).toBe("");
      discover("undefined");
      writeFileSync(peerMarker, peerReceipt);
      chmodSync(rejected, 0o644);
      writeFileSync(marker, "");
      const bootstrap = join(replacement, "node_modules/tsx");
      rmSync(bootstrap);
      git("config", "openclaw.pr.toolingRoot", other);
      expect(publish()).toBe(published);
      symlinkSync(".pnpm/tsx", bootstrap, "dir");
      writeFileSync(marker, receipt);
      chmodSync(rejected, 0o664);
      fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root);
    }
    let peer = replacement;
    for (const [index, part] of ["pointer", "admin", "backlink"].entries()) {
      const peerAdmin = execFileSync("git", ["-C", peer, "rev-parse", "--absolute-git-dir"], {
        encoding: "utf8",
        env: fixture.env,
      }).trim();
      const metadata =
        part === "pointer"
          ? join(peer, ".git")
          : part === "admin"
            ? peerAdmin
            : join(peerAdmin, "gitdir");
      const mode = part === "admin" ? 0o775 : 0o664;
      chmodSync(metadata, mode);
      git("config", "openclaw.pr.toolingRoot", index === 0 ? peer : published);
      const next = publish();
      expect(next).toBe(`${published}-${index + 2}`);
      expect(lstatSync(metadata).mode & 0o777).toBe(mode);
      expect(git("worktree", "list", "--porcelain")).toContain(`worktree ${peer}\n`);
      discover(next);
      peer = next;
    }
    const scope = join(peer, "node_modules/@types");
    mkdirSync(scope);
    chmodSync(scope, 0o775);
    writeFileSync(marker, "");
    renameSync(rejected, `${rejected}.saved`);
    git("config", "openclaw.pr.toolingRoot", published);
    const safe = publish();
    expect(safe).toBe(`${published}-5`);
    expect(existsSync(rejected)).toBe(false);
    renameSync(`${rejected}.saved`, rejected);
    writeFileSync(marker, receipt);
    expect(lstatSync(scope).mode & 0o777).toBe(0o775);
    discover(safe);
    const pointer = join(safe, ".git");
    const original = readFileSync(pointer);
    const mismatched = readFileSync(join(published, ".git"));
    try {
      writeFileSync(pointer, mismatched);
      git("config", "openclaw.pr.toolingRoot", published);
      const reciprocal = publish();
      expect(reciprocal).toBe(`${published}-6`);
      writeFileSync(pointer, mismatched);
      discover(reciprocal);
    } finally {
      writeFileSync(pointer, original);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "reports actionable diagnostics for missing origin/main, changed lockfile, and cleans unregistered staging",
  () => {
    const root = tempDirs.make("openclaw-tooling-diagnostics-");
    const fixture = createToolingDependencyFixture(root);
    fixture.env.NODE_OPTIONS = mockDependencyInstallCapacity(root);
    isolateGitConfig(fixture, root);
    copyFileSync(
      "scripts/lib/pnpm-lockfile-documents.mjs",
      join(fixture.checkout, "scripts/lib/pnpm-lockfile-documents.mjs"),
    );
    mkdirSync(join(fixture.tooling, "node_modules/.pnpm"), { recursive: true });
    writeFileSync(
      join(fixture.tooling, "node_modules/.pnpm/lock.yaml"),
      "lockfileVersion: '6.0'\n",
    );
    writeFileSync(join(fixture.checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", fixture.checkout, ...args], {
        encoding: "utf8",
        env: fixture.env,
      }).trim();
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", ".");
    git("commit", "-qm", "fixture");
    git("config", "openclaw.pr.toolingRoot", fixture.tooling);
    delete fixture.env.OPENCLAW_PR_TOOLING_ROOT;

    const noMain = expectRun(fixture, 1, "");
    expect(noMain.stderr).toContain("Cannot resolve common base with refs/remotes/origin/main");
    expect(noMain.stderr).toContain("git fetch origin main");
    expect(noMain.stderr).toContain("OPENCLAW_PR_TOOLING_ROOT");

    git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(fixture.checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n");
    const changed = expectRun(fixture, 1, "");
    expect(changed.stderr).toContain(
      "Changed lockfile requires an independently installed checkout",
    );
    expect(changed.stderr).toContain("git fetch origin main");
    expect(changed.stderr).toContain("pnpm install --frozen-lockfile");

    writeFileSync(join(fixture.checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const fakeGit = join(root, "fake-git");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(
      fakeGit,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "add" ]; then
    prev=""
    for a in "$@"; do
      if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then
        echo "simulated worktree add failure" >&2
        exit 1
      fi
      prev="$a"
    done
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
    );
    chmodSync(fakeGit, 0o755);
    fixture.env.OPENCLAW_PR_GIT = fakeGit;
    const failedAdd = expectRun(fixture, 1, "");
    expect(failedAdd.stderr).toContain("Cannot prepare shared tooling");
    const stages = () =>
      readdirSync(root).filter((name) => name.startsWith("shared-pr-tooling-staging-"));
    expect(stages()).toEqual([]);

    const denyCleanup = join(root, "deny-cleanup.mjs");
    writeFileSync(
      denyCleanup,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const remove = fs.rmSync;
fs.rmSync = (path, options) => {
  if (path.startsWith(${JSON.stringify(join(root, "shared-pr-tooling-staging-"))})) {
    throw new Error("fixture removal refused");
  }
  return remove(path, options);
};
syncBuiltinESMExports();
`,
    );
    const failedCleanup = spawnSync(
      "node",
      ["--import", denyCleanup, join(fixture.checkout, "scripts/crabbox-wrapper.mjs"), "--help"],
      {
        cwd: root,
        env: fixture.env,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(failedCleanup.status).toBe(1);
    expect(failedCleanup.stderr).toContain("simulated worktree add failure");
    const retained = stages();
    expect(retained).toHaveLength(1);
    for (const stage of retained) {
      expect(failedCleanup.stderr).toContain(
        `tooling cleanup failed; stage retained at ${join(root, stage)}: fixture removal refused`,
      );
    }
  },
);
