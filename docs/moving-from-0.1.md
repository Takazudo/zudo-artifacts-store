# Moving from 0.1

0.1 copied checkpoints to Git in the background. In 0.2 an application waits for
its commit and can treat Git as the source of truth. 0.1.x stays on npm, and
nothing forces a move. Pin the exact version until you are ready.

## What replaces what

| 0.1 | 0.2 |
| --- | --- |
| `runDeliverySlice` | `prepareCommits`, then `pushPrepared` |
| `DeliveryIntent` | A `CommitRequest`. Your own table keeps the frozen inputs |
| `SnapshotLoader` | `content: { kind: "full", manifest, files }` |
| `DestinationResolver` | `repository` and `credential` arguments |
| `DeliveryStore`, leases, delivery states, `deliveryStatus` | One row per repository in your database with `base`, the intended commit and the frozen inputs |
| `needsReconciliation`, `resolveUnknown` | `checkPrepared` |
| `defaultRetryAt`, `maxAttempts`, `retry-exhausted` | Your application decides when to try again |
| `normalizePushedEvent` | Nothing. Read the head with `readHead` |
| `createMemoryDeliveryStore`, `deliveryStoreConformance`, `faultInjectingStore` | Nothing. `createMemoryGitRemote` and `faultInjectingTransport` remain |
| `DeliveryBudget`, `DEFAULT_DELIVERY_BUDGET` | `PushBudget`, `DEFAULT_PUSH_BUDGET` |
| Error classes `destination-conflict`, `disabled`, `retry-exhausted` | The results `diverged`, `refused` and `unknown` |

`RemoteObjectReader` also has `readHead` and `readBlob`, and `readCommit` returns
the message and signatures. `createBindingObjectReader` provides them. If you
wrote your own reader, extend it.

## Your repositories stay as they are

0.2 reads repositories written by 0.1 and continues their history with the same
file layout, asset manifest and trailers.

## Move in one step

Don't run both versions against the same repository. A 0.1 delivery that is still
under way can land after 0.2 has read the head.

1. Stop accepting new checkpoints.
2. Let the 0.1 queue run empty. Every job must be `delivered`; resolve the ones
   that are `unknown` or stopped.
3. Deploy the version that uses 0.2 with its own table for a save in progress.
4. Accept saves again. Remove the delivery tables later.

Versions that 0.1 never delivered can't be inserted into existing history. If the
history must be complete, import all versions into a new repository instead.
