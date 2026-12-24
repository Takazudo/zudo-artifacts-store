import type { GitTransport, PushOutcome, PushRequest, RefusalClass } from "../transport.js";

/**
 * One scripted transport fault, consumed by the next `push`.
 * - `lose-response`: the push really happens, but the caller sees `uncertain`
 * - `throw-after-send`: the push really happens, then the transport throws
 * - `refuse`: answer a refusal without contacting the remote
 * - `before-send`: run a hook (e.g. move the remote head) and then push
 */
export type TransportFault =
  | { kind: "lose-response" }
  | { kind: "throw-after-send" }
  | { kind: "refuse"; refusal: RefusalClass }
  | { kind: "before-send"; run: () => void | Promise<void> };

export interface FaultInjectingTransport extends GitTransport {
  inject(...faults: TransportFault[]): void;
  /** Push requests the wrapper received, including those it refused. */
  readonly pushes: PushRequest[];
}

export function faultInjectingTransport(inner: GitTransport): FaultInjectingTransport {
  const queue: TransportFault[] = [];
  const pushes: PushRequest[] = [];
  return {
    id: `faulty:${inner.id}`,
    pushes,
    inject: (...faults) => { queue.push(...faults); },
    readRemoteHead: (...args) => inner.readRemoteHead(...args),
    ...(inner.updateRefs ? { updateRefs: inner.updateRefs.bind(inner) } : {}),
    async push(request): Promise<PushOutcome> {
      pushes.push(request);
      const fault = queue.shift();
      if (fault?.kind === "refuse") return { kind: "refused", refusal: fault.refusal, gitEffect: "none" };
      if (fault?.kind === "before-send") await fault.run();
      const outcome = await inner.push(request);
      if (fault?.kind === "lose-response") return { kind: "uncertain", reason: "network" };
      if (fault?.kind === "throw-after-send") throw new Error("transport crashed after sending");
      return outcome;
    },
  };
}
