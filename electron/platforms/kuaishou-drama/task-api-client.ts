import type { KuaishouDramaHttpClient } from "@dramabridge/kuaishou-drama-automation";
import type { RpaBackend } from "../shared/rpa-backend";

/** Task polling/claim/report keep their existing transport. Management reads
 * (latest task data and per-version covers) require the backend login session. */
export function withAuthenticatedKuaishouReads(
  client: KuaishouDramaHttpClient,
  backend: Pick<RpaBackend, "request">,
): KuaishouDramaHttpClient {
  return {
    ...client,
    async get<T>(pathname: string): Promise<T> {
      const data = await backend.request(pathname, undefined, "GET");
      // RpaBackend validates and unwraps the business envelope. The automation
      // API parser expects that envelope; errors must propagate, not become [].
      return { code: 0, data } as T;
    },
  };
}
