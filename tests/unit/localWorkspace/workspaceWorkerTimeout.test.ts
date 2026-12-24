import { afterEach, expect, it, vi } from 'vitest';
import { createWorkspaceWorkerClient } from '../../../services/localWorkspace/workspaceWorkerClient';
import * as protocol from '../../../services/localWorkspace/workspaceWorkerProtocol';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

// Only the deadline is under test, so the frame description is given rather than built from a full batch.
it.each([['workspace-command', 'create-and-activate-project', 120_000], ['workspace-command', 'close-project', 30_000],
  ['inspect-workspace-command', 'create-and-activate-project', 30_000]])('%s with %s times out after %d ms', async (requestType, workspaceIntent, limit) => {
  vi.useFakeTimers();
  vi.spyOn(protocol, 'describeRequest').mockReturnValue({ context: { requestType, admissionId: 1 }, workspaceIntent } as never);
  const client = createWorkspaceWorkerClient(() => ({ postMessage() {}, addEventListener() {}, removeEventListener() {}, terminate() {} }));
  let failure: unknown;
  client.request({} as never).catch(error => { failure = error; });
  await vi.advanceTimersByTimeAsync(limit - 1);
  expect(failure).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(failure).toMatchObject({ code: 'timeout', outcome: 'unknown' });
});
