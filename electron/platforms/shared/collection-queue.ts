import PQueue from "p-queue";
import { platformConcurrency } from "../../../src/platforms/shared/collection-batch";

const globalQueue = new PQueue({ concurrency: 6 });

export function createCollectionQueue() {
  const platformQueue = new PQueue({ concurrency: platformConcurrency });
  return <T>(work: () => Promise<T>) => platformQueue.add(() => globalQueue.add(work));
}
