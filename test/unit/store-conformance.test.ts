import { describe, it } from "vitest";
import { createMemoryDeliveryStore, deliveryStoreConformance } from "../../src/testing/index.js";

describe("memory delivery store conformance", () => {
  for (const testCase of deliveryStoreConformance(() => {
    const store = createMemoryDeliveryStore();
    return {
      store,
      enqueue: (intent) => store.enqueue(intent),
      state: (operationId) => store.job(operationId)?.state,
      head: (key) => store.head(key),
    };
  })) it(testCase.name, testCase.run);
});
