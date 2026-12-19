import { describe, it } from "vitest";
import { createMemoryDeliveryStore, deliveryStoreConformance } from "../../src/testing/index.js";

for (const destinationGeneration of [undefined, 7]) {
  describe(`memory delivery store conformance (generation ${destinationGeneration ?? "default"})`, () => {
    for (const testCase of deliveryStoreConformance(() => {
      const store = createMemoryDeliveryStore();
      return {
        store,
        ...(destinationGeneration === undefined ? {} : { destinationGeneration }),
        enqueue: (intent) => store.enqueue(intent),
        state: (operationId) => store.job(operationId)?.state,
        head: (key) => store.head(key),
      };
    })) it(testCase.name, testCase.run);
  });
}
