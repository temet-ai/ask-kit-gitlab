// Scripts work on another project than the folder's own: by URL, by path, or by the name of a checkout. No network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeGlab, matching, parseRepo } from "../glab.mjs";
import activity from "../scripts/activity.mjs";
import ciFailure from "../scripts/ci-failure.mjs";
import find from "../scripts/find.mjs";
import mrChanges from "../scripts/mr-changes.mjs";
import mrStatus from "../scripts/mr-status.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "watch-gitlab-"));
try {
  const checkout = (folder, url) => {
    const dir = path.join(tmp, folder);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "lantern", dir]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", url]);
  };
  checkout(".", "https://gitlab.com/ankh/tools/certs.git");
  checkout("repositories/watch/night-watch", "git@gitlab.com:ankh/watch/night-watch.git");
  checkout("repositories/watch/night-watch-review", "git@gitlab.com:ankh/watch/night-watch.git");
  checkout("repositories/watch/night-watch-ui", "git@gitlab.com:ankh/watch/night-watch-ui.git");
  checkout("repositories/watch/docs", "git@gitlab.com:ankh/watch/docs.git");
  checkout("repositories/guild/docs", "git@gitlab.example.com:ankh/guild/docs.git");

  const calls = [];
  const note = (author, body, extra = {}) => ({ author: { username: author }, body, created_at: "2026-01-01T10:00:00Z", resolvable: true, resolved: false, ...extra });
  const long = "Fixed. ".repeat(60);
  const executor = async (args) => {
    calls.push(args);
    const e = args[1].split("?")[0];
    const reply = /\/discussions$/.test(e)
      ? [
          { id: "d1", notes: [note("vimes", "use {id} here"), note("carrot", long)] },
          { id: "d2", notes: [note("vimes", "done", { resolved: true })] },
          { id: "d3", notes: [{ system: true, body: "added 1 commit" }] },
        ]
      : /\/merge_requests$/.test(e)
        ? [{ iid: 7, title: "Lantern", updated_at: "2026-01-01" }]
        : /\/merge_requests\/\d+$/.test(e)
          ? { iid: 7, title: "Lantern", state: "opened", head_pipeline: { id: 90, status: "failed" } }
          : /\/pipelines\/\d+$/.test(e)
            ? { id: 90, status: "failed" }
            : /approvals$/.test(e)
              ? {}
              : [];
    return { code: 0, out: JSON.stringify(reply), err: "" };
  };
  const glab = makeGlab({ repo: "https://gitlab.com/ankh/tools/certs.git", cwd: tmp, executor });
  const touched = async (run) => {
    calls.length = 0;
    const result = await run();
    return { result, projects: [...new Set(calls.map((a) => decodeURIComponent(a[1].match(/^projects\/([^/?]+)/)[1])))], hosts: [...new Set(calls.map((a) => a[a.indexOf("--hostname") + 1]))] };
  };

  // A page under a project names the project.
  for (const page of ["", "/", "/-/merge_requests/7", "/-/merge_requests/7/diffs?tab=x#note_1", ".git", "/-/pipelines/90"]) assert.deepEqual(parseRepo("https://gitlab.com/ankh/watch/night-watch" + page), { host: "gitlab.com", path: "ankh/watch/night-watch" });

  // Checkouts come once per project, and a name prefers the project called exactly that.
  assert.equal(glab.projects().length, 5);
  assert.deepEqual(glab.projects("night watch").map((p) => [p.path, p.folder]), [["ankh/watch/night-watch", "repositories/watch/night-watch"]]);
  assert.deepEqual(glab.projects("watch/docs").map((p) => p.path), ["ankh/watch/docs"]);
  assert.deepEqual(matching(glab.projects(), "watch ui").map((p) => p.path), ["ankh/watch/night-watch-ui"]);
  assert.throws(() => glab.target({ project: "docs" }), /several projects.*ankh\/watch\/docs|several projects.*ankh\/guild\/docs/);
  assert.throws(() => glab.target({ project: "unseen" }), /not a project checked out here.*night-watch/);
  assert.throws(() => glab.target({ mr: "lantern" }), /not a merge request number/);
  assert.equal(glab.target({ project: "ankh/elsewhere/palace" }).glab.repo, "ankh/elsewhere/palace");

  // Every script reads only the project named, and says which it was.
  const url = "https://gitlab.com/ankh/watch/night-watch/-/merge_requests/7";
  const runs = [
    () => mrStatus({ glab }, { mr: url }),
    () => mrChanges({ glab }, { mr: url }),
    () => ciFailure({ glab }, { mr: url }),
    () => ciFailure({ glab }, { pipeline: "https://gitlab.com/ankh/watch/night-watch/-/pipelines/90" }),
    () => find({ glab }, { project: "night watch", query: "lantern" }),
    () => activity({ glab }, { project: "night watch" }),
  ];
  for (const run of runs) {
    const t = await touched(run);
    assert.deepEqual([t.result.project, t.projects], ["ankh/watch/night-watch", ["ankh/watch/night-watch"]]);
  }
  assert.deepEqual((await touched(() => mrStatus({ glab }, { project: "guild docs", mr: "!7" }))).hosts, ["gitlab.example.com"]);
  assert.deepEqual((await touched(() => mrStatus({ glab }, { mr: 7 }))).projects, ["ankh/tools/certs"]);

  // Another project's client keeps the act check.
  await assert.rejects(glab.at("ankh/watch/docs").api("projects/:id/issues", { method: "POST", fields: { title: "x" } }), /not in this ask/);

  // With no number: the folder's branch, never another project's.
  const cur = await touched(() => mrStatus({ glab }));
  assert.equal(cur.result.iid, 7);
  assert.ok(calls[0][1].includes("source_branch=lantern"));
  await assert.rejects(mrStatus({ glab }, { project: "night watch" }), /needs `mr` or `branch`/);

  // threads: every reply in full, resolved ones too, without system notes.
  assert.equal(cur.result.threads, undefined);
  const { threads, unresolved } = await mrStatus({ glab }, { mr: 7, threads: true });
  assert.deepEqual(threads.map((t) => [t.id, t.resolved, t.notes.length]), [["d1", false, 2], ["d2", true, 1]]);
  assert.equal(threads[0].notes[1].body, long);
  assert.equal(unresolved.length, 1);

  // Threads and jobs GitLab refuses are null with a note, not "none".
  const refusing = makeGlab({ repo: "ankh/tools/certs", cwd: tmp, executor: async (a) => (/discussions|\/jobs/.test(a[1]) ? { code: 1, out: "", err: "401 Unauthorized" } : executor(a)) });
  const part = await mrStatus({ glab: refusing }, { mr: 7, threads: true });
  assert.deepEqual([part.unresolved, part.threads, part.pipeline.jobs], [null, null, null]);
  assert.match(part.note, /discussion threads could not be read.*401/);
  console.log("ok: scripts read the project a URL, path or name means, the current branch's merge request, and full threads");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
