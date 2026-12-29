# Causal link rules

A `caused_by` or `job_origin` link names its cause by some set of IDs. This page says when the stored reports support that link, which run the link supplies, and when the evidence conflicts. It extends [Run, trace, and event linkage](./run-trace-linkage.md).

`pkg/linkage/link_model_tests.blood` is the reference model of these rules. `pkg/linkage/link_cases_tests.blood` holds the written cases and generated graphs that check them.

## Terms

- A **report** is one stored event other than the event that carries the link.
- The **source** is the event that carries the link. A **writer** is a database source without its own trace or request.
- A **selector** is one part of the link: the named event, an exact span (`trace_id` with `span_id`), a trace alone, a request, a job, a verification, a checkpoint, a scenario, or a run. Rule 12 says which of them must match a stored report.
- The **component** of a report is every report reachable from it through exact spans and request IDs.
- A **verdict** is linked with a run, linked without a run, unknown, or conflicting.
- A report can **anchor** its transaction when it states a trace or request, and it is no snapshot diff. If it is not from a transaction journal or SQLite changeset, an action, a job, or a run on an instrumented span or localhost request is enough too.
- A report is **grounded** when the evidence shows what it belongs to. A report with a conflict, a broken replay isolation or an invalid parent is never grounded, and neither is a snapshot diff. Any other report is grounded when one of these holds:
  - It states a trace or request itself. For a report that is not from a transaction journal or SQLite changeset, an action, job, attempt, model call or verification is enough too. So is a run on an explicit invariant check, a replay, an instrumented span or a localhost request.
  - Its parent span, or the event that anchors its transaction, is grounded and not of another project or fork.
  - One of its own causal links is linked with grounded reports as the only support.

## Priorities

When two rules pull in different directions, the earlier line wins.

1. A link never contradicts the evidence.
2. A link that one eligible report matches completely works, unless rule 8 finds another run on an ID the link names.
3. A redundant report, or one report split in two on the same exact span, never creates a link. A report split in two that share only its request may turn an unlinked result into a link only when the split:
   - moves a value contrary to the link, or to another report chosen for it, off the selected report or off that report's exact span;
   - moves a report, or the value that caused the conflict, off a conflicted span; or
   - moves the run off the selected report, and the result has no run.

   A run gained this way must come from an eligible report that the link selects by event, span, request, job or trace. A verification, checkpoint or scenario may supply it only when something left a conflicted span, or when the report that states the run says nothing about the contrary values that moved.

## Rules

1. **One verdict.** Each source and link has one verdict, taken from all evidence. Every query uses it. A narrower view can only weaken it, including `writer_known`. It keeps a link only while the evidence it still sees names the same cause in the same project and fork.
2. **Support and contradiction are separate.** A report that is conflicting, ungrounded or outside the view cannot support a link. It can still contradict one.
3. **Scope.** A report counts unless its project or fork is explicitly different from the source's, or from the fork the link names. If the source has no scope and the chosen reports have one, runs from an explicitly different scope do not count, whichever ID they are found by. A writer without a project gets no link when two projects claim the request it names. An unscoped report cannot stand in for a foreign owner of the same ID, even when that owner is itself conflicting. A link that names a fork other than its source's shows a conflict on the source. So does a named event of another project or fork, whatever else is wrong with that event.
4. **Identity.** A component follows exact spans and request IDs, and never passes through an explicitly foreign report. It does not follow traces, jobs, verifications, checkpoints or scenarios.
5. **Derived values.** A trace or request inherited from a transaction counts as the report's own for every selector. A report also holds each request, job, verification, checkpoint and scenario on which the reports of its exact span state exactly one value. Reports of that span whose project or fork differs from its own are left out of this.
6. **Vetoes.** Each selector needs a report that can have every ID the link names. A value the report holds decides for it. For a value it omits, any contrary value in its component rules it out. If it was selected by a trace, job, verification, checkpoint or scenario, so does a contrary value in the component of any other report selected the same way, even where that other report states a value of its own. The reports chosen for different selectors must also agree on the IDs that the link omits: one single set of values has to fit all of them at once. Agreement of each two is not enough. A report chosen for several selectors agrees with itself. Reports found through a run the link names need not match its other IDs, because one run holds many requests.
7. **Several values.** When a component holds several values for a field, one report in it must state the link's value for every disputed field at once. That report must be eligible. Nothing settles a contrary value on the exact span of the report being checked.
8. **Runs.** A report states its own run and every run that a carrier conflict on it names. All of them count wherever runs are compared.
   - Runs on a request or exact span that the link names must agree. So must runs on a trace, but only when the link names no span, and a report about a different request does not count there.
   - A run on the job that the link names also counts, even when its report was not chosen, if the component of that report states every request, job, verification, checkpoint and scenario in the link. IDs that no report states are left out of this.
   - A run that the link names is the run it supplies. A different run on the request, trace, span or job it names conflicts. A different run on its verification, checkpoint or scenario does not, because many runs can share those.
   - A replay never disputes the run of the original. A report about a different verification, checkpoint, scenario or job neither disputes nor supplies a run.
   - Reports selected by event, span, request, job or trace supply the run.
   - Runs around a selected report that states none can only veto.
   - Reports selected only by verification, checkpoint or scenario supply the run when nothing above does, and only if they all agree. Such a report cannot supply the run if it states a value for a field on which the component of a report selected by event, span or request holds several values, because it may describe another attempt. If one of these reports has a component that states every ID in the link, differing runs conflict even when none of them can supply the run.
   - If an unscoped report supplies the run while a scoped report shares the request, any other run on the trace conflicts, whatever its request.
   - A link without support is conflicting when the reports it names state two runs, or another run than the link, and unknown otherwise. Those are the reports on its request, span or trace, the event it names, and the reports on its job. The named event and the reports on the job do not count when they contradict an ID in the link. Replays and reports of a foreign scope never count.
9. **Span conflicts.** A carrier conflict, or two values for run, project, fork, request, verification, checkpoint or scenario, affects every report of that exact span, even one that already has another conflict. A project or fork that a report has only through its own link is compared too. For run, project and fork, a report that states the trace itself also disagrees by leaving out what another one states. A report that inherits its trace from a transaction is compared only by the values it has. The conflict does not reach reports off that span through their request. A run, project or fork conflict of one report also affects the other reports of its transaction. So does any other conflict of a report that can anchor the transaction. The transaction then supplies no run, project, fork, trace or request. A report that is already on a span through the transaction's trace stays on that span, but a link to the trace alone does not find it any more. A report with a conflict from its own links also keeps links from using its exact span, while the other reports of that span stay clean.
10. **Named events.** A job, verification, checkpoint or scenario that the named event or its exact span states does not bring in a run from other reports, even when the event has no run. Rule 8 still applies to every request, trace or span the link names.
11. **Run-only links.** A run ID claimed by two projects supports no link, whatever the fork.
12. **What a link must name.** A named event or exact span must be stored. Any other link needs a run it names, or at least one ID that a stored report states. IDs that no report states are otherwise ignored. A link that names only verifications, checkpoints or scenarios supports nothing.
13. **Unknown stays unknown.** Timestamps, ports and arrival order never affect a verdict.

## What a writer's record shows

The shared verdict of rule 1 counts ungrounded reports as support. It decides the run and the conflict that the source shows. The writer is known only when the grounded reports alone also link it. If both verdicts name a run, it must be the same run. Otherwise the writer is unknown, without a run, even where the grounded reports alone would be conflicting. An ungrounded report cannot make a writer known, but it may state the run when the grounded reports alone give none. An HTTP source needs no grounded report.

An event without grounded evidence shows no run, project or transaction anchor that it only derived, and it supplies none of them to other events. The evidence behind it is then judged without them.

A run conflict on the source names the run in the link, if any, and the runs of these reports:

- When the link has support: every report whose run counted under rule 8, and every report on its job, in the scope of the chosen reports. So it names no run of a foreign scope, and none of another request on the trace, except where rule 8 lets any run on the trace conflict.
- When the link has no support: the reports that rule 8 finds in dispute.
- When the conflict comes from the named event: the runs in that conflict, and the reports that the link names in the scope of that event.

A database writer in such a conflict still keeps the snapshots of those runs from being credited. It does not affect a snapshot of another run, unless the two share a fork, process or connection.

A database writer that no evidence ties to a run, and that states no project, may have written to any database. It keeps the snapshots in every project from being credited until its project is known. A writer that states a run but no project does the same to a snapshot without a run, when the reports around it disagree on its scope.

## Links to a cause that is not stored

A link whose IDs match no stored report is unknown. It does not make the writer known, and it does not credit a snapshot to a run. The link appears when a report of the cause arrives, and disappears if that report is no longer stored.

This does not make attribution depend on arrival order. The same stored events always give the same answer, whatever order they arrived in. New evidence can turn unknown into linked.

## Links that depend on each other

What one event derives can depend on what others derive, so the resolver works in rounds. Each round reads only the results of the round before, and the first starts from what the events state themselves. The rounds of a group of related events are the same whatever else is stored.

Some events keep changing each other in a circle and never agree. An event that loses or replaces a value more than eight times is **unsettled**: a run, a project, a fork, a conflict or an unclear scope. It keeps what it states itself, and nothing is derived for it. It supports no link, supplies nothing to other events and leaves its transaction without an anchor. It is unknown, unless it has a conflict from its own evidence.

A run or project has to go back to an event that states it, or for a run also to a link that names it. If its source stops counting while the rounds are still running, the events behind it could keep the value alive by supplying it to each other. The resolver looks for such values when the rounds end. The events that have them show no derived run or project and supply none.

## Known limit

A few request splits still create a link, or gain a run, outside the three cases under priority 3. The checks report them as failures. Trying every split of the 9 million graphs with up to four reports finds 1,058 in 127 million request splits. Of these, 706 gain a run, and in 556 of them the result was a link without a run before. None of 60 million span splits creates a link or gains a run. The known shapes are:

- A value leaves a conflicted span for a report that the link does not select.
- A checkpoint leaves a report that sits beside a different checkpoint on the same request.
- The named report leaves a span on which another report states a different verification.
- A report on the link's request states the run, and the run leaves a verification, or a span with a verification, that another report on that request contradicts.

One more kind is counted on its own, 102,998 times in the same splits. An ID of the link leaves the named event, so rule 10 no longer holds back the run of another report that states this ID. A link without a run then gains that run.

A stored conflict keeps its first 64 claims, in the order of their carriers, and sets `claims_truncated` when it leaves some out. With more than 64 reports on one span, a run that only a later report states can be missing from the conflict. The verdict itself uses all of them.

A writer can stay unknown because of another writer that is refused in the same step. The last check refuses both and does not try the first again without the second. No writer becomes known this way.

Two kinds of chain cost time that grows with the square of their length. In one, each event links to the event before it, and a run passes along the whole chain. In the other, each writer is refused only after the writer before it, which starts the grounding again every time. At 2,000 events, one resolution takes about 6.5 seconds for the first and 0.9 seconds for the second. This is a native `--release` run on one core of a shared 16-core ARM server (Neoverse V2) that was busy with other work. The first takes about 1.5 seconds at 1,000 events. 2,000 ordinary linked events take less than 0.2 seconds.

The VM stops a test after 64 MiB of allocations in total. One chain of 64 linked events fits in that, and one of 96 does not. Long chains can only be tested natively.
