# Causal link rules

A `caused_by` or `job_origin` link names its cause by some set of IDs. This page says when the stored reports support that link, which run the link supplies, and when the evidence conflicts. It extends [Run, trace, and event linkage](./run-trace-linkage.md).

`pkg/linkage/link_model_tests.blood` is the reference model of these rules. `pkg/linkage/link_cases_tests.blood` holds the written cases and generated graphs that check them.

## Terms

- A **report** is one stored event other than the event that carries the link.
- The **source** is the event that carries the link. A **writer** is a database source without its own trace or request.
- A **selector** is one part of the link: the named event, an exact span (`trace_id` with `span_id`), a trace alone, a request, a job, a verification, a checkpoint, a scenario, or a run. A selector that no report matches is ignored, except that a named event and an exact span must exist.
- The **component** of a report is every report reachable from it through exact spans and request IDs.
- A **verdict** is linked with a run, linked without a run, unknown, or conflicting.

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

1. **One verdict.** Each source and link has one verdict, taken from all evidence. Every query uses it. A narrower view can only weaken it, including `writer_known`.
2. **Support and contradiction are separate.** A report that is conflicting, ungrounded or outside the view cannot support a link. It can still contradict one.
3. **Scope.** A report counts unless its project or fork is explicitly different from the source's, or from the fork the link names. If the source has no scope and the complete match has one, runs from an explicitly different scope do not count. A writer without a project gets no link when two projects claim the request it names. An unscoped report cannot stand in for a foreign owner of the same ID, even when that owner is itself conflicting.
4. **Identity.** A component follows exact spans and request IDs, and never passes through an explicitly foreign report. It does not follow traces, jobs, verifications, checkpoints or scenarios.
5. **Derived values.** A trace or request inherited from a transaction counts as the report's own for every selector.
6. **Vetoes.** Each selector needs a report that can have every ID the link names. A value the report states decides for it. For a value it omits, any contrary value in its component rules it out. If it was selected by a trace, job, verification, checkpoint or scenario, so does a contrary value on any other report selected the same way, or in that report's component. The reports chosen for different selectors must also agree on the IDs that the link omits.
7. **Several values.** When a component holds several values for a field, one report in it must state the link's value for every disputed field at once. That report must be eligible. If the dispute is on the exact span of the report being checked, the settling report must be on that span too.
8. **Runs.**
   - Runs on a request or exact span that the link names must agree. So must runs on a trace, but only when the link names no span, and a report about a different request does not count there.
   - A replay never disputes the run of the original. A report about a different verification, checkpoint, scenario or job neither disputes nor supplies a run.
   - Reports selected by event, span, request, job or trace supply the run.
   - Runs around a selected report that states none can only veto.
   - Reports selected only by verification, checkpoint or scenario supply the run when nothing above does, and only if they all agree. Such a report cannot supply the run if it states a value for a field on which the component of a report selected by event, span or request holds several values, because it may describe another attempt.
   - If an unscoped report supplies the run while a scoped report shares the request, any other run on the trace conflicts, whatever its request.
   - A link without support is conflicting when the reports it names state two runs, and unknown otherwise.
9. **Span conflicts.** A carrier conflict, or two values for run, project, fork, request, verification, checkpoint or scenario, affects every report of that exact span.
10. **Named events.** An ID that the named event states itself does not bring in a run from other reports, even when the event has no run. Rule 8 still applies to every request, trace or span the link names.
11. **Run-only links.** A run ID claimed by two projects supports no link, whatever the fork.
12. **Unknown stays unknown.** Timestamps, ports and arrival order never affect a verdict.
