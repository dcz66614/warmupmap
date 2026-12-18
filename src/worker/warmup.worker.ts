// Dedicated Web Worker entry for WarmupMap analysis (P051-T008).
//
// PROJECT_BOOK section 9.1 fixes a single Dedicated Web Worker for
// DAG validation, indicator computation, time alignment, and report
// generation, so analysis never blocks the UI thread (section 4.3).
// This entry is deliberately thin: it adapts worker messages to the
// shared pipeline in protocol.ts (validateInput + analyzeWarmup via
// executeAnalysis) and posts progress / result / error responses
// back. All computation lives in the pure core; nothing here reads
// files, touches the network, or persists anything.
//
// The worker scope is typed structurally (postMessage + onmessage)
// instead of via the WebWorker lib, because the project tsconfig
// uses the DOM lib for the UI and the two libs conflict.

import {
  executeAnalysis,
  isAnalyzeRequest,
  type WorkerResponse,
} from "./protocol";

type WorkerScope = {
  postMessage: (message: WorkerResponse) => void;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  if (!isAnalyzeRequest(event.data)) return;
  const { requestId, input } = event.data;
  void (async () => {
    try {
      const outcome = await executeAnalysis(input, (stage) => {
        scope.postMessage({ type: "progress", requestId, stage });
      });
      if (outcome.ok) {
        scope.postMessage({ type: "result", requestId, report: outcome.report });
      } else {
        scope.postMessage({ type: "error", requestId, errors: outcome.errors });
      }
    } catch (e) {
      scope.postMessage({
        type: "error",
        requestId,
        errors: [
          {
            code: "WORKER_EXCEPTION",
            path: "",
            message: `analysis pipeline threw: ${e instanceof Error ? e.message : String(e)}`,
          },
        ],
      });
    }
  })();
};
