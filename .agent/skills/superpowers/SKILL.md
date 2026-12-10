---
name: superpowers
description: Use for multi-step engineering work to find root causes, plan minimal changes, test them, and verify before reporting completion.
---

# Superpowers

Use this workflow for non-trivial engineering tasks:

1. **Investigate before fixing.** Read the relevant code and errors, reproduce the issue when possible, trace the data/control flow, and identify the root cause. State a specific hypothesis and the evidence supporting it; do not make symptom-driven changes.
2. **Plan before editing.** Identify the smallest set of files and changes that satisfies the request. For multi-step work, write a concise ordered plan with a verification command or observable result for each step.
3. **Test the behavior.** Add or identify a focused test that exercises the requested behavior. For a bug, reproduce the failure first when practical, then make one minimal change and run the test again.
4. **Verify before reporting.** Run the relevant tests, build, or browser check after the final edit. Read the actual output and report only what it proves; distinguish unverified behavior and environment limitations.

Keep changes scoped to the request. If evidence disproves the hypothesis, return to investigation rather than layering on fixes. For UI work, verify the rendered result in a real browser when one is available.
