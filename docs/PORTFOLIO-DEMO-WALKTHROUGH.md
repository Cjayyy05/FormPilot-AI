# Offline portfolio walkthrough

Use the [offline quick start](../README.md#offline-quick-start) to start the dashboard and mock ERP. The walkthrough uses a fresh data directory, a synthetic invoice, and paused Gemini.

1. Open the dashboard and choose **New workflow → Supplier Invoice Entry**. Upload the [Meranti sample invoice](../demo-invoices/01-normal-meranti.pdf).
2. Read the PDF and enter its five values in the review form. Select **Save reviewed invoice**, then **Start browser automation**. Chromium fills the local ERP form.
3. In the execution detail, compare the reviewed input with the prepared draft. The run stops at **awaiting approval**. Leave the draft there and open the mock ERP records page to confirm no record was created.

## What to inspect

- **Recorded workflows.** See the [guided dry run](../evidence/beginner-friendly/demo1-step6-test-passed.png) and [ambiguous binding review](../evidence/beginner-friendly/demo2-ambiguity-refusal.png). A sample-value collision pauses the workflow for a choice.
- **Recovery replay.** See the [before-and-after proposal](../evidence/beginner-friendly/demo4-recovery-before-after.png) and [disposable replay results](../evidence/beginner-friendly/demo4-disposable-replay-results.png). The replay checks the proposed change against separately supplied expectations without applying it to the published workflow.
- **Real application preparation.** The offline Docker walkthroughs record the held operation and independent readback on Dolibarr and EspoCRM. [Dolibarr walkthrough results](../evidence/guided-ai-live-validation/offline-real-app-walkthrough/walkthrough-summary.json) · [EspoCRM recheck](../evidence/espocrm-policy-fix/walkthrough-summary.json)

The [Run 4 report](GUIDED-AI-LIVE-VALIDATION-RUN4-REPORT.md) documents the separate live Gemini evaluation.
