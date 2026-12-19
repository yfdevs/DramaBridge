// Only an explicit server refusal with no receipt is eligible for a user retry.
// An incomplete, missing or malformed response is always treated as uncertain.
export class PinduoduoSubmissionRejected extends Error {}
