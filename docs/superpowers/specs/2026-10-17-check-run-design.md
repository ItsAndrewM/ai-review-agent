# Report the review as a check run: design

A copy of issue #8 (https://github.com/ItsAndrewM/ai-review-agent/issues/8) as filed on 17 Oct 2026. The issue is the spec; this copy travels with the plan.

---

On #5 the merge box showed one row while the pull request was open: CodeRabbit's, first "Review in progress" and then "Review completed". andabot posted its summary comment 44 seconds after the pull request opened, and nothing in that box said it had been there or was still working.

CodeRabbit's row is a commit status (a `StatusContext` in the rollup, context `CodeRabbit`, description `Review in progress`). andabot's will be a check run: it gets a Details page under the Checks tab, timestamps that GitHub renders as "Successful in 44s", and a Re-run button that comes back to the App as a webhook. `docs/design.md` already reserves Checks write for a review check run.

Builds on #6, which reworks the path a review takes when the model does not call `submit_review`.

## What the run means

A green run means andabot finished reviewing that head, whatever the verdict, the way CodeRabbit's "Review completed" does. The verdict stays in the review, where a request-changes review still blocks under branch protection, and is repeated in the run's title so the row reads at a glance. The run is never re-opened or flipped when threads are resolved later; that stays the review's job.

## Lifecycle

The run is named after the bot's login (`BOT_LOGIN`), so the row reads "andabot — Approved" the way CodeRabbit's reads "CodeRabbit — Review completed". Its `external_id` is the webhook delivery id, so a row can be matched to its `review.start` line in Workers Logs, and `started_at` and `completed_at` are set.

| Moment | Status | Title | Summary | Details link |
| --- | --- | --- | --- | --- |
| A review starts: in `review`, after the skip checks and before the prompt | `in_progress` | Review in progress | Head, file count, model | None, so Details opens the Checks tab |
| The review is posted: in `submitReview`, after `createReview` | `success` | The verdict label with the non-zero counts: "Approved", "Approved: 2 suggestions", "Changes requested: 1 blocking, 2 suggestions", "Commented: 1 nitpick" | The summary comment's Markdown from `renderSummaryComment`, truncated to GitHub's cap | The summary comment |
| The review does not complete: the fallback path from #6, and any error thrown out of `review` | `failure` | Review did not complete | The reason, as in the fallback comment | The summary comment, when there is one |
| A newer head starts a review while this head's run is in progress | `cancelled` | Superseded by `abc1234` | One line naming the new head | |
| The review is skipped: closed, draft, already reviewed, already in progress, or a stale delivery | no run | | | |

Rules that follow from the table:

- Every exit from the review path that the object controls completes the run. Nothing is left in progress on purpose.
- At most one run per pull request is in progress. Starting a review for a new head cancels the previous head's run.
- A full re-review of an already-reviewed head creates a fresh run on the same commit. GitHub shows the latest run with that name.

## Reviews become single-flight

Today the object keeps one `pending` record, and a second prompt on the session queues behind the one running. A push mid-review overwrites that record. When the old run then calls `submit_review`, the head check passes against the new sha, the old findings are validated against the new diff and posted on the new commit, the old review's exit overwrites the summary comment with the fallback text, and the new head's queued prompt is answered with "Nothing to post". A full re-review of a head whose review is still running does the same with one head. The superseded row above sits on top of this, so it is fixed here:

- A newer head aborts the running review with the harness's `abort(operationId)`, which withdraws a queued prompt or aborts the run it joined. The aborted review exits quietly: no fallback comment, no change to `pending` or to the `posted:` records, and its run is completed as `cancelled` by the new head's start, never flipped to `failure` by its own exit.
- A request for a head whose review is still running, whether `@andabot full review` or a Re-run, is skipped and logged as `review.skip` with reason `in_progress`.
- The run record is keyed by head sha and carries the delivery id of the review that created it. An exit completes only the run it created, and only while the record still names it.
- The decision between start, skip and abort is a pure function of the pending record, the stored runs and the incoming event, with unit tests. The object applies it.
- Open point for the builder: a `pending` record left behind by an object that stopped mid-review, through eviction or a deploy. Find out whether Pi Durable resumes the operation after a restart. If it does not, a record older than the review budget is dead: its run is completed as failure and the new review proceeds.

## Re-run

With Checks write, GitHub subscribes the App to `check_run` and `check_suite` automatically. The per-run Re-run button sends `check_run` `rerequested`, and the Checks tab's "Re-run all checks" sends `check_suite` `rerequested`; both carry `head_sha` and `pull_requests`. The router turns either into the same review as `@andabot full review`, one per listed pull request, with the clicker as the requester. GitHub only offers Re-run to people with write access, so there is no permission call, and it sends these events only to the App that created the run, so no App id filter. A re-run on an old head's run is skipped as superseded, which is what `review` does today. An event that lists no pull requests (a fork) is ignored with a reason.

`check_suite` `requested` arrives on every push and is ignored: the pull request event already starts the review. `check_run` `created` and `completed` are ignored too. When the approval state machine's "checks completed" step lands, it has to skip andabot's own suite.

## When a check call fails

The check is cosmetic and the review is the product, so a check call never fails a review. Each call is wrapped: a failure is logged as `check.failed` with the reason and the review carries on. If the create fails there is no id, so the later complete is skipped. No retries; the next review makes a fresh run.

This covers the window after the permission is granted. The installation token is cached per pull request object for up to an hour, so an object that minted its token before the new permission was accepted gets 403 on check calls until the token expires. New pull requests mint a fresh token and are unaffected.

## What to do

1. **Permission and events.** `checks: "write"` and `check_run` in the manifest in `scripts/register-app.mjs`, and the permission table in `docs/setup.md` with a line about the token window. On GitHub: the App's Permissions & events page, Checks to Read and write, save, then accept the permission request on the installation page. Until it is accepted, check calls answer 403 and are logged.
2. **Client.** `createCheckRun` and `updateCheckRun` on `GitHubClient`, responses checked with a TypeBox schema of `{ id }`. GitHub requires `output.title` and `output.summary` together.
3. **Payloads.** A pure module that builds the four payloads (started, posted, did not complete, superseded) from the same inputs the renderer gets, with the title rules above and the truncation, and unit tests for each.
4. **Single flight.** The start, skip or abort decision as a pure function with tests; the object applies it: abort the running review when a newer head starts, skip a head already in progress, exit an aborted review quietly, and keep the run record by head with the delivery id.
5. **The object.** Create on start and store the record; complete on post; fail on the fallback path and on a thrown error; cancel the previous head's run when a new head's review starts. All calls go through one wrapper that logs `check.failed` and returns.
6. **Router.** `check_run` `rerequested` and `check_suite` `rerequested` become a full review per listed pull request; `WebhookPayload` gains the members it needs (head sha and pull request numbers for both); the other check events are ignored with a reason. Tests in `test/route.test.ts`.
7. **Design doc.** The permissions line (Checks write, no longer optional), the events table (`check_run` and `check_suite` rerequested, `check_suite` requested ignored for now), the Post step of the pipeline, the state list (run record by head), and a line that reviews are single-flight per pull request.

## Not in scope

- Annotations on the diff. Findings are already review comments with threads people can answer and resolve.
- Custom action buttons on the run. Re-run covers it.
- Making the check required. The repository is private on the Free plan, which has no branch protection, and #3's CI check would be the first to require.
- A "review in progress" comment like CodeRabbit's.
- The approval state machine's "checks completed" step.
- Retrying failed check calls.
- Commit statuses.

## Done when

- Unit tests cover the four payloads, the title for each verdict and count, the truncation, the start-skip-abort decision, the two `rerequested` routes and the ignored check events.
- Opening a pull request against this repository shows "andabot — Review in progress" in the merge box within seconds, and the row completes with the verdict title, a duration, and a Details link that opens the summary comment.
- Pushing a commit while a review runs leaves the old commit's run cancelled as "Superseded by …", the new head with its own run, no findings from the old head on the new commit, and one summary comment, for the new head.
- `@andabot full review` typed while a review runs is skipped as in progress and starts nothing.
- Re-run on a completed run, from the row and from "Re-run all checks", starts a new review and a new run on the same head.
- With `REVIEW_MODEL` pointed at a model that does not exist, the run completes as failure titled "Review did not complete" and the fallback summary comment still appears.
- `check.failed` does not appear in Workers Logs outside the permission window.

