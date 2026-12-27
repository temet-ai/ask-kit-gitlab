export const meta = {
  purpose:
    "Where a merge request stands: state, whether it merged and by which commit, mergeable or conflicts, the pipeline with each job's result, approvals given and still needed, the discussion threads still unresolved with their last note, and how many files it changes. With `threads`, every discussion in full, resolved or not. Without `mr`, the merge request of the current branch (or of `branch`).",
  params: {
    project: "group/project, a GitLab URL, or the name of a project checked out under this folder; optional (default: this folder's project)",
    mr: "merge request number (iid) or URL, optional",
    branch: "source branch, optional (default: the current branch's)",
    threads: "true for every discussion with all its notes in full (who replied what), default false",
  },
  returns:
    "{project, iid, title, state, draft, author, source, target, url, merged:{by, at, commit, squashCommit}|null, mergeable:{status, conflicts, blockingDiscussionsResolved}, pipeline:{id, status, url, jobs:{total, byStatus, failed:[{id, name, stage, allowFailure}], running:[name]}}|null, approvals:{required, left, approvedBy:[name], rules:[{name, approved, needs}]}|null, unresolved:[{id, path, line, author, last}], threads?:[{id, path, line, resolved, notes:[{author, at, body}]}], changesCount, labels, updated, note?} (unresolved, threads and jobs are null, with a note, when GitLab refused them)",
  example: 'await scripts.run("mr-status", { mr: 12 })',
};

export default async function ({ glab }, { project, mr, branch, threads = false } = {}) {
  const here = glab;
  const target = glab.target({ project, mr });
  glab = target.glab;
  let iid = target.mr;
  if (!iid) {
    if (!branch && glab.repo !== here.repo) throw new Error(`mr-status needs \`mr\` or \`branch\` for ${glab.repo}: the current branch is another project's`);
    // Not `glab mr view`: with the -R every call carries, it asks for a number.
    branch ??= await glab.branch();
    if (!branch) return { note: "no branch is checked out here; pass `mr` or `branch`" };
    const found = await glab.api("projects/:id/merge_requests", { fields: { source_branch: branch, state: "all", scope: "all", order_by: "updated_at", per_page: 1 } });
    iid = found?.[0]?.iid ? String(found[0].iid) : null;
    if (!iid) return { note: `no merge request found for ${branch}` };
  }
  const m = await glab.api(`projects/:id/merge_requests/${iid}`);
  const name = (u) => u?.name ?? u?.username ?? null;

  const hp = m.head_pipeline ?? m.pipeline;
  // A part that could not be read is null with a note, never an empty list: "no open threads" would be false.
  const notes = [];
  const unread = (what) => (e) => (notes.push(`${what} could not be read: ${e.message.slice(0, 300)}`), null);
  const jobsP = hp?.id ? glab.api(`projects/:id/pipelines/${hp.id}/jobs`, { fields: { per_page: 100 }, paginate: true }).catch(unread("the pipeline's jobs")) : null;
  const discussionsP = glab.api(`projects/:id/merge_requests/${iid}/discussions`, { paginate: true }).catch(unread("discussion threads"));
  const approvalsP = glab.api(`projects/:id/merge_requests/${iid}/approvals`).then((a) => ({ a }), (e) => ({ e }));
  const rulesP = glab.api(`projects/:id/merge_requests/${iid}/approval_state`).then((r) => r.rules ?? [], () => []);

  let pipeline = null;
  if (hp?.id) {
    const jobs = await jobsP;
    const byStatus = {};
    for (const j of jobs ?? []) byStatus[j.status] = (byStatus[j.status] ?? 0) + 1;
    pipeline = {
      id: hp.id,
      status: hp.status,
      url: hp.web_url,
      jobs: jobs && {
        total: jobs.length,
        byStatus,
        failed: jobs.filter((j) => j.status === "failed").map((j) => ({ id: j.id, name: j.name, stage: j.stage, allowFailure: !!j.allow_failure })),
        running: jobs.filter((j) => ["running", "pending"].includes(j.status)).map((j) => j.name).slice(0, 15),
      },
    };
  }

  // Approvals are a paid feature on some tiers; a refusal is reported, not fatal.
  let approvals = null;
  const ar = await approvalsP;
  if (ar.e) approvals = { note: `approvals not available: ${ar.e.message.slice(0, 300)}` };
  else {
    const a = ar.a;
    const rules = await rulesP;
    approvals = {
      required: a.approvals_required ?? null,
      left: a.approvals_left ?? null,
      approved: a.approved ?? null,
      approvedBy: (a.approved_by ?? []).map((x) => name(x.user)),
      rules: rules.map((r) => ({ name: r.name, approved: r.approved, needs: r.approvals_required, by: (r.approved_by ?? []).map(name) })).slice(0, 15),
    };
  }

  const discussions = await discussionsP;
  const unresolved = discussions && discussions
    .filter((d) => d.notes?.some((n) => n.resolvable) && !d.notes.filter((n) => n.resolvable).every((n) => n.resolved))
    .map((d) => {
      const first = d.notes[0];
      const last = d.notes[d.notes.length - 1];
      return {
        id: d.id,
        path: first.position?.new_path ?? null,
        line: first.position?.new_line ?? first.position?.old_line ?? null,
        author: first.author?.username,
        last: `${last.author?.username}: ${String(last.body ?? "").replace(/\s+/g, " ").slice(0, 200)}`,
        notes: d.notes.length,
      };
    });

  return {
    project: glab.repo,
    iid: m.iid,
    title: m.title,
    state: m.state,
    draft: !!m.draft,
    author: m.author?.username,
    source: m.source_branch,
    target: m.target_branch,
    url: m.web_url,
    merged: m.state === "merged" ? { by: name(m.merged_by ?? m.merge_user), at: m.merged_at, commit: m.merge_commit_sha?.slice(0, 10) ?? null, squashCommit: m.squash_commit_sha?.slice(0, 10) ?? null } : null,
    closedAt: m.state === "closed" ? m.closed_at : null,
    mergeable: { status: m.detailed_merge_status ?? m.merge_status, conflicts: !!m.has_conflicts, blockingDiscussionsResolved: m.blocking_discussions_resolved ?? null },
    pipeline,
    approvals,
    unresolved,
    ...(threads
      ? {
          threads: discussions && discussions
            .map((d) => ({ d, notes: (d.notes ?? []).filter((n) => !n.system) }))
            .filter((x) => x.notes.length)
            .map(({ d, notes }) => {
              const can = notes.filter((n) => n.resolvable);
              const at = notes[0].position;
              return { id: d.id, path: at?.new_path ?? null, line: at?.new_line ?? at?.old_line ?? null, resolved: can.length ? can.every((n) => n.resolved) : null, notes: notes.map((n) => ({ author: n.author?.username, at: n.created_at, body: n.body })) };
            }),
        }
      : {}),
    changesCount: m.changes_count ?? null,
    labels: m.labels,
    updated: m.updated_at,
    ...(notes.length ? { note: notes.join("; ") } : {}),
  };
}
