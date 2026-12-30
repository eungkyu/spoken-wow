// Runs the workflow's own ordering step with ssh and gh stubbed: ship has no checkout, so the
// script can only live in the YAML.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const workflow = readFileSync(join(ROOT, ".github/workflows/deploy-web.yaml"), "utf8");
const ship = workflow.slice(workflow.indexOf("\n  ship:\n"));
const steps = ship.split(/^      - /m).slice(1);
const order = steps.findIndex((step) => /^\s+id: order$/m.test(step));

const SHA = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LIVE = "/srv/spoken/releases/20261230-1715-2222222";

function run({ current = LIVE, status = "ahead", sshExit = 0, ghExit = 0 }) {
  assert.notEqual(order, -1, "ship has no ordering step");
  const dir = mkdtempSync(join(tmpdir(), "deploy-order-"));
  try {
    const stub = (name, body) => {
      writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    stub("ssh", `echo '${current}'; exit ${sshExit}`);
    stub("gh", `echo "$2" > '${dir}/asked'; echo '${status}'; exit ${ghExit}`);
    writeFileSync(join(dir, "asked"), "");
    writeFileSync(join(dir, "output"), "");
    const script = steps[order].split(/^        run: \|\n/m)[1].replace(/^ {10}/gm, "");
    const { status: code } = spawnSync("bash", ["-c", script], {
      env: {
        PATH: `${dir}:${process.env.PATH}`, HOME: dir, TARGET: "deploy@droplet",
        GITHUB_OUTPUT: join(dir, "output"), GITHUB_REPOSITORY: "owner/repo", GITHUB_SHA: SHA,
      },
    });
    const read = (name) => readFileSync(join(dir, name), "utf8").trim();
    return { code, superseded: read("output") === "superseded=true", asked: read("asked") };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test("a commit the live release already contains is not deployed", () => {
  assert.deepEqual(run({ status: "behind" }), {
    code: 0, superseded: true, asked: `repos/owner/repo/compare/2222222...${SHA}`,
  });
});

test("a newer commit, the live commit again and a branch off it deploy", () => {
  for (const status of ["ahead", "identical", "diverged"]) {
    const { code, superseded } = run({ status });
    assert.deepEqual({ code, superseded }, { code: 0, superseded: false }, status);
  }
});

test("the first deploy has nothing to compare with", () => {
  assert.deepEqual(run({ current: "/srv/spoken/current" }), { code: 0, superseded: false, asked: "" });
});

test("a failed lookup stops the deploy", () => {
  assert.notEqual(run({ sshExit: 255 }).code, 0);
  assert.notEqual(run({ ghExit: 1 }).code, 0);
});

test("every step after the check is skipped for a superseded commit", () => {
  assert.notEqual(order, -1, "ship has no ordering step");
  const after = steps.slice(order + 1);
  assert.ok(after.some((step) => step.includes("activate.sh")));
  for (const step of after) assert.match(step, /^        if: steps\.order\.outputs\.superseded != 'true'$/m);
  for (const step of steps.slice(0, order)) assert.doesNotMatch(step, /rsync|activate\.sh/);
});

test("an older commit cannot cancel a newer one waiting to ship", () => {
  assert.match(ship, /^      queue: max$/m);
});
